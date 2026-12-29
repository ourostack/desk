// Commits in a card's worktrees that no remote has. They exist on one machine only, so losing it loses them, and nobody else can see
// them while their agent waits. Session start names them with the command that pushes them; Desk pushes nothing.
//
// Nothing is said unless Desk is sure: a worktree that isn't on this machine, a clone with no remote, or a remote that can't be read
// in time all stay silent. The clone's own remote-tracking refs answer first, without the network. Only commits missing from those
// are looked up with `git ls-remote`, because a push by address or another clone's push moves no ref here. That answer includes
// GitHub's `refs/pull/<n>/head`, which outlives a branch that was squash-merged and deleted.

import { execFile } from "node:child_process"
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs"
import { homedir } from "node:os"
import * as path from "node:path"
import { shellQuote } from "../util/shell-quote.js"
import { canonicalIdentity, readResources } from "./resources.js"

// Generous, because a busy machine runs Git slowly and that is where several agents work; a healthy one answers in well under a second.
const LOCAL_MS = 10_000
const REMOTE_MS = 10_000
const BUDGET_MS = 15_000
const AT_ONCE = 4
const LOCATION_VARIABLES = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES"]

// Whether a sentence forbids this push isn't worked out here: people say it in too many ways, and a miss sends the agent against its
// instructions. A card that mentions the subject at all gets no command, and its agent is told to read those lines first. No list of
// words is complete either, so the line above the commands says to look at the card too.
const NEAR = String.raw`\b(?:[^\n]|\n(?!\s*\n)){0,80}?`
const KEEP = String.raw`(?:keep|kept|stay|leav|left|hold|held|remain)\w*`
const NOT = String.raw`(?:not|never|nothing|nobody|no|none|without|\w+n['’]t)`
const MENTIONS = new RegExp([
  "push", "publish", "upload",
  String.raw`\blocal[\s-]+(?:only|work only|branch|commits?|handoff)\b`,
  String.raw`\b(?:${KEEP}|commit)${NEAR}\blocal(?:ly)?\b`,
  String.raw`\b(?:must|is|are|be)${NEAR}\blocal(?:ly)?\b(?=\s*(?:$|[^\w\s]|and|but|until|till?|while|pending|for now|because|only))`,
  String.raw`\b(?:${KEEP}|${NOT})${NEAR}\b(?:this|one|my|your) (?:machine|mac|computer|laptop)\b`,
  String.raw`\b(?:${KEEP}|${NOT})${NEAR}\b(?:to|on|onto|off|from|reach\w*) (?:the )?(?:github|remote|origin)\b`,
].join("|"), "gimu")

/** How many of the text's lines mention pushing, publishing or where the work may be. */
export function pushMentions(text) {
  // Emphasis and code marks can stand between any two of the words.
  const plain = text.replace(/[*_`~]/gu, "")
  let lines = 0
  let lineEnd = -1
  for (const { index } of plain.matchAll(MENTIONS)) {
    if (index <= lineEnd) continue
    lines += 1
    lineEnd = plain.indexOf("\n", index)
    if (lineEnd === -1) break
  }
  return lines
}

// Names that branches several people share go by. A command never goes to one.
const SHARED_BRANCH = /^refs\/heads\/(?:main|master|trunk|next|devel|develop|development|dev|qa|uat|nightly|pre-?prod|pre-?production|test|testing|integration|alpha|beta|canary|preview|staging|stable|prod|production|gh-pages|(?:releases?|stable|hotfix|support|maint(?:enance)?)(?:[-/].*)?|v?\d+(?:\.(?:\d+|x))*|REL_?\d.*)$/iu

function gitRunner(env, signal) {
  const childEnv = { ...env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1", LC_ALL: "C" }
  for (const name of LOCATION_VARIABLES) delete childEnv[name]
  return (cwd, args, timeout, { input = "", ssh } = {}) => new Promise((resolve) => {
    const child = execFile("git", ["-C", cwd, ...args], { env: ssh === undefined ? childEnv : { ...childEnv, GIT_SSH_COMMAND: ssh }, windowsHide: true, timeout, signal, killSignal: "SIGKILL", maxBuffer: 32 * 1024 * 1024 }, (error, stdout) => resolve(error ? null : stdout.trim()))
    // A Git that ends before it reads its input answers through its exit code.
    child.stdin?.on("error", () => {})
    child.stdin?.end(input)
  })
}

// A push address Desk can't look at. The commits are still named, with no command.
const UNCHECKED = Symbol("unchecked")

// `ls-remote --symref` as `ref -> sha`, with the default branch's ref under `default`.
function remoteRefs(text) {
  const refs = new Map()
  for (const line of listed(text)) {
    const [value, name] = line.split("\t")
    if (value.startsWith("ref: ")) {
      // Another name on the remote can be an alias too.
      if (name === "HEAD") refs.set("default", value.slice("ref: ".length))
    }
    else refs.set(name, value)
  }
  return refs
}

const listed = (text) => text.split(/\r?\n/u).filter((line) => line !== "")

/** `{ worktree, branch, commits, push_command }` when the worktree has commits no remote has, otherwise null. No command when where they go isn't settled. */
async function lookAt(dir, { git, slug, read, readRemote }) {
  const [prefix, local] = await Promise.all([git(dir, ["rev-parse", "--show-prefix"], LOCAL_MS), git(dir, ["rev-list", "HEAD", "--not", "--remotes"], LOCAL_MS)])
  // Only the top of a checkout: a folder inside another clone would answer for that clone.
  if (prefix !== "" || local === null || local === "") return null
  const [remoteNames, head] = await Promise.all([git(dir, ["remote"], LOCAL_MS), git(dir, ["rev-parse", "--symbolic-full-name", "HEAD"], LOCAL_MS)])
  if (!remoteNames) return null
  // Not Git's short form, which is `heads/<name>` where a tag has the same name.
  const branch = head === null || head === "HEAD" ? null : head.replace(/^refs\/heads\//u, "")
  const remotes = listed(remoteNames)
  // Empty when it isn't set, null when it can't be read.
  const config = (name) => git(dir, ["config", "--default", "", "--get", name], LOCAL_MS)
  const settings = await Promise.all([
    // A branch that couldn't be read isn't the same as none: its settings are unknown.
    ...(head === null ? [null, null, null] : branch === null ? ["", "", ""] : [config(`branch.${branch}.remote`), config(`branch.${branch}.merge`), config(`branch.${branch}.pushRemote`)]),
    config("remote.pushDefault"),
  ])
  const [tracked, trackedRef, pushRemote, pushDefault] = settings.map((value) => value || null)
  // A pull request from a fork can be set up by the fork's address, with no named remote. What is there counts, and no command can name it.
  const addresses = [...new Set([tracked, pushRemote ?? pushDefault])].filter((name) => name && name !== "." && !remotes.includes(name))
  const elsewhere = await Promise.all(addresses.map((address) => read(dir, address, address, dir)))
  if (elsewhere.includes(null)) return null
  const answers = await Promise.all(remotes.map(async (name) => [name, await readRemote(dir, name)]))
  if (answers.some(([, answer]) => answer === null)) return null
  const refsOf = new Map(answers.map(([name, { fetch }]) => [name, fetch]))
  // A remote can push somewhere other than where it fetches, and to several places at once.
  const pushRefsOf = new Map(answers.map(([name, { push }]) => [name, push]))

  const everywhere = [...refsOf.values(), ...elsewhere, ...[...pushRefsOf.values()].flat().filter((refs) => refs !== UNCHECKED)]
  // Through standard input, because a remote can list more refs than a command line holds. A tip this clone doesn't have is passed over.
  const tips = new Set(everywhere.flatMap((refs) => [...refs].filter(([name]) => name !== "default").map(([, sha]) => sha)))
  const left = await git(dir, ["rev-list", "--ignore-missing", "--stdin", "HEAD", "--not", "--remotes"], LOCAL_MS, { input: [...tips].map((sha) => `^${sha}\n`).join("") })
  if (left === null || left === "") return null

  const isShared = (refs, ref) => refs?.get("default") === ref || SHARED_BRANCH.test(ref)
  // A branch cut from a shared branch tracks it, which says where it pulls from and not where it goes. So does one that tracks a pull request.
  const ownRef = remotes.includes(tracked) && trackedRef?.startsWith("refs/heads/") && !isShared(refsOf.get(tracked), trackedRef) ? trackedRef : null
  // Git's own order. Null when the setting is an address, or when several remotes could take it and nothing says which.
  const chosen = remotes.find((name) => name === (pushRemote ?? pushDefault ?? (ownRef === null ? null : tracked)))
    ?? (remotes.length === 1 && !pushRemote && !pushDefault && addresses.length === 0 ? remotes[0] : null)
  // Nor when it pushes to several places or to one that can't be checked, or when a setting that decides it couldn't be read.
  const remote = !settings.includes(null) && pushRefsOf.get(chosen)?.length === 1 && pushRefsOf.get(chosen)[0] !== UNCHECKED ? chosen : null
  const refs = pushRefsOf.get(remote)?.[0]
  const has = async (sha) => await git(dir, ["cat-file", "-e", `${sha}^{commit}`], LOCAL_MS) !== null
  const goesTo = branch === null ? null : ownRef !== null && remote === tracked ? ownRef : `refs/heads/${branch}`
  // Another name on the remote is this task's own branch or the one it was cut from, a teammate's perhaps. Git can't tell which.
  const otherName = goesTo !== null && goesTo !== `refs/heads/${branch}`
  const same = goesTo === null ? undefined : refs?.get(goesTo)
  // The branch moved on a remote and this clone hasn't fetched it, so whether it holds these commits can't be told.
  const places = new Set([...everywhere.map((answer) => branch === null ? undefined : answer.get(`refs/heads/${branch}`)), ownRef === null ? undefined : refsOf.get(tracked).get(ownRef)])
  places.delete(undefined)
  if ((await Promise.all([...places].map(has))).includes(false)) return null

  // A squash merge leaves the same content under another commit. Where the host keeps no pull request refs, compare the content.
  // Commits that undo each other are quiet too: the remote has all the content there is to lose.
  let compared = true
  for (const answer of refsOf.values()) {
    const main = answer.get("HEAD")
    if (main === undefined) continue
    const [merged, tree] = await has(main)
      ? await Promise.all([git(dir, ["merge-tree", "--write-tree", main, "HEAD"], LOCAL_MS), git(dir, ["rev-parse", `${main}^{tree}`], LOCAL_MS)])
      : [null, null]
    if (merged === null) compared = false
    else if (merged === tree) return null
  }
  // It was pushed once and its branch is gone from the remote: probably merged. Someone can have added to it there first, so its pull
  // request can hold these commits under a tip this clone never fetched. Silent unless something shows which part of it was pushed.
  if (ownRef !== null && !refsOf.get(tracked).has(ownRef)) {
    const pulls = [...refsOf.get(tracked).keys()].some((name) => name.startsWith("refs/pull/"))
    const known = listed(left).length < listed(local).length || await git(dir, ["rev-parse", "--verify", "--quiet", "@{upstream}"], LOCAL_MS) !== null
    if (pulls ? !known : !compared) return null
  }

  const seen = { worktree: dir, branch: branch ?? (head === null ? "a branch Desk couldn't read" : "no branch"), commits: listed(left).length, shas: listed(left) }
  if (remote === null) return { ...seen, unsettled: true }
  // Commits there by someone who wrote none of these make it look like a teammate's.
  const theirs = async () => {
    const main = refs.get("default")?.slice("refs/heads/".length)
    const [there, here] = await Promise.all([
      git(dir, ["log", "--ignore-missing", "--format=%ae", same, "--not", refs.get("HEAD") ?? same, ...(main === undefined ? [] : [`refs/remotes/${remote}/${main}`])], LOCAL_MS),
      git(dir, ["log", "--no-walk", "--stdin", "--format=%ae"], LOCAL_MS, { input: `${left}\n` }),
    ])
    return there === null || here === null || listed(there).some((author) => !listed(here).includes(author))
  }
  if (otherName || (same !== undefined && !isShared(refs, goesTo) && await theirs())) return { ...seen, tracks: `${remote}/${goesTo.slice("refs/heads/".length)}` }
  const tip = listed(left)[0].slice(0, 8)
  const shared = goesTo !== null && isShared(refs, goesTo)
  const refused = same !== undefined && await git(dir, ["merge-base", "--is-ancestor", same, "HEAD"], LOCAL_MS) === null
  // A new name where the branch's own can't take the push: no branch, a shared branch, or a remote branch with other commits.
  const target = branch === null || shared ? `${slug}-${tip}` : refused ? `${branch}-${tip}` : null
  const push = target === null ? `push -u ${shellQuote(remote)} HEAD` : `push ${shellQuote(remote)} ${shellQuote(`HEAD:refs/heads/${target}`)}`
  return { ...seen, push_command: `git -C ${shellQuote(dir)} ${push}` }
}

// The folder Git keeps a worktree's clone in, or null when it isn't a checkout. Read without Git, so a slow worktree can still be told apart.
function cloneOf(place) {
  try {
    const own = path.join(place, ".git")
    if (statSync(own).isDirectory()) return realpathSync.native(own)
    const kept = path.resolve(place, readFileSync(own, "utf8").replace(/^gitdir:\s*/u, "").trim())
    // Only an added worktree has this file. A main checkout can keep its Git folder elsewhere too, and so does a submodule.
    const common = path.join(kept, "commondir")
    return realpathSync.native(existsSync(common) ? path.resolve(kept, readFileSync(common, "utf8").trim()) : kept)
  } catch {
    return null
  }
}

/**
 * The commits no remote has, over `cards` (`{ name, slug, body }`, `body` being the whole file, because its fields can hold work back too): `[{ card, worktree, branch, commits, push_command }]`,
 * with `read_first` (`{ cards, lines, unread? }`, `unread` when Desk couldn't check which of the cards matter) in place of `push_command` when the cards that list the worktree mention pushing, `tracks` when it goes to a branch that may be a teammate's, and `unsettled` when Desk can't tell which repository takes it.
 * `others` gives more cards that have a say but aren't looked at themselves.
 * Never throws. What isn't known by `budgetMs`, or when `stop` aborts, is left out.
 */
export async function unpushedWork(cards, { env = process.env, budgetMs = BUDGET_MS, stop, git: givenGit, others } = {}) {
  const started = Date.now()
  const ended = new AbortController()
  const git = givenGit ?? gitRunner(env, ended.signal)
  const jobs = new Map()
  const texts = []
  const take = ({ name, slug, body }, looked) => {
    const { rows = [] } = readResources(body)
    const places = new Set()
    const names = []
    for (const row of rows) {
      const identity = canonicalIdentity(row.identity)
      if (identity === null) continue
      names.push(row.identity)
      const dir = identity.match(/^worktree:(.+)$/u)?.[1]
      if (dir === undefined) continue
      // Two cards can spell one folder differently, in letter case too on Windows and macOS.
      let place
      try {
        place = realpathSync.native(dir)
      } catch {
        continue
      }
      places.add(place)
      if (looked && !/^(?:removed-and-absent|named transfer)\b/iu.test(row.terminal) && !jobs.has(place)) jobs.set(place, { card: name, slug, dir })
    }
    texts.push({ name, body, places, names })
  }
  for (const card of cards) take(card, true)
  if (jobs.size === 0) return []
  if (others !== undefined) {
    // Read only when something may be unpushed, because a desk can hold a thousand cards.
    try {
      const local = await Promise.all([...jobs.values()].map(({ dir }) => git(dir, ["rev-list", "-n", "1", "HEAD", "--not", "--remotes"], Math.min(LOCAL_MS, budgetMs))))
      if (!local.some(Boolean)) return []
      for (const card of await others()) take(card, false)
    } catch {
      return []
    }
  }
  // Every card that names the worktree has a say, in a row it handed over or a table Desk can't read too. A folder or branch named
  // after pushing says nothing about this push.
  const folders = [...jobs].flatMap(([place, { dir }]) => [place, dir])
  // A card can write one folder with either slash on Windows, in another letter case, or from a home folder that is itself written in
  // more than one way. A match too many only asks somebody to read a card; one too few pushes work that was to be held.
  const plain = (text) => text.replaceAll(path.sep, "/").toLowerCase()
  const homes = [...new Set([env.HOME || homedir()].flatMap((home) => {
    try {
      return [home, realpathSync.native(home)]
    } catch {
      return [home]
    }
  }).map((home) => plain(home).replace(/\/+$/u, "")))]
  // A Mac's /tmp and /var are links into /private.
  const spellings = (dir) => [plain(dir), plain(dir).replace(/^\/private(?=\/)/u, ""), ...homes.filter((home) => plain(dir).startsWith(`${home}/`)).flatMap((home) => ["~", ...homes].map((start) => `${start}${plain(dir).slice(home.length)}`))]
  const namesFolder = (body, dirs) => dirs.flatMap(spellings).some((dir) => body.includes(dir) && body.split(dir).slice(1).some((rest) => !/^(?:-|\.?(?!_+(?:\W|$))\w)/u.test(rest)))
  // Only a card with a worktree of its own or one that names a folder here can hold anything back; searching the rest is slow.
  const mentioning = texts.map(({ body, ...card }) => ({ ...card, body: plain(body) })).filter(({ places, body }) => places.size > 0 || namesFolder(body, folders))
    .map(({ names, ...card }) => ({ ...card, lines: pushMentions([...names.map(plain), ...folders.flatMap(spellings)].sort((a, b) => b.length - a.length).reduce((text, own) => text.replaceAll(own, ""), card.body)) })).filter(({ lines }) => lines > 0)
  for (const [place, job] of jobs) job.first = mentioning.filter(({ places, body }) => places.has(place) || namesFolder(body, [place, job.dir]))

  // Folders whose work a card may hold back, by clone. A row that was handed over still counts.
  const heldIn = new Map()
  for (const place of new Set([...mentioning.flatMap(({ places }) => [...places]), ...[...jobs].filter(([, { first }]) => first.length > 0).map(([at]) => at)])) {
    const clone = cloneOf(place)
    const cards = jobs.get(place)?.first ?? mentioning.filter(({ places }) => places.has(place))
    if (clone !== null) heldIn.set(clone, [...(heldIn.get(clone) ?? []), { place, cards }])
  }
  // Every commit such a folder has had checked out: its branch can have been amended or left since another was cut from it. Null when it can't be read.
  const hadReads = new Map()
  // A few at a time, because one clone can have dozens of held folders.
  const lanes = Array.from({ length: AT_ONCE }, () => Promise.resolve())
  const had = (place) => {
    if (!hadReads.has(place)) {
      const lane = hadReads.size % AT_ONCE
      lanes[lane] = lanes[lane]
        .then(() => Promise.all([git(place, ["rev-list", "HEAD", "--not", "--remotes"], LOCAL_MS), git(place, ["log", "--walk-reflogs", "--format=%H", "HEAD"], LOCAL_MS)]))
        .then((answers) => answers.includes(null) ? null : new Set(answers.flatMap(listed)))
      hadReads.set(place, lanes[lane])
    }
    return hadReads.get(place)
  }

  // Worktrees of one clone share its remotes, so each address is read once. A relative one means another place from each worktree.
  const reads = new Map()
  // The `ssh` a push from this worktree would use, in Git's own order, told never to ask.
  const sshFor = new Map()
  const ssh = (dir) => {
    if (!sshFor.has(dir)) {
      sshFor.set(dir, git(dir, ["config", "--get", "core.sshCommand"], LOCAL_MS)
        .then((own) => `${env.GIT_SSH_COMMAND || own || (env.GIT_SSH ? shellQuote(env.GIT_SSH) : "ssh")} -o BatchMode=yes -o ConnectTimeout=10`))
    }
    return sshFor.get(dir)
  }
  // `scope` is the worktree where its settings could lead the address somewhere else.
  const read = async (dir, url, place, scope = /^(?:[/\\]|[^/\\]+:)/u.test(url) ? "" : dir) => {
    const command = await ssh(dir)
    const key = [scope, url, command].join("\n")
    if (!reads.has(key)) {
      reads.set(key, git(dir, ["ls-remote", "--symref", place, "HEAD", "refs/heads/*", "refs/pull/*/head"], REMOTE_MS, { ssh: command })
        .then((text) => text === null ? null : remoteRefs(text)))
    }
    return reads.get(key)
  }
  // `{ fetch, push: [...] }`, the refs at each of the remote's addresses, or null when one can't be read.
  const readRemote = async (dir, name) => {
    const [url, pushUrls] = await Promise.all([git(dir, ["remote", "get-url", name], LOCAL_MS), git(dir, ["remote", "get-url", "--push", "--all", name], LOCAL_MS)])
    if (url === null || pushUrls === null) return null
    // By name where it can be, because Git would apply an `insteadOf` rewrite to an address it has already rewritten. A push address
    // has no name to read it by, so one that Git would rewrite again is left unchecked.
    const readPush = async (pushUrl) => pushUrl === url ? read(dir, url, name) : await git(dir, ["ls-remote", "--get-url", pushUrl], LOCAL_MS) === pushUrl ? read(dir, pushUrl, pushUrl) : UNCHECKED
    const [fetch, ...push] = await Promise.all([read(dir, url, name), ...listed(pushUrls).map(readPush)])
    return [fetch, ...push].includes(null) ? null : { fetch, push }
  }

  const found = new Map()
  const queue = [...jobs]
  const shared = []
  let open = true
  const worker = async () => {
    for (let next = queue.shift(); open && next !== undefined; next = queue.shift()) {
      const [place, job] = next
      const seen = await lookAt(job.dir, { git, slug: job.slug, read, readRemote })
      if (seen === null) continue
      const holders = (heldIn.get(cloneOf(place)) ?? []).filter((other) => other.place !== place)
      // Until each is read, any of them may hold these commits.
      found.set(place, { job, seen, under: holders, unread: holders.length > 0 })
      // Not waited for here: a held folder that doesn't answer must not keep the other worktrees from being looked at.
      shared.push(Promise.all(holders.map(({ place: other }) => had(other))).then((folders) => {
        if (open) found.set(place, { job, seen, under: holders.filter((_, index) => folders[index] === null || seen.shas.some((sha) => folders[index].has(sha))), unread: folders.includes(null) })
        // Left as it was set above, with every held folder's card to read.
      }).catch(() => {}))
    }
  }
  let timer
  const limit = new Promise((resolve) => {
    timer = setTimeout(resolve, budgetMs - (Date.now() - started))
    if (stop?.aborted) resolve()
    stop?.addEventListener("abort", resolve, { once: true })
  })
  try {
    await Promise.race([Promise.all(Array.from({ length: AT_ONCE }, worker)).then(() => Promise.all(shared)), limit])
  } catch {
    // A reminder is never a reason to fail the call that carries it.
  } finally {
    open = false
    clearTimeout(timer)
    ended.abort()
  }
  return [...jobs.keys()].filter((place) => found.has(place)).map((place) => {
    const { job, seen: { shas, push_command: command, ...rest }, under, unread } = found.get(place)
    // A branch cut from work that another card may hold back would publish that work too.
    const first = [...new Set([...job.first, ...under.flatMap(({ cards }) => cards)])]
    if (first.length > 0) return { card: job.card, ...rest, read_first: { cards: first.map(({ name }) => name), lines: first.reduce((sum, { lines }) => sum + lines, 0), ...(unread ? { unread } : {}) } }
    return { card: job.card, ...rest, ...(command === undefined ? {} : { push_command: command }) }
  })
}

const count = (commits) => `${commits} commit${commits === 1 ? "" : "s"}`

const CARDS_NAMED = 8

function nextFor({ worktree, read_first: first, tracks, unsettled, push_command: command }) {
  if (command !== undefined) return `Push: \`${command}\``
  const where = unsettled ? "to the repository its pull request will come from, which Desk can't tell"
    : tracks === undefined ? "to a branch of its own" : `to ${tracks} if this task made that branch, otherwise to a new one`
  if (first === undefined) return `Push ${where}.`
  const unread = first.unread ? " Desk couldn't check which of these commits another card may hold back." : ""
  const mention = `${first.lines} ${first.lines === 1 ? "line mentions" : "lines mention"} pushing, publishing or where the work may be`
  // Every card is named or can be found from the line: the one left out could be the one that says not to push.
  if (first.cards.length > CARDS_NAMED) return `Don't push yet:${unread} ${first.cards.length} cards may say not to (${mention}). Read every open card that lists a folder shown by \`git -C ${shellQuote(worktree)} worktree list\`. Unless one says not to, push ${where}.`
  return `Before you push, read what ${first.cards.join(" and ")} ${first.cards.length === 1 ? "says" : "say"} about it (${mention}).${unread} Unless that says not to, push ${where}.`
}

/** `task_update`'s part of the answer: nothing when every commit is on a remote. */
export function unpushedAnswer(found) {
  if (found.length === 0) return {}
  return {
    unpushed_commits: found.map((entry) => ({ worktree: entry.worktree, branch: entry.branch, commits: entry.commits, next: nextFor(entry) })),
    unpushed_note: "These commits are on this machine only. Unless the card or the person says to keep the work here, do each `next` now: a pull request that has to wait doesn't hold up the push.",
  }
}

/** Session start's lines, at most `shown` worktrees; none when every commit is on a remote. */
export function unpushedLines(found, { shown = 5 } = {}) {
  if (found.length === 0) return []
  const more = found.length - shown
  return [
    "",
    `Commits on this machine only${found.some((entry) => entry.push_command !== undefined) ? " (run each push command now, unless its card says to keep the work here; a pull request that has to wait doesn't hold up the push)" : ""}:`,
    ...found.slice(0, shown).map((entry) => `- ${entry.card}: ${count(entry.commits)} on ${entry.branch} in ${entry.worktree}. ${nextFor(entry)}`),
    ...(more > 0 ? [`- and ${more} more ${more === 1 ? "worktree" : "worktrees"}`] : []),
  ]
}

// Commits in a card's worktrees that no remote has. They exist on one machine only, so losing it loses them, and nobody else can see
// them while their agent waits. Session start names them with the command that pushes them; Desk pushes nothing.
//
// Nothing is said unless Desk is sure: a worktree that isn't on this machine, a clone with no remote, or a remote that can't be read
// in time all stay silent. The clone's own remote-tracking refs answer first, without the network. Only commits missing from those
// are looked up with `git ls-remote`, because a push by address or another clone's push moves no ref here. That answer includes
// GitHub's `refs/pull/<n>/head`, which outlives a branch that was squash-merged and deleted.

import { execFile } from "node:child_process"
import { realpathSync } from "node:fs"
import { shellQuote } from "../util/shell-quote.js"
import { canonicalIdentity, readResources } from "./resources.js"

// Generous, because a busy machine runs Git slowly and that is where several agents work; a healthy one answers in well under a second.
const LOCAL_MS = 10_000
const REMOTE_MS = 10_000
const BUDGET_MS = 15_000
const AT_ONCE = 4
const LOCATION_VARIABLES = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES"]

// Whether a sentence forbids this push isn't worked out here: people say it in too many ways, and a miss sends the agent against its
// instructions. A card that mentions the subject at all gets no command, and its agent is told to read those lines first.
const MENTIONS = /push|publish|\blocal[\s-]+(?:only|branch|commits?|handoff)\b|\b(?:keep|kept|stays?|leave|left|hold|held|remains?)\b[^.]{0,80}\blocal/giu

/** How many of the text's lines mention pushing, publishing or staying local. */
export function pushMentions(text) {
  return new Set([...text.matchAll(MENTIONS)].map(({ index }) => text.slice(0, index).split("\n").length)).size
}

// Names that branches several people share go by. A command never goes to one.
const SHARED_BRANCH = /^refs\/heads\/(?:main|master|trunk|next|develop|development|dev|qa|test|testing|integration|alpha|beta|canary|preview|staging|stable|prod|production|gh-pages|(?:releases?|stable|hotfix|support|maint(?:enance)?)(?:[-/].*)?|v?\d+(?:\.(?:\d+|x))*|REL_?\d.*)$/iu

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
    if (value.startsWith("ref: ")) refs.set("default", value.slice("ref: ".length))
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
  const [remoteNames, head] = await Promise.all([git(dir, ["remote"], LOCAL_MS), git(dir, ["symbolic-ref", "--quiet", "HEAD"], LOCAL_MS)])
  if (!remoteNames) return null
  // Not Git's short form, which is `heads/<name>` where a tag has the same name.
  const branch = head === null ? null : head.replace(/^refs\/heads\//u, "")
  const remotes = listed(remoteNames)
  const config = (name) => git(dir, ["config", "--get", name], LOCAL_MS)
  const [tracked, trackedRef, pushRemote, pushDefault] = await Promise.all([
    ...(branch === null ? [null, null, null] : [config(`branch.${branch}.remote`), config(`branch.${branch}.merge`), config(`branch.${branch}.pushRemote`)]),
    config("remote.pushDefault"),
  ])
  // A pull request from a fork can be set up by the fork's address, with no named remote. What is there counts, and no command can name it.
  const addresses = [...new Set([tracked, pushRemote ?? pushDefault])].filter((name) => name && name !== "." && !remotes.includes(name))
  const elsewhere = await Promise.all(addresses.map((address) => read(dir, address, address, dir)))
  if (elsewhere.includes(null)) return null
  const answers = await Promise.all(remotes.map(async (name) => [name, await readRemote(dir, name)]))
  if (answers.some(([, answer]) => answer === null)) return null
  const refsOf = new Map(answers.map(([name, { fetch }]) => [name, fetch]))
  // A remote can push somewhere other than where it fetches, and to several places at once.
  const pushRefsOf = new Map(answers.map(([name, { push }]) => [name, push]))

  // Through standard input, because a remote can list more refs than a command line holds. A tip this clone doesn't have is passed over.
  const tips = new Set([...refsOf.values(), ...elsewhere, ...[...pushRefsOf.values()].flat().filter((refs) => refs !== UNCHECKED)].flatMap((refs) => [...refs].filter(([name]) => name !== "default").map(([, sha]) => sha)))
  const left = await git(dir, ["rev-list", "--ignore-missing", "--stdin", "HEAD", "--not", "--remotes"], LOCAL_MS, { input: [...tips].map((sha) => `^${sha}\n`).join("") })
  if (left === null || left === "") return null

  const isShared = (refs, ref) => refs?.get("default") === ref || SHARED_BRANCH.test(ref)
  // A branch cut from a shared branch tracks it, which says where it pulls from and not where it goes. So does one that tracks a pull request.
  const ownRef = remotes.includes(tracked) && trackedRef?.startsWith("refs/heads/") && !isShared(refsOf.get(tracked), trackedRef) ? trackedRef : null
  // Git's own order. Null when the setting is an address, or when several remotes could take it and nothing says which.
  const chosen = remotes.find((name) => name === (pushRemote ?? pushDefault ?? (ownRef === null ? null : tracked)))
    ?? (remotes.length === 1 && !pushRemote && !pushDefault && addresses.length === 0 ? remotes[0] : null)
  // Nor when it pushes to several places, or to one that can't be checked.
  const remote = pushRefsOf.get(chosen)?.length === 1 && pushRefsOf.get(chosen)[0] !== UNCHECKED ? chosen : null
  const refs = pushRefsOf.get(remote)?.[0]
  const has = async (sha) => await git(dir, ["cat-file", "-e", `${sha}^{commit}`], LOCAL_MS) !== null
  const goesTo = branch === null ? null : ownRef !== null && remote === tracked ? ownRef : `refs/heads/${branch}`
  // Another name on the remote is this task's own branch or the one it was cut from, a teammate's perhaps. Git can't tell which.
  const otherName = goesTo !== null && goesTo !== `refs/heads/${branch}`
  const same = goesTo === null ? undefined : refs?.get(goesTo)
  // The branch moved on the remote and this clone hasn't fetched it, so whether it holds these commits can't be told.
  if (same !== undefined && !await has(same)) return null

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
  // It was pushed once, its branch is gone from the remote and the content can't be compared: probably merged.
  const home = refsOf.get(tracked)
  if (!compared && ownRef !== null && !home.has(ownRef) && ![...home.keys()].some((name) => name.startsWith("refs/pull/"))) return null

  const seen = { worktree: dir, branch: branch ?? "no branch", commits: listed(left).length }
  if (remote === null) return seen
  if (otherName) return { ...seen, tracks: `${remote}/${goesTo.slice("refs/heads/".length)}` }
  const tip = listed(left)[0].slice(0, 8)
  const shared = goesTo !== null && isShared(refs, goesTo)
  const refused = same !== undefined && await git(dir, ["merge-base", "--is-ancestor", same, "HEAD"], LOCAL_MS) === null
  // A new name where the branch's own can't take the push: no branch, a shared branch, or a remote branch with other commits.
  const target = branch === null || shared ? `${slug}-${tip}` : refused ? `${branch}-${tip}` : null
  const push = target === null ? `push -u ${shellQuote(remote)} HEAD` : `push ${shellQuote(remote)} ${shellQuote(`HEAD:refs/heads/${target}`)}`
  return { ...seen, push_command: `git -C ${shellQuote(dir)} ${push}` }
}

/**
 * The commits no remote has, over `cards` (`{ name, slug, body, says? }`, `says` being what else the card holds): `[{ card, worktree, branch, commits, push_command }]`,
 * with `read_first` (`{ cards, lines }`) in place of `push_command` when the cards that list the worktree mention pushing, and `tracks` when it follows a branch with another name.
 * Never throws. What isn't known by `budgetMs`, or when `stop` aborts, is left out.
 */
export async function unpushedWork(cards, { env = process.env, budgetMs = BUDGET_MS, stop, git: givenGit } = {}) {
  const ended = new AbortController()
  const git = givenGit ?? gitRunner(env, ended.signal)
  const jobs = new Map()
  for (const { name, slug, body, says = "" } of cards) {
    const { rows = [] } = readResources(body)
    // A folder or branch named after pushing says nothing about this push.
    const lines = pushMentions(says) + pushMentions(rows.reduce((text, { identity }) => text.replaceAll(identity, ""), body))
    const listedHere = new Set()
    for (const row of rows) {
      const dir = canonicalIdentity(row.identity)?.match(/^worktree:(.+)$/u)?.[1]
      if (dir === undefined || /^(?:removed-and-absent|named transfer)\b/iu.test(row.terminal)) continue
      // Two cards can spell one folder differently, in letter case too on Windows and macOS.
      let place
      try {
        place = realpathSync.native(dir)
      } catch {
        continue
      }
      if (listedHere.has(place)) continue
      listedHere.add(place)
      // Every card that lists the worktree has a say.
      if (!jobs.has(place)) jobs.set(place, { card: name, slug, dir, cards: [], lines: 0 })
      if (lines > 0) {
        jobs.get(place).cards.push(name)
        jobs.get(place).lines += lines
      }
    }
  }
  if (jobs.size === 0) return []

  // Worktrees of one clone share its remotes, so each address is read once. A relative one means another place from each worktree.
  const reads = new Map()
  // The `ssh` a push from this worktree would use, in Git's own order, told never to ask.
  const sshFor = new Map()
  const ssh = (dir) => {
    if (!sshFor.has(dir)) {
      sshFor.set(dir, git(dir, ["config", "--get", "core.sshCommand"], LOCAL_MS)
        .then((own) => `${env.GIT_SSH_COMMAND || own || (env.GIT_SSH ? shellQuote(env.GIT_SSH) : "ssh")} -o BatchMode=yes`))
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
  let open = true
  const worker = async () => {
    for (let next = queue.shift(); open && next !== undefined; next = queue.shift()) {
      const [place, job] = next
      const seen = await lookAt(job.dir, { git, slug: job.slug, read, readRemote })
      if (seen === null) continue
      const { push_command: command, ...rest } = seen
      found.set(place, { card: job.card, ...rest, ...(job.lines > 0 ? { read_first: { cards: job.cards, lines: job.lines } } : command === undefined ? {} : { push_command: command }) })
    }
  }
  let timer
  const limit = new Promise((resolve) => {
    timer = setTimeout(resolve, budgetMs)
    if (stop?.aborted) resolve()
    stop?.addEventListener("abort", resolve, { once: true })
  })
  try {
    await Promise.race([Promise.all(Array.from({ length: AT_ONCE }, worker)), limit])
  } catch {
    // A reminder is never a reason to fail the call that carries it.
  } finally {
    open = false
    clearTimeout(timer)
    ended.abort()
  }
  return [...jobs.keys()].filter((place) => found.has(place)).map((place) => found.get(place))
}

const count = (commits) => `${commits} commit${commits === 1 ? "" : "s"}`

function nextFor({ read_first: first, tracks, push_command: command }) {
  if (command !== undefined) return `Push: \`${command}\``
  const where = tracks === undefined ? "to a branch of its own" : `to ${tracks} if this task made that branch, otherwise to a new one`
  if (first !== undefined) return `Before you push, read what ${first.cards.join(" and ")} ${first.cards.length === 1 ? "says" : "say"} about it (${first.lines} ${first.lines === 1 ? "line mentions" : "lines mention"} pushing, publishing or staying local). Unless that says not to, push ${where}.`
  return tracks === undefined ? "Desk can't tell which repository takes it: push to the one its pull request will come from." : `Push ${where}.`
}

/** Session start's lines, at most `shown` worktrees; none when every commit is on a remote. */
export function unpushedLines(found, { shown = 5 } = {}) {
  if (found.length === 0) return []
  const more = found.length - shown
  return [
    "",
    `Commits on this machine only${found.some((entry) => entry.push_command !== undefined) ? " (run each push command now; a pull request that has to wait doesn't hold up the push)" : ""}:`,
    ...found.slice(0, shown).map((entry) => `- ${entry.card}: ${count(entry.commits)} on ${entry.branch} in ${entry.worktree}. ${nextFor(entry)}`),
    ...(more > 0 ? [`- and ${more} more ${more === 1 ? "worktree" : "worktrees"}`] : []),
  ]
}

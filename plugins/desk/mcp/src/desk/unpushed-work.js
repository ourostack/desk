// Commits in a card's worktrees that no remote has. They exist on one machine only, so losing it loses them, and nobody else can see
// them while their agent waits. Session start names them with the command that pushes them; Desk pushes nothing.
//
// Nothing is said unless Desk is sure: a worktree that isn't on this machine, a clone with no remote, or a remote that can't be read
// in time all stay silent. The clone's own remote-tracking refs answer first, without the network. Only commits missing from those
// are looked up with `git ls-remote`, because a push by address or another clone's push moves no ref here. That answer includes
// GitHub's `refs/pull/<n>/head`, which outlives a branch that was squash-merged and deleted.

import { execFile } from "node:child_process"
import { realpathSync } from "node:fs"
import { scan } from "../tools/task-body.js"
import { shellQuote } from "../util/shell-quote.js"
import { canonicalIdentity, readResources } from "./resources.js"

// Generous, because a busy machine runs Git slowly and that is where several agents work; a healthy one answers in well under a second.
const LOCAL_MS = 10_000
const REMOTE_MS = 10_000
const BUDGET_MS = 15_000
const AT_ONCE = 4
const MAX_QUOTE = 200
const LOCATION_VARIABLES = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES"]

// A sentence that speaks of pushing and also refuses, waits or sets a condition is a hold. Which push it means isn't worked out: a line
// read wrongly costs a command and is quoted for the agent to judge, while one missed sends the agent against its instructions.
// "Pushed" alone reports what happened, and "push access" or a branch called `no-push` isn't the act.
const THING = String.raw`(?:access|accounts?|alerts?|events?|invites?|messages?|notifications?|refusals?|runs?|services?|tokens?|topics?|workers?)\b`
const PUSH = new RegExp(String.raw`(?<![-/\w]|force )(?:push(?:ing)?|(?:be|gets?|getting) pushed)\b(?![-/]\w)(?!\s+${THING})`, "giu")
// "Pushes" says what something does, so it takes a refusal in front: "nobody pushes", "no commits, pushes or comments".
const NO_PUSHES = /\b(?:not|never|no|nor|nothing|nobody|none|without)\b[^.;:]*(?<![-/\w]|force )(?:pushes|push\/\w+|\w+\/push(?:es)?)\b/iu
const BEFORE = /\b(?:not|cannot|\w+n['’]t|never|no|nor|nothing|nobody|none|without|avoid|stop|pause|wait|refrain|hold|holding|forbidden|banned|blocked|frozen)\b/iu
const AFTER = /\b(?:not (?:yet|now|allowed|permitted|until|before|without)|(?:do|does|must|should|may|can|is|are) not|\w+n['’]t|cannot|never|nor|waits?|waiting|hold|forbidden|banned|blocked|frozen|paused|after(?! (?:each|every))|until|once|when|unless|only|if|later)\b/iu
const ASK_FIRST = /\b(?:ask|check with|tell|confirm|approv\w*)\b.*\bbefore\b.*\bpush/iu
// What tells the agent to go ahead, for all its "not".
const GO_AHEAD = /\b(?:do not|don['’]t|never) (?:wait|forget|hesitate) to push\b|\b(?:not|\w+n['’]t) (?:hold up|block|delay|stop) (?:the|a|your) push\b/giu
// What only limits how or where to push: by force, or to the default or a protected branch, which no command here goes to. It has to be
// all that follows "push", because one more branch or a condition ("or to `work`", "until Thursday") can cover this push too.
const FORCE = String.raw`(?:(?:with|by|using)\s+)?(?:(?:--)?force(?:-with-lease|-push(?:ing)?)?|-f)`
const SHARED = String.raw`(?:(?:the|a|any|every)\s+)?(?:other\s+)?(?:origin\/)?(?:main|master|default|protected)(?:\s+branch(?:es)?)?`
const TO_SHARED = String.raw`(?:(?:straight|directly|anything|it|this)\s+)*(?:in)?to\s+${SHARED}(?:\s+directly)?`
const REASON = String.raw`(?:\s+without an? (?:pull request|PR)|\s*[,:(]\s*(?:(?:use|open|create|make) an? (?:new )?(?:branch|pull request|PR)|it(?:['’]s| is) protected|it deploys on merge))?`
const NARROW = new RegExp(String.raw`^\W*(?:${FORCE}|${TO_SHARED})(?:\W+(?:(?:or|and|nor)\s+)?(?:${FORCE}|${TO_SHARED}|${SHARED}))*${REASON}\W*$`, "iu")
const LOCAL = [
  /\b(?:keep|stay|stays|leave|hold)\b.*\blocal(?:ly)?(?=\W*$|\s*[,:)]|\s+until\b|\s+for now\b)/iu,
  /\blocal[- ]only\b/iu,
  /\blocal (?:handoff|commits? only)\b/iu,
]
function holds(sentence) {
  if (LOCAL.some((pattern) => pattern.test(sentence))) return true
  const text = sentence.replace(GO_AHEAD, "")
  if (NO_PUSHES.test(text) || ASK_FIRST.test(text)) return true
  return [...text.matchAll(PUSH)].some((push) => {
    const rest = text.slice(push.index + push[0].length)
    return (BEFORE.test(text.slice(0, push.index)) || AFTER.test(rest)) && !NARROW.test(rest)
  })
}

// Paragraphs, with a sentence wrapped over several lines put back together. A list item, a table row and a heading each start their own.
function paragraphs(body) {
  const found = []
  let open = false
  for (const line of scan(body).lines) {
    const text = line.trim()
    if (open && text !== "" && !/^(?:[-*+>|#]|\d+[.)]\s)/u.test(text)) found.push(`${found.pop()} ${text}`)
    else if (text !== "") found.push(text)
    open = text !== "" && !/^[|#]/u.test(text)
  }
  return found
}

// A sentence, a table cell, what follows a semicolon unless that carries on the refusal ("; nor to `work`"), or a "but" that turns to pushing.
const SENTENCES = /[.!?](?=\s|$)|\||;(?!\s+(?:n?or|and)\b)|\bbut\s+(?=(?:do |please )?push\b)/iu
// A resource that is gone or handed over says nothing about this worktree.
const SETTLED = /\b(?:removed-and-absent|named transfer)\b/iu

/** The card's last paragraph that says not to push, or the sentence in it when that is long, or null. */
export function pushHold(body) {
  for (const text of paragraphs(body).reverse()) {
    if (SETTLED.test(text)) continue
    const sentence = text.replace(/[`*_~]/gu, "").split(SENTENCES).find(holds)?.trim()
    if (sentence === undefined) continue
    if (text.length <= MAX_QUOTE) return text
    if (sentence.length <= MAX_QUOTE) return sentence
    const start = Math.max(0, Math.min(sentence.search(/push/iu) - MAX_QUOTE / 2, sentence.length - MAX_QUOTE + 1))
    return start === 0 ? `${sentence.slice(0, MAX_QUOTE - 1)}…` : `…${sentence.slice(start)}`.slice(0, MAX_QUOTE)
  }
  return null
}

// Names that branches several people share go by. A command never goes to one, whatever the card says.
const SHARED_BRANCH = /^refs\/heads\/(?:main|master|trunk|develop|development|dev|staging|stable|prod|production|gh-pages|releases?(?:[-/].*)?|v?\d+(?:\.(?:\d+|x))+)$/iu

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
  const elsewhere = await Promise.all(addresses.map((address) => read(dir, address, address)))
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
  // Null when several remotes could take it and nothing says which, or the one that does pushes to several places or to one that can't be checked.
  const chosen = [pushRemote, pushDefault, ownRef === null ? null : tracked].find((name) => remotes.includes(name)) ?? (remotes.length === 1 && addresses.length === 0 ? remotes[0] : null)
  const remote = pushRefsOf.get(chosen)?.length === 1 && pushRefsOf.get(chosen)[0] !== UNCHECKED ? chosen : null
  const refs = pushRefsOf.get(remote)?.[0]
  const has = async (sha) => await git(dir, ["cat-file", "-e", `${sha}^{commit}`], LOCAL_MS) !== null
  const goesTo = branch === null ? null : ownRef !== null && remote === tracked ? ownRef : `refs/heads/${branch}`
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
  const tip = listed(left)[0].slice(0, 8)
  const shared = goesTo !== null && isShared(refs, goesTo)
  const refused = same !== undefined && await git(dir, ["merge-base", "--is-ancestor", same, "HEAD"], LOCAL_MS) === null
  // A new name where the branch's own can't take the push: no branch, a shared branch, or a remote branch with other commits.
  const target = branch === null || shared ? `${slug}-${tip}` : refused ? `${branch}-${tip}` : goesTo === `refs/heads/${branch}` ? null : goesTo.slice("refs/heads/".length)
  const push = target === null ? `push -u ${shellQuote(remote)} HEAD` : `push ${shellQuote(remote)} ${shellQuote(`HEAD:refs/heads/${target}`)}`
  return { ...seen, push_command: `git -C ${shellQuote(dir)} ${push}` }
}

/**
 * The commits no remote has, over `cards` (`{ name, slug, body, says? }`, `says` being what else the card holds): `[{ card, worktree, branch, commits, push_command }]`,
 * with `held` (the card's own line) in place of `push_command` when a card that lists the worktree says not to push. Never throws. What isn't known by `budgetMs`, or when `stop` aborts, is left out.
 */
export async function unpushedWork(cards, { env = process.env, budgetMs = BUDGET_MS, stop, git: givenGit } = {}) {
  const ended = new AbortController()
  const git = givenGit ?? gitRunner(env, ended.signal)
  const jobs = new Map()
  for (const { name, slug, body, says = "" } of cards) {
    const { rows = [] } = readResources(body)
    let held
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
      if (held === undefined) held = pushHold(says) ?? pushHold(body)
      // Another card's hold on the same worktree counts too, and is the one to name.
      if (!jobs.has(place) || (held !== null && jobs.get(place).held === null)) jobs.set(place, { card: name, slug, dir, held })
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
  const read = async (dir, url, place) => {
    const command = await ssh(dir)
    const key = [/^(?:[/\\]|[^/\\]+:)/u.test(url) ? "" : dir, url, command].join("\n")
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
      found.set(place, { card: job.card, ...rest, ...(job.held !== null ? { held: job.held } : command === undefined ? {} : { push_command: command }) })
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

/** `task_update`'s part of the answer: nothing when every commit is on a remote. */
export function unpushedAnswer(found) {
  if (found.length === 0) return {}
  const free = found.some((entry) => entry.push_command !== undefined)
  const held = found.some((entry) => entry.held !== undefined)
  const open = found.some((entry) => entry.held === undefined && entry.push_command === undefined)
  return {
    unpushed_commits: found.map(({ card, ...entry }) => entry),
    unpushed_note: [
      "These commits are on this machine only.",
      ...(free ? ["Run each `push_command` now. A pull request that has to wait doesn't hold up the push."] : []),
      ...(held ? ["Where `held` quotes the card, leave those here if that line says not to push."] : []),
      ...(open ? ["Where there is no command, Desk can't tell which repository takes the branch: push to the one its pull request will come from."] : []),
    ].join(" "),
  }
}

function nextFor({ held, push_command: command }) {
  if (held !== undefined) return `Leave it here if this line of the card says not to push: "${held}"`
  return command === undefined ? "Desk can't tell which repository takes it: push to the one its pull request will come from." : `Push: \`${command}\``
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

// Commits in a card's worktrees that no remote has. They exist on one machine only, so losing it loses them, and nobody else can see
// them while their agent waits. `task_update` and session start name them with the command that pushes them; Desk pushes nothing.
//
// Nothing is said unless Desk is sure: a worktree that isn't on this machine, a clone with no remote, or a remote that can't be read
// in time all stay silent. The clone's own remote-tracking refs answer first, without the network. Only commits missing from those
// are looked up with `git ls-remote`, because a push by address or another clone's push moves no ref here. That answer includes
// GitHub's `refs/pull/<n>/head`, which outlives a branch that was squash-merged and deleted.

import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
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

// A line that keeps the work off the remote. Rules about how or where to push (never by force, never to main) don't.
const HOLDS = [
  /\b(?:do not|don['’]t|must not|mustn['’]t|never|no|without|not to)\s+(?:git\s+)?push(?:ing|es)?\b(?!\s*-?-?\s*(?:force|(?:(?:straight|directly|anything|it|this)\s+)*(?:in)?to\s+[`'"]?(?:origin\/)?(?:main|master|the (?:default|main|protected))\b))/iu,
  /\b(?:keep|stay|stays|leave|hold)\b[^.|]*\blocal(?:ly)?(?=[`*_\s]*(?:[.,;:|)]|$|until\b|for now\b))/iu,
  /\blocal[- ]only\b/iu,
  /\blocal (?:handoff|commits? only)\b/iu,
]

/** The card's last line that says not to push, shortened, or null. */
export function pushHold(body) {
  const { lines } = scan(body)
  const line = lines.findLast((text) => HOLDS.some((hold) => hold.test(text)))?.trim()
  if (line === undefined) return null
  return line.length > MAX_QUOTE ? `${line.slice(0, MAX_QUOTE - 1)}…` : line
}

function gitRunner(env) {
  const childEnv = { ...env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1", GIT_SSH_COMMAND: `${env.GIT_SSH_COMMAND || "ssh"} -o BatchMode=yes`, LC_ALL: "C" }
  for (const name of LOCATION_VARIABLES) delete childEnv[name]
  return (cwd, args, timeout) => new Promise((resolve) => {
    execFile("git", ["-C", cwd, ...args], { env: childEnv, windowsHide: true, timeout, killSignal: "SIGKILL", maxBuffer: 32 * 1024 * 1024 }, (error, stdout) => resolve(error ? null : stdout.trim()))
  })
}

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

/** `{ worktree, branch, commits, push_command }` when the worktree has commits no remote has, otherwise null. */
async function lookAt(dir, { git, slug, readRemote }) {
  const [prefix, local] = await Promise.all([git(dir, ["rev-parse", "--show-prefix"], LOCAL_MS), git(dir, ["rev-list", "HEAD", "--not", "--remotes"], LOCAL_MS)])
  // Only the top of a checkout: a folder inside another clone would answer for that clone.
  if (prefix !== "" || local === null || local === "") return null
  const [remoteNames, branch] = await Promise.all([git(dir, ["remote"], LOCAL_MS), git(dir, ["symbolic-ref", "--quiet", "--short", "HEAD"], LOCAL_MS)])
  const remotes = listed(remoteNames ?? "")
  if (remotes.length === 0) return null
  const answers = await Promise.all(remotes.map(async (name) => [name, await readRemote(dir, name)]))
  if (answers.some(([, refs]) => refs === null)) return null
  const refsOf = new Map(answers)

  const missing = new Set(listed(local))
  const published = [...new Set([...refsOf.values()].flatMap((refs) => [...refs.values()]))].filter((sha) => missing.has(sha))
  const left = published.length === 0 ? local : await git(dir, ["rev-list", "HEAD", "--not", "--remotes", ...published], LOCAL_MS)
  if (left === null || left === "") return null

  const configured = branch === null ? null : await git(dir, ["config", "--get", `branch.${branch}.remote`], LOCAL_MS)
  const remote = [configured, "origin", remotes[0]].find((name) => remotes.includes(name))
  const refs = refsOf.get(remote)
  const has = async (sha) => await git(dir, ["cat-file", "-e", `${sha}^{commit}`], LOCAL_MS) !== null
  const same = branch === null ? undefined : refs.get(`refs/heads/${branch}`)
  // The branch moved on the remote and this clone hasn't fetched it, so whether it holds these commits can't be told.
  if (same !== undefined && !await has(same)) return null

  // A squash merge leaves the same content under another commit. Where the host keeps no pull request refs, compare the content.
  const main = refs.get("HEAD")
  const mainRef = refs.get("default")
  if (main !== undefined && await has(main)) {
    const [merged, tree] = await Promise.all([git(dir, ["merge-tree", "--write-tree", main, "HEAD"], LOCAL_MS), git(dir, ["rev-parse", `${main}^{tree}`], LOCAL_MS)])
    if (merged !== null && merged === tree) return null
  } else if (same === undefined && configured !== null && ![...refs.keys()].some((name) => name.startsWith("refs/pull/"))) {
    // It was pushed once, its branch is gone from the remote, and the default branch isn't here to compare: probably merged.
    return null
  }

  const tip = listed(left)[0].slice(0, 8)
  const isDefault = branch !== null && (mainRef === undefined ? branch === "main" || branch === "master" : mainRef === `refs/heads/${branch}`)
  const refused = same !== undefined && await git(dir, ["merge-base", "--is-ancestor", same, "HEAD"], LOCAL_MS) === null
  // A new name where the branch's own can't take the push: no branch, the default branch, or a remote branch with other commits.
  const target = branch === null || isDefault ? `${slug}-${tip}` : refused ? `${branch}-${tip}` : null
  const push = target === null ? `push -u ${shellQuote(remote)} HEAD` : `push ${shellQuote(remote)} ${shellQuote(`HEAD:refs/heads/${target}`)}`
  return { worktree: dir, branch: branch ?? "no branch", commits: listed(left).length, push_command: `git -C ${shellQuote(dir)} ${push}` }
}

/**
 * The commits no remote has, over `cards` (`{ name, slug, body, truncated? }`): `[{ card, worktree, branch, commits, push_command }]`, with
 * `held` (the card's own line) in place of `push_command` when the card says not to push. Never throws. What isn't known by `budgetMs` is left out.
 */
export async function unpushedWork(cards, { env = process.env, budgetMs = BUDGET_MS, git = gitRunner(env) } = {}) {
  const jobs = new Map()
  for (const { name, slug, body, truncated } of cards) {
    const { rows = [] } = readResources(body, { truncated })
    for (const row of rows) {
      const dir = canonicalIdentity(row.identity)?.match(/^worktree:(.+)$/u)?.[1]
      if (dir === undefined || jobs.has(dir) || /^(?:removed-and-absent|named transfer)\b/iu.test(row.terminal) || !existsSync(dir)) continue
      jobs.set(dir, { card: name, slug, dir, body })
    }
  }
  if (jobs.size === 0) return []

  // Worktrees of one clone share its remotes, so each address is read once.
  const reads = new Map()
  const readRemote = async (dir, name) => {
    const url = await git(dir, ["remote", "get-url", name], LOCAL_MS)
    if (url === null) return null
    if (!reads.has(url)) {
      reads.set(url, git(dir, ["ls-remote", "--symref", name, "HEAD", "refs/heads/*", "refs/pull/*/head"], REMOTE_MS)
        .then((text) => text === null ? null : remoteRefs(text)))
    }
    return reads.get(url)
  }

  const found = new Map()
  const queue = [...jobs.values()]
  let open = true
  const worker = async () => {
    for (let job = queue.shift(); open && job !== undefined; job = queue.shift()) {
      const seen = await lookAt(job.dir, { git, slug: job.slug, readRemote })
      if (seen === null) continue
      const { push_command: command, ...rest } = seen
      const held = pushHold(job.body)
      found.set(job.dir, { card: job.card, ...rest, ...(held === null ? { push_command: command } : { held }) })
    }
  }
  let timer
  const limit = new Promise((resolve) => { timer = setTimeout(resolve, budgetMs) })
  try {
    await Promise.race([Promise.all(Array.from({ length: AT_ONCE }, worker)), limit])
  } catch {
    // A reminder is never a reason to fail the call that carries it.
  } finally {
    open = false
    clearTimeout(timer)
  }
  return [...jobs.keys()].filter((dir) => found.has(dir)).map((dir) => found.get(dir))
}

const count = (commits) => `${commits} commit${commits === 1 ? "" : "s"}`

/** `task_update`'s part of the answer: nothing when every commit is on a remote. */
export function unpushedAnswer(found) {
  if (found.length === 0) return {}
  const free = found.some((entry) => entry.push_command !== undefined)
  const held = found.some((entry) => entry.held !== undefined)
  return {
    unpushed_commits: found.map(({ card, ...entry }) => entry),
    unpushed_note: [
      "These commits are on this machine only.",
      ...(free ? ["Run each `push_command` now. A pull request that has to wait doesn't hold up the push."] : []),
      ...(held ? ["Where `held` quotes the card, it says not to push, so leave those here until that changes."] : []),
    ].join(" "),
  }
}

/** Session start's lines, at most `shown` worktrees; none when every commit is on a remote. */
export function unpushedLines(found, { shown = 5 } = {}) {
  if (found.length === 0) return []
  const more = found.length - shown
  return [
    "",
    "Commits on this machine only (push each now; a pull request that has to wait doesn't hold up the push):",
    ...found.slice(0, shown).map((entry) => `- ${entry.card}: ${count(entry.commits)} on ${entry.branch} in ${entry.worktree}. ${entry.held === undefined ? `Push: \`${entry.push_command}\`` : `The card says not to push: "${entry.held}"`}`),
    ...(more > 0 ? [`- and ${more} more ${more === 1 ? "worktree" : "worktrees"}`] : []),
  ]
}

// Which other sessions are working on this machine, in the repo this session starts in. Several Copilot app sessions often run at
// once, in sibling worktrees of one repo and sometimes in its shared main checkout, and an agent that does not know that stashes
// a neighbour's work, resets a checkout or removes a worktree that is not its own. Boot prints what it can see in a few lines, and
// the few rules that follow from it, only when there is someone else to be careful about.
//
// Everything comes from the machine: `git worktree list`, the time of each worktree's last git activity, and (where `ps` and `lsof`
// exist) the running Copilot and Claude Code processes whose working directory is in the repo. A step that is missing or
// slow is skipped, so the lines say less and never fail or hold boot past `BUDGET_MS`.

import { execFile, execFileSync } from "node:child_process"
import { promises as fs, readFileSync, statSync } from "node:fs"
import * as path from "node:path"
import { promisify } from "node:util"
import { gitCheckoutOf } from "../util/paths.js"

const run = promisify(execFile)

const BUDGET_MS = 2500
const SHOWN = 6
const QUIET_MS = 24 * 60 * 60 * 1000
const MAX_CANDIDATES = 40
const PS_FIELDS = "ucomm=,pid=,ppid=,etime=,lstart=,command="
const PS_ENV = { PATH: process.env.PATH, LC_ALL: "C", TZ: "UTC" }
// ps flattens argv. Allow spaces inside an absolute path, but stop before a flag or the next path argument.
const COMMAND_DIR = String.raw`["']?(?:[^\s"']*[\\/]|(?:[A-Za-z]:)?[\\/](?:[^\s"']| (?![\\/.-]|[A-Za-z]:[\\/]))*[\\/])?`
const NODE_LAUNCHER = new RegExp(String.raw`^${COMMAND_DIR}node(?:\.exe)?["']?\s+`, "u")
const SESSION_COMMAND = new RegExp(String.raw`^${COMMAND_DIR}(?:(agency)(?:\.exe)?["']?\s+copilot|(copilot(?:-runtime)?|claude)(?:\.exe)?|@anthropic-ai[\\/]claude-code[\\/]cli\.js)["']?(?:\s|$)`, "u")
const EXTENSION_SCRIPT = new RegExp(String.raw`^(?!-)${COMMAND_DIR}extension_bootstrap\.mjs["']?(?:\s|$)`, "u")

function sessionKind({ command, executable }) {
  // When the kernel name matches the first word, its path ends there. Don't read an editor's argument as part of that path.
  const first = command.split(/\s/u, 1)[0]
  const invocation = path.basename(first) === executable ? command.slice(first.length - executable.length) : command
  const program = invocation.replace(NODE_LAUNCHER, "").split(/(?<=\.[cm]?js)\s/u, 1)[0]
  const match = SESSION_COMMAND.exec(program)
  if (!match) return null
  const kind = match[1] ?? match[2] ?? "claude"
  // The bootstrap script must be the launch target. A prompt can mention the same file.
  if ((kind === "copilot" || kind === "copilot-runtime") && EXTENSION_SCRIPT.test(program.slice(match[0].length).trimStart())) return null
  return kind
}

const utc = (at) => new Date(at).toISOString().replace(".000Z", "Z")

const tilde = (dir, home) => (dir.startsWith(home + path.sep) ? `~${dir.slice(home.length)}` : dir)

/** The worktrees `git worktree list --porcelain` prints, main checkout first: `{ dir, branch, bare }`. */
export function parseWorktrees(porcelain) {
  const trees = []
  for (const block of String(porcelain).split(/\r?\n\r?\n/u)) {
    const lines = block.split(/\r?\n/u)
    const dir = lines.find((line) => line.startsWith("worktree "))?.slice("worktree ".length)
    if (dir === undefined || dir === "") continue
    if (lines.some((line) => line === "prunable" || line.startsWith("prunable "))) continue
    const branch = lines.find((line) => line.startsWith("branch "))?.slice("branch ".length).replace(/^refs\/heads\//u, "")
    trees.push({ dir: path.resolve(dir), branch: branch ?? (lines.includes("detached") ? "detached HEAD" : "no branch"), bare: lines.includes("bare") })
  }
  return trees
}

/** Read the start time in UTC. Older listings with only elapsed time still give us an uptime. */
export function parseProcesses(text) {
  const rows = []
  for (const line of String(text).split(/\r?\n/u)) {
    const match = /^\s*(?:(.{1,32}?)\s+)?(\d+)\s+(\d+)\s+(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)\s+(?:(\w{3}\s+\w{3}\s+\d+\s+\d+:\d+:\d+\s+\d{4})\s+)?(.*)$/u.exec(line)
    if (match === null) continue
    const [, executable, pid, ppid, days = "0", hours = "0", minutes, seconds, start, command] = match
    const at = start && Date.parse(`${start} UTC`)
    const started = Number.isFinite(at) ? utc(at) : null
    rows.push({ pid: Number(pid), ppid: Number(ppid), up: (((Number(days) * 24 + Number(hours)) * 60 + Number(minutes)) * 60 + Number(seconds)) * 1000, started, executable, command })
  }
  return rows
}

function nearestSession(pid, read) {
  for (let hops = 0; pid > 1 && hops < 12; hops += 1) {
    const row = read(pid)
    if (!row) break
    if (sessionKind(row)) return row
    pid = row.ppid
  }
  return null
}

/** A hook shell can exit as soon as we detach. Inspect just its ancestors, under one deadline, while it is still here. */
export function sessionHost({ parentPid = process.ppid, platform = process.platform, inspect = execFileSync, budgetMs = 150 } = {}) {
  if (platform === "win32") return null
  const deadline = performance.now() + budgetMs
  try {
    return nearestSession(parentPid, (pid) => {
      const timeout = Math.floor(deadline - performance.now())
      if (timeout < 1) return null
      const text = inspect("ps", ["-o", PS_FIELDS, "-p", String(pid)], { timeout, env: PS_ENV, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true })
      return parseProcesses(text).find((row) => row.pid === pid)
    })
  } catch {
    return null
  }
}

/** Count a wrapper and its runtime once, even when the wrapper is this session. */
export function sessionProcesses(rows, { hostPid = null, byPid = new Map(rows.map((row) => [row.pid, row])) } = {}) {
  const sessions = rows.filter(sessionKind)
  const wrappedBy = new Map()
  for (const row of sessions) {
    const kind = sessionKind(row)
    if (kind !== "copilot-runtime" && kind !== "copilot") continue
    const parent = nearestSession(row.ppid, (pid) => byPid.get(pid))
    if (!parent) continue
    const wrapper = sessionKind(parent)
    // An npm install runs as `node …/copilot` and the native copilot it starts directly. One started from a session's shell is its own session.
    const npmPair = kind === "copilot" && wrapper === "copilot" && row.ppid === parent.pid && NODE_LAUNCHER.test(parent.command)
    if (wrapper === "agency" || (kind === "copilot-runtime" && wrapper === "copilot") || npmPair) wrappedBy.set(row.pid, parent.pid)
  }
  const own = new Set()
  const host = nearestSession(hostPid, (pid) => byPid.get(pid))
  for (let pid = host?.pid; pid && !own.has(pid); pid = wrappedBy.get(pid)) own.add(pid)
  return sessions.filter((row) => !own.has(row.pid) && !wrappedBy.has(row.pid))
}

function gitDirOf(dir) {
  try {
    const dotGit = path.join(dir, ".git")
    if (statSync(dotGit).isDirectory()) return dotGit
    // A `.git` file that names no folder throws here, and reads as no git folder.
    return path.resolve(dir, /^gitdir:\s*(.+)$/mu.exec(readFileSync(dotGit, "utf8"))[1].trim())
  } catch {
    return null
  }
}

/** When something last happened in the worktree's git (a commit, checkout or staged change), in ms since the epoch, or null. */
function lastGitActivity(dir) {
  const gitDir = gitDirOf(dir)
  if (gitDir === null) return null
  let latest = null
  for (const name of ["index", "HEAD", path.join("logs", "HEAD")]) {
    try {
      const at = statSync(path.join(gitDir, name)).mtimeMs
      if (latest === null || at > latest) latest = at
    } catch {
      // Not every file exists in every state.
    }
  }
  return latest
}

// "5 min", "3 h" or "9 days".
function span(ms) {
  const minutes = Math.max(1, Math.round(ms / 60000))
  if (minutes < 90) return `${minutes} min`
  const hours = Math.round(minutes / 60)
  return hours < 48 ? `${hours} h` : `${Math.round(hours / 24)} days`
}

const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`

export const reviewBranch = (branch) => /(?:^|\/)(?:review(?:er)?|re-review|audit|verify|verification|validate|validation|probe)(?:[/-]|$)/iu.test(branch)
export const recentWork = (at, now = Date.now()) => Number.isFinite(at) && Math.floor(at) <= now && now - at < QUIET_MS
const issueOf = (branch) => /(?:^|\/)(?:issue|gh)[/-](\d+)(?:[/-]|$)/iu.exec(branch)?.[1]

// A worktree is a lead, never a claim. Compare exact issue numbers or multi-word outcomes, not files or repo names.
export function worktreeNotice({ trees, current, now, slug, issues, resources, repo, compare }) {
  const mine = trees.find(tree => tree.dir === current)?.branch
  if (!mine || reviewBranch(mine)) return undefined
  const outcome = slug ?? mine.split("/").at(-1)
  const numbers = issues ?? [issueOf(mine)].filter(Boolean)
  let fallback
  for (const tree of trees) {
    if (tree.dir === current || tree.bare || reviewBranch(tree.branch)) continue
    const number = issueOf(tree.branch)
    const issue = number && numbers.includes(number)
    const sameOutcome = /^[a-z0-9]+(?:-[a-z0-9]+)+$/u.test(outcome) && tree.branch.split("/").at(-1) === outcome
    if (!issue && !sameOutcome && !resources?.includes(`worktree:${tree.dir}`) && !resources?.includes(`branch:${repo}#${tree.branch}`)) continue
    const activity = tree.activity === undefined ? lastGitActivity(tree.dir) : tree.activity
    if (!(tree.sessions > 0 || recentWork(activity, now))) continue
    const action = compare?.(tree.branch)
    if (action) return action
    const match = issue ? `issue #${number}` : sameOutcome ? "the same task name" : "a resource on this card"
    fallback ??= `Another worktree matches ${match}. Check \`git worktree list\` and coordinate before editing any uncertain or overlapping parts.`
    if (!compare) break
  }
  return fallback
}

// Read only the short metadata files Git maintains for registered worktrees. No Git or process-list spawn on intake.
async function metadata(file) {
  const info = await fs.lstat(file)
  return info.isFile() && info.size <= 4096 ? (await fs.readFile(file, "utf8")).trim() : ""
}

async function registeredTrees(cwd) {
  const checkout = gitCheckoutOf(await fs.realpath(cwd))
  if (!checkout || path.basename(checkout.commonDir) !== ".git") return null
  const { top: current, commonDir, gitDir = commonDir } = checkout
  const folder = path.join(commonDir, "worktrees")
  const entries = await fs.readdir(folder, { withFileTypes: true }).catch(() => [])
  const peers = entries.filter(entry => entry.isDirectory()).slice(0, MAX_CANDIDATES).map(entry => path.join(folder, entry.name))
  const trees = await Promise.all([...new Set([commonDir, gitDir, ...peers])].map(async admin => {
    try {
      const branch = /^ref: refs\/heads\/(.+)$/u.exec(await metadata(path.join(admin, "HEAD")))?.[1]
      if (!branch) return null
      const pointer = admin === commonDir ? commonDir : await metadata(path.join(admin, "gitdir"))
      const dir = path.dirname(path.resolve(admin, pointer))
      if (path.basename(pointer) !== ".git" || gitDirOf(dir) !== admin) return null
      return { dir, branch }
    } catch {
      return null // A peer can disappear while its registration is being read.
    }
  }))
  const branch = trees.find(tree => tree?.dir === current)?.branch
  return branch ? { trees: trees.filter(Boolean), current, branch } : null
}

export async function localWorktrees(cwd, inspect = registeredTrees) {
  if (!cwd) return null
  let timer
  try {
    // A few small files, but a loaded machine can take a while to get to them.
    const deadline = new Promise(resolve => { timer = setTimeout(() => resolve(null), 500) })
    return await Promise.race([inspect(cwd), deadline])
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/** The lines for the agent: what is where, then the rules. `trees` carry `dir`, `branch`, `activity` (ms or null) and `sessions` (how many other sessions run there). */
export function describe({ trees, current, home, now, sessions = trees.reduce((total, tree) => total + tree.sessions, 0) }) {
  const rules = "Rules while others work here: in a shared checkout (the main one, or any folder another session uses) never stash, reset, clean, switch branches or delete files you did not create, even when asked to tidy it; never touch, move or remove another session's worktree. Do that work in your own worktree instead (`git worktree add <dir> -b <branch> origin/main`), and remove only what you created."
  const line = (tree, index) => {
    const mine = tree.dir === current
    const where = `- ${tilde(tree.dir, home)} (${index === 0 ? "the shared main checkout, " : ""}${tree.branch})`
    const facts = []
    if (mine) facts.push("you are here")
    if (tree.sessions > 0 && mine) {
      const count = `${sessions === null ? "at least " : ""}${plural(tree.sessions, "session")}`
      const who = tree.ownKnown ? `${count} besides yours` : tree.sessions === 1 ? "this may be your session" : "these sessions may include yours"
      const examples = tree.examples.map(({ pid, started, up }) => `PID ${pid}, started ${started ?? `about ${utc(now - up)}`}`)
      if (tree.sessions > examples.length) examples.push("more not shown")
      facts.push(`${who} (${examples.join("; ")})`)
    }
    if (tree.sessions > 0 && !mine) facts.push(`${plural(tree.sessions, "session")} running (up ${span(tree.upMs)})`)
    if (!mine && tree.activity !== null) facts.push(`last git activity ${span(now - tree.activity)} ago`)
    // Only a worktree with something to say is listed (`lively`), so there is always a fact.
    return `${where}: ${facts.join("; ")}`
  }
  const lively = (tree) => tree.dir === current || tree.sessions > 0 || (tree.activity !== null && now - tree.activity < QUIET_MS)
  // This session's own worktree first, then the ones with a running session, then the most recently touched.
  const rank = (tree) => (tree.dir === current ? 0 : tree.sessions > 0 ? 1 : 2)
  const shownTrees = trees.filter(lively).sort((a, b) => rank(a) - rank(b) || (b.activity ?? 0) - (a.activity ?? 0))
  const quiet = trees.length - shownTrees.length
  const listed = shownTrees.slice(0, SHOWN)
  const more = shownTrees.length - listed.length + quiet
  const head = `Other work on this machine in this repo: ${plural(trees.length, "worktree")}, ${sessions === null ? "session count unknown" : plural(sessions, "other running session")}.`
  const notice = worktreeNotice({ trees, current, now })
  return [head, ...(notice ? [notice] : []), ...listed.map((tree) => line(tree, trees.indexOf(tree))), ...(more > 0 ? [`- and ${plural(more, "more worktree")}, quiet for a day or more or past this list; \`git worktree list\` shows them`] : []), rules]
}

async function sessionsByWorktree({ trees, env, platform, inspect }) {
  if (platform === "win32") return false
  const rows = parseProcesses(await inspect("ps", ["-axo", PS_FIELDS], { env: PS_ENV }))
  const byPid = new Map(rows.map((row) => [row.pid, row]))
  const host = byPid.get(Number(env.DESK_SESSION_HOST_PID))
  const ownKnown = Boolean(host?.started && host.started === env.DESK_SESSION_HOST_START && sessionKind(host))
  const all = sessionProcesses(rows, { hostPid: ownKnown ? host.pid : null, byPid })
  const candidates = all.slice(0, MAX_CANDIDATES)
  if (candidates.length === 0) return ownKnown
  let cwds
  let complete = true
  try {
    cwds = await inspect("lsof", ["-a", "-p", candidates.map((row) => row.pid).join(","), "-d", "cwd", "-Fpn"])
  } catch (error) {
    // lsof can return a nonzero status when one PID exits, even though it found the rest.
    if (!Number.isInteger(error.code)) return false
    cwds = error.stdout
    complete = false
  }
  const cwdOf = new Map()
  let pid = null
  for (const line of cwds.split(/\r?\n/u)) {
    if (line.startsWith("p")) pid = Number(line.slice(1))
    else if (line.startsWith("n") && pid !== null) cwdOf.set(pid, path.resolve(line.slice(1)))
  }
  // A nested worktree belongs to the deepest tree that holds the folder.
  const byDepth = [...trees].sort((a, b) => b.dir.length - a.dir.length)
  for (const row of candidates) {
    const cwd = cwdOf.get(row.pid)
    const tree = cwd === undefined ? undefined : byDepth.find((candidate) => cwd === candidate.dir || cwd.startsWith(candidate.dir + path.sep))
    if (tree === undefined) continue
    tree.sessions += 1
    tree.ownKnown = ownKnown
    if (tree.examples.length < 2) tree.examples.push({ pid: row.pid, started: row.started, up: row.up })
    tree.upMs = Math.max(tree.upMs, row.up)
  }
  return complete && ownKnown && all.length === candidates.length && candidates.every((row) => cwdOf.has(row.pid))
}

/**
 * `{ lines, worktrees, sessions }` for boot. `sessions` is null if this session or the total could not be identified.
 * Returns null when there is nobody else (one worktree and no other running session), no
 * repo, or nothing could be read in `budgetMs`. Never rejects.
 */
export async function otherSessions({ cwd, env, now, platform, home, budgetMs = BUDGET_MS, inspect }) {
  let timer
  const hard = new Promise((resolve) => { timer = setTimeout(() => resolve(null), budgetMs) })
  const work = (async () => {
    const call = inspect ?? (async (file, args, options = {}) => (await run(file, args, { cwd, timeout: budgetMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024, ...options })).stdout)
    const trees = parseWorktrees(await call("git", ["worktree", "list", "--porcelain"])).filter((tree) => !tree.bare)
    const top = path.resolve((await call("git", ["rev-parse", "--show-toplevel"])).trim())
    const full = trees.map((tree) => ({ ...tree, activity: lastGitActivity(tree.dir), sessions: 0, upMs: 0, examples: [] }))
    let complete = false
    try {
      complete = await sessionsByWorktree({ trees: full, env, platform, inspect: call })
    } catch {
      // No ps or lsof here: worktrees alone still say who else may be about.
    }
    const others = full.filter((tree) => tree.dir !== top).length
    const seen = full.reduce((total, tree) => total + tree.sessions, 0)
    if (others === 0 && seen === 0) return null
    const sessions = complete ? seen : null
    return { lines: describe({ trees: full, current: top, home, now: now(), sessions }), worktrees: full.length, sessions }
  })().catch(() => null)
  try {
    return await Promise.race([work, hard])
  } finally {
    clearTimeout(timer)
  }
}

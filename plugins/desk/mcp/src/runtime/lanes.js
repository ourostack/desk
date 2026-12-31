// Which lanes on this host are finished and may end: `drains.js lanes plan`. A lane is a linked Git worktree with one
// agent session (claude, codex, copilot or agency) running in it. It may end only on positive proof: a card its desk
// pushed names the worktree and says the work is finished (done, every step settled), and Git and GitHub agree that
// nothing in it is unsaved: the tree is clean, every commit is on a remote, no stash names its branch, no pull request is
// open and no other process works in it or has a file open there. A merged pull request alone proves the code landed,
// not that the lane finished. Any signal that is missing, unknown or errors holds the lane and says what to do. Nothing
// here writes: the plan names what would end and why, and ending is a separate step.
import { execFile } from "node:child_process"
import { access, readdir, readFile, readlink } from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import { parseFrontmatterLite } from "../desk/frontmatter-lite.js"
import { readResources } from "../desk/resources.js"
import { readSteps, SETTLED } from "../desk/steps.js"
import { AxError } from "../lib/ouro-ui/registry/ouro/ax/problem.ts"
import { insidePath, samePath } from "./native-path.js"
import { processGone } from "./process-gone.js"
import { spawnGitAsync } from "./spawn-git-async.js"
import { reachesRemote } from "./spawn-git-sync.js"
import { readOnlyEnv } from "../util/read-only-git.js"

const AGENT = /(?:^|[\\/])(?:claude|codex|copilot|agency)(?:\.exe)?(?:\s|$)/u
const SHELL = /^-?(?:\S*[\\/])?(?:zsh|bash|sh|fish|login|pwsh|powershell)(?:\.exe)?(?:\s|$)/u
const IN_PROGRESS = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "BISECT_LOG"]
const pathExists = (file) => access(file).then(() => true, (error) => (error.code === "ENOENT" ? false : Promise.reject(error)))
const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`
const gb = (kb) => `${(kb / 1024 / 1024).toFixed(1)} GB`

/** Runs a command and never throws: `{ ok, stdout, stderr }`. `input` is written to stdin; `raw` keeps stdout a Buffer. */
export function runCommand(file, args, { cwd, env = process.env, timeoutMs = 60_000, input, raw = false } = {}) {
  return new Promise((resolve) => {
    const child = execFile(file, args, { cwd, env, timeout: timeoutMs, maxBuffer: 256 * 1024 * 1024, windowsHide: true, encoding: raw ? "buffer" : "utf8" }, (error, stdout, stderr) => {
      resolve({ ok: !error, stdout: raw ? stdout : String(stdout).trim(), stderr: (String(stderr) || error?.message || "").trim() })
    })
    if (input !== undefined) child.stdin.end(input)
  })
}

/**
 * This host's processes as `{ pid, ppid, rssKb, command, cwd, files }`: `cwd` is null where it cannot be read and `files`
 * are the paths it has open. `unreadable` lists this user's processes that are still alive but whose folders cannot be
 * read: any of them may be working in a lane, so the plan ends nothing while there are some. Other users' processes
 * cannot be read and are not counted. `missed` are processes that started during the read and ps doesn't list.
 * Check ps against independent PID lists on either side of it, from /proc on Linux and pgrep on macOS.
 */
export async function listLaneProcesses({ platform, uid, run = runCommand, readLink, readDir, readText = readFile, self = process.pid, previous, gone = processGone }) {
  if (platform === "win32") return { processes: [], cwdReadable: false, unreadable: [] }
  const procPids = async () => (await readDir("/proc").catch(() => [])).filter((name) => /^\d+$/u.test(name)).map(Number)
  const macPids = async () => {
    // -a includes pgrep's ancestors. This planner must be there even when every worker has exited.
    const result = await run("pgrep", ["-a", ".*"], { raw: true })
    const text = String(result.stdout)
    if (!result.ok || !/^(?:\d+\n)+$/u.test(text)) return []
    const pids = text.trim().split("\n").map(Number)
    return pids.includes(self) ? pids : []
  }
  const before = platform === "linux" ? await procPids() : await macPids()
  // -ww: without it, an exported COLUMNS shortens every row on Linux.
  const ps = await run("ps", ["-axwwo", "pid=,ppid=,uid=,rss=,command="], { raw: true })
  if (!ps.ok) throw new AxError({ code: "process-list-failed", exit: 1, thing: "lanes plan", problem: `no lane was judged: ps refused to list this host's processes and said ${ps.stderr || "nothing"}`, fix: "Run ps -axwwo pid=,ppid=,uid=,rss=,command= yourself to see why it fails, then run lanes plan again." })
  const incomplete = (problem) => new AxError({ code: "process-list-failed", exit: 1, thing: "lanes plan", problem, fix: "Run lanes plan again when this host's process list can be read." })
  const table = String(ps.stdout)
  if (!table.trim()) throw incomplete("no lane was judged: ps returned an empty process list")
  // ps ends every row with a newline. Part of a row could pass for something else: `codex-server` cut to `codex` is an agent.
  if (!table.endsWith("\n")) throw incomplete("no lane was judged: the process list from ps stops partway through a row")
  const rows = table.split("\n").map((line) => /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)(?:\s+(.*))?$/su.exec(line)).filter(Boolean)
  const listed = new Set(rows.map((row) => Number(row[1])))
  let missed = []
  let living = new Set()
  if (platform === "linux") {
    const after = new Set(await procPids())
    if (!before.length || !after.size) throw incomplete("no lane was judged: /proc did not provide a process list")
    // On a busy Linux host ps can stop early and still exit 0. A process in /proc both before and after must be in its
    // list, unless this user may not look at it (hidepid=1): ps skips those too. Others start and end all the time.
    missed = [...after].filter((pid) => !listed.has(pid))
    for (const pid of missed.filter((each) => before.includes(each))) {
      if (await readDir(`/proc/${pid}`).then(() => true, (error) => !["ENOENT", "ESRCH", "EPERM", "EACCES"].includes(error.code))) throw incomplete(`no lane was judged: ps left out process ${pid}, which /proc shows was running throughout`)
    }
  }
  const cwds = new Map()
  const files = new Map()
  const failed = new Set()
  if (platform === "darwin") {
    if (!before.length) throw incomplete("no lane was judged: pgrep did not provide a process list")
    const lsof = await run("lsof", ["-n", "-P", "-Fpfn"])
    let pid = null
    let fd = null
    for (const line of lsof.stdout.split("\n")) {
      if (line.startsWith("p")) { pid = Number(line.slice(1)); files.set(pid, []) } else if (line.startsWith("f")) fd = line.slice(1)
      else if (line.startsWith("n") && pid !== null) {
        if (fd === "cwd") cwds.set(pid, line.slice(1))
        files.get(pid).push(line.slice(1))
      }
    }
    // A PID in either list was seen after ps. Absence from both is not proof of exit: pgrep can stop between rows too.
    living = new Set(await macPids())
    missed = [...new Set([...files.keys(), ...living])].filter((pid) => !listed.has(pid))
    for (const pid of missed) {
      if (before.includes(pid) || previous?.has(pid)) throw incomplete(`no lane was judged: ps left out process ${pid}, which was running throughout`)
    }
    for (const pid of before) {
      if (!listed.has(pid) && !gone(pid)) throw incomplete(`no lane was judged: ps left out process ${pid} and its exit could not be confirmed`)
    }
  }
  const processes = []
  for (const match of rows) {
    const pid = Number(match[1])
    if (pid === self) continue
    let cwd = cwds.get(pid) ?? null
    let open = files.get(pid) ?? []
    if (platform === "linux") {
      const lost = () => { failed.add(pid); return null }
      cwd = await readLink(`/proc/${pid}/cwd`).catch(lost)
      const fds = (await readDir(`/proc/${pid}/fd`).catch(lost)) ?? []
      open = (await Promise.all(fds.map((fd) => readLink(`/proc/${pid}/fd/${fd}`).catch(() => null)))).filter((file) => file?.startsWith("/"))
    } else if (cwd === null) failed.add(pid)
    processes.push({ pid, ppid: Number(match[2]), uid: Number(match[3]), rssKb: Number(match[4]), command: match[5] ?? "", cwd, files: open })
  }
  const mine = processes.filter((proc) => proc.uid === uid && failed.has(proc.pid))
  if (mine.length && platform === "linux") {
    living = new Set(await procPids())
  }
  const exited = new Set()
  for (const { pid } of mine) {
    if (living.size && !living.has(pid) && (platform === "linux" || gone(pid))) exited.add(pid)
    else if (platform === "linux") {
      // After pthread_exit the main thread can be a zombie while other threads still own files.
      const status = await readText(`/proc/${pid}/status`, "utf8").catch(() => "")
      if (/(?:^|\n)State:[ \t]+Z\b/u.test(status) && /(?:^|\n)Threads:[ \t]+1\n/u.test(status)) exited.add(pid)
    }
  }
  const active = (proc) => !exited.has(proc.pid)
  return { processes: processes.filter(active), missed, cwdReadable: true, unreadable: mine.filter(active).map(({ pid, command }) => ({ pid, command })) }
}

/**
 * Two process tables `settle` apart, keeping only the processes in both: a short-lived process, such as a Git status an
 * app polls in every worktree, is not working in a lane. Something that persists still counts, also when its command
 * changed, or when it had just started and the first list `missed` it.
 */
export async function steadyProcesses(list, settle) {
  const first = await list()
  await settle()
  const seen = new Set([...first.processes.map((proc) => proc.pid), ...(first.missed ?? [])])
  const second = await list(seen)
  const steady = (proc) => seen.has(proc.pid)
  return { ...second, processes: second.processes.filter(steady), unreadable: second.unreadable.filter(steady) }
}

/** The real process table, desk cards, Git and gh for `lanes plan`, with `env` for every command. */
export function hostLanes(env, platform = process.platform) {
  const git = (cwd, args, options) => reachesRemote(args)
    ? spawnGitAsync("git", args, { cwd, env, timeout: options?.timeoutMs ?? 60_000, windowsHide: true }).then(({ status, stdout, stderr, error }) => ({ ok: status === 0, stdout: stdout.trim(), stderr: (stderr || error?.message || "").trim() }))
    : runCommand("git", args, { cwd, env: args[0] === "status" ? readOnlyEnv(env) : env, ...options })
  return {
    listProcesses: () => steadyProcesses((previous) => listLaneProcesses({ platform, uid: process.getuid?.(), readLink: readlink, readDir: readdir, previous }), () => new Promise((resolve) => setTimeout(resolve, 3000))),
    readCards: (desks) => readDeskCards(desks.map((desk) => desk.replace(/^~(?=$|[\\/])/u, os.homedir())), { git }),
    git,
    gh: (cwd, args) => runCommand("gh", args, { cwd, env }),
  }
}

/**
 * Every `task.md` each desk has pushed, read from its upstream after a fetch, so a card only on origin is found and a
 * done that was never pushed is not. Four git commands a desk. A desk that cannot be read is reported, never skipped.
 */
export async function readDeskCards(desks, { git }) {
  const cards = []
  const problems = []
  for (const desk of desks) {
    const fetch = await git(desk, ["fetch", "--quiet", "--prune"])
    if (!fetch.ok) { problems.push(`desk ${desk} is unreadable: git fetch said ${fetch.stderr}`); continue }
    const top = await git(desk, ["rev-parse", "--show-toplevel"])
    const listed = top.ok ? await git(desk, ["ls-tree", "-r", "-z", "--name-only", "--full-name", "@{upstream}", "--", "."]) : top
    if (!listed.ok) { problems.push(`desk ${desk} is unreadable: git said ${listed.stderr}`); continue }
    const names = listed.stdout.split("\0").filter((name) => /(?:^|\/)task\.md$/u.test(name) && !name.split("/").some((part) => part.startsWith(".") || part === "node_modules"))
    if (!names.length) continue
    const batch = await git(desk, ["cat-file", "--batch"], { input: names.map((name) => `@{upstream}:${name}\n`).join(""), raw: true })
    if (!batch.ok) { problems.push(`desk ${desk} is unreadable: git cat-file said ${batch.stderr}`); continue }
    let at = 0
    for (const name of names) {
      const end = batch.stdout.indexOf(10, at)
      const size = Number(/^\S+ blob (\d+)$/u.exec(batch.stdout.subarray(at, end).toString())?.[1] ?? Number.NaN)
      if (!Number.isFinite(size)) { problems.push(`desk ${desk} is unreadable: git cat-file gave no card for ${name}`); break }
      cards.push({ desk, file: path.join(top.stdout, ...name.split("/")), text: batch.stdout.subarray(end + 1, end + 1 + size).toString() })
      at = end + 1 + size + 1
    }
  }
  return { cards, problems }
}

/** The linked worktree `dir` is in, from its `.git` file, with no process started: null for a primary checkout or none. */
async function worktreeOf(dir, readText) {
  for (let top = dir; ; top = path.dirname(top)) {
    const pointer = await readText(path.join(top, ".git")).catch((error) => (error.code === "ENOENT" || error.code === "ENOTDIR" ? undefined : null))
    if (pointer === null) return null
    if (pointer !== undefined) {
      const gitdir = /^gitdir: (.+)$/mu.exec(pointer)?.[1]?.trim()
      if (!gitdir) return null
      const admin = path.resolve(top, gitdir)
      const common = await readText(path.join(admin, "commondir")).then((text) => path.resolve(admin, text.trim()), () => null)
      return common && !samePath(admin, common) ? { top, common, admin } : null
    }
    if (path.dirname(top) === top) return null
  }
}

/**
 * Groups processes into lanes. A lane is a linked worktree some process runs in; its members are the processes working
 * in it or holding a file open there, its roots the members whose parent is not one, and an agent root one whose command
 * is an agent's. Primary checkouts are never lanes.
 */
async function findLanes(processes, { readText }) {
  const byPid = new Map(processes.map((proc) => [proc.pid, proc]))
  const lanes = new Map()
  const seen = new Map()
  for (const proc of processes) {
    if (!proc.cwd) continue
    if (!seen.has(proc.cwd)) seen.set(proc.cwd, await worktreeOf(proc.cwd, readText))
    const tree = seen.get(proc.cwd)
    if (tree && !lanes.has(tree.top)) lanes.set(tree.top, { worktree: tree.top, common: tree.common, admin: tree.admin })
  }
  const descendants = (root, members) => {
    const out = [root]
    for (let i = 0; i < out.length; i += 1) for (const proc of members) if (proc.ppid === out[i].pid && proc.pid !== proc.ppid) out.push(proc)
    return out
  }
  for (const lane of lanes.values()) {
    const inside = (file) => insidePath(lane.worktree, file)
    const members = processes.filter((proc) => (proc.cwd && inside(proc.cwd)) || (proc.files ?? []).some(inside))
    const memberPids = new Set(members.map((proc) => proc.pid))
    const roots = members.filter((proc) => !memberPids.has(byPid.get(proc.ppid)?.pid))
    // A terminal's shell that runs an agent (Orca, Terminal) belongs to the lane; a shell running no agent is someone else's.
    const agentRoots = roots.filter((proc) => AGENT.test(proc.command) || (SHELL.test(proc.command) && descendants(proc, members).some((each) => AGENT.test(each.command))))
    lane.agents = agentRoots.map((root) => descendants(root, members).find((each) => AGENT.test(each.command))).map(({ pid, command }) => ({ pid, command: command.slice(0, 120) }))
    const owned = agentRoots.flatMap((root) => descendants(root, members))
    const ownedPids = new Set(owned.map((proc) => proc.pid))
    lane.foreign = members.filter((proc) => !ownedPids.has(proc.pid)).map(({ pid, command }) => ({ pid, command: command.slice(0, 120) }))
    lane.rssKb = owned.reduce((sum, proc) => sum + proc.rssKb, 0)
  }
  return [...lanes.values()].sort((a, b) => a.worktree.localeCompare(b.worktree, "en"))
}

/** The pushed card is done with every step settled, and the desk's copy on disk says the same (or is not there yet). */
async function cardVerdict(card, { readText }) {
  const { data } = parseFrontmatterLite(card.text)
  if (data.status !== "done") return { done: false, why: `its card ${card.file} is ${data.status ?? "without a status"} on its desk's upstream` }
  const steps = readSteps(card.text)
  if (steps.found && steps.reason) return { done: false, why: `its card ${card.file} is done but its steps table cannot be read (${steps.reason})` }
  const open = steps.found ? steps.rows.filter((row) => !SETTLED.includes(row.state)) : []
  if (open.length) return { done: false, why: `its card ${card.file} is done but step ${open.map((row) => `${row.id} is ${row.state}`).join(", ")}` }
  const disk = await readText(card.file).catch((error) => (error.code === "ENOENT" ? card.text : error))
  if (disk instanceof Error) return { done: false, why: `its card ${card.file} on disk is unreadable: ${disk.message}` }
  if (disk.trim() !== card.text.trim()) return { done: false, why: `its card ${card.file} on disk differs from what its desk pushed` }
  return { done: true }
}

/** Reads once per repository (fetch, stash list), shared by every lane of it in this run. */
const once = (memo, key, read) => {
  if (!memo.has(key)) memo.set(key, read())
  return memo.get(key)
}

/** One lane's verdict: `{ worktree, end, why, fix, ... }`. Git and gh run only for a lane a pushed done card names. */
async function judgeLane(lane, { git, gh, cards, memo, exists, readText }) {
  const hold = (why, fix) => ({ ...lane, end: false, why, fix })
  const named = (procs) => procs.map((proc) => `${proc.pid} ${proc.command.split(" ")[0].split(/[\\/]/u).pop()}`).join(", ")
  if (lane.agents.length === 0) return hold(`no agent session runs in it, only pid ${named(lane.foreign)}`, "A sweep ends only an agent's lane; check that process and the worktree by hand.")
  if (lane.agents.length > 1) return hold(`${lane.agents.length} agent sessions run in it (pid ${lane.agents.map((agent) => agent.pid).join(", ")})`, "End the sessions you no longer need yourself; a sweep ends only a lane with one agent.")
  if (lane.foreign.length) return hold(`another process works in it or has a file open there (pid ${named(lane.foreign)})`, "Close that process or move it out of the worktree, then plan again.")
  for (const marker of IN_PROGRESS) {
    if (await exists(path.join(lane.admin, marker))) return hold(`a Git ${marker} is in progress`, "Finish or abort that Git operation in the lane first.")
  }
  const records = (row) => row.identity.startsWith("worktree:") && samePath(row.identity.slice("worktree:".length).replace(/[\\/]+$/u, ""), lane.worktree)
  const linked = cards.filter((card) => (readResources(card.text).rows ?? []).some(records))
  if (!linked.length) return hold("nothing says its work is finished: no card its desk pushed names this worktree", `A merged pull request is not enough. Its agent records worktree:${lane.worktree} on its card and marks the card done when the work is finished.`)
  for (const each of linked) {
    const verdict = await cardVerdict(each, { readText })
    if (!verdict.done) return hold(verdict.why, "Finish the card's open work, or mark the step dropped with a reason, then commit and push the card.")
  }
  const fetch = await once(memo, `fetch ${lane.common}`, () => git(lane.worktree, ["fetch", "--quiet", "--prune"]))
  if (!fetch.ok) return hold(`git fetch failed, so its remote state is unknown (${fetch.stderr})`, "Fix the fetch (network, credentials or remote) and plan again.")
  const status = await git(lane.worktree, ["status", "--porcelain=v2", "--branch", "--untracked-files=all"])
  if (!status.ok) return hold(`git status failed (${status.stderr})`, "Check the worktree with git status yourself.")
  const header = (key) => status.stdout.split("\n").find((line) => line.startsWith(`# branch.${key} `))?.slice(`# branch.${key} `.length)
  const changes = status.stdout.split("\n").filter((line) => line && !line.startsWith("#"))
  if (changes.length) return hold(`it has uncommitted changes (${plural(changes.length, "path")})`, "Commit and push them, or discard them, in the lane.")
  const branch = header("head")
  const head = header("oid")
  if (!branch || branch === "(detached)") return hold("its HEAD is detached, so no branch or pull request can vouch for it", "Check out its branch, or end the lane by hand after checking its commits.")
  if (!/^[0-9a-f]{40,64}$/u.test(head ?? "")) return hold(`its HEAD is unreadable (git status said ${head ?? "nothing"})`, "Check the worktree with git log yourself.")
  const stashes = await once(memo, `stash ${lane.common}`, () => git(lane.worktree, ["stash", "list", "--format=%gs"]))
  if (!stashes.ok) return hold(`git stash list failed (${stashes.stderr})`, "Check git stash list yourself.")
  const stashBranches = stashes.stdout ? stashes.stdout.split("\n").map((subject) => /^(?:WIP on|On) ([^:]+):/u.exec(subject)?.[1] ?? null) : []
  if (stashBranches.includes(branch)) return hold(`a stash holds work from ${branch}`, "Apply or drop that stash (git stash list), then plan again.")
  if (stashBranches.some((name) => name === null || name === "(no branch)")) return hold("a stash in this repository names no branch, so it could be this lane's", "Apply or drop that stash (git stash list), then plan again.")
  const ahead = Number(/^\+(\d+) /u.exec(header("ab") ?? "")?.[1] ?? 0)
  if (ahead) return hold(`${plural(ahead, "commit")} ahead of its upstream`, "Push them and plan again.")
  const unpushed = await git(lane.worktree, ["rev-list", "--count", "HEAD", "--not", "--remotes"])
  if (!unpushed.ok) return hold(`unpushed commits are unknown: git said ${unpushed.stderr}`, "Check git log --branches --not --remotes yourself.")
  const prs = await gh(lane.worktree, ["pr", "list", "--head", branch, "--state", "all", "--limit", "50", "--json", "number,state,url,headRefOid,mergedAt"])
  let list
  try { list = prs.ok ? JSON.parse(prs.stdout) : null } catch { list = null }
  if (!Array.isArray(list)) return hold(`pull requests for ${branch} are unknown: gh said ${prs.stderr || "something that is not a list"}`, "Fix gh (gh auth status) and plan again; a lane whose pull request cannot be read is never ended.")
  const open = list.filter((pr) => pr.state === "OPEN")
  if (open.length) return hold(`pull request ${open.map((pr) => pr.url).join(", ")} is still open`, "Merge or close it first.")
  const last = list.reduce((best, pr) => (best === null || pr.number > best.number ? pr : best), null)
  if (last?.state === "CLOSED") return hold(`its last pull request ${last.url} was closed without merging`, "Decide whether that work is wanted; a closed pull request never ends a lane.")
  const mergedHere = last?.state === "MERGED" && last.headRefOid === head
  if (last?.state === "MERGED" && !mergedHere) return hold(`its last pull request ${last.url} merged ${last.headRefOid.slice(0, 12)} but HEAD is ${head.slice(0, 12)}`, "Push or open a pull request for the newer commits, or reset the branch to what merged.")
  // A merged pull request whose head is HEAD proves every commit reached GitHub, even when a squash merge's deleted branch leaves them on no remote here.
  if (!mergedHere && Number(unpushed.stdout) !== 0) return hold(`${plural(Number(unpushed.stdout), "commit")} on HEAD reached no remote`, "Push them and plan again.")
  const landed = mergedHere ? `; pull request ${last.url} merged exactly this HEAD` : ""
  return { ...lane, end: true, why: `its card${linked.length > 1 ? "s" : ""} ${linked.map((card) => card.file).join(", ")} ${linked.length > 1 ? "are" : "is"} done and pushed with every step settled${landed}; tree clean, nothing unpushed, no stash for ${branch}, no open pull request`, fix: null }
}

/** The plan: each lane's verdict and the lines `lanes plan` prints. */
export async function planLanes({ processes, cwdReadable = true, unreadable = [], git, gh, cards = [], cardProblems = [], concurrency = 4, exists = pathExists, readText = (file) => readFile(file, "utf8") }) {
  if (!cwdReadable) return { end: [], hold: [], status: ["lanes: this host cannot show each process's working folder (Windows), so no lane can be proven free and none would end; end lanes from their own sessions."] }
  const lanes = await findLanes(processes, { readText })
  const memo = new Map()
  const verdicts = new Array(lanes.length)
  let next = 0
  const worker = async () => {
    while (next < lanes.length) {
      const index = next++
      try { verdicts[index] = await judgeLane(lanes[index], { git, gh, cards, memo, exists, readText }) } catch (error) {
        verdicts[index] = { ...lanes[index], end: false, why: `the check failed (${error.message})`, fix: "Plan again; report it if it repeats." }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker))
  const unknown = unreadable.slice(0, 3).map((proc) => `${proc.pid} ${proc.command.split(/\s/u)[0]}`).join(", ")
  const held = (lane) => {
    if (!lane.end) return lane
    if (unreadable.length) return { ...lane, end: false, why: `a process of yours may be working here: its folders are unreadable (${unknown}${unreadable.length > 3 ? ", …" : ""})`, fix: "Plan again; if it repeats, check those processes with lsof -p <pid> or /proc/<pid>/cwd." }
    // A desk that could not be read may hold a card for this lane that is not done.
    if (cardProblems.length) return { ...lane, end: false, why: `a desk is unreadable, so a card naming this lane may be open (${cardProblems[0]})`, fix: "Fix that desk's fetch or upstream and plan again." }
    return lane
  }
  const end = verdicts.map(held).filter((lane) => lane.end)
  const hold = verdicts.map(held).filter((lane) => !lane.end)
  const freed = end.reduce((sum, lane) => sum + lane.rssKb, 0)
  const status = [
    `lanes: ${end.length} of ${verdicts.length} would end, freeing about ${gb(freed)}; ${hold.length} held. Nothing was ended or removed.`,
    ...end.map((lane) => `would end ${lane.worktree} (pid ${lane.agents[0].pid}, ${gb(lane.rssKb)}): ${lane.why}`),
    ...hold.map((lane) => `hold ${lane.worktree}: ${lane.why}. ${lane.fix}`),
    ...cardProblems.map((problem) => `cards: ${problem}; no lane ends until every desk can be read`),
  ]
  return { end, hold, status }
}

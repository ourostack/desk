// Which lanes on this host are delivered and may end: `drains.js lanes plan`. A lane is a linked Git worktree with one
// agent session (claude, codex, copilot or agency) running in it. It may end only on positive proof read fresh from Git,
// GitHub and the desk: its card is done with every step settled, or its last pull request merged with exactly this HEAD;
// and in both cases the tree is clean, every commit is on a remote, no stash names its branch, no pull request for it is
// open and nothing but its own agent runs inside it. Any signal that is missing, unknown or errors holds the lane and
// says what to do. Nothing here writes: the plan names what would end and why, and ending is a separate step.
import { execFile } from "node:child_process"
import { access, readdir, readFile, readlink } from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import { parseFrontmatterLite } from "../desk/frontmatter-lite.js"
import { readResources } from "../desk/resources.js"
import { readSteps, SETTLED } from "../desk/steps.js"
import { AxError } from "../lib/ouro-ui/registry/ouro/ax/problem.ts"
import { insidePath, samePath } from "./native-path.js"

const AGENT = /(?:^|[\\/])(?:claude|codex|copilot|agency)(?:\.exe)?(?:\s|$)/u
const SHELL = /^-?(?:\S*[\\/])?(?:zsh|bash|sh|fish|login|pwsh|powershell)(?:\.exe)?(?:\s|$)/u
const IN_PROGRESS = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "BISECT_LOG"]
const pathExists = (file) => access(file).then(() => true, (error) => (error.code === "ENOENT" ? false : Promise.reject(error)))
const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`
const gb = (kb) => `${(kb / 1024 / 1024).toFixed(1)} GB`

/** Runs a command and never throws: `{ ok, stdout, stderr }`. */
export function runCommand(file, args, { cwd, env = process.env, timeoutMs = 60_000 } = {}) {
  return new Promise((resolve) => {
    execFile(file, args, { cwd, env, timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      resolve({ ok: !error, stdout: String(stdout).trim(), stderr: (stderr || error?.message || "").trim() })
    })
  })
}

/**
 * This host's processes as `{ pid, ppid, rssKb, command, cwd }`; `cwd` is null where it cannot be read. `unreadable` lists
 * this user's processes that are still alive but whose working folder could not be read: any of them may be working in
 * a lane, so the plan ends nothing while there are some. Other users' processes cannot be read and are not counted.
 */
export async function listLaneProcesses({ platform, uid, run = runCommand, readLink }) {
  if (platform === "win32") return { processes: [], cwdReadable: false, unreadable: [] }
  const ps = await run("ps", ["-axo", "pid=,ppid=,uid=,rss=,command="])
  if (!ps.ok) throw new AxError({ code: "process-list-failed", exit: 1, thing: "lanes plan", problem: `ps could not list this host's processes (${ps.stderr}), so no lane was judged`, fix: "Run ps -axo pid=,ppid=,uid=,rss=,command= yourself to see why it fails, then run lanes plan again." })
  const cwds = new Map()
  const failed = new Set()
  if (platform === "darwin") {
    const lsof = await run("lsof", ["-a", "-d", "cwd", "-Fpn"])
    let pid = null
    for (const line of lsof.stdout.split("\n")) {
      if (line.startsWith("p")) pid = Number(line.slice(1))
      else if (line.startsWith("n") && pid !== null) cwds.set(pid, line.slice(1))
    }
  }
  const processes = []
  for (const line of ps.stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/u.exec(line)
    if (!match) continue
    const pid = Number(match[1])
    let cwd = cwds.get(pid) ?? null
    if (platform === "linux") cwd = await readLink(`/proc/${pid}/cwd`).catch((error) => { if (error.code !== "ENOENT") failed.add(pid); return null })
    else if (cwd === null) failed.add(pid)
    processes.push({ pid, ppid: Number(match[2]), uid: Number(match[3]), rssKb: Number(match[4]), command: match[5], cwd })
  }
  const mine = processes.filter((proc) => proc.uid === uid && failed.has(proc.pid))
  // A process that exited between ps and lsof has no working folder to read; only one still alive is unknown.
  const alive = mine.length ? await run("ps", ["-o", "pid=", "-p", mine.map((proc) => proc.pid).join(",")]) : { stdout: "" }
  const living = new Set(alive.stdout.split(/\s+/u).filter(Boolean).map(Number))
  return { processes, cwdReadable: true, unreadable: mine.filter((proc) => living.has(proc.pid)).map(({ pid, command }) => ({ pid, command })) }
}

/**
 * Two process tables `settle` apart, keeping only the processes in both with the same command: a short-lived process,
 * such as a Git status an app polls in every worktree, is not working in a lane. Something that persists still counts.
 */
export async function steadyProcesses(list, settle) {
  const first = await list()
  await settle()
  const second = await list()
  const seen = new Set(first.processes.map((proc) => `${proc.pid} ${proc.command}`))
  const steady = (proc) => seen.has(`${proc.pid} ${proc.command}`)
  return { ...second, processes: second.processes.filter(steady), unreadable: second.unreadable.filter(steady) }
}

/** The real process table, desk cards, Git and gh for `lanes plan`, with `env` for every command. */
export function hostLanes(env, platform = process.platform) {
  return {
    listProcesses: () => steadyProcesses(() => listLaneProcesses({ platform, uid: process.getuid?.(), readLink: readlink }), () => new Promise((resolve) => setTimeout(resolve, 3000))),
    readCards: (desks) => readDeskCards(desks.map((desk) => desk.replace(/^~(?=$|[\\/])/u, os.homedir()))),
    git: (cwd, args) => runCommand("git", args, { cwd, env }),
    gh: (cwd, args) => runCommand("gh", args, { cwd, env }),
  }
}

/** Every `task.md` under each desk with its text, for the card path. An unreadable desk is reported, not skipped silently. */
export async function readDeskCards(desks, { read = (file) => readFile(file, "utf8"), list = (dir) => readdir(dir, { withFileTypes: true }) } = {}) {
  const cards = []
  const problems = []
  const walk = async (dir, depth, desk) => {
    let entries
    try { entries = await list(dir) } catch (error) { problems.push(`desk folder ${dir} could not be read (${error.message})`); return }
    for (const entry of entries) {
      const file = path.join(dir, entry.name)
      if (entry.isFile() && entry.name === "task.md") {
        try { cards.push({ desk, file, text: await read(file) }) } catch (error) { problems.push(`card ${file} could not be read (${error.message})`) }
      } else if (entry.isDirectory() && depth < 6 && !entry.name.startsWith(".") && entry.name !== "node_modules") await walk(file, depth + 1, desk)
    }
  }
  for (const desk of desks) await walk(desk, 0, desk)
  return { cards, problems }
}

/**
 * Groups processes into lanes. A lane is the linked worktree a process runs in; its roots are the processes in it whose
 * parent is not, and an agent root is one whose command is an agent's. Primary checkouts are never lanes.
 */
export async function findLanes(processes, { git }) {
  const byPid = new Map(processes.map((proc) => [proc.pid, proc]))
  const tops = new Map()
  const worktreeOf = async (cwd) => {
    if (!tops.has(cwd)) {
      const out = await git(cwd, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir", "--absolute-git-dir"])
      const [top, common, admin] = out.ok ? out.stdout.split("\n") : []
      tops.set(cwd, top && common && admin && !samePath(admin, common) ? { top, common, admin } : null)
    }
    return tops.get(cwd)
  }
  const lanes = new Map()
  for (const proc of processes) {
    if (!proc.cwd) continue
    const tree = await worktreeOf(proc.cwd)
    if (!tree) continue
    if (!lanes.has(tree.top)) lanes.set(tree.top, { worktree: tree.top, common: tree.common, admin: tree.admin, members: [] })
    lanes.get(tree.top).members.push(proc)
  }
  const descendants = (root) => {
    const out = [root]
    for (let i = 0; i < out.length; i += 1) for (const proc of processes) if (proc.ppid === out[i].pid && proc.pid !== proc.ppid) out.push(proc)
    return out
  }
  for (const lane of lanes.values()) {
    const inside = (proc) => proc?.cwd && insidePath(lane.worktree, proc.cwd)
    const roots = lane.members.filter((proc) => !inside(byPid.get(proc.ppid)))
    // A terminal's shell that runs an agent (Orca, Terminal) belongs to the lane; a shell running no agent is someone else's.
    const agentRoots = roots.filter((proc) => AGENT.test(proc.command) || (SHELL.test(proc.command) && descendants(proc).some((each) => AGENT.test(each.command))))
    lane.agents = agentRoots.map((root) => descendants(root).find((each) => AGENT.test(each.command))).map(({ pid, command }) => ({ pid, command: command.slice(0, 120) }))
    const owned = agentRoots.flatMap(descendants)
    const ownedPids = new Set(owned.map((proc) => proc.pid))
    lane.foreign = lane.members.filter((proc) => !ownedPids.has(proc.pid)).map(({ pid, command }) => ({ pid, command: command.slice(0, 120) }))
    lane.rssKb = owned.reduce((sum, proc) => sum + proc.rssKb, 0)
    delete lane.members
  }
  return [...lanes.values()].sort((a, b) => a.worktree.localeCompare(b.worktree, "en"))
}

/** The card is done with every step settled, and its done status is committed (a done that is only on disk is not proof). */
async function cardVerdict(card, { git }) {
  const { data } = parseFrontmatterLite(card.text)
  if (data.status !== "done") return { done: false, why: `its card ${card.file} is ${data.status ?? "without a status"}` }
  const steps = readSteps(card.text)
  if (steps.found && steps.reason) return { done: false, why: `its card ${card.file} is done but its steps table cannot be read (${steps.reason})` }
  const open = steps.found ? steps.rows.filter((row) => !SETTLED.includes(row.state)) : []
  if (open.length) return { done: false, why: `its card ${card.file} is done but step ${open.map((row) => `${row.id} is ${row.state}`).join(", ")}` }
  const committed = await git(card.desk, ["status", "--porcelain", "--", card.file])
  if (!committed.ok) return { done: false, why: `Git could not say whether card ${card.file} is committed (${committed.stderr})` }
  if (committed.stdout) return { done: false, why: `its card ${card.file} has uncommitted changes, so its done is not yet recorded` }
  return { done: true }
}

/** Every lane's verdict: `{ worktree, end, why, fix, ... }`. `fetched` remembers repositories already fetched this run. */
export async function judgeLane(lane, { git, gh, cards, fetched, exists }) {
  const hold = (why, fix) => ({ ...lane, end: false, why, fix })
  const named = (procs) => procs.map((proc) => `${proc.pid} ${proc.command.split(" ")[0].split(/[\\/]/u).pop()}`).join(", ")
  if (lane.agents.length === 0) return hold(`no agent session runs in it, only pid ${named(lane.foreign)}`, "A sweep ends only an agent's lane; check that process and the worktree by hand.")
  if (lane.agents.length > 1) return hold(`${lane.agents.length} agent sessions run in it (pid ${lane.agents.map((agent) => agent.pid).join(", ")})`, "End the sessions you no longer need yourself; a sweep ends only a lane with one agent.")
  if (lane.foreign.length) return hold(`another process works in it (pid ${named(lane.foreign)})`, "Close that process or move it out of the worktree, then plan again.")
  for (const marker of IN_PROGRESS) {
    if (await exists(path.join(lane.admin, marker))) return hold(`a Git ${marker} is in progress`, "Finish or abort that Git operation in the lane first.")
  }
  if (!fetched.has(lane.common)) fetched.set(lane.common, git(lane.worktree, ["fetch", "--quiet", "--prune"]))
  const fetch = await fetched.get(lane.common)
  if (!fetch.ok) return hold(`git fetch failed, so its remote state is unknown (${fetch.stderr})`, "Fix the fetch (network, credentials or remote) and plan again.")
  const status = await git(lane.worktree, ["status", "--porcelain=v1", "--untracked-files=all"])
  if (!status.ok) return hold(`git status failed (${status.stderr})`, "Check the worktree with git status yourself.")
  if (status.stdout) return hold(`it has uncommitted changes (${plural(status.stdout.split("\n").length, "path")})`, "Commit and push them, or discard them, in the lane.")
  const branch = await git(lane.worktree, ["symbolic-ref", "--quiet", "--short", "HEAD"])
  if (!branch.ok || !branch.stdout) return hold("its HEAD is detached, so no branch or pull request can vouch for it", "Check out its branch, or end the lane by hand after checking its commits.")
  const head = await git(lane.worktree, ["rev-parse", "HEAD"])
  if (!head.ok) return hold(`git rev-parse HEAD failed (${head.stderr})`, "Check the worktree with git log yourself.")
  const stashes = await git(lane.worktree, ["stash", "list", "--format=%gs"])
  if (!stashes.ok) return hold(`git stash list failed (${stashes.stderr})`, "Check git stash list yourself.")
  const stashBranches = stashes.stdout ? stashes.stdout.split("\n").map((subject) => /^(?:WIP on|On) ([^:]+):/u.exec(subject)?.[1] ?? null) : []
  if (stashBranches.includes(branch.stdout)) return hold(`a stash holds work from ${branch.stdout}`, "Apply or drop that stash (git stash list), then plan again.")
  if (stashBranches.some((name) => name === null || name === "(no branch)")) return hold("a stash in this repository names no branch, so it could be this lane's", "Apply or drop that stash (git stash list), then plan again.")
  const unpushed = await git(lane.worktree, ["rev-list", "--count", "HEAD", "--not", "--remotes"])
  if (!unpushed.ok) return hold(`Git could not count unpushed commits (${unpushed.stderr})`, "Check git log --branches --not --remotes yourself.")
  const upstream = await git(lane.worktree, ["rev-list", "--count", "@{upstream}..HEAD"])
  const prs = await gh(lane.worktree, ["pr", "list", "--head", branch.stdout, "--state", "all", "--limit", "50", "--json", "number,state,url,headRefOid,mergedAt"])
  let list
  try { list = prs.ok ? JSON.parse(prs.stdout) : null } catch { list = null }
  if (!Array.isArray(list)) return hold(`gh could not list pull requests for ${branch.stdout} (${prs.stderr || "unreadable answer"})`, "Fix gh (gh auth status) and plan again; a lane whose pull request cannot be read is never ended.")
  const open = list.filter((pr) => pr.state === "OPEN")
  if (open.length) return hold(`pull request ${open.map((pr) => pr.url).join(", ")} is still open`, "Merge or close it first.")
  const last = list.reduce((best, pr) => (best === null || pr.number > best.number ? pr : best), null)
  const records = (row) => row.identity.startsWith("worktree:") && samePath(row.identity.slice("worktree:".length).replace(/[\\/]+$/u, ""), lane.worktree)
  const linked = cards.filter((card) => (readResources(card.text).rows ?? []).some(records))
  let card = null
  for (const each of linked) {
    const verdict = await cardVerdict(each, { git })
    if (!verdict.done) return hold(verdict.why, "Finish the card's open work, or mark the step dropped with a reason, and commit the card.")
    card = each.file
  }
  let proof
  if (last?.state === "MERGED" && last.headRefOid === head.stdout) proof = `pull request ${last.url} merged exactly this HEAD`
  else if (last?.state === "MERGED") return hold(`its last pull request ${last.url} merged ${last.headRefOid.slice(0, 12)} but HEAD is ${head.stdout.slice(0, 12)}`, "Push or open a pull request for the newer commits, or reset the branch to what merged.")
  else if (last) return hold(`its last pull request ${last.url} was closed without merging`, "Decide whether that work is wanted; a closed pull request never ends a lane.")
  else if (card) proof = `its card ${card} is done with every step settled`
  else return hold(`no pull request for ${branch.stdout} and no desk card records this worktree`, "Open a pull request, or record the worktree on its card (task_update resource) and finish the card.")
  // A merged pull request whose head is HEAD proves every commit reached GitHub, even when a squash merge's deleted branch leaves them on no remote here.
  if (!proof.startsWith("pull request") && Number(unpushed.stdout) !== 0) return hold(`${plural(Number(unpushed.stdout), "commit")} on HEAD reached no remote`, "Push them and plan again.")
  if (upstream.ok && Number(upstream.stdout) !== 0) return hold(`${plural(Number(upstream.stdout), "commit")} ahead of its upstream`, "Push them and plan again.")
  return { ...lane, end: true, why: `${proof}; tree clean, nothing unpushed, no stash for ${branch.stdout}, no open pull request`, fix: null }
}

/** The plan: each lane's verdict and the lines `lanes plan` prints. */
export async function planLanes({ processes, cwdReadable = true, unreadable = [], git, gh, cards = [], cardProblems = [], concurrency = 4, exists = pathExists }) {
  if (!cwdReadable) return { end: [], hold: [], status: ["lanes: this host cannot show each process's working folder (Windows), so no lane can be proven free and none would end; end lanes from their own sessions."] }
  const lanes = await findLanes(processes, { git })
  const fetched = new Map()
  const verdicts = new Array(lanes.length)
  let next = 0
  const worker = async () => {
    while (next < lanes.length) {
      const index = next++
      try { verdicts[index] = await judgeLane(lanes[index], { git, gh, cards, fetched, exists }) } catch (error) {
        verdicts[index] = { ...lanes[index], end: false, why: `the check failed (${error.message})`, fix: "Plan again; report it if it repeats." }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker))
  const unknown = unreadable.slice(0, 3).map((proc) => `${proc.pid} ${proc.command.split(/\s/u)[0]}`).join(", ")
  const held = (lane) => (lane.end && unreadable.length ? { ...lane, end: false, why: `a process of yours whose working folder could not be read may be working here (${unknown}${unreadable.length > 3 ? ", …" : ""})`, fix: "Plan again; if it repeats, check those processes with lsof -p <pid> or /proc/<pid>/cwd." } : lane)
  const end = verdicts.map(held).filter((lane) => lane.end)
  const hold = verdicts.map(held).filter((lane) => !lane.end)
  const freed = end.reduce((sum, lane) => sum + lane.rssKb, 0)
  const status = [
    `lanes: ${end.length} of ${verdicts.length} would end, freeing about ${gb(freed)}; ${hold.length} held. Nothing was ended or removed.`,
    ...end.map((lane) => `would end ${lane.worktree} (pid ${lane.agents[0].pid}, ${gb(lane.rssKb)}): ${lane.why}`),
    ...hold.map((lane) => `hold ${lane.worktree}: ${lane.why}. ${lane.fix}`),
    ...cardProblems.map((problem) => `cards: ${problem}; lanes it might record hold unless their pull request proves them`),
  ]
  return { end, hold, status }
}

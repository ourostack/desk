// `drains.js lanes plan`: a lane ends only on positive proof that its work is finished and saved, and every missing,
// unknown or failing signal holds it. Git, gh, the files and the process table are fakes, so each auto-archive kind of
// bug is one fixture; the desk's cards are read from a real Git repository and its upstream.
import assert from "node:assert/strict"
import { test } from "node:test"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs"
import { readdir, readlink } from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import { removeTreeSync } from "../_remove_tree.js"
import { runDrainsCli } from "../../../../../plugins/desk/mcp/src/runtime/drains-cli.js"
import { hostLanes, listLaneProcesses, planLanes, readDeskCards, runCommand, steadyProcesses } from "../../../../../plugins/desk/mcp/src/runtime/lanes.js"

const WT = "/w/repo-lane"
const HEAD = "a".repeat(40)
const CARD = "/d/tracks/t/tasks/c/task.md"
const MERGED = [{ number: 7, state: "MERGED", url: "https://github.com/o/r/pull/7", headRefOid: HEAD, mergedAt: "2026-12-22T10:00:00Z" }]
const agent = (cwd = WT) => [
  { pid: 1, ppid: 0, rssKb: 10, command: "/Applications/App", cwd: "/" },
  { pid: 10, ppid: 1, rssKb: 1024 * 1024, command: "/u/bin/claude --keep-open", cwd },
  { pid: 11, ppid: 10, rssKb: 2048, command: "/bin/bash -c npm test", cwd },
]
const v2 = ({ head = "lane", oid = HEAD, ab = "+0 -0", lines = [] } = {}) => [`# branch.oid ${oid}`, head && `# branch.head ${head}`, "# branch.upstream origin/lane", ab && `# branch.ab ${ab}`, ...lines].filter(Boolean).join("\n")
const STATUS = "status --porcelain=v2 --branch --untracked-files=all"
const error = (code) => Object.assign(new Error(code), { code })
// Paths are compared in POSIX spelling, so the fixtures read the same on Windows.
const posix = (file) => file.replace(/\\/gu, "/").replace(/^[A-Za-z]:/u, "")

const card = (status, steps, worktree = WT) => ({
  desk: "/d",
  file: CARD,
  text: `---\nstatus: ${status}\n---\n\n## Steps\n\n| Step | Depends on | Repo | State | Evidence |\n|---|---|---|---|---|\n${steps.map(([id, state]) => `| ${id} | — | o/r | ${state} | — |`).join("\n")}\n\n## Resources\n\n| Exact resource / generation identity | Owning task / attempt / generation | Active writers / consumers | Intended disposition | Evidence pointer | Terminal disposition details |\n|---|---|---|---|---|---|\n| worktree:${worktree} | step one | — | removed-and-absent | — | — |\n`,
})
const DONE = card("done", [["one", "delivered"], ["two", "dropped"]])

// Answers for one healthy, finished lane; a test overrides one key to break one signal.
function fakes(over = {}, files = {}) {
  const answers = {
    "fetch --quiet --prune": { ok: true, stdout: "" },
    [STATUS]: { ok: true, stdout: v2() },
    "stash list --format=%gs": { ok: true, stdout: "" },
    "rev-list --count HEAD --not --remotes": { ok: true, stdout: "0" },
    pr: { ok: true, stdout: JSON.stringify(MERGED) },
    ...over,
  }
  const disk = {
    [`${WT}/.git`]: "gitdir: /w/repo/.git/worktrees/lane\n",
    "/w/repo/.git/worktrees/lane/commondir": "../..\n",
    [`${WT}2/.git`]: "gitdir: /w/repo/.git/worktrees/lane2\n",
    "/w/repo/.git/worktrees/lane2/commondir": "../..\n",
    ...files,
  }
  const calls = []
  const git = async (cwd, args) => {
    calls.push(args.join(" "))
    return answers[args.join(" ")] ?? { ok: false, stdout: "", stderr: `unexpected git ${args.join(" ")}` }
  }
  const gh = async (cwd, args) => {
    calls.push(`gh ${args[0]} ${args[1]}`)
    return answers.pr
  }
  const readText = async (file) => {
    const answer = disk[posix(file)]
    if (answer instanceof Error) throw answer
    if (answer === undefined) throw error("ENOENT")
    return answer
  }
  return { git, gh, calls, readText, exists: async () => false }
}

async function plan(over, { processes = agent(), cards = [DONE], files } = {}) {
  const deps = fakes(over, files)
  const result = await planLanes({ processes, ...deps, cards })
  return { ...result, calls: deps.calls }
}

test("a lane whose pushed card is done, with its pull request merged at HEAD, a clean tree and nothing unpushed, would end", async () => {
  const { end, hold, status } = await plan()
  assert.equal(hold.length, 0)
  assert.equal(end[0].worktree, WT)
  assert.equal(end[0].agents[0].pid, 10)
  assert.match(status[0], /^lanes: 1 of 1 would end, freeing about 1\.0 GB; 0 held\. Nothing was ended or removed\.$/u)
  assert.match(status[1], /card \/d\/tracks\/t\/tasks\/c\/task\.md is done and pushed with every step settled; pull request https:\/\/github\.com\/o\/r\/pull\/7 merged exactly this HEAD/u)
})

test("a merged pull request at HEAD with a clean tree does not end a lane whose agent still has work: nothing says it finished", async () => {
  const { end, hold, calls } = await plan({}, { cards: [] })
  assert.equal(end.length, 0)
  assert.match(hold[0].why, /nothing says its work is finished: no card its desk pushed names this worktree/u)
  assert.match(hold[0].fix, /A merged pull request is not enough/u)
  assert.deepEqual(calls, [])
  const open = await plan({}, { cards: [card("doing", [["one", "delivered"], ["two", "in progress"]])] })
  assert.match(open.hold[0].why, /is doing on its desk's upstream/u)
})

test("a process with a file open in the worktree holds the lane, even when its working folder is elsewhere", async () => {
  const editor = { pid: 60, ppid: 1, rssKb: 1, command: "/usr/bin/vim", cwd: "/home/me", files: [`${WT}/src/notes.md`] }
  const { end, hold } = await plan({}, { processes: [...agent(), editor] })
  assert.equal(end.length, 0)
  assert.match(hold[0].why, /another process works in it or has a file open there \(pid 60 vim\)/u)
  const agentsChild = { pid: 12, ppid: 10, rssKb: 1, command: "node", cwd: "/tmp", files: [`${WT}/x`] }
  assert.equal((await plan({}, { processes: [...agent(), agentsChild] })).end.length, 1)
})

test("a card is judged by what its desk pushed: a copy on disk that differs or cannot be read holds the lane", async () => {
  const local = { [CARD]: DONE.text.replace("status: done", "status: doing") }
  assert.match((await plan({}, { files: local })).hold[0].why, /on disk differs from what its desk pushed/u)
  assert.equal((await plan({}, { files: { [CARD]: DONE.text } })).end.length, 1)
  assert.match((await plan({}, { files: { [CARD]: error("EACCES") } })).hold[0].why, /on disk is unreadable: EACCES/u)
})

test("a merged pull request with a local commit that was never pushed holds the lane", async () => {
  const { end, hold } = await plan({ [STATUS]: { ok: true, stdout: v2({ oid: "c".repeat(40) }) }, "rev-list --count HEAD --not --remotes": { ok: true, stdout: "1" } })
  assert.equal(end.length, 0)
  assert.match(hold[0].why, /merged aaaaaaaaaaaa but HEAD is cccccccccccc/u)
  assert.match(hold[0].fix, /Push or open a pull request/u)
})

test("a squash merge whose branch was deleted still ends: main's sha differs, but the merged head is HEAD itself", async () => {
  const { end } = await plan({ [STATUS]: { ok: true, stdout: v2({ ab: "" }) }, "rev-list --count HEAD --not --remotes": { ok: true, stdout: "3" } })
  assert.equal(end.length, 1)
})

test("a card marked done while a sibling step is still open holds the lane, even with its pull request merged", async () => {
  const { end, hold } = await plan({}, { cards: [card("done", [["one", "delivered"], ["two", "in progress"]])] })
  assert.equal(end.length, 0)
  assert.match(hold[0].why, /is done but step two is in progress/u)
})

test("a done card ends a lane with no pull request when every commit is on a remote; every card naming it must be done", async () => {
  const none = { pr: { ok: true, stdout: "[]" } }
  assert.doesNotMatch((await plan(none)).end[0].why, /pull request https/u)
  const unpushed = await plan({ ...none, "rev-list --count HEAD --not --remotes": { ok: true, stdout: "2" } })
  assert.match(unpushed.hold[0].why, /2 commits on HEAD reached no remote/u)
  const second = { ...DONE, file: "/d/tracks/t/tasks/d/task.md" }
  assert.match((await plan(none, { cards: [DONE, second] })).end[0].why, /cards .* are done and pushed/u)
  assert.match((await plan(none, { cards: [DONE, { ...card("todo", []), file: "/d/other.md" }] })).hold[0].why, /other\.md is todo/u)
})

test("a worktree another live process has as its cwd holds the lane; a terminal shell running the agent does not", async () => {
  const foreign = await plan({}, { processes: [...agent(), { pid: 50, ppid: 1, rssKb: 1, command: "/usr/bin/vim notes.md", cwd: `${WT}/src` }] })
  assert.match(foreign.hold[0].why, /\(pid 50 vim\)/u)
  const shell = await plan({}, { processes: [{ pid: 1, ppid: 0, rssKb: 1, command: "Orca", cwd: "/" }, { pid: 5, ppid: 1, rssKb: 1, command: "-zsh", cwd: WT }, { pid: 6, ppid: 5, rssKb: 1, command: "claude", cwd: WT }] })
  assert.equal(shell.end[0].agents[0].pid, 6)
  const bare = await plan({}, { processes: [{ pid: 1, ppid: 0, rssKb: 1, command: "Orca", cwd: "/" }, { pid: 5, ppid: 1, rssKb: 1, command: "-zsh", cwd: WT }] })
  assert.match(bare.hold[0].why, /no agent session runs in it, only pid 5 -zsh/u)
  const two = await plan({}, { processes: [...agent(), { pid: 20, ppid: 1, rssKb: 1, command: "codex", cwd: WT }] })
  assert.match(two.hold[0].why, /2 agent sessions run in it/u)
})

test("a stash from the lane's branch, or one that names no branch, holds it; another branch's stash does not", async () => {
  assert.match((await plan({ "stash list --format=%gs": { ok: true, stdout: "WIP on lane: abc fix" } })).hold[0].why, /a stash holds work from lane/u)
  assert.match((await plan({ "stash list --format=%gs": { ok: true, stdout: "something odd" } })).hold[0].why, /names no branch/u)
  assert.match((await plan({ "stash list --format=%gs": { ok: true, stdout: "WIP on (no branch): abc" } })).hold[0].why, /names no branch/u)
  assert.equal((await plan({ "stash list --format=%gs": { ok: true, stdout: "On other: wip" } })).end.length, 1)
})

test("Slugger's quiet worktrees each stay and say why: a stash, a never-pushed branch, a dirty file, a second live agent", async () => {
  const noUpstream = { [STATUS]: { ok: true, stdout: v2({ ab: "" }) }, "rev-list --count HEAD --not --remotes": { ok: true, stdout: "2" }, pr: { ok: true, stdout: "[]" } }
  const cases = [
    [{ "stash list --format=%gs": { ok: true, stdout: "WIP on lane: abc half done" } }, {}, /a stash holds work from lane/u],
    [noUpstream, { cards: [] }, /nothing says its work is finished/u],
    [noUpstream, {}, /2 commits on HEAD reached no remote/u],
    [{ [STATUS]: { ok: true, stdout: v2({ lines: ["1 .M N... 100644 100644 100644 a b src/a.js"] }) } }, {}, /uncommitted changes \(1 path\)/u],
    [{}, { processes: [...agent(), { pid: 21, ppid: 1, rssKb: 1, command: "/opt/homebrew/bin/copilot", cwd: WT }] }, /2 agent sessions run in it/u],
  ]
  for (const [over, options, why] of cases) {
    const { end, hold } = await plan(over, options)
    assert.equal(end.length, 0)
    assert.match(hold[0].why, why)
    assert.ok(hold[0].fix)
  }
})

test("a gh error, a failed fetch or any Git signal that fails holds the lane and says what to do", async () => {
  const failed = { ok: false, stdout: "", stderr: "boom" }
  const cases = [
    [{ pr: { ok: false, stdout: "", stderr: "HTTP 502" } }, /pull requests for lane are unknown: gh said HTTP 502/u],
    [{ pr: { ok: true, stdout: "not json" } }, /something that is not a list/u],
    [{ pr: { ok: true, stdout: "" } }, /something that is not a list/u],
    [{ "fetch --quiet --prune": failed }, /git fetch failed, so its remote state is unknown/u],
    [{ [STATUS]: failed }, /git status failed/u],
    [{ [STATUS]: { ok: true, stdout: v2({ lines: ["? new.txt"] }) } }, /uncommitted changes \(1 path\)/u],
    [{ [STATUS]: { ok: true, stdout: v2({ head: "(detached)" }) } }, /HEAD is detached/u],
    [{ [STATUS]: { ok: true, stdout: v2({ head: "" }) } }, /HEAD is detached/u],
    [{ [STATUS]: { ok: true, stdout: v2({ oid: "(initial)" }) } }, /HEAD is unreadable \(git status said \(initial\)\)/u],
    [{ [STATUS]: { ok: true, stdout: "# branch.head lane" } }, /HEAD is unreadable \(git status said nothing\)/u],
    [{ "stash list --format=%gs": failed }, /stash list failed/u],
    [{ "rev-list --count HEAD --not --remotes": failed }, /unpushed commits are unknown/u],
    [{ [STATUS]: { ok: true, stdout: v2({ ab: "+1 -0" }) } }, /1 commit ahead of its upstream/u],
    [{ pr: { ok: true, stdout: JSON.stringify([{ ...MERGED[0], number: 8, state: "OPEN" }, MERGED[0]]) } }, /is still open/u],
    [{ pr: { ok: true, stdout: JSON.stringify([{ ...MERGED[0], number: 9, state: "CLOSED" }, MERGED[0]]) } }, /closed without merging/u],
  ]
  for (const [over, why] of cases) {
    const { end, hold } = await plan(over)
    assert.equal(end.length, 0, String(why))
    assert.match(hold[0].why, why)
    assert.ok(hold[0].fix.length > 0)
  }
  const merging = fakes()
  const { hold } = await planLanes({ processes: agent(), ...merging, cards: [DONE], exists: async (file) => file.endsWith("MERGE_HEAD") })
  assert.match(hold[0].why, /a Git MERGE_HEAD is in progress/u)
})

test("a lane is found from the worktree's .git file with no process started; primary checkouts and odd folders are never lanes", async () => {
  const notLanes = [
    { [`${WT}/.git`]: error("EACCES") },
    { [`${WT}/.git`]: "not a pointer" },
    { "/w/repo/.git/worktrees/lane/commondir": error("ENOENT") },
    { "/w/repo/.git/worktrees/lane/commondir": "." },
    { [`${WT}/.git`]: error("ENOTDIR") },
  ]
  for (const files of notLanes) {
    const { end, hold } = await plan({}, { files })
    assert.equal(end.length + hold.length, 0, JSON.stringify(files))
  }
  const nested = await plan({}, { processes: agent(`${WT}/src/deep`) })
  assert.equal(nested.end[0].worktree, WT)
  assert.equal((await plan({}, { processes: [] })).status[0], "lanes: 0 of 0 would end, freeing about 0.0 GB; 0 held. Nothing was ended or removed.")
  const windows = await planLanes({ processes: [], cwdReadable: false, ...fakes() })
  assert.match(windows.status[0], /no lane can be proven free and none would end/u)
})

test("planning is idempotent and light: two plans at once agree, fetch and read stashes once a repository, and change nothing", async () => {
  const deps = fakes()
  const [a, b] = await Promise.all([planLanes({ processes: agent(), ...deps, cards: [DONE] }), planLanes({ processes: agent(), ...deps, cards: [DONE] })])
  assert.deepEqual(a.status, b.status)
  const reads = /^(?:status|stash list|rev-list|fetch|gh pr list)/u
  assert.deepEqual(deps.calls.filter((call) => !reads.test(call)), [])
  const once = fakes()
  const twoLanes = [...agent(), { pid: 30, ppid: 1, rssKb: 1, command: "claude", cwd: `${WT}2` }]
  assert.equal((await planLanes({ processes: twoLanes, ...once, cards: [DONE, { ...card("done", [], `${WT}2`), file: "/d/e.md" }] })).end.length, 2)
  assert.deepEqual(["fetch", "stash"].map((verb) => once.calls.filter((call) => call.startsWith(verb)).length), [1, 1])
  assert.equal(once.calls.length, 8)
})

test("drains.js lanes plan prints the plan as one JSON value, and refuses with what to do when processes cannot be listed", async () => {
  const deps = fakes()
  const lanes = { listProcesses: async () => ({ processes: agent(), cwdReadable: true }), readCards: async () => ({ cards: [DONE], problems: [] }), git: deps.git, gh: deps.gh, readText: deps.readText }
  let out = ""
  const io = { stdout: { write: (chunk) => { out += chunk } }, stderr: { write: () => {} } }
  const env = { HOME: "/nowhere", DESK_DRAINS_HOME: "/nowhere/drains" }
  await runDrainsCli({ argv: ["lanes", "plan", "--desk", "/d"], script: "/x/drains.js", env, io, lanes })
  const result = JSON.parse(out)
  assert.equal(result.end[0].worktree, WT)
  assert.equal(result.end[0].agent.pid, 10)
  assert.equal(result.end[0].fix, undefined)
  assert.equal(result.hold.length, 0)
  const home = mkdtempSync(path.join(os.tmpdir(), "lanes-home-"))
  try {
    const keepers = path.join(home, "ouroboros-skills", "desk", "drains")
    const seen = []
    const shell = { ...lanes, listProcesses: async () => ({ processes: [{ pid: 5, ppid: 1, rssKb: 1, command: "-zsh", cwd: WT }], cwdReadable: true }), readCards: async (desks) => { seen.push(desks); return { cards: [], problems: [] } } }
    out = ""
    await runDrainsCli({ argv: ["lanes", "plan"], script: "/x/drains.js", env: { XDG_STATE_HOME: home }, io, lanes: shell })
    const unconfigured = JSON.parse(out)
    assert.deepEqual([unconfigured.hold[0].agent, unconfigured.hold[0].fix.length > 0], [null, true])
    assert.match(unconfigured.status.at(-1), /no desk given here or in keepers\.json/u)
    mkdirSync(keepers, { recursive: true })
    writeFileSync(path.join(keepers, "keepers.json"), JSON.stringify({ desks: ["/d1"] }))
    await runDrainsCli({ argv: ["lanes", "plan"], script: "/x/drains.js", env: { XDG_STATE_HOME: home }, io: { ...io, stdout: { write: () => {} } }, lanes: shell })
    writeFileSync(path.join(keepers, "keepers.json"), JSON.stringify({ host: "h" }))
    await runDrainsCli({ argv: ["lanes", "plan"], script: "/x/drains.js", env: { XDG_STATE_HOME: home }, io: { ...io, stdout: { write: () => {} } }, lanes: shell })
    writeFileSync(path.join(keepers, "keepers.json"), "{")
    await runDrainsCli({ argv: ["lanes", "plan"], script: "/x/drains.js", env: { XDG_STATE_HOME: home }, io: { ...io, stdout: { write: () => {} } }, lanes: shell })
    assert.deepEqual(seen, [[], ["/d1"], [], []])
  } finally {
    removeTreeSync(home)
  }
  let err = ""
  const broken = { ...lanes, listProcesses: () => listLaneProcesses({ platform: "darwin", run: async () => ({ ok: false, stdout: "", stderr: "ps missing" }) }) }
  const code = await runDrainsCli({ argv: ["lanes", "plan", "--desk", "/d"], script: "/x/drains.js", env, io: { stdout: { write: () => {} }, stderr: { write: (chunk) => { err += chunk } } }, lanes: broken })
  assert.equal(code, 1)
  assert.match(err, /ps missing/u)
  assert.match(err, /run lanes plan again/u)
  await assert.rejects(listLaneProcesses({ platform: "darwin", run: async () => ({ ok: false, stdout: "", stderr: "" }) }), /ps refused to list this host's processes and said nothing/u)
})

test("lanes plan still reads the keeper's default desks with a retired card restarter setting", async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), "lanes-home-"))
  try {
    const dir = path.join(home, "ouroboros-skills", "desk", "drains")
    mkdirSync(dir, { recursive: true })
    const lanes = {
      ...fakes(),
      listProcesses: async () => ({ processes: agent() }),
      readCards: async desks => ({ cards: [DONE].filter(card => desks.includes(card.desk)), problems: [] }),
    }
    const plan = async config => {
      writeFileSync(path.join(dir, "keepers.json"), JSON.stringify({ session: "owner", desks: [DONE.desk], ...config }))
      let out = ""
      const io = { stdout: { write: chunk => { out += chunk } }, stderr: { write: assert.fail } }
      const code = await runDrainsCli({ argv: ["lanes", "plan"], script: "/x/drains.js", env: { XDG_STATE_HOME: home }, io, lanes })
      assert.equal(code, 0)
      return JSON.parse(out)
    }
    for (const mode of ["observe", "act"]) {
      const result = await plan({ reconcile: { mode, routes: [["fixture"]] } })
      assert.deepEqual(result.end.map(lane => lane.worktree), [WT], mode)
      assert.match(result.end[0].why, /done and pushed/u)
    }
    for (const invalid of [
      { session: " " }, { delivery: {} }, { peers: [{ host: "a" }, { host: "a" }] },
      { reconcile: { mode: "typo" } }, { reconcile: { mode: "act", launch: 1, routes: [["fixture"]] } },
    ]) {
      const result = await plan({ reconcile: { mode: "observe", routes: [["fixture"]] }, ...invalid })
      assert.deepEqual(result.end, [])
      assert.match(result.status.at(-1), /no desk given/u)
    }
  } finally {
    removeTreeSync(home)
  }
})

test("the host process table pairs each process with its working folder and open files, from one lsof on macOS and /proc on Linux", async () => {
  const table = "  10     1   501  2048 /u/bin/claude --keep-open\n  11    10   501    16 /bin/bash -c x\n  12     1     0     8 /usr/sbin/root-daemon\n  13     1   501     8 /exited\n  99     1   501     8 node drains.js\nnot a row\n"
  const lsofCalls = []
  const run = async (file, args) => {
    if (file === "pgrep") return { ok: true, stdout: "10\n11\n12\n13\n99\n" }
    if (file === "lsof") { lsofCalls.push(args); return { ok: true, stdout: "n/orphan\np10\nfcwd\nn/w/repo-lane\nf5\nn/w/repo-lane/a.log\np11\nfcwd\nn/w\nnstray\np13" } }
    return { ok: true, stdout: table }
  }
  const mac = await listLaneProcesses({ platform: "darwin", uid: 501, run, self: 99 })
  assert.deepEqual(mac.processes[0], { pid: 10, ppid: 1, uid: 501, rssKb: 2048, command: "/u/bin/claude --keep-open", cwd: "/w/repo-lane", files: ["/w/repo-lane", "/w/repo-lane/a.log"] })
  assert.deepEqual(mac.processes.map((proc) => proc.pid), [10, 11, 12, 13])
  assert.deepEqual(mac.unreadable, [{ pid: 13, command: "/exited" }])
  assert.equal(lsofCalls.length, 1)
  const fds = { 10: ["0", "3", "4"], 11: [] }
  const links = { "/proc/10/cwd": "/w/repo-lane", "/proc/10/fd/0": "/dev/null", "/proc/10/fd/3": "/w/repo-lane/a.log", "/proc/10/fd/4": "socket:[1]", "/proc/11/cwd": "/w", "/proc/12/cwd": "/" }
  const linux = await listLaneProcesses({ platform: "linux", uid: 501, self: 99, run,
    readText: async () => { throw error("EACCES") },
    readLink: async (file) => {
      if (file.startsWith("/proc/13")) throw error("EACCES")
      if (file === "/proc/10/fd/4") throw error("ENOENT")
      if (!(file in links)) throw error("ENOENT")
      return links[file]
    },
    readDir: async (dir) => {
      if (dir === "/proc") return ["10", "11", "12", "13", "99"]
      const pid = dir.split("/")[2]
      if (pid === "13") throw error("EACCES")
      if (!(pid in fds)) throw error("ENOENT")
      return fds[pid]
    } })
  assert.deepEqual(linux.processes.map((proc) => [proc.pid, proc.cwd, proc.files]), [[10, "/w/repo-lane", ["/dev/null", "/w/repo-lane/a.log"]], [11, "/w", []], [12, "/", []], [13, null, []]])
  assert.deepEqual(linux.unreadable, [{ pid: 13, command: "/exited" }])
  assert.deepEqual(await listLaneProcesses({ platform: "win32", run }), { processes: [], cwdReadable: false, unreadable: [] })
  const readable = await listLaneProcesses({ platform: "darwin", uid: 501, self: 99, run: async (file) => ({ ok: true, stdout: { lsof: "p10\nfcwd\nn/w", pgrep: "10\n99\n", ps: "  10     1   501     8 claude\n99 1 501 8 node\n" }[file] }) })
  assert.deepEqual(readable.unreadable, [])
})

const agentRows = "10 1 501 8 claude\n99 1 501 8 node drains.js\n"
const workerRow = "51 1 501 8 node server.js\n"
const macFiles = `p10\nfcwd\nn${WT}\n`
const both = { ok: true, stdout: "10\n99\n51\n" }
const idle = { ok: true, stdout: "10\n99\n" }
function macList({ before = both, table = agentRows + workerRow, files = macFiles, after = both, gone = [] } = {}, previous) {
  const probes = [before, after]
  return listLaneProcesses({
    platform: "darwin", uid: 501, self: 99, previous,
    gone: (pid) => gone.includes(pid),
    run: async (file) => {
      if (file === "pgrep") return probes.shift()
      if (file === "lsof") return { ok: true, stdout: files }
      return { ok: true, stdout: table }
    },
  })
}

test("macOS holds an unreadable worker unless the follow-up confirms its exit", async () => {
  for (const after of [both, { ok: false, stdout: "" }, { ok: false, stdout: "10\n99\n" }, { ok: true, stdout: "" }, { ok: true, stdout: "10\n" }, { ok: true, stdout: "99\n5" }, { ok: true, stdout: "99\nbad\n" }]) {
    const steady = await steadyProcesses(() => macList({ after }), async () => {})
    assert.deepEqual(steady.unreadable, [{ pid: 51, command: "node server.js" }], JSON.stringify(after))
    assert.equal((await planLanes({ ...steady, ...fakes(), cards: [DONE] })).end.length, 0)
  }
  const exited = await macList({ after: idle, gone: [51] })
  assert.deepEqual(exited.unreadable, [])
  assert.equal((await planLanes({ ...exited, ...fakes(), cards: [DONE] })).end.length, 1)
})

test("a clean cut after the planner in pgrep cannot erase a worker from either macOS read", async () => {
  const hidden = { after: idle }
  const visible = { files: `${macFiles}p51\nfcwd\nn${WT}\n` }
  for (const reads of [[hidden, visible], [visible, hidden], [hidden, hidden]]) {
    const steady = await steadyProcesses((previous) => macList(reads.shift(), previous), async () => {})
    const { hold, end } = await planLanes({ ...steady, ...fakes(), cards: [DONE] })
    assert.equal(end.length, 0)
    assert.match(hold[0].why, /51 node/u)
  }
  await assert.rejects(macList({ table: agentRows, after: idle }), /ps left out process 51/u)
})

test("macOS refuses a clean cut between rows on either read, even if lsof cannot see the missing worker", async () => {
  for (const files of [macFiles, `${macFiles}p51\nfcwd\nn${WT}\n`]) {
    for (const cut of [0, 1]) {
      let read = 0
      const list = () => macList({ table: read++ === cut ? agentRows : agentRows + workerRow, files })
      await assert.rejects(steadyProcesses(list, async () => {}), /ps left out process 51/u)
    }
  }
  const failed = { ok: false, stdout: "" }
  await assert.rejects(macList({ before: failed }), /no lane was judged/u)
  await assert.rejects(macList({ after: failed, table: agentRows }), /no lane was judged/u)
  const onlyInLsof = { before: idle, table: agentRows, files: `${macFiles}p51\nfcwd\nn${WT}\n`, after: idle }
  await assert.rejects(steadyProcesses((previous) => macList(onlyInLsof, previous), async () => {}), /ps left out process 51/u)
})

test("a worker missing from every macOS list on the second read still needs a confirmed exit", async () => {
  const list = (gone) => {
    const reads = [{ files: `${macFiles}p51\nfcwd\nn${WT}\n` }, { before: idle, table: agentRows, after: idle, gone }]
    return steadyProcesses((previous) => macList(reads.shift(), previous), async () => {})
  }
  await assert.rejects(list([]), /ps left out process 51/u)
  const exited = await list([51])
  assert.equal((await planLanes({ ...exited, ...fakes(), cards: [DONE] })).end.length, 1)
})

test("macOS tolerates churn and keeps a worker that arrived during the first read", async () => {
  const files = `${macFiles}p51\nfcwd\nn${WT}\n`
  const first = { before: { ok: true, stdout: "10\n99\n40\n" }, table: agentRows, files, gone: [40] }
  const reads = [first, { files }]
  const steady = await steadyProcesses((previous) => macList(reads.shift(), previous), async () => {})
  assert.match((await planLanes({ ...steady, ...fakes(), cards: [DONE] })).hold[0].why, /51 node/u)
  const shortLived = [first, { before: idle, table: agentRows, after: idle, gone: [51] }]
  const churn = await steadyProcesses((previous) => macList(shortLived.shift(), previous), async () => {})
  assert.equal((await planLanes({ ...churn, ...fakes(), cards: [DONE] })).end.length, 1)
})

test("a live process of this user whose folders cannot be read holds every lane that would end", async () => {
  const one = await planLanes({ processes: agent(), unreadable: [{ pid: 40, command: "/usr/bin/node x.js" }], ...fakes(), cards: [DONE] })
  assert.equal(one.end.length, 0)
  assert.match(one.hold[0].why, /a process of yours may be working here: its folders are unreadable \(40 \/usr\/bin\/node\)$/u)
  const many = await planLanes({ processes: agent(), unreadable: [1, 2, 3, 4].map((pid) => ({ pid, command: "x" })), ...fakes(), cards: [DONE] })
  assert.match(many.hold[0].why, /\(1 x, 2 x, 3 x, …\)$/u)
  const already = await planLanes({ processes: agent(), unreadable: [{ pid: 40, command: "x" }], ...fakes({ pr: { ok: false, stdout: "", stderr: "gh down" } }), cards: [DONE] })
  assert.match(already.hold[0].why, /gh/u)
})

test("a desk that cannot be read holds every lane that would end, and is named", async () => {
  const deps = fakes()
  const { end, hold, status } = await planLanes({ processes: [...agent(), { pid: 12, ppid: 1, rssKb: 1, command: "x", cwd: null }], ...deps, cards: [DONE], cardProblems: ["desk /d is unreadable: git fetch said offline"] })
  assert.equal(end.length, 0)
  assert.match(hold[0].why, /a desk is unreadable, so a card naming this lane may be open \(desk \/d is unreadable: git fetch said offline\)/u)
  assert.ok(status.includes("cards: desk /d is unreadable: git fetch said offline; no lane ends until every desk can be read"))
})

const sh = (cwd, ...args) => runCommand("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "init.defaultBranch=main", ...args], { cwd })

test("desk cards are read from what the desk pushed: a card only on origin is found, a done never pushed is not", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "lanes-desk-"))
  try {
    const origin = path.join(root, "origin.git")
    const desk = path.join(root, "desk")
    const other = path.join(root, "other")
    assert.ok((await sh(root, "init", "--bare", origin)).ok)
    assert.ok((await sh(root, "clone", origin, desk)).ok)
    const write = (dir, rel, text) => { mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); writeFileSync(path.join(dir, rel), text) }
    write(desk, "tracks/t/tasks/a/task.md", "---\nstatus: doing\n---\n")
    write(desk, ".hidden/task.md", "hidden")
    write(desk, "node_modules/x/task.md", "vendored")
    await sh(desk, "add", "-A", "-f")
    await sh(desk, "commit", "-qm", "a")
    await sh(desk, "push", "-q", "origin", "HEAD:main")
    await sh(desk, "branch", "-q", "--set-upstream-to=origin/main")
    assert.ok((await sh(root, "clone", origin, other)).ok)
    write(other, "tracks/t/tasks/b/task.md", "---\nstatus: doing\n---\n")
    await sh(other, "add", "-A")
    await sh(other, "commit", "-qm", "b")
    await sh(other, "push", "-q", "origin", "HEAD:main")
    write(desk, "tracks/t/tasks/a/task.md", "---\nstatus: done\n---\n")
    await sh(desk, "commit", "-qam", "done but never pushed")
    const git = (cwd, args, options) => runCommand("git", args, { cwd, ...options })
    const { cards, problems } = await readDeskCards([desk, path.join(root, "missing")], { git })
    const tasks = Object.fromEntries(cards.map((card) => [path.relative(realpathSync(desk), card.file).split(path.sep).join("/"), card.text]))
    assert.deepEqual(tasks, { "tracks/t/tasks/a/task.md": "---\nstatus: doing\n---\n", "tracks/t/tasks/b/task.md": "---\nstatus: doing\n---\n" })
    assert.match(problems[0], /missing is unreadable: git fetch said/u)
    await sh(other, "branch", "-q", "--unset-upstream")
    assert.match((await readDeskCards([other], { git })).problems[0], /other is unreadable: git said/u)
    const noTop = await readDeskCards([desk], { git: async (cwd, args, options) => (args[0] === "rev-parse" ? { ok: false, stdout: "", stderr: "not a repository" } : git(cwd, args, options)) })
    assert.match(noTop.problems[0], /git said not a repository/u)
    const empty = await readDeskCards([desk], { git: async (cwd, args, options) => (args[0] === "ls-tree" ? { ok: true, stdout: "notes.md\0" } : git(cwd, args, options)) })
    assert.deepEqual(empty, { cards: [], problems: [] })
    const lying = (stdout, ok = true) => readDeskCards([desk], { git: async (cwd, args, options) => (args[0] === "cat-file" ? { ok, stdout: Buffer.from(stdout), stderr: "bad" } : git(cwd, args, options)) })
    assert.match((await lying("x missing\n")).problems[0], /gave no card for tracks\/t\/tasks\/a\/task\.md/u)
    assert.match((await lying("", false)).problems[0], /git cat-file said bad/u)
    const host = hostLanes(process.env)
    assert.equal((await host.readCards([desk])).cards.length, 2)
    assert.equal((await host.readCards(["~/no-such-desk-for-lanes"])).problems.length, 1)
    assert.equal(typeof (await host.gh(root, ["--version"])).ok, "boolean")
    assert.ok(Array.isArray((await host.listProcesses()).processes))
  } finally {
    removeTreeSync(root)
  }
})

test("a command never throws: its outcome is ok with output, or not ok with why; it can feed stdin and keep raw bytes", async () => {
  assert.deepEqual(await runCommand(process.execPath, ["-e", "process.stdout.write(' hi ')"]), { ok: true, stdout: "hi", stderr: "" })
  const failed = await runCommand(process.execPath, ["-e", "process.stderr.write('bad'); process.exit(3)"])
  assert.deepEqual([failed.ok, failed.stderr], [false, "bad"])
  assert.equal((await runCommand("/no/such/command-for-lanes", [])).ok, false)
  const echoed = await runCommand(process.execPath, ["-e", "process.stdin.pipe(process.stdout)"], { input: "a\0b ", raw: true })
  assert.deepEqual([...echoed.stdout], [...Buffer.from("a\0b ")])
})

test("a check that throws holds its lane instead of ending it", async () => {
  const { hold } = await planLanes({ processes: agent(), ...fakes(), cards: [DONE], exists: async () => { throw new Error("EACCES") } })
  assert.match(hold[0].why, /the check failed \(EACCES\)/u)
})

test("a card holds its lane while its status or steps cannot be shown to be done; a card without steps can be done", async () => {
  const bare = { desk: "/d", file: CARD, text: `---\ntitle: x\n---\n\n## Resources\n\n| Exact resource / generation identity | Owning task / attempt / generation | Active writers / consumers | Intended disposition | Evidence pointer | Terminal disposition details |\n|---|---|---|---|---|---|\n| worktree:${WT}/ | — | — | — | — | — |\n` }
  assert.match((await plan({}, { cards: [bare] })).hold[0].why, /is without a status/u)
  const stepless = { ...bare, text: bare.text.replace("title: x", "status: done") }
  assert.equal((await plan({}, { cards: [stepless] })).end.length, 1)
  const unreadable = { ...stepless, text: stepless.text.replace("## Resources", "## Steps\n\n| Step | State |\n|---|\n| one |\n\n## Resources") }
  assert.match((await plan({}, { cards: [unreadable] })).hold[0].why, /steps table cannot be read/u)
  assert.match((await plan({}, { cards: [{ ...DONE, text: "---\nstatus: done\n---\n" }] })).hold[0].why, /nothing says its work is finished/u)
})

test("Git's own admin folder is read from disk: a missing marker is no operation, an unreadable one holds", async () => {
  const { exists, ...real } = fakes()
  assert.equal((await planLanes({ processes: agent(), ...real, cards: [DONE] })).end.length, 1)
  const { readText, ...fromDisk } = real
  assert.equal((await planLanes({ processes: agent(os.tmpdir()), ...fromDisk })).hold.length, 0)
  const admin = mkdtempSync(path.join(os.tmpdir(), "lanes-admin-"))
  try {
    writeFileSync(path.join(admin, "MERGE_HEAD"), HEAD)
    const pointing = (gitdir) => fakes({}, { [`${WT}/.git`]: `gitdir: ${gitdir}\n`, [`${posix(gitdir)}/commondir`]: "/w/repo/.git" })
    const merging = pointing(admin)
    assert.match((await planLanes({ processes: agent(), git: merging.git, gh: merging.gh, readText: merging.readText, cards: [DONE] })).hold[0].why, /MERGE_HEAD/u)
    const odd = pointing("/unreadable\0admin")
    assert.match((await planLanes({ processes: agent(), git: odd.git, gh: odd.gh, readText: odd.readText, cards: [DONE] })).hold[0].why, /the check failed/u)
  } finally {
    removeTreeSync(admin)
  }
})

test("a process seen only once, like a Git status an app polls in each worktree, does not hold a lane; one that persists does", async () => {
  const lane = agent()
  const poll = { pid: 50, ppid: 1, rssKb: 1, command: "git status", cwd: WT }
  const server = { pid: 51, ppid: 1, rssKb: 1, command: "node server.js", cwd: WT }
  const tables = [
    { processes: [...lane, poll, server], cwdReadable: true, unreadable: [{ pid: 52, command: "x" }] },
    { processes: [...lane, server, { ...poll, pid: 53 }], cwdReadable: true, unreadable: [{ pid: 54, command: "y" }] },
  ]
  let settled = 0
  const steady = await steadyProcesses(async () => tables.shift(), async () => { settled++ })
  assert.deepEqual([settled, steady.processes.map((proc) => proc.pid), steady.unreadable], [1, [1, 10, 11, 51], []])
  assert.match((await planLanes({ ...steady, ...fakes(), cards: [DONE] })).hold[0].why, /another process works in it or has a file open there \(pid 51 node\)/u)
})

test("lanes plan refuses an empty or shortened successful Linux process list in either read", async () => {
  const whole = "1 0 501 1 init\n10 1 501 1 claude\n51 1 501 1 node server.js"
  for (const cut of ["", "1 0 501 1 init\n10 1 501 1 claude\n"]) {
    for (const shortRead of [0, 1]) {
      let reads = 0
      const list = () => listLaneProcesses({
        platform: "linux", uid: 501, self: 99,
        run: async () => ({ ok: true, stdout: reads++ === shortRead ? cut : `${whole}\n`, stderr: "" }),
        readDir: async (dir) => dir === "/proc" ? ["1", "10", "51"] : [],
        readLink: async (file) => file === "/proc/10/cwd" || file === "/proc/51/cwd" ? WT : "/",
      })
      await assert.rejects(steadyProcesses(list, async () => {}), cut ? /ps left out process 51, which \/proc shows was running throughout/u : /ps returned an empty process list/u)
    }
  }
})

test("whole Linux process lists retain a persistent lane worker", async () => {
  const table = "1 0 501 1 init\n10 1 501 1 claude\n90000 1 501 1 node server.js"
  const list = () => listLaneProcesses({
    platform: "linux", uid: 501, self: 99,
    run: async () => ({ ok: true, stdout: `${table}\n`, stderr: "" }),
    readDir: async (dir) => dir === "/proc" ? ["1", "10", "90000"] : [],
    readLink: async (file) => file === "/proc/10/cwd" || file === "/proc/90000/cwd" ? WT : "/",
  })
  const steady = await steadyProcesses(list, async () => {})
  const { end, hold } = await planLanes({ ...steady, ...fakes(), cards: [DONE] })
  assert.equal(end.length, 0)
  assert.match(hold[0].why, /another process works in it or has a file open there \(pid 90000 node\)/u)
})

test("whole Linux lists let a finished idle lane end", async () => {
  const list = () => listLaneProcesses({
    platform: "linux", uid: 501, self: 99,
    run: async () => ({ ok: true, stdout: "1 0 501 1 init\n10 1 501 1 claude\n", stderr: "" }),
    readDir: async (dir) => dir === "/proc" ? ["1", "10"] : [],
    readLink: async (file) => file === "/proc/10/cwd" ? WT : "/",
  })
  const steady = await steadyProcesses(list, async () => {})
  assert.equal((await planLanes({ ...steady, ...fakes(), cards: [DONE] })).end.length, 1)
})

test("Linux processes that start or end during a read don't stop the plan", async () => {
  const proc = [["1", "10", "40"], ["1", "10", "51"]]
  const { processes } = await listLaneProcesses({
    platform: "linux", uid: 501, self: 99,
    run: async () => ({ ok: true, stdout: "1 0 501 1 init\n10 1 501 1 claude\n60 1 501 1 ps\n", stderr: "" }),
    readDir: async (dir) => dir === "/proc" ? proc.shift() : [],
    readLink: async () => "/",
  })
  assert.deepEqual(processes.map(({ pid }) => pid), [1, 10, 60])
})

test("Linux refuses an unreadable process inventory but preserves an outright ps failure", async () => {
  const readDir = async () => { throw error("EACCES") }
  await assert.rejects(listLaneProcesses({
    platform: "linux", readDir,
    run: async () => ({ ok: true, stdout: "1 0 501 1 init\n", stderr: "" }),
  }), /\/proc did not provide a process list/u)
  await assert.rejects(listLaneProcesses({
    platform: "linux", readDir,
    run: async () => ({ ok: false, stdout: "", stderr: "ps missing" }),
  }), /ps refused to list this host's processes and said ps missing/u)
})

test("Linux refuses when either look at /proc fails", async () => {
  for (const failing of [0, 1]) {
    let looks = 0
    await assert.rejects(listLaneProcesses({
      platform: "linux", uid: 501,
      run: async () => ({ ok: true, stdout: "1 0 501 1 init\n", stderr: "" }),
      readDir: async () => { if (looks++ === failing) throw error("EACCES"); return ["1"] },
    }), /\/proc did not provide a process list/u)
  }
})

test("a worker whose command is blank holds its lane, also as the last row", async () => {
  for (const blank of ["   ", ""]) {
    const table = `1 0 501 1 init\n10 1 501 1 claude\n51 1 501 1${blank}\n`
    const list = () => listLaneProcesses({
      platform: "linux", uid: 501, self: 99,
      run: async (file, args, { raw = false } = {}) => ({ ok: true, stdout: raw ? Buffer.from(table) : table.trim(), stderr: "" }),
      readDir: async (dir) => dir === "/proc" ? ["1", "10", "51"] : [],
      readLink: async (file) => file === "/proc/10/cwd" || file === "/proc/51/cwd" ? WT : "/",
    })
    const { end, hold } = await planLanes({ ...(await steadyProcesses(list, async () => {})), ...fakes(), cards: [DONE] })
    assert.equal(end.length, 0)
    assert.match(hold[0].why, /another process works in it or has a file open there \(pid 51 /u)
  }
})

test("the real process list keeps a long command whole however narrow COLUMNS says the terminal is", async () => {
  if (process.platform === "win32") return
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "x".repeat(300)], { stdio: "ignore" })
  try {
    await once(child, "spawn")
    const { processes } = await listLaneProcesses({
      platform: process.platform, uid: process.getuid(), readLink: readlink, readDir: readdir,
      run: (file, args, options) => runCommand(file, args, { ...options, env: { ...process.env, COLUMNS: "40" } }),
    })
    assert.match(processes.find(({ pid }) => pid === child.pid).command, /x{300}$/u)
  } finally {
    child.kill()
  }
})

test("lanes plan refuses a process list that stops partway through a row, which could pass for an agent", async () => {
  for (const platform of ["linux", "darwin"]) {
    await assert.rejects(listLaneProcesses({
      platform, uid: 501,
      run: async () => ({ ok: true, stdout: "1 0 501 1 init\n51 1 501 1 /opt/codex", stderr: "" }),
      readDir: async (dir) => dir === "/proc" ? ["1", "51"] : [],
      readLink: async () => WT,
    }), /the process list from ps stops partway through a row/u)
  }
})

test("Linux refuses when it can't tell why a process ps left out won't open", async () => {
  for (const [code, refused] of [["EMFILE", true], ["ENOMEM", true], ["EPERM", false], ["EACCES", false], ["ENOENT", false], ["ESRCH", false]]) {
    const listing = listLaneProcesses({
      platform: "linux", uid: 501,
      run: async () => ({ ok: true, stdout: "10 1 501 1 claude\n", stderr: "" }),
      readDir: async (dir) => { if (dir === "/proc/51") throw error(code); return dir === "/proc" ? ["10", "51"] : [] },
      readLink: async () => WT,
    })
    if (refused) await assert.rejects(listing, /ps left out process 51/u, code)
    else assert.deepEqual((await listing).processes.map(({ pid }) => pid), [10], code)
  }
})

test("Linux judges when /proc names a process this user may not look at", async () => {
  const { processes } = await listLaneProcesses({
    platform: "linux", uid: 501,
    run: async () => ({ ok: true, stdout: "10 1 501 1 claude\n", stderr: "" }),
    readDir: async (dir) => { if (dir === "/proc/1") throw error("EPERM"); return dir === "/proc" ? ["1", "10"] : [] },
    readLink: async () => WT,
  })
  assert.deepEqual(processes.map(({ pid }) => pid), [10])
})

test("a Linux process that exits while its folders are read holds nothing, unless /proc can't say", async () => {
  for (const [last, unreadable] of [[["10"], []], [[], [51]]]) {
    const looks = [["10", "51"], ["10", "51"], last]
    const result = await listLaneProcesses({
      platform: "linux", uid: 501,
      run: async () => ({ ok: true, stdout: "10 1 501 1 claude\n51 1 501 1 node server.js\n", stderr: "" }),
      readDir: async (dir) => { if (dir === "/proc") return looks.shift(); if (dir === "/proc/51/fd") throw error("EACCES"); return [] },
      readText: async () => { throw error("ENOENT") },
      readLink: async () => WT,
    })
    assert.deepEqual(result.unreadable.map(({ pid }) => pid), unreadable)
  }
})

test("only a confirmed Linux zombie with no remaining workers releases the hold of a process still in /proc", async () => {
  for (const [state, threads, end] of [["Z (zombie)", 1, 1], ["Z (zombie)", 2, 0], ["Z (zombie)", 10, 0], ["Z (zombie)", null, 0], ["S (sleeping)", 1, 0], ["unknown", 1, 0]]) {
    for (const code of ["EACCES", "ENOENT"]) {
      const list = () => listLaneProcesses({
        platform: "linux", uid: 501, self: 99,
        run: async () => ({ ok: true, stdout: agentRows + workerRow }),
        readDir: async (dir) => dir === "/proc" ? ["10", "51", "99"] : [],
        readLink: async (file) => { if (file === "/proc/51/cwd") throw error(code); return WT },
        readText: async (file) => {
          assert.equal(file, "/proc/51/status")
          return `Name:\tworker\nState:\t${state}\nPid:\t51\n${threads === null ? "" : `Threads:\t${threads}\n`}`
        },
      })
      const steady = await steadyProcesses(list, async () => {})
      assert.equal((await planLanes({ ...steady, ...fakes(), cards: [DONE] })).end.length, end, `${state}, threads: ${threads}, ${code}`)
    }
  }
})

test("a worker in both Linux reads holds its lane when its title changes, it holds a line separator, or the first list missed it", async () => {
  const base = "1 0 501 1 init\n10 1 501 1 claude"
  const row = (command) => `${base}\n51 1 501 1 ${command}`
  const all = ["1", "10", "51"]
  for (const [first, second, firstLook = all] of [
    [row("node server.js"), row("vite")],
    [row("node -e a\u2028b"), row("node -e a\u2028b")],
    [base, row("node server.js"), ["1", "10"]],
  ]) {
    const tables = [first, second]
    const looks = [firstLook, all, all, all]
    const list = () => listLaneProcesses({
      platform: "linux", uid: 501, self: 99,
      run: async () => ({ ok: true, stdout: `${tables.shift()}\n`, stderr: "" }),
      readDir: async (dir) => dir === "/proc" ? looks.shift() : [],
      readLink: async (file) => file === "/proc/10/cwd" || file === "/proc/51/cwd" ? WT : "/",
    })
    const { end, hold } = await planLanes({ ...(await steadyProcesses(list, async () => {})), ...fakes(), cards: [DONE] })
    assert.equal(end.length, 0)
    assert.match(hold[0].why, /another process works in it or has a file open there \(pid 51 /u)
  }
})

test("Linux keeps an unreadable live process without trusting another ps list", async () => {
  const calls = []
  const result = await listLaneProcesses({
    platform: "linux", uid: 501,
    run: async (file, args) => { calls.push([file, args]); return { ok: true, stdout: "51 1 501 1 node server.js\n", stderr: "" } },
    readDir: async (dir) => {
      if (dir === "/proc") return ["51"]
      throw error("EACCES")
    },
    readLink: async () => { throw error("EACCES") },
    readText: async () => { throw error("EACCES") },
  })
  assert.deepEqual(result.unreadable, [{ pid: 51, command: "node server.js" }])
  assert.equal(calls.length, 1)
})

test("lanes plan reports an unverifiable Linux process list without printing a plan", async () => {
  const deps = fakes()
  let out = ""
  let err = ""
  const code = await runDrainsCli({
    argv: ["lanes", "plan", "--desk", "/d"], script: "/x/drains.js",
    env: { HOME: "/nowhere", DESK_DRAINS_HOME: "/nowhere/drains" },
    io: { stdout: { write: (chunk) => { out += chunk } }, stderr: { write: (chunk) => { err += chunk } } },
    lanes: { ...deps, listProcesses: () => listLaneProcesses({
      platform: "linux", uid: 501,
      run: async () => ({ ok: true, stdout: "1 0 501 1 init\n", stderr: "" }),
      readDir: async () => ["1", "10"],
    }) },
  })
  assert.equal(code, 1)
  assert.equal(out, "")
  assert.match(err, /no lane was judged: ps left out process 10, which \/proc shows was running throughout/u)
  assert.match(err, /Run lanes plan again/u)
})

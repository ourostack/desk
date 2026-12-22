// `drains.js lanes plan`: a lane ends only on positive proof, and every missing, unknown or failing signal holds it.
// Git, gh and the process table are fakes, so each auto-archive kind of bug is one fixture.
import assert from "node:assert/strict"
import { test } from "node:test"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { removeTreeSync } from "../_remove_tree.js"
import { runDrainsCli } from "../../../../../plugins/desk/mcp/src/runtime/drains-cli.js"
import { hostLanes, listLaneProcesses, planLanes, readDeskCards, runCommand, steadyProcesses } from "../../../../../plugins/desk/mcp/src/runtime/lanes.js"

const WT = "/w/repo-lane"
const HEAD = "a".repeat(40)
const SQUASHED = "b".repeat(40)
const MERGED = [{ number: 7, state: "MERGED", url: "https://github.com/o/r/pull/7", headRefOid: HEAD, mergedAt: "2026-12-22T10:00:00Z" }]
const agent = (cwd = WT) => [
  { pid: 1, ppid: 0, rssKb: 10, command: "/Applications/App", cwd: "/" },
  { pid: 10, ppid: 1, rssKb: 1024 * 1024, command: "/u/bin/claude --keep-open", cwd },
  { pid: 11, ppid: 10, rssKb: 2048, command: "/bin/bash -c npm test", cwd },
]

// Answers for one healthy, delivered lane; a test overrides one key to break one signal.
function fakes(over = {}) {
  const answers = {
    "rev-parse --path-format=absolute --show-toplevel --git-common-dir --absolute-git-dir": { ok: true, stdout: `${WT}\n/w/repo/.git\n/w/repo/.git/worktrees/lane` },
    "fetch --quiet --prune": { ok: true, stdout: "" },
    "status --porcelain=v1 --untracked-files=all": { ok: true, stdout: "" },
    "symbolic-ref --quiet --short HEAD": { ok: true, stdout: "lane" },
    "rev-parse HEAD": { ok: true, stdout: HEAD },
    "stash list --format=%gs": { ok: true, stdout: "" },
    "rev-list --count HEAD --not --remotes": { ok: true, stdout: "0" },
    "rev-list --count @{upstream}..HEAD": { ok: true, stdout: "0" },
    "status --porcelain -- /d/tracks/t/tasks/c/task.md": { ok: true, stdout: "" },
    pr: { ok: true, stdout: JSON.stringify(MERGED) },
    ...over,
  }
  const calls = []
  const git = async (cwd, args) => {
    calls.push(args.join(" "))
    if (args[0] === "rev-parse" && args[1] === "--path-format=absolute") {
      if (!cwd.startsWith(WT)) return { ok: false, stdout: "", stderr: "not a git repository" }
      const top = cwd.split("/").slice(0, 3).join("/")
      if (top !== WT) return { ok: true, stdout: `${top}\n/w/repo/.git\n/w/repo/.git/worktrees/${top}` }
    }
    return answers[args.join(" ")] ?? { ok: false, stdout: "", stderr: `unexpected git ${args.join(" ")}` }
  }
  const gh = async (cwd, args) => {
    calls.push(`gh ${args[0]} ${args[1]}`)
    return answers.pr
  }
  return { git, gh, calls, exists: async () => false }
}

const card = (status, steps) => ({
  desk: "/d",
  file: "/d/tracks/t/tasks/c/task.md",
  text: `---\nstatus: ${status}\n---\n\n## Steps\n\n| Step | Depends on | Repo | State | Evidence |\n|---|---|---|---|---|\n${steps.map(([id, state]) => `| ${id} | — | o/r | ${state} | — |`).join("\n")}\n\n## Resources\n\n| Exact resource / generation identity | Owning task / attempt / generation | Active writers / consumers | Intended disposition | Evidence pointer | Terminal disposition details |\n|---|---|---|---|---|---|\n| worktree:${WT} | step one | — | removed-and-absent | — | — |\n`,
})

async function plan(over, { processes = agent(), cards = [] } = {}) {
  const deps = fakes(over)
  const result = await planLanes({ processes, ...deps, cards })
  return { ...result, calls: deps.calls }
}

test("a lane whose last pull request merged exactly its HEAD, with a clean tree and nothing unpushed, would end", async () => {
  const { end, hold, status } = await plan()
  assert.equal(hold.length, 0)
  assert.equal(end[0].worktree, WT)
  assert.equal(end[0].agents[0].pid, 10)
  assert.match(status[0], /^lanes: 1 of 1 would end, freeing about 1\.0 GB; 0 held\. Nothing was ended or removed\.$/u)
  assert.match(status[1], /pull request https:\/\/github\.com\/o\/r\/pull\/7 merged exactly this HEAD/u)
})

test("a merged pull request with a local commit that was never pushed holds the lane", async () => {
  const { end, hold } = await plan({ "rev-parse HEAD": { ok: true, stdout: "c".repeat(40) }, "rev-list --count HEAD --not --remotes": { ok: true, stdout: "1" } })
  assert.equal(end.length, 0)
  assert.match(hold[0].why, /merged aaaaaaaaaaaa but HEAD is cccccccccccc/u)
  assert.match(hold[0].fix, /Push or open a pull request/u)
})

test("a squash merge whose branch was deleted still ends: main's sha differs, but the merged head is HEAD itself", async () => {
  const merged = [{ ...MERGED[0], mergeCommit: SQUASHED }]
  const { end } = await plan({ pr: { ok: true, stdout: JSON.stringify(merged) }, "rev-list --count HEAD --not --remotes": { ok: true, stdout: "3" }, "rev-list --count @{upstream}..HEAD": { ok: false, stdout: "", stderr: "no upstream" } })
  assert.equal(end.length, 1)
})

test("a card marked done while a sibling step is still open holds the lane, even with its pull request merged", async () => {
  const { end, hold } = await plan({}, { cards: [card("done", [["one", "delivered"], ["two", "in progress"]])] })
  assert.equal(end.length, 0)
  assert.match(hold[0].why, /is done but step two is in progress/u)
})

test("a done card with every step settled and committed ends a lane with no pull request; uncommitted, it holds", async () => {
  const none = { pr: { ok: true, stdout: "[]" } }
  const done = card("done", [["one", "delivered"], ["two", "dropped"]])
  assert.match((await plan(none, { cards: [done] })).end[0].why, /card .* is done with every step settled/u)
  const dirty = await plan({ ...none, "status --porcelain -- /d/tracks/t/tasks/c/task.md": { ok: true, stdout: " M task.md" } }, { cards: [done] })
  assert.match(dirty.hold[0].why, /uncommitted changes, so its done is not yet recorded/u)
  const unpushed = await plan({ ...none, "rev-list --count HEAD --not --remotes": { ok: true, stdout: "2" } }, { cards: [done] })
  assert.match(unpushed.hold[0].why, /2 commits on HEAD reached no remote/u)
})

test("a worktree another live process has as its cwd holds the lane; a terminal shell running the agent does not", async () => {
  const foreign = await plan({}, { processes: [...agent(), { pid: 50, ppid: 1, rssKb: 1, command: "/usr/bin/vim notes.md", cwd: `${WT}/src` }] })
  assert.match(foreign.hold[0].why, /another process works in it \(pid 50 vim\)/u)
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
  assert.equal((await plan({ "stash list --format=%gs": { ok: true, stdout: "On other: wip" } })).end.length, 1)
})

test("Slugger's quiet worktrees each stay and say why: a stash, a never-pushed branch, a dirty file, a second live agent", async () => {
  const noUpstream = { "rev-list --count @{upstream}..HEAD": { ok: false, stdout: "", stderr: "no upstream configured" }, "rev-list --count HEAD --not --remotes": { ok: true, stdout: "2" }, pr: { ok: true, stdout: "[]" } }
  const cases = [
    [{ "stash list --format=%gs": { ok: true, stdout: "WIP on lane: abc half done" } }, {}, /a stash holds work from lane/u],
    [noUpstream, {}, /no pull request for lane/u],
    [noUpstream, { cards: [card("done", [["one", "delivered"]])] }, /2 commits on HEAD reached no remote/u],
    [{ "status --porcelain=v1 --untracked-files=all": { ok: true, stdout: " M src/a.js" } }, {}, /uncommitted changes \(1 path\)/u],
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
    [{ "fetch --quiet --prune": failed }, /git fetch failed, so its remote state is unknown/u],
    [{ "status --porcelain=v1 --untracked-files=all": failed }, /git status failed/u],
    [{ "status --porcelain=v1 --untracked-files=all": { ok: true, stdout: "?? new.txt" } }, /uncommitted changes \(1 path\)/u],
    [{ "symbolic-ref --quiet --short HEAD": failed }, /HEAD is detached/u],
    [{ "stash list --format=%gs": failed }, /stash list failed/u],
    [{ "rev-list --count HEAD --not --remotes": failed }, /unpushed commits are unknown/u],
    [{ "rev-list --count @{upstream}..HEAD": { ok: true, stdout: "1" } }, /1 commit ahead of its upstream/u],
    [{ pr: { ok: true, stdout: JSON.stringify([{ ...MERGED[0], number: 8, state: "OPEN" }, MERGED[0]]) } }, /is still open/u],
    [{ pr: { ok: true, stdout: JSON.stringify([{ ...MERGED[0], number: 9, state: "CLOSED" }, MERGED[0]]) } }, /closed without merging/u],
    [{ pr: { ok: true, stdout: "[]" } }, /no pull request for lane and no desk card records this worktree/u],
  ]
  for (const [over, why] of cases) {
    const { end, hold } = await plan(over)
    assert.equal(end.length, 0, String(why))
    assert.match(hold[0].why, why)
    assert.ok(hold[0].fix.length > 0)
  }
  const merging = fakes()
  const { hold } = await planLanes({ processes: agent(), ...merging, exists: async (file) => file.endsWith("MERGE_HEAD") })
  assert.match(hold[0].why, /a Git MERGE_HEAD is in progress/u)
})

test("primary checkouts, gone worktrees and exited processes are never lanes, and Windows ends nothing", async () => {
  const primary = await plan({ "rev-parse --path-format=absolute --show-toplevel --git-common-dir --absolute-git-dir": { ok: true, stdout: `${WT}\n${WT}/.git\n${WT}/.git` } })
  assert.equal(primary.end.length + primary.hold.length, 0)
  const gone = await plan({ "rev-parse --path-format=absolute --show-toplevel --git-common-dir --absolute-git-dir": { ok: false, stdout: "", stderr: "not a git repository" } })
  assert.equal(gone.end.length + gone.hold.length, 0)
  assert.equal((await plan({}, { processes: [] })).status[0], "lanes: 0 of 0 would end, freeing about 0.0 GB; 0 held. Nothing was ended or removed.")
  const windows = await planLanes({ processes: [], cwdReadable: false, ...fakes() })
  assert.match(windows.status[0], /no lane can be proven free and none would end/u)
})

test("planning is idempotent: two plans at once agree, fetch each repository once, and run no command that changes anything", async () => {
  const deps = fakes()
  const twoLanes = [...agent(), { pid: 30, ppid: 1, rssKb: 1, command: "claude", cwd: `${WT}2` }]
  const [a, b] = await Promise.all([planLanes({ processes: agent(), ...deps }), planLanes({ processes: agent(), ...deps })])
  assert.deepEqual(a.status, b.status)
  const reads = /^(?:rev-parse|status|symbolic-ref|stash list|rev-list|fetch|gh pr list)/u
  assert.deepEqual(deps.calls.filter((call) => !reads.test(call)), [])
  const once = fakes()
  assert.equal((await planLanes({ processes: twoLanes, ...once })).end.length, 2)
  assert.equal(once.calls.filter((call) => call.startsWith("fetch")).length, 1)
})

test("drains.js lanes plan prints the plan as one JSON value, and refuses with what to do when processes cannot be listed", async () => {
  const deps = fakes()
  const lanes = { listProcesses: async () => ({ processes: agent(), cwdReadable: true }), readCards: async () => ({ cards: [], problems: [] }), git: deps.git, gh: deps.gh }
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

test("the host process table pairs each process with its working folder: lsof on macOS, /proc on Linux, none on Windows", async () => {
  const table = "  10     1   501  2048 /u/bin/claude --keep-open\n  11    10   501    16 /bin/bash -c x\n  12     1     0     8 /usr/sbin/root-daemon\n  13     1   501     8 /exited\nnot a row"
  const run = async (file, args) => (file === "lsof"
    ? { ok: true, stdout: "p10\nfcwd\nn/w/repo-lane\np11\nfcwd" }
    : args[0] === "-o" ? { ok: false, stdout: "   11\n" } : { ok: true, stdout: table })
  const mac = await listLaneProcesses({ platform: "darwin", uid: 501, run })
  assert.deepEqual(mac.processes[0], { pid: 10, ppid: 1, uid: 501, rssKb: 2048, command: "/u/bin/claude --keep-open", cwd: "/w/repo-lane" })
  assert.deepEqual(mac.unreadable, [{ pid: 11, command: "/bin/bash -c x" }])
  const linux = await listLaneProcesses({ platform: "linux", uid: 501, run: async (file, args) => (args[0] === "-o" ? { ok: true, stdout: "" } : run(file, args)), readLink: async (file) => {
    if (file.includes("11")) throw Object.assign(new Error("gone"), { code: "ENOENT" })
    if (file.includes("13")) throw Object.assign(new Error("denied"), { code: "EACCES" })
    return "/w/repo-lane"
  } })
  assert.deepEqual([linux.processes.map((proc) => proc.cwd), linux.unreadable], [["/w/repo-lane", null, "/w/repo-lane", null], []])
  assert.deepEqual(await listLaneProcesses({ platform: "win32", run }), { processes: [], cwdReadable: false, unreadable: [] })
  const clean = await listLaneProcesses({ platform: "linux", uid: 501, run, readLink: async () => "/w" })
  assert.deepEqual(clean.unreadable, [])
})

test("a live process of this user whose working folder cannot be read holds every lane that would end", async () => {
  const deps = fakes()
  const one = await planLanes({ processes: agent(), unreadable: [{ pid: 40, command: "/usr/bin/node x.js" }], ...deps })
  assert.equal(one.end.length, 0)
  assert.match(one.hold[0].why, /a process of yours may be working here: its working folder is unreadable \(40 \/usr\/bin\/node\)$/u)
  const many = await planLanes({ processes: agent(), unreadable: [1, 2, 3, 4].map((pid) => ({ pid, command: "x" })), ...fakes() })
  assert.match(many.hold[0].why, /\(1 x, 2 x, 3 x, …\)$/u)
  const already = await planLanes({ processes: agent(), unreadable: [{ pid: 40, command: "x" }], ...fakes({ pr: { ok: false, stdout: "", stderr: "gh down" } }) })
  assert.match(already.hold[0].why, /gh/u)
})

test("desk cards are every task.md under each desk; an unreadable desk or card is reported, never skipped silently", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "lanes-desk-"))
  try {
    mkdirSync(path.join(root, "tracks", "t", "tasks", "c"), { recursive: true })
    mkdirSync(path.join(root, ".git", "x"), { recursive: true })
    writeFileSync(path.join(root, "tracks", "t", "tasks", "c", "task.md"), "---\nstatus: done\n---\n")
    writeFileSync(path.join(root, ".git", "x", "task.md"), "hidden")
    const { cards, problems } = await readDeskCards([root, path.join(root, "missing")])
    assert.deepEqual(cards.map((card) => path.relative(root, card.file)), [path.join("tracks", "t", "tasks", "c", "task.md")])
    assert.match(problems[0], /missing is unreadable/u)
    const broken = await readDeskCards([root], { read: async () => { throw new Error("EACCES") } })
    assert.match(broken.problems[0], /task\.md is unreadable: EACCES/u)
    const host = hostLanes(process.env)
    assert.equal((await host.readCards([root])).cards.length, 1)
    assert.equal((await host.readCards(["~/no-such-desk-for-lanes"])).problems.length, 1)
    assert.equal((await host.git(root, ["--version"])).ok, true)
    assert.equal(typeof (await host.gh(root, ["--version"])).ok, "boolean")
    assert.ok(Array.isArray((await host.listProcesses()).processes))
  } finally {
    removeTreeSync(root)
  }
})

test("a command never throws: its outcome is ok with output, or not ok with why", async () => {
  assert.deepEqual(await runCommand(process.execPath, ["-e", "process.stdout.write(' hi ')"]), { ok: true, stdout: "hi", stderr: "" })
  const failed = await runCommand(process.execPath, ["-e", "process.stderr.write('bad'); process.exit(3)"])
  assert.deepEqual([failed.ok, failed.stderr], [false, "bad"])
  assert.equal((await runCommand("/no/such/command-for-lanes", [])).ok, false)
})

test("a check that throws holds its lane instead of ending it", async () => {
  const deps = fakes()
  const { hold } = await planLanes({ processes: agent(), ...deps, exists: async () => { throw new Error("EACCES") } })
  assert.match(hold[0].why, /the check failed \(EACCES\)/u)
})

test("a card holds its lane while its status, steps or commit cannot be shown to be done", async () => {
  const bare = { desk: "/d", file: "/d/tracks/t/tasks/c/task.md", text: `---\ntitle: x\n---\n\n## Resources\n\n| Exact resource / generation identity | Owning task / attempt / generation | Active writers / consumers | Intended disposition | Evidence pointer | Terminal disposition details |\n|---|---|---|---|---|---|\n| worktree:${WT} | — | — | — | — | — |\n` }
  const none = { pr: { ok: true, stdout: "[]" } }
  assert.match((await plan(none, { cards: [bare] })).hold[0].why, /is without a status/u)
  const stepless = { ...bare, text: bare.text.replace("title: x", "status: done") }
  assert.equal((await plan(none, { cards: [stepless] })).end.length, 1)
  const unreadable = { ...stepless, text: stepless.text.replace("## Resources", "## Steps\n\n| Step | State |\n|---|\n| one |\n\n## Resources") }
  assert.match((await plan(none, { cards: [unreadable] })).hold[0].why, /steps table cannot be read/u)
  const gitFails = { ...none, "status --porcelain -- /d/tracks/t/tasks/c/task.md": { ok: false, stdout: "", stderr: "index locked" } }
  assert.match((await plan(gitFails, { cards: [stepless] })).hold[0].why, /whether card .* is committed is unknown: git said index locked/u)
  const elsewhere = { ...bare, text: "---\nstatus: todo\n---\n" }
  assert.match((await plan(none, { cards: [elsewhere] })).hold[0].why, /no pull request/u)
})

test("an unreadable HEAD, an empty gh answer and unreadable desks hold lanes and are named", async () => {
  assert.match((await plan({ "rev-parse HEAD": { ok: false, stdout: "", stderr: "bad object" } })).hold[0].why, /git rev-parse HEAD failed \(bad object\)/u)
  assert.equal((await plan({ pr: { ok: true, stdout: "" } })).end.length, 0)
  const deps = fakes()
  const { status } = await planLanes({ processes: [...agent(), { pid: 12, ppid: 1, rssKb: 1, command: "x", cwd: null }], ...deps, cardProblems: ["desk /d is unreadable: EACCES"] })
  assert.ok(status.includes("cards: desk /d is unreadable: EACCES; lanes it might record hold unless their pull request proves them"))
})

test("Git's own admin folder is read from disk: a missing marker is no operation, an unreadable one holds", async () => {
  const deps = fakes()
  const { exists, ...real } = deps
  assert.equal((await planLanes({ processes: agent(), ...real })).end.length, 1)
  const odd = fakes()
  const git = async (cwd, args) => (args[1] === "--path-format=absolute" && cwd === WT ? { ok: true, stdout: `${WT}\n/w/repo/.git\n/unreadable\0admin` } : odd.git(cwd, args))
  assert.match((await planLanes({ processes: agent(), git, gh: odd.gh })).hold[0].why, /the check failed/u)
  const admin = mkdtempSync(path.join(os.tmpdir(), "lanes-admin-"))
  try {
    writeFileSync(path.join(admin, "MERGE_HEAD"), HEAD)
    const merging = async (cwd, args) => (args[1] === "--path-format=absolute" && cwd === WT ? { ok: true, stdout: `${WT}\n/w/repo/.git\n${admin}` } : odd.git(cwd, args))
    assert.match((await planLanes({ processes: agent(), git: merging, gh: odd.gh })).hold[0].why, /MERGE_HEAD/u)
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
  assert.match((await planLanes({ ...steady, ...fakes() })).hold[0].why, /another process works in it \(pid 51 node\)/u)
})

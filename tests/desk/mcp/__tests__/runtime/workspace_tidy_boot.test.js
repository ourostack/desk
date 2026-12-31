import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, promises as fs, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { fileURLToPath } from "node:url"
import { REPAIR_NODE_ENV, TOTAL_BUDGET_MS, compatibleCommand, launchRepair, readReport, reportPath as reportPathFor, runBootChecks, runCompatible, runRepair, startRepair, workspaceTidyCheck } from "../../../../../plugins/desk/hooks/lib/boot-checks.cjs"
import { createRequire } from "node:module"
import { compatibleNode } from "../../../../../plugins/desk/hooks/compatible-node.cjs"
import { bootFixtureEnv } from "../_boot_fixture.js"
import { mkTempRoot } from "../_temp_roots.js"
import { dispositionRecord, mergeTidyEvidence } from "../../../../../plugins/desk/mcp/src/runtime/workspace-evidence.js"
import { removeTree } from "../_remove_tree.js"

// The command-line entry; the registry itself is imported from lib/ above.
const hookPath = new URL("../../../../../plugins/desk/hooks/boot-checks.cjs", import.meta.url)
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()

async function fixture() {
  const root = await mkTempRoot("desk-tidy-boot-")
  const desk = path.join(root, "desk")
  await fs.mkdir(path.join(desk, "_meta"), { recursive: true })
  git(desk, "init", "-b", "main")
  git(desk, "config", "user.name", "Fixture")
  git(desk, "config", "user.email", "fixture@example.invalid")
  git(desk, "commit", "--allow-empty", "-m", "init")
  return { root, desk, env: { ...process.env, HOME: root, DESK: desk, DESK_ACTIVATION_CONFIG: "" } }
}

// Tests that read what the boot line reports (last repair, locks, launch failures) are not timing tests: they lift both the whole-check budget and the inspection budget so a loaded machine cannot turn the line into "budget exceeded". The budgets themselves are asserted by the deadline and cancellation tests below.
const DETAIL_BUDGET_MS = 30_000
// The registry's total budget, which also bounds the workspace-tidy check's own soft deadline.
const BOOT_BUDGET_MS = TOTAL_BUDGET_MS
// A check whose launch never resolves can return only through its timer; this limit fails a check that waits on the launch without mistaking a loaded machine for one.
const STALLED_LAUNCH_LIMIT_MS = 5_000
// The workspace-tidy check alone, through the shared registry. `budgetMs` is the check's own soft deadline (by default its registry budget less the 20 ms margin); the registry's budgets are lifted so only that deadline is under test.
function tidy({ budgetMs, ...options } = {}) {
  return runBootChecks({
    checks: [workspaceTidyCheck], totalBudgetMs: 10 * DETAIL_BUDGET_MS, checkBudgets: { "workspace-tidy": 10 * DETAIL_BUDGET_MS }, record: async () => {},
    ...options, tidyBudgetMs: budgetMs ?? workspaceTidyCheck.budgetMs - 20,
  })
}
function readBootDetails(options) {
  return tidy({ budgetMs: DETAIL_BUDGET_MS, inspectionBudgetMs: DETAIL_BUDGET_MS, ...options })
}
// The detached repair writes its report once it has inspected the fixture; the wait watches for the report and leaves a loaded machine ample room.
const REPAIR_REPORT_WAIT_MS = 30_000
const INCOMPLETE_REPAIR_RETRIES = 5
// A report from a repair whose Git inspection failed, rather than one that inspected and decided.
const inspectionFailed = (report) => report !== undefined && (report.issues.length > 0 || report.left.some((entry) => /Command failed|timed out|incomplete inventory/u.test(entry.reason)))

test("boot check queues a detached repair, returns without waiting, and records complete leftovers", async (t) => {
  assert.equal(typeof runBootChecks, "function")
  const f = await fixture()
  const w = path.join(f.root, "unowned")
  git(f.desk, "worktree", "add", "-b", "unowned", w)
  // The launch is held back: the boot check may queue the repair but the repair does not start until the boot check has returned. That makes the ordering exact. If the boot check waited for the repair it would have no report to return with; here it returns with the repair not yet begun, whatever the machine's speed.
  let held
  const started = performance.now()
  const line = await tidy({ host: "copilot", env: f.env, sessionFolder: f.desk, launch: async (root, env) => { held = { root, env } } })
  const elapsed = performance.now() - started
  t.diagnostic(`boot check returned in ${Math.round(elapsed)} ms (whole-check budget ${BOOT_BUDGET_MS} ms)`)
  const heldReportPath = reportPathFor(f.desk, git(f.desk, "rev-parse", "--absolute-git-dir"))
  await assert.rejects(readReport(heldReportPath), { code: "ENOENT" }, "the repair had not run when the boot check returned")
  // Session start must not wait on the repair. Ordering above is the property; this ceiling only catches a hang. It is far above the slowest coverage-shard time seen (about 900 ms), so a slow runner cannot trip it.
  assert.ok(elapsed < 10_000, `the boot check took ${Math.round(elapsed)} ms`)
  if (held) await launchRepair(held.root, held.env)
  // A repair that started and has nothing to report yet is not news for the agent, so the boot line stays empty.
  assert.ok(line === "" || /inspection deferred/u.test(line), `a loaded machine may run the inventory out of its own deadline: ${line}`)
  if (!held) {
    // A loaded machine can spend the whole budget before the launch, and then nothing is queued until the next session start. Queue the repair the way that next start does, without the budget, so the leftovers are still recorded.
    t.diagnostic("the whole-check budget ran out before the launch; the repair was queued by a second boot check")
    await readBootDetails({ host: "copilot", env: f.env, sessionFolder: f.desk })
  }
  const reportPath = reportPathFor(f.desk, git(f.desk, "rev-parse", "--absolute-git-dir"))
  const waited = performance.now()
  const deadline = Date.now() + REPAIR_REPORT_WAIT_MS
  let report
  while (Date.now() < deadline) {
    try { report = await readReport(reportPath); break } catch (error) { if (error.code !== "ENOENT") throw error }
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  t.diagnostic(`the detached repair wrote its report ${Math.round(performance.now() - waited)} ms after the boot check returned`)
  // Each Git call in a repair has a 2 s limit. On a loaded machine one can run out, and the repair then records an honest incomplete report (an issue, or a leftover whose reason is the failed Git call) that the next session start's repair replaces. Only that outcome is repaired again, a bounded number of times; any other report is asserted as it is.
  for (let attempt = 1; attempt <= INCOMPLETE_REPAIR_RETRIES && inspectionFailed(report); attempt += 1) {
    t.diagnostic(`repair ${attempt} could not finish inspecting on a loaded machine (${JSON.stringify({ issues: report.issues, left: report.left.map((entry) => entry.reason) })}); repairing again as the next session start would`)
    await runRepair(f.desk)
    report = await readReport(reportPath)
  }
  assert.equal(report?.left.length, 1)
  assert.equal(report.left[0].path, w)
  assert.match(report.left[0].reason, /ownership/)
  assert.ok((await fs.stat(w)).isDirectory())
  const next = await readBootDetails({ host: "copilot", env: f.env, sessionFolder: f.desk, launch: async () => {} })
  assert.match(next, /1 left/)
  assert.match(next, /ownership/)
})

test("workspace tidy sends its repair through the registry's launcher seam", async () => {
  const f = await fixture()
  const worktree = path.join(f.root, "unowned")
  git(f.desk, "worktree", "add", "-b", "unowned", worktree)
  const launched = []
  await tidy({
    host: "copilot",
    env: f.env,
    sessionFolder: f.desk,
    launchRepair: async (command, env) => { launched.push({ command, env }) },
  })
  assert.equal(launched.length, 1)
  assert.deepEqual(launched[0].command.slice(-2), ["--repair", f.desk])
  assert.equal(launched[0].env, f.env)
})

test("the background repair command acknowledges spawn without waiting for the repair", async () => {
  const f = await fixture()
  const gate = path.join(f.root, "release-repair")
  const started = path.join(f.root, "repair-started.json")
  const finished = path.join(f.root, "repair-finished")
  const claim = path.join(f.root, "repair-claim")
  const ack = path.join(f.root, "repair-ack")
  const script = path.join(f.root, "delayed-repair.cjs")
  writeFileSync(script, `const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(started)}, JSON.stringify({ pid: process.pid }));
const wait = new Int32Array(new SharedArrayBuffer(4));
while (!fs.existsSync(${JSON.stringify(gate)})) Atomics.wait(wait, 0, 0, 25);
fs.writeFileSync(${JSON.stringify(finished)}, "");
`)
  const env = {
    ...f.env,
    DESK_BOOT_REPAIRS: JSON.stringify([{ command: [process.execPath, script] }]),
    DESK_BOOT_REPAIRS_CLAIM: claim,
    DESK_BOOT_REPAIRS_ACK: ack,
  }
  const result = spawnSync(process.execPath, [fileURLToPath(hookPath), "--background-repairs"], { env, encoding: "utf8", timeout: 5000 })
  try {
    assert.equal(result.status, 0, result.stderr)
    assert.equal(readFileSync(ack, "utf8"), "started")
    assert.equal(existsSync(claim), true)
    const deadline = Date.now() + 10000
    while (!existsSync(started) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25))
    assert.equal(existsSync(started), true, "the repair process starts")
    const { pid } = JSON.parse(readFileSync(started, "utf8"))
    assert.equal(existsSync(finished), false, "the worker returned while its repair was still running")
    assert.doesNotThrow(() => process.kill(pid, 0))
    writeFileSync(gate, "")
    const finishBy = Date.now() + 10000
    while (!existsSync(finished) && Date.now() < finishBy) await new Promise((resolve) => setTimeout(resolve, 25))
    assert.equal(existsSync(finished), true, "the repair finishes after its gate opens")
  } finally {
    writeFileSync(gate, "")
    if (existsSync(started) && !existsSync(finished)) {
      const { pid } = JSON.parse(readFileSync(started, "utf8"))
      try { process.kill(pid, "SIGTERM") } catch {}
    }
  }
})

test("a Copilot session folder that is itself a desk outranks a DESK association in the tidy check", async () => {
  const f = await fixture()
  const other = path.join(f.root, "other")
  await fs.mkdir(path.join(other, "_meta"), { recursive: true })
  await fs.mkdir(path.join(other, "_archive"))
  const launched = []
  const line = await tidy({ host: "copilot", env: f.env, sessionFolder: other, launch: async (...args) => { launched.push(args) } })
  // The shared resolver binds the desk the session was opened in, as on Claude Code.
  assert.doesNotMatch(line, /ambiguous/)
  assert.deepEqual(launched.map(([root]) => root), [await fs.realpath(other)])
})

test("boot failure degrades in one bounded line and never blocks session start", async () => {
  const f = await fixture()
  const bad = path.join(f.root, "bad.json")
  await fs.writeFile(bad, "{")
  const line = await tidy({ host: "claude", env: { ...f.env, DESK_ACTIVATION_CONFIG: bad } })
  assert.match(line, /^Desk boot pre-checks:/)
  assert.match(line, /binding|configuration/)
  assert.ok(line.length <= 512)
})

test("both actual startup hooks include exactly one boot line without changing their host envelope", async () => {
  const f = await fixture()
  // A card the tidy cannot read gives the check something to say, since a clean desk adds no line.
  await fs.mkdir(path.join(f.desk, "track", "unfinished"), { recursive: true })
  await fs.writeFile(path.join(f.desk, "track", "unfinished", "task.md"), "---\ntitle: unfinished\n---\n")
  const plugin = path.resolve(fileURLToPath(hookPath), "../..")
  // Generous budgets: this test is about the envelope and the single line, not about a loaded host's timing.
  const overrides = path.join(f.root, "relax-budgets.cjs")
  await fs.writeFile(overrides, `module.exports = { options: { totalBudgetMs: 5000, checkBudgets: { factory: 2000, "desk-health": 2000, "workspace-tidy": 2000 } }, timing: { optionalLinesDeadlineMs: 30000 } };\n`)
  const env = bootFixtureEnv({ ...f.env, PLUGIN_ROOT: plugin, CLAUDE_PLUGIN_ROOT: plugin, CLAUDE_PROJECT_DIR: f.desk }, overrides)
  for (const host of ["copilot", "claude"]) {
    const result = host === "copilot"
      ? execFileSync(process.execPath, [path.join(plugin, "hooks", "copilot-session-start.cjs")], { env, input: JSON.stringify({ cwd: f.desk }), encoding: "utf8" })
      : execFileSync(process.execPath, [path.join(plugin, "hooks", "claude-session-start.cjs")], { env, encoding: "utf8" })
    const parsed = JSON.parse(result)
    const context = parsed.additionalContext ?? parsed.hookSpecificOutput.additionalContext
    assert.equal((context.match(/Desk boot pre-checks:/gu) ?? []).length, 1)
    assert.match(context, /Desk startup:/)
  }
  // Let the exact fixture-only repairs finish before the fixture owner removes the root.
  await new Promise((resolve) => setTimeout(resolve, 300))
})

test("the complete boot check has a deadline even when launching repair stalls", async (t) => {
  const f = await fixture()
  // Real time: a stalled launch never resolves, so the check returns only through its own timer. The bound is generous for a loaded machine and still fails a check that waits on the launch.
  const started = performance.now()
  const line = await tidy({ host: "copilot", env: f.env, sessionFolder: f.desk, budgetMs: 60, launch: () => new Promise(() => {}) })
  const elapsed = performance.now() - started
  t.diagnostic(`a 60 ms budget returned in ${Math.round(elapsed)} ms with the launch stalled`)
  assert.ok(elapsed < STALLED_LAUNCH_LIMIT_MS, `the boot check took ${Math.round(elapsed)} ms`)
  // The next start retries the check by itself, so the agent hears nothing.
  assert.equal(line, "")

  // Mocked time: the check ends exactly at the budget it was given, not at the 500 ms default, once the launch has begun and stalled.
  t.mock.timers.enable({ apis: ["setTimeout"] })
  let launching
  const launched = new Promise((resolve) => { launching = resolve })
  let result
  const pending = tidy({ host: "copilot", env: f.env, sessionFolder: f.desk, budgetMs: 60, inspectionBudgetMs: DETAIL_BUDGET_MS, launch: () => { launching(); return new Promise(() => {}) } })
    .then((value) => { result = value })
  await launched
  t.mock.timers.tick(59)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(result, undefined, "the check must wait out its whole budget")
  t.mock.timers.tick(1)
  await pending
  assert.equal(result, "")
})

for (const host of ["copilot", "claude"]) test(`R5 actual ${host} hook process cancels its stalled inspection child before the whole-check budget`, async (t) => {
  const f = await fixture()
  const plugin = path.resolve(fileURLToPath(hookPath), "../..")
  const preload = path.join(f.root, "stall-inspection.cjs")
  const proof = path.join(f.root, "process-proof.json")
  // Only the tidy check's inspection is under test here; Desk's migration check has its own budget and tests.
  const overrides = path.join(f.root, "stall-overrides.cjs")
  await fs.writeFile(overrides, `module.exports = { options: { launch: async () => {}, totalBudgetMs: 60000, checkBudgets: { "workspace-tidy": 60000 } }, migrationLine: async () => "" };\n`)
  await fs.writeFile(preload, `
const cp = require("node:child_process");
const fs = require("node:fs");
const original = cp.spawn;
const born = Date.now();
const children = [];
cp.spawn = function(file, args, options) {
  if (!/(?:^|[\\\\/])(?:git|perl)(?:\\.exe)?$/.test(file)) return original.apply(this, arguments);
  const child = original(process.execPath, ["-e", "setTimeout(() => {}, 600000)"], options);
  children.push({pid: child.pid, spawned: Date.now()});
  child.once("close", () => { children.find(x => x.pid === child.pid).closed = Date.now(); });
  return child;
};
require("node:module").syncBuiltinESMExports();
process.once("exit", () => fs.writeFileSync(${JSON.stringify(proof)}, JSON.stringify({born, exited:Date.now(), children})));
`)
  const child = spawn(process.execPath, [path.join(plugin, "hooks", host === "claude" ? "claude-session-start.cjs" : "copilot-session-start.cjs")], {
    env: bootFixtureEnv({ ...f.env, PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH}`, PLUGIN_ROOT: plugin, CLAUDE_PLUGIN_ROOT: plugin, CLAUDE_PROJECT_DIR: f.desk, NODE_OPTIONS: `--require=${preload}` }, overrides), stdio: ["pipe", "pipe", "pipe"],
  })
  // Whatever happens, the hook process does not outlive the test. Its stand-in children end with it or, if it is killed hard, by their own 10 minute limit.
  t.after(() => {
    if (child.exitCode !== null || child.signalCode !== null) return
    child.kill("SIGKILL")
    return once(child, "close")
  })
  let output = ""
  child.stdout.on("data", (chunk) => { output += chunk })
  child.stdin.end(JSON.stringify({ cwd: f.desk }))
  const [code] = await once(child, "close")
  assert.equal(code, 0)
  const parsed = JSON.parse(output)
  assert.match(parsed.additionalContext ?? parsed.hookSpecificOutput.additionalContext, /Desk boot pre-checks:.*deferred/)
  const timing = JSON.parse(await fs.readFile(proof, "utf8"))
  assert.equal(timing.children.length, 1)
  assert.ok(timing.children.every((entry) => entry.closed), "every exact owned child closed")
  // The stand-in child never exits by itself, so it can only have closed because the hook cancelled it. The whole-check budget and the check's own budget are lifted to 60 s in the hook process (the preload above), so neither can have ended it: only the inspection's own cancellation, which is the subject, is left. No wall-clock bound: a loaded machine slows process start, not the cancellation.
  assert.ok(timing.exited - timing.born < 60000, "the hook ended before the lifted budgets, so the inspection's own cancellation ended the child")
  for (const entry of timing.children) assert.throws(() => process.kill(entry.pid, 0), { code: "ESRCH" })
})

test("R3/R2 CLI acknowledges exact canonical accounting and refuses wrong revocation authority", async () => {
  const f = await fixture()
  const common = git(f.desk, "rev-parse", "--absolute-git-dir")
  const entry = dispositionRecord({ repository: common, worktree: "/recorded/topic", branch: "refs/heads/topic", head: "abc", owner: "task" }, "removed", true)
  await fs.writeFile(reportPathFor(f.desk, common), JSON.stringify(mergeTidyEvidence({}, {}, entry)))
  const run = (args) => spawnSync(process.execPath, [fileURLToPath(hookPath), ...args], { encoding: "utf8", env: f.env })
  const ack = run(["--ack", f.desk, entry.id, entry.digest, "task.md#resources"])
  assert.equal(ack.status, 0, ack.stderr)
  assert.equal(JSON.parse(ack.stdout).resources.length, 0)
  const revoked = run(["--revoke", common, f.desk, "refs/heads/main", "wrong-owner"])
  assert.equal(revoked.status, 1)
  assert.doesNotMatch(revoked.stderr, /usage:/)
  const invalid = run([])
  assert.equal(invalid.status, 1)
  assert.match(invalid.stderr, /usage:/)
})

test("boot reports absent bindings, malformed reports and repair launch failures explicitly", async () => {
  assert.equal(await tidy(), "", "with no bound desk there is nothing to tidy and nothing to say")
  // A binding whose folder is gone is unavailable, not absent: the line agrees with the startup line above it.
  const gone = path.join(await mkTempRoot("desk-boot-gone-"), "gone-desk")
  assert.equal(await tidy({ host: "copilot", env: { DESK: gone } }), "Desk boot pre-checks: workspace-tidy skipped; the bound desk is unavailable; see desk_status.")
  const f = await fixture()
  const common = git(f.desk, "rev-parse", "--absolute-git-dir")
  const file = reportPathFor(f.desk, common)
  await fs.writeFile(file, "{")
  await assert.rejects(runRepair(f.desk), /JSON/)
  const bad = await readBootDetails({ host: "claude", env: f.env, launch: async () => {} })
  assert.match(bad, /report unreadable/)
  await fs.writeFile(file, JSON.stringify({ root: "different", removed: [], left: [], issues: [] }))
  assert.doesNotMatch(await readBootDetails({ host: "claude", env: f.env, launch: async () => {} }), /Last repair/)
  assert.match(await readBootDetails({ host: "claude", env: f.env, launch: async () => { throw new Error("launch failed") } }), /launch failed/)
  const nonGit = path.join(f.root, "nonGit")
  await fs.mkdir(nonGit)
  // A deliberately invalid repository marker prevents this isolated fixture
  // from discovering a parent checkout when TMPDIR is inside a worktree.
  await fs.writeFile(path.join(nonGit, ".git"), "gitdir: absent-fixture-repository\n")
  await assert.rejects(runRepair(nonGit), /not an inspectable/)
  await fs.unlink(file)
  await fs.symlink(path.join(f.desk, "tracked"), file)
  await assert.rejects(readReport(file), /unsafe/)
})

// These tests are about what the boot check says and starts, not its timing.
const bootLine = readBootDetails

test("the boot path does no Node search: it starts the repair launcher in the hook's own Node", async (t) => {
  const f = await fixture()
  const alias = path.join(f.root, "desk-alias")
  await fs.symlink(f.desk, alias)
  // The one in-process swap left: the registry reads the resolver through its module object, so the test replaces it there.
  const resolver = createRequire(import.meta.url)("../../../../../plugins/desk/hooks/compatible-node.cjs")
  const original = resolver.compatibleNode
  let searches = 0
  resolver.compatibleNode = () => { searches += 1; throw new Error("no Node search on the boot path") }
  t.after(() => { resolver.compatibleNode = original })
  const launched = []
  const line = await bootLine({ host: "claude", env: { ...f.env, DESK: alias }, launch: async (...args) => { launched.push(args) } })
  assert.equal(line, "")
  assert.equal(searches, 0)
  assert.deepEqual(launched.map(([root]) => root), [alias], "the launcher gets the binding's own spelling")

  const spawned = []
  const fakeChild = { once: (event, handler) => { if (event === "spawn") setImmediate(handler) }, unref: () => {} }
  await launchRepair(alias, f.env, (command, args, options) => { spawned.push({ command, args, detached: options.detached }); return fakeChild })
  assert.deepEqual(spawned, [{ command: process.execPath, args: [fileURLToPath(hookPath), "--repair", alias], detached: true }])
  assert.equal(searches, 0)
})

test("the repair launcher runs the repair in a compatible Node, and with none records it for the next boot line", async () => {
  const f = await fixture()
  const file = reportPathFor(f.desk, git(f.desk, "rev-parse", "--absolute-git-dir"))
  const repaired = []
  const repair = async (root) => { repaired.push(root); return { repaired: root } }

  // The real resolver forced to find nothing: an old running Node, and no other Node anywhere.
  const empty = await mkTempRoot("desk-no-node-")
  const bare = { ...f.env, PATH: empty, HOME: empty, DESK_NODE_SYSTEM_PREFIX: empty, NVM_DIR: "", FNM_DIR: "", VOLTA_HOME: "", ASDF_DATA_DIR: "", MISE_DATA_DIR: "", XDG_DATA_HOME: "", USERPROFILE: empty, APPDATA: empty, LOCALAPPDATA: empty, NVM_HOME: "", NVM_SYMLINK: "", ProgramFiles: empty, "ProgramFiles(x86)": empty }
  const probeBudgets = []
  const noNode = (options) => { probeBudgets.push(options.probeBudgetMs); return compatibleNode({ ...options, env: bare, registryPath: () => [], current: { path: path.join(empty, "node"), version: "v16.20.2", abi: "93" } }) }
  assert.deepEqual(await startRepair(f.desk, { env: f.env, resolveNode: noNode, repair }), { started: false, reason: "no Node >=22.18.0 found" })
  assert.deepEqual(probeBudgets, [3000], "nothing waits on the launcher, so it may probe for longer than the hook could")
  assert.deepEqual(repaired, [])
  assert.equal(JSON.parse(await fs.readFile(`${file}.node.json`, "utf8")).range, ">=22.18.0")
  assert.equal(await bootLine({ host: "claude", env: f.env, launch: async () => {} }), "Desk boot pre-checks: workspace-tidy last repair not started: it needs Node >=22.18.0 and none was found; deferred (0 listed)")

  // This Node fits: the repair runs here, and the stale no-Node status goes.
  assert.deepEqual(await startRepair(f.desk, { env: f.env, resolveNode: () => ({ node: process.execPath, range: ">=22.18.0" }), repair }), { repaired: f.desk })
  await assert.rejects(fs.lstat(`${file}.node.json`), { code: "ENOENT" })

  // Another Node fits: the launcher re-executes itself there and waits.
  const spawned = []
  const child = (code) => (command, args, options) => {
    spawned.push({ command, args, marked: options.env[REPAIR_NODE_ENV] })
    return { once: (event, handler) => { if (event === "close") setImmediate(() => handler(code)) } }
  }
  const other = { node: "/other/node", range: ">=22.18.0" }
  assert.deepEqual(await startRepair(f.desk, { env: f.env, resolveNode: () => other, spawnChild: child(0), repair }), { started: true, node: "/other/node" })
  assert.deepEqual(spawned[0], { command: "/other/node", args: [fileURLToPath(hookPath), "--repair", f.desk], marked: "1" })
  await assert.rejects(startRepair(f.desk, { env: f.env, resolveNode: () => other, spawnChild: child(3), repair }), /exited with 3/)
  const failing = () => ({ once: (event, handler) => { if (event === "error") setImmediate(() => handler(new Error("spawn ENOENT"))) } })
  await assert.rejects(startRepair(f.desk, { env: f.env, resolveNode: () => other, spawnChild: failing, repair }), /ENOENT/)

  // The re-executed repair runs itself, with no second search.
  assert.deepEqual(await startRepair(f.desk, { env: { ...f.env, [REPAIR_NODE_ENV]: "1" }, resolveNode: () => { throw new Error("no second search") }, repair }), { repaired: f.desk })

  // The status is written like the report: never through a symlink, never over a hard link, and a directory there is named.
  if (process.platform !== "win32") {
    const victim = path.join(f.root, "victim.txt")
    await fs.writeFile(victim, "untouched\n")
    await fs.symlink(victim, `${file}.node.json`)
    await startRepair(f.desk, { env: f.env, resolveNode: () => ({ node: null, range: ">=22.18.0" }), repair })
    assert.equal(await fs.readFile(victim, "utf8"), "untouched\n")
    assert.equal((await fs.lstat(`${file}.node.json`)).isFile(), true)
    await fs.rm(`${file}.node.json`)
    await fs.symlink(victim, `${file}.node.json`)
    await startRepair(f.desk, { env: f.env, resolveNode: () => ({ node: process.execPath, range: ">=22.18.0" }), repair })
    await assert.rejects(fs.lstat(`${file}.node.json`), { code: "ENOENT" }, "clearing removes the link, not its target")
    assert.equal(await fs.readFile(victim, "utf8"), "untouched\n")
    await fs.link(victim, `${file}.node.json`)
    assert.match(await bootLine({ host: "claude", env: f.env, launch: async () => {} }), /repair Node status unreadable; deferred/, "a hard-linked status is refused")
    await fs.rm(`${file}.node.json`)
  }
  await fs.mkdir(`${file}.node.json`)
  await assert.rejects(startRepair(f.desk, { env: f.env, resolveNode: () => ({ node: null, range: ">=22.18.0" }), repair }), /could not record the workspace-tidy Node status/)
  assert.equal((await fs.readdir(path.dirname(file))).some((name) => name.endsWith(".tmp")), false, "no temporary file is left behind")
  repaired.length = 0
  assert.deepEqual(await startRepair(f.desk, { env: f.env, resolveNode: () => ({ node: process.execPath, range: ">=22.18.0" }), repair }), { repaired: f.desk }, "a directory there never stops the repair")
  await removeTree(`${file}.node.json`)

  // An unreadable status is named, never fatal.
  await fs.writeFile(`${file}.node.json`, "{")
  assert.match(await bootLine({ host: "claude", env: f.env, launch: async () => {} }), /repair Node status unreadable; deferred/)
  await fs.writeFile(`${file}.node.json`, JSON.stringify({ range: 20 }))
  assert.match(await bootLine({ host: "claude", env: f.env, launch: async () => {} }), /repair Node status unreadable; deferred/)
  await fs.rm(`${file}.node.json`)
  await fs.mkdir(`${file}.node.json`)
  assert.match(await bootLine({ host: "claude", env: f.env, launch: async () => {} }), /repair Node status unreadable; deferred/)
})

test("the --compatible launcher runs a script in the Node the resolver picks, and starts nothing without one", async () => {
  const f = await fixture()
  const script = path.join(f.root, "work.cjs")
  const proof = path.join(f.root, "ran.txt")
  await fs.writeFile(script, `require("node:fs").writeFileSync(${JSON.stringify(proof)}, process.argv.slice(2).join(" "))\n`)
  assert.deepEqual(compatibleCommand(script, "a", "b"), [process.execPath, fileURLToPath(hookPath), "--compatible", script, "a", "b"])
  const budgets = []
  assert.deepEqual(await runCompatible(script, ["a"], { env: f.env, resolveNode: (options) => { budgets.push(options.probeBudgetMs); return { node: null, range: ">=22.18.0" } } }), { started: false, reason: "no Node >=22.18.0 found" })
  assert.deepEqual(budgets, [3000])
  await assert.rejects(fs.lstat(proof), { code: "ENOENT" }, "nothing started")
  assert.deepEqual(await runCompatible(script, ["a", "b"], { env: f.env, resolveNode: () => ({ node: process.execPath, range: ">=22.18.0" }) }), { started: true, node: process.execPath, code: 0 })
  assert.equal(await fs.readFile(proof, "utf8"), "a b")
  const failing = () => ({ once: (event, handler) => { if (event === "error") setImmediate(() => handler(new Error("spawn ENOENT"))) } })
  await assert.rejects(runCompatible(script, [], { env: f.env, resolveNode: () => ({ node: "/missing/node", range: ">=22.18.0" }), spawnChild: failing }), /ENOENT/)

  // The real CLI, from this process's Node, which fits.
  await fs.rm(proof)
  const run = spawnSync(process.execPath, [fileURLToPath(hookPath), "--compatible", script, "via-cli"], { env: f.env, encoding: "utf8" })
  assert.equal(run.status, 0, run.stderr)
  assert.equal(await fs.readFile(proof, "utf8"), "via-cli")
})

test("a Copilot session folder that is a symlink alias of the bound desk is not ambiguous", async () => {
  const f = await fixture()
  const alias = path.join(f.root, "desk-alias")
  await fs.symlink(f.desk, alias)
  const launched = []
  const line = await bootLine({ host: "copilot", env: f.env, sessionFolder: alias, launch: async (...args) => { launched.push(args) } })
  assert.equal(line, "")
  assert.equal(launched.length, 1)
})

test("a slow report read does not authorize a late launch", async (t) => {
  const f = await fixture()
  const common = git(f.desk, "rev-parse", "--absolute-git-dir")
  const file = reportPathFor(f.desk, common)
  await fs.writeFile(file, JSON.stringify({ root: f.desk, removed: [], left: [], issues: [] }))
  const read = fs.readFile.bind(fs)
  let release
  const entered = new Promise((resolve) => { release = resolve })
  let finish
  const delayed = t.mock.method(fs, "readFile", async (candidate, ...args) => {
    if (candidate === file) { release(); await new Promise((resolve) => { finish = resolve }) }
    return read(candidate, ...args)
  })
  let launched = false
  // Mocked time: the whole-check budget expires while the report read is held, however long a loaded machine takes to reach that read.
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const pending = tidy({ host: "claude", env: f.env, budgetMs: 500, inspectionBudgetMs: DETAIL_BUDGET_MS, launch: async () => { launched = true } })
  await entered
  t.mock.timers.tick(500)
  assert.equal(await pending, "")
  t.mock.timers.reset()
  finish()
  await new Promise((resolve) => setTimeout(resolve, 25))
  assert.equal(launched, false)
  delayed.mock.restore()
})

test("whole-check cancellation suppresses launch when inventory resolves late", async (t) => {
  const f = await fixture()
  const realpath = fs.realpath.bind(fs)
  let finish, entered
  const ready = new Promise((resolve) => { entered = resolve })
  t.mock.method(fs, "realpath", async (file) => {
    if (file === f.desk) { entered(); await new Promise((resolve) => { finish = resolve }) }
    return realpath(file)
  })
  let launched = false
  // Mocked time: the whole-check budget expires while inventory is held, however long a loaded machine takes to reach it.
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const check = tidy({ host: "claude", env: f.env, budgetMs: 50, launch: async () => { launched = true } })
  await ready
  t.mock.timers.tick(50)
  assert.equal(await check, "")
  t.mock.timers.reset()
  finish()
  await new Promise((resolve) => setTimeout(resolve, 25))
  assert.equal(launched, false)
})

import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { hookEntries, measureSkillIntake, runHook } from "../../../../blackbox/lib/hooks.mjs"
import { treeRssKiB, workerProbe } from "../../../../blackbox/lib/proc.mjs"
import { deskStateDir, makeDesk, makeHome, personEnv, stageIndexNote } from "../../../../blackbox/lib/world.mjs"
import { recordCopilotSession } from "../../../../../plugins/desk/mcp/src/runtime/copilot-session.js"
import { syncSourceMirror } from "../../../../../plugins/desk/mcp/src/runtime/bootstrap.js"
import { mkTempRoot } from "../_temp_roots.js"

const search = (ready, total = 100) => ({
  state: ready === total ? "ready" : "preparing",
  sections_total: total, sections_ready: ready, message: "PRIVATE",
})
const entry = { command: "PRIVATE", timeoutMs: 5000, matcher: "skill" }
const result = (skill) => ({
  code: 0, ms: 40, timedOut: false, overBudget: false, stderr: "PRIVATE",
  stdout: skill === "brainstorming" ? '{"additionalContext":"Desk intake handoff (PRIVATE)"}' : "{}",
})

async function skillWorld() {
  const cwd = await mkTempRoot("PRIVATE-")
  const pluginRoot = fileURLToPath(new URL("../../../../../plugins/desk", import.meta.url))
  const sessionId = "11111111-1111-4111-8111-111111111111"
  const env = { ...personEnv(cwd), PLUGIN_ROOT: pluginRoot, COPILOT_AGENT_SESSION_ID: sessionId }
  assert.equal(recordCopilotSession({ sessionId, folder: cwd, stateDir: deskStateDir(cwd) }), true)
  const entries = hookEntries({ host: "copilot", pluginRoot, event: "postToolUse",
    manifestPath: path.join(pluginRoot, "hooks", "copilot-hooks.json") })
  const windows = new Map()
  const launch = async (hook, skill, timingDir = cwd) => {
    const payload = { sessionId, timestamp: Date.now(), cwd, toolName: "skill", toolArgs: JSON.stringify({ skill }),
      toolResult: { resultType: "success", textResultForLlm: 'Skill "brainstorming" loaded successfully. Follow the instructions in the skill context.' } }
    const run = await runHook(hook, { env, cwd, payload, timingDir, windows, rss: { started: 4, finished: 3 } })
    if (hook === entries[1]) assert.deepEqual(JSON.parse(run.stdout), {})
    return run
  }
  return { cwd, entries, launch, windows }
}

test("both real skill commands keep the handoff and report shell and Node time separately", async () => {
  const { entries, launch, windows } = await skillWorld()
  const samples = []
  await measureSkillIntake({ repeat: 1, samples, entries, status: async () => search(100), launch })
  assert.deepEqual(samples.filter(s => s.hook === 0).map(s => s.intake), [true, false])
  assert.equal(samples.filter(s => s.hook === 1).length, 2)
  for (const { ms, stages } of samples) {
    assert.ok(stages?.node, "missing Node timing in the saved sample")
    assert.ok(windows.has(stages), "a later worker exit must be attributable to the measured command")
    assert.equal(stages.rssPolls, 1, "count a memory poll already in progress when the shell started")
    assert.ok(stages.nodeStartMs === null || (stages.nodeStartMs >= 0 && stages.nodeStartMs + stages.node.exitMs <= ms))
    for (const value of [stages.spawnMs, stages.stdinMs, stages.stdoutMs, stages.exitMs])
      assert.ok(Number.isFinite(value) && 0 <= value && value <= ms)
    assert.ok(stages.spawnMs <= stages.stdoutMs)
    const { startupMs, readyMs, inputMs, exitMs, cpuMs } = stages.node
    assert.ok(0 <= startupMs && startupMs <= readyMs && readyMs <= inputMs && inputMs <= exitMs && exitMs <= ms)
    assert.ok(cpuMs >= 0)
  }
  assert.doesNotMatch(JSON.stringify(samples), /PRIVATE|11111111-|brainstorming|additionalContext/u)
})

test("the actual source-mirror worker reports both upstream read strategies with unchanged delivery", async () => {
  const root = await mkTempRoot("PRIVATE-")
  const env = personEnv(makeHome(root))
  const { desk } = makeDesk({ root, env })
  const mcpRoot = fileURLToPath(new URL("../../../../../plugins/desk/mcp", import.meta.url))
  const mirror = syncSourceMirror({ mcpRoot, runtimeCacheDir: path.join(root, "runtime") })
  const script = path.join(mirror, "scripts", "sync-push.js")
  const git = args => {
    const result = spawnSync("git", ["-C", desk, ...args], { env, encoding: "utf8", windowsHide: true, timeout: 10000 })
    assert.equal(result.status, 0)
    return result.stdout.trim()
  }
  const calls = []
  for (const grouped of [false, true]) {
    git(["commit", "--allow-empty", "-m", "PRIVATE"])
    const probe = workerProbe(root, grouped)
    const during = {}, after = {}
    const start = Date.now()
    const worker = spawnSync(process.execPath, [script, "--root", desk, "--debounce-ms", "0"], {
      env: probe.env(env), encoding: "utf8", windowsHide: true, timeout: 30000,
    })
    assert.equal(worker.status, 0, worker.error?.code ?? worker.signal ?? `worker exited ${worker.status}`)
    assert.equal(git(["rev-parse", "HEAD"]), git(["rev-parse", "@{u}"]))
    probe.windows.set(during, [start, Date.now()])
    probe.windows.set(after, [Date.now() + 1, Date.now() + 100])
    probe.collect()
    assert.equal(during.load.workers, 1)
    assert.ok(during.load.gitCalls > 0 && during.load.gitMs > 0)
    assert.equal(during.load.totalGitCalls, during.load.gitCalls)
    assert.equal(during.load.batches > 0, grouped)
    calls.push(during.load.totalGitCalls)
    assert.equal(after.load.workers, 0)
    assert.equal(after.load.gitCalls, 0)
    assert.equal(after.load.totalGitCalls, during.load.gitCalls)
    assert.doesNotMatch(JSON.stringify(during), /PRIVATE|sync-push|\\.git/u)
  }
  assert.ok(calls[1] < calls[0], `expected fewer Git launches, got ${calls}`)
})

test("the server CPU bound includes both edges, and missing worker evidence stays visible", async () => {
  const root = await mkTempRoot("PRIVATE-")
  const probe = workerProbe(root, false)
  const dir = probe.env({}).DESK_BLACKBOX_WORKER_DIR
  fs.writeFileSync(path.join(dir, "incomplete"), "")
  fs.writeFileSync(path.join(dir, "server"), JSON.stringify({
    role: "server", start: 1, end: 500, intervals: [[1, 0], [100, 10], [200, 25], [300, 30], [400, 55]],
  }))
  const stages = {}
  probe.windows.set(stages, [125, 250])
  probe.collect()
  assert.equal(stages.load.serverCpuUpperMs, 20)
  assert.equal(stages.load.serverSpanMs, 200)
  assert.equal(stages.load.incomplete, 1)
})

test("the Windows memory sample attributes Git independently of Node preloads", async () => {
  const sampled = { push: 0, server: 0, other: 0 }
  const rows = [
    [1, 0, 50, 0], [2, 1, 6, 2], [3, 2, 7, 1], [4, 3, 9, 1],
    [5, 1, 5, 1], [6, 1, 1, 0], [7, 6, 2, 1], [8, 0, 5000, 1],
  ]
  assert.equal(await treeRssKiB(1, sampled, async () => rows), 80)
  assert.deepEqual(sampled, { push: 2, server: 1, other: 1 })
})

test("a missing timing record cannot turn a late freshness hook into a pass", async () => {
  const samples = []
  const { cwd, entries, launch } = await skillWorld()
  const run = await launch(entries[1], "brainstorming", path.join(cwd, "missing"))
  assert.equal(run.code, 0)
  assert.equal(run.stages.node, null)
  assert.equal(run.stages.nodeStartMs, null)
  await assert.rejects(measureSkillIntake({
    repeat: 2, samples, entries, status: async () => search(15, 15),
    launch: async (hook, skill) => hook === entries[1] && skill === "brainstorming"
      ? { ...run, ms: 5028.1676, overBudget: true }
      : result(skill),
  }), /normal match #1 took 5028 ms, over its 5000 ms/u)
  assert.equal(samples[1].stages.node, null)
})

test("a late intake still records both skill events, the failing hook and the search progress around it", async () => {
  const samples = []
  const statuses = [search(10), search(75), search(100), search(100), search(100)]
  await assert.rejects(measureSkillIntake({
    repeat: 2, samples, entries: [entry, entry],
    status: async () => statuses.shift(),
    launch: async (hook, skill) => samples.length === 0
      ? { ...result(skill), ms: 5358, overBudget: true }
      : result(skill),
  }), /postToolUse.*#0.*5358.*5000/u)
  assert.deepEqual(samples.map(s => [s.repeat, s.input, s.hook, s.ms, s.overBudget]), [
    [2, "match", 0, 5358, true], [2, "match", 1, 40, false],
    [2, "other", 0, 40, false], [2, "other", 1, 40, false],
  ])
  assert.deepEqual(samples[0].before, { ready: 10, total: 100 })
  assert.deepEqual(samples[0].after, { ready: 75, total: 100 })
  assert.deepEqual(samples[2].before, { ready: 100, total: 100 })
  assert.doesNotMatch(JSON.stringify(samples), /PRIVATE/u)
})

test("unavailable search evidence stays unknown and a later hook failure still fails the check", async () => {
  const samples = []
  await assert.rejects(measureSkillIntake({
    repeat: 1, samples, entries: [entry, entry],
    status: async () => { throw new Error("PRIVATE") },
    launch: async (hook, skill) => samples.length === 3
      ? { ...result(skill), code: null, timedOut: true, ms: 7020, overBudget: true }
      : result(skill),
  }), /other.*#1.*timed out/u)
  assert.equal(samples[3].timedOut, true)
  assert.equal(samples[3].before, null)
  assert.equal(samples[3].after, null)
})

test("a quick hook must still deliver intake only for the matching skill, without echoing output", async () => {
  for (const [stdout, reason] of [
    ['{"additionalContext":"PRIVATE"}', /no intake/u],
    [result("brainstorming").stdout, /another skill/u],
    ["intake failed: PRIVATE", /invalid JSON/u],
  ]) {
    await assert.rejects(measureSkillIntake({
      repeat: 1, samples: [], entries: [entry], status: async () => search(100),
      launch: async () => ({ ...result("other"), stdout }),
    }), error => reason.test(error.message) && !error.message.includes("PRIVATE"))
  }
})

test("the controls require observed progress followed by a stable, fully indexed desk", async () => {
  const samples = []
  const control = (phase, initial, final) => measureSkillIntake({
    repeat: 1, samples, entries: [entry, entry], phase, initial,
    status: async () => final,
    launch: async (hook, skill) => result(skill),
  })
  await control("reindex", search(10), search(75))
  await control("idle", search(100), search(100))
  assert.deepEqual(samples.map(s => [s.phase, s.hook, s.input, s.intake]), [["reindex", 0, "match", true], ["idle", 0, "match", true]])
  await assert.rejects(control("reindex", search(10), search(10)), /progress/u)
  await assert.rejects(control("reindex", search(10), search(20, 110)), /progress/u)
  await assert.rejects(control("idle", search(100), search(99)), /ready/u)
  await assert.rejects(control("idle", search(100), { ...search(100), state: "model_unavailable" }), /ready/u)
  assert.equal(samples.at(-1).after, null)
})

test("idle must cover the same sections as a complete reindex observation in this repeat", async () => {
  const samples = []
  const control = (repeat, phase, initial, final) => measureSkillIntake({
    repeat, phase, samples, entries: [entry], initial, status: async () => final,
    launch: async (hook, skill) => result(skill),
  })
  await control(1, "reindex", search(4, 1028), search(452, 1028))
  await assert.rejects(control(1, "idle", search(4, 4), search(4, 4)), /pair/u)
  await assert.rejects(control(2, "idle", search(1028, 1028), search(1028, 1028)), /pair/u)
  await assert.rejects(control(3, "reindex", search(4, 1028), null), /progress/u)
  await assert.rejects(control(3, "idle", search(1028, 1028), search(1028, 1028)), /pair/u)
  assert.equal(samples.at(-2).after, null)
})

test("commands that do not match skill still report late exits and timeouts without failing intake", async () => {
  const samples = []
  const task = { ...entry, matcher: "task|read_agent" }
  const shell = { ...entry, matcher: "bash|powershell" }
  await measureSkillIntake({
    repeat: 1, samples, entries: [entry, entry, task, shell], status: async () => search(100),
    launch: async (hook, skill) => {
      if (hook === task) return { ...result(skill), code: 1, ms: 5358, overBudget: true }
      if (hook === shell) return { ...result(skill), code: null, ms: 7020, timedOut: true, overBudget: true }
      return result(skill)
    },
  })
  assert.equal(samples.length, 8)
  assert.deepEqual(samples.filter(s => !s.applies).map(s => [s.hook, s.ms]), [[2, 5358], [3, 7020], [2, 5358], [3, 7020]])
})

test("index note setup and cleanup fail without exposing paths to the result recorder", async () => {
  const root = await mkTempRoot("PRIVATE-")
  const desk = path.join(root, "desk")
  const safe = error => !error.message.includes(root) && !error.message.includes(".md")
  assert.throws(() => stageIndexNote({ root, desk }), error => safe(error) && /create/u.test(error.message))
  fs.mkdirSync(path.join(desk, "_meta", "tips"), { recursive: true })
  const cleanup = stageIndexNote({ root: path.join(root, "PRIVATE"), desk })
  assert.throws(cleanup, error => safe(error) && /remove/u.test(error.message))
})

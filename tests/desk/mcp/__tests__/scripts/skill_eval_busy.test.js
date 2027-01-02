import { after, before, mock, test } from "node:test"
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import { createRequire } from "node:module"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { removeTreeSync } from "../_remove_tree.js"

const require = createRequire(import.meta.url)
const childProcess = require("node:child_process")
const account = require("../../../../../scripts/copilot-account.cjs")
const { busyNumbers } = require("../../../../../scripts/skill-evals-busy.cjs")
const skip = process.platform === "win32" ? "the runner stops before a case on Windows" : false
const elsewhere = /another Mac, or GitHub's machines/u
let runCommand, hangs

// Only the Copilot commands are stand-ins. The step a test names is a real process that never ends, so its time limit is real. The
// others answer in this process, so a slow computer can't make them time out too.
const answers = {
  extraction: "",
  subject: JSON.stringify({ type: "assistant.message", data: { content: "Synthetic answer." } }),
  judge: JSON.stringify({ checks: [{ id: "ok", passed: true, evidence: "Synthetic answer." }] }),
}
function answering(text, timing) {
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() })
  // Before any timer, even one already due after a stall.
  process.nextTick(() => {
    child.emit("spawn")
    child.stdout.end(`${text}\n`)
    const now = Number(process.hrtime.bigint() / 1000000n)
    child.stderr.end(timing ? `${timing.tag}start ${now}\n${timing.tag}end ${now} 0\n` : "")
    child.emit("exit", 0)
    child.emit("close", 0)
  })
  return child
}

before(() => {
  const { spawn, spawnSync } = childProcess
  mock.method(account, "copilotEnvironment", () => ({ PATH: process.env.PATH, COPILOT_GITHUB_TOKEN: "synthetic" }))
  mock.method(childProcess, "spawnSync", (program, ...rest) => program === "copilot" ? { status: 0, stdout: "GitHub Copilot CLI 1.0.0" } : spawnSync(program, ...rest))
  mock.method(childProcess, "spawn", (program, args, options) => {
    if (program === process.execPath && args[1] === "subject") {
      if (hangs === "pipes" && options.env.DESK_EVAL_TURN === "2") {
        const child = new EventEmitter()
        process.nextTick(() => child.emit("error", new Error("spawn EMFILE")))
        return child
      }
      if (hangs === "launcher") return spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], options)
      if (hangs === "setup") return spawn(process.execPath, ["-e", 'console.error("waiting for the launcher"); setTimeout(() => {}, 60000)'], options)
      if (hangs === "subject") return spawn(process.execPath, [...args.slice(0, 3), process.execPath, "-e", "setTimeout(() => {}, 60000)"], options)
      return answering(answers.subject, JSON.parse(args[2]))
    }
    if (program !== "copilot") return spawn(program, args, options)
    const step = args.includes("--version") ? "extraction" : args.includes("-s") ? "judge" : "subject"
    return step === hangs ? spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], options) : answering(answers[step])
  })
  runCommand = require("../../../../../scripts/skill-evals-run.cjs").runCommand
})
after(() => mock.reset())

function computer(t, { load, platform = "darwin", pressure = "1\n" }) {
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform")
  Object.defineProperty(process, "platform", { value: platform })
  t.after(() => Object.defineProperty(process, "platform", descriptor))
  t.mock.method(os, "loadavg", () => load)
  t.mock.method(os, "cpus", () => Array(10).fill({}))
  t.mock.method(childProcess, "execFileSync", () => {
    if (pressure === null) throw new Error("no sysctl")
    return pressure
  })
}

async function run(t, step, { actions, args = ["--timeout-seconds", "1"] } = {}) {
  hangs = step
  const before = process.env.GITHUB_ACTIONS
  if (actions) process.env.GITHUB_ACTIONS = "true"
  else delete process.env.GITHUB_ACTIONS
  t.after(() => { if (before === undefined) delete process.env.GITHUB_ACTIONS; else process.env.GITHUB_ACTIONS = before })
  const lines = []
  t.mock.method(console, "log", (line) => { lines.push(String(line)) })
  const suite = { id: "fixture", sources: [], cases: ["one", "two"].map((id) => ({ id, prompt: id, checks: [{ id: "ok", evidenceType: "response" }] })) }
  if (step === "pipes") suite.cases[0].earlierPrompts = ["Prepare."]
  const api = {
    validateRepo: (root) => ({ entries: [{ file: `${root}/fixture.json`, fingerprint: "changed", suite }] }),
    validateReasoningEffort() {}, contractFingerprint: () => "test", fail: (message) => { throw new Error(message) },
  }
  const error = await runCommand(["fixture", "--harness", "copilot", "--no-receipt", ...args], api).then(() => null, (reason) => reason.message)
  return { error, output: lines.join("\n") }
}

const loaded = { load: [380, 240, 90] }
const numbers = "load 380 over 1 minute and 240 over 5, on 10 processors; memory pressure normal"

for (const busy of [false, true]) {
  test(`deadline before subject launch is an unjudged loss on a ${busy ? "busy" : "quiet"} machine`, { skip }, async t => {
    computer(t, busy ? loaded : { load: [1, 1, 1] })
    const { error, output } = await run(t, "launcher")
    assert.match(error, /not a behavior failure; this case was not judged.*timed out before the subject started/u)
    assert.equal(error.includes(numbers), busy)
    assert.doesNotMatch(error, /Fix the behavior/u)
    assert.doesNotMatch(output, /SUBJECT TIME |checks passed/u)
  })
  test(`suite deadline before launch keeps the ${busy ? "busy" : "quiet"} launcher diagnostic`, { skip }, async t => {
    computer(t, busy ? loaded : { load: [1, 1, 1] })
    const { error, output } = await run(t, "setup", { args: ["--suite-timeout-seconds", "3", "--timeout-seconds", "10"] })
    assert.match(error, /not a behavior failure; this case was not judged.*timed out before the subject started.*waiting for the launcher/u)
    assert.equal(error.includes(numbers), busy)
    assert.doesNotMatch(error, /Fix the behavior/u)
    assert.doesNotMatch(output, /SUBJECT TIME |checks passed/u)
  })
}

test("a case that times out on a busy computer shows the numbers and says it didn't run", { skip }, async t => {
  computer(t, loaded)
  const { error, output } = await run(t, "subject")
  for (const id of ["one", "two"]) assert.ok(error.includes(`case ${id}: the subject process timed out while this computer was busy (${numbers}), so the case didn't run`), error)
  assert.match(error, /These timeouts say nothing about the skill/u)
  assert.match(error, elsewhere)
  assert.doesNotMatch(error, /Fix the behavior|knownFailure/u)
  assert.ok(output.includes(`This computer is already busy (${numbers}), so cases may time out.`), output)
  assert.match(output, elsewhere)
})

test("the same timeout on a quiet computer prints nothing extra", { skip }, async t => {
  computer(t, { load: [4, 5, 6] })
  const { error, output } = await run(t, "subject")
  assert.match(error, /suite\(s\) failed: fixture\.\nfixture: case one: the subject process timed out: /u)
  assert.match(error, /Fix the behavior or the skill/u)
  assert.doesNotMatch(error + output, /busy|didn't run|processors|memory pressure/u)
})

test("a busy computer never stops, queues or caps a run", { skip }, async t => {
  computer(t, loaded)
  const { error, output } = await run(t, "nothing", { args: [] })
  assert.equal(error, null)
  assert.match(output, /2\/2 check\(s\) passed across 2 case\(s\)/u)
  assert.equal(output.match(/SUBJECT TIME /gu)?.length, 2)
})

test("a judge that times out on a busy computer leaves the case unjudged and keeps the advice", { skip }, async t => {
  computer(t, loaded)
  const { error } = await run(t, "judge")
  assert.ok(error.includes(`this case was not judged): case one: the judge process timed out while this computer was busy (${numbers})`), error)
  assert.match(error, elsewhere)
  assert.doesNotMatch(error, /didn't run|Fix the behavior/u)
})

test("a hosted timeout suggests a different runner, not another Mac", { skip }, async t => {
  computer(t, loaded)
  const { error, output } = await run(t, "subject", { actions: true })
  assert.match(error, /so the case didn't run/u)
  assert.match(error, /Dispatch it again for a different runner/u)
  assert.doesNotMatch(error + output, elsewhere)
})

test("a hosted run has no other Mac to suggest at the start", { skip }, async t => {
  computer(t, loaded)
  const { output } = await run(t, "nothing", { actions: true, args: [] })
  assert.doesNotMatch(output, /already busy/u)
})

test("a case the suite had no time left to start shows the numbers too", { skip }, async t => {
  computer(t, loaded)
  const { error, output } = await run(t, "subject", { args: ["--concurrency", "1", "--suite-timeout-seconds", "8"] })
  assert.ok(error.includes(`case two: fixture ran out of its 8 s while this computer was busy (${numbers}), so the case didn't run`), error)
  assert.match(output, /raise --suite-timeout-seconds, or narrow/u)
})

test("runtime extraction that times out on a busy computer says no case ran", { skip }, async t => {
  computer(t, loaded)
  const { error } = await run(t, "extraction", { args: ["--suite-timeout-seconds", "2"] })
  assert.ok(error.includes(`Copilot runtime extraction timed out while this computer was busy (${numbers}), so no case ran.`), error)
  assert.match(error, elsewhere)
  assert.doesNotMatch(error, /Check free space/u)
})

function slot(t) {
  const keep = fs.mkdtempSync(path.join(os.tmpdir(), "one-attempt-"))
  t.after(() => removeTreeSync(keep))
  return { keep, once: ["--one-attempt", "--keep", keep] }
}

test("a failed spawn without pipes preserves completed preparation", { skip }, async t => {
  const { keep, once } = slot(t)
  const { error } = await run(t, "pipes", { args: once })
  assert.match(error, /subject process could not start: spawn EMFILE/u)
  const attempt = fs.readdirSync(keep).find(name => name.startsWith("one-") && name.endsWith(".raw"))
  const meta = JSON.parse(fs.readFileSync(path.join(keep, attempt, "run.json")))
  assert.deepEqual(meta.subjectTurnTimings.map(turn => turn.outcome), ["ok", "launch-failed"])
  assert.equal(meta.subjectDurationMs, null)
  assert.equal(fs.readFileSync(path.join(keep, attempt, "turn-1.stdout.jsonl"), "utf8"), `${answers.subject}\n`)
  assert.equal(fs.existsSync(path.join(keep, `${meta.attemptId}.json`)), false)
})

for (const [name, step, args, expected] of [
  ["a case that times out", "subject", ["--timeout-seconds", "1"], /These timeouts say nothing about the skill/u],
  ["a suite that runs out of time", "subject", ["--concurrency", "1", "--suite-timeout-seconds", "3"], /case two: fixture ran out of its 3 s/u],
  ["runtime extraction that times out", "extraction", ["--suite-timeout-seconds", "2"], /so no case ran/u],
]) {
  test(`with --one-attempt on a busy computer, ${name} is lost and nothing says to run it again`, { skip }, async t => {
    computer(t, loaded)
    const { error, output } = await run(t, step, { args: [...slot(t).once, ...args] })
    assert.match(error, expected)
    assert.match(error, /--one-attempt: a case without a verdict is lost and is not repeated/u)
    assert.doesNotMatch(error, elsewhere)
    assert.doesNotMatch(error + output, /rerun|raise --|narrow the run/u)
  })
}

test("a started mark cut off while it was written still counts as started", { skip }, async t => {
  computer(t, { load: [4, 5, 6] })
  const { keep, once } = slot(t)
  fs.writeFileSync(path.join(keep, "one-attempt.started"), "")
  const { error } = await run(t, "nothing", { args: once })
  assert.match(error, /already ran in .*\. Lost, with no verdict: one, two\. No model started/u)
  assert.deepEqual(fs.readdirSync(keep), ["one-attempt.started"])
})

test("no case starts when the started mark can't be written", { skip }, async t => {
  computer(t, { load: [4, 5, 6] })
  const { keep, once } = slot(t)
  const { writeFileSync } = fs
  t.mock.method(fs, "writeFileSync", (file, ...rest) => {
    if (path.basename(String(file)) === "one-attempt.started") throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" })
    return writeFileSync(file, ...rest)
  })
  const { error } = await run(t, "nothing", { args: once })
  assert.match(error, /ENOSPC/u)
  assert.deepEqual(fs.readdirSync(keep), [])
})

for (const [name, state, expected] of [
  ["just under twice its processors is quiet", { load: [19, 19, 0] }, null],
  ["a five-minute load counts after the last minute eased", { load: [6, 30, 0] }, /load 6 over 1 minute and 30 over 5/u],
  ["memory pressure counts at a low load", { load: [1, 1, 1], pressure: "2\n" }, /memory pressure warning/u],
  ["critical memory pressure is named", { load: [1, 1, 1], pressure: "4\n" }, /memory pressure critical/u],
  ["an unreadable memory pressure isn't called normal", { load: [50, 50, 1], pressure: null }, /memory pressure not readable/u],
  ["Linux has no memory pressure to read", { load: [50, 50, 1], platform: "linux" }, /memory pressure not readable/u],
]) {
  test(`busy numbers: ${name}`, t => {
    computer(t, state)
    if (expected === null) assert.equal(busyNumbers(), null)
    else assert.match(busyNumbers(), expected)
  })
}

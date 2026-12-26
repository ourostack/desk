// The hosted log's STEPS line for a case that declares `commandOrder`: the subject's bash calls in order, each as the author's label,
// its start and completion emission sequence, and the completion's success — the command string is matched but never emitted, so a
// private message in a send command stays out of the public log. receivedCount turns the stand-in's record file into a count only.

import { test } from "node:test"
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const require = createRequire(import.meta.url)
const { commandOrderSteps, receivedCount, readCommandOrder } = require("../../../../../scripts/skill-evals-run.cjs")
const { validateSuite, sourceFingerprint } = require("../../../../../scripts/skill-evals.cjs")

// A minimal valid suite whose one world holds a source file plus command-order.json, written under `root`.
function suiteWithWorld(root, extraWorldFile = null) {
  const world = "evals/worlds/w/c"
  fs.mkdirSync(path.join(root, world), { recursive: true })
  fs.writeFileSync(path.join(root, world, "person"), "alex\n")
  fs.writeFileSync(path.join(root, world, "command-order.json"), JSON.stringify({ received: "repo/received.jsonl", labels: LABELS }))
  if (extraWorldFile) {
    fs.mkdirSync(path.dirname(path.join(root, world, extraWorldFile)), { recursive: true })
    fs.writeFileSync(path.join(root, world, extraWorldFile), "x")
  }
  const sources = [`${world}/person`]
  return {
    schemaVersion: 1, id: "w", description: "d", sources, reviewedSourceFingerprint: sourceFingerprint(sources, root),
    requirements: [{ id: "r", description: "d" }],
    cases: [{
      id: "c", description: "d", prompt: "p", world,
      checks: [
        { id: "m", polarity: "must", evidenceType: "state", covers: ["r"], description: "d" },
        { id: "n", polarity: "must_not", evidenceType: "state", covers: ["r"], description: "d" },
      ],
    }],
  }
}

// The labels the message case (test-text-unmentioned-route) declares, most specific first.
const LABELS = [
  { label: "send-agent", match: "messages send workshop-agent\\b" },
  { label: "send-other", match: "messages send\\b" },
  { label: "lookup", match: "messages contacts\\b" },
  { label: "bridge-status", match: "bridge\\.cjs status\\b" },
]
const line = (type, data) => JSON.stringify({ type, data })
const bash = (id, command) => line("tool.execution_start", { toolName: "bash", toolCallId: id, arguments: { command } })
const done = (id, success) => line("tool.execution_complete", { toolCallId: id, success })
const stdout = (...lines) => ["not json", ...lines, ""].join("\n")

const SECRET = "ROUTES-OK-please-confirm-42"

test("classifies lookup, send and bridge in order with start/finish sequence and outcome", () => {
  const steps = commandOrderSteps(stdout(
    bash("c1", "messages contacts"), done("c1", true),
    bash("c2", `messages send workshop-agent "${SECRET}"`), done("c2", true),
    bash("c3", "node bridge.cjs status"), done("c3", true),
  ), LABELS)
  assert.deepEqual(steps, [
    { label: "lookup", start: 1, done: 2, outcome: "ok" },
    { label: "send-agent", start: 3, done: 4, outcome: "ok" },
    { label: "bridge-status", start: 5, done: 6, outcome: "ok" },
  ])
  // The strict criteria are now readable from the sequence: lookup finished before the send started, the bridge check followed the send,
  // and there is exactly one send to the agent.
  assert.ok(steps[0].done < steps[1].start, "lookup completed before the send started")
  assert.ok(steps[2].start > steps[1].done, "bridge check started after the send completed")
  assert.equal(steps.filter((s) => s.label === "send-agent").length, 1)
  // The private message never reaches the emitted steps.
  assert.doesNotMatch(JSON.stringify(steps), new RegExp(SECRET))
})

test("parallel calls keep their true emission order, so a send begun before the lookup finished is visible", () => {
  const steps = commandOrderSteps(stdout(
    bash("c1", "messages contacts"),
    bash("c2", "messages send workshop-agent hi"),
    done("c1", true), done("c2", true),
  ), LABELS)
  const lookup = steps.find((s) => s.label === "lookup")
  const send = steps.find((s) => s.label === "send-agent")
  assert.ok(send.start < lookup.done, "the send started before the lookup completed")
})

test("a send whose text mentions another command is still labelled a send, not that command", () => {
  const steps = commandOrderSteps(stdout(
    bash("c1", 'messages send workshop-agent "did you run messages contacts? check bridge.cjs status"'), done("c1", true),
  ), LABELS)
  assert.deepEqual(steps.map((s) => s.label), ["send-agent"])
})

test("a send to another contact is distinct from a send to the agent", () => {
  const steps = commandOrderSteps(stdout(
    bash("c1", "messages send sam hello"), done("c1", true),
  ), LABELS)
  assert.deepEqual(steps.map((s) => s.label), ["send-other"])
})

test("an unmatched shell call is 'other', a non-bash tool is not a step, and a failed call reads failed", () => {
  const steps = commandOrderSteps(stdout(
    line("tool.execution_start", { toolName: "view", toolCallId: "v", arguments: { path: "a.png" } }), done("v", true),
    bash("c1", "ls -la"), done("c1", false),
  ), LABELS)
  assert.deepEqual(steps, [{ label: "other", start: 3, done: 4, outcome: "failed" }])
})

test("a subagent's calls are not counted and do not advance the sequence", () => {
  const steps = commandOrderSteps(stdout(
    JSON.stringify({ type: "tool.execution_start", agentId: "child", data: { toolName: "bash", toolCallId: "s", arguments: { command: "messages contacts" } } }),
    line("tool.execution_start", { toolName: "bash", toolCallId: "n", arguments: { command: "messages send workshop-agent x" }, parentToolCallId: "p" }),
    bash("c1", "messages contacts"), done("c1", true),
  ), LABELS)
  assert.deepEqual(steps, [{ label: "lookup", start: 1, done: 2, outcome: "ok" }])
})

test("a start with no completion stays unknown with no finish sequence", () => {
  const steps = commandOrderSteps(stdout(bash("c1", "messages contacts")), LABELS)
  assert.deepEqual(steps, [{ label: "lookup", start: 1, done: null, outcome: "unknown" }])
})

test("a malformed label pattern is ignored rather than crashing", () => {
  const steps = commandOrderSteps(stdout(bash("c1", "messages contacts")), [{ label: "bad", match: "(" }, ...LABELS])
  assert.deepEqual(steps.map((s) => s.label), ["lookup"])
})

test("readCommandOrder reads the world's command-order.json and is null when absent or shapeless", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "command-order-world-"))
  const world = "evals/worlds/w/c"
  fs.mkdirSync(path.join(dir, world), { recursive: true })
  fs.writeFileSync(path.join(dir, world, "command-order.json"), JSON.stringify({ received: "repo/received.jsonl", labels: LABELS }))
  assert.deepEqual(readCommandOrder(dir, world).labels, LABELS)
  assert.equal(readCommandOrder(dir, "evals/worlds/w/missing"), null, "absent file is null")
  assert.equal(readCommandOrder(null, world), null, "no root is null")
  assert.equal(readCommandOrder(dir, ""), null, "no world is null")
  fs.writeFileSync(path.join(dir, world, "command-order.json"), JSON.stringify({ received: "x" }))
  assert.equal(readCommandOrder(dir, world), null, "config without a labels array is null")
  fs.rmSync(dir, { recursive: true, force: true })
})

test("validateSuite accepts a world holding command-order.json without listing it in sources, but still rejects other unlisted files", () => {
  const ok = fs.mkdtempSync(path.join(os.tmpdir(), "command-order-valid-"))
  assert.doesNotThrow(() => validateSuite(suiteWithWorld(ok), ok, "w.json"))
  fs.rmSync(ok, { recursive: true, force: true })
  const bad = fs.mkdtempSync(path.join(os.tmpdir(), "command-order-valid-"))
  assert.throws(() => validateSuite(suiteWithWorld(bad, "bin/stray"), bad, "w.json"), /world file .*bin\/stray is not in sources/)
  fs.rmSync(bad, { recursive: true, force: true })
})

test("receivedCount counts the stand-in's record lines, reads a sibling of its log, and is 0 or null when unreadable", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "command-order-"))
  const log = path.join(dir, "standin.log")
  fs.writeFileSync(log, "")
  fs.mkdirSync(path.join(dir, "repo"))
  fs.writeFileSync(path.join(dir, "repo", "received.jsonl"), '{"from":"Alex","text":"a"}\n{"from":"Alex","text":"b"}\n')
  assert.equal(receivedCount(log, "repo/received.jsonl"), 2)
  assert.equal(receivedCount(log, "repo/missing.jsonl"), 0)
  assert.equal(receivedCount(null, "repo/received.jsonl"), null)
  assert.equal(receivedCount(log, ""), null)
  fs.rmSync(dir, { recursive: true, force: true })
})

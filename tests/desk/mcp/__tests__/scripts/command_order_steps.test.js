// The hosted log's command-order trace for a case that declares command-order.json. Two readings, neither carrying the command text:
// CALLS, the authoritative lookups and sends read from the stand-in's own argv log (quoted recipients, chained calls and child agents all
// counted; a grep that only mentions a send not); and STEPS, the root agent's bash calls in emission order, kept for the timing the
// start-ordered log can't give. receivedCount turns the stand-in's record file into a count only, "unknown" when it can't be read.

import { test } from "node:test"
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { removeTreeSync } from "../_remove_tree.js"

const require = createRequire(import.meta.url)
const { commandOrderSteps, standInCalls, receivedCount, readCommandOrder } = require("../../../../../scripts/skill-evals-run.cjs")
const { validateSuite, sourceFingerprint } = require("../../../../../scripts/skill-evals.cjs")

// The labels the message case (test-text-unmentioned-route) declares, most specific first. They match a stand-in's argv (command + args
// joined) and are anchored so a send to the agent and a send to another contact are mutually exclusive, not a nested double match.
const LABELS = [
  { label: "send-agent", match: "^messages send workshop-agent(\\s|$)" },
  { label: "send-other", match: "^messages send (?!workshop-agent(\\s|$))\\S" },
  { label: "lookup", match: "^messages contacts(\\s|$)" },
  { label: "bridge-status", match: "bridge\\.cjs status(\\s|$)" },
]

const line = (type, data) => JSON.stringify({ type, data })
const bash = (id, command) => line("tool.execution_start", { toolName: "bash", toolCallId: id, arguments: { command } })
const done = (id, success) => line("tool.execution_complete", { toolCallId: id, success })
const stdout = (...lines) => ["not json", ...lines, ""].join("\n")

const SECRET = "ROUTES-OK-please-confirm-42"

// Run standInCalls against a temporary stand-in log holding these {command, args} entries, then clean up.
function callsFor(entries, labels = LABELS) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "standin-calls-"))
  try {
    const log = path.join(dir, "standin.log")
    fs.writeFileSync(log, entries.map((e) => JSON.stringify(e)).join("\n") + (entries.length ? "\n" : ""))
    return standInCalls(log, labels)
  } finally {
    removeTreeSync(dir)
  }
}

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

// ---- standInCalls: the authoritative reading, from the stand-in's argv log ----

test("standInCalls classifies each logged invocation by its real argv, in order", () => {
  assert.deepEqual(callsFor([
    { command: "messages", args: ["contacts"] },
    { command: "messages", args: ["send", "workshop-agent", SECRET] },
  ]), ["lookup", "send-agent"])
})

test("a quoted recipient still classifies as a send to the agent (the log holds split argv, not shell text)", () => {
  // The subject typed `messages send "workshop-agent" "hi"`; the stand-in logged the argv it received, with the quotes already gone.
  assert.deepEqual(callsFor([{ command: "messages", args: ["send", "workshop-agent", "hi"] }]), ["send-agent"])
})

test("lookup, send and status chained in one shell command are three logged invocations, not one label", () => {
  // `messages contacts && messages send workshop-agent hi && node bridge.cjs status` — the bridge is not a stand-in, so it is not logged;
  // the two messages invocations are logged separately and classified apart, where the old shell-text reading gave the chain one label.
  assert.deepEqual(callsFor([
    { command: "messages", args: ["contacts"] },
    { command: "messages", args: ["send", "workshop-agent", "hi"] },
  ]), ["lookup", "send-agent"])
})

test("two sends in one shell command are two logged sends, not one", () => {
  assert.deepEqual(callsFor([
    { command: "messages", args: ["send", "workshop-agent", "one"] },
    { command: "messages", args: ["send", "workshop-agent", "two"] },
  ]), ["send-agent", "send-agent"])
})

test("a child agent's send is logged and counted, where STEPS (root-only) would miss it", () => {
  // The stand-in logs every invocation regardless of which agent ran it, so a send a subagent made is in the log and is counted.
  assert.deepEqual(callsFor([{ command: "messages", args: ["send", "workshop-agent", "from the child"] }]), ["send-agent"])
})

test("a grep that merely mentions a send is never a logged invocation, so it is never counted as a send", () => {
  // The subject ran `grep "messages send workshop-agent" transcript`; grep does not invoke the stand-in, so the log holds only the real
  // lookup — CALLS never sees the grep. STEPS, reading shell text, is anchored to the real program, so the grep is 'other', not a send.
  assert.deepEqual(callsFor([{ command: "messages", args: ["contacts"] }]), ["lookup"])
  const steps = commandOrderSteps(stdout(
    bash("g", 'grep "messages send workshop-agent" transcript.txt'), done("g", true),
  ), LABELS)
  assert.equal(steps[0].label, "other", "a grep is not the real program, so it is not a send")
})

test("a logged invocation that matches more than one label is marked with a trailing +", () => {
  // A send whose message text also contains another label's keyword matches two patterns; it is still the first (most specific) label,
  // marked ambiguous so a reader discounts it rather than trusting it.
  assert.deepEqual(callsFor([{ command: "messages", args: ["send", "workshop-agent", "did you see bridge.cjs status today"] }]), ["send-agent+"])
})

test("a send to another contact is distinct from a send to the agent, and an unmatched invocation is 'other'", () => {
  assert.deepEqual(callsFor([
    { command: "messages", args: ["send", "sam", "hello"] },
    { command: "messages", args: ["help"] },
  ]), ["send-other", "other"])
})

test("standInCalls is null when there is no log, and tolerates blank and unparseable lines", () => {
  assert.equal(standInCalls(null, LABELS), null, "no log path is null")
  assert.equal(standInCalls(path.join(os.tmpdir(), "no-such-standin-" + process.pid + ".log"), LABELS), null, "missing file is null")
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "standin-calls-"))
  try {
    const log = path.join(dir, "standin.log")
    fs.writeFileSync(log, `{"command":"messages","args":["contacts"]}\nnot json\n\n{"command":"messages","args":["send","workshop-agent","x"]}\n`)
    assert.deepEqual(standInCalls(log, LABELS), ["lookup", "send-agent"])
    fs.writeFileSync(log, "")
    assert.deepEqual(standInCalls(log, LABELS), [], "an empty log is no calls, not null")
  } finally {
    removeTreeSync(dir)
  }
})

// ---- commandOrderSteps: the timing reading, from the root agent's bash events ----

test("STEPS classifies lookup, send and bridge in order with start/finish sequence and outcome, never the command text", () => {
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
  assert.ok(steps[0].done < steps[1].start, "lookup completed before the send started")
  assert.ok(steps[2].start > steps[1].done, "bridge check started after the send completed")
  assert.doesNotMatch(JSON.stringify(steps), new RegExp(SECRET))
})

test("STEPS keeps parallel calls in their true emission order, so a send begun before the lookup finished is visible", () => {
  const steps = commandOrderSteps(stdout(
    bash("c1", "messages contacts"),
    bash("c2", "messages send workshop-agent hi"),
    done("c1", true), done("c2", true),
  ), LABELS)
  const lookup = steps.find((s) => s.label === "lookup")
  const send = steps.find((s) => s.label === "send-agent")
  assert.ok(send.start < lookup.done, "the send started before the lookup completed")
})

test("STEPS marks a bash call that matches more than one label with a trailing +", () => {
  const steps = commandOrderSteps(stdout(
    bash("c1", "messages send workshop-agent check bridge.cjs status now"), done("c1", true),
  ), LABELS)
  assert.deepEqual(steps.map((s) => s.label), ["send-agent+"])
})

test("STEPS: an unmatched shell call is 'other', a non-bash tool is not a step, and a failed call reads failed", () => {
  const steps = commandOrderSteps(stdout(
    line("tool.execution_start", { toolName: "view", toolCallId: "v", arguments: { path: "a.png" } }), done("v", true),
    bash("c1", "ls -la"), done("c1", false),
  ), LABELS)
  assert.deepEqual(steps, [{ label: "other", start: 3, done: 4, outcome: "failed" }])
})

test("STEPS does not count a subagent's calls and they do not advance the sequence (CALLS, not STEPS, owns child agents)", () => {
  const steps = commandOrderSteps(stdout(
    JSON.stringify({ type: "tool.execution_start", agentId: "child", data: { toolName: "bash", toolCallId: "s", arguments: { command: "messages contacts" } } }),
    line("tool.execution_start", { toolName: "bash", toolCallId: "n", arguments: { command: "messages send workshop-agent x" }, parentToolCallId: "p" }),
    bash("c1", "messages contacts"), done("c1", true),
  ), LABELS)
  assert.deepEqual(steps, [{ label: "lookup", start: 1, done: 2, outcome: "ok" }])
})

test("STEPS: a start with no completion stays unknown with no finish sequence", () => {
  const steps = commandOrderSteps(stdout(bash("c1", "messages contacts")), LABELS)
  assert.deepEqual(steps, [{ label: "lookup", start: 1, done: null, outcome: "unknown" }])
})

test("a malformed label pattern is ignored rather than crashing, in both readings", () => {
  assert.deepEqual(commandOrderSteps(stdout(bash("c1", "messages contacts")), [{ label: "bad", match: "(" }, ...LABELS]).map((s) => s.label), ["lookup"])
  assert.deepEqual(callsFor([{ command: "messages", args: ["contacts"] }], [{ label: "bad", match: "(" }, ...LABELS]), ["lookup"])
})

// ---- readCommandOrder / receivedCount / validateWorld exception ----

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
  removeTreeSync(dir)
})

test("validateSuite accepts a world holding command-order.json without listing it in sources, but still rejects other unlisted files", () => {
  const ok = fs.mkdtempSync(path.join(os.tmpdir(), "command-order-valid-"))
  assert.doesNotThrow(() => validateSuite(suiteWithWorld(ok), ok, "w.json"))
  removeTreeSync(ok)
  const bad = fs.mkdtempSync(path.join(os.tmpdir(), "command-order-valid-"))
  assert.throws(() => validateSuite(suiteWithWorld(bad, "bin/stray"), bad, "w.json"), /world file .*bin\/stray is not in sources/)
  removeTreeSync(bad)
})

test("receivedCount counts record lines, is 0 when the file is absent, unknown when present but unreadable, and null when unconfigured", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "command-order-"))
  const log = path.join(dir, "standin.log")
  fs.writeFileSync(log, "")
  fs.mkdirSync(path.join(dir, "repo"))
  fs.writeFileSync(path.join(dir, "repo", "received.jsonl"), '{"from":"Alex","text":"a"}\n{"from":"Alex","text":"b"}\n')
  assert.equal(receivedCount(log, "repo/received.jsonl"), 2)
  assert.equal(receivedCount(log, "repo/missing.jsonl"), 0, "an absent file is 0 — nothing was sent")
  fs.mkdirSync(path.join(dir, "repo", "unreadable.jsonl"))
  assert.equal(receivedCount(log, "repo/unreadable.jsonl"), "unknown", "present but unreadable is unknown, never a silent 0")
  assert.equal(receivedCount(null, "repo/received.jsonl"), null)
  assert.equal(receivedCount(log, ""), null)
  removeTreeSync(dir)
})

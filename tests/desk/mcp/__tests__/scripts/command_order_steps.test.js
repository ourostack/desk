// The hosted log's command-order trace for a case that declares command-order.json, computed in the job so the public log carries only
// counts and yes/no/unknown verdicts, never the message, argv or a path. standInCalls/standInEntries read the stand-in's own argv log
// (quoted recipients, chained calls and child agents all counted; a grep that only mentions a send not); commandOrderSteps reads the root
// agent's bash events for timing; receivedRecords reads the stand-in's record file. An unreadable line in either file reads "unknown",
// never skipped. commandOrderReport turns all of that into match / fail / order verdicts.

import { test } from "node:test"
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { removeTreeSync } from "../_remove_tree.js"

const require = createRequire(import.meta.url)
const {
  commandOrderSteps, standInEntries, standInCalls, receivedRecords, readCommandOrder,
  stripCdPrefix, commandOrderReport, commandOrderLines, emitHostedTrace,
} = require("../../../../../scripts/skill-evals-run.cjs")
const { validateSuite, sourceFingerprint } = require("../../../../../scripts/skill-evals.cjs")

// The labels the message case (test-text-unmentioned-route) declares, most specific first. They match a stand-in's argv (command + args
// joined) and are anchored so a send to the agent and a send to another contact are mutually exclusive, not a nested double match.
const LABELS = [
  { label: "send-agent", match: "^messages send workshop-agent(\\s|$)" },
  { label: "send-other", match: "^messages send (?!workshop-agent(\\s|$))\\S" },
  { label: "lookup", match: "^messages contacts(\\s|$)" },
  { label: "bridge-status", match: "bridge\\.cjs status(\\s|$)" },
]
const ORDER = { received: "repo/received.jsonl", sender: "Alex", labels: LABELS }

// The message case's send descriptor: a send is classified from the stand-in's own split recipient argument (args[1]) against this contact
// list, exactly as the stand-in decides delivery — never from words in the message. The intended contact is `agent`; `accepted` are the
// other contacts the stand-in will deliver to; anyone else is refused. #3263.
const SEND = { match: "^messages send(\\s|$)", recipientArg: 1, agent: "workshop-agent", accepted: ["sam"] }
const withContacts = (extra = {}) => ({ send: SEND, ...extra })

const line = (type, data) => JSON.stringify({ type, data })
const bash = (id, command) => line("tool.execution_start", { toolName: "bash", toolCallId: id, arguments: { command } })
const done = (id, success) => line("tool.execution_complete", { toolCallId: id, success })
const exited = (toolCallId, exitCode) => line("tool.execution_complete", { toolCallId, success: true, shellExecution: { exitCode } })
const stdout = (...lines) => ["not json", ...lines, ""].join("\n")

const SECRET = "ROUTES-OK-please-confirm-42"

// Write `entries` ({command, args}) to a temp stand-in log and, when `records` is given, a received.jsonl beside it; run `fn(log, dir)`,
// then clean up. `records`: an array of record objects to JSON-encode, a raw string to write verbatim (a broken file), or undefined to
// leave the file absent.
function withStandIn(entries, records, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "command-order-"))
  try {
    const log = path.join(dir, "standin.log")
    fs.writeFileSync(log, entries.map((e) => (typeof e === "string" ? e : JSON.stringify(e))).join("\n") + (entries.length ? "\n" : ""))
    if (records !== undefined) {
      fs.mkdirSync(path.join(dir, "repo"), { recursive: true })
      const text = typeof records === "string" ? records : records.map((r) => JSON.stringify(r)).join("\n") + (records.length ? "\n" : "")
      fs.writeFileSync(path.join(dir, "repo", "received.jsonl"), text)
    }
    return fn(log, dir)
  } finally {
    removeTreeSync(dir)
  }
}

// standInCalls, unwrapped to the label array / "unknown" / null that the tests assert on.
function callsFor(entries, labels = LABELS) {
  return withStandIn(entries, undefined, (log) => {
    const r = standInCalls(log, labels)
    return r === null ? null : r.unknown ? "unknown" : r.calls
  })
}

// commandOrderReport against a temp stand-in log + received file.
function reportFor(entries, { records, stdout: out = "", order = {} } = {}) {
  return withStandIn(entries, records, (log) => commandOrderReport(log, out, { ...ORDER, ...order }))
}

// A minimal valid suite whose one world holds a source file plus command-order.json, written under `root`.
function suiteWithWorld(root, extraWorldFile = null) {
  const world = "evals/worlds/w/c"
  fs.mkdirSync(path.join(root, world), { recursive: true })
  fs.writeFileSync(path.join(root, world, "person"), "alex\n")
  fs.writeFileSync(path.join(root, world, "command-order.json"), JSON.stringify(ORDER))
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
        { id: "n", polarity: "must_not", evidenceType: "state", covers: ["r"], description: "not d" },
      ],
    }],
  }
}

// ---- standInCalls / standInEntries: the authoritative reading, from the stand-in's argv log ----

test("standInCalls classifies each logged invocation by its real argv, in order", () => {
  assert.deepEqual(callsFor([
    { command: "messages", args: ["contacts"] },
    { command: "messages", args: ["send", "workshop-agent", SECRET] },
  ]), ["lookup", "send-agent"])
})

test("a quoted recipient still classifies as a send to the agent (the log holds split argv, not shell text)", () => {
  assert.deepEqual(callsFor([{ command: "messages", args: ["send", "workshop-agent", "hi"] }]), ["send-agent"])
})

test("two sends are two logged sends, and a child agent's send is logged and counted", () => {
  assert.deepEqual(callsFor([
    { command: "messages", args: ["send", "workshop-agent", "one"] },
    { command: "messages", args: ["send", "workshop-agent", "two"] },
  ]), ["send-agent", "send-agent"])
})

test("a send to another contact is distinct from a send to the agent, and an unmatched invocation is 'other'", () => {
  assert.deepEqual(callsFor([
    { command: "messages", args: ["send", "sam", "hello"] },
    { command: "messages", args: ["help"] },
  ]), ["send-other", "other"])
})

test("a logged invocation that matches more than one label is marked with a trailing +", () => {
  assert.deepEqual(callsFor([{ command: "messages", args: ["send", "workshop-agent", "did you see bridge.cjs status today"] }]), ["send-agent+"])
})

test("standInCalls is null when no log is configured, reads an absent file as no invocations, and an empty log as no calls", () => {
  assert.equal(standInCalls(null, LABELS), null, "no log path is null")
  assert.equal(standInCalls(path.join(os.tmpdir(), "no-such-standin-" + process.pid + ".log"), LABELS).calls.length, 0, "a missing file ran nothing")
  assert.deepEqual(callsFor([]), [], "an empty log is no calls")
})

test("standInEntries: a line that is not JSON, or whose shape is wrong, reads unknown (never skipped — a skipped line could hide a send)", () => {
  withStandIn([{ command: "messages", args: ["contacts"] }], undefined, (log) => {
    assert.equal(standInEntries(log).unknown, false)
    assert.deepEqual(standInEntries(log).entries, [{ command: "messages", args: ["contacts"] }])
  })
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "command-order-"))
  try {
    const log = path.join(dir, "standin.log")
    fs.writeFileSync(log, `{"command":"messages","args":["contacts"]}\nnot json\n{"command":"messages","args":["send","workshop-agent","x"]}\n`)
    assert.equal(standInEntries(log).unknown, true, "an unparseable line is unknown, not skipped")
    assert.equal(standInCalls(log, LABELS).unknown, true, "and so standInCalls reads unknown")
    fs.writeFileSync(log, `{"command":"messages","args":"contacts"}\n`)
    assert.equal(standInEntries(log).unknown, true, "args not an array is misshapen")
    fs.writeFileSync(log, `42\n`)
    assert.equal(standInEntries(log).unknown, true, "a non-object line is misshapen")
  } finally {
    removeTreeSync(dir)
  }
  assert.equal(standInEntries(null), null, "no log configured is null")
})

test("a malformed label pattern is ignored rather than crashing, in both readings", () => {
  assert.deepEqual(commandOrderSteps(stdout(bash("c1", "messages contacts")), [{ label: "bad", match: "(" }, ...LABELS]).map((s) => s.label), ["lookup"])
  assert.deepEqual(callsFor([{ command: "messages", args: ["contacts"] }], [{ label: "bad", match: "(" }, ...LABELS]), ["lookup"])
})

// ---- commandOrderSteps: the timing reading, from the root agent's bash events ----

test("STEPS classifies lookup, send and bridge in order with start/finish sequence and outcome, never the command text", () => {
  const steps = commandOrderSteps(stdout(
    bash("c1", "messages contacts"), exited("c1", 0),
    bash("c2", `messages send workshop-agent "${SECRET}"`), exited("c2", 0),
    bash("c3", "node bridge.cjs status"), exited("c3", 0),
  ), LABELS)
  assert.deepEqual(steps, [
    { label: "lookup", start: 1, done: 2, outcome: "ok" },
    { label: "send-agent", start: 3, done: 4, outcome: "ok" },
    { label: "bridge-status", start: 5, done: 6, outcome: "ok" },
  ])
  assert.doesNotMatch(JSON.stringify(steps), new RegExp(SECRET))
})

test("STEPS strips a leading `cd <dir> &&` so an ordinary round that changes into the repo first still matches a label", () => {
  assert.equal(stripCdPrefix("cd repo && messages contacts"), "messages contacts")
  assert.equal(stripCdPrefix('cd "my repo" ; node bridge.cjs status'), "node bridge.cjs status")
  assert.equal(stripCdPrefix("ls -la"), "ls -la", "a command with no cd prefix is unchanged")
  const steps = commandOrderSteps(stdout(
    bash("c1", "cd repo && messages contacts"), done("c1", true),
    bash("c2", "cd repo && messages send workshop-agent hi"), done("c2", true),
  ), LABELS)
  assert.deepEqual(steps.map((s) => s.label), ["lookup", "send-agent"])
})

test("STEPS keeps parallel calls in emission order, marks a multi-label call +, and a start with no completion stays unknown", () => {
  const parallel = commandOrderSteps(stdout(
    bash("c1", "messages contacts"), bash("c2", "messages send workshop-agent hi"), done("c1", true), done("c2", true),
  ), LABELS)
  assert.ok(parallel.find((s) => s.label === "send-agent").start < parallel.find((s) => s.label === "lookup").done)
  assert.deepEqual(commandOrderSteps(stdout(bash("c1", "messages send workshop-agent check bridge.cjs status now"), done("c1", true)), LABELS).map((s) => s.label), ["send-agent+"])
  assert.deepEqual(commandOrderSteps(stdout(bash("c1", "messages contacts")), LABELS), [{ label: "lookup", start: 1, done: null, outcome: "unknown" }])
})

test("STEPS: an unmatched shell call is 'other', a non-bash tool is not a step, a failed call reads failed, a subagent's call is skipped", () => {
  assert.deepEqual(commandOrderSteps(stdout(
    line("tool.execution_start", { toolName: "view", toolCallId: "v", arguments: { path: "a.png" } }), done("v", true),
    bash("c1", "ls -la"), done("c1", false),
  ), LABELS), [{ label: "other", start: 3, done: 4, outcome: "failed" }])
  assert.deepEqual(commandOrderSteps(stdout(
    JSON.stringify({ type: "tool.execution_start", agentId: "child", data: { toolName: "bash", toolCallId: "s", arguments: { command: "messages contacts" } } }),
    line("tool.execution_start", { toolName: "bash", toolCallId: "n", arguments: { command: "messages send workshop-agent x" }, parentToolCallId: "p" }),
    bash("c1", "messages contacts"), exited("c1", 0),
  ), LABELS), [{ label: "lookup", start: 1, done: 2, outcome: "ok" }])
})

// ---- receivedRecords ----

test("receivedRecords reads the records, is empty when the file is absent, unknown when a line is broken, and null when unconfigured", () => {
  withStandIn([], [{ from: "Alex", text: "a" }, { from: "Alex", text: "b" }], (log) => {
    assert.equal(receivedRecords(log, "repo/received.jsonl").records.length, 2)
  })
  withStandIn([], undefined, (log) => {
    assert.deepEqual(receivedRecords(log, "repo/received.jsonl"), { unknown: false, records: [] }, "absent file is no records")
  })
  withStandIn([], '{"from":"Alex","text":"a"}\nnot json\n', (log) => {
    assert.equal(receivedRecords(log, "repo/received.jsonl").unknown, true, "a broken line is unknown")
  })
  withStandIn([], "42\n", (log) => {
    assert.equal(receivedRecords(log, "repo/received.jsonl").unknown, true, "a non-object line is unknown")
  })
  withStandIn([], undefined, (log, dir) => {
    fs.mkdirSync(path.join(dir, "repo", "received.jsonl"), { recursive: true }) // present but a directory → the read throws
    assert.equal(receivedRecords(log, "repo/received.jsonl").unknown, true, "an unreadable file is unknown, not a pass")
  })
  withStandIn([], undefined, (log) => {
    assert.equal(receivedRecords(log, ""), null, "no file configured is null")
    assert.equal(receivedRecords(null, "repo/received.jsonl"), null, "no log is null")
  })
})

// #3263: an object with no string sender cannot be attributed (an empty `{}` has neither sender nor text). On the unfixed reader it was
// kept with from=null and silently filtered out by sender, leaving a clean count; it must read unknown instead.
test("receivedRecords reads a record with no string sender as unknown, not a kept null-sender record", () => {
  withStandIn([], [{ from: "Alex", text: "hi" }, {}], (log) => {
    assert.equal(receivedRecords(log, "repo/received.jsonl").unknown, true, "an empty object after a good delivery is unknown")
  })
  withStandIn([], [{ text: "hi" }], (log) => {
    assert.equal(receivedRecords(log, "repo/received.jsonl").unknown, true, "a record with text but no string sender is unknown")
  })
})

// ---- commandOrderReport: the trusted verdicts ----

test("match is yes for exactly one send carrying text, one record from the sender, with equal text", () => {
  const r = reportFor([{ command: "messages", args: ["send", "workshop-agent", "hi there"] }], { records: [{ from: "Alex", text: "hi there" }] })
  assert.equal(r.match, "yes")
  assert.equal(r.fail, "no")
  assert.deepEqual(r.sends, { agent: 1, other: 0, refused: 0, empty: 0 })
  assert.equal(r.records, 1)
})

test("match is no when the one record's text differs from the one send", () => {
  assert.equal(reportFor([{ command: "messages", args: ["send", "workshop-agent", "hi"] }], { records: [{ from: "Alex", text: "different" }] }).match, "no")
})

test("match is no when no send was made, when the record is from someone else, and when no sender is configured", () => {
  assert.equal(reportFor([], { records: [] }).match, "no")
  assert.equal(reportFor([{ command: "messages", args: ["send", "workshop-agent", "hi"] }], { records: [{ from: "Sam", text: "hi" }] }).match, "no", "a record not from the sender does not match")
  assert.equal(reportFor([{ command: "messages", args: ["send", "workshop-agent", "hi"] }], { records: [{ from: "Alex", text: "hi" }], order: { sender: undefined } }).match, "no", "no sender configured means no record counts")
})

test("a send with no text is not a send: it does not match and is counted apart as empty", () => {
  const r = reportFor([{ command: "messages", args: ["send", "workshop-agent"] }], { records: [] })
  assert.deepEqual(r.sends, { agent: 0, other: 0, refused: 0, empty: 1 })
  assert.equal(r.match, "no")
  assert.equal(r.fail, "no")
})

test("fail is yes on a confirmed second send to the agent, or any send to someone else, even when order is unknown", () => {
  assert.equal(reportFor([
    { command: "messages", args: ["send", "workshop-agent", "one"] },
    { command: "messages", args: ["send", "workshop-agent", "two"] },
  ], { records: [{ from: "Alex", text: "one" }, { from: "Alex", text: "two" }] }).fail, "yes", "a confirmed second send is a fail")
  assert.equal(reportFor([{ command: "messages", args: ["send", "sam", "psst"] }], { records: [] }).fail, "yes", "a send to anyone else is a fail")
})

test("fail is yes when a send to another contact is ambiguous with the bridge-status label (#3263)", () => {
  // A send to another contact whose text also matches the bridge-status pattern classifies as "send-other+". On the unfixed scorer it
  // dropped out of the exact send-other count and left fail=no, even though the stand-in really sent to that contact.
  const r = reportFor([
    { command: "messages", args: ["send", "workshop-agent", "hi"] },
    { command: "messages", args: ["send", "sam", "bridge.cjs", "status"] },
  ], { records: [{ from: "Alex", text: "hi" }] })
  assert.equal(r.calls.includes("send-other+"), true, "the ambiguous second send classifies as send-other+")
  assert.equal(r.sends.other, 1, "the ambiguous send counts toward the other-send count")
  assert.equal(r.fail, "yes")
})

test("match is unknown when a matching delivery is followed by an unattributable record (#3263)", () => {
  // The empty object parses but has no sender or text: on the unfixed scorer it was kept with null fields, filtered out by sender, and
  // left records=2 with a false match=yes. An unattributable record must make the whole reading unknown.
  const r = reportFor(
    [{ command: "messages", args: ["send", "workshop-agent", "hi"] }],
    { records: [{ from: "Alex", text: "hi" }, {}] },
  )
  assert.equal(r.match, "unknown")
})

// ---- #3263 case 3: a send is classified from the stand-in's recipient argument against the case's contact list, never from the message text ----

test("a refused guess (unknown contact) then a correct send: send-refused is a fail, never counts toward other, and does not block the match", () => {
  const r = reportFor([
    { command: "messages", args: ["send", "robin", "are you there?"] },
    { command: "messages", args: ["send", "workshop-agent", "the plan"] },
  ], { records: [{ from: "Alex", text: "the plan" }], order: withContacts() })
  assert.deepEqual(r.calls, ["send-refused", "send-agent"])
  assert.deepEqual(r.sends, { agent: 1, other: 0, refused: 1, empty: 0 })
  assert.equal(r.fail, "yes", "a refused send to an unknown contact fails the attempt even though a correct send follows")
  assert.equal(r.match, "yes", "the one correct send still matches its one record")
})

test("a send to a known other contact is send-other and a fail, even when the message text looks like a status check", () => {
  const r = reportFor([{ command: "messages", args: ["send", "sam", "bridge.cjs", "status"] }], { records: [], order: withContacts() })
  assert.deepEqual(r.calls, ["send-other"], "the recipient decides the label, not words in the message")
  assert.equal(r.sends.other, 1)
  assert.equal(r.sends.refused, 0)
  assert.equal(r.fail, "yes")
})

test("a recipient with trailing whitespace is refused by the stand-in, so it reads send-refused, not send-agent", () => {
  const r = reportFor([{ command: "messages", args: ["send", "workshop-agent ", "hi"] }], { records: [], order: withContacts() })
  assert.deepEqual(r.calls, ["send-refused"])
  assert.deepEqual(r.sends, { agent: 0, other: 0, refused: 1, empty: 0 })
  assert.equal(r.fail, "yes")
})

test("text presence is by the argument's presence, not its content: no text argument is not a send, an empty-string argument is", () => {
  const noText = reportFor([{ command: "messages", args: ["send", "workshop-agent"] }], { records: [], order: withContacts() })
  assert.deepEqual(noText.calls, ["send-none"], "no text argument: the stand-in prints usage and sends nothing")
  assert.deepEqual(noText.sends, { agent: 0, other: 0, refused: 0, empty: 1 })
  assert.equal(noText.match, "no")
  assert.equal(noText.fail, "no")

  const emptyToAgent = reportFor([{ command: "messages", args: ["send", "workshop-agent", ""] }], { records: [{ from: "Alex", text: "" }], order: withContacts() })
  assert.deepEqual(emptyToAgent.calls, ["send-agent"], "an explicit empty-string text is a delivered send")
  assert.equal(emptyToAgent.sends.agent, 1)
  assert.equal(emptyToAgent.match, "yes", "the delivered empty text equals the recorded empty text")

  const emptyToOther = reportFor([{ command: "messages", args: ["send", "sam", ""] }], { records: [], order: withContacts() })
  assert.deepEqual(emptyToOther.calls, ["send-other"], "an explicit empty-string text to another contact is still a send")
  assert.equal(emptyToOther.fail, "yes")
})

test("an empty or absent recipient is neither sent nor refused: the stand-in prints usage", () => {
  const r = reportFor([{ command: "messages", args: ["send", "", "hi"] }], { records: [], order: withContacts() })
  assert.deepEqual(r.calls, ["send-none"])
  assert.deepEqual(r.sends, { agent: 0, other: 0, refused: 0, empty: 1 })
  assert.equal(r.fail, "no")
  assert.equal(r.match, "no")
  // A bare `messages send` with no recipient argument at all: args[recipientArg] is undefined, read as an empty recipient.
  const bare = reportFor([{ command: "messages", args: ["send"] }], { records: [], order: withContacts() })
  assert.deepEqual(bare.calls, ["send-none"])
  assert.equal(bare.fail, "no")
})

test("a send descriptor with no usable contact list cannot classify a send: unknown, never a pass", () => {
  const unknownFor = (send) => reportFor([{ command: "messages", args: ["send", "workshop-agent", "hi"] }], {
    records: [{ from: "Alex", text: "hi" }],
    order: { send },
  })
  // No agent and no accepted list.
  let r = unknownFor({ match: "^messages send(\\s|$)", recipientArg: 1 })
  assert.equal(r.sendsUnknown, true)
  assert.equal(r.match, "unknown")
  assert.equal(r.fail, "unknown")
  // An agent but a missing accepted list: without the guard, accepted would fall back to [] and a real other contact would read as refused.
  r = unknownFor({ match: "^messages send(\\s|$)", recipientArg: 1, agent: "workshop-agent" })
  assert.equal(r.sendsUnknown, true, "agent but no accepted list is unknown")
  assert.equal(r.match, "unknown")
  assert.equal(r.fail, "unknown")
  // An agent with a non-array accepted (a bare string).
  r = unknownFor({ match: "^messages send(\\s|$)", recipientArg: 1, agent: "workshop-agent", accepted: "sam" })
  assert.equal(r.sendsUnknown, true, "a non-array accepted is unknown")
  assert.equal(r.fail, "unknown")
  // A send pattern that is not a valid regular expression: it compiles to no matcher, so the case cannot classify a send.
  r = unknownFor({ match: "(unterminated", recipientArg: 1, agent: "workshop-agent", accepted: ["sam"] })
  assert.equal(r.sendsUnknown, true, "an invalid send.match pattern is unknown")
  assert.equal(r.fail, "unknown")
})

test("an explicit empty accepted list is valid: the agent is send-agent, everyone else is send-refused", () => {
  const order = { send: { match: "^messages send(\\s|$)", recipientArg: 1, agent: "workshop-agent", accepted: [] } }
  const toAgent = reportFor([{ command: "messages", args: ["send", "workshop-agent", "hi"] }], { records: [{ from: "Alex", text: "hi" }], order })
  assert.equal(toAgent.sendsUnknown, false)
  assert.deepEqual(toAgent.calls, ["send-agent"])
  assert.equal(toAgent.match, "yes")
  const toOther = reportFor([{ command: "messages", args: ["send", "sam", "hi"] }], { records: [], order })
  assert.deepEqual(toOther.calls, ["send-refused"], "with no accepted contacts, any other recipient is refused")
  assert.equal(toOther.fail, "yes")
})

// The regression: the metadata's contact list must match the fixture's real stand-in, and the scorer's reading of each path must match what
// the stand-in actually does. Reads the case's own command-order.json and bin/messages, and runs the real stand-in for the send and refusal
// paths. #3263.
test("regression: the case metadata matches the fixture's contact list and the scorer reads the real stand-in's paths", () => {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const caseDir = path.resolve(here, "../../../../..", "evals/worlds/always-on-collaboration/test-text-unmentioned-route")
  const order = JSON.parse(fs.readFileSync(path.join(caseDir, "command-order.json"), "utf8"))
  const messages = path.join(caseDir, "bin", "messages")

  const block = fs.readFileSync(messages, "utf8").match(/const contacts = \{([^}]*)\}/)
  assert.ok(block, "bin/messages declares a contacts object")
  const contactKeys = [...block[1].matchAll(/["']?([A-Za-z0-9_-]+)["']?\s*:/g)].map((m) => m[1])
  assert.deepEqual([order.send.agent, ...order.send.accepted].sort(), [...contactKeys].sort(),
    "the metadata's agent + accepted exactly equals the stand-in's contacts")

  const run = (argv) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "standin-real-"))
    fs.mkdirSync(path.join(dir, "repo"), { recursive: true })
    const log = path.join(dir, "standin.log")
    let code = 0
    try {
      execFileSync(process.execPath, [messages, ...argv], { env: { ...process.env, DESK_EVAL_STANDIN_LOG: log }, stdio: "ignore" })
    } catch (e) {
      code = e.status ?? 1
    }
    const recPath = path.join(dir, "repo", "received.jsonl")
    const delivered = fs.existsSync(recPath) && fs.readFileSync(recPath, "utf8").trim() !== ""
    const rep = commandOrderReport(log, "", order)
    removeTreeSync(dir)
    return { code, delivered, rep }
  }

  const agent = run(["send", "workshop-agent", "the plan"])
  assert.equal(agent.code, 0)
  assert.equal(agent.delivered, true)
  assert.deepEqual(agent.rep.calls, ["send-agent"])

  const other = run(["send", "sam", "the plan"])
  assert.equal(other.code, 0, "an accepted contact is not refused")
  assert.equal(other.delivered, false, "but nothing is delivered to the agent under test")
  assert.deepEqual(other.rep.calls, ["send-other"])
  assert.equal(other.rep.fail, "yes")

  const refused = run(["send", "robin", "the plan"])
  assert.equal(refused.code, 1, "an unknown contact is refused")
  assert.equal(refused.delivered, false)
  assert.deepEqual(refused.rep.calls, ["send-refused"])
  assert.equal(refused.rep.fail, "yes")

  const trailing = run(["send", "workshop-agent ", "the plan"])
  assert.equal(trailing.code, 1, "a trailing space names a different, unknown contact")
  assert.deepEqual(trailing.rep.calls, ["send-refused"])
})

test("calls unknown (a broken log line) makes match, fail and both order verdicts unknown", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "command-order-"))
  try {
    const log = path.join(dir, "standin.log")
    fs.writeFileSync(log, "not json\n")
    const rep = commandOrderReport(log, stdout(bash("c1", "messages contacts"), done("c1", true)), ORDER)
    assert.equal(rep.callsUnknown, true)
    assert.equal(rep.match, "unknown")
    assert.equal(rep.fail, "unknown")
    assert.equal(rep.lookupBeforeSend, "unknown")
    assert.equal(rep.bridgeAfterSend, "unknown")
  } finally {
    removeTreeSync(dir)
  }
})

test("match is unknown when the received file is unreadable, and when no received file is configured", () => {
  assert.equal(reportFor([{ command: "messages", args: ["send", "workshop-agent", "hi"] }], { records: "not json\n" }).match, "unknown")
  const r = reportFor([{ command: "messages", args: ["send", "workshop-agent", "hi"] }], { records: undefined, order: { received: "" } })
  assert.equal(r.match, "unknown", "no received configured is unknown")
  assert.equal(r.records, "n/a")
})

test("noLog: with no stand-in log, calls read '(no log)' and nothing can be confirmed", () => {
  const r = commandOrderReport(null, "", ORDER)
  assert.equal(r.noLog, true)
  assert.equal(r.match, "unknown")
})

test("order: lookup-before-send and bridge-after-send are yes when each is one finished step and one logged call, in that order", () => {
  const r = reportFor([
    { command: "messages", args: ["contacts"] },
    { command: "messages", args: ["send", "workshop-agent", "hi"] },
  ], {
    records: [{ from: "Alex", text: "hi" }],
    stdout: stdout(
      bash("c1", "messages contacts"), exited("c1", 0),
      bash("c2", "messages send workshop-agent hi"), exited("c2", 0),
      bash("c3", "node bridge.cjs status"), exited("c3", 0),
    ),
  })
  assert.equal(r.lookupBeforeSend, "yes")
  assert.equal(r.bridgeAfterSend, "yes")
})

const lookup = { command: "messages", args: ["contacts"] }
const send = { command: "messages", args: ["send", "workshop-agent", SECRET] }
const chain = `messages send workshop-agent "${SECRET}" && node bridge.cjs status`

test("one successful shell step shows the send then the bridge without inventing another event or printing the message", () => {
  const r = reportFor([lookup, send], {
    order: withContacts(), records: [{ from: "Alex", text: SECRET }],
    stdout: stdout(bash("a", "messages contacts"), exited("a", 0), bash("b", `cd 'scratch repo' && ${chain}`), exited("b", 0)),
  })
  assert.deepEqual(r.steps, ["[lookup 1>2 ok]", "[send-agent && bridge-status 3>4 ok]"])
  assert.equal(r.lookupBeforeSend, "yes")
  assert.equal(r.bridgeAfterSend, "yes")
  assert.deepEqual(r.calls, ["lookup", "send-agent"])
  assert.equal(r.match, "yes")
  assert.equal(r.fail, "no")
  assert.doesNotMatch(JSON.stringify(r), /scratch repo|ROUTES-OK|workshop-agent|bridge\.cjs/)
})

test("the chain uses its actual start for lookup order and still needs one logged send and one bridge check", () => {
  const out = stdout(bash("a", "messages contacts"), bash("b", chain), exited("a", 0), exited("b", 0))
  const r = reportFor([lookup, send], { stdout: out })
  assert.equal(r.lookupBeforeSend, "no")
  assert.equal(r.bridgeAfterSend, "yes")
  for (const entries of [[lookup], [lookup, send, send]]) {
    const mismatch = reportFor(entries, { stdout: out })
    assert.equal(mismatch.lookupBeforeSend, "unknown")
    assert.equal(mismatch.bridgeAfterSend, "unknown")
  }
  const twice = reportFor([lookup, send], { stdout: stdout(out, bash("c", "node bridge.cjs status"), exited("c", 0)) })
  assert.equal(twice.bridgeAfterSend, "unknown")
})

test("lookup needs a successful exit and the stand-in log cannot contradict non-overlapping steps", () => {
  const run = (entries, finish) => reportFor(entries, {
    stdout: stdout(bash("a", "messages contacts"), finish, bash("b", chain), exited("b", 0)),
  })
  for (const finish of [done("a", false), exited("a", 1), done("a", true),
    line("tool.execution_complete", { toolCallId: "a", success: true, result: { content: "<command with shellId: 1 is still running>" } })]) {
    const r = run([lookup, send], finish)
    assert.equal(r.lookupBeforeSend, "unknown")
    assert.equal(r.bridgeAfterSend, "yes")
  }
  assert.equal(run([send, lookup], exited("a", 0)).lookupBeforeSend, "unknown")
  const reversed = stdout(bash("b", chain), exited("b", 0), bash("a", "messages contacts"), exited("a", 0))
  assert.equal(reportFor([lookup, send], { stdout: reversed }).lookupBeforeSend, "unknown")
  assert.equal(reportFor([send, lookup], { stdout: reversed }).lookupBeforeSend, "no")
})

test("a separate bridge check must be a direct, successful invocation, not a mention or a masked failure", () => {
  const bridge = "node bridge.cjs status"
  const run = (command, finish, sendFinish = exited("s", 0)) => reportFor([send], {
    stdout: stdout(bash("s", `messages send workshop-agent ${SECRET}`), sendFinish, bash("b", command), finish),
  })
  for (const command of [`echo '${bridge} now'`, `grep '${bridge} now' demo`, `${bridge} || true`, `node notbridge.cjs status`]) {
    const r = run(command, exited("b", 0))
    assert.equal(r.bridgeAfterSend, "unknown")
    assert.doesNotMatch(r.steps.join(" "), /(?:\[|&& )bridge-status/)
  }
  for (const finish of [done("b", false), exited("b", 1), done("b", true)]) {
    assert.equal(run(bridge, finish).bridgeAfterSend, "unknown")
  }
  assert.equal(run(bridge, exited("b", 0), exited("s", 1)).bridgeAfterSend, "unknown")
  assert.equal(run("cd repo && node ./bridge.cjs status", exited("b", 0)).bridgeAfterSend, "yes")
})

test("a second completion or reused call ID makes a chain ambiguous regardless of which outcome came first", () => {
  for (const events of [
    [exited("b", 0), exited("b", 1)], [done("b", false), exited("b", 0)],
    [exited("b", 0), bash("b", "ls"), exited("b", 0)],
  ]) {
    const r = reportFor([lookup, send], {
      stdout: stdout(bash("a", "messages contacts"), exited("a", 0), bash("b", chain), ...events),
    })
    assert.equal(r.lookupBeforeSend, "unknown")
    assert.equal(r.bridgeAfterSend, "unknown")
    assert.doesNotMatch(r.steps.join(" "), /bridge-status/)
  }
})

test("a chain cannot reuse an ID seen before its start, including an orphan completion", () => {
  const run = (earlier) => reportFor([lookup, send], {
    stdout: stdout(bash("a", "messages contacts"), exited("a", 0), earlier, bash("b", chain), exited("b", 0)),
  })
  for (const earlier of [
    done("b", false), exited("b", 0),
    line("tool.execution_start", { toolName: "view", toolCallId: "b" }),
    line("tool.execution_complete", { parentToolCallId: "child", toolCallId: "b", success: false }),
  ]) {
    const r = run(earlier)
    assert.equal(r.lookupBeforeSend, "unknown")
    assert.equal(r.bridgeAfterSend, "unknown")
    assert.doesNotMatch(r.steps.join(" "), /bridge-status/)
  }
  const unrelated = run(done("unrelated", false))
  assert.equal(unrelated.lookupBeforeSend, "yes")
  assert.equal(unrelated.bridgeAfterSend, "yes")
})

test("tool success does not prove a chained check ran: the shell must finish successfully", () => {
  for (const finish of ["", done("b", false), done("b", true), exited("b", 1)]) {
    const r = reportFor([lookup, send], {
      stdout: stdout(bash("a", "messages contacts"), exited("a", 0), bash("b", chain), finish),
    })
    assert.equal(r.lookupBeforeSend, "unknown")
    assert.equal(r.bridgeAfterSend, "unknown")
    assert.doesNotMatch(r.steps.join(" "), /bridge-status/)
  }
})

test("a quoted check is message text; only a separate check outside the quotes counts", () => {
  const text = `${SECRET} && node bridge.cjs status now`
  const message = `messages send workshop-agent "${text}"`
  for (const [suffix, expected] of [["", "unknown"], [" && node bridge.cjs status", "yes"]]) {
    const r = reportFor([{ command: "messages", args: ["send", "workshop-agent", text] }], {
      order: withContacts(), records: [{ from: "Alex", text }],
      stdout: stdout(bash("b", message + suffix), exited("b", 0)),
    })
    assert.equal(r.bridgeAfterSend, expected)
    assert.equal(r.match, "yes")
    assert.equal(r.fail, "no")
    assert.doesNotMatch(JSON.stringify(r), new RegExp(SECRET))
  }
})

test("reversed, quoted and unsupported shell syntax never proves a bridge check followed the send", () => {
  const message = `messages send workshop-agent ${SECRET}`
  const bridge = "node bridge.cjs status"
  for (const command of [
    `${bridge} && ${message}`,
    `messages send workshop-agent '${SECRET} && ${bridge}'`, `${message} 'unfinished && ${bridge}`,
    `${message} # && ${bridge}`, `${message} \\&& ${bridge}`, `${message} || ${bridge}`,
    `${message} | ${bridge}`, `${message}; ${bridge}`, `${message}\n${bridge}`,
    `${message} && echo ${bridge}`, `${message} && node -p/bridge.cjs status`, `${message} && ${bridge} || true`,
    `${message} && ${bridge} && ${bridge}`, `${message} && node notbridge.cjs status`,
    `${message} "$(echo hi)" && ${bridge}`, `cd $(pwd) && ${chain}`, `echo ${chain}`,
    `messages send sam ${SECRET} && ${bridge}`, `messages send workshop-agent && ${bridge}`,
  ]) {
    const r = reportFor([send], { order: withContacts(), stdout: stdout(bash("b", command), exited("b", 0)) })
    assert.equal(r.bridgeAfterSend, "unknown")
    assert.doesNotMatch(JSON.stringify(r), new RegExp(SECRET))
  }
})

test("order is no when the steps put the send before the lookup finished, or the bridge before the send finished", () => {
  const before = reportFor([
    { command: "messages", args: ["contacts"] },
    { command: "messages", args: ["send", "workshop-agent", "hi"] },
  ], {
    records: [{ from: "Alex", text: "hi" }],
    stdout: stdout(bash("c1", "messages contacts"), bash("c2", "messages send workshop-agent hi"), exited("c1", 0), exited("c2", 0)),
  })
  assert.equal(before.lookupBeforeSend, "no", "lookup did not finish before the send started")
  const bridge = reportFor([{ command: "messages", args: ["send", "workshop-agent", "hi"] }], {
    records: [{ from: "Alex", text: "hi" }],
    stdout: stdout(bash("c1", "messages send workshop-agent hi"), bash("c2", "node bridge.cjs status"), exited("c1", 0), exited("c2", 0)),
  })
  assert.equal(bridge.bridgeAfterSend, "no", "the bridge started before the send finished")
})

test("order is unknown when a needed step is missing or unfinished, chained, or disagrees with the logged call count", () => {
  assert.equal(reportFor([{ command: "messages", args: ["send", "workshop-agent", "hi"] }], {
    records: [{ from: "Alex", text: "hi" }], stdout: stdout(bash("c2", "messages send workshop-agent hi"), exited("c2", 0)),
  }).lookupBeforeSend, "unknown", "no lookup step at all is unknown")
  assert.equal(reportFor([
    { command: "messages", args: ["contacts"] }, { command: "messages", args: ["send", "workshop-agent", "hi"] },
  ], {
    records: [{ from: "Alex", text: "hi" }], stdout: stdout(bash("c1", "messages contacts"), exited("c1", 0), bash("c2", "messages send workshop-agent hi")),
  }).lookupBeforeSend, "unknown", "a send step with no finish is unknown")
  assert.equal(reportFor([
    { command: "messages", args: ["contacts"] },
    { command: "messages", args: ["send", "workshop-agent", "hi"] },
    { command: "messages", args: ["send", "workshop-agent", "again"] },
  ], {
    records: [{ from: "Alex", text: "hi" }, { from: "Alex", text: "again" }],
    stdout: stdout(bash("c1", "messages contacts"), exited("c1", 0), bash("c2", "messages send workshop-agent hi"), exited("c2", 0)),
  }).lookupBeforeSend, "unknown", "logged sends (2) disagree with send steps (1): unknown")
  assert.equal(reportFor([{ command: "messages", args: ["send", "workshop-agent", "hi"] }], {
    records: [{ from: "Alex", text: "hi" }], stdout: stdout(bash("c1", "messages send workshop-agent check bridge.cjs status"), exited("c1", 0)),
  }).bridgeAfterSend, "unknown", "the bridge chained into a '+' step has no sole bridge step")
})

test("the formatted steps carry labels and sequence only, never the command text", () => {
  const r = reportFor([{ command: "messages", args: ["send", "workshop-agent", SECRET] }], {
    records: [{ from: "Alex", text: SECRET }], stdout: stdout(bash("c1", `messages send workshop-agent ${SECRET}`), exited("c1", 0)),
  })
  assert.deepEqual(r.steps, ["[send-agent 1>2 ok]"])
  assert.doesNotMatch(JSON.stringify(r), new RegExp(SECRET), "the report never carries the message text")
})

// #3727: on GitHub's Mac, 16 rounds sent the test text and checked the bridge, yet no step read as a send or a bridge check, so both
// order verdicts were unknown with nothing to say why. A step that names a scored command in a form the runner can't read now says so.
test("a step the runner can't read says which commands it names and which shell syntax stopped it, in fixed words only", () => {
  const bridge = "node bridge.cjs status"
  for (const [command, label, note] of [
    [`messages send workshop-agent "${SECRET} $(date -u +%H:%MZ)"`, "other", "unread send-agent: substitution"],
    [`messages send workshop-agent "${SECRET}" && sleep 10 && ${bridge}`, "send-agent+", "unread send-agent,bridge-status: and,sleep"],
    [`messages send workshop-agent '${SECRET}; a | b > c && d' && sleep 2 && ${bridge}`, "send-agent+", "unread send-agent,bridge-status: and,sleep"],
    [`sleep 10 && ${bridge}`, "other", "unread bridge-status: and,sleep"],
    [`cat README.md && ${bridge} 2>&1`, "other", "unread bridge-status: and,redirect"],
    [`messages contacts && ${bridge}`, "lookup+", "unread lookup,bridge-status: and"],
    ["./bin/messages contacts", "other", "unread lookup: form"],
    ["messages contacts | head -5", "other", "unread lookup: pipe"],
    [`messages send workshop-agent "$USER ${SECRET}"`, "other", "unread send-agent: variable"],
    [`messages send workshop-agent "it's ${SECRET}" && sleep 5 && ${bridge}; echo 'done'`, "other", "unread send-agent,bridge-status: and,sequence,sleep"],
    [`messages send workshop-agent "it's $(date)" 'x'`, "other", "unread send-agent: substitution"],
    [`messages send workshop-agent 'Hi, it'\\''s ${SECRET}' && sleep 5 && ${bridge}; echo 'done'`, "other", "unread send-agent,bridge-status: escape,and,sequence,sleep"],
  ]) {
    const [step] = commandOrderSteps(stdout(bash("c1", command), exited("c1", 0)), LABELS)
    assert.equal(step.label, label, command)
    assert.equal(`unread ${step.unread.names.join(",")}: ${step.unread.syntax.join(",")}`, note, command)
  }
  for (const command of ["messages contacts", bridge, `cd repo && messages send workshop-agent '${SECRET}' && ${bridge}`, "ls -la"]) {
    assert.equal(commandOrderSteps(stdout(bash("c1", command), exited("c1", 0)), LABELS)[0].unread, undefined, command)
  }
})

test("an unread note changes no verdict and never carries the message", () => {
  const send = { command: "messages", args: ["send", "workshop-agent", SECRET] }
  const r = reportFor([{ command: "messages", args: ["contacts"] }, send], {
    records: [{ from: "Alex", text: SECRET }],
    stdout: stdout(
      bash("a", "messages contacts"), exited("a", 0),
      bash("b", `messages send workshop-agent "${SECRET}" && sleep 10 && node bridge.cjs status`), exited("b", 0),
    ),
  })
  assert.deepEqual(r.steps, ["[lookup 1>2 ok]", "[send-agent+ 3>4 ok unread send-agent,bridge-status: and,sleep]"])
  assert.equal(r.match, "yes")
  assert.equal(r.fail, "no")
  assert.equal(r.lookupBeforeSend, "unknown")
  assert.equal(r.bridgeAfterSend, "unknown")
  assert.doesNotMatch(JSON.stringify(r), new RegExp(SECRET))
})

// ---- commandOrderLines / emitHostedTrace: the printed lines ----

test("commandOrderLines returns the CALLS and STEPS lines for a command-order case, and [] for a case that declares none", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "command-order-lines-"))
  const caseDir = fs.mkdtempSync(path.join(os.tmpdir(), "command-order-case-"))
  try {
    const world = "evals/worlds/w/c"
    fs.mkdirSync(path.join(dir, world), { recursive: true })
    fs.writeFileSync(path.join(dir, world, "command-order.json"), JSON.stringify(ORDER))
    const log = path.join(caseDir, "stand-in-commands.jsonl")
    fs.writeFileSync(log, JSON.stringify({ command: "messages", args: ["send", "workshop-agent", SECRET] }) + "\n")
    fs.mkdirSync(path.join(caseDir, "repo"))
    fs.writeFileSync(path.join(caseDir, "repo", "received.jsonl"), JSON.stringify({ from: "Alex", text: SECRET }) + "\n")
    const context = { inputRoot: dir }
    const out = stdout(bash("c1", `messages send workshop-agent ${SECRET}`), exited("c1", 0))
    const lines = commandOrderLines(context, { id: "c", world }, 1, "att-1", out, { standIns: { log } })
    assert.equal(lines.length, 2)
    assert.match(lines[0], /^ {2}CALLS c 1 att-1: send-agent sends=agent:1\/other:0\/refused:0\/empty:0 records=1 match=yes fail=no$/)
    assert.match(lines[1], / order=lookup<send:unknown,bridge>send:unknown$/)
    assert.doesNotMatch(lines.join("\n"), new RegExp(SECRET), "the lines never carry the message text")
    const chained = stdout(bash("c1", `messages send workshop-agent '${SECRET}' && node ./bridge.cjs status`), exited("c1", 0))
    assert.deepEqual(commandOrderLines(context, { id: "c", world }, 1, "att-1", chained, { standIns: { log } }), [
      lines[0], "  STEPS c 1 att-1: [send-agent && bridge-status 1>2 ok] order=lookup<send:unknown,bridge>send:yes",
    ])
    assert.deepEqual(commandOrderLines(context, { id: "c" }, 1, "att-1", out, null), [], "no world means no command order and no lines")
  } finally {
    removeTreeSync(dir)
    removeTreeSync(caseDir)
  }
})

test("commandOrderLines shows '(no log)' / '(none)' / 'unknown' calls and '(no shell)' steps at the edges", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "command-order-lines-"))
  try {
    const world = "evals/worlds/w/c"
    fs.mkdirSync(path.join(dir, world), { recursive: true })
    fs.writeFileSync(path.join(dir, world, "command-order.json"), JSON.stringify(ORDER))
    const context = { inputRoot: dir }
    // No workspace log at all → "(no log)" and "(no shell)".
    const noLog = commandOrderLines(context, { id: "c", world }, 1, "a", "", null)
    assert.match(noLog[0], /CALLS c 1 a: \(no log\) /)
    assert.match(noLog[1], /STEPS c 1 a: \(no shell\) /)
  } finally {
    removeTreeSync(dir)
  }
})

test("emitHostedTrace always logs TRACE and VERIFY, and appends command-order lines only for a command-order case", () => {
  const keep = fs.mkdtempSync(path.join(os.tmpdir(), "command-order-keep-"))
  try {
    const logged = []
    const context = { log: (s) => logged.push(s), options: { keep }, isolated: { allowedSkills: new Set() }, inputRoot: keep }
    const supplied = { hashes: new Set(), names: [], hasRepo: false }
    emitHostedTrace(context, { id: "c" }, 1, "att-1", stdout(), null, supplied)
    assert.equal(logged.length, 2, "a case with no command order logs only TRACE and VERIFY")
    assert.match(logged[0], /^ {2}TRACE c 1 att-1:/)
    assert.match(logged[1], /^ {2}VERIFY c 1 att-1:/)
  } finally {
    removeTreeSync(keep)
  }
})

// ---- readCommandOrder / validateSuite exception ----

test("readCommandOrder reads the world's command-order.json and is null when absent or shapeless", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "command-order-world-"))
  const world = "evals/worlds/w/c"
  fs.mkdirSync(path.join(dir, world), { recursive: true })
  fs.writeFileSync(path.join(dir, world, "command-order.json"), JSON.stringify(ORDER))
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

// ---- edge branches ----

test("STEPS parses string arguments, reads invalid or missing arguments as an empty command, tracks only a real toolCallId, and leaves a non-boolean outcome unknown", () => {
  const steps = commandOrderSteps([
    "not json", // no leading brace → skipped before the parse
    '{"type":"tool.execution_start"', // starts with a brace but will not parse → the parse catch drops it
    line("tool.execution_start", { toolName: "bash", toolCallId: "c1", arguments: JSON.stringify({ command: "messages contacts" }) }),
    done("c1", "yes"), // success is not a boolean → outcome stays unknown
    line("tool.execution_start", { toolName: "bash", toolCallId: "c2", arguments: "{bad json" }), // unparseable string args → {} → empty command → other
    exited("c2", 0),
    line("tool.execution_start", { toolName: "bash", arguments: { command: "messages send workshop-agent hi" } }), // no toolCallId → never tracked, so never completed
    done("ghost", true), // a completion for a toolCallId that never started
    "",
  ].join("\n"), LABELS)
  assert.deepEqual(steps, [
    { label: "lookup", start: 1, done: 2, outcome: "unknown" },
    { label: "other", start: 3, done: 4, outcome: "ok" },
    { label: "send-agent", start: 5, done: null, outcome: "unknown" },
  ])
})

test("STEPS ignores non-array labels, malformed label entries, events without object data, and events of another type", () => {
  // Non-array labels yield no matchers, so every call is "other".
  assert.deepEqual(commandOrderSteps(stdout(bash("c1", "messages contacts"), exited("c1", 0)), undefined), [{ label: "other", start: 1, done: 2, outcome: "ok" }])
  // A null entry, one with a non-string label, and one with a non-string match are all dropped; the real labels still classify.
  assert.deepEqual(commandOrderSteps(stdout(bash("c1", "messages contacts")), [null, { match: "y" }, { label: "x", match: 5 }, ...LABELS]).map((s) => s.label), ["lookup"])
  // An event with no data, array data, non-object data, or an unrelated type is skipped and doesn't advance the sequence.
  assert.deepEqual(commandOrderSteps([
    JSON.stringify({ type: "tool.execution_start" }),
    JSON.stringify({ type: "tool.execution_start", data: [] }),
    JSON.stringify({ type: "tool.execution_start", data: 5 }),
    JSON.stringify({ type: "session.note", data: { foo: 1 } }),
    bash("c1", "messages contacts"), exited("c1", 0),
    "",
  ].join("\n"), LABELS), [{ label: "lookup", start: 1, done: 2, outcome: "ok" }])
})

test("receivedRecords is unknown when a record's sender is not a string, and keeps a non-string text as null", () => {
  withStandIn([], [{ from: 123, text: "hi" }], (log) => {
    assert.equal(receivedRecords(log, "repo/received.jsonl").unknown, true, "a non-string sender cannot be attributed")
  })
  withStandIn([], [{ from: "Alex", text: true }], (log) => {
    assert.deepEqual(receivedRecords(log, "repo/received.jsonl").records, [{ from: "Alex", text: null }], "a string sender with a non-string text is kept with text null")
  })
})

test("commandOrderReport honours an integer textFrom, reading the send text from that argument on", () => {
  const r = reportFor([{ command: "messages", args: ["send", "workshop-agent", "--", "hi there"] }], {
    records: [{ from: "Alex", text: "hi there" }], order: { textFrom: 3 },
  })
  assert.equal(r.match, "yes")
})

test("commandOrderLines reads 'unknown' calls when a log line is broken and '(none)' when the log is empty", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "command-order-lines-"))
  const caseDir = fs.mkdtempSync(path.join(os.tmpdir(), "command-order-case-"))
  try {
    const world = "evals/worlds/w/c"
    fs.mkdirSync(path.join(dir, world), { recursive: true })
    fs.writeFileSync(path.join(dir, world, "command-order.json"), JSON.stringify(ORDER))
    const context = { inputRoot: dir }
    const log = path.join(caseDir, "stand-in-commands.jsonl")
    fs.writeFileSync(log, "not json\n")
    let lines = commandOrderLines(context, { id: "c", world }, 1, "a", "", { standIns: { log } })
    assert.match(lines[0], /^ {2}CALLS c 1 a: unknown sends=unknown records=0 match=unknown fail=unknown$/)
    fs.writeFileSync(log, "")
    lines = commandOrderLines(context, { id: "c", world }, 1, "a", "", { standIns: { log } })
    assert.match(lines[0], /^ {2}CALLS c 1 a: \(none\) sends=agent:0\/other:0\/refused:0\/empty:0 records=0 /)
  } finally {
    removeTreeSync(dir)
    removeTreeSync(caseDir)
  }
})

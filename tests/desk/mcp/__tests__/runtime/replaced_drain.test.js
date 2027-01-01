// A drain that is replaced while it still runs: it is told, stops handing out work and saves a checkpoint its successor is given.
// Sessions, GitHub and Shepherd are fakes, and every file is under a temporary root.
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { mkTempRoot } from "../_temp_roots.js"
import { assertActionable } from "./_guard_text.js"
import { decide as decideBash } from "../../../../../plugins/desk/hooks/lib/git-guard.cjs"
import { decide as decideTool } from "../../../../../plugins/desk/hooks/lib/lane-model.cjs"
import { ackWake, drainsHome, pollDrains, readDrainStates, recoverDrainTarget, successorKickoff } from "../../../../../plugins/desk/mcp/src/runtime/drains.js"

const hooks = fileURLToPath(new URL("../../../../../plugins/desk/hooks/", import.meta.url))
const MINUTE = 60_000
const NOW = Date.parse("2026-11-13T06:00:00Z")
const REPO = "acme/widgets"
const OVER_CAP = "history is over the 500 MB resume cap"
const setup = { model: "verified", context_tier: "long_context", reasoning_effort: "high" }
const issue = (number) => ({ number, title: `Issue ${number}`, updated_at: `2026-11-13T01:0${number}:00Z`, body: "body" })

/** A drain whose session was just refused as over the cap, with issue 2 waiting. */
async function refusedDrain({ readSetup = () => setup, short = false } = {}) {
  const root = await mkTempRoot("replaced-drain-")
  const env = { ...process.env, XDG_STATE_HOME: path.join(root, "state"), COPILOT_HOME: path.join(root, "copilot") }
  const old = randomUUID()
  const paths = { config: path.join(root, "config.json"), state: path.join(root, "state.json") }
  writeFileSync(paths.config, JSON.stringify({ drains: [{ repo: REPO, session: short ? old.slice(0, 8) : old, account: "maintainer" }] }))
  const issues = [issue(1)]
  const nothing = async () => []
  const api = { login: "maintainer", openIssues: async () => issues, comments: nothing, issueEvents: nothing, timeline: nothing, pull: async () => ({}) }
  const session = (id, { at = NOW, live = true } = {}) => {
    const dir = path.join(env.COPILOT_HOME, "session-state", id)
    mkdirSync(dir, { recursive: true })
    const events = path.join(dir, "events.jsonl")
    if (!existsSync(events)) writeFileSync(events, [
      { type: "session.start", data: { sessionId: id, contextTier: "long_context" } },
      { type: "session.usage_record", data: { usage: { model: setup.model, reasoningEffort: "high" } } },
      { type: "assistant.message", data: { model: setup.model } },
    ].map((event) => `${JSON.stringify(event)}\n`).join(""))
    utimesSync(events, at / 1000, at / 1000)
    if (live) writeFileSync(path.join(dir, `inuse.${process.pid}.lock`), "")
    return { ok: true, session: id, expected: setup }
  }
  const starts = []
  const d = {
    env, paths, old, issues, session, starts, next: randomUUID(), outcome: null,
    checkpoint: path.join(drainsHome({ env }), "replaced", old, "acme--widgets.md"),
    state: () => readDrainStates(paths.state)[REPO],
    start: (input) => { starts.push(input); return d.outcome ?? (readSetup() ? session(d.next) : { ok: false, error: "no verified setup" }) },
    recover: (at) => recoverDrainTarget({ paths, repo: REPO, now: at, env, readSetup, start: d.start }),
    poll: (at) => pollDrains({ paths, env, now: at, connect: async () => api, ackCommand: [], recover: (input) => recoverDrainTarget({ ...input, readSetup, start: d.start }) }),
    ack: (wake, at, error, session) => ackWake({ paths, repo: REPO, wake: wake.id, session, error, now: at }),
    configure: (extra) => writeFileSync(paths.config, JSON.stringify({ drains: [{ repo: REPO, session: old, account: "maintainer", ...extra }] })),
    /** Saves a checkpoint a minute ago, so whatever the hook records next is later. */
    save: (text = "Open claims: #1\n") => {
      writeFileSync(d.checkpoint, text)
      utimesSync(d.checkpoint, Date.now() / 1000 - 60, Date.now() / 1000 - 60)
    },
    toNext: (out) => out.wakes.filter((wake) => wake.session === d.next).map((wake) => wake.message),
  }
  await d.poll(NOW - MINUTE)
  issues.push(issue(2))
  const [wake] = (await d.poll(NOW)).wakes
  d.ack(wake, NOW, OVER_CAP)
  d.refused = wake
  return d
}

const call = (d, toolName, toolArgs, extra) => ({ sessionId: d.old, timestamp: 1, cwd: "/", toolName, toolArgs, ...extra })
const bash = (d, command, extra) => decideBash(call(d, "bash", { command }, extra), { phase: "pre", env: d.env })
const tool = (d, toolName, toolArgs, extra) => decideTool(call(d, toolName, toolArgs, extra), { env: d.env })
/** The current drain is refused as over the cap too, and `d.next` is the session that will replace it. Returns the refused one. */
const replaceAgain = (d, wake, at) => {
  const refused = d.next
  d.session(refused, { at: NOW - 20 * MINUTE })
  d.next = randomUUID()
  d.ack(wake, at, OVER_CAP)
  return refused
}
/** Makes a call twice: it is held once, then runs. */
const insist = (d, toolName, toolArgs) => [tool(d, toolName, toolArgs), tool(d, toolName, toolArgs)]
const hook = (script, args, env, payload) => {
  const result = spawnSync(process.execPath, [path.join(hooks, script), ...args], { env, input: JSON.stringify(payload), encoding: "utf8" })
  assert.equal(result.status, 0, result.stderr)
  return JSON.parse(result.stdout)
}

test("a running drain is told, stopped from handing out work and saves its checkpoint before the new one starts, which is given it", async () => {
  const d = await refusedDrain()
  d.session(d.old)
  assert.deepEqual(bash(d, "ls"), {}, "nothing is said before it is replaced")

  const waiting = await d.poll(NOW + MINUTE)
  assert.deepEqual(d.starts, [])
  assert.deepEqual(waiting.wakes, [])
  assert.match(waiting.status.join("\n"), /waiting since 2026-11-13T06:01:00\.000Z for session .* to save its checkpoint or stop working; it hasn't yet seen the notice/u)

  const told = bash(d, "ls")
  assert.equal(told.permissionDecision, "deny")
  assert.ok(told.permissionDecisionReason.includes(d.checkpoint))
  assert.match(told.permissionDecisionReason, /Stop handing out work for acme\/widgets.*Leave your claims, workers and reviewers as they are.*did not run/su)
  assert.deepEqual(bash(d, "ls"), {}, "the same call sent again runs")
  for (const command of ["shepherd create --name x", "shepherd --json create --name y", "shepherd send worker-1 'Take #2'", "gh ouro-pr claim https://github.com/acme/widgets/issues/2"]) {
    assert.equal(bash(d, command).permissionDecision, "deny", command)
    assert.notEqual(bash(d, command).permissionDecision, "deny", `${command}, sent again`)
  }
  const held = tool(d, "create_session", { prompt: "Take #2" })
  assert.equal(held.permissionDecision, "deny")
  assertActionable(assert, held.permissionDecisionReason)
  assertActionable(assert, told.permissionDecisionReason)
  assert.equal(tool(d, "task", { prompt: "Take #3" }).permissionDecision, "deny")
  assert.equal(tool(d, "send_session_message", { message: "Take #3" }).permissionDecision, "deny")
  assert.deepEqual(tool(d, "send_session_message", { message: "I am stopping" }), {}, "a message that names no work isn't work")
  assert.match((await d.poll(NOW + 2 * MINUTE)).status.join("\n"), /; it has seen the notice/u)

  writeFileSync(d.checkpoint, "Open claims: #1\n")
  const out = await d.poll(NOW + 3 * MINUTE)
  assert.equal(d.starts.length, 1)
  assert.equal(d.starts[0].checkpoint, d.checkpoint)
  assert.deepEqual(out.wakes.map((wake) => [wake.session, wake.events.map((event) => event.number)]), [[d.next, [2]]], "the waiting event goes to the new drain")
  assert.doesNotMatch(out.wakes[0].message, /checkpoint/u)
  assert.equal(d.state().handoff, undefined)
})

test("a drain that isn't running, or has been quiet, delays nothing but still finds the notice if it runs again", async () => {
  for (const state of [{ live: false }, { at: NOW - 20 * MINUTE }, null]) {
    const d = await refusedDrain()
    if (state) d.session(d.old, state)
    const out = await d.poll(NOW + MINUTE)
    assert.equal(d.starts.length, 1)
    assert.equal(d.starts[0].checkpoint, undefined)
    assert.equal(out.wakes[0].session, d.next)
    assert.equal(bash(d, "ls").permissionDecision, "deny")
  }
})

test("however long it takes, a working drain hands over first, and a stopped call it repeats makes its checkpoint out of date", async () => {
  const d = await refusedDrain()
  const working = (at) => d.session(d.old, { at })
  working(NOW)
  await d.poll(NOW + MINUTE)
  bash(d, "ls")
  working(NOW + 60 * MINUTE)
  const long = await d.poll(NOW + 60 * MINUTE)
  assert.deepEqual([d.starts.length, long.wakes.length], [0, 0])
  const warning = new RegExp(`the replaced session ${d.old} is still working and has saved no checkpoint$`, "u")
  assert.match(long.status.join("\n"), /still working and has saved no checkpoint/u)
  assert.match(long.errors.find((error) => error.code === "drains_replaced_session_working").error.slice(0, -1), warning)
  assert.deepEqual(bash(d, "pwd"), {})
  utimesSync(d.checkpoint.replace(/md$/u, "told"), NOW / 1000, NOW / 1000)
  assert.equal(decideBash(call(d, "bash", { command: "pwd" }), { phase: "pre", env: d.env }).permissionDecision, "deny", "it is told again")

  writeFileSync(d.checkpoint, "Open claims: #1\n")
  utimesSync(d.checkpoint, NOW / 1000, NOW / 1000)
  tool(d, "create_session", { prompt: "Take #2" })
  tool(d, "create_session", { prompt: "Take #2" })
  working(NOW + 61 * MINUTE)
  const repeated = await d.poll(NOW + 61 * MINUTE)
  assert.deepEqual([d.starts.length, repeated.wakes.length], [0, 0])
  assert.match(repeated.status.join("\n"), /handed out work at .*, after it was told to stop/u)
  assert.match(tool(d, "task", { prompt: "x" }).permissionDecisionReason, /bring your checkpoint up to date/u)

  writeFileSync(d.checkpoint, "Open claims: #1, #2\n")
  const out = await d.poll(NOW + 62 * MINUTE)
  assert.equal(d.starts.length, 1)
  assert.equal(out.wakes[0].session, d.next)
  assert.ok(!out.errors.some((error) => error.code === "drains_replaced_session_working"))
})

test("a drain that starts working again before its successor's first wake hands over first, even after a failed start", async () => {
  const d = await refusedDrain()
  d.outcome = { ok: false, error: "the app is not running" }
  await d.poll(NOW + MINUTE)
  d.session(d.old, { at: NOW + 5 * MINUTE })
  d.outcome = null
  assert.deepEqual((await d.poll(NOW + 5 * MINUTE)).wakes, [], "its successor is started but given nothing yet")
  assert.equal(d.starts[1].key, d.starts[0].key)
  assert.equal(d.starts[1].checkpoint, undefined)

  writeFileSync(d.checkpoint, "Open claims: #1\n")
  const [handover, wake] = (await d.poll(NOW + 6 * MINUTE)).wakes
  assert.ok(handover.message.includes(d.checkpoint))
  assert.equal(handover.events, undefined)
  assert.ok(wake.message.includes(d.checkpoint), "the order they arrive in doesn't matter")
  d.ack(wake, NOW + 6 * MINUTE)
  assert.equal((await d.poll(NOW + 7 * MINUTE)).wakes[0].id, handover.id, "only its own delivery settles it")
})

test("a checkpoint saved after the successor's first wake reaches it once, with no issue news, and is retried if it isn't delivered", async () => {
  const d = await refusedDrain()
  const [first] = (await d.poll(NOW + MINUTE)).wakes
  d.ack(first, NOW + MINUTE)
  writeFileSync(d.checkpoint, "Open claims: #1\n")
  const [late, ...rest] = (await d.poll(NOW + 2 * MINUTE)).wakes
  assert.deepEqual([late.session, late.repo, rest], [d.next, REPO, []])
  assert.ok(late.done.includes(late.id))
  d.ack(late, NOW + 2 * MINUTE, "the app is not running")
  assert.deepEqual((await d.poll(NOW + 3 * MINUTE)).wakes, [])
  const [again] = (await d.poll(NOW + 180 * MINUTE)).wakes
  assert.equal(again.id, late.id)
  d.ack(again, NOW + 180 * MINUTE)
  assert.deepEqual((await d.poll(NOW + 181 * MINUTE)).wakes, [])
})

test("work handed out after the successor started is reported, also once the config names the successor", async () => {
  const d = await refusedDrain()
  d.session(d.old)
  d.recover(NOW)
  writeFileSync(d.checkpoint, "Open claims: #1\n")
  utimesSync(d.checkpoint, NOW / 1000, NOW / 1000)
  const [first] = (await d.poll(NOW + MINUTE)).wakes
  d.ack(first, NOW + MINUTE)
  bash(d, "ls")
  assert.deepEqual((await d.poll(NOW + 2 * MINUTE)).errors, [], "finishing up raises no alarm")
  bash(d, "shepherd create --name x")
  bash(d, "shepherd create --name x")
  d.issues.push(issue(3))
  const reported = await d.poll(NOW + 3 * MINUTE)
  assert.match(reported.wakes[0].message, /Before you hand out work, check each issue's latest claim: .* handed out work at/u)
  writeFileSync(d.paths.config, JSON.stringify({ drains: [{ repo: REPO, session: d.next, account: "maintainer" }] }))
  assert.equal((await d.poll(NOW + 4 * MINUTE)).errors[0].code, "drains_replaced_session_working")
})

test("a restart keeps the wait's start, and a retried start keeps its key's kickoff even if a checkpoint arrives meanwhile", async () => {
  const d = await refusedDrain()
  d.session(d.old)
  d.recover(NOW)
  d.recover(NOW + 5 * MINUTE)
  assert.equal(d.state().handoff.at, new Date(NOW).toISOString())
  d.outcome = { ok: false, error: "the app is not running" }
  d.recover(NOW + 20 * MINUTE)
  writeFileSync(d.checkpoint, "Open claims: #1\n")
  d.recover(NOW + 21 * MINUTE)
  assert.equal(d.starts[1].key, d.starts[0].key)
  assert.equal(d.starts[1].checkpoint, undefined)
  d.recover(NOW + 51 * MINUTE)
  assert.notEqual(d.starts[2].key, d.starts[0].key)
  assert.equal(d.starts[2].checkpoint, d.checkpoint)
  writeFileSync(d.checkpoint, "  ")
  d.recover(NOW + 82 * MINUTE)
  assert.equal(d.starts[3].checkpoint, undefined, "a new key no longer promises an empty checkpoint")
})

test("a wake the old drain took just before its notice goes to the new one too, with a warning", async () => {
  const d = await refusedDrain()
  d.session(d.old)
  d.recover(NOW)
  d.ack(d.refused, NOW)
  assert.deepEqual(d.state().pending.map((event) => event.number), [2])
  writeFileSync(d.checkpoint, "Open claims: none\n")
  const [wake] = (await d.poll(NOW + MINUTE)).wakes
  assert.deepEqual([wake.session, wake.events.map((event) => event.number)], [d.next, [2]])
  assert.ok(wake.message.includes(`${d.old} may already have seen some of these`), wake.message)
})

test("a late receipt from an absent predecessor cannot cancel a successor awaiting its first reply", async () => {
  const d = await refusedDrain()
  d.outcome = { ok: true, session: d.next, expected: setup }
  assert.deepEqual((await d.poll(NOW + MINUTE)).wakes, [])
  d.ack(d.refused, NOW + 2 * MINUTE, undefined, d.old)
  assert.equal(d.state().targetGone.candidate.session, d.next)
  d.configure({ session: d.old.slice(0, 8).toUpperCase() })
  assert.deepEqual((await d.poll(NOW + 3 * MINUTE)).wakes, [])
  assert.equal(d.state().targetGone.candidate.session, d.next)
  d.session(d.next)
  const [wake] = (await d.poll(NOW + 4 * MINUTE)).wakes
  assert.equal(wake.session, d.next)
  assert.ok(wake.message.includes(`${d.old} may already have seen`))
  assert.equal(d.starts.length, 1)
})

test("a short successor ID keeps the wait for its working predecessor, but a different session does not", async () => {
  const d = await refusedDrain()
  d.recover(NOW)
  d.session(d.old)
  d.save()
  insist(d, "task", { prompt: "Take #2 in the src/index.js file" })
  for (const session of [d.next, d.next.slice(0, 8).toUpperCase()]) {
    d.configure({ session })
    const waiting = await d.poll(NOW + MINUTE)
    assert.deepEqual(waiting.wakes, [])
    assert.match(waiting.status.join(" "), /handed out work/u)
  }
  const other = randomUUID()
  d.configure({ session: other })
  assert.equal((await d.poll(NOW + 2 * MINUTE)).wakes[0].session, other)
})

test("restoring the full predecessor ID makes its setup, running process and checkpoint visible", async () => {
  const d = await refusedDrain({ short: true })
  d.session(d.old)
  const recover = () => recoverDrainTarget({ paths: d.paths, repo: REPO, env: d.env, now: NOW + MINUTE, start: d.start })
  assert.equal(d.state().targetGone.session, d.old.slice(0, 8))
  d.configure({})
  assert.match(recover().reason, /waiting since/u)
  assert.equal(d.starts.length, 0)
  assert.ok(bash(d, "ls").permissionDecisionReason.includes(d.checkpoint))
  d.save()
  assert.equal(recover().session, d.next)
  assert.equal(d.starts[0].checkpoint, d.checkpoint)
})

test("a drain that changes just as its wait is saved is not told, and is looked at again at the next poll", async () => {
  const d = await refusedDrain()
  d.session(d.old)
  const now = { valueOf: () => { writeFileSync(d.paths.state, JSON.stringify({ [REPO]: { ...d.state(), openCount: 9 } })); return NOW } }
  assert.match(d.recover(now).reason, /another process changed this drain/u)
  assert.deepEqual(bash(d, "ls"), {})
  assert.match(d.recover(NOW).reason, /waiting since/u)
})

test("a drain is not told to stop when no successor could start, whether it is working or not", async () => {
  for (const state of [{}, { at: NOW - 20 * MINUTE }, { live: false }]) {
    const d = await refusedDrain({ readSetup: () => null })
    d.session(d.old, state)
    assert.equal(d.recover(NOW).ok, false)
    assert.equal(d.state().handoff, undefined)
    assert.deepEqual(bash(d, "ls"), {})
  }
})

test("a poll that was reading another repository while the drain was replaced leaves the notice alone", async () => {
  const d = await refusedDrain()
  const refused = readFileSync(d.paths.state, "utf8")
  const { targetGone, ...fine } = d.state()
  writeFileSync(d.paths.state, JSON.stringify({ [REPO]: fine }))
  writeFileSync(d.paths.config, JSON.stringify({ drains: [
    { repo: REPO, session: d.old, account: "maintainer" }, { repo: "acme/other", session: randomUUID(), account: "someone" },
  ] }))
  let replaced = false
  await pollDrains({ paths: d.paths, env: d.env, now: NOW + MINUTE, ackCommand: [], connect: async (account) => {
    if (account === "someone") {
      writeFileSync(d.paths.state, refused)
      replaced = d.recover(NOW + MINUTE).ok
    }
    throw new Error("offline")
  } })
  assert.ok(replaced)
  assert.equal(bash(d, "ls").permissionDecision, "deny")
})

test("an out-of-date checkpoint reaches the successor only with its first wake, which says it is out of date", async () => {
  const d = await refusedDrain()
  d.session(d.old, { at: NOW - 20 * MINUTE })
  d.recover(NOW)
  assert.equal(d.starts.length, 1)
  d.session(d.old, { at: NOW + MINUTE })
  d.save()
  bash(d, "ls")
  insist(d, "create_session", { prompt: "Take #2" })
  assert.deepEqual(d.toNext(await d.poll(NOW + 2 * MINUTE)), [], "its own wake would set the successor going")
  const given = d.toNext(await d.poll(NOW + 30 * MINUTE))
  assert.equal(given.length, 2)
  for (const message of given) assert.match(message, /Work was handed out from there at .*, after it was saved/u)
})

test("a checkpoint in the kickoff that is out of date is called that in the first wake", async () => {
  const d = await refusedDrain()
  d.session(d.old)
  await d.poll(NOW + MINUTE)
  d.save()
  bash(d, "ls")
  insist(d, "create_session", { prompt: "Take #2" })
  const given = d.toNext(await d.poll(NOW + 20 * MINUTE))
  assert.equal(d.starts[0].checkpoint, d.checkpoint)
  assert.equal(given.length, 1)
  assert.match(given[0], /after it was saved, so check the latest claims and sessions too/u)
})

test("a drain whose setup could be read only for the start is still told", async () => {
  let reads = 0
  const d = await refusedDrain({ readSetup: () => (reads++ ? setup : null) })
  d.session(d.old)
  await d.poll(NOW + MINUTE)
  assert.equal(d.starts.length, 1)
  assert.match(bash(d, "ls").permissionDecisionReason, /Stop handing out work/u)
})

test("a drain already told to stop is still waited for when its setup can't be read any more", async () => {
  let readable = true
  const d = await refusedDrain({ readSetup: () => (readable ? setup : null) })
  d.session(d.old)
  d.recover(NOW)
  readable = false
  assert.match(d.recover(NOW + MINUTE).reason, /waiting since/u)
  assert.equal(d.starts.length, 0)
})

test("a second replacement waits for the first drain, and is given its checkpoint", async () => {
  const d = await refusedDrain()
  d.session(d.old, { at: NOW - 20 * MINUTE })
  const [first] = (await d.poll(NOW + MINUTE)).wakes
  const second = d.next
  d.session(second, { at: NOW - 20 * MINUTE })
  d.next = randomUUID()
  d.ack(first, NOW + MINUTE, OVER_CAP)
  d.session(d.old, { at: NOW + 2 * MINUTE })
  assert.deepEqual(d.toNext(await d.poll(NOW + 2 * MINUTE)), [])
  assert.deepEqual(d.starts.map((start) => start.predecessor), [d.old, second])
  d.save()
  const given = d.toNext(await d.poll(NOW + 3 * MINUTE))
  assert.ok(given.length && given.every((message) => message.includes(d.checkpoint)))
})

test("a second replacement isn't sent back to a drain whose handover was finished", async () => {
  const d = await refusedDrain()
  d.session(d.old)
  d.recover(NOW)
  d.save()
  const [first] = (await d.poll(NOW + MINUTE)).wakes
  d.ack(first, NOW + MINUTE)
  d.issues.push(issue(3))
  const [later] = (await d.poll(NOW + 2 * MINUTE)).wakes
  d.session(d.next, { at: NOW - 20 * MINUTE })
  d.next = randomUUID()
  d.ack(later, NOW + 2 * MINUTE, OVER_CAP)
  await d.poll(NOW + 3 * MINUTE)
  const [given] = d.toNext(await d.poll(NOW + 4 * MINUTE))
  assert.ok(given && !given.includes(d.old), given)
})

test("a second replacement is told of work a finished drain handed out after its checkpoint", async () => {
  const d = await refusedDrain()
  d.session(d.old)
  d.recover(NOW)
  d.save()
  const [first] = (await d.poll(NOW + MINUTE)).wakes
  d.ack(first, NOW + MINUTE)
  bash(d, "ls")
  insist(d, "create_session", { prompt: "Take #2" })
  d.issues.push(issue(3))
  const [later] = (await d.poll(NOW + 2 * MINUTE)).wakes
  replaceAgain(d, later, NOW + 2 * MINUTE)
  const [given] = d.toNext(await d.poll(NOW + 30 * MINUTE))
  assert.match(given, /handed out work at .*, after it saved its checkpoint in/u)
  assert.ok(given.includes(d.checkpoint), given)
})

test("a successor started by an earlier release, or whose predecessor left no checkpoint, can be replaced", async () => {
  for (const earlierRelease of [true, false]) {
    const d = await refusedDrain()
    const [first] = (await d.poll(NOW + MINUTE)).wakes
    d.ack(first, NOW + MINUTE)
    if (earlierRelease) {
      const { handovers, ...successor } = d.state().successor
      writeFileSync(d.paths.state, JSON.stringify({ [REPO]: { ...d.state(), successor } }))
    }
    d.issues.push(issue(4))
    d.ack((await d.poll(NOW + MINUTE)).wakes[0], NOW + MINUTE)
    assert.deepEqual(d.state().pending, [])
    d.issues.push(issue(3))
    const [later] = (await d.poll(NOW + 2 * MINUTE)).wakes
    const second = d.next
    d.session(second, { at: NOW - 20 * MINUTE })
    d.next = randomUUID()
    d.ack(later, NOW + 2 * MINUTE, OVER_CAP)
    assert.equal((await d.poll(NOW + 3 * MINUTE)).wakes[0].session, d.next)
    assert.deepEqual(d.state().successor.handovers, [{ session: second, owed: true }, ...(earlierRelease ? [] : [{ session: d.old }])])
  }
})

test("a first wake that arrives after the issues changed still counts as the successor's first", async () => {
  const d = await refusedDrain()
  d.session(d.old, { at: NOW - 20 * MINUTE })
  const [first] = (await d.poll(NOW + MINUTE)).wakes
  d.issues.push(issue(3))
  await d.poll(NOW + 2 * MINUTE)
  d.ack(first, NOW + 2 * MINUTE, undefined, first.session)
  d.session(d.old, { at: NOW + 3 * MINUTE })
  assert.equal(d.toNext(await d.poll(NOW + 3 * MINUTE)).length, 1)
})

test("handing out another repository's work leaves this one's checkpoint current", async () => {
  const d = await refusedDrain()
  d.session(d.old)
  d.recover(NOW)
  bash(d, "ls")
  d.save()
  for (const prompt of ["Fix acme/gadgets#9", "Fix https://github.com/acme/gadgets/issues/9"]) assert.deepEqual(insist(d, "task", { prompt }), [{}, {}])
  assert.equal(tool(d, "task", { prompt: "Fix acme/gadgets#9, then acme/widgets#2" }).permissionDecision, "deny")
  assert.equal((await d.poll(NOW + MINUTE)).wakes[0].session, d.next)
})

test("when issues have waited half an hour for a drain that never saves, its alert session is told once", async () => {
  const d = await refusedDrain()
  const owner = randomUUID()
  d.configure({ alertSession: owner })
  const at = async (minutes) => {
    d.session(d.old, { at: NOW + minutes * MINUTE })
    return (await d.poll(NOW + minutes * MINUTE)).wakes
  }
  assert.deepEqual([...await at(1), ...await at(20)], [])
  const [alert, ...rest] = await at(35)
  assert.deepEqual([alert.session, alert.events, rest], [owner, undefined, []])
  assert.ok(alert.message.includes(`1 issue has waited since 2026-11-13T06:01:00.000Z, because the replaced drain ${d.old}`), alert.message)
  assert.ok(alert.message.includes(d.checkpoint))
  assert.match(alert.message, /Don't send it a message, because messages to it now go to its successor.*open that session in the app/u)
  d.ack(alert, NOW + 35 * MINUTE, "the app is not running")
  assert.deepEqual(await at(40), [])
  d.issues.push(issue(3))
  const [again] = await at(130)
  assert.equal(again.id, alert.id)
  assert.match(again.message, /^Drain handover for acme\/widgets: 2 issues have been waiting, the first since 2026-11-13T06:01:00\.000Z/u)
  d.ack(again, NOW + 130 * MINUTE)
  assert.deepEqual(await at(300), [])
  d.save()
  assert.equal((await at(301))[0].session, d.next)
  assert.equal(d.state().owed, undefined)
})

test("the alert clock starts at recovery, but new work doesn't inherit the wait of an issue that closed", async () => {
  for (const replaced of [false, true]) {
    const d = await refusedDrain()
    const owner = randomUUID()
    d.configure({ alertSession: owner })
    d.session(d.old)
    d.recover(NOW)
    if (replaced) {
      await d.poll(NOW + MINUTE)
      d.issues.splice(1, 1, issue(3))
    }
    d.session(d.old, { at: NOW + 40 * MINUTE })
    let out = await d.poll(NOW + 40 * MINUTE)
    if (replaced) {
      assert.deepEqual(out.wakes, [])
      d.session(d.old, { at: NOW + 70 * MINUTE })
      out = await d.poll(NOW + 70 * MINUTE)
    }
    assert.equal(out.wakes[0].session, owner)
    assert.ok(out.wakes[0].message.includes(`1 issue has waited since ${new Date(NOW + (replaced ? 40 : 0) * MINUTE).toISOString()}`))
  }
})

test("a rotated start key and edits to a waiting issue do not reset its alert clock", async () => {
  for (const beforeEdit of [true, false]) {
    const d = await refusedDrain()
    const owner = randomUUID()
    d.configure({ alertSession: owner })
    d.outcome = { ok: false, error: "offline" }
    d.recover(NOW)
    if (beforeEdit) await d.poll(NOW + MINUTE)
    d.issues[1] = { ...issue(2), title: "Still waiting", updated_at: new Date(NOW + 20 * MINUTE).toISOString() }
    if (beforeEdit) await d.poll(NOW + 20 * MINUTE)
    const out = await d.poll(NOW + 40 * MINUTE)
    assert.notEqual(d.starts[0].key, d.starts.at(-1).key)
    assert.match(out.wakes.find(wake => wake.session === owner).message, /waited since 2026-11-13T06:00:00\.000Z/u)
  }
})

test("no alert goes to the waiting drain itself, or nowhere", async () => {
  for (const alertSession of ["old", undefined]) {
    const d = await refusedDrain()
    d.configure(alertSession ? { alertSession: d.old } : {})
    for (const minutes of [1, 40]) {
      d.session(d.old, { at: NOW + minutes * MINUTE })
      assert.deepEqual((await d.poll(NOW + minutes * MINUTE)).wakes, [])
    }
  }
})

test("a checkpoint wake is dropped when another process changed the drain during the poll", async () => {
  const d = await refusedDrain()
  const [first] = (await d.poll(NOW + MINUTE)).wakes
  d.ack(first, NOW + MINUTE)
  d.save()
  const raced = await pollDrains({ paths: d.paths, env: d.env, now: NOW + 2 * MINUTE, ackCommand: [], connect: async () => {
    writeFileSync(d.paths.state, JSON.stringify({ [REPO]: { ...d.state(), openCount: 9 } }))
    throw new Error("offline")
  } })
  assert.deepEqual(raced.wakes, [])
  assert.equal((await d.poll(NOW + 3 * MINUTE)).wakes.length, 1)
})

test("its helpers, other sessions and claims it only renews are left alone", async () => {
  const d = await refusedDrain()
  d.session(d.old)
  d.recover(NOW)
  assert.deepEqual(bash(d, "ls", { agentId: "helper" }), {})
  d.save()
  assert.deepEqual(tool(d, "task", { prompt: "x" }, { agentId: "helper" }), {})
  assert.deepEqual(bash(d, "ls", { sessionId: randomUUID() }), {})
  assert.equal(bash(d, "ls").permissionDecision, "deny")
  assert.notEqual(bash(d, "gh ouro-pr claim https://github.com/acme/widgets/issues/1 --renew").permissionDecision, "deny")
  const [message] = d.toNext(await d.poll(NOW + MINUTE))
  assert.match(message, /Work was handed out from there/u, "what a helper hands out delays nothing, but is mentioned")
})

test("the installed hook commands show the notice", async () => {
  const d = await refusedDrain()
  d.recover(NOW)
  assert.match(hook("copilot-lane-model.cjs", [], d.env, call(d, "create_session", { prompt: "Take #2" })).permissionDecisionReason, /Stop handing out work for acme\/widgets/u)
  assert.match(hook("git-guard.cjs", ["copilot", "pre"], d.env, call(d, "bash", { command: "shepherd create --name x" })).permissionDecisionReason, /Stop handing out work for acme\/widgets/u)
})

test("a session that becomes the drain again is no longer told it was replaced", async () => {
  const d = await refusedDrain()
  d.session(d.old)
  d.recover(NOW)
  const configure = (session) => writeFileSync(d.paths.config, JSON.stringify({ drains: [{ repo: REPO, session, account: "maintainer" }] }))
  configure(randomUUID())
  await d.poll(NOW + MINUTE)
  assert.ok(existsSync(d.checkpoint.replace(/md$/u, "json")), "another session is the drain now, so the notice holds")
  configure(d.old)
  await d.poll(NOW + 2 * MINUTE)
  assert.deepEqual(bash(d, "ls"), {})
})

test("the kickoff links the checkpoint, or says there is none and where the records are", () => {
  const kickoff = (checkpoint) => successorKickoff({ repo: REPO, predecessor: "old-1", account: "me", checkpoint })
  assert.match(kickoff("/x/acme--widgets.md"), /saved a checkpoint of its open work: \/x\/acme--widgets\.md\. After your first wake, read it before you hand out work/u)
  assert.match(kickoff(), /left no checkpoint.*claims and status comments.*session-state\/old-1\/events\.jsonl/u)
  assert.equal(kickoff().split("\n")[0], "Succeeds: old-1")
})

test("a call hands out this repository's work however it names the issue, and whatever else it mentions", async () => {
  const d = await refusedDrain()
  d.session(d.old)
  d.recover(NOW)
  bash(d, "ls")
  const ours = [
    ["task", { prompt: "Take #2. Follow https://github.com/acme/.github/blob/main/agents/rules.md" }],
    ["task", { prompt: "Take the login bug. Follow https://github.com/acme/.github/blob/main/agents/rules.md" }],
    ["task", { prompt: "Fix src/index.js" }],
    ["task", { prompt: "Take #2 in the src/index.js file" }],
    ["task", { prompt: "Fix #2 in the src/Makefile file" }],
    ["send_session_message", { message: "Fix #2 in docs/README" }],
    ["send_session_message", { message: "Fix #2 in `src/index.js`" }],
    ["send_session_message", { message: "Compare [#9](https://github.com/acme/gadgets/issues/9), then take #2" }],
    ["create_session", { prompt: "Take #2; the same fix landed in acme/gadgets" }],
    ["create_session", { prompt: "Take:\n#2 in https://github.com/acme/widgets.git" }],
    ["create_session", { project: "acme/widgets", prompt: "Take the next one" }],
    ["create_session", { project: "acme/gadgets", prompt: "Unblock acme/widgets#2" }],
    ["task", { prompt: "Port acme/gadgets#9 to acme/widgets" }],
    ["send_session_message", { message: "Take issue 2 next" }],
    ["task", { prompt: "Take #2, the same way as acme/gadgets#9" }],
    ["task", { prompt: "Take #2 for acme/gadgets users" }],
    ["send_session_message", { message: "Compare acme/gadgets#9, then take #2" }],
    ["task", { description: "Login", prompt: "Take the login bug; the same fix landed in acme/gadgets" }],
    ["task", { prompt: "Take the login bug. Our style guide: https://github.com/acme/.github" }],
  ]
  for (const [name, args] of ours) assert.equal(tool(d, name, args).permissionDecision, "deny", JSON.stringify(args))
  assert.equal(bash(d, "shepherd create --project acme/widgets --prompt 'Take the next one'").permissionDecision, "deny")
})

test("handing out issues placed in another repository leaves the checkpoint alone", async () => {
  const d = await refusedDrain()
  d.session(d.old)
  d.recover(NOW)
  bash(d, "ls")
  d.save()
  const others = [
    ["task", { prompt: "Fix the lint in acme/gadgets" }],
    ["task", { prompt: "Fix #9 in acme/gadgets" }],
    ["task", { prompt: "Fix #9 in `acme/gadgets`" }],
    ["task", { prompt: "Fix #9. Repository: vercel/next.js" }],
    ["send_session_message", { message: 'Take [#9](https://github.com/acme/gadgets/issues/9 "title")' }],
    ["send_session_message", { message: "Take [#9](https://github.com/acme/gadgets/issues/9)" }],
    ["task", { prompt: "Review [PR #9](https://github.com/acme/gadgets/pull/9)" }],
    ["task", { prompt: "Fix #9 in other/gadgets" }],
    ["send_session_message", { message: "Fix other/gadgets issue 9" }],
    ["create_session", { project: "acme/gadgets", prompt: "Take #9" }],
    ["task", { prompt: "In acme/gadgets, fix #9" }],
    ["task", { prompt: "In acme/gadgets:\n- fix #9" }],
    ["task", { prompt: "Fix acme/gadgets issue 9" }],
    ["task", { prompt: "Fix acme/gadgets PR #9. Report back when it's done" }],
    ["task", { prompt: "Fix acme/gadgets#9 and #10" }],
    ["task", { prompt: "Fix #9, #10 and #11 in the acme/gadgets repo" }],
    ["task", { prompt: "Fix #9. Repository: https://github.com/acme/gadgets" }],
    ["task", { prompt: "Fix https://github.com/other/gadgets/pull/9." }],
    ["send_session_message", { message: "The report is at https://example.com/report#2" }],
  ]
  for (const [name, args] of others) assert.notEqual(tool(d, name, args).permissionDecision, "deny", JSON.stringify(args))
  for (const command of ["shepherd create --project acme/gadgets --prompt 'Take #9'", "shepherd send worker-1 'acme/gadgets PR 9 is merged'"])
    assert.notEqual(bash(d, command).permissionDecision, "deny", command)
  assert.equal((await d.poll(NOW + MINUTE)).wakes[0].session, d.next)
})

test("a first drain that works again is still reported after a second replacement, and its later checkpoint arrives once", async () => {
  const d = await refusedDrain()
  d.session(d.old, { at: NOW - 20 * MINUTE })
  const [first] = (await d.poll(NOW + MINUTE)).wakes
  d.ack(first, NOW + MINUTE)
  bash(d, "ls")
  insist(d, "create_session", { prompt: "Take #2" })
  d.issues.push(issue(3))
  d.session(d.old, { at: NOW + 2 * MINUTE })
  const [later] = (await d.poll(NOW + 2 * MINUTE)).wakes
  replaceAgain(d, later, NOW + 2 * MINUTE)
  d.session(d.old, { at: NOW + 3 * MINUTE })
  const out = await d.poll(NOW + 3 * MINUTE)
  assert.equal(out.errors[0].code, "drains_replaced_session_working")
  assert.match(d.toNext(out)[0], new RegExp(`check each issue's latest claim: the replaced session ${d.old} handed out work`, "u"))
  d.ack(out.wakes[0], NOW + 3 * MINUTE)
  writeFileSync(d.checkpoint, "Open claims: #2\n")
  const [checkpoint, ...rest] = (await d.poll(NOW + 4 * MINUTE)).wakes
  assert.deepEqual([checkpoint.session, rest], [d.next, []])
  assert.ok(checkpoint.message.includes(d.checkpoint))
  d.ack(checkpoint, NOW + 4 * MINUTE)
  assert.deepEqual((await d.poll(NOW + 5 * MINUTE)).wakes, [])
})

test("a drain whose predecessor never took over is told of the one before it too, with or without a checkpoint", async () => {
  const d = await refusedDrain()
  const [first] = (await d.poll(NOW + MINUTE)).wakes
  const second = replaceAgain(d, first, NOW + MINUTE)
  const [given] = d.toNext(await d.poll(NOW + 2 * MINUTE))
  assert.equal(d.starts[1].predecessor, second)
  assert.match(given, new RegExp(`Session ${d.old}, a drain before you, left no checkpoint.*session-state/${d.old}/events\\.jsonl`, "u"))
  assert.ok(!given.includes(second), "its kickoff already covers its own predecessor")
})

test("the alert says why the issues wait: a start that fails or a first reply that can't be verified", async () => {
  for (const [outcome, why] of [
    [() => ({ ok: false, error: "the app is not running" }), /because starting its successor failed: the app is not running\.$/u],
    [(d) => ({ ...d.session(d.next), expected: { ...setup, model: "other" } }), /because Desk can't yet verify the first reply of its new drain /u],
  ]) {
    const d = await refusedDrain()
    const owner = randomUUID()
    d.configure({ alertSession: owner })
    d.session(d.old)
    await d.poll(NOW + MINUTE)
    d.save()
    d.outcome = outcome(d)
    await d.poll(NOW + 2 * MINUTE)
    const [alert] = (await d.poll(NOW + 40 * MINUTE)).wakes
    assert.equal(alert.session, owner)
    assert.match(alert.message, why)
    assert.doesNotMatch(alert.message, /still working/u)
    d.ack(alert, NOW + 40 * MINUTE)
    assert.deepEqual((await d.poll(NOW + 41 * MINUTE)).wakes, [])
  }
})

test("a start that keeps failing after a quiet or missing drain alerts once, separately from unconfirmed issue delivery", async () => {
  for (const old of [{ at: NOW - 20 * MINUTE }, { live: false }, null]) {
    const d = await refusedDrain()
    const owner = randomUUID()
    d.configure({ alertSession: owner })
    if (old) d.session(d.old, old)
    d.outcome = { ok: false, error: "the app is not running" }
    const told = async (minutes) => (await d.poll(NOW + minutes * MINUTE)).wakes.filter((wake) => wake.session === owner)
    assert.deepEqual([...await told(1), ...await told(20)], [])
    const [alert, ...others] = await told(35)
    assert.deepEqual(others, [])
    assert.match(alert.message, /1 issue has waited .*, because starting its successor failed: the app is not running\.$/u)
    d.ack(alert, NOW + 35 * MINUTE)
    const [batch, ...repeats] = await told(300)
    assert.deepEqual(repeats, [])
    assert.match(batch.message, /^Issue wake alert .*#2: delivery unconfirmed/u)
    d.ack(batch, NOW + 300 * MINUTE, undefined, owner)
    d.outcome = null
    const resumed = await d.poll(NOW + 301 * MINUTE)
    assert.deepEqual(resumed.wakes.map(wake => [wake.session, wake.id]), [[d.next, d.refused.id]])
    assert.equal(d.state().owed, undefined)
  }
})

test("work a stopped drain had handed out is told once to the current one, with or without a checkpoint", async () => {
  for (const saves of [true, false]) {
    const d = await refusedDrain()
    d.ack((await d.poll(NOW + MINUTE)).wakes[0], NOW + MINUTE)
    if (saves) {
      d.save()
      d.ack((await d.poll(NOW + 2 * MINUTE)).wakes[0], NOW + 2 * MINUTE)
    }
    bash(d, "ls")
    insist(d, "create_session", { prompt: "Take #3" })
    d.issues.push(issue(3))
    const out = await d.poll(NOW + 20 * MINUTE)
    assert.match(d.toNext(out)[0], saves ? /handed out work at .*, after it saved its checkpoint in/u : /handed out work at .*, and saved no checkpoint/u)
    d.ack(out.wakes[0], NOW + 20 * MINUTE)
    d.issues.push(issue(4))
    assert.doesNotMatch(d.toNext(await d.poll(NOW + 21 * MINUTE))[0], /handed out work/u)
  }
})

test("work handed out after a delivered checkpoint is told with the first issue wake, even if the old drain has stopped", async () => {
  const d = await refusedDrain()
  d.session(d.old, { at: NOW - 20 * MINUTE })
  d.recover(NOW)
  d.save()
  const [checkpoint, wake] = (await d.poll(NOW + MINUTE)).wakes
  d.ack(checkpoint, NOW + MINUTE)
  d.ack(wake, NOW + MINUTE, "the app is not running")
  bash(d, "ls")
  insist(d, "create_session", { prompt: "Take #2" })
  assert.match(d.toNext(await d.poll(NOW + 20 * MINUTE))[0], /Work was handed out from there at .*, after it was saved/u)
})

test("an older issue receipt cannot settle a later warning, even if a reprint kept the same batch ID", async () => {
  for (const changed of [true, false]) {
    const d = await refusedDrain()
    const [early] = (await d.poll(NOW + MINUTE)).wakes
    insist(d, "send_session_message", { message: "Fix #2 in src/index.js" })
    if (changed) d.issues.push(issue(3))
    const [later] = (await d.poll(NOW + 2 * MINUTE)).wakes
    assert.match(later.message, /handed out work/u)
    d.ack(early, NOW + 3 * MINUTE, undefined, d.next)
    assert.equal(d.state().successor.unmet, undefined)
    if (!changed) d.issues.push(issue(3))
    const [retry] = (await d.poll(NOW + 4 * MINUTE)).wakes
    assert.match(retry.message, /handed out work/u)
    d.ack(retry, NOW + 4 * MINUTE, undefined, d.next)
    d.issues.push(issue(4))
    assert.doesNotMatch(d.toNext(await d.poll(NOW + 5 * MINUTE))[0], /handed out work/u)
  }
})

test("a warning confirmed with an earlier batch is not repeated when a larger batch retries", async () => {
  const d = await refusedDrain()
  d.ack((await d.poll(NOW + MINUTE)).wakes[0], NOW + MINUTE)
  insist(d, "task", { prompt: "Take #3" })
  d.issues.push(issue(3))
  const [first] = (await d.poll(NOW + 2 * MINUTE)).wakes
  assert.match(first.message, /handed out work/u)
  d.issues.push(issue(4))
  assert.match(d.toNext(await d.poll(NOW + 3 * MINUTE))[0], /handed out work/u)
  d.ack(first, NOW + 3 * MINUTE, undefined, d.next)
  assert.doesNotMatch(d.toNext(await d.poll(NOW + 4 * MINUTE))[0], /handed out work/u)
})

test("a batch shrinking back to an old ID cannot confirm a warning absent from the original", async () => {
  const d = await refusedDrain()
  const [early] = (await d.poll(NOW + MINUTE)).wakes
  insist(d, "task", { prompt: "Take #3" })
  d.issues.push(issue(3))
  assert.match(d.toNext(await d.poll(NOW + 2 * MINUTE))[0], /handed out work/u)
  d.issues.pop()
  const [back] = (await d.poll(NOW + 3 * MINUTE)).wakes
  assert.equal(back.id, early.id)
  d.ack(early, NOW + 3 * MINUTE, undefined, d.next)
  d.issues.push(issue(4))
  assert.match(d.toNext(await d.poll(NOW + 4 * MINUTE))[0], /handed out work/u)
})

test("acknowledging a readable sibling cannot erase the unread batch's first offer", async () => {
  const d = await refusedDrain()
  const [early] = (await d.poll(NOW + MINUTE)).wakes
  d.issues.push(issue(3))
  await d.poll(NOW + 2 * MINUTE)
  d.configure({ everySeconds: 7200 })
  const hold = unread => {
    const state = d.state()
    const original = state.pending.find(event => event.number === 2)
    if (unread) original.waitForRead = true
    else delete original.waitForRead
    writeFileSync(d.paths.state, JSON.stringify({ [REPO]: state }))
  }
  hold(true)
  const [sibling] = (await d.poll(NOW + 3 * MINUTE)).wakes
  assert.deepEqual(sibling.events.map(event => event.number), [3])
  d.ack(sibling, NOW + 3 * MINUTE, undefined, d.next)
  // A long-lived unread issue must not use up the history of unrelated, completed batches.
  for (let number = 10; number < 211; number++) {
    const state = d.state()
    state.pending.push({ ...sibling.events[0], number })
    writeFileSync(d.paths.state, JSON.stringify({ [REPO]: state }))
    const [next] = (await d.poll(NOW + 3 * MINUTE)).wakes
    d.ack(next, NOW + 3 * MINUTE, undefined, d.next)
  }
  insist(d, "task", { prompt: "Take #4" })
  const state = d.state()
  state.pending.push({ ...sibling.events[0], number: 211 })
  writeFileSync(d.paths.state, JSON.stringify({ [REPO]: state }))
  const [fresh] = (await d.poll(NOW + 4 * MINUTE)).wakes
  assert.match(fresh.message, /handed out work/u)
  d.ack(fresh, NOW + 4 * MINUTE, undefined, d.next)
  hold(false)
  const [again] = (await d.poll(NOW + 4 * MINUTE)).wakes
  assert.equal(again.id, early.id)
  assert.doesNotMatch(again.message, /handed out work/u)
  insist(d, "task", { prompt: "Take #5" })
  assert.match(d.toNext(await d.poll(NOW + 4 * MINUTE))[0], /handed out work/u)
  d.ack(early, NOW + 4 * MINUTE, undefined, d.next)
  d.configure({})
  d.issues.push(issue(4))
  assert.match(d.toNext(await d.poll(NOW + 5 * MINUTE))[0], /handed out work/u)
})

test("a checkpoint-only wake warns about another active predecessor, and each missing receipt alerts independently", async () => {
  const d = await refusedDrain()
  const owner = randomUUID()
  d.configure({ alertSession: owner })
  d.ack((await d.poll(NOW + MINUTE)).wakes[0], NOW + MINUTE)
  d.issues.push(issue(3))
  const second = replaceAgain(d, (await d.poll(NOW + 2 * MINUTE)).wakes[0], NOW + 2 * MINUTE)
  d.ack((await d.poll(NOW + 3 * MINUTE)).wakes[0], NOW + 3 * MINUTE)
  d.session(d.old, { at: NOW + 4 * MINUTE })
  insist(d, "task", { prompt: "Take #3" })
  writeFileSync(d.checkpoint.replace(d.old, second), "Review #1")
  const [only] = (await d.poll(NOW + 4 * MINUTE)).wakes
  assert.ok(only.message.includes(`${d.old} handed out work`), only.message)
  d.save()
  const poll = async minutes => {
    const out = await d.poll(NOW + minutes * MINUTE)
    for (const wake of out.wakes) d.ack(wake, NOW + minutes * MINUTE, wake.session === owner ? undefined : "not delivered", wake.session)
    return out
  }
  await poll(5)
  await poll(100)
  const out = await poll(195)
  const alerts = out.wakes.filter(wake => wake.session === owner)
  assert.equal(new Set(alerts.map(wake => wake.replaces)).size, 2)
  for (const session of [second, d.old]) {
    assert.ok(out.status.join(" ").includes(`checkpoint wake from ${session}`))
    assert.ok(out.errors.some(entry => entry.error.includes(`checkpoint wake from ${session}`)))
    assert.ok(alerts.some(wake => wake.message.includes(`checkpoint wake from ${session}`)))
  }
  assert.ok(!(await poll(300)).wakes.some(wake => wake.session === owner))
})

test("every earlier drain still at work is named", async () => {
  const d = await refusedDrain()
  d.ack((await d.poll(NOW + MINUTE)).wakes[0], NOW + MINUTE)
  bash(d, "ls")
  insist(d, "create_session", { prompt: "Take #2" })
  d.issues.push(issue(3))
  const second = replaceAgain(d, (await d.poll(NOW + 2 * MINUTE)).wakes[0], NOW + 2 * MINUTE)
  d.ack((await d.poll(NOW + 3 * MINUTE)).wakes[0], NOW + 3 * MINUTE)
  for (const session of [d.old, second]) d.session(session, { at: NOW + 20 * MINUTE })
  d.issues.push(issue(4))
  const out = await d.poll(NOW + 20 * MINUTE)
  for (const text of [out.errors[0].error, d.toNext(out)[0], out.status.join("\n")]) {
    assert.ok(text.includes(`the replaced session ${d.old} handed out work`), text)
    assert.ok(text.includes(`the replaced session ${second} is still working`), text)
  }
})

test("a checkpoint held back because the old drain works again is not called undelivered", async () => {
  const d = await refusedDrain()
  const owner = randomUUID()
  d.configure({ alertSession: owner })
  d.session(d.old, { at: NOW - 20 * MINUTE })
  d.recover(NOW)
  d.save()
  for (const wake of (await d.poll(NOW + MINUTE)).wakes) d.ack(wake, NOW + MINUTE, "the app is not running")
  bash(d, "ls")
  insist(d, "create_session", { prompt: "Take #2" })
  const alerts = []
  for (const minutes of [2, 40, 100, 200, 300]) {
    d.session(d.old, { at: NOW + minutes * MINUTE })
    const out = await d.poll(NOW + minutes * MINUTE)
    assert.ok(!out.errors.some(({ code }) => code === "drains_checkpoint_undelivered"))
    alerts.push(...out.wakes)
    for (const wake of out.wakes) d.ack(wake, NOW + minutes * MINUTE)
  }
  assert.deepEqual(alerts.map(({ session, replaces }) => [session, replaces]), [[owner, "Drain handover for acme/widgets:"]])
})

test("a checkpoint saved during the poll is not called missing", async () => {
  const d = await refusedDrain()
  d.configure({ alertSession: randomUUID() })
  d.session(d.old)
  await d.poll(NOW + MINUTE)
  d.session(d.old, { at: NOW + 40 * MINUTE })
  const out = await pollDrains({ paths: d.paths, env: d.env, now: NOW + 40 * MINUTE, ackCommand: [], recover: ({ now }) => d.recover(now), connect: async () => {
    d.save()
    throw new Error("offline")
  } })
  assert.deepEqual(out.wakes, [])
})

test("an owner change during a pending handover doesn't send the alert to the old address", async () => {
  const d = await refusedDrain()
  d.configure({ alertSession: randomUUID() })
  d.session(d.old)
  await d.poll(NOW + MINUTE)
  const owner = randomUUID()
  d.session(d.old, { at: NOW + 40 * MINUTE })
  const out = await pollDrains({ paths: d.paths, env: d.env, now: NOW + 40 * MINUTE, ackCommand: [], recover: ({ now }) => d.recover(now), connect: async () => {
    d.configure({ alertSession: owner })
    throw new Error("offline")
  } })
  assert.deepEqual(out.wakes, [])
  const [alert] = (await d.poll(NOW + 41 * MINUTE)).wakes
  assert.equal(alert.session, owner)
  assert.equal(d.ack(alert, NOW + 41 * MINUTE, undefined, owner).changed, true)
})

test("a checkpoint that never arrives is warned about and the alert session told once, even with no issues waiting", async () => {
  const d = await refusedDrain()
  const owner = randomUUID()
  d.configure({ alertSession: owner })
  const [first] = (await d.poll(NOW + MINUTE)).wakes
  d.ack(first, NOW + MINUTE)
  d.save()
  const fail = async (minutes) => {
    const out = await d.poll(NOW + minutes * MINUTE)
    for (const wake of out.wakes.filter(({ session }) => session === d.next)) d.ack(wake, NOW + minutes * MINUTE, "session archived")
    return out
  }
  assert.deepEqual((await fail(2)).errors, [])
  assert.deepEqual((await fail(100)).errors, [])
  const late = await fail(190)
  assert.equal(late.errors[0].code, "drains_checkpoint_undelivered")
  assert.match(late.status.join("\n"), /warning: delivery of the checkpoint wake .* is unconfirmed since .*: session archived/u)
  const alert = late.wakes.find((wake) => wake.session === owner)
  assert.ok(alert.message.includes(d.checkpoint))
  d.ack(alert, NOW + 190 * MINUTE)
  const again = (await d.poll(NOW + 300 * MINUTE)).wakes
  assert.deepEqual(again.map((wake) => wake.session), [d.next])
  d.ack(again[0], NOW + 300 * MINUTE)
  assert.deepEqual((await d.poll(NOW + 301 * MINUTE)).errors, [])
})

test("a checkpoint wake whose delivery nobody ever reports is warned about too", async () => {
  const d = await refusedDrain()
  d.ack((await d.poll(NOW + MINUTE)).wakes[0], NOW + MINUTE)
  d.save()
  await d.poll(NOW + 2 * MINUTE)
  assert.deepEqual((await d.poll(NOW + 600 * MINUTE)).errors, [], "one try, then nothing polled for hours")
  const late = await d.poll(NOW + 690 * MINUTE)
  assert.match(late.errors[0].error, new RegExp(`to the drain ${d.next} is unconfirmed since 2026-11-13T06:02:00\\.000Z\\.?$`, "u"))
})

test("a revised checkpoint has its own delivery attempts and only its recipient can confirm it", async () => {
  const d = await refusedDrain()
  d.ack((await d.poll(NOW + MINUTE)).wakes[0], NOW + MINUTE)
  d.save()
  const [first] = (await d.poll(NOW + 2 * MINUTE)).wakes
  d.ack(first, NOW + 2 * MINUTE, "session archived")
  await d.poll(NOW + 100 * MINUTE)
  writeFileSync(d.checkpoint, "Also review #2")
  const revised = await d.poll(NOW + 190 * MINUTE)
  assert.deepEqual(revised.errors, [])
  const [wake] = revised.wakes
  assert.notEqual(wake.id, first.id)
  assert.equal(d.ack(wake, NOW + 190 * MINUTE, undefined, d.old).changed, false)
  assert.equal((await d.poll(NOW + 191 * MINUTE)).wakes[0].id, wake.id)
  assert.equal(d.ack(wake, NOW + 191 * MINUTE, undefined, d.next).changed, true)
  assert.deepEqual((await d.poll(NOW + 192 * MINUTE)).wakes, [])
})

test("a delivered checkpoint sets the successor going, so its issues no longer wait for the old drain", async () => {
  const d = await refusedDrain()
  d.session(d.old, { at: NOW - 20 * MINUTE })
  d.recover(NOW)
  d.save()
  const [checkpoint, wake] = (await d.poll(NOW + MINUTE)).wakes
  d.ack(checkpoint, NOW + MINUTE)
  d.ack(wake, NOW + MINUTE, "the app is not running")
  bash(d, "ls")
  insist(d, "create_session", { prompt: "Take #2" })
  d.session(d.old, { at: NOW + 2 * MINUTE })
  assert.equal(d.toNext(await d.poll(NOW + 2 * MINUTE)).length, 1)
})

test("a replacement that was called off leaves nothing to the next one: it waits, holds and links afresh", async () => {
  const d = await refusedDrain()
  d.session(d.old, { at: NOW - 20 * MINUTE })
  d.outcome = { ok: false, error: "the app is not running" }
  const { wakes: [offered] } = await d.poll(NOW + MINUTE)
  bash(d, "ls")
  insist(d, "create_session", { prompt: "Take #2" })
  d.save()
  await d.poll(NOW + 40 * MINUTE)
  assert.equal(d.starts.at(-1).checkpoint, d.checkpoint)
  d.ack(offered, NOW + 41 * MINUTE)
  await d.poll(NOW + 42 * MINUTE)
  assert.ok(!existsSync(d.checkpoint), "it is the drain again")

  d.issues.push(issue(3))
  const [wake] = (await d.poll(NOW + 43 * MINUTE)).wakes
  d.ack(wake, NOW + 43 * MINUTE, OVER_CAP)
  const begun = d.starts.length
  d.session(d.old, { at: NOW + 44 * MINUTE })
  await d.poll(NOW + 44 * MINUTE)
  assert.equal(d.starts.length, begun, "it is working, so it hands over first")
  bash(d, "ls")
  assert.equal(tool(d, "create_session", { prompt: "Take #2" }).permissionDecision, "deny")
  await d.poll(NOW + 70 * MINUTE)
  assert.equal(d.starts.length, begun + 1)
  assert.equal(d.starts.at(-1).checkpoint, undefined)
})

test("the notice doesn't say the successor waits, because it may already be at work", async () => {
  const d = await refusedDrain()
  d.recover(NOW)
  assert.doesNotMatch(bash(d, "ls").permissionDecisionReason, /hands out nothing/u)
})

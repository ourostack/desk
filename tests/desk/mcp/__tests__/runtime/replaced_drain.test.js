// A drain that is replaced while it still runs: it is told, stops handing out work and saves a checkpoint its successor is given.
// Sessions, GitHub and Shepherd are fakes, and every file is under a temporary root.
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, utimesSync, writeFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { mkTempRoot } from "../_temp_roots.js"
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
async function refusedDrain({ readSetup = () => setup } = {}) {
  const root = await mkTempRoot("replaced-drain-")
  const env = { ...process.env, XDG_STATE_HOME: path.join(root, "state"), COPILOT_HOME: path.join(root, "copilot") }
  process.env.COPILOT_HOME = env.COPILOT_HOME
  const old = randomUUID()
  const paths = { config: path.join(root, "config.json"), state: path.join(root, "state.json") }
  writeFileSync(paths.config, JSON.stringify({ drains: [{ repo: REPO, session: old, account: "maintainer" }] }))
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
    start: (input) => { starts.push(input); return d.outcome ?? session(d.next) },
    recover: (at) => recoverDrainTarget({ paths, repo: REPO, now: at, env, readSetup, start: d.start }),
    poll: (at) => pollDrains({ paths, env, now: at, connect: async () => api, ackCommand: [], recover: (input) => recoverDrainTarget({ ...input, readSetup, start: d.start }) }),
    ack: (wake, at, error) => ackWake({ paths, repo: REPO, wake: wake.id, error, now: at }),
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
  assert.match(waiting.status.join("\n"), /waiting until 2026-11-13T06:11:00\.000Z for session .* to save its checkpoint; it hasn't yet seen the notice/u)

  const told = bash(d, "ls")
  assert.equal(told.permissionDecision, "deny")
  assert.ok(told.permissionDecisionReason.includes(d.checkpoint))
  assert.match(told.permissionDecisionReason, /Stop handing out work for acme\/widgets.*Leave your claims, workers and reviewers as they are.*did not run/su)
  assert.deepEqual(bash(d, "ls"), {}, "the same call sent again runs")
  for (const command of ["shepherd create --name x", "gh ouro-pr claim https://github.com/acme/widgets/issues/2"]) {
    assert.equal(bash(d, command).permissionDecision, "deny", command)
    assert.notEqual(bash(d, command).permissionDecision, "deny", `${command}, sent again`)
  }
  assert.equal(tool(d, "create_session", { prompt: "Take #2" }).permissionDecision, "deny")
  assert.equal(tool(d, "task", { prompt: "Take #3" }).permissionDecision, "deny")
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

test("the wait ends after ten minutes, and poll, status and each wake say the old drain is still working", async () => {
  const d = await refusedDrain()
  d.session(d.old)
  await d.poll(NOW + MINUTE)
  d.session(d.old, { at: NOW + 10 * MINUTE })
  await d.poll(NOW + 10 * MINUTE)
  assert.equal(d.starts.length, 0)
  d.session(d.old, { at: NOW + 11 * MINUTE })
  const out = await d.poll(NOW + 11 * MINUTE)
  assert.equal(d.starts.length, 1)
  assert.equal(d.starts[0].checkpoint, undefined)
  const warning = new RegExp(`the replaced session ${d.old} is still working and has saved no checkpoint\\. It hasn't seen the notice`, "u")
  assert.match(out.wakes[0].message, warning)
  assert.match(out.status.join("\n"), warning)
  assert.match(out.errors.find((error) => error.code === "drains_replaced_session_working").error, warning)
  d.ack(out.wakes[0], NOW + 11 * MINUTE)

  writeFileSync(d.checkpoint, "Open claims: #1\n")
  d.issues.push(issue(3))
  const late = await d.poll(NOW + 12 * MINUTE)
  assert.ok(late.wakes[0].message.includes(`saved its checkpoint after you started: ${d.checkpoint}`))
  assert.ok(!late.errors.some((error) => error.code === "drains_replaced_session_working"))
  d.ack(late.wakes[0], NOW + 12 * MINUTE)
  d.issues.push(issue(4))
  assert.doesNotMatch((await d.poll(NOW + 13 * MINUTE)).wakes[0].message, /checkpoint/u, "said once it was delivered, not again")
})

test("a restart keeps the first deadline, and a retried start keeps its key's kickoff even if a checkpoint arrives meanwhile", async () => {
  const d = await refusedDrain()
  d.session(d.old)
  d.recover(NOW)
  d.recover(NOW + 5 * MINUTE)
  assert.equal(d.state().handoff.at, new Date(NOW).toISOString())
  d.outcome = { ok: false, error: "the app is not running" }
  d.recover(NOW + 10 * MINUTE)
  mkdirSync(path.dirname(d.checkpoint), { recursive: true })
  writeFileSync(d.checkpoint, "Open claims: #1\n")
  d.recover(NOW + 11 * MINUTE)
  assert.equal(d.starts[1].key, d.starts[0].key)
  assert.equal(d.starts[1].checkpoint, undefined)
  d.recover(NOW + 41 * MINUTE)
  assert.notEqual(d.starts[2].key, d.starts[0].key)
  assert.equal(d.starts[2].checkpoint, d.checkpoint)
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

test("a running drain is not stopped when no successor could start", async () => {
  const d = await refusedDrain({ readSetup: () => null })
  d.session(d.old)
  assert.equal(d.recover(NOW).ok, false)
  assert.equal(d.state().handoff, undefined)
  assert.deepEqual(bash(d, "ls"), {})
})

test("its helpers, other sessions and claims it only renews are left alone", async () => {
  const d = await refusedDrain()
  d.session(d.old)
  d.recover(NOW)
  assert.deepEqual(bash(d, "ls", { agentId: "helper" }), {})
  assert.deepEqual(tool(d, "task", { prompt: "x" }, { agentId: "helper" }), {})
  assert.deepEqual(bash(d, "ls", { sessionId: randomUUID() }), {})
  assert.equal(bash(d, "ls").permissionDecision, "deny")
  assert.notEqual(bash(d, "gh ouro-pr claim https://github.com/acme/widgets/issues/1 --renew").permissionDecision, "deny")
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

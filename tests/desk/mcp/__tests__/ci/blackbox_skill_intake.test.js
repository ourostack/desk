import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { measureSkillIntake } from "../../../../blackbox/lib/hooks.mjs"
import { McpSession } from "../../../../blackbox/lib/mcp.mjs"
import { stageIndexNote } from "../../../../blackbox/lib/world.mjs"
import { mkTempRoot } from "../_temp_roots.js"

const search = (ready, total = 100) => ({
  state: ready === total ? "ready" : "preparing",
  sections_total: total, sections_ready: ready, message: "PRIVATE",
})
const reply = search => ({ json: { search } })
const entry = { command: "PRIVATE", timeoutMs: 5000, matcher: "skill" }
const result = (skill) => ({
  code: 0, ms: 40, timedOut: false, overBudget: false, stderr: "PRIVATE",
  stdout: skill === "brainstorming" ? '{"additionalContext":"Desk intake handoff (PRIVATE)"}' : "{}",
})

test("a late intake still records both skill events, the failing hook and the search progress around it", async () => {
  const samples = []
  const statuses = [search(10), search(75), search(100), search(100), search(100)]
  await assert.rejects(measureSkillIntake({
    repeat: 2, samples, entries: [entry, entry],
    status: async () => reply(statuses.shift()),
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
      repeat: 1, samples: [], entries: [entry], status: async () => reply(search(100)),
      launch: async () => ({ ...result("other"), stdout }),
    }), error => reason.test(error.message) && !error.message.includes("PRIVATE"))
  }
})

test("the controls require observed progress followed by a stable, fully indexed desk", async () => {
  const samples = []
  const control = (phase, initial, final) => measureSkillIntake({
    repeat: 1, samples, entries: [entry, entry], phase, initial,
    status: async () => reply(final),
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
    repeat, phase, samples, entries: [entry], initial, status: async () => reply(final),
    launch: async (hook, skill) => result(skill),
  })
  await control(1, "reindex", search(4, 1028), search(452, 1028))
  await assert.rejects(control(1, "idle", search(4, 4), search(4, 4)), /pair/u)
  await assert.rejects(control(2, "idle", search(1028, 1028), search(1028, 1028)), /pair/u)
  await assert.rejects(control(3, "reindex", search(4, 1028), null), /progress/u)
  await assert.rejects(control(3, "idle", search(1028, 1028), search(1028, 1028)), /pair/u)
  assert.equal(samples.at(-2).after, null)
})

test("a lost reindex sample keeps the status failure distinct from the hook and cannot count as progress", async () => {
  const client = Object.assign(Object.create(McpSession.prototype), {
    name: "fixture", stderr: "PRIVATE", nextId: 1, pending: new Map(), exitInfo: null,
    child: { stdin: { write() {} } },
  })
  for (const [reason, status] of [
    ["timeout", () => client.call("desk_status", { detail: true }, 1)],
    ["request_error", async () => { throw new Error("PRIVATE did not answer within 2000 ms") }],
    ["protocol_error", async () => ({ isError: true, protocolError: { message: "PRIVATE" } })],
    ["tool_error", async () => ({ isError: true, text: "PRIVATE", json: { search: search(591, 1039) } })],
    ["missing_json", async () => ({ json: null, text: "PRIVATE" })],
    ["missing_search", async () => ({ json: { message: "PRIVATE" } })],
    ["missing_counts", async () => reply({ state: "PRIVATE" })],
    ["missing_state", async () => reply({ sections_ready: 591, sections_total: 1039 })],
    ["inconsistent_search", async () => reply({ ...search(591, 1039), state: "ready" })],
  ]) {
    const samples = []
    await assert.rejects(measureSkillIntake({
      repeat: 2, phase: "reindex", samples, entries: [entry], initial: search(15, 1039), status,
      launch: async (hook, skill) => result(skill),
    }), /progress/u)
    const [sample] = samples
    assert.equal(sample.after, null)
    assert.equal(sample.afterFailure?.reason, reason)
    assert.ok(Number.isFinite(sample.afterFailure.ms) && sample.afterFailure.ms >= 0)
    assert.equal(sample.timedOut, false)
    assert.equal(sample.intake, true)
    assert.doesNotMatch(JSON.stringify(samples), /PRIVATE/u)
  }
})

test("commands that do not match skill still report late exits and timeouts without failing intake", async () => {
  const samples = []
  const task = { ...entry, matcher: "task|read_agent" }
  const shell = { ...entry, matcher: "bash|powershell" }
  await measureSkillIntake({
    repeat: 1, samples, entries: [entry, entry, task, shell], status: async () => reply(search(100)),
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

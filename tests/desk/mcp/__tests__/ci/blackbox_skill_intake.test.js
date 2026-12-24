import assert from "node:assert/strict"
import { test } from "node:test"
import { measureSkillIntake } from "../../../../blackbox/lib/hooks.mjs"

const search = (ready, total = 100) => ({
  state: ready === total ? "ready" : "preparing",
  sections_total: total, sections_ready: ready, message: "PRIVATE",
})
const entry = { command: "PRIVATE", timeoutMs: 5000 }
const result = (skill) => ({
  code: 0, ms: 40, timedOut: false, overBudget: false, stderr: "PRIVATE",
  stdout: skill === "brainstorming" ? '{"additionalContext":"Desk intake handoff (PRIVATE)"}' : "{}",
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

import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { mkTempRoot } from "../_temp_roots.js"
import { actionsProgress } from "../../../../blackbox/lib/progress.mjs"

test("an unfinished black-box check is visible on disk before the tester writes results", async () => {
  const dir = await mkTempRoot("blackbox-progress-")
  const record = actionsProgress({ CI: "true", GITHUB_ACTIONS: "true", RUNNER_OS: "Linux", RUNNER_TEMP: dir })
  const ctx = { host: "claude", repeat: 2, error: "PRIVATE", root: dir }
  record("warm_up")
  record("check_start", ctx, "desk_server.handshake")
  record("check_end", ctx, "desk_server.handshake")
  record("check_start", ctx, "desk_status.ready")
  const text = fs.readFileSync(path.join(dir, "blackbox-progress.jsonl"), "utf8")
  const rows = text.trim().split("\n").map(line => JSON.parse(line))
  assert.deepEqual(rows.map(row => row.stage), ["warm_up", "check_start", "check_end", "check_start"])
  const { at, ...active } = rows.at(-1)
  assert.ok(Number.isFinite(Date.parse(at)))
  assert.deepEqual(active, { stage: "check_start", host: "claude", repeat: 2, check: "desk_status.ready" })
  assert.doesNotMatch(text, /PRIVATE|blackbox-progress-/u)
})

test("Windows progress separates an earlier slow check from the same check interrupted on repeat two", async t => {
  const dir = await mkTempRoot("blackbox-progress-")
  const record = actionsProgress({ CI: "true", GITHUB_ACTIONS: "true", RUNNER_OS: "Windows", RUNNER_TEMP: dir })
  t.mock.timers.enable({ apis: ["Date"] })
  const first = { host: "claude", repeat: 1 }
  record("check_start", first, "desk_status.ready")
  t.mock.timers.tick(300_000)
  record("check_end", first, "desk_status.ready")
  const second = { host: "claude", repeat: 2, error: "PRIVATE", root: dir }
  record("install", second)
  t.mock.timers.tick(1000)
  record("check_start", second, "desk_status.ready")

  const text = fs.readFileSync(path.join(dir, "blackbox-progress.jsonl"), "utf8")
  const rows = text.trim().split("\n").map(line => JSON.parse(line))
  assert.deepEqual(rows.map(row => [row.repeat, row.stage]), [[1, "check_start"], [1, "check_end"], [2, "install"], [2, "check_start"]])
  assert.equal(Date.parse(rows[1].at) - Date.parse(rows[0].at), 300_000)
  assert.equal(Date.parse(rows[3].at) - Date.parse(rows[2].at), 1000)
  assert.equal(rows.at(-1).host, "claude")
  assert.equal(rows.at(-1).check, "desk_status.ready")
  assert.doesNotMatch(text, /PRIVATE|blackbox-progress-/u)
})

test("progress is confined to Linux and Windows Actions and stops at a fixed size", async () => {
  const dir = await mkTempRoot("blackbox-progress-")
  const env = { CI: "true", GITHUB_ACTIONS: "true", RUNNER_OS: "Linux", RUNNER_TEMP: dir }
  for (const change of [{ CI: "" }, { GITHUB_ACTIONS: "" }, { RUNNER_OS: "macOS" }]) {
    actionsProgress({ ...env, ...change })("warm_up")
  }
  assert.deepEqual(fs.readdirSync(dir), [])
  const record = actionsProgress(env)
  record("check_start", { host: "PRIVATE", repeat: "PRIVATE" }, "PRIVATE\n::error::path")
  for (let i = 0; i < 1000; i++) record("check_start", { host: "copilot", repeat: 1 }, "x".repeat(80))
  const file = path.join(dir, "blackbox-progress.jsonl")
  const text = fs.readFileSync(file, "utf8")
  assert.doesNotMatch(text, /PRIVATE/u)
  assert.ok(Buffer.byteLength(text) < 128 * 1024)
  const lines = text.trim().split("\n")
  assert.equal(lines.length, 512)
  assert.equal(JSON.parse(lines.at(-1)).stage, "truncated")
})

test("a write failure gives one safe warning without interrupting checks", async t => {
  const dir = await mkTempRoot("blackbox-progress-")
  const record = actionsProgress({ CI: "true", GITHUB_ACTIONS: "true", RUNNER_OS: "Linux", RUNNER_TEMP: path.join(dir, "PRIVATE") })
  const warn = t.mock.method(console, "warn", () => {})
  record("setup")
  record("warm_up")
  assert.equal(warn.mock.callCount(), 1)
  assert.doesNotMatch(JSON.stringify(warn.mock.calls[0].arguments), /PRIVATE|blackbox-progress-/u)
})

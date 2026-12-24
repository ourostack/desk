import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { mkTempRoot } from "../_temp_roots.js"
import { linuxProgress } from "../../../../blackbox/lib/progress.mjs"

test("an unfinished black-box check is visible on disk before the tester writes results", async () => {
  const dir = await mkTempRoot("blackbox-progress-")
  const record = linuxProgress({ CI: "true", GITHUB_ACTIONS: "true", RUNNER_OS: "Linux", RUNNER_TEMP: dir })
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

test("progress is confined to Linux Actions and stops at a fixed size", async () => {
  const dir = await mkTempRoot("blackbox-progress-")
  const env = { CI: "true", GITHUB_ACTIONS: "true", RUNNER_OS: "Linux", RUNNER_TEMP: dir }
  for (const change of [{ CI: "" }, { GITHUB_ACTIONS: "" }, { RUNNER_OS: "Windows" }]) {
    linuxProgress({ ...env, ...change })("warm_up")
  }
  assert.deepEqual(fs.readdirSync(dir), [])
  const record = linuxProgress(env)
  record("check_start", { host: "PRIVATE", repeat: "PRIVATE" }, "PRIVATE\n::error::path")
  for (let i = 0; i < 1000; i++) record("check_start", { host: "copilot", repeat: 1 }, "x".repeat(80))
  const file = path.join(dir, "blackbox-progress.jsonl")
  const text = fs.readFileSync(file, "utf8")
  assert.doesNotMatch(text, /PRIVATE/u)
  assert.ok(Buffer.byteLength(text) < 128 * 1024)
  assert.equal(JSON.parse(text.trim().split("\n").at(-1)).stage, "truncated")
})

test("a write failure gives one safe warning without interrupting checks", async t => {
  const dir = await mkTempRoot("blackbox-progress-")
  const record = linuxProgress({ CI: "true", GITHUB_ACTIONS: "true", RUNNER_OS: "Linux", RUNNER_TEMP: path.join(dir, "PRIVATE") })
  const warn = t.mock.method(console, "warn", () => {})
  record("setup")
  record("warm_up")
  assert.equal(warn.mock.callCount(), 1)
  assert.doesNotMatch(JSON.stringify(warn.mock.calls[0].arguments), /PRIVATE|blackbox-progress-/u)
})

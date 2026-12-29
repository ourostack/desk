import { test } from "node:test"
import { strict as assert } from "node:assert"
import { execFileSync, spawnSync } from "node:child_process"
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { mkTempRoot } from "../_temp_roots.js"
import { commitWaitingLogs } from "../../../../../plugins/desk/mcp/src/runtime/append-lane.js"
import { checkoutOf, logPlaces, readLogRecords, recordLogEntry } from "../../../../../plugins/desk/mcp/src/runtime/log-entries.js"

const git = (root, ...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", windowsHide: true })

for (const whole of [false, true]) test(`a successful place write is remembered even when another blocks ${whole ? "the whole-log save" : "the log worker"}`, async () => {
  const root = await mkTempRoot("log-place-retention-")
  git(root, "init", "-q", "-b", "main")
  git(root, "config", "user.name", "Test")
  git(root, "config", "user.email", "test@example.invalid")
  git(root, "commit", "-qm", "Start", "--allow-empty")
  const log = path.join(root, "log.md")
  const made = index => ({ name: `.desk-place-log-${String(index).repeat(64)}-33333333-3333-4333-8333-333333333333.json`, text: `{"entry":${index}}\n` })
  for (const index of [1, 2]) {
    const text = `entry ${index}\n`
    assert.ok(recordLogEntry(root, "log.md", [text], { place: made(index), occurrence: 1 }))
    appendFileSync(log, text)
  }
  const second = path.join(root, made(2).name)
  writeFileSync(second, "somebody's draft")
  assert.equal(whole ? logPlaces(root, "log.md", spawnSync) : commitWaitingLogs(root), whole ? null : "stage_failed")
  const first = path.join(root, made(1).name)
  assert.equal(existsSync(first), true)
  const record = readLogRecords(checkoutOf(root)).find(record => record.place.name === made(1).name)
  assert.equal(JSON.parse(readFileSync(record.file, "utf8")).placeWritten, true)
  rmSync(first)
  writeFileSync(second, made(2).text)
  assert.equal(commitWaitingLogs(root), "committed")
  assert.equal(existsSync(first), false, "an intentional deletion is not undone by the other entry's retry")
  assert.equal(git(root, "show", "HEAD:log.md"), "entry 1\nentry 2\n")
  assert.doesNotMatch(git(root, "log", "-p"), /somebody's draft/u)
})

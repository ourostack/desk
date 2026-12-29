import { test } from "node:test"
import { strict as assert } from "node:assert"
import { execFileSync, spawnSync } from "node:child_process"
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { randomUUID } from "node:crypto"
import * as path from "node:path"
import { mkTempRoot } from "../_temp_roots.js"
import { commitWaitingLogs } from "../../../../../plugins/desk/mcp/src/runtime/append-lane.js"
import { checkoutOf, logPlaces, readLogRecords, recordLogEntry } from "../../../../../plugins/desk/mcp/src/runtime/log-entries.js"
import { newPlace, readPlace } from "../../../../../plugins/desk/mcp/src/desk/record-place.js"

const git = (root, ...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", windowsHide: true })

async function fixture() {
  const root = await mkTempRoot("log-place-retention-")
  git(root, "init", "-q", "-b", "main")
  git(root, "config", "user.name", "Test")
  git(root, "config", "user.email", "test@example.invalid")
  git(root, "commit", "-qm", "Start", "--allow-empty")
  return root
}

for (const whole of [false, true]) test(`a successful place write is remembered even when another blocks ${whole ? "the whole-log save" : "the log worker"}`, async () => {
  const root = await fixture()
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

test("a present identity keeps its pending place when a hand save changes the log's heading and links", async () => {
  const root = await fixture()
  const log = path.join(root, "log.md")
  const entry = `\n## 2026-01-02 03:04\n\n<!-- desk-log-id: ${randomUUID()} -->\n\n[Evidence](old.md)\n`
  const writer = { status: "known", session: "a".repeat(64), machine: "b".repeat(64) }
  const place = newPlace(writer, log, "log", { part: entry })
  assert.ok(recordLogEntry(root, "log.md", ["# Original heading\n", entry], { place, occurrence: 1 }))
  const changed = entry.replace("old.md", "updated.md")
  writeFileSync(log, `# Edited heading\n${changed}`)
  git(root, "add", "log.md")
  git(root, "commit", "-qm", "Save revised log by hand")
  const [{ file }] = readLogRecords(checkoutOf(root))
  const record = JSON.parse(readFileSync(file, "utf8"))
  writeFileSync(file, JSON.stringify({ ...record, at: Date.now() - 2 * 24 * 60 * 60_000 }))
  assert.equal(commitWaitingLogs(root), "committed")
  assert.equal(git(root, "show", "HEAD:log.md"), `# Edited heading\n${changed}`)
  assert.equal(readPlace(log, "log", changed).session, writer.session)
  assert.equal(existsSync(file), false)
})

test("a completed log save is not recreated when its writer finishes the companion write late", async () => {
  const root = await fixture()
  const log = path.join(root, "log.md")
  const entry = `\n## 2026-01-02 03:04\n\n<!-- desk-log-id: ${randomUUID()} -->\n\nA ruling.\n`
  const writer = { status: "known", session: "a".repeat(64), machine: "b".repeat(64) }
  const place = newPlace(writer, log, "log", { part: entry })
  const pending = recordLogEntry(root, "log.md", ["# Log\n", entry], { place, occurrence: 1 })
  writeFileSync(log, `# Log\n${entry}`)
  assert.equal(commitWaitingLogs(root), "committed")
  assert.equal(readPlace(log, "log", entry).session, writer.session)
  assert.equal(pending.finished(), true)
  pending.placed()
  assert.deepEqual(readLogRecords(checkoutOf(root)), [])
})

test("an invalid identity in a recovered pending entry cannot restore its companion by matching marker text", async () => {
  const root = await fixture()
  const log = path.join(root, "log.md")
  const entry = `\n## 2026-01-02 03:04\n\n<!-- desk-log-id: ${randomUUID()} -->\n\nA ruling.\n`
  const writer = { status: "known", session: "a".repeat(64), machine: "b".repeat(64) }
  const place = newPlace(writer, log, "log", { part: entry })
  const damaged = entry.replace(/desk-log-id: [^ ]+/u, "desk-log-id: null")
  assert.ok(recordLogEntry(root, "log.md", ["# Log\n", damaged], { place, occurrence: 1 }))
  writeFileSync(log, `# Log\n${damaged}`)
  assert.deepEqual(logPlaces(root, "log.md", spawnSync), [])
  assert.equal(commitWaitingLogs(root), "committed")
  assert.equal(existsSync(path.join(root, place.name)), false)
  assert.equal(readPlace(log, "log", damaged).status, "unknown")
  assert.equal(git(root, "show", "HEAD:log.md"), `# Log\n${damaged}`)
})

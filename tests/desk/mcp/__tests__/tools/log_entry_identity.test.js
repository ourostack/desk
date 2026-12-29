import { test } from "node:test"
import { strict as assert } from "node:assert"
import { execFileSync } from "node:child_process"
import { existsSync, readFileSync, writeFileSync, rmSync } from "node:fs"
import { randomUUID } from "node:crypto"
import * as path from "node:path"
import { mkTempRoot } from "../_temp_roots.js"
import { osEnv } from "../_os_env.js"
import { task_archive, task_create, task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { readPlace as read, chatPlace, ensurePlace, logOccurrence, newPlace, placeNames } from "../../../../../plugins/desk/mcp/src/desk/record-place.js"
import { commitWaitingLogs } from "../../../../../plugins/desk/mcp/src/runtime/append-lane.js"
import { checkoutOf, readLogRecords } from "../../../../../plugins/desk/mcp/src/runtime/log-entries.js"

const card = { track: "travel", slug: "book-flights", title: "Book flights" }
const target = { track: card.track, slug: card.slug }
const git = (root, ...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", windowsHide: true }).trim()
const logEntries = (file) => readFileSync(file, "utf8").replaceAll("\r\n", "\n").split(/(?=\n## \d{4}-\d\d-\d\d \d\d:\d\d\n\n)/u).slice(1)

async function fixture() {
  const deskRoot = await mkTempRoot("log-identity-desk-")
  git(deskRoot, "init", "-q", "-b", "main")
  git(deskRoot, "config", "user.name", "Test")
  git(deskRoot, "config", "user.email", "test@example.invalid")
  git(deskRoot, "commit", "-qm", "Start", "--allow-empty")
  const env = osEnv({ XDG_STATE_HOME: await mkTempRoot("log-identity-state-"), COPILOT_AGENT_SESSION_ID: randomUUID() })
  return { deskRoot, env, schedulePush() {} }
}

for (const blocked of [false, true]) test(`a hand-committed entry keeps its place after a day${blocked ? " behind a staged draft" : " before the first worker start"}`, async () => {
  const options = await fixture()
  const { deskRoot, env } = options
  await task_create({ ...options, input: card })
  const { path: rel } = await task_update({ ...options, input: { ...target, log: "Keep this ruling." } })
  git(deskRoot, "add", rel)
  git(deskRoot, "commit", "-qm", "Log saved by hand")
  const [{ file: receipt, place }] = readLogRecords(checkoutOf(deskRoot))
  const sidecar = path.join(path.dirname(path.join(deskRoot, rel)), place.name)
  if (blocked) {
    writeFileSync(sidecar, "somebody's staged draft")
    git(deskRoot, "add", sidecar)
  }
  const record = JSON.parse(readFileSync(receipt, "utf8"))
  writeFileSync(receipt, JSON.stringify({ ...record, at: Date.now() - 2 * 24 * 60 * 60_000 }))
  if (blocked) {
    for (let attempt = 0; attempt < 2; attempt++) {
      assert.equal(commitWaitingLogs(deskRoot), "stage_failed")
      assert.equal(existsSync(receipt), true)
      assert.equal(git(deskRoot, "show", `:${path.relative(deskRoot, sidecar).split(path.sep).join("/")}`), "somebody's staged draft")
    }
    git(deskRoot, "restore", "--staged", "--", sidecar)
    writeFileSync(sidecar, place.text)
  }
  assert.equal(commitWaitingLogs(deskRoot), "committed")
  assert.equal(existsSync(receipt), false)
  const clone = await mkTempRoot("log-identity-late-copy-")
  git(clone, "clone", "-q", deskRoot, ".")
  const file = path.join(clone, rel)
  assert.equal(read(file, "log", logEntries(file)[0]).session, (await chatPlace(env, deskRoot)).session)
  assert.doesNotMatch(git(clone, "log", "-p"), /staged draft/u)
})

test("removing a written place does not recreate it from a pending record", async () => {
  const options = await fixture()
  const { deskRoot } = options
  await task_create({ ...options, input: card })
  const { path: rel } = await task_update({ ...options, input: { ...target, log: "An intentionally uncredited ruling." } })
  const [{ place }] = readLogRecords(checkoutOf(deskRoot))
  const file = path.join(deskRoot, rel)
  const sidecar = path.join(path.dirname(file), place.name)
  rmSync(sidecar)
  assert.equal(commitWaitingLogs(deskRoot), "committed")
  assert.equal(existsSync(sidecar), false)
  assert.equal(read(file, "log", logEntries(file)[0]).status, "unknown")
})

for (const known of [false, true]) test(`a removed entry's file cannot claim a different link logged by ${known ? "another" : "an unknown"} chat`, async t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2026, 0, 2, 10, 0) })
  const options = await fixture()
  const { deskRoot, env } = options
  await task_create({ ...options, input: card })
  const input = { ...target, log: "[Evidence](first.md)" }
  const { path: rel } = await task_update({ ...options, input })
  const file = path.join(deskRoot, rel)
  const [removed] = logEntries(file)
  const [{ place }] = readLogRecords(checkoutOf(deskRoot))
  writeFileSync(file, readFileSync(file, "utf8").replace(removed, ""))
  const next = known ? { ...env, COPILOT_AGENT_SESSION_ID: randomUUID() } : {}
  await task_update({ ...options, env: next, input: { ...input, log: "[Evidence](second.md)" } })
  const [kept] = logEntries(file)
  assert.notEqual(kept, removed)
  assert.equal(commitWaitingLogs(deskRoot), "committed")
  assert.equal(existsSync(path.join(path.dirname(file), place.name)), true, "the abandoned file remains, but cannot answer for the new entry")
  const writer = read(file, "log", kept)
  assert.equal(writer.status, known ? "known" : "unknown")
  if (known) assert.equal(writer.session, (await chatPlace(next, deskRoot)).session)
  assert.doesNotMatch(git(deskRoot, "show", `HEAD:${rel}`), /first\.md/u)
})

for (const [label, texts] of [
  ["a link after closing an earlier entry's fence", ["```text\nEarlier code", "```\n[Evidence](../../evidence.md)"]],
  ["a definition used only by another entry", ["[proof]: ../../evidence.md", "Read [the evidence][proof]."]],
]) test(`archiving keeps each chat for ${label}`, async () => {
  const options = await fixture()
  const { deskRoot, env } = options
  await task_create({ ...options, input: card })
  const another = { ...env, COPILOT_AGENT_SESSION_ID: randomUUID() }
  const writers = [env, another]
  for (const [i, log] of texts.entries()) await task_update({ ...options, env: writers[i], input: { ...target, log } })
  assert.equal(commitWaitingLogs(deskRoot), "committed")
  await task_update({ ...options, input: { ...target, status: "done", evidence: { kind: "pr", ref: "https://github.com/example/repo/pull/1" } } })
  const result = await task_archive({ ...options, env: { ...env, DESK_PUBLICATION: "deferred" }, input: target })
  assert.ok(["archived", "archive_pending"].includes(result.status), JSON.stringify(result))
  const clone = await mkTempRoot("log-identity-archive-copy-")
  git(clone, "clone", "-q", deskRoot, ".")
  const file = path.join(clone, card.track, "_archive", card.slug, "log.md")
  assert.match(readFileSync(file, "utf8"), /\.\.\/\.\.\/\.\.\/evidence\.md/u, "the whole-log rewrite really changed the link")
  const entries = logEntries(file)
  assert.equal(entries.length, 2)
  for (const [i, entry] of entries.entries()) assert.equal(read(file, "log", entry).session, (await chatPlace(writers[i], deskRoot)).session)
})

test("legacy entries with different link destinations do not share an address or occurrence", async () => {
  const file = path.join(await mkTempRoot("log-legacy-identity-"), "log.md")
  const first = "\n## 2026-01-02 03:04\n\n[Evidence](first.md)\n"
  const second = first.replace("first.md", "second.md")
  const writer = { status: "known", session: "a".repeat(64), machine: "b".repeat(64) }
  writeFileSync(file, first + second)
  assert.ok(ensurePlace(file, newPlace(writer, file, "log", { part: first })))
  assert.equal(logOccurrence(first + second, second), 1)
  assert.equal(read(file, "log", first).session, writer.session)
  writeFileSync(file, second)
  assert.equal(read(file, "log", second).status, "unknown")
})

test("damaged or duplicated entry identities stay unknown, never using a text fallback", async () => {
  const options = await fixture()
  const { deskRoot } = options
  await task_create({ ...options, input: card })
  const { path: rel } = await task_update({ ...options, input: { ...target, log: "A ruling." } })
  assert.equal(commitWaitingLogs(deskRoot), "committed")
  const file = path.join(deskRoot, rel)
  const [entry] = logEntries(file)
  const whole = readFileSync(file, "utf8")
  writeFileSync(file, whole + entry)
  assert.equal(read(file, "log", entry).status, "unknown")
  const damaged = entry.replace(/desk-log-id: [^ ]+/u, "desk-log-id: broken")
  const ambiguous = `${entry}\n<!-- desk-log-id: ${randomUUID()} -->\n`
  const writer = await chatPlace(options.env, deskRoot)
  for (const part of [damaged, ambiguous]) {
    writeFileSync(file, whole.replace(entry, part))
    assert.equal(read(file, "log", part).status, "unknown")
    assert.equal(newPlace(writer, file, "log", { part }), null)
    assert.deepEqual(placeNames(file, "log", part), [])
  }
})

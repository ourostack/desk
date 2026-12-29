import { test } from "node:test"
import { strict as assert } from "node:assert"
import { execFileSync, spawnSync } from "node:child_process"
import fs, { existsSync, readFileSync, writeFileSync, readdirSync, mkdirSync, linkSync, renameSync, rmSync, symlinkSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { randomUUID } from "node:crypto"
import * as path from "node:path"
import { mkTempRoot } from "../_temp_roots.js"
import { osEnv } from "../_os_env.js"
import { task_archive, task_create, task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { prepareCardLog } from "../../../../../plugins/desk/mcp/src/tools/task-log.js"
import { improvement_open } from "../../../../../plugins/desk/mcp/src/tools/improvement.js"
import { moveTask } from "../../../../../plugins/desk/mcp/src/tools/move.js"
import { archiveFrictionEntries, scanOpenFriction } from "../../../../../plugins/desk/mcp/src/desk/friction-rollup.js"
import { track_create } from "../../../../../plugins/desk/mcp/src/tools/track.js"
import { friction_add } from "../../../../../plugins/desk/mcp/src/tools/friction.js"
import { lesson_add } from "../../../../../plugins/desk/mcp/src/tools/lesson.js"
import { readPlace as read, chatPlace } from "../../../../../plugins/desk/mcp/src/desk/record-place.js"
import { commitWaitingLogs } from "../../../../../plugins/desk/mcp/src/runtime/append-lane.js"
import { checkoutOf, otherTextState, readLogRecords } from "../../../../../plugins/desk/mcp/src/runtime/log-entries.js"
import { checkSafetyNet } from "../../../../../plugins/desk/hooks/lib/safety-net.cjs"
import { factoryStateRoot } from "../../../../../plugins/desk/mcp/src/factory/outbox.js"
import { readCards } from "../../../../../plugins/desk/mcp/src/desk/improvement-cards.js"
import { pollSchedules } from "../../../../../plugins/desk/mcp/src/runtime/schedules.js"
import { installSessionTrailerHooks } from "../../../../../plugins/desk/mcp/src/runtime/session-trailer.js"
import { desk_search } from "../../../../../plugins/desk/mcp/src/tools/search.js"

const session = "synthetic:chat@example.invalid/+15550123456"
const card = { track: "travel", slug: "book-flights", title: "Book flights" }
const target = { track: card.track, slug: card.slug }
const git = (root, ...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", windowsHide: true }).trim()
const profile = async (id = session) => osEnv({ XDG_STATE_HOME: await mkTempRoot("place-state-"), COPILOT_AGENT_SESSION_ID: id })
async function fixture() {
  const deskRoot = await mkTempRoot("place-desk-")
  git(deskRoot, "init", "-q", "-b", "main")
  git(deskRoot, "config", "user.name", "Test")
  git(deskRoot, "config", "user.email", "test@example.invalid")
  git(deskRoot, "commit", "-qm", "Start", "--allow-empty")
  return { deskRoot, env: await profile(), schedulePush() {} }
}
const cardFile = (root) => path.join(root, card.track, card.slug, "task.md")
const places = (file) => readdirSync(path.dirname(file)).filter(name => name.startsWith(".desk-place-"))
const logEntries = (file) => readFileSync(file, "utf8").replaceAll("\r\n", "\n").split(/(?=\n## \d{4}-\d\d-\d\d \d\d:\d\d\n\n)/u).slice(1)

test("a_card_made_in_a_chat_belongs_to_that_chat", async t => {
  const options = await fixture()
  assert.equal(installSessionTrailerHooks(options.deskRoot).state, "ok")
  const prior = process.env.COPILOT_AGENT_SESSION_ID
  process.env.COPILOT_AGENT_SESSION_ID = session
  t.after(() => {
    if (prior === undefined) delete process.env.COPILOT_AGENT_SESSION_ID
    else process.env.COPILOT_AGENT_SESSION_ID = prior
  })
  const result = await task_create({ ...options, input: { ...card, body: "Compare return flights." } })
  const clone = await mkTempRoot("place-copy-")
  git(clone, "clone", "-q", options.deskRoot, ".")
  const file = cardFile(clone)
  assert.equal(places(file).length, 1)
  const place = read(file, "task")
  assert.match(place.session, /^[0-9a-f]{64}$/u)
  assert.match(place.machine, /^[0-9a-f]{64}$/u)
  assert.equal(new Date(place.at).toISOString(), place.at)
  assert.doesNotMatch(JSON.stringify(result) + readFileSync(file, "utf8"), new RegExp(place.session))
  assert.doesNotMatch(git(clone, "log", "--all", "-p"), /chat@example|15550123456/u)
  assert.deepEqual((await desk_search({ deskRoot: clone, input: { query: place.session } })).results, [])
  assert.equal((await desk_search({ deskRoot: clone, input: { query: "flights" } })).results[0].path, result.path)
})

test("a_card_from_before_says_unknown", async () => {
  const options = await fixture()
  const file = cardFile(options.deskRoot)
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, "---\ntitle: Flights\nstatus: drafting\n---\n\nChild session: invented\n")
  await task_update({ ...options, input: { track: card.track, slug: card.slug, note: "Later work" } })
  assert.deepEqual(read(file, "task"), { status: "unknown" })
  assert.deepEqual(places(file), [])
})

test("an_older_desk_keeps_the_place", async () => {
  const options = await fixture()
  await task_create({ ...options, input: card })
  const file = cardFile(options.deskRoot)
  assert.equal(places(file).length, 1)
  const before = read(file, "task")
  writeFileSync(file, "---\ntitle: Changed\nstatus: drafting\n---\n\nA complete rewrite.\n")
  git(options.deskRoot, "commit", "-qam", "Older writer")
  assert.equal(before.status, "known")
  assert.deepEqual(read(file, "task"), before)
})

const handoff = (options, parent, child, { schedule, resultType = "success" } = {}) => checkSafetyNet({
  toolName: "create_session", sessionId: parent, cwd: options.deskRoot,
  toolArgs: JSON.stringify({ schedule, kickoff: { prompt: "Not record metadata" } }),
  toolResult: { resultType, textResultForLlm: JSON.stringify({ session_id: child, project_session_id: randomUUID() }) },
}, { env: { ...options.env, COPILOT_HOME: options.env.XDG_STATE_HOME, COPILOT_AGENT_SESSION_ID: parent } })

test("a child and a scheduled grandchild keep their originating chat across a restart", async () => {
  const options = await fixture()
  const [parent, child, scheduled] = [randomUUID(), randomUUID(), randomUUID()]
  options.env.COPILOT_AGENT_SESSION_ID = parent
  await task_create({ ...options, input: card })
  const original = read(cardFile(options.deskRoot), "task")
  await handoff(options, parent, child)
  await handoff(options, child, scheduled, { schedule: { interval: "once" } })
  const folder = await mkTempRoot("place-schedule-")
  const paths = { config: path.join(folder, "schedules.json"), state: path.join(folder, "schedules-state.json") }
  writeFileSync(paths.config, JSON.stringify({ schedules: [{ session: scheduled, prompt: "Not record metadata", everyMinutes: 1 }] }))
  const poll = now => pollSchedules({ paths, now, clock: () => now, ackCommand: ["node", "drains.js"] })
  const now = Date.now()
  await poll(now)
  const [wake] = (await poll(now + 60_000)).wakes
  for (const id of [child, wake.session]) {
    const env = { ...options.env, COPILOT_AGENT_SESSION_ID: id }
    const result = await friction_add({ ...options, env, input: { body: id === child ? "Lost the list" : "Lost the page" } })
    const origin = read(path.join(options.deskRoot, result.path), "friction")
    assert.equal(origin.session, original.session)
    assert.equal(origin.machine, original.machine)
  }
  const state = path.join(options.env.XDG_STATE_HOME, "ouroboros-skills", "desk", "places")
  const saved = readdirSync(state).map(name => name + readFileSync(path.join(state, name), "utf8")).join("") + git(options.deskRoot, "log", "--all", "-p")
  for (const text of [parent, child, scheduled, "Not record metadata"]) assert.ok(!saved.includes(text))
  await handoff(options, randomUUID(), child)
  assert.deepEqual(await chatPlace({ ...options.env, COPILOT_AGENT_SESSION_ID: scheduled }, options.deskRoot), { status: "unknown" })
})

test("failed handoffs cannot reassign a chat; cycles, conflicting hosts and unsafe state stay unknown", async () => {
  const options = await fixture()
  const { deskRoot, env } = options
  const parent = randomUUID()
  const child = randomUUID()
  env.COPILOT_AGENT_SESSION_ID = child
  const direct = await chatPlace(env, deskRoot)
  await handoff(options, parent, child, { resultType: "failure" })
  assert.deepEqual(await chatPlace(env, deskRoot), direct)
  const refused = { ...options, env: { ...env, XDG_STATE_HOME: deskRoot } }
  assert.deepEqual(await handoff(refused, parent, child), {})
  assert.equal(git(deskRoot, "status", "--porcelain"), "")
  await handoff(options, parent, child)
  await handoff(options, child, parent)
  for (const extra of [{}, { CLAUDE_CODE_SESSION_ID: parent }, { DESK_HOSTED: "1" }, { COPILOT_AGENT_SESSION_ID: "" }, { XDG_STATE_HOME: deskRoot }]) {
    assert.deepEqual(await chatPlace({ ...env, ...extra }, deskRoot), { status: "unknown" })
  }
  assert.equal(git(deskRoot, "status", "--porcelain"), "")
})

test("a dedicated automation session inherits its creator without an earlier create_session", async () => {
  const { deskRoot, env } = await fixture()
  const parent = randomUUID()
  const child = randomUUID()
  env.COPILOT_AGENT_SESSION_ID = parent
  const creator = await chatPlace(env, deskRoot)
  const save = async (sessionId, target) => checkSafetyNet({
    toolName: "save_session_automation", sessionId: parent, cwd: deskRoot,
    toolArgs: JSON.stringify({ interval: "once" }),
    toolResult: { resultType: "success", textResultForLlm: JSON.stringify({
      sessionId, automation: { sessionId: target, id: randomUUID(), interval: "once", nextRunAt: new Date(Date.now() + 60000).toISOString() },
    }) },
  }, { env: { ...env, COPILOT_HOME: env.XDG_STATE_HOME } })
  const worker = { ...env, COPILOT_AGENT_SESSION_ID: child }
  await save(parent, child)
  assert.notEqual((await chatPlace(worker, deskRoot)).session, creator.session)
  await save(child, child)
  await task_create({ deskRoot, env: worker, input: card, schedulePush() {} })
  assert.equal(read(cardFile(deskRoot), "task").session, creator.session)
})

test("changing a private parent link or damaging the key never invents a chat", async () => {
  const options = await fixture()
  const { env, deskRoot } = options
  const child = randomUUID()
  await handoff(options, randomUUID(), child)
  env.COPILOT_AGENT_SESSION_ID = child
  const folder = path.join(env.XDG_STATE_HOME, "ouroboros-skills", "desk", "places")
  const link = path.join(folder, readdirSync(folder).find(name => name.endsWith(".parent")))
  writeFileSync(link, `${"a".repeat(64)}:${"b".repeat(64)}`)
  assert.equal((await chatPlace(env, deskRoot)).status, "unknown")
  writeFileSync(path.join(folder, "key"), "damaged")
  await task_create({ ...options, input: card })
  assert.equal(read(cardFile(deskRoot), "task").status, "unknown")
  assert.equal(readFileSync(path.join(folder, "key"), "utf8"), "damaged")
})

test("each entry has its own place, including repeated text, without a worker adopting unrelated files", async () => {
  const options = await fixture()
  const { deskRoot, env } = options
  await task_create({ ...options, input: card })
  const dir = path.dirname(cardFile(deskRoot))
  const log = path.join(dir, "log.md")
  const update = { track: card.track, slug: card.slug, log: "Keep the list." }
  await task_update({ ...options, input: update })
  const first = readFileSync(log, "utf8")
  const entry = first.slice(first.indexOf("\n## "))
  const another = { ...env, COPILOT_AGENT_SESSION_ID: "second-chat" }
  await task_update({ ...options, env: another, input: { ...update, note: "Done" } })
  const second = readFileSync(log, "utf8").slice(first.length)
  const foreign = `.desk-place-log-${"1".repeat(64)}-${randomUUID()}.json`
  writeFileSync(path.join(dir, foreign), "held draft")
  assert.equal(commitWaitingLogs(deskRoot), "committed")
  assert.equal(git(deskRoot, "status", "--porcelain"), `?? travel/book-flights/${foreign}`)
  const copy = await mkTempRoot("place-logs-")
  git(copy, "clone", "-q", deskRoot, ".")
  const copiedLog = path.join(path.dirname(cardFile(copy)), "log.md")
  assert.equal(read(copiedLog, "log", entry).session, read(cardFile(copy), "task").session)
  assert.equal(read(copiedLog, "log", second, entry === second ? 2 : 1).session, (await chatPlace(another, deskRoot)).session)
  assert.equal(read(copiedLog, "log", "Keep the list.").status, "unknown")
  assert.equal(readFileSync(copiedLog, "utf8").replaceAll("\r\n", "\n"), first + second)
  assert.doesNotMatch(git(copy, "log", "--all", "-p"), /second-chat|held draft/u)
})

test("a deferred log and a track take their places through local commits", async () => {
  const options = await fixture()
  const { deskRoot, env } = options
  env.DESK_PUBLICATION = "deferred"
  const track = await track_create({ ...options, input: { slug: "travel", title: "Travel" } })
  await task_create({ ...options, input: card })
  const logged = await task_update({ ...options, input: { track: card.track, slug: card.slug, log: "Reservation" } })
  assert.equal(logged.commit, "committed")
  const file = path.join(deskRoot, logged.path)
  const text = readFileSync(file, "utf8")
  const entry = text.slice(text.indexOf("\n## "))
  assert.equal(read(file, "log", entry).session, read(path.join(deskRoot, track.path), "track").session)
  assert.equal(git(deskRoot, "status", "--porcelain"), "")
})

test("a non-Git desk keeps its place locally without a queue", async () => {
  const deskRoot = await mkTempRoot("place-local-")
  const env = await profile()
  await task_create({ deskRoot, env, input: card })
  const { path: rel } = await task_update({ deskRoot, env, input: { track: card.track, slug: card.slug, log: "First note" } })
  const file = path.join(deskRoot, rel)
  const text = readFileSync(file, "utf8")
  assert.equal(read(file, "log", text.slice(text.indexOf("\n## "))).session, read(cardFile(deskRoot), "task").session)
  assert.equal(places(file).length, 2)
  await moveTask({ deskRoot, env, input: { track: card.track, slug: card.slug, to_slug: "book-trains" } })
  assert.equal(places(path.join(deskRoot, card.track, "book-trains", "log.md")).length, 2)
})

test("identical appends prepared against the same absent log keep both writers in order", async () => {
  const options = await fixture()
  const { deskRoot, env } = options
  await task_create({ ...options, input: card })
  const another = { ...env, COPILOT_AGENT_SESSION_ID: randomUUID() }
  const prepare = env => prepareCardLog({ ...options, ...card, env, person: null, admission: null, spawnGit: spawnSync, text: "Same entry", now: new Date(2026, 0, 2, 10, 0) })
  const [first, second] = await Promise.all([prepare(env), prepare(another)])
  first()
  second()
  const file = path.join(path.dirname(cardFile(deskRoot)), "log.md")
  const entries = logEntries(file)
  assert.equal(entries.length, 2)
  entries.forEach(entry => assert.ok(entry.endsWith("\n\nSame entry\n")))
  assert.notEqual(entries[0], entries[1], "each append carries its own identity")
  assert.equal(read(file, "log", entries[0]).session, (await chatPlace(env, deskRoot)).session)
  assert.equal(read(file, "log", entries[1]).session, (await chatPlace(another, deskRoot)).session)
  assert.equal(commitWaitingLogs(deskRoot), "committed")
  assert.equal(git(deskRoot, "status", "--porcelain"), "")
})

function killLogWriter(options, point, task = card) {
  const { deskRoot, env } = options
  const file = path.join(deskRoot, task.track, task.slug, "log.md")
  const entered = path.join(env.XDG_STATE_HOME, "entered")
  const module = new URL("../../../../../plugins/desk/mcp/src/tools/task-log.js", import.meta.url)
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import fs from "node:fs"
    import { syncBuiltinESMExports } from "node:module"
    import { spawnSync } from "node:child_process"
    import { prepareCardLog } from ${JSON.stringify(module.href)}
    const append = await prepareCardLog({ deskRoot: ${JSON.stringify(deskRoot)}, ...${JSON.stringify(task)},
      env: process.env, person: null, admission: null, spawnGit: spawnSync, schedulePush() {}, text: "Same entry", now: new Date(2026, 0, 2, 10, 0) })
    const write = fs.writeFileSync
    fs.writeFileSync = (target, ...args) => {
      const log = ${JSON.stringify(file)}
      const point = ${JSON.stringify(point)}
      const place = typeof target === "string" && target.startsWith(${JSON.stringify(path.join(path.dirname(file), ".desk-place-log-"))})
      if (point.endsWith("place") ? place : target === log) {
        if (point.startsWith("after")) write(target, ...args)
        write(${JSON.stringify(entered)}, "writing")
        process.kill(process.pid, "SIGKILL")
      }
      return write(target, ...args)
    }
    syncBuiltinESMExports()
    append()
  `], { env: { ...process.env, ...env }, windowsHide: true, timeout: 30_000 })
  assert.equal(readFileSync(entered, "utf8"), "writing")
  assert.notEqual(child.status, 0)
  return file
}

for (const afterWrite of [false, true]) for (const known of [false, true]) test(`a writer killed ${afterWrite ? "after" : "before"} writing the entry cannot block or claim a later append by ${known ? "another" : "an unknown"} chat`, async () => {
  const options = await fixture()
  const { deskRoot, env } = options
  await task_create({ ...options, input: card })
  const file = killLogWriter(options, afterWrite ? "after-entry" : "before-entry")
  const next = known ? { ...env, COPILOT_AGENT_SESSION_ID: randomUUID() } : {}
  const append = await prepareCardLog({ ...options, ...card, env: next, person: null, admission: null, spawnGit: spawnSync, text: "Same entry", now: new Date(2026, 0, 2, 10, 0) })
  append()
  const entries = logEntries(file)
  assert.equal(entries.length, afterWrite ? 2 : 1)
  assert.equal(commitWaitingLogs(deskRoot), "committed")
  const [killed, later] = [await chatPlace(env, deskRoot), await chatPlace(next, deskRoot)]
  const writers = afterWrite ? [killed, later] : [later]
  writers.forEach((writer, index) => assert.equal(read(file, "log", entries[index]).session, writer.session))
  assert.equal(git(deskRoot, "ls-tree", "-r", "--name-only", "HEAD").split("\n").filter(name => name.includes(".desk-place-log-")).length, writers.filter(writer => writer.status === "known").length)
  assert.equal(git(deskRoot, "status", "--porcelain"), "")
})

for (const point of ["before-place", "after-place"]) test(`the worker saves the origin and the card can move after a crash ${point}`, async () => {
  const options = await fixture()
  const { deskRoot, env } = options
  await task_create({ ...options, input: card })
  const file = killLogWriter(options, point)
  const [entry] = logEntries(file)
  assert.ok(readFileSync(file, "utf8").endsWith(entry))
  assert.equal(places(file).filter(name => name.startsWith(".desk-place-log-")).length, point === "after-place" ? 1 : 0)
  assert.equal(commitWaitingLogs(deskRoot), "committed")
  const writer = await chatPlace(env, deskRoot)
  assert.equal(read(file, "log", entry).session, writer.session)
  assert.equal(git(deskRoot, "status", "--porcelain"), "")
  const moved = await moveTask({ ...options, input: { track: card.track, slug: card.slug, to_slug: "tickets" } })
  const copy = await mkTempRoot("place-moved-")
  git(copy, "clone", "-q", deskRoot, ".")
  assert.equal(read(path.join(copy, moved.to, "log.md"), "log", entry).session, writer.session)
})

test("the worker never replaces another writer's file where a killed writer's place should be", async () => {
  const options = await fixture()
  const { deskRoot } = options
  await task_create({ ...options, input: card })
  const file = killLogWriter(options, "before-place")
  const [{ place }] = readLogRecords(checkoutOf(deskRoot))
  const target = path.join(path.dirname(file), place.name)
  writeFileSync(target, "another writer", { flag: "wx" })
  assert.equal(commitWaitingLogs(deskRoot), "stage_failed")
  assert.equal(readFileSync(target, "utf8"), "another writer")
  assert.doesNotMatch(git(deskRoot, "log", "--all", "-p"), /another writer|Same entry/u)
})

test("an entry somebody committed by hand still gets its place", async () => {
  const options = await fixture()
  const { deskRoot, env } = options
  await task_create({ ...options, input: card })
  const { path: rel } = await task_update({ ...options, input: { track: card.track, slug: card.slug, log: "First" } })
  git(deskRoot, "add", rel)
  git(deskRoot, "commit", "-qm", "By hand")
  assert.equal(commitWaitingLogs(deskRoot), "committed")
  assert.equal(git(deskRoot, "status", "--porcelain"), "")
  const text = readFileSync(path.join(deskRoot, rel), "utf8")
  assert.equal(read(path.join(deskRoot, rel), "log", text.slice(text.indexOf("\n## "))).session, (await chatPlace(env, deskRoot)).session)
})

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
    writeFileSync(sidecar, place.text)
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
  }
  assert.equal(commitWaitingLogs(deskRoot), "committed")
  assert.equal(existsSync(receipt), false)
  const clone = await mkTempRoot("place-late-copy-")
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
  const result = await task_archive({ ...options, env: { ...env, DESK_PUBLICATION: "deferred" }, input: { track: card.track, slug: card.slug } })
  assert.ok(["archived", "archive_pending"].includes(result.status), JSON.stringify(result))
  const clone = await mkTempRoot("place-archive-copy-")
  git(clone, "clone", "-q", deskRoot, ".")
  const file = path.join(clone, card.track, "_archive", card.slug, "log.md")
  assert.match(readFileSync(file, "utf8"), /\.\.\/\.\.\/\.\.\/evidence\.md/u, "the whole-log rewrite really changed the link")
  const entries = logEntries(file)
  assert.equal(entries.length, 2)
  for (const [i, entry] of entries.entries()) assert.equal(read(file, "log", entry).session, (await chatPlace(writers[i], deskRoot)).session)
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
  writeFileSync(file, whole.replace(entry, damaged))
  assert.equal(read(file, "log", damaged).status, "unknown")
})

test("a failed append leaves no evidence for another chat's identical entry", async t => {
  const options = await fixture()
  const { deskRoot, env } = options
  await task_create({ ...options, input: card })
  const prepare = env => prepareCardLog({ ...options, ...card, env, person: null, admission: null, spawnGit: spawnSync, text: "Same entry", now: new Date(2026, 0, 2, 10, 0) })
  const file = path.join(path.dirname(cardFile(deskRoot)), "log.md")
  writeFileSync(file, "# Log\n")
  const first = await prepare(env)
  const failure = t.mock.method(fs, "appendFileSync", () => { throw Object.assign(new Error("disk full"), { code: "ENOSPC" }) })
  syncBuiltinESMExports()
  try {
    assert.throws(first, { code: "ENOSPC" })
  } finally {
    failure.mock.restore()
    syncBuiltinESMExports()
  }
  assert.equal(places(file).filter(name => name.startsWith(".desk-place-log-")).length, 0)
  const other = { ...env, COPILOT_AGENT_SESSION_ID: randomUUID() }
  const second = await prepare(other)
  second()
  assert.equal(commitWaitingLogs(deskRoot), "committed")
  assert.equal(read(file, "log", logEntries(file)[0]).session, (await chatPlace(other, deskRoot)).session)
  assert.equal(git(deskRoot, "status", "--porcelain"), "M travel/book-flights/log.md", "only the heading Desk did not write stays uncommitted")
})

test("log publication from another branch carries the entry's writer to main", async () => {
  const options = await fixture()
  const { deskRoot, env } = options
  await task_create({ ...options, input: card })
  const origin = await mkTempRoot("place-origin-")
  git(origin, "init", "--bare", "-q", "-b", "main")
  git(deskRoot, "remote", "add", "origin", origin)
  git(deskRoot, "push", "-q", "-u", "origin", "main")
  git(deskRoot, "remote", "set-head", "origin", "main")
  const worktree = await mkTempRoot("place-tree-")
  git(deskRoot, "worktree", "add", "-qb", "feature", worktree, "origin/main")
  await task_update({ ...options, deskRoot: worktree, input: { track: card.track, slug: card.slug, log: "Keep the date." } })
  assert.equal(commitWaitingLogs(worktree), "committed")
  const copy = await mkTempRoot("place-main-")
  git(copy, "clone", "-q", origin, ".")
  const file = path.join(path.dirname(cardFile(copy)), "log.md")
  const text = readFileSync(file, "utf8")
  assert.equal(read(file, "log", text.slice(text.indexOf("\n## "))).session, (await chatPlace(env, deskRoot)).session)
})

test("an entry committed by hand on a branch keeps its place until that branch is published", async () => {
  const options = await fixture()
  const { deskRoot, env } = options
  await task_create({ ...options, input: card })
  const origin = await mkTempRoot("place-origin-")
  git(origin, "init", "--bare", "-q", "-b", "main")
  git(deskRoot, "remote", "add", "origin", origin)
  git(deskRoot, "push", "-q", "-u", "origin", "main")
  git(deskRoot, "remote", "set-head", "origin", "main")
  const worktree = await mkTempRoot("place-tree-")
  git(deskRoot, "worktree", "add", "-qb", "feature", worktree, "origin/main")
  const { path: rel } = await task_update({ ...options, deskRoot: worktree, input: { track: card.track, slug: card.slug, log: "Keep the date." } })
  git(worktree, "add", rel)
  git(worktree, "commit", "-qm", "By hand")
  const [{ file: record }] = readLogRecords(checkoutOf(worktree))
  const kept = JSON.parse(readFileSync(record, "utf8"))
  const age = (days) => writeFileSync(record, JSON.stringify({ ...kept, at: Date.now() - days * 24 * 60 * 60_000 }))
  age(31)
  assert.equal(commitWaitingLogs(worktree), "empty")
  assert.equal(existsSync(record), true, "an entry still on its branch keeps its pending place")
  age(2)
  assert.equal(commitWaitingLogs(worktree), "empty")
  git(worktree, "push", "-q", "origin", "feature:main")
  git(worktree, "fetch", "-q", "origin")
  assert.equal(commitWaitingLogs(worktree), "committed")
  const copy = await mkTempRoot("place-main-")
  git(copy, "clone", "-q", origin, ".")
  const file = path.join(path.dirname(cardFile(copy)), "log.md")
  const text = readFileSync(file, "utf8")
  assert.equal(read(file, "log", text.slice(text.indexOf("\n## "))).session, (await chatPlace(env, deskRoot)).session)
})

test("the worker refuses a replaced companion rather than committing someone else's words", async () => {
  const options = await fixture()
  const { deskRoot } = options
  await task_create({ ...options, input: card })
  await task_update({ ...options, input: { track: card.track, slug: card.slug, log: "Keep the date." } })
  const name = places(cardFile(deskRoot)).find(item => item.startsWith(".desk-place-log-"))
  const file = path.join(path.dirname(cardFile(deskRoot)), name)
  writeFileSync(file, "private draft")
  assert.equal(commitWaitingLogs(deskRoot), "stage_failed")
  assert.doesNotMatch(git(deskRoot, "log", "--all", "-p"), /private draft/u)
  assert.doesNotMatch(git(deskRoot, "diff", "--cached"), /private draft/u)
  linkSync(file, path.join(deskRoot, "linked"))
  assert.equal(commitWaitingLogs(deskRoot), "stage_failed")
})

test("a log waits with its place when Git cannot store the place yet", async () => {
  const options = await fixture()
  const { deskRoot } = options
  await task_create({ ...options, input: card })
  await task_update({ ...options, input: { track: card.track, slug: card.slug, log: "Window seat" } })
  const full = (cmd, args, opts) => args.includes("hash-object") && args.some(arg => arg.includes(".desk-place-log-")) ? { status: 128, stdout: "" } : spawnSync(cmd, args, opts)
  assert.equal(commitWaitingLogs(deskRoot, full), "stage_failed")
  assert.doesNotMatch(git(deskRoot, "log", "-p"), /Window seat/u)
  assert.equal(commitWaitingLogs(deskRoot), "committed")
  assert.equal(git(deskRoot, "status", "--porcelain"), "")
})

test("a deferred log waits rather than committing a place somebody changed", async () => {
  const options = await fixture()
  const { deskRoot, env } = options
  await task_create({ ...options, input: card })
  const key = { track: card.track, slug: card.slug }
  const { path: rel } = await task_update({ ...options, input: { ...key, log: "First" } })
  git(deskRoot, "add", rel)
  git(deskRoot, "commit", "-qm", "By hand")
  const file = path.join(deskRoot, rel)
  writeFileSync(path.join(path.dirname(file), places(file).find(name => name.startsWith(".desk-place-log-"))), "private draft")
  const logged = await task_update({ ...options, env: { ...env, DESK_PUBLICATION: "deferred" }, input: { ...key, log: "Second" } })
  assert.notEqual(logged.commit, "committed")
  assert.match(readFileSync(file, "utf8"), /Second/u)
  assert.doesNotMatch(git(deskRoot, "log", "--all", "-p"), /Second|private draft/u)
})

test("an ignored origin holds its log until both can be saved", async () => {
  const options = await fixture()
  const { deskRoot } = options
  await task_create({ ...options, input: card })
  const ignore = path.join(deskRoot, ".git", "info", "exclude")
  writeFileSync(ignore, ".desk-place-log-*.json\n")
  await task_update({ ...options, input: { track: card.track, slug: card.slug, log: "Unpublished" } })
  assert.equal(commitWaitingLogs(deskRoot), "stage_failed")
  assert.doesNotMatch(git(deskRoot, "log", "-p"), /Unpublished/u)
  writeFileSync(ignore, "")
  assert.equal(commitWaitingLogs(deskRoot), "committed")
  assert.equal(git(deskRoot, "status", "--porcelain"), "")
})

test("personal and Desk lessons, the friction note and its improvement card retain the writer, never a retry", async () => {
  const options = await fixture()
  const { deskRoot, env } = options
  const writer = await chatPlace(env, deskRoot)
  const lesson = { scope: "personal", topic: "Save often", body: "Keep the first draft." }
  const first = await lesson_add({ ...options, input: lesson })
  const shelf = path.join(deskRoot, first.path)
  const line = readFileSync(shelf, "utf8").split(/\r?\n/u).find(line => line.startsWith("- **"))
  assert.equal(read(shelf, "lesson", line).session, writer.session)
  assert.equal(await factoryStateRoot(env, { create: false }), null)
  await factoryStateRoot(env)
  const rule = { scope: "desk", topic: "Keep the date", body: "Use the date on the receipt.", owner: "tool:task_update" }
  const desk = await lesson_add({ ...options, input: rule })
  assert.equal(read(path.join(deskRoot, desk.path), "lesson").session, writer.session)
  const improvement = path.join(deskRoot, desk.improvement_path)
  assert.equal(read(improvement, "improvement").session, writer.session)
  assert.equal((await readCards({ deskRoot, personPrefix: "", limit: 1 })).truncated, false)
  const other = { ...env, COPILOT_AGENT_SESSION_ID: "retry" }
  await lesson_add({ ...options, env: other, input: lesson })
  await lesson_add({ ...options, env: other, input: rule })
  assert.equal(read(shelf, "lesson", line).session, writer.session)
  assert.equal(read(improvement, "improvement").session, writer.session)
  assert.equal(git(deskRoot, "status", "--porcelain"), "")
})

test("a lesson already on the shelf clears its older copy without a second place", async () => {
  const options = await fixture()
  const { deskRoot } = options
  const input = { scope: "personal", topic: "Save often", body: "Keep the first draft." }
  const shelf = path.join(deskRoot, (await lesson_add({ ...options, input })).path)
  const line = readFileSync(shelf, "utf8").split(/\r?\n/u).find(text => text.startsWith("- **"))
  const agents = path.join(path.dirname(shelf), "AGENTS.md")
  writeFileSync(agents, `# Rules\n\n## Lessons\n\n${line.replace("first draft", "second draft")}\n`)
  git(deskRoot, "add", ".")
  git(deskRoot, "commit", "-qm", "Older lesson")
  const before = places(shelf)
  await lesson_add({ ...options, input })
  assert.doesNotMatch(readFileSync(agents, "utf8"), /second draft/u)
  assert.deepEqual(places(shelf), before)
  assert.equal(git(deskRoot, "status", "--porcelain"), "")
})

test("identical notes written on two machines sync as independent records, not competing versions of one origin", async () => {
  const left = await fixture()
  const right = await fixture()
  git(right.deskRoot, "fetch", "-q", left.deskRoot, "main")
  git(right.deskRoot, "switch", "-qc", "other", "FETCH_HEAD")
  const [a, b] = await Promise.all([left, right].map(options => friction_add({ ...options, input: { body: "Same words." } })))
  assert.equal(a.path, b.path)
  const first = path.join(left.deskRoot, a.path)
  const second = path.join(right.deskRoot, b.path)
  assert.notEqual(read(first, "friction").machine, read(second, "friction").machine)
  assert.notEqual(places(first)[0], places(second)[0])
  git(left.deskRoot, "fetch", "-q", right.deskRoot, "other")
  git(left.deskRoot, "merge", "-q", "--no-edit", "FETCH_HEAD")
  assert.equal(places(first).length, 2)
  assert.equal(read(first, "friction").status, "unknown")
  assert.equal(git(left.deskRoot, "status", "--porcelain"), "")
})

test("a failed improvement commit retries the original place without adopting a foreign file", async () => {
  const options = await fixture()
  const { deskRoot, env } = options
  const writer = await chatPlace(env, deskRoot)
  const input = { source: "andon", id: "ourostack/factory#1" }
  const refused = (cmd, args, opts) => args.includes("add") ? { status: 1, stderr: "refused" } : spawnSync(cmd, args, opts)
  const first = await improvement_open({ ...options, input, spawnGit: refused })
  assert.equal(first.commit, "stage_failed")
  const folder = path.join(deskRoot, "_meta", "improvement")
  const file = path.join(folder, first.file_name)
  const own = path.join(folder, places(file)[0])
  const original = readFileSync(own)
  const foreign = places(file)[0].replace(/[0-9a-f-]{36}\.json$/u, `${randomUUID()}.json`)
  writeFileSync(path.join(folder, foreign), "someone else's draft")
  writeFileSync(own, "not the original place")
  const changed = await improvement_open({ ...options, input, spawnGit: refused })
  assert.equal(changed.left_alone, 2)
  writeFileSync(own, original)
  const retry = await improvement_open({ ...options, input, env: { ...env, COPILOT_AGENT_SESSION_ID: randomUUID() } })
  assert.equal(retry.result, "duplicate")
  assert.equal(git(deskRoot, "status", "--porcelain"), `?? _meta/improvement/${foreign}`)
  const copy = await mkTempRoot("place-improvement-")
  git(copy, "clone", "-q", deskRoot, ".")
  assert.equal(read(path.join(copy, "_meta", "improvement", first.file_name), "improvement").session, writer.session)
})

test("a linked pending folder is refused, so nothing is pinned outside the checkout", async () => {
  const options = await fixture()
  const { deskRoot } = options
  await improvement_open({ ...options, input: { source: "andon", id: "ourostack/factory#1" } })
  const gitDir = path.join(deskRoot, ".git")
  const queue = path.join(gitDir, readdirSync(gitDir).find(name => name.startsWith("desk-pending-places-")))
  const outside = path.join(await mkTempRoot("place-outside-"), "queue")
  renameSync(queue, outside)
  symlinkSync(outside, queue, "junction")
  const before = readdirSync(outside)
  await assert.rejects(improvement_open({ ...options, input: { source: "andon", id: "ourostack/factory#2" } }), { code: "desk_place_queue_unsafe" })
  assert.deepEqual(readdirSync(outside), before)
})

test("a merged task retains its original place when its card becomes merged-task.md", async () => {
  const options = await fixture()
  const { deskRoot } = options
  await task_create({ ...options, input: card })
  const before = read(cardFile(deskRoot), "task")
  await task_create({ ...options, input: { ...card, slug: "keeper" } })
  const result = await moveTask({ ...options, input: { track: card.track, slug: card.slug, into_task: "keeper" } })
  assert.deepEqual(read(path.join(deskRoot, result.to, "merged-task.md"), "task"), before)
})

test("archiving a friction note and a Desk lesson carries the places without indexing them", async () => {
  const options = await fixture()
  const { deskRoot, env } = options
  const writer = await chatPlace(env, deskRoot)
  const note = await friction_add({ ...options, input: { body: "A long wait" } })
  const rule = await lesson_add({ ...options, input: { scope: "desk", topic: "Arrival", body: "Name a time.", owner: "tool:task_update" } })
  const { entries } = await scanOpenFriction({ deskRoot, personPrefix: "" })
  const indexed = []
  const result = await archiveFrictionEntries({ ...options, targets: entries, statusTextFor: () => "landed", search: { noteChange: file => indexed.push(file) } })
  assert.equal(result.commit, "committed")
  assert.equal(result.archived_count, 2)
  for (const [saved, kind] of [[note, "friction"], [rule, "lesson"]]) {
    const file = path.join(deskRoot, saved.path.replace("_friction/", "_friction/_archive/"))
    assert.equal(read(file, kind).session, writer.session)
  }
  assert.ok(indexed.every(name => name.endsWith(".md")))
  assert.equal(git(deskRoot, "status", "--porcelain"), "")
})

test("friction archive refuses an occupied place rather than replacing it", async () => {
  const options = await fixture()
  const { deskRoot } = options
  const note = await friction_add({ ...options, input: { body: "A long wait" } })
  const file = path.join(deskRoot, note.path)
  const dest = path.join(path.dirname(file), "_archive")
  mkdirSync(dest)
  const collision = path.join(dest, places(file)[0])
  writeFileSync(collision, "held elsewhere")
  const { entries } = await scanOpenFriction({ deskRoot, personPrefix: "" })
  const result = await archiveFrictionEntries({ ...options, targets: entries, statusTextFor: () => "landed" })
  assert.equal(result.status, "refused")
  assert.equal(readFileSync(collision, "utf8"), "held elsewhere")
  assert.equal(read(file, "friction").status, "known")
})

test("a future, damaged or linked place never becomes evidence for a chat", async () => {
  const options = await fixture()
  await task_create({ ...options, input: card })
  const file = cardFile(options.deskRoot)
  const sidecar = path.join(path.dirname(file), places(file)[0])
  const text = readFileSync(sidecar, "utf8")
  for (const bad of [text.replace('"version":1', '"version":2'), text.replace('"session":"', '"session":"invented'), "bad"]) {
    writeFileSync(sidecar, bad)
    assert.equal(read(file, "task").status, "unknown")
  }
  writeFileSync(sidecar, text)
  linkSync(sidecar, path.join(options.deskRoot, "link"))
  assert.equal(read(file, "task").status, "unknown")
})

test("an entry logged while Git was too slow to name the checkout is still Desk's own text", async () => {
  const options = await fixture()
  const { deskRoot } = options
  await task_create({ ...options, input: card })
  const slow = (cmd, args, opts) => args.includes("--show-prefix") ? { status: null, stdout: "", stderr: "", error: Object.assign(new Error("ETIMEDOUT"), { code: "ETIMEDOUT" }) } : spawnSync(cmd, args, opts)
  const write = async (text, spawnGit) => (await prepareCardLog({ ...options, ...card, person: null, admission: null, spawnGit, text }))()
  for (const text of ["Starts the log", "Adds to it"]) {
    const logged = await write(text, slow)
    assert.equal(logged.commit, undefined)
    assert.equal(otherTextState(deskRoot, logged.path, spawnSync), false)
  }
  assert.equal((await write("Third", spawnSync)).uncommitted_text, undefined)
})

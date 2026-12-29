// #3551: task_update and desk_status say how old the oldest unpublished save is once it is over 30 minutes old.
// Every repository here is a throwaway one. Saves are given old dates rather than waited for.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { mkTempRoot } from "../_temp_roots.js"
import { desk_status } from "../../../../../plugins/desk/mcp/src/tools/status.js"
import { task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { compactStatus } from "../../../../../plugins/desk/mcp/src/runtime/status-compact.js"
import { missingSaves, overdueSave, recordWaitingSaves, runReads } from "../../../../../plugins/desk/mcp/src/runtime/overdue-saves.js"
import { overdueWords } from "../../../../../plugins/desk/mcp/src/runtime/overdue-words.js"
import { deskPushReceipt, runPushWorker, syncStatusPath } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"

const MINUTE = 60_000
const CARD = "track/existing/task.md"
const LOG = "track/existing/log.md"
const card = (next) => `---\nschema_version: 1\ntitle: Existing work\nstatus: processing\ncreated: 2026-01-01\nupdated: 2026-01-01\n---\n\n# Existing work\n\n**Next step:** ${next}\n`

function git(root, args, env = {}) {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8", env: { ...process.env, ...env } })
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`)
  return result.stdout.trim()
}

// One save of `files` (a null body deletes the file), made `minutesAgo`. Returns when Git says it was made.
function save(root, minutesAgo, files) {
  for (const [name, body] of Object.entries(files)) {
    const file = path.join(root, name)
    mkdirSync(path.dirname(file), { recursive: true })
    if (body === null) rmSync(file)
    else writeFileSync(file, body)
    git(root, ["add", "-A", "--", name])
  }
  const date = new Date(Date.now() - minutesAgo * MINUTE).toISOString()
  git(root, ["commit", "-q", "-m", "save"], { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date })
  return new Date(Number(git(root, ["log", "-1", "--format=%at"])) * 1000).toISOString()
}

async function desk() {
  const outer = await mkTempRoot("desk-overdue-")
  const origin = path.join(outer, "origin.git")
  const root = path.join(outer, "desk")
  const elsewhere = path.join(outer, "elsewhere")
  spawnSync("git", ["init", "-q", "--bare", "-b", "main", origin])
  spawnSync("git", ["init", "-q", "-b", "main", root])
  const identify = (at) => { git(at, ["config", "user.email", "test@example.com"]); git(at, ["config", "user.name", "Test"]) }
  identify(root)
  save(root, 600, { [CARD]: card("First wording."), [LOG]: "- Started the work\n", "track/existing/old.md": "An old note\n" })
  git(root, ["remote", "add", "origin", origin])
  git(root, ["push", "-q", "-u", "origin", "main"])
  git(root, ["remote", "set-head", "origin", "main"])
  spawnSync("git", ["clone", "-q", origin, elsewhere])
  identify(elsewhere)
  const hook = path.join(origin, "hooks", "pre-receive")
  mkdirSync(path.dirname(hook), { recursive: true })
  return {
    root,
    elsewhere,
    publishElsewhere(files) { save(elsewhere, 0, files); git(elsewhere, ["push", "-q", "origin", "main"]) },
    refusePushes() { writeFileSync(hook, "#!/bin/sh\necho no >&2\nexit 1\n", { mode: 0o755 }) },
    allowPushes() { rmSync(hook) },
  }
}

const work = (root, extra = {}) => runPushWorker({ root, debounceMs: 0, quietMs: 0, maxWaitMs: 0, retryDelaysMs: [], clock: { sleep: async () => {} }, fileProblem() {}, stderr: { write() {} }, ...extra })
// The reply gives Git 1.5 seconds and then says "unknown", which a busy Windows machine can need for one read. That limit has its own
// test below. The others are about what Git answers, so they wait for it.
const patientGit = (cmd, args, options) => spawnSync(cmd, args, { ...options, timeout: 120_000 })
const receipt = (root) => deskPushReceipt({ root, spawnGit: patientGit, schedulePush: () => "pending", note: "Pushing." })
const sync = async (root) => (await desk_status({ deskRoot: root })).sync

async function assertOverdue(root, savedAt) {
  const reply = receipt(root)
  assert.equal(reply.desk_oldest_unpublished?.saved_at, savedAt)
  const status = await desk_status({ deskRoot: root })
  assert.equal(status.sync.oldest_unpublished?.saved_at, savedAt)
  assert.ok(compactStatus(status).notes.some((note) => note.includes(overdueWords(status.sync.oldest_unpublished))), "the compact answer says it too")
  assert.ok(reply.desk_note.includes(savedAt.slice(0, 16)))
}

async function assertQuiet(root) {
  assert.equal("desk_oldest_unpublished" in receipt(root), false)
  assert.equal("oldest_unpublished" in await sync(root), false)
}

test("a save that can't be published is reported with its age by task_update and desk_status, and no longer once it lands", async () => {
  const shared = await desk()
  shared.refusePushes()
  const savedAt = save(shared.root, 125, { [LOG]: "- Started the work\n- Found the cause\n" })
  save(shared.root, 5, { "track/existing/new.md": "A newer note\n" })
  await work(shared.root)
  await assertOverdue(shared.root, savedAt)

  const reply = await task_update({ deskRoot: shared.root, input: { track: "track", slug: "existing", note: "Still going." }, spawnGit: patientGit, schedulePush: () => "pending" })
  assert.equal(reply.desk_oldest_unpublished.saved_at, savedAt)
  assert.ok(reply.desk_oldest_unpublished.age_minutes >= 125)
  assert.match(reply.desk_note, /oldest save still only on this machine is 2 hours old/u)

  shared.allowPushes()
  await work(shared.root)
  await assertQuiet(shared.root)
})

test("a save under 30 minutes old is not reported", async () => {
  const shared = await desk()
  shared.refusePushes()
  save(shared.root, 25, { [LOG]: "- Started the work\n- Found the cause\n" })
  await work(shared.root)
  await assertQuiet(shared.root)
})

test("text replaced before it could land is not a missing save, but a log entry from the same save is", async () => {
  const replaced = await desk()
  save(replaced.root, 120, { [CARD]: card("Old wording.") })
  save(replaced.root, 1, { [CARD]: card("New wording.") })
  replaced.publishElsewhere({ [CARD]: card("New wording.") })
  replaced.refusePushes()
  await work(replaced.root)
  await assertQuiet(replaced.root)

  const shared = await desk()
  const savedAt = save(shared.root, 120, { [CARD]: card("Old wording."), [LOG]: "- Started the work\n- Found the cause\n" })
  save(shared.root, 1, { [CARD]: card("New wording.") })
  shared.publishElsewhere({ [CARD]: card("New wording.") })
  shared.refusePushes()
  await work(shared.root)
  await assertOverdue(shared.root, savedAt)
})

test("the same words elsewhere on the remote don't count as the missing entry", async () => {
  const shared = await desk()
  const savedAt = save(shared.root, 90, { [LOG]: "- Started the work\n- Found the cause\n" })
  shared.publishElsewhere({ "track/existing/other.md": "- Found the cause\n" })
  shared.refusePushes()
  await work(shared.root)
  await assertOverdue(shared.root, savedAt)
})

test("the same line landing under another heading of the same file doesn't count as the missing entry", async () => {
  const log = (one, two) => `# Day one\n\n${one}\n\n# Day two\n\n${two}\n`
  const shared = await desk()
  save(shared.root, 200, { [LOG]: log("- Started", "- Continued") })
  git(shared.root, ["push", "-q", "origin", "main"])
  const savedAt = save(shared.root, 120, { [LOG]: log("- Started", "- Continued\n- Checked CI") })
  git(shared.elsewhere, ["pull", "-q", "--ff-only"])
  shared.publishElsewhere({ [LOG]: log("- Started\n- Checked CI", "- Continued") })
  shared.refusePushes()
  await work(shared.root)
  await assertOverdue(shared.root, savedAt)
})

test("a desk in a subfolder of its repository, and Git settings that change patches, report the age too", async () => {
  const shared = await desk()
  shared.refusePushes()
  git(shared.root, ["config", "diff.interHunkContext", "5"])
  git(shared.root, ["config", "diff.noprefix", "true"])
  git(shared.root, ["config", "diff.relative", "true"])
  save(shared.root, 100, { "track/a.md": "one\ntwo\nthree\nfour\n" })
  const root = path.join(shared.root, "track")
  await work(root)
  assert.ok((await sync(root)).oldest_unpublished.age_minutes >= 100)
  assert.ok(receipt(root).desk_oldest_unpublished.age_minutes >= 100)
})

test("a save someone else published after the last comparison is no longer reported, and one still waiting is", async () => {
  const shared = await desk()
  shared.refusePushes()
  save(shared.root, 120, { [LOG]: "- Started the work\n- Found the cause\n" })
  const second = save(shared.root, 60, { "track/existing/new.md": "A note\n" })
  await work(shared.root)
  shared.allowPushes()
  shared.publishElsewhere({ [LOG]: "- Started the work\n- Found the cause\n" })
  git(shared.root, ["fetch", "-q"])
  await assertOverdue(shared.root, second)
  shared.publishElsewhere({ "track/existing/new.md": "A note\n", "track/existing/theirs.md": "Theirs\n" })
  git(shared.root, ["fetch", "-q"])
  save(shared.root, 0, { "track/existing/fresh.md": "Fresh\n" })
  await assertQuiet(shared.root)
})

test("when all but the newest of many old saves have landed since the last comparison, that one is still reported", async () => {
  const shared = await desk()
  shared.refusePushes()
  let last
  for (let i = 0; i < 8; i += 1) last = save(shared.root, 300 - i, { [`track/existing/n${i}.md`]: `Note ${i}\n` })
  await work(shared.root)
  shared.allowPushes()
  shared.publishElsewhere(Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`track/existing/n${i}.md`, `Note ${i}\n`])))
  git(shared.root, ["fetch", "-q"])
  await assertOverdue(shared.root, last)
})

test("a published save isn't blamed for a newer save that repeats its line", async () => {
  const shared = await desk()
  shared.refusePushes()
  save(shared.root, 120, { [LOG]: "- Started the work\n- Checked CI\n" })
  await work(shared.root)
  shared.allowPushes()
  shared.publishElsewhere({ [LOG]: "- Started the work\n- Checked CI\n" })
  git(shared.root, ["fetch", "-q"])
  save(shared.root, 0, { [LOG]: "- Started the work\n- Checked CI\n- Checked CI\n" })
  await assertQuiet(shared.root)
})

test("a save that is in the remote's history isn't reported after someone rewords it there", async () => {
  const shared = await desk()
  shared.refusePushes()
  save(shared.root, 120, { [LOG]: "- Started the work\n- Found the cause\n" })
  await work(shared.root)
  shared.allowPushes()
  git(shared.root, ["push", "-q", "origin", "main"])
  git(shared.elsewhere, ["pull", "-q", "--ff-only"])
  shared.publishElsewhere({ [LOG]: "- Started the work\n- Found the real cause\n" })
  git(shared.root, ["fetch", "-q"])
  await assertQuiet(shared.root)
})

test("a large save keeps its age when the remote moves", async () => {
  const shared = await desk()
  shared.refusePushes()
  const savedAt = save(shared.root, 90, { "track/existing/big.md": Array.from({ length: 60_000 }, (_, i) => `Row number ${i} of the export\n`).join("") })
  await work(shared.root)
  shared.allowPushes()
  shared.publishElsewhere({ "track/existing/theirs.md": "Theirs\n" })
  git(shared.root, ["fetch", "-q"])
  await assertOverdue(shared.root, savedAt)
})

test("slow Git holds a reply for two seconds at most, and the age becomes unknown", async () => {
  const shared = await desk()
  shared.refusePushes()
  save(shared.root, 120, { [LOG]: "- Started the work\n- Found the cause\n" })
  await work(shared.root)
  shared.allowPushes()
  shared.publishElsewhere({ "track/existing/theirs.md": "Theirs\n" })
  git(shared.root, ["fetch", "-q"])
  const limits = []
  // Every read hangs until its own limit, as a stuck Git process does.
  const spawnGit = (cmd, args, options) => {
    if (!args.includes("log") && !args.includes("diff")) return spawnSync(cmd, args, options)
    limits.push(options.timeout)
    return spawnSync(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], options)
  }
  const reply = deskPushReceipt({ root: shared.root, spawnGit, schedulePush: () => "pending", note: "Pushing." })
  assert.deepEqual(limits.length, 1, "nothing is tried again once the time is up")
  assert.ok(limits[0] <= 1500)
  assert.deepEqual(reply.desk_oldest_unpublished, { unknown: true })
})

test("saves that landed as one squash after an old comparison are not called unknown", async () => {
  const shared = await desk()
  shared.refusePushes()
  save(shared.root, 120, { [LOG]: "- Started the work\n- Found the cause\n" })
  save(shared.root, 110, { "track/existing/new.md": "A note\n" })
  await work(shared.root)
  const dir = path.dirname(syncStatusPath({ root: shared.root, env: process.env }))
  for (const name of readdirSync(dir).filter((file) => file.endsWith(".oldest-save.json"))) {
    const record = JSON.parse(readFileSync(path.join(dir, name), "utf8"))
    writeFileSync(path.join(dir, name), JSON.stringify({ ...record, read_at: record.read_at - 50 * MINUTE }))
  }
  save(shared.root, 45, { "track/existing/later.md": "Later\n" })
  shared.allowPushes()
  shared.publishElsewhere({ [LOG]: "- Started the work\n- Found the cause\n", "track/existing/new.md": "A note\n", "track/existing/later.md": "Later\n" })
  git(shared.root, ["fetch", "-q"])
  await assertQuiet(shared.root)
})

test("whichever Git read fails or is cut short, the answer is unknown", async () => {
  const shared = await desk()
  const { root } = shared
  shared.refusePushes()
  save(root, 120, { [LOG]: "- Started the work\n- Found the cause", "track/existing/new.md": "A note\n" })
  await work(root)
  shared.allowPushes()
  shared.publishElsewhere({ "track/existing/theirs.md": "Theirs\n" })
  git(root, ["fetch", "-q"])
  const answer = (change) => {
    let reads = 0
    const overdue = runReads(overdueSave({ root, env: process.env }), (args) => change(spawnSync("git", ["-C", root, ...args], { encoding: "utf8" }), reads++))
    return { overdue, reads }
  }
  const { overdue, reads } = answer((result) => result)
  assert.ok(overdue.age_minutes >= 120)
  assert.equal(reads, 5)
  for (let failing = 0; failing < reads; failing += 1) {
    assert.deepEqual(answer((result, read) => read === failing ? { status: 1, stdout: "" } : result).overdue, { unknown: true }, `read ${failing}`)
  }
  for (const patches of [3, 4]) {
    assert.deepEqual(answer((result, read) => read === patches ? { ...result, stdout: result.stdout.slice(0, result.stdout.lastIndexOf("\n+")) } : result).overdue, { unknown: true }, `read ${patches} cut short`)
  }
  assert.deepEqual(answer((result, read) => read === 4 ? { ...result, stdout: "" } : result).overdue, { unknown: true }, "a save is missing from the answer")
  assert.equal("desk_oldest_unpublished" in deskPushReceipt({ root, spawnGit() { throw new Error("spawn EAGAIN") }, schedulePush: () => "deferred", note: "Pushing." }), false, "the reply still comes when Git can't start")
})

test("an older comparison never replaces a newer one, and one that can't be kept is dropped", async () => {
  const shared = await desk()
  const { root } = shared
  shared.refusePushes()
  const savedAt = save(root, 120, { [LOG]: "- Started the work\n- Found the cause\n" })
  await work(root)
  const late = { root, commits: [], head: git(root, ["rev-parse", "HEAD"]), branch: "main", upstream: null }
  recordWaitingSaves({ ...late, env: process.env, now: Date.now() - MINUTE * 5 })
  await assertOverdue(root, savedAt)
  const notAFolder = path.join(path.dirname(root), "file")
  writeFileSync(notAFolder, "")
  assert.doesNotThrow(() => recordWaitingSaves({ ...late, env: { ...process.env, XDG_STATE_HOME: notAFolder } }))
})

test("a new save after a quiet hour is quiet, and one a stopped worker missed for 45 minutes is unknown", async () => {
  const shared = await desk()
  const { root } = shared
  await work(root)
  const dir = path.dirname(syncStatusPath({ root, env: process.env }))
  for (const name of readdirSync(dir).filter((file) => file.endsWith(".oldest-save.json"))) {
    const record = JSON.parse(readFileSync(path.join(dir, name), "utf8"))
    writeFileSync(path.join(dir, name), JSON.stringify({ ...record, read_at: record.read_at - 60 * MINUTE }))
  }
  save(root, 0, { "track/existing/new.md": "A note\n" })
  await assertQuiet(root)
  save(root, 45, { "track/existing/missed.md": "Missed\n" })
  assert.deepEqual((await sync(root)).oldest_unpublished, { unknown: true })
})

test("a linked worktree says nothing: it publishes through its own pull request", async () => {
  const shared = await desk()
  const linked = path.join(path.dirname(shared.root), "linked")
  git(shared.root, ["worktree", "add", "-q", "-b", "side", "--track", linked, "origin/main"])
  save(linked, 90, { "track/existing/new.md": "A note\n" })
  assert.equal("desk_oldest_unpublished" in receipt(linked), false)
})

test("the age is said in minutes, hours or days", () => {
  const words = (minutes) => overdueWords({ saved_at: "2026-12-27T08:15:00.000Z", age_minutes: minutes })
  assert.match(words(31), /is 31 minutes old \(saved 2026-12-27T08:15Z\)/u)
  assert.match(words(150), /is 2 hours old/u)
  assert.match(words(4400), /is 3 days old/u)
})

test("a branch that publishes through its own pull request says nothing, whatever was recorded for the main one", async () => {
  const shared = await desk()
  shared.refusePushes()
  save(shared.root, 45, { [LOG]: "- Started the work\n- Found the cause\n" })
  await work(shared.root)
  git(shared.root, ["checkout", "-q", "-b", "feature", "--track", "origin/main"])
  save(shared.root, 90, { "track/existing/new.md": "A note\n" })
  await assertQuiet(shared.root)
})

test("a long run keeps the age up to date before it ends", async () => {
  const shared = await desk()
  const savedAt = save(shared.root, 90, { [LOG]: "- Started the work\n- Found the cause\n" })
  let during
  const spawnGit = (cmd, args, options) => {
    if (args.includes("push")) during ??= receipt(shared.root).desk_oldest_unpublished
    return spawnSync(cmd, args, options)
  }
  await work(shared.root, { spawnGit })
  assert.equal(during?.saved_at, savedAt)
  await assertQuiet(shared.root)
})

test("a deletion, a binary file and a file with an odd name each count as a change", async () => {
  // Windows allows no double quote in a file name.
  const odd = process.platform === "win32" ? "é [1].md" : "é \"q\" [1].md"
  for (const files of [{ "track/existing/old.md": null }, { "track/existing/shot.png": Buffer.from([0, 1, 2, 0]) }, { [`track/existing/${odd}`]: "Odd name\n" }]) {
    const shared = await desk()
    shared.refusePushes()
    const savedAt = save(shared.root, 90, files)
    await work(shared.root)
    await assertOverdue(shared.root, savedAt)
  }
})

test("when the same line was saved twice and one copy landed, the later save is the one waiting", async () => {
  const shared = await desk()
  const { root } = shared
  save(root, 120, { [LOG]: "- Started the work\n- Checked again\n" })
  const first = git(root, ["rev-parse", "HEAD"])
  save(root, 40, { [LOG]: "- Started the work\n- Checked again\n- Checked again\n" })
  const second = git(root, ["rev-parse", "HEAD"])
  const later = Number(git(root, ["log", "-1", "--format=%at"])) * 1000
  const compare = (commits) => runReads(missingSaves({ commits, head: second, upstream: first }), (args) => spawnSync("git", ["-C", root, ...args], { encoding: "utf8" }))
  assert.deepEqual(compare([first, second]), [{ id: second, at: later }])
  assert.deepEqual(compare([]), [])
})

test("saves nobody has compared are reported as unknown, never as published or as overdue", async () => {
  // No worker has ever run here, as in a session that leaves publishing to another one.
  const shared = await desk()
  save(shared.root, 10, { [LOG]: "- Started the work\n- Found the cause\n" })
  await assertQuiet(shared.root)
  save(shared.root, 45, { "track/existing/new.md": "A note\n" })
  assert.deepEqual((await sync(shared.root)).oldest_unpublished, { unknown: true })
  const reply = receipt(shared.root)
  assert.deepEqual(reply.desk_oldest_unpublished, { unknown: true })
  assert.match(reply.desk_note, /hasn't been able to check/u)
})

test("a comparison Git can't finish is recorded as unknown", async () => {
  const shared = await desk()
  shared.refusePushes()
  save(shared.root, 45, { [LOG]: "- Started the work\n- Found the cause\n" })
  const spawnGit = (cmd, args, options) => args.includes("--name-only") && args.includes("--no-walk=unsorted") ? { status: 128, stdout: "", stderr: "fatal: bad object" } : spawnSync(cmd, args, options)
  await work(shared.root, { spawnGit })
  assert.deepEqual((await sync(shared.root)).oldest_unpublished, { unknown: true })
  await work(shared.root)
  assert.ok((await sync(shared.root)).oldest_unpublished.saved_at)
})

test("a damaged record reads as no comparison", async () => {
  const shared = await desk()
  shared.refusePushes()
  save(shared.root, 45, { [LOG]: "- Started the work\n- Found the cause\n" })
  await work(shared.root)
  const dir = path.dirname(syncStatusPath({ root: shared.root, env: process.env }))
  for (const name of readdirSync(dir).filter((file) => file.endsWith(".oldest-save.json"))) writeFileSync(path.join(dir, name), "{")
  assert.deepEqual((await sync(shared.root)).oldest_unpublished, { unknown: true })
})

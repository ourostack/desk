import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { appendFileSync, existsSync, promises as fs, lstatSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { heldLogEntries, logHeader, recordLogEntry, withQueuedLogs } from "../../../../../plugins/desk/mcp/src/runtime/log-entries.js"
import { logConflictFields } from "../../../../../plugins/desk/mcp/src/runtime/log-conflicts.js"
import { formatBootText } from "../../../../../plugins/desk/mcp/src/runtime/boot-text.js"
import { commitPendingLogs, isIgnoredPath, readSyncStatus, updateSyncStatus } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { isLogPlace } from "../../../../../plugins/desk/mcp/src/desk/record-place.js"
import { friction_add } from "../../../../../plugins/desk/mcp/src/tools/friction.js"
import { factoryStateRoot } from "../../../../../plugins/desk/mcp/src/factory/outbox.js"
import { removeTree } from "../_remove_tree.js"
import { compactStatus } from "../../../../../plugins/desk/mcp/src/runtime/status-compact.js"
import { savesStillWaiting } from "../../../../../plugins/desk/mcp/src/runtime/waiting-saves.js"
import { mkTempDeskRoot, readFriction } from "../tools/_helpers.js"
import { count, entry, fixture, git, log, LOG, withFs } from "../tools/_stale_checkouts.js"

function queue(root, file = LOG, texts = [entry(2, "Private entry")], origin) {
  const ids = new Set()
  withQueuedLogs(ids, () => recordLogEntry(root, file, texts, origin))
  appendFileSync(path.join(root, file), texts.join(""))
  return { path: file, gitPath: file, ids: [...ids] }
}

const notices = async (root, options) => (await logConflictFields({ root, excerpts: true, ...options })).desk_log_conflicts ?? []
const writerNotice = async (bound, root, id) => {
  const siblingLogs = new Map([[root, { name: "other", ids: new Set([id]) }]])
  return (await notices(bound, { siblingLogs }))[0]
}
const blob = (root, text) => {
  writeFileSync(path.join(root, "version"), text)
  return git(root, "hash-object", "-w", "version").trim()
}

// Successive writes can share a timestamp on Windows, both in the worker and on a live reply.
function fixedLogTimes(t, file) {
  const stat = lstatSync, inspect = fs.lstat
  const { mtimeNs, ctimeNs } = stat(file, { bigint: true })
  const fixed = (name, options, current) => name === file && options?.bigint ? Object.assign(current, { mtimeNs, ctimeNs }) : current
  t.mock.method(fs, "lstat", async (name, options) => fixed(name, options, await inspect(name, options)))
  return (name, options) => fixed(name, options, stat(name, options))
}

function stages(root, versions) {
  const input = [`0 ${"0".repeat(40)}\t${LOG}`, ...versions.map(([stage, sha]) => `100644 ${sha} ${stage}\t${LOG}`), ""].join("\n")
  const result = spawnSync("git", ["-C", root, "update-index", "--index-info"], { input, encoding: "utf8" })
  assert.equal(result.status, 0, result.stderr)
}

test("waiting logs: Ann's failure evidence keeps sync diagnostics without Ben's held log", async () => {
  const { other: root } = await fixture()
  const file = "desks/ben/team/secret-topic/log.md"
  await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true })
  await fs.mkdir(path.join(root, "desks/ann"), { recursive: true })
  await factoryStateRoot(process.env)
  const held = queue(root, file)
  git(root, "update-index", "--add", "--cacheinfo", `120000,${blob(root, "elsewhere")},${file}`)
  assert.equal(commitPendingLogs({ root }), "stage_failed")
  assert.equal((await notices(root, { person: "ben" }))[0].path, file)
  updateSyncStatus(root, process.env, { blocked: true, reason: "auth_failed" })
  const result = await friction_add({ deskRoot: root, person: "ann", input: { error_code: "unrelated_sync_error" }, schedulePush() {} })
  const report = await readFriction(path.join(root, "desks/ann"))
  assert.match(report, /"blocked":true/u)
  assert.match(report, /"reason":"auth_failed"/u)
  for (const text of [report, JSON.stringify(result)]) {
    assert.doesNotMatch(text, /log_conflicts|secret-topic|desks\/ben|index_type|route_around|Private entry/u)
    assert.ok(!text.includes(held.ids[0]))
  }
  assert.deepEqual(readSyncStatus({ root }).log_conflicts[0].ids, held.ids)
})

test("waiting logs: explain a committed link even after its working file became a regular log", async () => {
  const { other: root } = await fixture()
  git(root, "config", "core.symlinks", "false")
  const target = blob(root, "private-target")
  git(root, "update-index", "--cacheinfo", `120000,${target},${LOG}`)
  git(root, "commit", "-qm", "Link instead of log")
  await log(root, "Still here")
  const disk = await fs.readFile(path.join(root, LOG), "utf8")
  assert.equal(commitPendingLogs({ root }), "stage_failed")
  const fields = await logConflictFields({ root })
  const [notice] = fields.desk_log_conflicts ?? []
  assert.equal(notice?.status, "waiting")
  assert.match(notice.reason, /committed.*regular file.*Keep.*local/iu)
  assert.match(formatBootText({ status: "ready", ...fields }), /Waiting log:.*committed/u)
  assert.match(git(root, ...notice.route_around.steps[0].argv.slice(3)), /120000/u)
  assert.doesNotMatch(JSON.stringify(fields), /private-target|Still here|restore|checkout/u)
  assert.equal(await fs.readFile(path.join(root, LOG), "utf8"), disk)
  // With core.symlinks=false, git add would keep the link mode.
  git(root, "update-index", "--cacheinfo", `100644,${blob(root, disk)},${LOG}`)
  assert.equal((await notices(root))[0].status, "waiting")
  git(root, "commit", "-qm", "Restore regular log")
  assert.match(git(root, "ls-tree", "HEAD", "--", LOG), /^100644 /u)
  assert.deepEqual(await notices(root), [])
  assert.equal(count(git(root, "show", `HEAD:${LOG}`), "Still here"), 1)
})

test("waiting logs: staging only the first generated log clears a draft hold and publishes it once", async () => {
  const { mine: root, main } = await fixture({ log: null })
  assert.equal((await log(root, "First ruling")).commit, "queued")
  const file = path.join(root, LOG)
  const generated = await fs.readFile(file, "utf8")
  assert.ok(generated.startsWith(logHeader("track", "outcome")))
  await fs.appendFile(file, "Staged draft\n")
  git(root, "add", LOG)
  assert.equal(commitPendingLogs({ root }), "stage_failed")
  assert.match((await notices(root))[0].reason, /staged/u)
  await fs.writeFile(file, generated)
  git(root, "add", LOG)
  assert.deepEqual(await notices(root), [])
  assert.equal(commitPendingLogs({ root }), "committed")
  assert.equal(commitPendingLogs({ root }), "empty")
  assert.equal(main(LOG), generated)
})

test("waiting logs: a staged link replaced by the generated log on main clears before the worker runs", async () => {
  const { other: root } = await fixture({ log: null })
  await log(root, "First ruling")
  const generated = await fs.readFile(path.join(root, LOG), "utf8")
  git(root, "update-index", "--add", "--cacheinfo", `120000,${blob(root, "elsewhere")},${LOG}`)
  assert.equal(commitPendingLogs({ root }), "stage_failed")
  assert.match((await notices(root))[0].reason, /not a regular file/u)
  git(root, "update-index", "--cacheinfo", `100644,${blob(root, "A separate staged draft\n")},${LOG}`)
  assert.deepEqual(await notices(root), [], "a staged addition on main is not a rename")
  git(root, "add", LOG)
  assert.deepEqual(await notices(root), [])
  assert.equal(commitPendingLogs({ root }), "committed")
  assert.equal(commitPendingLogs({ root }), "empty")
  assert.equal(git(root, "show", `HEAD:${LOG}`), generated)
})

test("waiting logs: the generated header alone cannot keep a removed entry waiting", async () => {
  const { mine: root } = await fixture({ log: null })
  await log(root, "Withdrawn")
  await fs.writeFile(path.join(root, LOG), `${logHeader("track", "outcome")}Draft\n`)
  git(root, "add", LOG)
  assert.equal(commitPendingLogs({ root }), "stage_failed")
  assert.deepEqual(await notices(root), [])
})

test("waiting logs: a withdrawn first writer leaves the header for the next writer, not a hold", async () => {
  const { mine: root, main } = await fixture({ log: null })
  const file = path.join(root, LOG)
  const first = new Set(), second = new Set()
  await withQueuedLogs(first, () => log(root, "Withdrawn"))
  const original = await fs.readFile(file, "utf8")
  await withQueuedLogs(second, () => log(root, "Still wanted"))
  const remaining = logHeader("track", "outcome") + (await fs.readFile(file, "utf8")).slice(original.length)
  await fs.writeFile(file, remaining + "Staged draft\n")
  git(root, "add", LOG)
  assert.equal(commitPendingLogs({ root }), "stage_failed")
  const bound = await mkTempDeskRoot()
  const pointer = ids => notices(bound, { siblingLogs: new Map([[root, { name: "other", ids }]]) })
  assert.deepEqual(await pointer(first), [])
  assert.equal((await pointer(second))[0].status, "waiting")
  await fs.writeFile(file, remaining)
  git(root, "add", LOG)
  assert.deepEqual(await notices(root), [])
  assert.deepEqual(await pointer(second), [])
  assert.equal(commitPendingLogs({ root }), "committed")
  assert.equal(main(LOG), remaining)
  assert.equal(commitPendingLogs({ root }), "empty")
})

test("waiting logs: a later identical append cannot revive the last observed writer's hold", async () => {
  const { other: root } = await fixture()
  const [first] = queue(root).ids
  const link = () => git(root, "update-index", "--cacheinfo", `120000,${blob(root, "elsewhere")},${LOG}`)
  link()
  assert.equal(commitPendingLogs({ root }), "stage_failed")
  const bound = await mkTempDeskRoot()
  const pointer = id => notices(bound, { siblingLogs: new Map([[root, { name: "other", ids: new Set([id]) }]]) })
  assert.equal((await pointer(first))[0].status, "waiting")
  git(root, "commit", "-qm", "Commit first copy", "--", LOG)
  const [second] = queue(root).ids
  link()
  assert.deepEqual(await pointer(first), [])
  assert.deepEqual(await pointer(second), [])
  assert.equal(commitPendingLogs({ root }), "stage_failed")
  assert.deepEqual(await pointer(first), [])
  assert.equal((await pointer(second))[0].status, "waiting")
  git(root, "restore", "--staged", "--", LOG)
  assert.equal(commitPendingLogs({ root }), "committed")
  assert.equal(count(git(root, "show", `HEAD:${LOG}`), "Private entry"), 2)
  assert.deepEqual(await pointer(second), [])
})

test("waiting logs: an identical append between listing receipts and reading the file belongs to the new writer", async () => {
  const { other: root, main } = await fixture()
  const [first] = queue(root).ids
  const link = blob(root, "elsewhere")
  const block = () => git(root, "update-index", "--cacheinfo", `120000,${link},${LOG}`)
  await fs.mkdir(path.join(root, "track/other"))
  block()
  assert.equal(commitPendingLogs({ root }), "stage_failed")
  git(root, "commit", "-qm", "First copy", "--", LOG)
  block()
  let second
  const spawnGit = (cmd, args, opts) => {
    if (!second && args.includes("ls-files")) {
      second = queue(root).ids[0]
      queue(root, "track/other/log.md")
    }
    return spawnSync(cmd, args, opts)
  }
  assert.equal(commitPendingLogs({ root, spawnGit }), "stage_failed")
  assert.ok(second)
  const bound = await mkTempDeskRoot()
  const pointer = id => notices(bound, { siblingLogs: new Map([[root, { name: "other", ids: new Set([id]) }]]) })
  assert.deepEqual(await pointer(first), [])
  assert.equal((await pointer(second))[0].status, "waiting")
  assert.deepEqual(readSyncStatus({ root }).log_conflicts[0].ids, [second])
  git(root, "restore", "--staged", "--", LOG)
  assert.equal(commitPendingLogs({ root }), "committed")
  git(root, "push", "-q", "origin", "main")
  assert.equal(count(main(LOG), "Private entry"), 2)
  assert.deepEqual(await pointer(second), [])
})

test("waiting logs: older or damaged copy numbers cannot hide a conflict or revive a resolved one", async () => {
  const { other: root } = await fixture()
  const held = queue(root)
  const sha = git(root, "rev-parse", `HEAD:${LOG}`).trim()
  const key = `${held.ids[0]}:0`
  const formats = [undefined, {}, { [key]: 0 }, { [key]: "1" }, { [key]: 99 }]
  const check = async waiting => {
    for (const copies of formats) {
      updateSyncStatus(root, process.env, { log_conflicts: [{ ...held, cause: "unmerged", copies }] })
      const result = await notices(root)
      if (waiting) assert.ok(["waiting", "unknown"].includes(result[0]?.status), JSON.stringify(copies))
      else assert.deepEqual(result, [])
    }
  }
  stages(root, [[1, sha], [2, sha]])
  await check(true)
  git(root, "add", LOG)
  await check(false)
  git(root, "commit", "-qm", "Commit the entry")
  stages(root, [[1, sha], [2, sha]])
  await check(false)
})

test("waiting logs: a third copy during index inspection never takes the second writer's place", async () => {
  const { other: root, main } = await fixture()
  const bound = await mkTempDeskRoot()
  const status = async id => (await writerNotice(bound, root, id))?.status
  const link = blob(root, "elsewhere")
  const block = () => git(root, "update-index", "--cacheinfo", `120000,${link},${LOG}`)
  const [a] = queue(root).ids
  git(root, "commit", "-qm", "A", "--", LOG)
  const [b] = queue(root).ids
  const throughB = git(root, "hash-object", "-w", LOG).trim()
  block()
  let c
  const spawnGit = (cmd, args, opts) => {
    if (!c && args.includes("ls-files") && args.includes("-s")) c = queue(root).ids[0]
    return spawnSync(cmd, args, opts)
  }
  assert.equal(commitPendingLogs({ root, spawnGit }), "stage_failed")
  assert.ok(c)
  assert.deepEqual(await Promise.all([a, b, c].map(status)), [undefined, "waiting", "waiting"])
  git(root, "update-index", "--cacheinfo", `100644,${throughB},${LOG}`)
  git(root, "commit", "-qm", "B")
  block()
  assert.deepEqual(await Promise.all([a, b, c].map(status)), [undefined, undefined, "waiting"])
  assert.equal(commitPendingLogs({ root }), "stage_failed")
  assert.deepEqual(readSyncStatus({ root }).log_conflicts[0].ids, [c])
  git(root, "restore", "--staged", "--", LOG)
  assert.equal(commitPendingLogs({ root }), "committed")
  git(root, "push", "-q", "origin", "main")
  assert.equal(count(main(LOG), "Private entry"), 3)
  assert.deepEqual(await Promise.all([a, b, c].map(status)), [undefined, undefined, undefined])
})

test("waiting logs: a third copy arriving as the worker rereads the log cannot be attributed to a committed writer", async () => {
  const { other: root, main } = await fixture()
  const bound = await mkTempDeskRoot()
  const [a] = queue(root).ids
  git(root, "commit", "-qm", "Commit A", "--", LOG)
  const [b] = queue(root).ids
  const link = blob(root, "elsewhere")
  git(root, "update-index", "--cacheinfo", `120000,${link},${LOG}`)
  const read = readFileSync
  let c, reads = 0
  await withFs({ readFileSync: (file, ...args) => {
    if (file === path.join(root, LOG) && ++reads === 2) c = queue(root).ids[0]
    return read(file, ...args)
  } }, () => assert.equal(commitPendingLogs({ root }), "stage_failed"))
  assert.ok(c)
  assert.equal(await writerNotice(bound, root, a), undefined)
  for (const id of [b, c]) assert.equal((await writerNotice(bound, root, id))?.status, "waiting")
  git(root, "restore", "--staged", "--", LOG)
  assert.equal(commitPendingLogs({ root }), "committed")
  git(root, "push", "-q", "origin", "main")
  assert.equal(count(main(LOG), "Private entry"), 3)
})

for (const failure of ["log", "receipt directory", "receipt file"]) test(`waiting logs: an unreadable ${failure} during the refresh cannot prevent another log from landing once`, async () => {
  const { other: root, main } = await fixture()
  const bound = await mkTempDeskRoot()
  const [a] = queue(root).ids
  const [b] = queue(root).ids
  const other = "track/other/log.md"
  await fs.mkdir(path.dirname(path.join(root, other)))
  queue(root, other, [entry(3, "Independent")])
  git(root, "update-index", "--cacheinfo", `120000,${blob(root, "elsewhere")},${LOG}`)
  const read = readFileSync, list = readdirSync
  let reads = 0, failed = false
  const refuse = () => {
    failed = true
    throw Object.assign(new Error("Private"), { code: "EACCES" })
  }
  await withFs({ readdirSync: (folder, ...args) => {
    if (failure === "receipt directory" && reads === 2 && path.basename(folder) === "desk-log-entries") refuse()
    return list(folder, ...args)
  }, readFileSync: (file, ...args) => {
    if (file === path.join(root, LOG) && ++reads === 2 && failure === "log") refuse()
    if (failure === "receipt file" && reads === 2 && path.basename(file) === b) refuse()
    return read(file, ...args)
  } }, () => assert.equal(commitPendingLogs({ root }), "committed"))
  assert.equal(failed, true)
  assert.equal(count(git(root, "show", `HEAD:${other}`), "Independent"), 1)
  const [uncertain] = await notices(root)
  assert.equal(uncertain.status, "unknown")
  assert.equal(uncertain.route_around, undefined)
  for (const id of [a, b]) assert.equal((await writerNotice(bound, root, id))?.status, "unknown")
  assert.equal(commitPendingLogs({ root }), "stage_failed")
  assert.equal((await notices(root))[0].status, "waiting")
  git(root, "restore", "--staged", "--", LOG)
  assert.equal(commitPendingLogs({ root }), "committed")
  git(root, "push", "-q", "origin", "main")
  assert.equal(count(main(other), "Independent"), 1)
  assert.equal(count(main(LOG), "Private entry"), 2)
})

test("waiting logs: a late worker cannot confirm a withdrawn writer after a replacement at the same position", async () => {
  const { other: root, main } = await fixture()
  const bound = await mkTempDeskRoot()
  const [a] = queue(root).ids
  const file = path.join(root, LOG)
  const first = await fs.readFile(file)
  const [b] = queue(root).ids
  const other = "track/other/log.md"
  await fs.mkdir(path.dirname(path.join(root, other)))
  queue(root, other, [entry(3, "Independent")])
  git(root, "update-index", "--cacheinfo", `120000,${blob(root, "elsewhere")},${LOG}`)
  let c, newer
  const spawnGit = (cmd, args, opts) => {
    const result = spawnSync(cmd, args, opts)
    if (!c && args.includes("update-ref") && result.status === 0) {
      writeFileSync(file, first)
      c = queue(root).ids[0]
      commitPendingLogs({ root })
      newer = readSyncStatus({ root }).log_conflicts[0]
    }
    return result
  }
  assert.equal(commitPendingLogs({ root, spawnGit }), "committed")
  assert.ok(c)
  assert.equal(newer.copies[`${b}:0`], null)
  assert.equal(newer.copies[`${c}:0`], null)
  assert.equal((await notices(root))[0].status, "waiting")
  assert.equal((await writerNotice(bound, root, a))?.status, "waiting")
  for (const id of [b, c]) assert.equal((await writerNotice(bound, root, id))?.status, "unknown")
  git(root, "restore", "--staged", "--", LOG)
  assert.equal(commitPendingLogs({ root }), "committed")
  git(root, "push", "-q", "origin", "main")
  assert.equal(count(main(LOG), "Private entry"), 2)
  assert.equal(count(main(other), "Independent"), 1)
  assert.deepEqual(await notices(root), [])
})

test("waiting logs: withdrawing the last copy cannot claim the earlier writer's hold", async () => {
  const { other: root, main } = await fixture()
  const bound = await mkTempDeskRoot()
  const [a] = queue(root).ids
  const file = path.join(root, LOG)
  const first = await fs.readFile(file, "utf8")
  const [b] = queue(root).ids
  git(root, "update-index", "--cacheinfo", `120000,${blob(root, "elsewhere")},${LOG}`)
  assert.equal(commitPendingLogs({ root }), "stage_failed")
  await fs.writeFile(file, first)
  for (const refresh of [false, true]) {
    if (refresh) assert.equal(commitPendingLogs({ root }), "stage_failed")
    assert.equal((await writerNotice(bound, root, a))?.status, "waiting")
    assert.equal((await writerNotice(bound, root, b))?.status, refresh ? undefined : "unknown")
    assert.equal((await notices(root))[0].status, "waiting")
  }
  const [c] = queue(root).ids
  assert.equal(commitPendingLogs({ root }), "stage_failed")
  assert.equal((await writerNotice(bound, root, a))?.status, "waiting")
  for (const id of [b, c]) assert.equal((await writerNotice(bound, root, id))?.status, "unknown")
  git(root, "restore", "--staged", "--", LOG)
  assert.equal(commitPendingLogs({ root }), "committed")
  git(root, "push", "-q", "origin", "main")
  assert.equal(count(main(LOG), "Private entry"), 2)
})

test("waiting logs: an identical replacement cannot revive a withdrawn writer between inspections even with fixed timestamps", async t => {
  const { other, main } = await fixture()
  const root = await fs.realpath(other)
  const bound = await mkTempDeskRoot()
  const [a] = queue(root).ids
  const file = path.join(root, LOG)
  const first = await fs.readFile(file)
  const [b] = queue(root).ids
  git(root, "update-index", "--cacheinfo", `120000,${blob(root, "elsewhere")},${LOG}`)
  const stat = fixedLogTimes(t, file)
  const original = stat(file, { bigint: true })
  await withFs({ lstatSync: stat }, () => assert.equal(commitPendingLogs({ root }), "stage_failed"))
  assert.equal((await writerNotice(bound, root, b)).status, "waiting")
  await fs.writeFile(file, first)
  assert.equal((await writerNotice(bound, root, b)).status, "unknown")
  const [c] = queue(root).ids
  const replacement = await fs.lstat(file, { bigint: true })
  for (const key of ["dev", "ino", "size", "mtimeNs", "ctimeNs"]) assert.equal(replacement[key], original[key], key)
  const opened = t.mock.method(fs, "opendir")
  const scans = []
  const list = readdirSync
  await withFs({ readdirSync: (folder, ...args) => {
    if (path.basename(folder) === "desk-log-entries") scans.push(folder)
    return list(folder, ...args)
  } }, async () => {
    assert.equal((await writerNotice(bound, root, b)).status, "unknown")
    assert.equal(await writerNotice(bound, root, c), undefined)
    const [notice] = await notices(root)
    assert.equal(notice.status, "waiting")
    assert.match(notice.reason, /not a regular file/u)
    assert.equal(notice.route_around.held, true)
  })
  assert.deepEqual(scans, [])
  assert.ok(opened.mock.callCount() <= 1, "replies must not rescan an unchanged queue")
  assert.equal(commitPendingLogs({ root }), "stage_failed")
  assert.equal((await writerNotice(bound, root, a)).status, "waiting")
  for (const id of [b, c]) assert.equal((await writerNotice(bound, root, id)).status, "unknown")
  git(root, "restore", "--staged", "--", LOG)
  assert.equal(commitPendingLogs({ root }), "committed")
  git(root, "push", "-q", "origin", "main")
  assert.equal(count(main(LOG), "Private entry"), 2)
  assert.deepEqual(await notices(root), [])
})

for (const failure of ["unreadable", "cancelled"]) test(`waiting logs: retry the ${failure} queue inspection on the next reply, not for every hold`, async t => {
  const { other: root } = await fixture()
  const bound = await mkTempDeskRoot()
  const ids = []
  for (const file of [LOG, "track/second/log.md"]) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true })
    ids.push(...queue(root, file).ids)
    git(root, "update-index", "--add", "--cacheinfo", `120000,${blob(root, "elsewhere")},${file}`)
  }
  assert.equal(commitPendingLogs({ root }), "stage_failed")
  await fs.mkdir(path.join(root, "track/other"))
  queue(root, "track/other/log.md")
  const controller = new AbortController()
  const open = fs.opendir
  let inspections = 0
  t.mock.method(fs, "opendir", async (...args) => {
    if (++inspections > 1) return open(...args)
    if (failure === "unreadable") throw Object.assign(new Error("private"), { code: "EACCES" })
    controller.abort()
    return open(...args)
  })
  const affected = await notices(root, { signal: controller.signal })
  assert.equal(affected.length, 2)
  for (const notice of affected) {
    if (failure === "cancelled") assert.equal(notice.status, "unknown")
    else {
      assert.match(notice.reason, /cannot tell which writer/u)
      assert.equal(notice.route_around.held, true)
    }
  }
  assert.equal(inspections, 1)
  for (const id of ids) {
    const pointer = await writerNotice(bound, root, id)
    assert.equal(pointer?.status, "waiting")
    assert.doesNotMatch(JSON.stringify(pointer), /private|track\/|route_around/iu)
  }
  assert.equal(inspections, 2)
})

test("waiting logs: a busy or unreadable queue cannot confirm a writer or hide a verified block", async t => {
  const { other: root } = await fixture()
  const bound = await mkTempDeskRoot()
  const [id] = queue(root).ids
  git(root, "update-index", "--cacheinfo", `120000,${blob(root, "elsewhere")},${LOG}`)
  assert.equal(commitPendingLogs({ root }), "stage_failed")
  const other = "track/other/log.md"
  await fs.mkdir(path.dirname(path.join(root, other)))
  const check = async () => {
    assert.equal((await writerNotice(bound, root, id))?.status, "unknown")
    assert.equal((await notices(root))[0].route_around.held, true)
  }
  queue(root, other)
  assert.equal((await writerNotice(bound, root, id))?.status, "waiting")
  const folder = path.join(root, ".git/desk-log-entries")
  await fs.writeFile(path.join(folder, "broken.json"), "{")
  await check()
  await fs.rename(path.join(folder, "broken.json"), path.join(folder, "half.new"))
  const [large] = queue(root, other, ["x".repeat(128 * 1024)]).ids
  await check()
  await fs.rename(path.join(folder, large), path.join(folder, "large.new"))
  assert.equal((await writerNotice(bound, root, id))?.status, "waiting")
  for (let n = 0; n < 64; n++) queue(root, other)
  const open = t.mock.method(fs, "open")
  await check()
  assert.ok(open.mock.callCount() < 40, "do not read the entire queue or repeat the check for the next reply")
})

test("waiting logs: a single entry replaced during the index check cannot confirm either writer", async () => {
  const { other: root, main } = await fixture()
  const bound = await mkTempDeskRoot()
  const file = path.join(root, LOG)
  const original = await fs.readFile(file)
  const [a] = queue(root).ids
  git(root, "update-index", "--cacheinfo", `120000,${blob(root, "elsewhere")},${LOG}`)
  let b
  const spawnGit = (cmd, args, opts) => {
    if (!b && args.includes("ls-files") && args.includes("-s")) {
      writeFileSync(file, original)
      b = queue(root).ids[0]
    }
    return spawnSync(cmd, args, opts)
  }
  assert.equal(commitPendingLogs({ root, spawnGit }), "stage_failed")
  assert.ok(b)
  for (const id of [a, b]) {
    const pointer = await writerNotice(bound, root, id)
    assert.equal(pointer?.status, "unknown")
    assert.doesNotMatch(JSON.stringify(pointer), /Private entry|track\/outcome|route_around/u)
  }
  const [notice] = await notices(root)
  assert.equal(notice.status, "waiting")
  assert.match(notice.reason, /not a regular file.*cannot tell which writer/u)
  assert.match(git(root, ...notice.route_around.steps[0].argv.slice(3)), /120000/u)
  git(root, "restore", "--staged", "--", LOG)
  assert.deepEqual(await notices(root), [])
  assert.equal(commitPendingLogs({ root }), "committed")
  assert.equal(commitPendingLogs({ root }), "empty")
  git(root, "push", "-q", "origin", "main")
  assert.equal(count(main(LOG), "Private entry"), 1)
})

test("waiting logs: repeated changes during attribution keep the blocker without guessing or retrying forever", async t => {
  const { other: root } = await fixture()
  const bound = await mkTempDeskRoot()
  const [id] = queue(root).ids
  git(root, "update-index", "--cacheinfo", `120000,${blob(root, "elsewhere")},${LOG}`)
  const file = path.join(root, LOG)
  const read = readFileSync
  let reads = 0
  await withFs({ lstatSync: fixedLogTimes(t, file), readFileSync: (name, ...args) => {
    const data = read(name, ...args)
    if (name === file && ++reads > 1 && reads <= 4) appendFileSync(file, "A concurrent edit\n")
    return data
  } }, () => assert.equal(commitPendingLogs({ root }), "stage_failed"))
  assert.equal(reads, 3, "one publication read and at most two ownership reads")
  assert.equal((await writerNotice(bound, root, id))?.status, "unknown")
  const [blocked] = await notices(root)
  assert.equal(blocked.status, "waiting")
  assert.match(blocked.reason, /not a regular file/u)
  assert.equal(commitPendingLogs({ root }), "stage_failed")
  assert.equal((await writerNotice(bound, root, id)).status, "waiting")
})

test("waiting logs: the bound desk can inspect an unmerged log even when no writer can be identified", async () => {
  const { other: root } = await fixture()
  const bound = await mkTempDeskRoot()
  const file = path.join(root, LOG)
  const original = await fs.readFile(file)
  const [a] = queue(root).ids
  await fs.writeFile(file, original)
  const [b] = queue(root).ids
  stages(root, [[2, blob(root, "Local choice\n")], [3, blob(root, "Incoming choice\n")]])
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.equal(commitPendingLogs({ root }), "stage_failed")
    const [notice] = await notices(root)
    assert.equal(notice.status, "waiting")
    assert.equal(notice.path, LOG)
    assert.match(notice.reason, /unmerged.*Local choice.*Incoming choice.*resolve/iu)
    assert.match(notice.reason, /cannot tell which/i)
    assert.equal(notice.route_around.held, true)
    assert.deepEqual(notice.route_around.steps[0].argv.slice(-2), ["--", LOG])
    for (const id of [a, b]) {
      const pointer = await writerNotice(bound, root, id)
      assert.equal(pointer.status, "unknown")
      assert.doesNotMatch(JSON.stringify(pointer), /track\/outcome|choice|Private entry|route_around|still waiting/u)
    }
  }
  git(root, "add", LOG)
  assert.deepEqual(await notices(root), [])
  for (const id of [a, b]) assert.equal(await writerNotice(bound, root, id), undefined)
})

for (const change of ["enters another checkout", "is emptied"]) test(`waiting logs: a log that ${change} during index inspection has no remaining hold`, async () => {
  const { other: root } = await fixture()
  queue(root)
  queue(root)
  git(root, "update-index", "--cacheinfo", `120000,${blob(root, "elsewhere")},${LOG}`)
  const folder = path.dirname(path.join(root, LOG))
  let moved = false
  const spawnGit = (cmd, args, opts) => {
    const result = spawnSync(cmd, args, opts)
    if (!moved && args.includes("ls-files") && args.includes("-s")) {
      moved = true
      if (change === "is emptied") writeFileSync(path.join(root, LOG), "")
      else git(folder, "init", "-q", "-b", "main")
    }
    return result
  }
  assert.equal(commitPendingLogs({ root, spawnGit }), "stage_failed")
  assert.ok(moved)
  assert.equal(readSyncStatus({ root })?.log_conflicts, undefined)
})

test("waiting logs: a legacy receipt cannot confirm who owns a later identical append", async () => {
  const { other: root } = await fixture()
  const bound = await mkTempDeskRoot()
  const held = queue(root)
  const [a] = held.ids
  git(root, "commit", "-qm", "A", "--", LOG)
  const [b] = queue(root).ids
  git(root, "update-index", "--cacheinfo", `120000,${blob(root, "elsewhere")},${LOG}`)
  updateSyncStatus(root, process.env, { log_conflicts: [{ ...held, cause: "index_type" }] })
  const uncertain = await writerNotice(bound, root, a)
  assert.equal(uncertain?.status, "unknown")
  assert.doesNotMatch(uncertain.reason, /Private entry|track\/outcome|still waiting/u)
  assert.equal(await writerNotice(bound, root, b), undefined)
  assert.equal(commitPendingLogs({ root }), "stage_failed")
  assert.equal(await writerNotice(bound, root, a), undefined)
  assert.equal((await writerNotice(bound, root, b)).status, "waiting")
})

test("waiting logs: identical same-minute entries only notify the writer whose copy still waits", async () => {
  const { other: root } = await fixture()
  const [first] = queue(root).ids
  const staged = git(root, "hash-object", "-w", LOG).trim()
  const [second] = queue(root).ids
  const link = () => git(root, "update-index", "--cacheinfo", `120000,${blob(root, "elsewhere")},${LOG}`)
  link()
  assert.equal(commitPendingLogs({ root }), "stage_failed")
  const bound = await mkTempDeskRoot()
  const pointer = id => notices(bound, { siblingLogs: new Map([[root, { name: "other", ids: new Set([id]) }]]) })
  assert.equal((await pointer(first))[0].status, "waiting")
  assert.equal((await pointer(second))[0].status, "waiting")
  git(root, "update-index", "--cacheinfo", `100644,${staged},${LOG}`)
  git(root, "commit", "-qm", "Commit first copy")
  link()
  assert.deepEqual(await pointer(first), [])
  assert.equal((await pointer(second))[0].status, "waiting")
  assert.equal(commitPendingLogs({ root }), "stage_failed")
  assert.deepEqual(readSyncStatus({ root }).log_conflicts[0].ids, [second])
  git(root, "restore", "--staged", "--", LOG)
  assert.equal(commitPendingLogs({ root }), "committed")
  assert.equal(count(git(root, "show", `HEAD:${LOG}`), "Private entry"), 2)
  assert.deepEqual(await pointer(second), [])
})

test("waiting logs: compare only conflicting stages and withhold unreadable or private passages", async () => {
  const { other: root } = await fixture()
  queue(root)
  const mine = blob(root, `Keep ours ${"text ".repeat(120)}\n`)
  const theirs = blob(root, "Keep theirs\n")
  stages(root, [[2, mine], [3, theirs]])
  assert.equal(commitPendingLogs({ root }), "stage_failed")
  const [added] = await notices(root)
  assert.match(added.reason, /Keep ours .*….*Keep theirs/u)
  assert.doesNotMatch(added.reason, /Private entry/u)

  const base = blob(root, "Before\nMiddle\nEnd\n")
  const left = blob(root, "Before\nMiddle\nLocal draft\n")
  const right = blob(root, "Remote draft\nMiddle\nEnd\n")
  for (const versions of [
    [[1, base], [2, left]],
    [[1, base], [2, left], [3, right]],
    [[2, blob(root, "token=alpha\n")], [3, blob(root, "token=beta\n")]],
  ]) {
    stages(root, versions)
    const [held] = await notices(root)
    assert.equal(held.status, "waiting")
    assert.doesNotMatch(held.reason, /stage 2|draft|alpha|beta/u)
  }
  stages(root, [[2, mine], [3, "1".repeat(40)]])
  const [failed] = await notices(root)
  assert.equal(failed.status, "unknown")
  assert.equal(failed.route_around, undefined)
  writeFileSync(path.join(root, ".git/MERGE_HEAD"), `${git(root, "rev-parse", "HEAD").trim()}\n`)
  assert.equal(commitPendingLogs({ root }), "commit_failed")
  assert.equal(readSyncStatus({ root }).log_conflicts[0].cause, "unmerged")
})

test("waiting logs: a local rename or staged link keeps its owner's index intact", async () => {
  const { other: root } = await fixture()
  const file = "track/new/log.md"
  git(root, "mv", "track/outcome", "track/new")
  queue(root, file)
  const staged = git(root, "ls-files", "-s", "--", file)
  assert.equal(commitPendingLogs({ root }), "stage_failed")
  assert.match((await notices(root))[0].reason, /new log was staged/u)
  assert.equal(git(root, "ls-files", "-s", "--", file), staged)
  git(root, "update-index", "--cacheinfo", `120000,${blob(root, "elsewhere")},${file}`)
  assert.equal(commitPendingLogs({ root }), "stage_failed")
  assert.match((await notices(root))[0].reason, /not a regular file/u)
  git(root, "rm", "-q", "--cached", "-f", file)
  git(root, "add", "-N", file)
  assert.deepEqual(await notices(root), [])
})

test("waiting logs: an index containing only the queued entry is ready to publish", async () => {
  const { mine: root, main } = await fixture({ log: null })
  const text = entry(2, "First entry")
  await fs.writeFile(path.join(root, LOG), "Someone else's history\n")
  git(root, "add", LOG)
  queue(root, LOG, [text])
  assert.equal(commitPendingLogs({ root }), "stage_failed")
  git(root, "update-index", "--cacheinfo", `100644,${"1".repeat(40)},${LOG}`)
  assert.equal((await notices(root))[0].status, "unknown")
  await fs.writeFile(path.join(root, LOG), text)
  git(root, "add", LOG)
  assert.deepEqual(await notices(root), [])
  assert.equal(commitPendingLogs({ root }), "committed")
  assert.equal(main(LOG), text)
})

test("waiting logs: a non-file on main and a sensitive branch name never expose the destination", async () => {
  const { mine: root, other } = await fixture()
  const branch = "private0123456789"
  const link = blob(other, "private-target")
  git(other, "update-index", "--cacheinfo", `120000,${link},${LOG}`)
  git(other, "commit", "-qm", "Link")
  git(other, "push", "-q", "origin", `HEAD:${branch}`)
  git(root, "remote", "set-head", "origin", branch)
  queue(root)
  assert.equal(commitPendingLogs({ root }), "stage_failed")
  const [notice] = await notices(root)
  assert.match(notice.reason, /default branch had a symbolic link/u)
  assert.doesNotMatch(JSON.stringify(notice), /private0123456789|private-target/u)
  git(other, "update-index", "--cacheinfo", `160000,${git(other, "rev-parse", "HEAD").trim()},${LOG}`)
  git(other, "commit", "-qm", "Gitlink")
  git(other, "push", "-q", "origin", `HEAD:${branch}`)
  assert.equal(commitPendingLogs({ root }), "stage_failed")
  assert.match((await notices(root))[0].reason, /no regular log file/u)
})

test("waiting logs: the comparison budget covers staged and committed text for every queued entry", async () => {
  const { mine: root } = await fixture({ log: null })
  const history = "a".repeat(3 * 1024 * 1024)
  await fs.writeFile(path.join(root, LOG), history)
  git(root, "add", LOG)
  await fs.writeFile(path.join(root, LOG), "")
  queue(root, LOG, [entry(2, "First"), entry(3, "Second")])
  assert.equal(commitPendingLogs({ root }), "stage_failed")
  assert.match((await notices(root))[0].reason, /size limit/u)
  git(root, "commit", "-qm", "History")
  git(root, "update-index", "--cacheinfo", `120000,${blob(root, "elsewhere")},${LOG}`)
  assert.match((await notices(root))[0].reason, /size limit/u)
  const sha = git(root, "rev-parse", `HEAD:${LOG}`).trim()
  const object = git(root, "rev-parse", "--path-format=absolute", "--git-path", `objects/${sha.slice(0, 2)}/${sha.slice(2)}`).trim()
  await fs.rename(object, `${object}.unavailable`)
  const [missing] = await notices(root)
  assert.equal(missing.status, "unknown")
  assert.equal(missing.route_around, undefined)
})

test("waiting logs: missing, mismatched or removed entries have no recovery instructions", async () => {
  const { other: root } = await fixture()
  const held = queue(root)
  const other = queue(root, LOG, [logHeader("track", "outcome")])
  const empty = queue(root, LOG, [""])
  const wrong = { ...held, path: "track/other/log.md" }
  const missing = { ...held, ids: ["1-0123456789abcdef.json"] }
  const moved = { ...held, gitPath: wrong.path, path: wrong.path }
  await fs.mkdir(path.join(root, "track/other"))
  assert.deepEqual(await heldLogEntries(root, [missing, wrong, moved, other, empty]), [])
  assert.deepEqual(await heldLogEntries(await mkTempDeskRoot(), [held]), [])
  await fs.writeFile(path.join(root, LOG), "Edited by hand\n")
  assert.deepEqual(await heldLogEntries(root, [held]), [])
  await fs.rename(path.join(root, LOG), path.join(root, "moved.md"))
  assert.deepEqual(await heldLogEntries(root, [held]), [])
})

test("waiting logs: a changed, short or unreadable receipt stays unverified", async (t) => {
  const { other: root } = await fixture()
  const held = queue(root)
  const open = fs.open
  const lstat = fs.lstat
  const check = async () => {
    const [item] = await heldLogEntries(root, [held])
    assert.equal(item.unavailable, true)
  }
  const refused = t.mock.method(fs, "lstat", async () => { throw Object.assign(new Error("refused"), { code: "EACCES" }) })
  await check()
  refused.mock.restore()
  for (const method of ["stat", "read"]) {
    const changed = t.mock.method(fs, "open", async (...args) => {
      const handle = await open(...args)
      t.mock.method(handle, method, async () => method === "stat" ? { ...await lstat(args[0]), size: 0 } : { bytesRead: 0 })
      return handle
    })
    await check()
    changed.mock.restore()
  }
})

test("waiting logs: interrupted or damaged checks never disclose a sibling's path", async () => {
  const { other: root } = await fixture()
  const held = queue(root)
  const siblingLogs = new Map([[root, { name: "sibling", ids: new Set(held.ids) }]])
  const bound = await mkTempDeskRoot()
  updateSyncStatus(root, process.env, { log_conflicts: [held] })
  const signal = AbortSignal.abort()
  assert.deepEqual(await notices(bound, { signal, siblingLogs }), [])
  assert.equal((await notices(root, { signal }))[0].status, "unknown")
  const stat = statSync
  const [failed] = await withFs({ statSync: (file, ...args) => {
    if (path.basename(file) === ".git") throw new Error("private")
    return stat(file, ...args)
  } }, () => notices(bound, { siblingLogs }))
  assert.equal(failed.status, "unknown")
  assert.doesNotMatch(JSON.stringify(failed), /track|private/u)
  for (const invalid of [{ ids: [] }, { headerId: "../private" }, { placeIds: "../private" }, { placeIds: ["../private"] }, { target: "../private" }, { target: 1 }]) {
    updateSyncStatus(root, process.env, { log_conflicts: [{ ...held, ...invalid }] })
    const [damaged] = await notices(bound, { siblingLogs })
    assert.equal(damaged.status, "unknown")
    assert.doesNotMatch(JSON.stringify(damaged), /track|private/u)
  }
})

test("waiting logs: a nested desk, a disappearing checkout and a failed status write do not affect another desk", async (t) => {
  const { other: root } = await fixture()
  const nested = path.join(root, "inner")
  await fs.mkdir(nested)
  queue(root)
  git(root, "update-index", "--cacheinfo", `120000,${blob(root, "elsewhere")},${LOG}`)
  assert.equal(commitPendingLogs({ root: nested }), "stage_failed")
  assert.deepEqual(await notices(nested), [])
  const output = t.mock.method(process.stderr, "write", () => true)
  const unavailable = path.join(root, "version")
  assert.equal(commitPendingLogs({ root, env: { ...process.env, XDG_STATE_HOME: unavailable } }), "stage_failed")
  assert.match(output.mock.calls.map(call => call.arguments[0]).join(""), /waiting_logs_status_failed/u)
  output.mock.restore()
  let inspected = false
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("--git-path") && args.includes("MERGE_HEAD")) {
      inspected = true
      updateSyncStatus(root, process.env, { log_conflicts: [{ path: LOG }] })
    }
    return spawnSync(cmd, args, opts)
  }
  assert.equal(commitPendingLogs({ root, spawnGit }), "stage_failed")
  assert.ok(inspected)
  assert.equal(readSyncStatus({ root }).log_conflicts[0].ids.length, 1)
  const before = readSyncStatus({ root })
  inspected = false
  const exists = existsSync
  await withFs({ existsSync: file => !(inspected && path.basename(file) === ".git") && exists(file) },
    () => assert.equal(commitPendingLogs({ root, spawnGit: (cmd, args, opts) => {
      if (args.includes("MERGE_HEAD")) inspected = true
      return spawnSync(cmd, args, opts)
    } }), "stage_failed"))
  assert.ok(inspected)
  assert.deepEqual(readSyncStatus({ root }), before)
})

const PLACE = { name: `.desk-place-log-${"a".repeat(64)}-00000000-0000-4000-8000-000000000000.json`, text: "{}\n" }

for (const branch of ["mine", "other"]) {
  test(`waiting logs: an entry held back by its ignored or changed place says so (${branch})`, async () => {
    const { [branch]: root } = await fixture()
    const place = path.join(root, path.dirname(LOG), PLACE.name)
    const exclude = git(root, "rev-parse", "--path-format=absolute", "--git-path", "info/exclude").trim()
    await fs.mkdir(path.dirname(exclude), { recursive: true })
    writeFileSync(exclude, ".desk-place-log-*\n")
    assert.ok(isLogPlace(place))
    queue(root, LOG, undefined, { place: PLACE, occurrence: 1 })
    writeFileSync(place, PLACE.text)
    assert.equal(commitPendingLogs({ root }), "stage_failed")
    const [ignored] = await notices(root)
    assert.equal(ignored?.status, "waiting")
    assert.match(ignored.reason, /Git ignores the file beside it that says which chat wrote an entry/u)
    assert.deepEqual(ignored.route_around.steps[0].argv.slice(3), ["check-ignore", "-v", "--", path.posix.join(path.posix.dirname(LOG), PLACE.name)])
    assert.match(git(root, ...ignored.route_around.steps[0].argv.slice(3)), /:1:\.desk-place-log-\*\t/u, "the check names the rule")
    await fs.rm(place)
    assert.equal((await notices(root))[0]?.status, "waiting", "an ignored place that is gone still holds the log")
    writeFileSync(exclude, ".desk-place-log-*\n!.desk-place-log-*\n")
    assert.deepEqual(await notices(root), [], "a later rule lets it in again")
    writeFileSync(place, PLACE.text)

    writeFileSync(exclude, "")
    assert.deepEqual(await notices(root), [], "nothing holds it back any more")
    writeFileSync(place, "somebody's draft")
    assert.equal(commitPendingLogs({ root }), "stage_failed")
    assert.match((await notices(root))[0]?.reason, /somebody changed the file beside it/u)
    assert.equal(readFileSync(place, "utf8"), "somebody's draft")

    await fs.rm(place)
    assert.deepEqual(await notices(root), [], "the worker writes a missing place itself")
    assert.equal(commitPendingLogs({ root }), "committed")
    assert.equal(readFileSync(place, "utf8"), PLACE.text)
  })
}

for (const branch of ["mine", "other"]) {
  test(`waiting logs: an entry held back by an earlier entry's changed place says so (${branch})`, async () => {
    const { [branch]: root } = await fixture()
    const place = path.join(root, path.dirname(LOG), PLACE.name)
    queue(root, LOG, [entry(2, "Committed by hand")], { place: PLACE, occurrence: 1 })
    git(root, "add", LOG)
    git(root, "commit", "-qm", "By hand")
    if (branch === "mine") git(root, "push", "-q", "origin", "HEAD:main")
    writeFileSync(place, "somebody's draft")
    const { ids } = queue(root, LOG, [entry(3, "Still waiting")])
    assert.equal(commitPendingLogs({ root }), "stage_failed")
    const [held] = readSyncStatus({ root }).log_conflicts
    assert.deepEqual(held.ids, ids, "only the new entry waits")
    assert.equal(held.placeIds.length, 1)
    const [named] = await notices(root)
    assert.match(named.reason, /somebody changed the file beside it/u)
    const another = path.join(path.dirname(path.dirname(LOG)), "another", "log.md")
    await fs.mkdir(path.join(root, path.dirname(another)), { recursive: true })
    queue(root, another)
    assert.deepEqual((await notices(root)).filter(item => item.path === LOG), [named], "another card's entry leaves its writer known")
    await removeTree(path.join(root, path.dirname(another)))
    git(root, "add", "-f", place)
    git(root, "commit", "-qm", "Their copy")
    if (branch === "mine") git(root, "push", "-q", "origin", "HEAD:main")
    assert.deepEqual(await notices(root), [], "a committed place holds nothing back")
    git(root, "reset", "-q", "--soft", "HEAD~1")
    git(root, "reset", "-q", "--", place)
    if (branch === "mine") git(root, "push", "-qf", "origin", "HEAD:main")
    assert.equal((await notices(root)).length, 1)
    await fs.rm(place)
    assert.deepEqual(await notices(root), [])
    assert.equal(commitPendingLogs({ root }), "committed")
  })
}

// Long enough after the entries were logged for desk_status to name what still waits.
const later = () => Date.now() + 10 * 60_000

for (const branch of ["mine", "other"]) {
  test(`waiting logs: a committed entry whose place alone is stuck says so (${branch})`, async () => {
    const { [branch]: root } = await fixture()
    const place = path.join(root, path.dirname(LOG), PLACE.name)
    const shown = path.posix.join(path.posix.dirname(LOG), PLACE.name)
    queue(root, LOG, [entry(2, "Committed by hand")], { place: PLACE, occurrence: 1 })
    git(root, "add", LOG)
    git(root, "commit", "-qm", "By hand")
    if (branch === "mine") git(root, "push", "-q", "origin", "HEAD:main")
    writeFileSync(place, "somebody's draft")
    assert.equal(commitPendingLogs({ root }), "stage_failed")
    const [stuck, ...others] = await notices(root)
    assert.deepEqual(others, [])
    assert.ok(stuck.reason.startsWith(`The entry in ${LOG} is already committed, but ${shown} is not: somebody changed`), stuck.reason)
    assert.match(stuck.reason, /Move their copy aside\./u)
    assert.match(stuck.reason, /Don't save or change the log/u)
    assert.doesNotMatch(stuck.reason, /which writer owns/u)
    assert.equal(stuck.route_around.committed_locally_when.argv.at(-1), shown)
    assert.deepEqual(savesStillWaiting({ root, env: process.env, now: later() }), [], "a clean log is not named as a file to save")
    await fs.rm(place)
    assert.deepEqual(await notices(root), [])
    assert.equal(commitPendingLogs({ root }), "committed")
    assert.equal(readFileSync(place, "utf8"), PLACE.text)
  })

  test(`waiting logs: a place Desk could not write says so (${branch})`, async () => {
    const { [branch]: root } = await fixture()
    const place = path.join(root, path.dirname(LOG), PLACE.name)
    queue(root, LOG, undefined, { place: PLACE, occurrence: 1 })
    const write = writeFileSync
    await withFs({ writeFileSync: (file, ...args) => {
      if (path.basename(String(file)) === PLACE.name) throw Object.assign(new Error("EACCES"), { code: "EACCES" })
      return write(file, ...args)
    } }, () => assert.equal(commitPendingLogs({ root }), "stage_failed"))
    assert.equal(existsSync(place), false)
    const [stuck] = await notices(root)
    assert.match(stuck.reason, /Desk couldn't create the file beside it/u)
    assert.match(stuck.reason, /Check that Desk can write in the log's folder/u)
    assert.doesNotMatch(stuck.reason, /commit the entry locally/u, "that would leave the place behind")
    assert.equal(stuck.route_around.steps[0].argv.at(-1), path.posix.join(path.posix.dirname(LOG), PLACE.name))
    const waiting_saves = savesStillWaiting({ root, env: process.env, now: later() })
    assert.deepEqual(waiting_saves.map(save => save.path), [LOG])
    const note = conflicts => compactStatus({ status: "ok", state: "ready", root: { path: root }, waiting_saves, ...conflicts }).notes.join()
    const waiting = /has not been able to commit them yet/u
    assert.match(note({}), waiting)
    assert.doesNotMatch(note({ desk_log_conflicts: [stuck] }), waiting, "the conflict already explains why the log is waiting")
    assert.doesNotMatch(note({ desk_log_conflicts: [stuck] }), /desk_save/u, "a save can't free it")
    assert.match(note({ desk_log_conflicts: [{ ...stuck, status: "unknown" }] }), waiting)
    assert.equal(commitPendingLogs({ root }), "committed")
    assert.deepEqual(await notices(root), [])
  })
}

test("asking whether a path is ignored fails where Git has no answer", async () => {
  await assert.rejects(isIgnoredPath(await mkTempDeskRoot(), "log.md"), /Git gave no answer/u)
})

test("waiting logs: an edited heading doesn't hide a stuck place", async () => {
  const { other: root } = await fixture({ log: null })
  const heading = logHeader("track", "outcome")
  queue(root, LOG, [heading, entry(2, "First")], { place: PLACE, occurrence: 1 })
  git(root, "add", LOG)
  git(root, "commit", "-qm", "By hand")
  writeFileSync(path.join(root, path.dirname(LOG), PLACE.name), "somebody's draft")
  const file = path.join(root, LOG)
  const edit = () => writeFileSync(file, readFileSync(file, "utf8").replace(/^# Log: .*/u, "# Our log"))
  edit()
  assert.equal(commitPendingLogs({ root }), "stage_failed")
  assert.match((await notices(root))[0]?.reason, /is already committed, but .*somebody changed/u)
  queue(root, LOG, [entry(3, "Second")])
  assert.equal(commitPendingLogs({ root }), "stage_failed")
  assert.match((await notices(root))[0]?.reason, /waiting because somebody changed the file beside it/u)
})

for (const branch of ["mine", "other"]) {
  test(`waiting logs: a committed change of heading doesn't lose a stuck place (${branch})`, async () => {
    const { [branch]: root } = await fixture({ log: null })
    const place = path.join(root, path.dirname(LOG), PLACE.name)
    queue(root, LOG, [logHeader("track", "outcome"), entry(2, "First")], { place: PLACE, occurrence: 1 })
    const file = path.join(root, LOG)
    const commit = (message) => {
      git(root, "add", LOG)
      git(root, "commit", "-qm", message)
      git(root, "push", "-qf", "origin", "HEAD:main")
    }
    commit("By hand")
    writeFileSync(place, "somebody's draft")
    assert.equal(commitPendingLogs({ root }), "stage_failed")
    writeFileSync(file, readFileSync(file, "utf8").replace(/^# Log: .*/u, "# Our log"))
    commit("Our heading")
    assert.equal(commitPendingLogs({ root }), "stage_failed")
    assert.match((await notices(root))[0]?.reason, /is already committed, but .*somebody changed/u)
    await fs.rm(place)
    assert.equal(commitPendingLogs({ root }), "committed")
    assert.equal(readFileSync(place, "utf8"), PLACE.text)
    assert.deepEqual(await notices(root), [])
  })

  test(`waiting logs: a heading edited before the first commit doesn't leave the entry's place behind (${branch})`, async () => {
    const { [branch]: root } = await fixture({ log: null })
    const shown = path.posix.join(path.posix.dirname(LOG), PLACE.name)
    queue(root, LOG, [logHeader("track", "outcome"), entry(2, "First")], { place: PLACE, occurrence: 1 })
    const file = path.join(root, LOG)
    writeFileSync(file, readFileSync(file, "utf8").replace(/^# Log: .*/u, "# Our log"))
    assert.equal(commitPendingLogs({ root }), "committed")
    git(root, "fetch", "-q", "origin")
    const commits = git(root, "log", "--all", "--format=%H", "--", shown).trim().split("\n").filter(Boolean)
    assert.equal(commits.length, 1, "the place went out")
    assert.match(git(root, "show", `${commits[0]}:${LOG}`), /First/u, "in the entry's own commit")
    assert.match(readFileSync(file, "utf8"), /^\n?# Our log\n[^#]*## 2026-[^#]*First\n$/u, "their heading stays, above the entry")
  })
}

test("waiting logs: an entry taken out of the log again needs no place", async () => {
  const { other: root } = await fixture()
  const before = readFileSync(path.join(root, LOG), "utf8")
  queue(root, LOG, undefined, { place: PLACE, occurrence: 1 })
  writeFileSync(path.join(root, path.dirname(LOG), PLACE.name), "somebody's draft")
  assert.equal(commitPendingLogs({ root }), "stage_failed")
  assert.equal((await notices(root)).length, 1)
  writeFileSync(path.join(root, LOG), before)
  assert.deepEqual(await notices(root), [])
})

test("waiting logs: an unmerged log is named before its changed place", async () => {
  const { other: root } = await fixture()
  queue(root, LOG, undefined, { place: PLACE, occurrence: 1 })
  writeFileSync(path.join(root, path.dirname(LOG), PLACE.name), "somebody's draft")
  assert.equal(commitPendingLogs({ root }), "stage_failed")
  assert.match((await notices(root))[0].reason, /which chat wrote/u)
  const sha = git(root, "rev-parse", `HEAD:${LOG}`).trim()
  stages(root, [["2", sha], ["3", blob(root, "# Theirs\n")]])
  assert.match((await notices(root))[0].reason, /unmerged/u)
})

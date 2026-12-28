import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { appendFileSync, existsSync, promises as fs, statSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { heldLogEntries, logHeader, recordLogEntry, withQueuedLogs } from "../../../../../plugins/desk/mcp/src/runtime/log-entries.js"
import { logConflictFields } from "../../../../../plugins/desk/mcp/src/runtime/log-conflicts.js"
import { commitPendingLogs, readSyncStatus, updateSyncStatus } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { mkTempDeskRoot } from "../tools/_helpers.js"
import { entry, fixture, git, LOG, withFs } from "../tools/_stale_checkouts.js"

function queue(root, file = LOG, texts = [entry(2, "Private entry")]) {
  const ids = new Set()
  withQueuedLogs(ids, () => recordLogEntry(root, file, texts))
  appendFileSync(path.join(root, file), texts.join(""))
  return { path: file, gitPath: file, ids: [...ids] }
}

const notices = async (root, options) => (await logConflictFields({ root, excerpts: true, ...options })).desk_log_conflicts ?? []
const blob = (root, text) => {
  writeFileSync(path.join(root, "version"), text)
  return git(root, "hash-object", "-w", "version").trim()
}

function stages(root, versions) {
  const input = [`0 ${"0".repeat(40)}\t${LOG}`, ...versions.map(([stage, sha]) => `100644 ${sha} ${stage}\t${LOG}`), ""].join("\n")
  const result = spawnSync("git", ["-C", root, "update-index", "--index-info"], { input, encoding: "utf8" })
  assert.equal(result.status, 0, result.stderr)
}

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
  const wrong = { ...held, path: "track/other/log.md" }
  const missing = { ...held, ids: ["1-0123456789abcdef.json"] }
  const moved = { ...held, gitPath: wrong.path, path: wrong.path }
  await fs.mkdir(path.join(root, "track/other"))
  assert.deepEqual(await heldLogEntries(root, [missing, wrong, moved, other]), [])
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
  for (const invalid of [{ ids: [] }, { target: "../private" }, { target: 1 }]) {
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

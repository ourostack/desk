import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { appendFileSync, chmodSync, promises as fs, readdirSync, readFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { desk_save } from "../../../../../plugins/desk/mcp/src/tools/desk-save.js"
import { task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { commitWaitingLogs, waitingLogs } from "../../../../../plugins/desk/mcp/src/runtime/append-lane.js"
import { adoptOlderEntries, otherTextState, recordLogEntry } from "../../../../../plugins/desk/mcp/src/runtime/log-entries.js"
import { clearLogsPending, commitPendingLogs, logsMayBePending, markLogsPending, readSyncStatus, syncStatusPath } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { bootOnce } from "../../../../../plugins/desk/mcp/src/runtime/boot.js"
import { formatBootText } from "../../../../../plugins/desk/mcp/src/runtime/boot-text.js"
import { compactStatus } from "../../../../../plugins/desk/mcp/src/runtime/status-compact.js"
import { createDeskSession } from "../../../../../plugins/desk/mcp/src/runtime/desk-session.js"
import { callTool, logConflictFields, waitForStatusInspection } from "../../../../../plugins/desk/mcp/src/server.js"
import { mkTempDeskRoot } from "./_helpers.js"
import { assertRoute } from "./_route_around.js"
import { sessionClosed } from "../runtime/_session_closed.js"
import { syncWorkspace } from "../../../../../plugins/desk/mcp/src/runtime/session-sync.js"
import { beforeWrite, textMadeFrom } from "../../../../../plugins/desk/mcp/src/util/newer-text.js"
import { git, push, LOG, CARD, HEADER, entry, fixture, log, count, withFs } from "./_stale_checkouts.js"

// The worker that publishes log entries, on a branch that main has moved past: each entry goes out once, and drafts stay here (#3644).

const nextReply = async (root, options = {}) => {
  const reply = await callTool({ deskRoot: root, name: "desk_ready", input: {}, ...options })
  assert.ok(!reply.isError, reply.content[0].text)
  return JSON.parse(reply.content[0].text)
}

test("one log that can't be joined doesn't hold up the others", async () => {
  const { mine, other, main } = await fixture()
  // On main the log is now a link, which has no entries to join.
  await fs.writeFile(path.join(other, "target"), "elsewhere.md")
  git(other, "update-index", "--cacheinfo", `120000,${git(other, "hash-object", "-w", "target").trim()},${LOG}`)
  git(other, "commit", "-qm", "Another session")
  git(other, "push", "-q", "origin", "main")
  await fs.mkdir(path.join(mine, "track/second"), { recursive: true })
  await fs.writeFile(path.join(mine, "track/second/task.md"), CARD)
  await log(mine, "My entry")
  await task_update({ deskRoot: mine, input: { track: "track", slug: "second", log: "Second task entry" }, schedulePush: push })
  assert.equal(commitPendingLogs({ root: mine }), "committed")
  assert.deepEqual(waitingLogs(mine), [LOG], "it still waits")
  assert.match(main("track/second/log.md"), /Second task entry/u)
  assert.equal(main(LOG), "elsewhere.md")
  const reply = await nextReply(mine)
  assert.equal(reply.desk_log_conflicts?.length, 1)
  const [notice] = reply.desk_log_conflicts
  assert.match(notice.reason, /origin\/main.*symbolic link.*regular file/u)
  assert.doesNotMatch(JSON.stringify(notice), /elsewhere\.md|restore|checkout|second|My entry/u)
  assertRoute(notice.route_around)
  const status = await nextReply(mine, { name: "desk_status" })
  assert.deepEqual(compactStatus(status).desk_log_conflicts, [notice])
  assert.equal((await nextReply(mine, { person: "another-member" })).desk_log_conflicts, undefined)
  assert.equal((await nextReply(mine, { env: { ...process.env, DESK_HOSTED: "1" } })).desk_log_conflicts, undefined)
  assert.equal((await nextReply(mine, { env: { ...process.env, DESK_READ_ONLY_CHILD: "1" } })).desk_log_conflicts, undefined)
  assert.equal((await nextReply(other)).desk_log_conflicts, undefined)
  assert.equal(commitWaitingLogs(mine), "stage_failed", "nothing else waits")
  assert.match(await fs.readFile(path.join(mine, LOG), "utf8"), /My entry/u)
  const staged = "track/third/log.md"
  await fs.mkdir(path.dirname(path.join(mine, staged)))
  await fs.writeFile(path.join(mine, staged), "Staged history\n")
  git(mine, "add", staged)
  const pending = entry(3, "Still waiting")
  recordLogEntry(mine, staged, [pending])
  appendFileSync(path.join(mine, staged), pending)
  assert.equal(commitPendingLogs({ root: mine }), "stage_failed")
  assert.deepEqual((await nextReply(mine)).desk_log_conflicts.map(item => item.path).sort(), [LOG, staged])
  git(mine, "commit", "-qm", "Save entry locally", "--", LOG)
  const after = (await nextReply(mine)).desk_log_conflicts
  assert.deepEqual(after.map(item => [item.path, item.status]), [[staged, "waiting"]])
  assert.doesNotMatch(JSON.stringify(after), /symbolic link|My entry|was published/u)
  git(mine, "update-index", "--cacheinfo", `120000,${git(mine, "rev-parse", `origin/main:${LOG}`).trim()},${LOG}`)
  assert.match(await fs.readFile(path.join(mine, LOG), "utf8"), /My entry/u)
  assert.deepEqual((await nextReply(mine)).desk_log_conflicts, after, "a new index blocker cannot revive the committed entry")
  assert.deepEqual(waitingLogs(mine), [staged])
  assert.equal(main(LOG), "elsewhere.md")
})

for (const diverged of [false, true]) test(`a draft in a log main has newer entries for stays out of the commit and holds up nothing, on a branch ${diverged ? "with its own commits" : "that is only behind"}`, async () => {
  const { mine, theirs, main } = await fixture({ diverged })
  await theirs(LOG, (text) => text + entry(2, "Their entry"))
  await fs.appendFile(path.join(mine, LOG), "\nSomebody's draft\n")
  await log(mine, "My entry")
  await fs.mkdir(path.join(mine, "track/second"), { recursive: true })
  await fs.writeFile(path.join(mine, "track/second/task.md"), CARD)
  await task_update({ deskRoot: mine, input: { track: "track", slug: "second", log: "Second task entry" }, schedulePush: push })
  assert.equal(commitWaitingLogs(mine), "committed")
  assert.match(main("track/second/log.md"), /Second task entry/u)
  assert.match(await fs.readFile(path.join(mine, LOG), "utf8"), /Their entry[\s\S]*Somebody's draft[\s\S]*My entry/u)
  assert.equal(git(mine, "diff", "--cached", "--name-only"), "")
  await theirs(LOG, (text) => text.replace("My entry", "My entry, redacted"))
  await log(mine, "My later entry")
  commitWaitingLogs(mine)
  commitWaitingLogs(mine)
  for (const text of ["Seed entry", "Their entry", "My entry, redacted", "My later entry"]) assert.equal(count(main(LOG), `\n${text}\n`), 1, text)
  assert.doesNotMatch(main(LOG), /draft|My entry\n/u)
  assert.match(await fs.readFile(path.join(mine, LOG), "utf8"), /Somebody's draft/u)
})

test("a log committed on the branch keeps each entry once, here and on main, and doesn't publish this branch's own text", async () => {
  const { mine, theirs, main } = await fixture({ diverged: true })
  await fs.appendFile(path.join(mine, LOG), "\nMy own paragraph\n")
  await log(mine, "Entry A")
  assert.equal(commitWaitingLogs(mine), "committed")
  git(mine, "commit", "-qam", "Save the log here")
  await theirs(LOG, (text) => text + entry(2, "Their entry"))
  await log(mine, "Entry B")
  assert.equal(commitWaitingLogs(mine), "committed")
  const here = await fs.readFile(path.join(mine, LOG), "utf8")
  for (const text of ["Seed entry", "Entry A", "Their entry", "Entry B"]) assert.deepEqual([count(here, `\n${text}\n`), count(main(LOG), `\n${text}\n`)], [1, 1], text)
  assert.doesNotMatch(main(LOG), /My own paragraph/u)
  assert.equal(count(here, "My own paragraph"), 1)
})

test("text staged on the branch and committed there is not published by the worker", async () => {
  const { mine, theirs, main } = await fixture()
  await fs.appendFile(path.join(mine, LOG), "\nMy own paragraph\n")
  git(mine, "add", LOG)
  await log(mine, "Entry A")
  git(mine, "commit", "-qm", "My paragraph")
  await theirs(LOG, (text) => text + entry(2, "Their entry"))
  assert.equal(commitWaitingLogs(mine), "committed")
  assert.doesNotMatch(main(LOG), /My own paragraph/u)
  assert.match(main(LOG), /Their entry[\s\S]*Entry A/u)
})

test("each entry is published once, and then nothing waits, when main started the log with another header", async () => {
  const { mine, origin, theirs, main } = await fixture({ log: null })
  await log(mine, "Entry A")
  await fs.appendFile(path.join(mine, LOG), "\ndraft\n")
  await log(mine, "Entry B")
  await theirs(LOG, () => "# Notes\n\nStarted by hand\n")
  const before = Number(git(origin, "rev-list", "--count", "main"))
  assert.deepEqual([commitWaitingLogs(mine), waitingLogs(mine), commitWaitingLogs(mine)], ["committed", [], "empty"])
  assert.equal(Number(git(origin, "rev-list", "--count", "main")), before + 1)
  for (const text of ["Entry A", "Entry B"]) assert.equal(count(main(LOG), text), 1, text)
  assert.doesNotMatch(main(LOG), /draft/u)
})

test("a branch that shares no commit with main has its log read from the branch itself", async () => {
  const { mine } = await fixture()
  git(mine, "switch", "-q", "--orphan", "unrelated")
  git(mine, "commit", "-q", "--allow-empty", "-m", "Unrelated")
  assert.equal(textMadeFrom({ top: mine, file: LOG, onto: "refs/remotes/origin/main", spawnGit: spawnSync }), "HEAD")
})

test("a draft over the same lines main changed is left as it is, and Desk's entry still goes out once", async () => {
  const { mine, theirs, main } = await fixture()
  await theirs(LOG, (text) => text.replace("Seed entry", "Seed entry, theirs"))
  await fs.writeFile(path.join(mine, LOG), (await fs.readFile(path.join(mine, LOG), "utf8")).replace("Seed entry", "Seed entry, draft"))
  await log(mine, "My entry")
  const here = await fs.readFile(path.join(mine, LOG), "utf8")
  assert.deepEqual([commitPendingLogs({ root: mine }), commitWaitingLogs(mine)], ["committed", "empty"])
  assert.match(main(LOG), /Seed entry, theirs[\s\S]*My entry/u)
  assert.doesNotMatch(main(LOG), /draft/u)
  assert.equal(await fs.readFile(path.join(mine, LOG), "utf8"), here)
  assert.equal(git(mine, "diff", "--cached"), "")
  assert.equal((await nextReply(mine)).desk_log_conflicts, undefined)
})

test("a same-line edit committed with its entry on a divergent branch is no longer a worker wait", async () => {
  const { mine, theirs, main } = await fixture({ diverged: true })
  await theirs(LOG, text => text.replace("Seed entry", "Their ruling"))
  await fs.writeFile(path.join(mine, LOG), HEADER + entry(1, "My ruling"))
  await log(mine, "My entry")
  git(mine, "commit", "-qam", "Save on this branch")
  assert.equal(commitPendingLogs({ root: mine }), "empty")
  assert.deepEqual(waitingLogs(mine), [])
  assert.match(git(mine, "show", `HEAD:${LOG}`), /My ruling[\s\S]*My entry/u)
  assert.match(main(LOG), /Their ruling/u)
  assert.doesNotMatch(main(LOG), /My ruling|My entry/u)
  assert.equal((await nextReply(mine)).desk_log_conflicts, undefined)
})

test("an entry somebody commits on the branch before Desk publishes it goes to main with the branch, and later ones still go out", async () => {
  const { mine, main } = await fixture({ diverged: true })
  await log(mine, "Entry A")
  commitWaitingLogs(mine)
  await log(mine, "Entry B")
  git(mine, "commit", "-qam", "My own save")
  await log(mine, "Entry C")
  assert.equal(commitPendingLogs({ root: mine }), "committed")
  assert.deepEqual(waitingLogs(mine), [])
  assert.equal((await nextReply(mine)).desk_log_conflicts, undefined)
  const here = await fs.readFile(path.join(mine, LOG), "utf8")
  for (const text of ["Seed entry", "Entry A", "Entry C"]) assert.deepEqual([count(main(LOG), `\n${text}\n`), count(here, `\n${text}\n`)], [1, 1], text)
  assert.doesNotMatch(main(LOG), /Entry B/u)
})

test("a log main doesn't have goes out whole, and waits while its new folder is only staged", async () => {
  const { mine, theirs, main } = await fixture({ diverged: true })
  const moved = "track/result/log.md"
  const write = (text) => task_update({ deskRoot: mine, input: { track: "track", slug: "result", log: text }, schedulePush: push })
  git(mine, "mv", "track/outcome", "track/result")
  await write("Entry A")
  const unread = (command, args, options) => (args.includes("--filters") ? { status: 1, stdout: "", stderr: "no" } : spawnSync(command, args, options))
  assert.deepEqual([commitPendingLogs({ root: mine }), commitPendingLogs({ root: mine, spawnGit: unread })], ["stage_failed", "stage_failed"])
  const [notice] = (await nextReply(mine)).desk_log_conflicts
  assert.equal(notice.path, moved)
  assert.match(notice.reason, /staged.*commit/iu)
  assertRoute(notice.route_around)
  assert.doesNotMatch(JSON.stringify(notice), /Entry A|Seed entry|restore|checkout/u)
  git(mine, "commit", "-qm", "Rename")
  assert.equal((await nextReply(mine)).desk_log_conflicts, undefined, "the staged change is now committed")
  const offline = (cmd, args, opts) => args.includes("fetch") ? { status: 1, stdout: "", stderr: "offline" } : spawnSync(cmd, args, opts)
  assert.equal(commitPendingLogs({ root: mine, spawnGit: offline }), "commit_failed")
  assert.equal((await nextReply(mine)).desk_log_conflicts, undefined, "a failed fetch isn't a staged rename")
  assert.equal(commitPendingLogs({ root: mine }), "committed")
  assert.equal(readSyncStatus({ root: mine }).log_conflicts, undefined)
  assert.equal((await nextReply(mine)).desk_log_conflicts, undefined)
  await theirs(moved, (text) => text + entry(4, "Their entry"))
  await write("Entry B")
  assert.equal(commitWaitingLogs(mine), "committed")
  for (const text of ["Append-only.", "Seed entry", "Entry A", "Their entry", "Entry B"]) assert.equal(count(main(moved), `\n${text}\n`), 1, text)
})

async function siblingSessions(t, root) {
  const bound = await mkTempDeskRoot()
  const registry = path.join(bound, "desks.md")
  await fs.writeFile(registry, `| desk | local path | repo |\n|---|---|---|\n| sibling | ${root} | sample/sibling |\n`)
  const env = { ...process.env, DESK: bound, DESK_REGISTRY: registry }
  const open = async (verify = logConflictFields) => {
    const base = await mkTempDeskRoot()
    const session = createDeskSession({
      args: { person: null }, env, deskStateDir: path.join(base, "state"), readinessStateHome: path.join(base, "readiness"),
      resolveInputs: async () => ({ root: { root: bound, source: "explicit-root" }, activation: { activationStatus: null,
        readinessPolicy: { lexical: "required", semantic: "unsupported", write_authority: "workspace", authority_provider: null, root: "workspace" }, stateBranch: null } }),
      loadRuntime: async () => ({ runtimeServer: { callTool, logConflictFields: verify, waitForStatusInspection,
        createSearchEngine: () => ({ warm() {}, searchStatus: () => ({ state: "idle" }), async close() {} }) }, runtimeStatus: { state: "ready" } }),
    })
    t.after(() => sessionClosed({ session }))
    await session.admission.refresh()
    return async (name, input) => JSON.parse((await session.callTool({ name, input })).content[0].text)
  }
  return { open, env }
}

test("the detached worker and startup report a staged new log only to the session that queued it and its own desk", async (t) => {
  const { origin, main } = await fixture()
  const root = path.join(await fs.realpath(path.dirname(origin)), "sibling")
  git(path.dirname(origin), "clone", "-q", origin, root)
  git(root, "config", "user.email", "test@example.com")
  git(root, "config", "user.name", "Test")
  git(root, "switch", "-qc", "work")
  const { open, env } = await siblingSessions(t, root)
  let stalled
  const owner = await open(options => {
    if (stalled) return logConflictFields(options)
    stalled = options.signal
    return new Promise(resolve => {
      const timer = setTimeout(resolve, 2000)
      stalled.addEventListener("abort", () => { clearTimeout(timer); resolve({}) }, { once: true })
    })
  })
  const other = await open()
  const moved = "track/result/log.md"
  git(root, "mv", "track/outcome", "track/result")
  const staged = git(root, "ls-files", "-s", "--", moved)
  const input = { desk: "sibling", track: "track", slug: "result", log: "Private entry" }
  const written = await owner("task_update", input)
  assert.equal(written.commit, "queued")
  assert.equal(written.desk_log_conflicts?.[0].status, "unknown")
  assert.equal(stalled.aborted, true)
  await t.waitFor(() => assert.equal(readSyncStatus({ root, env })?.log_conflicts?.length, 1), { timeout: 90_000, interval: 100 })
  assert.equal(git(root, "ls-files", "-s", "--", moved), staged)
  assert.equal((await other("desk_ready")).desk_log_conflicts, undefined)
  const notice = (await owner("desk_ready")).desk_log_conflicts
  assert.match(notice?.[0].reason ?? "", /sibling/u)
  assert.doesNotMatch(JSON.stringify(notice), /Private entry|Seed entry|track\/result/u)
  assert.doesNotMatch(JSON.stringify(readSyncStatus({ root, env })), /Private entry|Seed entry/u)
  await fs.mkdir(path.join(root, "_meta"), { recursive: true })
  await fs.mkdir(path.join(root, "_archive"), { recursive: true })
  const boot = await bootOnce({
    env: { ...env, DESK: root }, cwd: root, homeDir: root, gh: async () => ({ code: 0, stdout: "", stderr: "" }),
    jq: async () => ({ code: 0, stdout: "jq-1.7\n", stderr: "" }), migrationsFn: async () => [],
    cardGuardFn: () => ({ state: "skipped" }), backgroundFetchFn: () => {}, staleDeskFn: () => null,
    otherSessionsFn: () => null, pluginUpdateFn: () => null, releaseAlertFn: () => null,
  })
  assert.match(formatBootText(boot), /track\/result\/log\.md.*staged.*git .*diff .*commit/u)
  git(root, "commit", "-qm", "Rename")
  assert.equal(commitPendingLogs({ root, env }), "committed")
  assert.equal(count(main(moved), "Private entry"), 1)
  assert.equal((await owner("desk_ready")).desk_log_conflicts, undefined)
  assert.equal((await nextReply(root)).desk_log_conflicts, undefined)
})

test("where Git checks files out with carriage returns, a draft holds up nothing and main keeps its line endings", async () => {
  const { mine, theirs, main } = await fixture({ diverged: true })
  git(mine, "config", "core.autocrlf", "true")
  await fs.rm(path.join(mine, LOG))
  git(mine, "checkout", "--", LOG)
  await theirs(LOG, (text) => text + entry(2, "Their entry"))
  await fs.appendFile(path.join(mine, LOG), "\r\ndraft\r\n")
  for (const text of ["Entry A", "Entry B"]) {
    await log(mine, text)
    assert.equal(commitWaitingLogs(mine), "committed")
    assert.equal(count(main(LOG), `\n${text}\n`), 1)
  }
  assert.doesNotMatch(main(LOG), /draft|\r/u)
  // Desk's newest lines get their carriage returns when the file is next written.
  const here = (await fs.readFile(path.join(mine, LOG), "utf8")).replaceAll("\r\n", "\n")
  for (const text of ["Seed entry", "Their entry", "draft", "Entry A", "Entry B"]) assert.equal(count(here, `\n${text}\n`), 1, text)
})

for (const at of ["fetch", "push"]) test(`two workers at once lose nothing when the second runs during the first's ${at}`, async () => {
  const { mine, theirs, main } = await fixture({ diverged: true })
  await theirs(LOG, (text) => text + entry(2, "Their entry"))
  await log(mine, "My entry")
  let ran = false
  const second = (command, args, options) => {
    if (!ran && args.includes(at)) {
      ran = true
      assert.equal(commitWaitingLogs(mine), "committed")
    }
    return spawnSync(command, args, options)
  }
  assert.equal(commitWaitingLogs(mine, second), "committed")
  for (const text of ["Seed entry", "Their entry", "My entry"]) assert.equal(count(main(LOG), `\n${text}\n`), 1, text)
})

test("an entry corrected on main stays corrected on a branch that committed its own text in the log", async () => {
  const { mine, theirs, main } = await fixture({ diverged: true })
  await fs.appendFile(path.join(mine, LOG), entry(2, "By hand"))
  git(mine, "commit", "-qam", "By hand")
  await log(mine, "My secret")
  assert.equal(commitWaitingLogs(mine), "committed")
  await theirs(LOG, (text) => text.replace("My secret", "Redacted"))
  await log(mine, "Entry A")
  assert.equal(commitWaitingLogs(mine), "committed")
  await desk_save({ deskRoot: mine, input: { paths: [LOG], message: "Save" }, schedulePush: push })
  assert.match(main(LOG), /Redacted[\s\S]*Entry A/u)
  assert.doesNotMatch(main(LOG), /My secret/u)
})

test("a log Git can't read back after publishing stays as it is on disk, and the next entry catches it up", async () => {
  const { mine, theirs, main } = await fixture({ diverged: true })
  await theirs(LOG, (text) => text + entry(2, "Their entry"))
  await log(mine, "Entry A")
  const file = path.join(mine, LOG)
  const before = await fs.readFile(file, "utf8")
  let pushed = false
  const unread = (command, args, options) => {
    pushed ||= args.includes("push")
    return pushed && args.includes("--filters") ? { status: 1, stdout: "", stderr: "no" } : spawnSync(command, args, options)
  }
  assert.equal(commitWaitingLogs(mine, unread), "committed")
  assert.equal(await fs.readFile(file, "utf8"), before)
  await log(mine, "Entry B")
  assert.equal(commitWaitingLogs(mine), "committed")
  const here = await fs.readFile(file, "utf8")
  for (const text of ["Their entry", "Entry A", "Entry B"]) assert.deepEqual([count(main(LOG), `\n${text}\n`), count(here, `\n${text}\n`)], [1, 1], text)
})

async function unmergedLog() {
  const seed = HEADER + entry(1, "One\nTwo\nThree\nFour\nFive\nSix\nSeven\nEight\nNine\nTen\nSeed entry")
  const { mine, other, theirs, main } = await fixture({ log: seed })
  const early = "Independent edits ".repeat(40)
  const shared = "Shared preamble ".repeat(40)
  await theirs(LOG, text => text.replace("Five", early).replace("Seed entry", `${shared}Theirs token=remote-example`))
  await fs.writeFile(path.join(mine, LOG), seed.replace("One", early).replace("Seed entry", `${shared}Mine token=local-example`))
  git(mine, "commit", "-qam", "Mine")
  git(mine, "fetch", "-q")
  spawnSync("git", ["-C", mine, "merge", "-q", "origin/main"])
  await log(mine, "My entry")
  return { mine, other, main }
}

test("a log in conflict on the branch waits until the conflict is settled", async () => {
  const { mine, main } = await unmergedLog()
  const before = main(LOG)
  assert.equal(commitPendingLogs({ root: mine }), "stage_failed")
  assert.equal(main(LOG), before)
  const [notice] = (await nextReply(mine)).desk_log_conflicts
  assert.equal(notice.path, LOG)
  assert.match(notice.reason, /Git.*unmerged.*resolve/iu)
  assertRoute(notice.route_around)
  assert.match(git(mine, ...notice.route_around.steps[0].argv.slice(3)), /Mine[\s\S]*Theirs/u)
  assert.match(notice.reason, /Mine.*Theirs/u)
  assert.doesNotMatch(JSON.stringify(notice), /Independent edits|remote-example|local-example|My entry|restore|checkout/u)
  assert.doesNotMatch(JSON.stringify(readSyncStatus({ root: mine })), /Mine|Theirs|example|My entry/u)
  assert.doesNotMatch(JSON.stringify(await nextReply(mine, { name: "desk_status" })), /Mine token|Theirs token|remote-example|local-example/u)
  git(mine, "add", LOG)
  assert.equal((await nextReply(mine)).desk_log_conflicts, undefined, "Git no longer has conflict stages")
  assert.equal(commitPendingLogs({ root: mine }), "committed")
  assert.equal((await nextReply(mine)).desk_log_conflicts, undefined)
  assert.equal(count(main(LOG), "\nMy entry\n"), 1)
  assert.doesNotMatch(main(LOG), /Mine|<<<|>>>/u)
})

test("an unrelated write to a registered sibling never returns its conflict or excerpts", async (t) => {
  const { mine: worktree } = await unmergedLog()
  const mine = await fs.realpath(worktree)
  const { open, env } = await siblingSessions(t, mine)
  const first = await open()
  const second = await open()
  // A linked checkout starts no detached worker. Run its pending batch here.
  markLogsPending({ root: mine, env })
  const input = { desk: "sibling", track: "track", slug: "outcome", log: "Private" }
  assert.equal((await first("task_update", input)).commit, "queued")
  assert.equal(commitPendingLogs({ root: mine, env }), "stage_failed")
  assert.match((await nextReply(mine)).desk_log_conflicts[0].reason, /Mine.*Theirs/u)
  await fs.mkdir(path.join(mine, "track/second"))
  await fs.writeFile(path.join(mine, "track/second/task.md"), CARD)
  const write = session => session("task_update", { ...input, slug: "second", log: "Another task" })
  const unrelated = await write(second)
  assert.equal(unrelated.commit, "queued")
  assert.equal(unrelated.desk_log_conflicts, undefined)
  const owner = await write(first)
  assert.match(owner.desk_log_conflicts?.[0].reason ?? "", /you queued in sibling/u)
  for (const answer of [unrelated, owner]) assert.doesNotMatch(JSON.stringify(answer), /track\/outcome|Mine|Theirs|Shared preamble|Private|route_around/u)
})

test("finishing a merge with the entry commits it here, not on the default branch", async () => {
  const { mine, main } = await unmergedLog()
  assert.equal(commitPendingLogs({ root: mine }), "stage_failed")
  const [notice] = (await nextReply(mine)).desk_log_conflicts
  const file = path.join(mine, LOG)
  const text = await fs.readFile(file, "utf8")
  await fs.writeFile(file, text.replace(/<<<<<<<[^]*?>>>>>>>[^\n]*/u, "Both rulings"))
  git(mine, "add", LOG)
  git(mine, "commit", "-qm", "Finish merge")
  assert.match(git(mine, "show", `HEAD:${LOG}`), /My entry/u)
  assert.equal((await nextReply(mine)).desk_log_conflicts, undefined)
  assert.equal(commitPendingLogs({ root: mine }), "empty")
  assert.doesNotMatch(main(LOG), /My entry/u)
  assert.match(notice.route_around.steps[1].step, /publish.*branch/iu)
  assert.doesNotMatch(notice.reason, /Start Desk again to retry/u)
})

test("two workers reporting the same staged path keep both writers' receipts", async () => {
  const { mine } = await fixture()
  git(mine, "mv", "track/outcome", "track/result")
  const file = "track/result/log.md"
  const original = git(mine, "rev-parse", `:${file}`).trim()
  git(mine, "update-index", "--cacheinfo", `120000,${original},${file}`)
  const add = text => {
    recordLogEntry(mine, file, [text])
    appendFileSync(path.join(mine, file), text)
  }
  add(entry(2, "First"))
  let interleaved = false
  const race = (cmd, args, opts) => {
    if (!interleaved && args.includes("rev-parse")) {
      interleaved = true
      commitPendingLogs({ root: mine })
      git(mine, "update-index", "--cacheinfo", `100644,${original},${file}`)
      add(entry(3, "Second"))
    }
    return spawnSync(cmd, args, opts)
  }
  assert.equal(commitPendingLogs({ root: mine, spawnGit: race }), "stage_failed")
  assert.ok(interleaved)
  const [held] = readSyncStatus({ root: mine }).log_conflicts
  assert.equal(new Set(held.ids).size, 2)
  assert.match((await nextReply(mine)).desk_log_conflicts?.[0].reason ?? "", /new log was staged/u)
  for (const id of held.ids) {
    const siblingLogs = new Map([[mine, { name: "other", ids: new Set([id]) }]])
    const reply = await nextReply(await mkTempDeskRoot(), { statusContext: { siblingLogs } })
    assert.match(reply.desk_log_conflicts[0].reason, /other/u)
  }
})

test("a late unmerged observation cannot hide a current link on main from either writer", async () => {
  const { mine, other } = await unmergedLog()
  const unmerged = git(mine, "ls-files", "--unmerged", "--", LOG)
  const [first] = readdirSync(git(mine, "rev-parse", "--path-format=absolute", "--git-path", "desk-log-entries").trim())
  await fs.writeFile(path.join(other, "target"), "elsewhere.md")
  git(other, "update-index", "--cacheinfo", `120000,${git(other, "hash-object", "-w", "target").trim()},${LOG}`)
  git(other, "commit", "-qm", "Link on main")
  git(other, "push", "-q", "origin", "main")
  let raced = false
  const race = (cmd, args, opts) => {
    const result = spawnSync(cmd, args, opts)
    if (!raced && args.includes("ls-files") && args.includes("-s")) {
      raced = true
      assert.match(result.stdout, / 2\ttrack\/outcome\/log\.md/u)
      git(mine, "add", LOG)
      const text = entry(3, "Second")
      recordLogEntry(mine, LOG, [text])
      appendFileSync(path.join(mine, LOG), text)
      assert.equal(commitPendingLogs({ root: mine }), "stage_failed")
      assert.equal(readSyncStatus({ root: mine }).log_conflicts[0].cause, "link")
    }
    return result
  }
  assert.equal(commitPendingLogs({ root: mine, spawnGit: race }), "stage_failed")
  assert.ok(raced)
  const [held] = readSyncStatus({ root: mine }).log_conflicts
  assert.equal(new Set(held.ids).size, 2)
  assert.match((await nextReply(mine)).desk_log_conflicts?.[0].reason ?? "", /origin\/main.*symbolic link/u)
  for (const id of held.ids) {
    const siblingLogs = new Map([[mine, { name: "other", ids: new Set([id]) }]])
    const reply = await nextReply(await mkTempDeskRoot(), { statusContext: { siblingLogs } })
    assert.equal(reply.desk_log_conflicts?.[0].status, "waiting")
  }
  // Only the first entry was staged. A later conflict on the same log still concerns the second writer.
  git(mine, "commit", "-qm", "Commit only the staged entry")
  assert.ok(held.ids.includes(first))
  const staged = spawnSync("git", ["-C", mine, "update-index", "--index-info"], {
    input: `0 ${"0".repeat(40)}\t${LOG}\n${unmerged}`, encoding: "utf8",
  })
  assert.equal(staged.status, 0, staged.stderr)
  assert.match((await nextReply(mine)).desk_log_conflicts[0].reason, /unmerged/u)
  for (const id of held.ids) {
    const siblingLogs = new Map([[mine, { name: "other", ids: new Set([id]) }]])
    const reply = await nextReply(await mkTempDeskRoot(), { statusContext: { siblingLogs } })
    assert.equal(reply.desk_log_conflicts?.[0].status, id === first ? undefined : "waiting")
  }
})

test("a missing status is quiet but an unreadable or malformed one cannot say the log is clear", async () => {
  const root = await mkTempDeskRoot()
  const file = syncStatusPath({ root })
  assert.equal((await logConflictFields({ root })).desk_log_conflicts, undefined)
  await fs.mkdir(path.dirname(file), { recursive: true })
  const check = async () => {
    const [notice] = (await logConflictFields({ root })).desk_log_conflicts ?? []
    assert.equal(notice?.status, "unknown")
    assert.match(notice.reason, /desk_ready/u)
    assert.doesNotMatch(JSON.stringify(notice), /Private|route_around|commit/u)
  }
  for (const data of ["{", '{"log_conflicts":"Private"}', '{"log_conflicts":[null]}']) {
    await fs.writeFile(file, data)
    await check()
  }
  await fs.writeFile(file, "{}")
  const read = readFileSync
  await withFs({ readFileSync: (path, ...args) => {
    if (path === file) throw Object.assign(new Error("Private"), { code: "EACCES" })
    return read(path, ...args)
  } }, check)
})

test("checking a large waiting log does not scan unrelated receipts or block the request thread", async (t) => {
  const { mine } = await fixture()
  git(mine, "mv", "track/outcome", "track/result")
  await task_update({ deskRoot: mine, input: { track: "track", slug: "result", log: "Private" }, schedulePush: push })
  assert.equal(commitPendingLogs({ root: mine }), "stage_failed")
  const file = path.join(mine, "track/result/log.md")
  await fs.truncate(file, 16 * 1024 * 1024)
  const read = readFileSync
  const list = readdirSync
  const blocked = []
  const pause = name => {
    blocked.push(name)
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250)
  }
  const result = await withFs({
    readdirSync: (folder, ...args) => {
      if (String(folder).endsWith("desk-log-entries")) pause("scan")
      return list(folder, ...args)
    },
    readFileSync: (name, ...args) => {
      if (String(name) === file || String(name).includes("desk-log-entries")) pause("read")
      return read(name, ...args)
    },
  }, async () => {
    const start = performance.now()
    const check = logConflictFields({ root: mine })
    await new Promise(resolve => setImmediate(resolve))
    const elapsed = performance.now() - start
    t.diagnostic(`Next event loop turn after ${elapsed.toFixed(1)} ms`)
    assert.ok(elapsed < 200, `log verification blocked the next turn for ${elapsed} ms`)
    return check
  })
  assert.deepEqual(blocked, [])
  assert.equal(result.desk_log_conflicts?.[0].status, "unknown")
  assert.match(result.desk_log_conflicts[0].reason, /size limit/u)
})

test("an aborted log check retires only after its outstanding file read closes", async (t) => {
  const { mine } = await fixture()
  git(mine, "mv", "track/outcome", "track/result")
  await task_update({ deskRoot: mine, input: { track: "track", slug: "result", log: "Private" }, schedulePush: push })
  assert.equal(commitPendingLogs({ root: mine }), "stage_failed")
  const opened = Promise.withResolvers()
  const release = Promise.withResolvers()
  const open = fs.open
  t.mock.method(fs, "open", async (...args) => {
    const handle = await open(...args)
    opened.resolve(handle)
    await release.promise
    return handle
  })
  const run = new AbortController()
  const reading = logConflictFields({ root: mine, signal: run.signal })
  const handle = await opened.promise
  run.abort()
  try {
    await assert.rejects(waitForStatusInspection(run.signal, { callSettleMs: 50 }), { code: "status_call_not_settled" })
  } finally {
    release.resolve()
    await reading
  }
  await waitForStatusInspection(run.signal)
  assert.equal(handle.fd, -1)
})

test("archived logs stay with their owner and one unreadable log cannot hide the rest", async (t) => {
  const { mine } = await fixture()
  const paths = ["desks/ann/track/_archive/first/log.md", "desks/ann/_archive/track/second/log.md", "desks/ben/track/third/log.md"]
  for (const file of paths) {
    await fs.mkdir(path.dirname(path.join(mine, file)), { recursive: true })
    await fs.writeFile(path.join(mine, file), "Staged history\n")
    git(mine, "add", file)
    recordLogEntry(mine, file, [entry(2, "Private")])
    appendFileSync(path.join(mine, file), entry(2, "Private"))
  }
  assert.equal(commitPendingLogs({ root: mine }), "stage_failed")
  const notices = async person => (await nextReply(mine, { person })).desk_log_conflicts?.map(item => item.path).sort()
  assert.deepEqual(await notices("ann"), paths.slice(0, 2).sort())
  assert.deepEqual(await notices("ben"), [paths[2]])
  assert.equal(await notices(null), undefined)
  const open = fs.open
  t.mock.method(fs, "open", async (file, ...args) => {
    if (String(file).endsWith(paths[0].split("/").join(path.sep))) throw Object.assign(new Error("unreadable log"), { code: "EACCES" })
    return open(file, ...args)
  })
  const { desk_log_conflicts: checked } = await nextReply(mine, { person: "ann" })
  assert.equal(checked.find(item => item.path === paths[1])?.status, "waiting")
  const failed = checked.find(item => item.path === paths[0])
  assert.equal(failed?.status, "unknown")
  assert.equal(failed.route_around, undefined)
  assert.doesNotMatch(failed.reason, /staged|commit|Private/u)
})

test("a failed Git recheck is unavailable, never a stale wait or permission to resend", async () => {
  const { mine } = await fixture()
  git(mine, "mv", "track/outcome", "track/result")
  await task_update({ deskRoot: mine, input: { track: "track", slug: "result", log: "Private" }, schedulePush: push })
  assert.equal(commitPendingLogs({ root: mine }), "stage_failed")
  const index = git(mine, "rev-parse", "--path-format=absolute", "--git-path", "index").trim()
  await fs.rename(index, `${index}.saved`)
  try {
    await fs.writeFile(index, "Unreadable index")
    const [notice] = (await nextReply(mine)).desk_log_conflicts
    assert.equal(notice.status, "unknown")
    assert.equal(notice.route_around, undefined)
    assert.doesNotMatch(notice.reason, /staged|commit|Private/u)
    const boot = formatBootText({ status: "ready", desk_log_conflicts: [notice] })
    assert.match(boot, /could not verify.*desk_ready/u)
    assert.doesNotMatch(boot, /Waiting log:/u)
  } finally {
    await fs.rename(`${index}.saved`, index)
  }
})

test("a publication that may still land is not made a second time by the same worker", async () => {
  const { mine } = await fixture({ diverged: true })
  await log(mine, "My entry")
  let built = 0
  const cutOff = (command, args, options) => {
    if (args.includes("commit-tree")) built += 1
    return args.includes("push") ? { status: null, signal: "SIGTERM", error: Object.assign(new Error("ETIMEDOUT"), { code: "ETIMEDOUT" }), stdout: "", stderr: "" } : spawnSync(command, args, options)
  }
  assert.equal(commitPendingLogs({ root: mine, spawnGit: cutOff }), "commit_failed")
  assert.equal(built, 1)
  assert.equal((await nextReply(mine)).desk_log_conflicts, undefined)
})

test("an entry logged with publication deferred stays on its branch", async () => {
  const { mine, main } = await fixture({ diverged: true })
  const answer = await task_update({ deskRoot: mine, input: { track: "track", slug: "outcome", log: "Deferred entry" }, schedulePush: push, env: { ...process.env, DESK_PUBLICATION: "deferred" } })
  assert.equal(answer.commit, "committed")
  assert.equal(commitWaitingLogs(mine), "empty")
  assert.doesNotMatch(main(LOG), /Deferred entry/u)
  assert.match(git(mine, "show", `HEAD:${LOG}`), /Deferred entry/u)
})

test("the same words logged twice in one minute are there twice, not three times", async () => {
  const { mine, theirs, main } = await fixture({ diverged: true })
  const same = async () => {
    beforeWrite(path.join(mine, LOG), {})
    recordLogEntry(mine, LOG, [entry(3, "Done")])
    appendFileSync(path.join(mine, LOG), entry(3, "Done"))
    return commitWaitingLogs(mine)
  }
  assert.equal(await same(), "committed")
  await theirs(LOG, (text) => text + entry(4, "Their entry"))
  assert.equal(await same(), "committed")
  await log(mine, "Another entry")
  commitWaitingLogs(mine)
  for (const text of [main(LOG), await fs.readFile(path.join(mine, LOG), "utf8")]) assert.equal(count(text, "\nDone\n"), 2)
})

test("an entry main already has isn't added again after a draft that comes before it", async () => {
  const { mine, theirs, main } = await fixture({ diverged: true })
  await theirs(LOG, (text) => text.replace("Seed entry", "Seed, theirs"))
  const file = path.join(mine, LOG)
  await fs.writeFile(file, (await fs.readFile(file, "utf8")).replace("Seed entry", "Seed, mine"))
  await log(mine, "First")
  assert.equal(commitWaitingLogs(mine), "committed")
  appendFileSync(file, entry(5, "Dated draft"))
  await log(mine, "Second")
  assert.equal(commitWaitingLogs(mine), "committed")
  await fs.writeFile(file, (await fs.readFile(file, "utf8")).replace("Seed, mine", "Seed entry"))
  const answer = await desk_save({ deskRoot: mine, input: { paths: [LOG], message: "Save" }, schedulePush: push })
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  for (const text of ["First", "Second", "Dated draft"]) assert.equal(count(main(LOG), `\n${text}\n`), 1, text)
})

test("a log that has to wait keeps its mark when another one goes out", async () => {
  const { other } = await fixture()
  const second = path.join(other, "track/second")
  await fs.mkdir(second)
  await fs.writeFile(path.join(second, "task.md"), CARD)
  git(other, "add", ".")
  git(other, "commit", "-qm", "Second")
  git(other, "checkout", "-qb", "side")
  await fs.writeFile(path.join(other, LOG), "Side\n")
  git(other, "commit", "-qam", "Side")
  git(other, "checkout", "-q", "main")
  await fs.writeFile(path.join(other, LOG), "Main\n")
  git(other, "commit", "-qam", "Main")
  await log(other, "Goes out").catch(() => {})
  commitWaitingLogs(other)
  spawnSync("git", ["-C", other, "merge", "-q", "side"])
  await log(other, "Has to wait")
  const at = { root: other, env: process.env }
  markLogsPending(at)
  await syncWorkspace({ ...at, scheduleDelivery: () => "skipped" })
  assert.deepEqual([waitingLogs(other), logsMayBePending(at)], [[LOG], true])
  clearLogsPending(at)
})

test("a Git that fails partway loses nothing and publishes nothing twice", async () => {
  const { mine, theirs, main } = await fixture({ diverged: true })
  await theirs(LOG, (text) => text + entry(2, "Their entry"))
  await log(mine, "My entry")
  const before = main(LOG)
  let fetched = false
  // The logs on the commit just fetched, first all of them and then the one being built.
  for (const skipped of [0, 1]) {
    let seen = 0
    fetched = false
    const failing = (command, args, options) => {
      if (args.includes("fetch")) fetched = true
      return fetched && args.includes("ls-tree") && !args.includes("-r") && seen++ === skipped ? { status: 1, stdout: "", stderr: "no" } : spawnSync(command, args, options)
    }
    assert.equal(commitWaitingLogs(mine, failing), skipped === 0 ? "commit_failed" : "stage_failed")
    assert.equal(main(LOG), before)
  }
  fetched = false
  const storing = (command, args, options) => (args.includes("hash-object") && args.includes("-w") ? { status: 1, stdout: "", stderr: "no" } : spawnSync(command, args, options))
  assert.equal(commitWaitingLogs(mine, storing), "stage_failed")
  assert.equal(main(LOG), before)
  assert.equal(commitWaitingLogs(mine), "committed")
  for (const text of ["Their entry", "My entry"]) assert.equal(count(main(LOG), `\n${text}\n`), 1, text)
})

for (const diverged of [false, true]) test(`a file that can't be written after publishing leaves nothing staged, on a branch ${diverged ? "with its own commits" : "that is only behind"}`, { skip: process.platform === "win32" && "Windows ignores a folder's write permission" }, async () => {
  const { mine, theirs, main } = await fixture({ diverged })
  await theirs(LOG, (text) => text + entry(2, "Their entry"))
  await log(mine, "My entry")
  const folder = path.join(mine, "track/outcome")
  const locking = (command, args, options) => {
    const result = spawnSync(command, args, options)
    if (args.includes("push")) chmodSync(folder, 0o555)
    return result
  }
  try {
    assert.equal(commitWaitingLogs(mine, locking), "committed")
  } finally {
    chmodSync(folder, 0o755)
  }
  assert.equal(git(mine, "diff", "--cached"), "")
  assert.match(await fs.readFile(path.join(mine, LOG), "utf8"), /My entry/u)
  await log(mine, "My later entry")
  assert.equal(commitWaitingLogs(mine), "committed")
  for (const all of [main(LOG), await fs.readFile(path.join(mine, LOG), "utf8")]) for (const text of ["Their entry", "My entry", "My later entry"]) assert.equal(count(all, `\n${text}\n`), 1, text)
})

test("what somebody stages while Desk publishes stays staged", async () => {
  const { mine, main } = await fixture({ diverged: true })
  await log(mine, "My entry")
  const staging = (command, args, options) => {
    if (args.includes("push")) {
      appendFileSync(path.join(mine, LOG), "\nstaged meanwhile\n")
      git(mine, "add", LOG)
    }
    return spawnSync(command, args, options)
  }
  assert.equal(commitWaitingLogs(mine, staging), "committed")
  assert.match(git(mine, "show", `:${LOG}`), /staged meanwhile/u)
  assert.doesNotMatch(main(LOG), /staged meanwhile/u)
})

test("text only this branch has committed is neither called uncommitted nor taken for an older server's entry", async () => {
  const { mine, main } = await fixture({ diverged: true })
  await fs.appendFile(path.join(mine, LOG), entry(3, "Committed by hand"))
  git(mine, "commit", "-qam", "By hand")
  assert.equal(otherTextState(mine, LOG, spawnSync), false)
  await fs.appendFile(path.join(mine, LOG), entry(4, "Older server's entry"))
  adoptOlderEntries(mine, spawnSync)
  assert.equal(commitWaitingLogs(mine), "committed")
  assert.match(main(LOG), /Older server's entry/u)
  assert.doesNotMatch(main(LOG), /Committed by hand/u)
})

test("an entry main already has isn't taken for an older server's new one", async () => {
  const { mine, theirs } = await fixture({ diverged: true })
  await theirs(LOG, (text) => text + entry(2, "Their entry") + entry(3, "Already on main"))
  git(mine, "fetch", "-q", "origin")
  await fs.appendFile(path.join(mine, LOG), entry(3, "Already on main"))
  adoptOlderEntries(mine, spawnSync)
  assert.equal(commitWaitingLogs(mine), "empty")
})

test("a log that was a link when this branch was made still gets its entry to main", { skip: process.platform === "win32" && "links need rights on Windows" }, async () => {
  const { mine, other, theirs, main } = await fixture({ log: null })
  await fs.symlink("task.md", path.join(other, LOG))
  await theirs("other.md", () => "Theirs\n")
  git(mine, "pull", "-q", "--ff-only", "origin", "main")
  await fs.rm(path.join(other, LOG))
  await theirs(LOG, () => HEADER + entry(1, "Their entry"))
  await fs.rm(path.join(mine, LOG))
  await fs.writeFile(path.join(mine, LOG), HEADER)
  git(mine, "commit", "-qam", "A file here too")
  await log(mine, "My entry")
  assert.equal(commitWaitingLogs(mine), "committed")
  for (const text of ["Their entry", "My entry"]) assert.equal(count(main(LOG), `\n${text}\n`), 1, text)
  assert.match(await fs.readFile(path.join(mine, LOG), "utf8"), /My entry/u)
})

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { promises as fs } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { spawn, spawnSync } from "node:child_process"
import { task_update, task_create } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { taskFocus } from "../../../../../plugins/desk/mcp/src/tools/task-focus.js"
import { desk_save } from "../../../../../plugins/desk/mcp/src/tools/desk-save.js"
import { commitWaitingLogs, waitingLogs } from "../../../../../plugins/desk/mcp/src/runtime/append-lane.js"
import { logSummary } from "../../../../../plugins/desk/mcp/src/tools/task-log.js"
import { activeTasks } from "../../../../../plugins/desk/mcp/src/desk/active-tasks.js"
import { pushWorkersDir } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { readdirSync, readFileSync } from "node:fs"
import { formatBootText } from "../../../../../plugins/desk/mcp/src/runtime/boot-text.js"
import { removeTree } from "../_remove_tree.js"

const POLICY = {
  schema_version: 1,
  mode: "declared-purpose",
  repository: "sample/context",
  context_purposes: ["coordination", "metadata"],
  product_purposes: ["product-contract"],
}
const CARD = "---\nschema_version: 1\ntitle: Work\nstatus: processing\ncreated: 2026-01-01\nupdated: 2026-01-01\n---\n\n# Work\n\n**Next step:** Keep going.\n"
const git = (root, args) => {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8", windowsHide: true })
  assert.equal(result.status, 0, `git ${args[0]}: ${result.stderr}`)
  return result.stdout.trim()
}
const workerPid = (root) => {
  try {
    const dir = pushWorkersDir({ root, env: process.env })
    const [name] = readdirSync(dir).filter((file) => file.endsWith(".json"))
    return name ? JSON.parse(readFileSync(path.join(dir, name), "utf8")).pid : null
  } catch {
    return null
  }
}
const pidAlive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === "EPERM"
  }
}
async function fixture(t, { policy = false } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "desk-task-log-"))
  t.after(() => removeTree(root))
  git(root, ["init", "-q", "-b", "main"])
  git(root, ["config", "user.name", "Test"])
  git(root, ["config", "user.email", "test@example.com"])
  await fs.mkdir(path.join(root, "track/work"), { recursive: true })
  await fs.writeFile(path.join(root, "track/work/task.md"), CARD)
  if (policy) {
    await fs.mkdir(path.join(root, ".desk"))
    await fs.writeFile(path.join(root, ".desk/content-home.json"), JSON.stringify(POLICY))
  }
  git(root, ["add", "."])
  git(root, ["commit", "-qm", "Published"])
  git(root, ["remote", "add", "origin", "https://github.com/sample/context.git"])
  git(root, ["update-ref", "refs/remotes/origin/main", "HEAD"])
  git(root, ["config", "branch.main.remote", "origin"])
  git(root, ["config", "branch.main.merge", "refs/heads/main"])
  return root
}
const commits = (root) => Number(git(root, ["rev-list", "--count", "HEAD"]))
const content_home = { purpose: "coordination", lifecycle: "current" }
const call = (root, input, extra = {}) => task_update({ deskRoot: root, input: { track: "track", slug: "work", ...input }, schedulePush() {}, ...extra })

test("ten rapid log entries are one commit and one push, and every reader sees each at once", async (t) => {
  const root = await fixture(t)
  const before = commits(root)
  const pushes = []
  for (let i = 0; i < 10; i += 1) {
    const answer = await call(root, { log: `Ruling ${i}: keep it cheap.` }, { schedulePush: (options) => { pushes.push(options) } })
    assert.equal(answer.status, "logged")
    assert.equal(answer.path, "track/work/log.md")
    assert.match(await fs.readFile(path.join(root, "track/work/log.md"), "utf8"), new RegExp(`Ruling ${i}:`, "u"))
  }
  assert.equal(commits(root), before)
  assert.deepEqual(waitingLogs(root), ["track/work/log.md"])
  // Each entry asks for the push worker, which commits whatever logs are waiting; the first to hold the lock takes them all.
  assert.deepEqual(pushes[0], { root, logs: true })
  assert.equal(commitWaitingLogs(root), "committed")
  assert.equal(commitWaitingLogs(root), "empty")
  assert.equal(commits(root), before + 1)
  assert.equal(git(root, ["status", "--porcelain"]), "")
  const text = await fs.readFile(path.join(root, "track/work/log.md"), "utf8")
  assert.equal(text.match(/^# Log: track\/work$/gmu).length, 1)
  assert.equal(text.match(/^## \d{4}-\d\d-\d\d \d\d:\d\d$/gmu).length, 10)
})

test("a log entry reaches a commit and the remote when the server is killed inside the quiet window", async (t) => {
  const root = await fixture(t)
  const origin = await fs.mkdtemp(path.join(os.tmpdir(), "desk-task-log-origin-"))
  t.after(() => removeTree(origin))
  git(origin, ["init", "-q", "--bare", "-b", "main"])
  git(root, ["remote", "set-url", "origin", origin])
  git(root, ["push", "-q", "-u", "origin", "main"])
  // The server process: one task_update with `log` and its real push scheduling, then killed outright, well inside the quiet window.
  const task = new URL("../../../../../plugins/desk/mcp/src/tools/task.js", import.meta.url).href
  const server = spawn(process.execPath, ["--input-type=module", "-e", `
    const { task_update } = await import(${JSON.stringify(task)})
    await task_update({ deskRoot: ${JSON.stringify(root)}, input: { track: "track", slug: "work", log: "Ruling: keep it." } })
    process.kill(process.pid, "SIGKILL")
  `], { stdio: "inherit" })
  await new Promise((resolve) => server.once("exit", resolve))
  const landed = () => spawnSync("git", ["--git-dir", origin, "log", "-1", "--format=%s", "main"], { encoding: "utf8" }).stdout.trim()
  // The detached push worker runs with the desk as its working directory, and Windows will not remove a folder a live process is in.
  // The worker names itself in its sync lock while it works, so note it and wait for that process to exit before the cleanup runs.
  let worker = null
  for (let waited = 0; landed() !== "task_update: log track/work" && waited < 60_000; waited += 250) {
    worker ??= workerPid(root)
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  assert.equal(landed(), "task_update: log track/work")
  worker ??= workerPid(root)
  for (let waited = 0; worker !== null && pidAlive(worker) && waited < 60_000; waited += 100) await new Promise((resolve) => setTimeout(resolve, 100))
  assert.ok(worker === null || !pidAlive(worker), "the push worker is still running")
  assert.equal(git(root, ["status", "--porcelain"]), "")
})

test("a log entry rides with the rest of the call and the card keeps its own commit", async (t) => {
  const root = await fixture(t)
  const answer = await call(root, { log: "Ruling: ship it.", note: "Shipped." })
  assert.equal(answer.status, "updated")
  assert.deepEqual(answer.log, { path: "track/work/log.md", commit: "queued" })
  assert.match(git(root, ["log", "-1", "--format=%s"]), /task_update: track\/work/u)
  commitWaitingLogs(root)
  assert.match(git(root, ["log", "-1", "--format=%s"]), /task_update: log track\/work/u)
})

test("a log entry needs a task and a non-empty entry", async (t) => {
  const root = await fixture(t)
  await assert.rejects(task_update({ deskRoot: root, input: { track: "track", slug: "absent", log: "x" }, schedulePush() {} }), /task does not exist/u)
  await assert.rejects(call(root, { log: "  " }), /non-empty string/u)
  assert.deepEqual(waitingLogs(root), [])
})

test("under a purpose policy, entries queue behind Desk's own unpublished commit instead of being refused", async (t) => {
  const root = await fixture(t, { policy: true })
  await call(root, { note: "First write.", content_home })
  const held = git(root, ["rev-parse", "HEAD"])
  assert.notEqual(held, git(root, ["rev-parse", "@{upstream}"]))
  for (let i = 0; i < 3; i += 1) assert.equal((await call(root, { log: `Entry ${i}.`, content_home })).status, "logged")
  await call(root, { note: "Another write.", content_home })
  commitWaitingLogs(root)
  assert.equal(git(root, ["status", "--porcelain"]), "")
  assert.match(await fs.readFile(path.join(root, "track/work/log.md"), "utf8"), /Entry 2\./u)
})

test("a commit made by hand still blocks a policy write, and a hand edit of the log is not adopted", async (t) => {
  const root = await fixture(t, { policy: true })
  await fs.writeFile(path.join(root, "held.md"), "Unpublished source.\n")
  git(root, ["add", "held.md"])
  git(root, ["commit", "-qm", "Held source"])
  await assert.rejects(call(root, { log: "x", content_home }), /content_home_unpublished_base/u)
  git(root, ["reset", "-q", "--hard", "@{upstream}"])
  await call(root, { log: "Mine.", content_home })
  commitWaitingLogs(root)
  await fs.appendFile(path.join(root, "track/work/log.md"), "\nHand edit.\n")
  await assert.rejects(call(root, { log: "Next.", content_home }), /content_home_dirty_target/u)
})

test("a write names the session or temp paths it keeps, and still saves them", async (t) => {
  const root = await fixture(t)
  const answer = await call(root, { note: "Brief at ~/.copilot/session-state/84b913b0/files/art-pass-2-brief.md and /tmp/ghw." })
  assert.match(answer.scratch_paths, /^Copy the file into the task's folder with desk_save/u)
  assert.match(answer.scratch_paths, /art-pass-2-brief\.md/u)
  assert.match(await fs.readFile(path.join(root, "track/work/task.md"), "utf8"), /art-pass-2-brief/u)
  const quiet = await call(root, { note: "See https://example.com/tmp/x and src/tmp/y." })
  assert.equal(quiet.scratch_paths, undefined)
  const logged = await call(root, { log: "Evidence in /tmp/ghw." })
  assert.match(logged.scratch_paths, /\/tmp\/ghw/u)
  const created = await task_create({ deskRoot: root, input: { track: "track", slug: "new-work", title: "New", body: "Notes in `~/.copilot/session-state/x/files/n.md`." }, schedulePush() {} })
  assert.match(created.scratch_paths, /session-state/u)
})

test("the active task list counts the scratch paths a card names, and boot leads with the fix", async (t) => {
  const root = await fixture(t)
  await call(root, { note: "Brief at ~/.copilot/session-state/84b913b0/files/a.md and /tmp/ghw." })
  const tracks = (await activeTasks(root)).tracks
  assert.equal(tracks[0].tasks[0].scratch_paths, 2)
  assert.match(tracks[0].tasks[0].scratch_fix, /^Copy those files into the task's folder with desk_save and link that: this card names 2 paths/u)
  assert.match(formatBootText({ status: "ready", active_tasks: await activeTasks(root) }), /\n {2}Copy those files into the task's folder with desk_save/u)
})

test("a file saved under handoffs/ comes back with the repository URL to hand over", async (t) => {
  const root = await fixture(t)
  const answer = await desk_save({ deskRoot: root, input: { message: "Hand off", files: [{ path: "track/work/handoffs/art-pass-2-brief.md", content: "Brief.\n" }, { path: "track/work/notes.md", content: "Notes.\n" }] }, schedulePush() {} })
  assert.equal(answer.status, "committed")
  assert.deepEqual(answer.handoff_references, [{ path: "track/work/handoffs/art-pass-2-brief.md", url: "https://github.com/sample/context/blob/main/track/work/handoffs/art-pass-2-brief.md" }])
  assert.match(answer.handoff_note, /never a path in a session folder/u)
})

test("task_focus points at the log's newest entry", async (t) => {
  const root = await fixture(t)
  assert.equal((await taskFocus({ deskRoot: root, input: { track: "track", slug: "work" } })).log, undefined)
  await call(root, { log: "Ruling: first." })
  await call(root, { log: "Ruling: second." })
  commitWaitingLogs(root)
  const { log } = await taskFocus({ deskRoot: root, input: { track: "track", slug: "work" } })
  assert.equal(log.path, "track/work/log.md")
  assert.equal(log.entries, 2)
  assert.match(log.latest, /^\d{4}-\d\d-\d\d \d\d:\d\d: Ruling: second\.$/u)
})

test("a hand edit made while an entry waits for its commit is not adopted", async (t) => {
  const root = await fixture(t, { policy: true })
  await call(root, { log: "Mine.", content_home })
  await fs.appendFile(path.join(root, "track/work/log.md"), "\nHand edit.\n")
  await assert.rejects(call(root, { log: "Next.", content_home }), /content_home_dirty_target/u)
})

test("a log's summary counts its entries, cuts a long newest one, and is absent without a log", async (t) => {
  const root = await fixture(t)
  const card = path.join(root, "track/work/task.md")
  assert.equal(logSummary(root, card), undefined)
  const log = path.join(root, "track/work/log.md")
  await fs.writeFile(log, "# Log\n\nNo entries yet.\n")
  const empty = logSummary(root, card)
  assert.equal(empty.entries, 0)
  assert.equal("latest" in empty, false)
  await fs.writeFile(log, `# Log\n\n## 2026-01-02 03:04\n\n${"word ".repeat(100)}\n`)
  const long = logSummary(root, card)
  assert.equal(long.entries, 1)
  assert.match(long.latest, /^2026-01-02 03:04: word word .* \.\.\.$/u)
})

test("a saved file under handoffs/ gets no URL without an origin, and one named by path gets it with one", async (t) => {
  const root = await fixture(t)
  await fs.mkdir(path.join(root, "track/work/handoffs"))
  await fs.writeFile(path.join(root, "track/work/handoffs/by-path.md"), "Brief.\n")
  const named = await desk_save({ deskRoot: root, input: { message: "Hand off by path", paths: ["track/work/handoffs/by-path.md"] }, schedulePush() {} })
  assert.equal(named.status, "committed")
  assert.equal(named.handoff_references[0].url, "https://github.com/sample/context/blob/main/track/work/handoffs/by-path.md")
  git(root, ["remote", "remove", "origin"])
  const quiet = await desk_save({ deskRoot: root, input: { message: "Hand off locally", files: [{ path: "track/work/handoffs/local.md", content: "Brief.\n" }] }, schedulePush() {} })
  assert.equal(quiet.status, "committed")
  assert.equal(quiet.handoff_references, undefined)
})

test("desk_save flags a scratch path in what it saves, and still saves it", async (t) => {
  const root = await fixture(t)
  const answer = await desk_save({ deskRoot: root, input: { message: "Notes", files: [{ path: "track/work/notes.md", content: "Evidence at /tmp/ghw/run.log.\n" }] }, schedulePush() {} })
  assert.equal(answer.status, "committed")
  assert.match(answer.scratch_paths, /^Copy the file into the task's folder with desk_save.*These files names `\/tmp\/ghw\/run\.log`/u)
})

test("a delegation log names the child's session, and a bad or lone child session is refused", async (t) => {
  const root = await fixture(t)
  const answer = await call(root, { log: "Delegated S2 to S4.", child_session: "7e07f4e0-1111-2222-3333-444455556666" })
  assert.equal(answer.status, "logged")
  const text = await fs.readFile(path.join(root, "track/work/log.md"), "utf8")
  assert.match(text, /Child session: 7e07f4e0-1111-2222-3333-444455556666\n\nDelegated S2 to S4\./u)
  await assert.rejects(call(root, { child_session: "7e07f4e0-1111-2222-3333-444455556666" }), { code: "task_update_child_session_needs_log" })
  await assert.rejects(call(root, { log: "x", child_session: "no spaces allowed" }), { code: "task_update_child_session_is_not_a_session_id" })
  await assert.rejects(call(root, { log: "x", child_session: 7 }), { code: "task_update_child_session_is_not_a_session_id" })
})

test("a log entry on a non-Git desk writes log.md without scheduling a push worker or queueing a commit", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "desk-task-log-nongit-"))
  t.after(() => removeTree(root))
  await task_create({ deskRoot: root, input: { track: "track", slug: "work", title: "Work" } })
  const pushes = []
  const logged = await task_update({
    deskRoot: root,
    input: { track: "track", slug: "work", log: "Ruling: local only." },
    schedulePush: (options) => pushes.push(options),
  })
  assert.equal(logged.status, "logged")
  assert.equal(logged.path, "track/work/log.md")
  assert.equal("commit" in logged, false)
  assert.equal("desk_note" in logged, false)
  assert.deepEqual(pushes, [])

  const mixed = await task_update({
    deskRoot: root,
    input: { track: "track", slug: "work", log: "Ruling: mixed.", note: "Also noted." },
    schedulePush: (options) => pushes.push(options),
  })
  assert.equal(mixed.status, "updated")
  assert.deepEqual(mixed.log, { path: "track/work/log.md" })
  assert.deepEqual(pushes, [])
  const text = await fs.readFile(path.join(root, "track/work/log.md"), "utf8")
  assert.match(text, /Ruling: local only\./u)
  assert.match(text, /Ruling: mixed\./u)
})

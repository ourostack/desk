import { test } from "node:test"
import { strict as assert } from "node:assert"
import childProcess, { execFileSync } from "node:child_process"
import fsSync, { existsSync, mkdirSync, mkdtempSync, promises as fs, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { createInterface } from "node:readline"
import { main } from "../../../../../plugins/desk/mcp/index.js"
import { resolveAdmissionInputs } from "../../../../../plugins/desk/mcp/src/runtime/admission-worker.js"
import { createDeskSession } from "../../../../../plugins/desk/mcp/src/runtime/desk-session.js"
import { readSyncStatus, runSyncPushCli, syncStatusPath } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import * as server from "../../../../../plugins/desk/mcp/src/server.js"
import { sessionClosed } from "./_session_closed.js"
import { removeTree } from "../_remove_tree.js"
import { recordedPublication } from "../../../../../plugins/desk/mcp/src/runtime/unmerged-saves.js"
import { assertRoute } from "../tools/_route_around.js"

const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim()
const branch = "repairs/cards"
const url = "https://github.example/sample/desk/pull/17"
const task = { track: "track", slug: "existing" }
const card = "track/existing/task.md"

test("a linked writer can retry after an interrupted Desk staging lock, never a live lock", async t => {
  const { lane, call, provider } = fixture(t)
  const lock = git(lane, "rev-parse", "--path-format=absolute", "--git-path", "index.lock")
  const owner = pid => `Desk process ${pid} is archiving in this checkout. Its prepared index is index.desk-${pid}.\n`
  writeFileSync(lock, owner(process.pid))
  const blocked = await call("task_update", { ...task, note: "While live" })
  assert.equal(blocked.code, "desk_worktree_blocked")
  assert.equal(provider.pushes.length, 0)
  assert.equal(readFileSync(lock, "utf8"), owner(process.pid))
  writeFileSync(lock, owner(childProcess.spawnSync(process.execPath, ["-e", ""]).pid))
  const saved = await call("task_update", { ...task, note: "Now safe" })
  assert.equal(saved.status, "updated", JSON.stringify(saved))
  assert.equal(existsSync(lock), false)
  assert.equal(provider.pushes.length, 1)
})

function fixture(t, companions = false) {
  const homeDir = realpathSync(mkdtempSync(join(tmpdir(), "desk-lane-")))
  const primary = join(homeDir, "personal-desk")
  const origin = join(homeDir, "origin.git")
  const lane = join(homeDir, "lane")
  const cwd = join(lane, "track", "existing")
  const env = { HOME: homeDir, XDG_STATE_HOME: process.env.XDG_STATE_HOME, DESK_REGISTRY: join(homeDir, "registry.md") }
  writeFileSync(env.DESK_REGISTRY, `| Desk | Local path | Repo |\n|---|---|---|\n| Solo | ${primary} | sample/desk |\n`)
  git(homeDir, "init", "-q", "--bare", "-b", "main", origin)
  git(homeDir, "init", "-q", "-b", "main", primary)
  git(primary, "config", "user.name", "Fixture")
  git(primary, "config", "user.email", "fixture@example.test")
  for (const dir of ["_meta", "_archive", "track/existing", "other"]) mkdirSync(join(primary, dir), { recursive: true })
  writeFileSync(join(primary, "_meta/desk.json"), "{}")
  writeFileSync(join(primary, "_archive/old"), "old\n")
  writeFileSync(join(primary, "other/work"), "other writer\n")
  writeFileSync(join(primary, card), "---\nschema_version: 1\ntitle: Existing\nstatus: processing\ncreated: 2026-01-01\nupdated: 2026-01-01\n---\n\n# Existing\n")
  if (companions) {
    writeFileSync(join(primary, ".gitattributes"), "*.txt text eol=crlf\n")
    writeFileSync(join(primary, "track/existing/notes.txt"), "original\r\n")
    if (process.platform !== "win32") fsSync.symlinkSync("notes.txt", join(primary, "track/existing/reference"))
  }
  writeFileSync(join(primary, "track/track.md"), "# Track\n\n## Tasks\n\n| Slug | State | Doing doc |\n|---|---|---|\n| `existing` | processing | [card](existing/task.md) |\n")
  git(primary, "add", ".")
  git(primary, "commit", "-qm", "Seed")
  git(primary, "remote", "add", "origin", "https://github.example/sample/desk.git")
  git(primary, "config", `url.${origin}.insteadOf`, "https://github.example/sample/desk.git")
  git(primary, "commit", "--allow-empty", "-qm", "Remote work")
  git(primary, "push", "-qu", "origin", "main")
  git(primary, "remote", "set-head", "origin", "main")
  const base = git(origin, "rev-parse", "main")
  git(primary, "worktree", "add", "-qb", branch, lane, "origin/main")
  git(lane, "sparse-checkout", "set", "--no-cone", "/track/existing/", "/track/track.md")
  if (companions) git(lane, "sparse-checkout", "add", "/track/_archive/existing/", "/.gitattributes")
  git(primary, "commit", "--amend", "--allow-empty", "-qm", "Diverged local work")
  git(primary, "mv", "other/work", "_archive/work")
  writeFileSync(join(primary, "other-draft"), "draft\n")
  const snapshot = () => [git(primary, "rev-parse", "HEAD"), readFileSync(join(primary, ".git/index")), ...[card, "track/track.md", "_archive/work", "other-draft"].map(file => readFileSync(join(primary, file)))]
  const before = snapshot()
  const provider = { creates: 0, pushes: [], remoteChecks: 0 }
  const spawn = childProcess.spawnSync
  t.mock.method(childProcess, "spawnSync", (command, args, opts) => {
    if (command === "git" && args.includes("get-url")) return { status: 0, stdout: provider.remote ?? "https://github.example/sample/desk.git\n" }
    if (command === "git" && args.includes("ls-remote")) provider.onCheck?.(++provider.remoteChecks)
    if (command === "git" && provider.unreadablePaths && args.includes("log") && args.includes("-m")) return { status: 1, stdout: "" }
    if (command === "git" && args.includes("commit-tree") && provider.onCommit) {
      const made = spawn(command, args, opts)
      provider.onCommit(made.stdout.trim())
      return made
    }
    if (command === "git" && args.includes("ls-files") && args.at(-1) === "track/existing/log.md") provider.onLogRead?.()
    if (command === "git" && args.includes("update-ref")) provider.onUpdateRef?.()
    if (command === "git" && args.includes("push")) {
      provider.pushes.push(args.at(-1))
      provider.onPush?.(args.at(-1).split(":")[0])
      if (provider.refusePush) return { status: null, stdout: "", stderr: "" }
    }
    if (command !== "gh") return spawn(command, args, opts)
    if (args[0] === "pr" && args[1] === "create") {
      provider.creates++
      provider.head = args[args.indexOf("--head") + 1]
      provider.base = args[args.indexOf("--base") + 1]
      if (provider.lost) return { status: null, stdout: "", stderr: "" }
      return { status: 0, stdout: url }
    }
    if (args[0] === "pr" && ["list", "view"].includes(args[1])) {
      provider.onRead?.()
      if (provider.unreadablePulls) return { status: 1, stdout: "", stderr: "unavailable" }
      if (provider.inconclusive) return { status: 0, stdout: "[]" }
      const prs = provider.creates ? [{
        url, number: 17, state: "OPEN", baseRefName: provider.base, headRefName: provider.head, headRefOid: provider.deletedHead ?? git(origin, "rev-parse", provider.head),
        isCrossRepository: false, isDraft: false, ...provider.override,
      }] : []
      if (args[1] === "view") {
        assert.equal(args[2], "17")
        return { status: 0, stdout: JSON.stringify(prs[0]) }
      }
      if (provider.history && args.includes("all")) prs.push({ ...prs[0], state: "CLOSED", number: 16, url: url.replace("17", "16"), ...provider.history })
      return { status: 0, stdout: JSON.stringify(prs) }
    }
    return { status: 1, stdout: "", stderr: "" }
  })
  syncBuiltinESMExports()
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
    assert.deepEqual(snapshot(), before)
    assert.equal(git(origin, "rev-parse", "main"), provider.main ?? base)
    assert.equal(existsSync(join(lane, ".state")), false, "search must not dirty the worktree")
    assert.equal(existsSync(join(primary, ".git/hooks/pre-commit")), false, "search must not change the shared hooks")
    assert.equal(existsSync(join(lane, "other")), false)
    assert.equal(existsSync(join(lane, "_meta")), false)
  })
  t.after(() => removeTree(homeDir))
  const args = { person: null }
  const options = { cwd, homeDir, env, args }
  const resolve = () => resolveAdmissionInputs(options)
  const call = async (name, input) => {
    const session = createDeskSession({
      args, env, deskStateDir: join(homeDir, "state"), readinessStateHome: join(homeDir, "readiness"),
      resolveInputs: async () => resolve(),
      loadRuntime: async () => ({ runtimeServer: { ...server, callTool: opts => server.callTool({ ...opts, env }) }, runtimeStatus: { state: "ready" } }),
    })
    try {
      await session.admission.refresh({ force: true })
      return JSON.parse((await session.callTool({ name, input })).content[0].text)
    } finally {
      await sessionClosed({ session })
    }
  }
  return { primary, lane, origin, options, provider, call, base, resolve }
}

async function wireUpdate({ cwd, env, homeDir }, lane, update) {
  const input = new PassThrough()
  const output = new PassThrough()
  const handle = await main({
    argv: [], env, homeDir, cwd, input, output, stateHome: join(homeDir, "stdio-state"), admissionKickoffMs: 0,
    runtimeInspector: null, runtimeImporter: async () => server,
  })
  const replies = createInterface({ input: output })[Symbol.asyncIterator]()
  let id = 0
  const rpc = async (method, params) => {
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params })}\n`)
    for (;;) {
      const reply = JSON.parse((await replies.next()).value)
      if (reply.id === id) return reply.result
    }
  }
  try {
    await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "desk-fixture", version: "1" } })
    await rpc("tools/list", {})
    await handle.admission.idle({ waitMs: 60_000 })
    assert.equal(handle.admission.snapshot().state, "ready", JSON.stringify(handle.admission.snapshot()))
    const call = async (name, args) => JSON.parse((await rpc("tools/call", { name, arguments: args })).content[0].text)
    const deadline = Date.now() + 60_000
    let status = await call("desk_status", {})
    while (!status.root?.path && (status.detail_pending || status.state === "starting") && Date.now() < deadline) {
      await handle.admission.idle({ waitMs: 15_000 })
      status = await call("desk_status", {})
    }
    assert.equal(status.root.path, lane, JSON.stringify(status))
    assert.equal(status.root.cwd_mismatch, undefined)
    return await call("task_update", update)
  } finally {
    input.end()
    await sessionClosed(handle)
  }
}

test("an ignored log is held instead of reported as queued", async t => {
  const { primary, call, provider } = fixture(t)
  writeFileSync(join(primary, ".git/info/exclude"), "log.md\n")
  const result = await call("task_update", { ...task, log: "never queued" })
  assert.equal(result.status, "commit_failed", JSON.stringify(result))
  assert.equal(provider.pushes.length, 0)
})

test("a provider reply for another head is not a publication receipt", async t => {
  const { provider, call, base, lane } = fixture(t)
  provider.override = { headRefOid: base }
  const result = await call("task_update", { ...task, note: "inspect" })
  assert.equal(result.status, "commit_unknown")
  assert.equal(git(lane, "rev-parse", "HEAD"), base)
  assert.equal(result.desk_pr, undefined)
  assert.equal(provider.creates, 1)
})

test("a tracked log outside the sparse checkout cannot be replaced by a new log", async t => {
  const { lane, call, provider } = fixture(t)
  const first = await call("task_update", { ...task, log: "Keep this history" })
  assert.equal(first.status, "logged")
  git(lane, "sparse-checkout", "set", "--no-cone", "/track/existing/task.md", "/track/track.md")
  const result = await call("task_update", { ...task, log: "Next" })
  assert.equal(result.code, "desk_worktree_blocked")
  assert.equal(existsSync(join(lane, "track/existing/log.md")), false)
  assert.match(git(lane, "show", "HEAD:track/existing/log.md"), /Keep this history/u)
  assert.equal(provider.pushes.length, 1)
})

test("an explicit linked root remains PR-bound from another folder, and sparse cards still exist", async t => {
  const { lane, options, resolve, provider, call, base } = fixture(t)
  options.cwd = options.homeDir
  options.args.root = lane
  assert.equal(resolve().root.worktree?.primary, join(options.homeDir, "personal-desk"))
  git(lane, "sparse-checkout", "set", "--no-cone", "/_archive/old")
  const created = await call("task_create", { ...task, title: "Replacement" })
  assert.equal(created.path, "track/existing-2/task.md", JSON.stringify(created))
  const track = await call("track_create", { slug: "track", title: "Replacement", scope: "Test the cards; not the project." })
  assert.equal(track.code, "track_create_track_already_exists_at", JSON.stringify(track))
  assert.equal(git(lane, "rev-parse", "HEAD~1"), base)
  assert.equal(provider.pushes.length, 1)
})

for (const commit of [false, true]) test(`preserve a card edit while preparing a log, committed: ${commit}`, async t => {
  const { lane, provider, call } = fixture(t)
  provider.onLogRead = () => {
    writeFileSync(join(lane, card), "another writer\n")
    if (commit) git(lane, "commit", "-qam", "Another writer")
  }
  const answer = await call("task_update", { ...task, log: "details", note: "mine" })
  assert.equal(readFileSync(join(lane, card), "utf8"), "another writer\n")
  assert.equal(answer.code, "desk_worktree_blocked")
  assert.equal(existsSync(join(lane, "track/existing/log.md")), false)
  assert.equal(provider.pushes.length, 0)
})

for (const after of [false, true]) test(`a racing card edit ${after ? "after" : "before"} the task write cannot enter the PR`, async t => {
  const { lane, call, provider } = fixture(t)
  const file = join(lane, card)
  const method = after ? "rename" : "readFile"
  const original = fs[method]
  let fired = false
  t.mock.method(fs, method, async (name, ...args) => {
    const result = await original(name, ...args)
    if (!fired && (after ? args[0] === file : name === file)) {
      fired = true
      writeFileSync(file, `${readFileSync(file, "utf8")}\nAnother edit\n`)
      if (!after) git(lane, "add", card)
    }
    return result
  })
  const answer = await call("task_update", { ...task, note: "mine" })
  assert.equal(fired, true)
  assert.equal(provider.pushes.length, 0)
  assert.match(readFileSync(file, "utf8"), /Another edit/u)
  assert.equal(after ? answer.status : answer.code, after ? "commit_failed" : "desk_worktree_blocked")
})

const finish = { ...task, status: "done", evidence: { kind: "ci_run", ref: "https://ci.example.invalid/runs/42" }, log: "Finished once." }

function advanceDuringWrite({ options, provider, origin }, file, archive = false) {
  const reviewer = join(options.homeDir, "reviewer")
  git(options.homeDir, "clone", "-q", origin, reviewer)
  git(reviewer, "config", "user.name", "Reviewer")
  git(reviewer, "config", "user.email", "reviewer@example.test")
  if (archive) {
    mkdirSync(join(reviewer, "track/_archive"))
    git(reviewer, "mv", "track/existing", "track/_archive/existing")
  } else {
    writeFileSync(join(reviewer, file), "parallel edit\n")
    git(reviewer, "add", file)
  }
  git(reviewer, "commit", "-qm", "Parallel change")
  const recheck = provider.remoteChecks + 2
  provider.onCheck = pass => {
    if (pass !== recheck) return
    git(reviewer, "push", "-q", "origin", "main")
    provider.main = git(reviewer, "rev-parse", "HEAD")
  }
  return reviewer
}

function noDelivery(result) {
  for (const key of ["signoff", "signoff_packet", "signoff_note", "delivery_check", "archive_due", "archive_next_action", "desk_pr", "desk_pushed"])
    assert.equal(result[key], undefined, key)
}

async function runRoute(argv, env, code, expected) {
  let output = ""
  const stream = { write: text => { output += text } }
  assert.equal(await runSyncPushCli({ argv: argv.slice(2), env, io: { stdout: stream, stderr: stream }, runWorker: assert.fail }), code, output)
  assert.match(output, expected)
  return output
}

test("task_update publishes the original card and log when only unrelated files advance on main", async t => {
  const f = fixture(t)
  const { provider, options, lane, origin, base } = f
  advanceDuringWrite(f, "other/work")
  let saved
  provider.onPush = head => { saved = recordedPublication({ root: lane, env: options.env, head }) }
  const result = await wireUpdate(options, lane, finish)
  assert.equal(result.status, "updated", JSON.stringify(result))
  const head = git(origin, "rev-parse", branch)
  assert.equal(result.desk_pr.head, head)
  assert.equal(git(origin, "rev-parse", `${head}^`), base)
  assert.equal(saved.head, head)
  assert.equal(saved.baseHead, base)
  assert.deepEqual(provider.pushes, [`${head}:refs/heads/${branch}`])
  assert.equal(git(lane, "rev-parse", "HEAD"), head)
  assert.equal(git(lane, "status", "--porcelain"), "")
  assert.match(git(origin, "show", `${branch}:${card}`), /status: done/u)
  assert.match(git(origin, "show", `main:${card}`), /status: processing/u)
  assert.equal(git(origin, "show", "main:other/work"), "parallel edit")
  assert.equal(git(origin, "show", `${branch}:track/existing/log.md`).split("Finished once.").length, 2)
  assert.equal(readSyncStatus({ root: lane, env: options.env }).worktree_pr.head, head)
})

test("a conflicting main keeps the exact staged commit and refuses to publish it over the other writer", async t => {
  const f = fixture(t)
  const { provider, options, lane, origin, call, base } = f
  advanceDuringWrite(f, card)
  const result = await call("task_update", finish)
  assert.equal(result.status, "commit_failed", JSON.stringify(result))
  noDelivery(result)
  assert.match(result.next, /before pushing.*do not repeat/iu)
  const route = result.commit.route_around
  assertRoute(route)
  assert.equal(route.push_attempted, false)
  assert.equal(git(lane, "diff", "--cached", route.publication), "")
  assert.equal(git(lane, "rev-parse", "HEAD"), base)
  const commands = route.steps.map(step => step.argv)
  assert.ok(commands.some(args => args.includes("ls-remote") && args.includes(`refs/heads/${branch}`)))
  assert.ok(commands.some(args => args.includes("list") && args.includes("--state") && args.includes("all") && args.includes(branch)))
  assert.ok(commands.some(args => args.includes("fetch") && args.includes("refs/heads/main")))
  assert.ok(commands.some(args => args.includes("diff") && args.includes("FETCH_HEAD") && args.includes(route.publication)))
  await runRoute(commands.find(args => args.includes("--publish-saved")), options.env, 1, /main.*changed|changed.*main/iu)
  assert.equal(git(origin, "show", `main:${card}`), "parallel edit")
  assert.equal(provider.pushes.length, 0)
})

for (const archive of [false, true]) test(`a PR-bound rename checks the whole folder before pushing or resuming (${archive ? "archive" : "new file"})`, async t => {
  const f = fixture(t)
  const file = archive ? card : "track/existing/extra.md"
  const reviewer = advanceDuringWrite(f, file, archive)
  const changed = git(reviewer, "rev-parse", "HEAD")
  if (archive) {
    mkdirSync(join(reviewer, "track/work"))
    writeFileSync(join(reviewer, "track/work/task.md"), "Other task\n")
    git(reviewer, "add", "track/work")
    git(reviewer, "commit", "-qm", "Use the destination separately")
  }
  const result = await f.call("task_update", { ...task, to_slug: "work" })
  assert.equal(result.commit?.status, "failed", JSON.stringify(result))
  assert.ok(result.commit.reason.includes(file), result.commit.reason)
  assert.ok(result.commit.reason.includes(changed), result.commit.reason)
  const retry = result.commit.route_around.steps.find(step => step.argv.includes("--publish-saved"))
  await runRoute(retry.argv, f.options.env, 1, /changed on main/u)
  assert.equal(f.provider.pushes.length, 0)
  assert.equal(git(f.origin, "ls-tree", "main", "--", "track/work"), git(reviewer, "ls-tree", "HEAD", "--", "track/work"))
})

for (const existing of [false, true]) test(`a file pushed during the linked branch push is not reported or recovered as a successful move (existing PR: ${existing})`, async t => {
  const f = fixture(t)
  if (existing) assert.equal((await f.call("task_update", { ...task, note: "First" })).desk_push, "pull_request")
  const recheck = f.provider.remoteChecks + 2
  advanceDuringWrite(f, "track/existing/extra.md")
  const advance = f.provider.onCheck
  f.provider.onCheck = undefined
  f.provider.onPush = () => advance(recheck)
  const result = await f.call("task_update", { ...task, to_slug: "work" })
  assert.match(result.commit.reason, /track\/existing\/extra\.md/u)
  assert.equal(result.desk_push, undefined)
  assert.equal(f.provider.creates, existing ? 1 : 0)
  if (existing) {
    const recover = result.commit.route_around.steps.find(step => step.argv.includes("--recover-publication"))
    await runRoute(recover.argv, f.options.env, 1, /track\/existing\/extra\.md/u)
  }
  assert.equal(git(f.origin, "show", "main:track/existing/extra.md"), "parallel edit")
})

test("a PR-bound rename permits a push outside both folders", async t => {
  const f = fixture(t)
  advanceDuringWrite(f, "other/work")
  const result = await f.call("task_update", { ...task, to_slug: "work" })
  assert.equal(result.desk_push, "pull_request", JSON.stringify(result))
  assert.match(git(f.origin, "show", `${branch}:track/work/task.md`), /Existing/u)
  assert.equal(git(f.origin, "show", "main:other/work"), "parallel edit")
})

test("a first log cannot outlive its owner when main archives the task before push", async t => {
  const f = fixture(t)
  advanceDuringWrite(f, card, true)
  const result = await f.call("task_update", { ...task, log: "A first log" })
  assert.equal(result.status, "commit_failed", JSON.stringify(result))
  const route = result.commit.route_around
  assert.equal(git(f.lane, "diff", "--cached", route.publication), "")
  await runRoute(route.steps.find(step => step.argv.includes("--publish-saved")).argv, f.options.env, 1, /changed on main/iu)
  assert.equal(f.provider.pushes.length, 0)
  assert.match(git(f.origin, "show", "main:track/_archive/existing/task.md"), /processing/u)
})

for (const resume of [false, true]) test(`a deleted PR branch stays deleted at dispatch, resuming: ${resume}`, async t => {
  const { call, provider, origin, lane, options: { env } } = fixture(t)
  const first = await call("task_update", { ...task, note: "First" })
  const parent = first.desk_pr.head
  const ref = `refs/heads/${branch}`
  const remove = () => git(origin, "update-ref", "-d", ref, parent)
  if (resume) {
    const stop = provider.remoteChecks + 2
    provider.onCheck = pass => { if (pass === stop) remove() }
  } else provider.onPush = remove
  const result = await call("task_update", { ...task, note: "Second" })
  if (resume) {
    assert.equal(result.status, "commit_failed")
    git(origin, "update-ref", ref, parent)
    provider.onPush = remove
    await runRoute(result.commit.route_around.steps.find(step => step.argv.includes("--publish-saved")).argv, env, 1, /--recover-publication/u)
  } else assert.equal(result.status, "commit_unknown", JSON.stringify(result))
  assert.equal(git(origin, "for-each-ref", ref), "")
  assert.equal(git(lane, "rev-parse", "HEAD"), parent)
  assert.equal(provider.creates, 1)
})

for (const destination of ["main", branch, "squash"]) test(`another writer already published the change: ${destination}`, async t => {
  const { provider, lane, origin, call, base } = fixture(t)
  let saved
  provider.onCommit = head => {
    saved = head
    const tip = destination === "squash" ? git(lane, "commit-tree", `${head}^{tree}`, "-p", base, "-m", "Squash") : head
    git(lane, "push", "-q", "origin", `${tip}:refs/heads/${destination === branch ? branch : "main"}`)
    if (destination !== branch) provider.main = tip
  }
  const result = await call("task_update", finish)
  noDelivery(result)
  assert.equal(result.commit.route_around.publication, saved)
  assert.equal(git(lane, "diff", saved, git(origin, "rev-parse", destination === branch ? branch : "main")), "")
  assert.doesNotMatch(JSON.stringify(result), /not_published|not published|--publish-saved/iu)
  assert.match(result.next, /before pushing/iu)
  assert.match(result.commit.reason, /remote.*already/iu)
  assert.equal(provider.pushes.length, 0)
})

test("an unexpected branch at dispatch is not adopted even when a fast-forward would succeed", async t => {
  const { call, origin, provider, base } = fixture(t)
  provider.onPush = () => git(origin, "update-ref", `refs/heads/${branch}`, base)
  const result = await call("task_update", finish)
  assert.equal(result.status, "commit_unknown")
  noDelivery(result)
  assert.equal(git(origin, "rev-parse", branch), base)
  assert.equal(provider.creates, 0)
})

test("a verified PR keeps its recovery record if saving the final status fails", async t => {
  const { call, lane, origin, options: { env } } = fixture(t)
  const state = syncStatusPath({ root: lane, env })
  const write = fsSync.writeFileSync
  t.mock.method(fsSync, "writeFileSync", (file, bytes, ...rest) => {
    if (String(file).startsWith(`${state}.`) && String(bytes).includes("worktree_pr")) throw new Error("disk full")
    return write(file, bytes, ...rest)
  })
  syncBuiltinESMExports()
  const result = await call("task_update", { ...task, note: "Saved once" })
  const head = git(origin, "rev-parse", branch)
  assert.equal(result.desk_pr.head, head)
  assert.equal(recordedPublication({ root: lane, env, head }).head, head)
})

test("an unrelated advance preserves the existing PR and holds a changed content policy", async t => {
  const f = fixture(t)
  const { call, provider, origin, lane } = f
  const first = await call("task_update", { ...task, note: "First" })
  const reviewer = advanceDuringWrite(f, "other/work")
  const second = await call("task_update", { ...task, log: "Second" })
  assert.equal(second.desk_pr?.url, first.desk_pr.url, JSON.stringify(second))
  assert.equal(git(lane, "rev-parse", "HEAD^"), first.desk_pr.head)
  assert.equal(provider.creates, 1)
  git(lane, "fetch", "-q", "origin")
  git(lane, "switch", "-qc", "after-review", "origin/main")
  mkdirSync(join(reviewer, ".desk"))
  writeFileSync(join(reviewer, ".desk/content-home.json"), "{}")
  git(reviewer, "add", ".desk/content-home.json")
  git(reviewer, "commit", "-qm", "New purpose policy")
  const recheck = provider.remoteChecks + 2
  provider.onCheck = pass => {
    if (pass !== recheck) return
    git(reviewer, "push", "-q", "origin", "main")
    provider.main = git(origin, "rev-parse", "main")
  }
  const held = await call("task_update", { ...task, note: "Not admitted under new policy" })
  assert.equal(held.status, "commit_failed", JSON.stringify(held))
  assert.match(held.commit.reason, /policy/iu)
  assert.equal(provider.pushes.length, 2)
})

test("a remote advance during the write holds the card without pushing or adopting the newer change", async t => {
  const { provider, call, origin, lane, base, options: { env } } = fixture(t)
  provider.onCheck = pass => {
    if (pass === 2) git(origin, "update-ref", `refs/heads/${branch}`, `${base}^`)
  }
  const result = await call("task_update", { ...task, note: "racing" })
  assert.equal(result.status, "commit_failed", JSON.stringify(result))
  assert.equal(git(lane, "rev-parse", "HEAD"), base)
  assert.equal(git(origin, "rev-parse", branch), git(origin, "rev-parse", `${base}^`))
  assert.equal(provider.pushes.length, 0)
  const route = result.commit.route_around
  const resume = route.steps.find(step => step.argv.includes("--publish-saved")).argv
  await runRoute(resume, env, 1, /remote/iu)
  git(origin, "update-ref", "-d", `refs/heads/${branch}`)
  Object.assign(provider, { creates: 1, head: branch, base: "main", deletedHead: base })
  await runRoute(resume, env, 1, /pull request/iu)
  assert.equal(provider.pushes.length, 0, "someone else's open pull request is not adopted")
  provider.creates = 0
  delete provider.deletedHead
  await runRoute([...resume, "--recover-publication", route.publication], env, 1, /choose either/iu)
  await runRoute([...resume, "--recover-crew", `${base}:${base}`], env, 1, /only one/iu)
  await runRoute(resume, { ...env, DESK_PUBLICATION: "deferred" }, 1, /checkout/iu)
  const staged = git(lane, "ls-files", "--stage")
  const draft = join(lane, "track/existing/draft")
  writeFileSync(draft, "another writer")
  const active = `${syncStatusPath({ root: lane, env })}.${route.publication}.checkout`
  writeFileSync(active, "unrelated record", { flag: "wx" })
  await runRoute(resume, env, 1, /EEXIST|receipt/iu)
  assert.equal(readFileSync(active, "utf8"), "unrelated record")
  await fs.unlink(active)
  const unlink = fsSync.unlinkSync
  const held = t.mock.method(fsSync, "unlinkSync", file => {
    if (String(file).endsWith(".ready")) throw new Error("receipt busy")
    return unlink(file)
  })
  syncBuiltinESMExports()
  await runRoute(resume, env, 1, /receipt|record/iu)
  assert.equal(provider.pushes.length, 0)
  held.mock.restore()
  syncBuiltinESMExports()
  // A release that didn't record the remote head left whether the branch existed; its saved commit still goes out.
  const { remoteHead, ...older } = recordedPublication({ root: lane, env, head: route.publication, pending: true })
  assert.equal(remoteHead, null)
  writeFileSync(`${syncStatusPath({ root: lane, env })}.${route.publication}.ready`, JSON.stringify({ ...older, branchExists: false }))
  await runRoute(resume, env, 0, /pull request.*17/iu)
  assert.deepEqual(provider.pushes, [`${route.publication}:refs/heads/${branch}`])
  assert.equal(git(lane, "rev-parse", "HEAD"), route.publication)
  assert.equal(git(lane, "ls-files", "--stage"), staged)
  assert.equal(readFileSync(draft, "utf8"), "another writer")
  assert.equal(git(lane, "status", "--porcelain"), "?? track/existing/draft")
  assert.equal(readSyncStatus({ root: lane, env }).worktree_pr.head, route.publication)
  assert.equal(recordedPublication({ root: lane, env, head: route.publication }), null)
})

function earlierMerge(lane, base) {
  return { state: "MERGED", headRefName: branch, headRefOid: git(lane, "rev-parse", `${base}^`),
    baseRefName: "main", isCrossRepository: false, mergeCommit: { oid: base } }
}

test("a saved card publishes once when an earlier merge used its branch name", async t => {
  const { provider, lane, origin, base, call, options: { env } } = fixture(t)
  provider.onCheck = pass => { if (pass === 2) throw new Error("Remote unavailable") }
  const result = await call("task_update", { ...task, note: "Saved once" })
  assert.equal(result.status, "commit_failed", JSON.stringify(result))
  const { publication: head, steps } = result.commit.route_around
  const resume = steps.find(step => step.argv.includes("--publish-saved")).argv
  const old = earlierMerge(lane, base)
  provider.unreadablePulls = true
  await runRoute(resume, env, 1, /pr list failed/iu)
  delete provider.unreadablePulls
  for (const override of [{ state: "OPEN" }, { state: "CLOSED" }, { headRefOid: null }, { mergeCommit: null },
    { mergeCommit: { oid: head } }, { isCrossRepository: true }]) {
    provider.history = { ...old, ...override }
    await runRoute(resume, env, 1, /pull request/iu)
  }
  provider.history = { ...old, headRefOid: head }
  await runRoute(resume, env, 1, /remote already/iu)
  assert.equal(git(origin, "for-each-ref", `refs/heads/${branch}`), "")
  assert.equal(git(lane, "rev-parse", "HEAD"), base)
  assert.equal(git(lane, "diff", "--cached", head), "")
  assert.equal(provider.pushes.length, 0)
  assert.equal(provider.creates, 0)
  provider.history = old
  await runRoute(resume, env, 0, /open pull request .*17.*pushed the saved commit/iu)
  await runRoute(resume, env, 1, /no matching/iu)
  assert.equal(git(origin, "rev-parse", branch), head)
  assert.equal(git(lane, "rev-parse", "HEAD"), head)
  assert.equal(git(lane, "status", "--porcelain"), "")
  assert.equal(readSyncStatus({ root: lane, env }).worktree_pr.url, url)
  assert.equal(recordedPublication({ root: lane, env, head }), null)
  assert.deepEqual(provider.pushes, [`${head}:refs/heads/${branch}`])
  assert.equal(provider.creates, 1)
})

test("a saved checkout can follow another writer's exact PR without sending the commit again", async t => {
  const { provider, options, lane, origin, base } = fixture(t)
  const { env } = options
  const ref = `refs/heads/${branch}`
  provider.onCheck = pass => { if (pass === 2) git(origin, "update-ref", ref, base) }
  const result = await wireUpdate(options, lane, finish)
  assert.equal(result.status, "commit_failed", JSON.stringify(result))
  const { publication: head, steps } = result.commit.route_around
  const resume = steps.find(step => step.argv.includes("--publish-saved")).argv
  const recover = steps.find(step => step.argv.includes("--recover-publication")).argv
  const ready = () => recordedPublication({ root: lane, env, head, pending: true })
  assert.equal(ready().head, head)
  assert.equal(git(origin, "rev-parse", branch), base)
  Object.assign(provider, { creates: 1, head: branch, base: "main" })
  await runRoute(recover, env, 1, /pull request/iu)
  git(lane, "push", "-q", "origin", `${head}:${ref}`)
  const advice = await runRoute(resume, env, 1, /remote already/iu)
  provider.override = { isCrossRepository: true }
  await runRoute(recover, env, 1, /pull request/iu)
  delete provider.override
  const original = readFileSync(join(lane, card))
  writeFileSync(join(lane, card), "later edit\n")
  await runRoute(recover, env, 1, /index or files/iu)
  assert.equal(readFileSync(join(lane, card), "utf8"), "later edit\n")
  assert.equal(git(lane, "rev-parse", "HEAD"), base)
  assert.equal(ready().head, head)
  writeFileSync(join(lane, card), original)
  const reconciled = await runRoute(recover, env, 0, /nothing was pushed/iu)
  assert.match(advice, new RegExp(`--recover-publication ${head}`, "u"))
  assert.doesNotMatch(advice, /--publish-saved|run it again/iu)
  assert.equal(ready(), null)
  assert.equal(recordedPublication({ root: lane, env, head }), null)
  assert.equal(git(lane, "status", "--porcelain"), "")
  assert.equal(git(lane, "rev-parse", "HEAD"), head)
  assert.equal(readSyncStatus({ root: lane, env }).worktree_pr.head, head)
  await runRoute(resume, env, 1, /no matching/iu)
  assert.equal(provider.pushes.length, 0)
  assert.equal(provider.creates, 1)
  t.diagnostic(`${result.next} ${advice.replaceAll(lane, "<worktree>")}${reconciled}Desk pushes: 0. Existing PRs: 1.`)
})

test("a second advance holds the commit; a lost saved push cannot be dispatched twice", async t => {
  const f = fixture(t)
  const { options: { env }, provider, origin, lane, base } = f
  const reviewer = advanceDuringWrite(f, "other/work")
  provider.onRead = () => {
    git(reviewer, "commit", "--allow-empty", "-qm", "Moved again")
    git(reviewer, "push", "-q", "origin", "main")
    provider.main = git(origin, "rev-parse", "main")
  }
  const result = await wireUpdate(f.options, lane, finish)
  delete provider.onRead
  assert.equal(result.status, "commit_failed", JSON.stringify(result))
  const { publication, steps } = result.commit.route_around
  const resume = steps.find(step => step.argv.includes("--publish-saved")).argv
  const recover = steps.find(step => step.argv.includes("--recover-publication")).argv
  assert.equal(provider.pushes.length, 0)
  await runRoute(recover, env, 1, /pull request/iu)
  provider.unreadablePaths = true
  await runRoute(resume, env, 1, /could not verify/iu)
  delete provider.unreadablePaths
  provider.history = { headRefOid: publication }
  await runRoute(resume, env, 1, /remote already/iu)
  delete provider.history
  const link = t.mock.method(fsSync, "linkSync", () => { throw new Error("receipt unavailable") })
  syncBuiltinESMExports()
  await runRoute(resume, env, 1, /receipt/iu)
  link.mock.restore()
  syncBuiltinESMExports()
  assert.equal(provider.pushes.length, 0)
  provider.lost = true
  const lost = await runRoute(resume, env, 1, new RegExp(`--recover-publication ${publication}`, "u"))
  assert.doesNotMatch(lost, /run it again|--publish-saved/iu)
  assert.match(lost, /do not repeat/iu)
  assert.equal(git(origin, "rev-parse", branch), publication)
  assert.equal(git(lane, "rev-parse", "HEAD"), base)
  await runRoute(resume, env, 1, /no matching/iu)
  const old = earlierMerge(lane, base)
  for (const override of [{ headRefOid: publication }, { state: "OPEN" }, { number: 17, url }]) {
    provider.history = { ...old, ...override }
    await runRoute(recover, env, 1, /pull request/iu)
  }
  assert.equal(git(lane, "diff", "--cached", publication), "")
  assert.equal(git(lane, "rev-parse", "HEAD"), base)
  provider.history = old
  const reconciled = await runRoute(recover, env, 0, /nothing was pushed/iu)
  assert.equal(git(lane, "rev-parse", "HEAD"), publication)
  assert.equal(git(lane, "status", "--porcelain"), "")
  assert.equal(readSyncStatus({ root: lane, env }).worktree_pr.url, url)
  assert.equal(recordedPublication({ root: lane, env, head: publication }), null)
  assert.equal(provider.pushes.length, 1)
  assert.equal(provider.creates, 1)
  t.diagnostic(`task_update: ${result.status}. ${result.next} ${lost.replaceAll(lane, "<worktree>")}${reconciled}Pushes: ${provider.pushes.length}. Pull requests: ${provider.creates}.`)
})

test("files staged while Desk checks the PR cannot enter the card capture", async t => {
  const { provider, call, lane } = fixture(t)
  provider.onCheck = pass => {
    if (pass !== 1) return
    writeFileSync(join(lane, card), "another writer\n")
    git(lane, "add", card)
  }
  const result = await call("task_update", { ...task, note: "racing" })
  assert.equal(result.code, "desk_worktree_blocked", JSON.stringify(result))
  assert.equal(git(lane, "show", `:${card}`), "another writer")
  assert.equal(provider.pushes.length, 0)
})

test("a linked write stops before push if Desk cannot persist the checkout record", async t => {
  const { provider, call, lane, base, options: { env } } = fixture(t)
  const state = syncStatusPath({ root: lane, env })
  const write = fsSync.writeFileSync
  t.mock.method(fsSync, "writeFileSync", (file, bytes, ...rest) => {
    if (String(file).startsWith(`${state}.`) && String(file).endsWith(".checkout")) throw new Error("disk full")
    return write(file, bytes, ...rest)
  })
  syncBuiltinESMExports()
  const result = await call("task_update", { ...task, note: "preserve this" })
  assert.equal(result.status, "commit_failed")
  assert.equal(result.commit.route_around.push_attempted, false)
  assert.doesNotMatch(JSON.stringify(result), /--publish-saved|may have merged/u)
  assert.match(result.commit?.reason ?? "", /could not save the checkout record/iu, JSON.stringify(result))
  assert.equal(git(lane, "diff", "--cached", "--name-only"), card)
  assert.equal(git(lane, "rev-parse", "HEAD"), base)
  assert.equal(provider.pushes.length, 0)
})

test("a lost provider response leaves the staged write for inspection and cannot replay it", async t => {
  const { provider, call, lane, origin, base, options: { env } } = fixture(t)
  provider.lost = true
  const input = { ...finish, note: "once only" }
  const result = await call("task_update", input)
  assert.equal(result.status, "commit_unknown", JSON.stringify(result))
  noDelivery(result)
  assert.doesNotMatch(JSON.stringify(result.commit), /--publish-saved|not_published/u)
  assert.match(result.commit.reason, /do not repeat/iu)
  assert.equal(git(lane, "rev-parse", "HEAD"), base)
  assert.equal(git(lane, "diff", "--cached", result.commit.route_around.publication), "")
  assert.equal((await call("task_update", input)).code, "desk_worktree_blocked")
  assert.equal(provider.pushes.length, 1)
  assert.equal(provider.creates, 1)
  assert.equal(git(origin, "show", `${branch}:${card}`).split("once only").length, 2)
  const { argv } = result.commit.route_around.steps[1]
  const head = git(origin, "rev-parse", branch)
  provider.history = true
  let output = ""
  const stream = { write: text => { output += text } }
  const recover = () => runSyncPushCli({ argv: argv.slice(2), env, io: { stdout: stream, stderr: stream }, runWorker: assert.fail })
  assert.equal(await recover(), 1, output)
  assert.equal(git(lane, "rev-parse", "HEAD"), base)
  delete provider.history
  assert.equal(await recover(), 0, output)
  assert.equal(git(lane, "rev-parse", "HEAD"), head)
  assert.equal(provider.pushes.length, 1)
  assert.equal(provider.creates, 1)
})

for (const staged of [false, true]) test(`track_update leaves another session's track edit alone, staged: ${staged}`, async t => {
  const { call, lane, provider } = fixture(t)
  const file = join(lane, "track/track.md")
  writeFileSync(file, `${readFileSync(file, "utf8")}\nAnother session's edit\n`)
  if (staged) git(lane, "add", "track/track.md")
  const theirs = readFileSync(file, "utf8")
  const result = await call("track_update", { slug: "track", body_append: "Mine" })
  assert.equal(result.code, "desk_worktree_blocked", JSON.stringify(result))
  assert.equal(readFileSync(file, "utf8"), theirs)
  assert.equal(provider.pushes.length, 0)
})

test("a stopped update can be compared, then saved by itself, after another card and a staged file moved on", async t => {
  const { provider, call, origin, lane, base, options: { env } } = fixture(t)
  assert.equal((await call("task_create", { track: "track", slug: "second", title: "Second" })).status, "created")
  const before = git(lane, "rev-parse", "HEAD")
  const ref = `refs/heads/${branch}`
  const stop = provider.remoteChecks + 2
  provider.onCheck = pass => { if (pass === stop) git(origin, "update-ref", ref, base) }
  const stopped = await call("task_update", { ...task, note: "The stopped note" })
  assert.equal(stopped.status, "commit_failed", JSON.stringify(stopped))
  delete provider.onCheck
  git(origin, "update-ref", ref, before)
  writeFileSync(join(lane, "track/existing/mine"), "unrelated\n")
  git(lane, "add", "track/existing/mine")
  const [compare] = stopped.commit.route_around.steps
  assert.equal(childProcess.spawnSync(compare.argv[0], compare.argv.slice(1)).status, 0, "an unrelated staged file is no difference")
  const resume = stopped.commit.route_around.steps.find(step => step.argv.includes("--publish-saved")).argv
  assert.equal((await call("task_update", { track: "track", slug: "second", note: "Another card" })).status, "updated")
  let said = ""
  const stream = { write: text => { said += text } }
  const recover = () => runSyncPushCli({ argv: resume.slice(2), env, io: { stdout: stream, stderr: stream }, runWorker: assert.fail })
  assert.equal(await recover(), 1)
  const input = JSON.parse(/Call desk_save (\{.*?\}) to publish/u.exec(said)?.[1] ?? "null")
  assert.deepEqual(input?.paths, [card], said)
  const saved = await call("desk_save", input)
  assert.equal(saved.status, "committed", JSON.stringify(saved))
  assert.match(git(origin, "show", `${branch}:${card}`), /The stopped note/u)
  assert.equal(git(origin, "diff", "--name-only", `${branch}^`, branch), card)
  assert.equal(git(lane, "status", "--porcelain"), "A  track/existing/mine")
  said = ""
  assert.equal(await recover(), 1)
  assert.doesNotMatch(said, /Call desk_save/u, "once saved, it is not offered again")
})

test("a saved commit recorded by an older release still goes out on its existing branch", async t => {
  const { call, provider, origin, lane, options: { env } } = fixture(t)
  const parent = (await call("task_update", { ...task, note: "First" })).desk_pr.head
  const ref = `refs/heads/${branch}`
  const stop = provider.remoteChecks + 2
  provider.onCheck = pass => { if (pass === stop) git(origin, "update-ref", "-d", ref, parent) }
  const stopped = await call("task_update", { ...task, note: "Second" })
  assert.equal(stopped.status, "commit_failed", JSON.stringify(stopped))
  git(origin, "update-ref", ref, parent)
  const { publication: head, steps } = stopped.commit.route_around
  const { remoteHead, ...older } = recordedPublication({ root: lane, env, head, pending: true })
  assert.equal(remoteHead, parent)
  writeFileSync(`${syncStatusPath({ root: lane, env })}.${head}.ready`, JSON.stringify({ ...older, branchExists: true }))
  await runRoute(steps.find(step => step.argv.includes("--publish-saved")).argv, env, 0, /pull request/iu)
  assert.equal(git(origin, "rev-parse", branch), head)
})

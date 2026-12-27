import { test } from "node:test"
import { strict as assert } from "node:assert"
import childProcess, { execFileSync } from "node:child_process"
import fsSync, { copyFileSync, existsSync, mkdirSync, mkdtempSync, promises as fs, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { PassThrough } from "node:stream"
import { createInterface } from "node:readline"
import { main } from "../../../../../plugins/desk/mcp/index.js"
import { resolveAdmissionInputs } from "../../../../../plugins/desk/mcp/src/runtime/admission-worker.js"
import { bootOnce, resolveBootRoot } from "../../../../../plugins/desk/mcp/src/runtime/boot.js"
import { createDeskSession } from "../../../../../plugins/desk/mcp/src/runtime/desk-session.js"
import { syncWorkspace } from "../../../../../plugins/desk/mcp/src/runtime/session-sync.js"
import { finalUnpushedCheck, logsMayBePending, readSyncStatus, runSyncPushCli, syncStatusPath, updateSyncStatus } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { syncSummary } from "../../../../../plugins/desk/mcp/src/runtime/boot-text.js"
import * as server from "../../../../../plugins/desk/mcp/src/server.js"
import { removeTree } from "../_remove_tree.js"
import { publishCardCommit } from "../../../../../plugins/desk/mcp/src/util/main-publish.js"
import { withWorktreePublication } from "../../../../../plugins/desk/mcp/src/runtime/worktree-publication.js"
import { headLogMatchesIntended } from "../../../../../plugins/desk/mcp/scripts/local-recovery.js"
import { recordedPublication } from "../../../../../plugins/desk/mcp/src/runtime/unmerged-saves.js"
import { assertRoute } from "../tools/_route_around.js"

const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim()
const KILLED_RECOVERY = fileURLToPath(new URL("./_killed_recovery.mjs", import.meta.url))
const branch = "repairs/cards"
const url = "https://github.example/sample/desk/pull/17"
const task = { track: "track", slug: "existing" }
const card = "track/existing/task.md"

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
      await session.dispose()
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
    await handle.closed
  }
}

test("only a registered Git worktree of the selected solo desk can replace the checkout", async t => {
  const { options, lane, primary, resolve } = fixture(t)
  const { env, homeDir } = options
  env.DESK = primary
  assert.equal(resolve().root.root, lane)
  env.CLAUDE_PROJECT_DIR = primary
  assert.equal(resolve().root.root, primary)
  env.CLAUDE_PROJECT_DIR = options.cwd
  options.cwd = primary
  assert.equal(resolve().root.root, lane)
  const other = join(homeDir, "other-desk")
  git(homeDir, "init", "-q", other)
  git(other, "remote", "add", "origin", "https://github.example/sample/desk.git")
  env.DESK = other
  assert.equal(resolve().root.root, other)
  env.DESK = primary
  env.CLAUDE_PROJECT_DIR = other
  assert.equal(resolve().root.root, primary)
  const forged = join(homeDir, "forged")
  mkdirSync(forged)
  copyFileSync(join(lane, ".git"), join(forged, ".git"))
  env.CLAUDE_PROJECT_DIR = forged
  assert.equal(resolve().rootError.code, "desk_worktree_unavailable")
  // Git marks its gitfile hidden on Windows; opening the copied file for truncation fails with EPERM.
  const direct = join(homeDir, "direct")
  mkdirSync(direct)
  writeFileSync(join(direct, ".git"), `gitdir: ${join(primary, ".git")}\n`)
  env.CLAUDE_PROJECT_DIR = direct
  assert.equal(resolve().rootError?.code, "desk_worktree_unavailable")
  env.CLAUDE_PROJECT_DIR = lane
  const resolved = resolve().root
  mkdirSync(join(primary, "desks/bea"), { recursive: true })
  writeFileSync(join(primary, "_meta/desks.md"), "| alias | identity | path |\n|---|---|---|\n| bea | example | desks/bea |\n")
  writeFileSync(join(primary, "_meta/crew.json"), "{}")
  assert.equal(resolve().rootError.code, "desk_worktree_unavailable")
  mkdirSync(join(lane, "_meta"))
  writeFileSync(join(lane, "_meta/crew.json"), "{}")
  assert.equal(resolve().rootError?.code, "desk_worktree_unavailable")
  mkdirSync(join(lane, "desks"))
  assert.equal(resolve().rootError?.code, "desk_worktree_unavailable")
  await fs.rename(join(primary, "_meta/desks.md"), join(primary, "_meta/held"))
  assert.equal(resolve().rootError?.code, "desk_worktree_unavailable")
  await fs.rename(join(primary, "_meta/held"), join(primary, "_meta/desks.md"))
  copyFileSync(join(primary, "_meta/desks.md"), join(lane, "_meta/desks.md"))
  env.DESK_PERSON = "bea"
  assert.equal(resolve().member.person, "bea")
  await fs.unlink(join(lane, "_meta/desks.md"))
  await fs.unlink(join(lane, "_meta/crew.json"))
  await fs.rmdir(join(lane, "_meta"))
  writeFileSync(env.DESK_REGISTRY, `| Crew | Local path | Repo |\n|---|---|---|\n| Team | ${primary} | sample/desk |\n`)
  const refusal = await server.callTool({ deskRoot: lane, name: "task_update", input: { ...task, desk: "Team", note: "no" },
    env: { ...env, DESK_PERSON: "bea" }, statusContext: { root: resolved }, person: "alex" })
  assert.equal(JSON.parse(refusal.content[0].text).code, "desk_worktree_member_mismatch", refusal.content[0].text)
})

test("boot and fresh MCP sessions use the sparse desk worktree and one PR from its branch", async t => {
  const { options, lane, origin, call, provider, base, resolve } = fixture(t)
  assert.equal(resolveBootRoot(options).path, lane)
  const boot = await bootOnce({
    ...options, migrationsFn: async () => [], healCopiesFn: () => ({ state: "none" }),
    staleDeskFn: () => null, otherSessionsFn: () => null, releaseAlertFn: () => null, pluginUpdateFn: () => null,
    gh: async () => ({ status: 1 }), repoFn: () => ({ states: [], pending: [] }), prFn: () => ({ prs: [], pending: [] }),
  })
  assert.equal(boot.root.path, lane)
  assert.deepEqual(boot.recall_desks, ["Solo"])
  assert.equal(boot.sync.nothingToSync, "worktree")
  assert.equal(existsSync(join(options.homeDir, "personal-desk/.git/hooks/pre-commit")), false)
  const before = await server.callTool({ deskRoot: lane, name: "desk_status", statusContext: { root: resolve().root }, env: options.env })
  const syncBefore = JSON.parse(before.content[0].text).sync
  assert.match(syncBefore, /worktree.*pull request/iu)
  assert.ok(!syncBefore.includes(url))
  const sparse = git(lane, "sparse-checkout", "list")
  const update = await wireUpdate(options, lane, { ...task, status: "cancelled", note: "Stop here.", log: "Evidence." })
  assert.equal(update.status, "updated", JSON.stringify(update))
  assert.equal(update.desk_root, lane)
  assert.equal(update.desk_pr.url, url)
  assert.equal(update.desk_pr.branch, branch)
  assert.equal(update.desk_pr.base, "main")
  assert.match(update.desk_note, /pull request/iu)
  assert.doesNotMatch(update.desk_note, /published .*default branch/iu)
  assert.equal(git(origin, "rev-parse", branch), git(lane, "rev-parse", "HEAD"))
  assert.equal(git(lane, "status", "--porcelain"), "")
  assert.match(git(origin, "show", `${branch}:${card}`), /Stop here\./u)
  assert.match(git(origin, "show", `${branch}:track/existing/log.md`), /Evidence\./u)
  const log = await call("task_update", { ...task, desk: "Solo", log: "Second entry." })
  assert.equal(log.status, "logged", JSON.stringify(log))
  assert.equal(log.desk_pr.url, url)
  const archived = await call("task_archive", task)
  assert.equal(archived.status, "archived", JSON.stringify(archived))
  assert.equal(archived.desk_pr.url, url)
  assert.equal(archived.desk_pr.head, git(lane, "rev-parse", "HEAD"))
  assert.equal(git(origin, "rev-parse", branch), archived.desk_pr.head)
  assert.equal(git(lane, "status", "--porcelain"), "")
  assert.equal(git(lane, "sparse-checkout", "list"), sparse)
  assert.equal(existsSync(join(lane, "track/_archive/existing/task.md")), false)
  assert.match(git(origin, "show", `${branch}:track/_archive/existing/log.md`), /Second entry\./u)
  assert.match(git(origin, "show", `${branch}:track/track.md`), /_archive\/existing\/task\.md/u)
  assert.deepEqual(git(origin, "diff", "--no-renames", "--name-only", base, branch).split("\n"), ["track/_archive/existing/log.md", "track/_archive/existing/task.md", card, "track/track.md"])
  assert.equal(provider.creates, 1)
  assert.deepEqual(provider.pushes, [update, log, archived].map(result => `${result.desk_pr.head}:refs/heads/${branch}`))
  for (const result of [update, log, archived]) assert.equal(result.desk_push, "pull_request")
  assert.equal(resolve().root?.root, lane, JSON.stringify(resolve()))
  const detail = await server.callTool({ deskRoot: lane, name: "desk_status", statusContext: { root: resolve().root }, env: options.env })
  assert.match(JSON.parse(detail.content[0].text).sync, /worktree/iu)
  assert.ok(JSON.parse(detail.content[0].text).sync.includes(url))
  assert.equal(finalUnpushedCheck({ root: lane, env: options.env }).state, "clean")
  const sync = await syncWorkspace({ root: lane, env: options.env })
  assert.equal(sync.nothingToSync, "worktree")
  assert.match(syncSummary({ sync }), /worktree/iu)
  assert.equal(logsMayBePending({ root: lane, env: process.env }), false)
  let text = ""
  await runSyncPushCli({ argv: ["--root", lane], io: { stdout: { write: line => { text += line } }, stderr: process.stderr } })
  assert.match(text, /worktree.*pull request/iu)
})

for (const race of ["none", "edit", "retry"]) test(`a linked task merge sends the edit and move in one PR head or neither (racing edit: ${race})`, async t => {
  const { lane, origin, provider, call } = fixture(t)
  git(lane, "sparse-checkout", "add", "/track/keeper/")
  mkdirSync(join(lane, "track/keeper"), { recursive: true })
  writeFileSync(join(lane, "track/keeper/task.md"), readFileSync(join(lane, card)))
  git(lane, "add", "track/keeper/task.md")
  git(lane, "commit", "-qm", "Keeper")
  const parent = git(lane, "rev-parse", "HEAD")
  const merged = "track/keeper/_iterations/2026-01-01-existing/merged-task.md"
  const merge = { ...task, into_task: "keeper" }
  if (race === "retry") {
    const spawn = childProcess.spawnSync
    const fail = t.mock.method(childProcess, "spawnSync", (command, args, opts) =>
      args[2] === "mv" ? { status: 1, stderr: "busy" } : spawn(command, args, opts))
    syncBuiltinESMExports()
    const first = await call("task_update", { ...merge, note: "One change." })
    fail.mock.restore()
    syncBuiltinESMExports()
    assert.match(first.message, /Send only the merge again/u)
    assert.match(git(lane, "show", `:${card}`), /One change/u)
  }
  if (race !== "none") {
    const write = fs.writeFile
    t.mock.method(fs, "writeFile", async (file, ...args) => {
      await write(file, ...args)
      if (file === join(lane, merged)) writeFileSync(file, "Another writer.\n")
    })
  }
  const result = await call("task_update", race === "retry" ? merge : { ...merge, note: "One change.", log: "A log entry.", status: "cancelled" })
  if (race !== "none") {
    assert.match(readFileSync(join(lane, merged), "utf8"), /Another writer/u)
    assert.equal(provider.pushes.length, 0)
    assert.equal(result.desk_pr, undefined)
    assert.match(git(lane, "show", `:${merged}`), /One change/u)
    assert.doesNotMatch(JSON.stringify(result), /Send only the merge again/u)
    return
  }
  assert.equal(result.desk_push, "pull_request", JSON.stringify(result))
  assert.equal(result.update.desk_commit, undefined)
  assert.deepEqual(provider.pushes, [`${result.desk_pr.head}:refs/heads/${branch}`])
  assert.equal(git(origin, "rev-parse", `${branch}^`), parent)
  assert.match(git(origin, "show", `${branch}:${merged}`), /One change\./u)
  assert.match(git(origin, "show", `${branch}:track/keeper/_iterations/2026-01-01-existing/log.md`), /A log entry/u)
  assert.equal(git(origin, "ls-tree", branch, "--", card), "")
  assert.equal(git(lane, "status", "--porcelain"), "")
})

async function interruptedArchive(t, companions) {
  const f = fixture(t, companions)
  const { options: { env }, lane, origin, provider, call } = f
  const first = await call("task_update", { ...task, status: "cancelled", log: "Only once." })
  assert.equal(first.status, "updated", JSON.stringify(first))
  const parent = first.desk_pr.head
  const status = () => readSyncStatus({ root: lane, env })
  const pending = head => recordedPublication({ root: lane, env, head })
  let saved
  provider.onPush = head => {
    saved = pending(head)
    provider.inconclusive = true
  }
  const answer = await call("task_archive", task)
  delete provider.onPush
  delete provider.inconclusive
  assert.equal(answer.status, "archive_pending", JSON.stringify(answer))
  const head = git(origin, "rev-parse", branch)
  assert.equal(answer.route_around.publication, head)
  assert.equal(git(lane, "rev-parse", "HEAD"), parent)
  assert.equal(git(lane, "diff", "--cached", head), "")
  assert.equal(git(lane, "diff"), "")
  assert.equal(saved?.url, url, JSON.stringify(answer))
  assert.deepEqual(pending(head), saved)
  assert.doesNotMatch(answer.next_action, /with task_archive/u)
  const [compare, recovery] = answer.route_around.steps
  assert.equal(execFileSync(compare.argv[0], compare.argv.slice(1)).length, 0)
  const recover = async (code, expected) => {
    let output = ""
    const stream = { write: text => { output += text } }
    const result = await runSyncPushCli({ argv: recovery.argv.slice(2), env, io: { stdout: stream, stderr: stream }, runWorker: assert.fail })
    assert.equal(result, code, output)
    assert.match(output, expected)
    assert.equal(provider.pushes.length, 2)
    assert.equal(provider.creates, 1)
  }
  const lock = join(git(lane, "rev-parse", "--absolute-git-dir"), "index.lock")
  return { ...f, parent, head, status, recover, saved, pending, lock, recoveryArgs: recovery.argv.slice(2) }
}

test("an open linked archive PR reconciles once and admits the next card without replay", async t => {
  const { lane, call, provider, head, status, recover, options: { env } } = await interruptedArchive(t)
  provider.history = true
  updateSyncStatus(lane, env, { checkout_recoveries: {} })
  await recover(0, /open.*nothing was pushed/iu)
  assert.equal(git(lane, "rev-parse", "HEAD"), head)
  assert.equal(git(lane, "status", "--porcelain"), "")
  assert.equal(status().worktree_pr.head, head)
  await recover(1, /no matching/iu)
  git(lane, "sparse-checkout", "add", "/track/next/")
  const next = await call("task_create", { track: "track", slug: "next", title: "Next card" })
  assert.equal(next.desk_pr?.url, url, JSON.stringify(next))
  assert.equal(provider.pushes.length, 3)
  assert.equal(provider.creates, 1)
})

test("linked recovery verifies the exact materialized link and CRLF bytes, then can finish a failed receipt write", async t => {
  const { lane, head, recover, options: { env } } = await interruptedArchive(t, true)
  const notes = join(lane, "track/_archive/existing/notes.txt")
  assert.equal(readFileSync(notes, "utf8"), "original\r\n")
  writeFileSync(notes, "original\n")
  assert.equal(git(lane, "diff"), "")
  await recover(1, /files|index/iu)
  writeFileSync(notes, "original\r\n")
  const state = syncStatusPath({ root: lane, env })
  const write = fsSync.writeFileSync
  const failed = t.mock.method(fsSync, "writeFileSync", (file, bytes, ...rest) => {
    if (String(file).startsWith(`${state}.`) && String(bytes).includes("worktree_pr")) throw new Error("disk full")
    return write(file, bytes, ...rest)
  })
  syncBuiltinESMExports()
  await recover(1, /already.*retry/iu)
  assert.equal(git(lane, "rev-parse", "HEAD"), head)
  failed.mock.restore()
  syncBuiltinESMExports()
  await recover(0, /reconciled/iu)
  assert.equal(readFileSync(notes, "utf8"), "original\r\n")
  if (process.platform !== "win32") assert.equal(fsSync.readlinkSync(join(lane, "track/_archive/existing/reference")), "notes.txt")
})

function mergeArchive({ options, provider, origin, head }, squash) {
  const remote = join(options.homeDir, "review")
  git(options.homeDir, "clone", "-q", origin, remote)
  git(remote, "config", "user.name", "Reviewer")
  git(remote, "config", "user.email", "reviewer@example.test")
  const commit = (file, text) => {
    writeFileSync(join(remote, file), text)
    git(remote, "add", file)
    git(remote, "commit", "-qm", "Independent work")
    git(remote, "push", "-q", "origin", "main")
    provider.main = git(remote, "rev-parse", "HEAD")
  }
  commit("other/work", "before merge\n")
  git(remote, "merge", "--quiet", squash ? "--squash" : "--no-ff", "--no-commit", head)
  git(remote, "commit", "-qm", "Archive approved")
  const oid = git(remote, "rev-parse", "HEAD")
  commit("other/work", "after merge\n")
  provider.override = { state: "MERGED", mergeCommit: { oid } }
  provider.deletedHead = head
  git(origin, "update-ref", "-d", `refs/heads/${branch}`, head)
  return commit
}

for (const squash of [true, false]) test(`a merged archive settles after unrelated changes, squash: ${squash}`, async t => {
  const f = await interruptedArchive(t)
  const { lane, provider, recover, head, call, origin } = f
  mergeArchive(f, squash)
  if (squash) assert.notEqual(git(origin, "merge-base", head, "main"), head)
  const sparse = git(lane, "sparse-checkout", "list")
  await recover(0, /merged.*nothing was pushed.*git switch -c/iu)
  assert.equal(git(lane, "rev-parse", "HEAD"), head)
  assert.equal(git(lane, "status", "--porcelain"), "")
  assert.equal(git(lane, "sparse-checkout", "list"), sparse)
  assert.equal(existsSync(join(lane, "track/_archive/existing/task.md")), false)
  git(lane, "fetch", "-q", "origin")
  git(lane, "switch", "-qc", "next-change", "origin/main")
  git(lane, "sparse-checkout", "add", "/track/next/")
  delete provider.override
  delete provider.deletedHead
  const next = await call("task_create", { track: "track", slug: "next", title: "Next card" })
  assert.equal(next.desk_pr?.branch, "next-change", JSON.stringify(next))
  assert.equal(provider.pushes.length, 3)
  assert.equal(provider.creates, 2)
  assert.equal(git(origin, "show", "main:track/_archive/existing/log.md").split("Only once.").length, 2)
})

test("linked recovery refuses wrong provenance, stale scope, changed files and active writers", async t => {
  const { options: { env }, lane, provider, recover, saved, head, parent, pending, base } = await interruptedArchive(t)
  const index = () => git(lane, "ls-files", "--stage")
  const before = index()
  assert.equal(pending("HEAD"), null)
  const replace = record => writeFileSync(`${syncStatusPath({ root: lane, env })}.${head}.checkout`, JSON.stringify(record))
  replace(null)
  await recover(1, /no matching/iu)
  replace({ ...saved, parent: "not a commit" })
  await recover(1, /no matching/iu)
  replace({ ...saved, checkout: { ...saved.checkout, paths: [card] } })
  await recover(1, /publication/iu)
  replace(saved)
  provider.remote = "https://github.example/wrong/desk.git"
  await recover(1, /origin|repository/iu)
  delete provider.remote
  for (const override of [{ headRefOid: parent }, { baseRefName: "other" }, { headRefName: "other" },
    { url: `${url}0`, number: 170 }, { isCrossRepository: true }, { state: "CLOSED" }, { state: "MERGED" },
    { state: "MERGED", mergeCommit: { oid: head } }]) {
    provider.override = override
    await recover(1, /pull request|merge/iu)
  }
  delete provider.override
  provider.onRead = () => { provider.remote = "https://github.example/changed/desk.git" }
  await recover(1, /origin|repository/iu)
  delete provider.onRead
  delete provider.remote
  const dir = git(lane, "rev-parse", "--absolute-git-dir")
  const marker = join(dir, "MERGE_HEAD")
  writeFileSync(marker, `${base}\n`, { flag: "wx" })
  try { await recover(1, /finish the Git operation/iu) } finally { await fs.unlink(marker) }
  const track = join(lane, "track/track.md")
  const original = readFileSync(track)
  git(lane, "update-index", "--skip-worktree", "track/track.md")
  await fs.unlink(track)
  await recover(1, /files|index/iu)
  git(lane, "update-index", "--no-skip-worktree", "track/track.md")
  writeFileSync(track, original)
  git(lane, "update-index", "--assume-unchanged", "track/track.md")
  writeFileSync(track, "hidden change\n")
  await recover(1, /files|index/iu)
  assert.equal(readFileSync(track, "utf8"), "hidden change\n")
  writeFileSync(track, original)
  git(lane, "update-index", "--no-assume-unchanged", "track/track.md")
  assert.equal(index(), before)
  assert.equal(git(lane, "rev-parse", "HEAD"), parent)
  assert.deepEqual(pending(head), saved)
  // Files Desk didn't publish neither stop the recovery nor change.
  const [draft, loose] = ["track/draft", "track/loose"].map(file => join(lane, file))
  writeFileSync(draft, "other writer\n")
  git(lane, "add", "--sparse", "track/draft")
  provider.onRead = () => writeFileSync(loose, "loose\n")
  await recover(0, /reconciled/iu)
  assert.equal(git(lane, "rev-parse", "HEAD"), head)
  assert.equal(git(lane, "status", "--porcelain"), "A  track/draft\n?? track/loose")
  assert.equal(readFileSync(draft, "utf8"), "other writer\n")
})

// Desk takes no lock while it recovers, so another writer can act right before the branch moves.
test("linked recovery keeps a file another writer stages meanwhile, and does not wait for Git's index lock", async t => {
  const { lane, provider, recover, head, lock } = await interruptedArchive(t)
  provider.onUpdateRef = () => {
    writeFileSync(join(lane, "track/draft"), "other writer\n")
    git(lane, "add", "--sparse", "track/draft")
    writeFileSync(lock, "another Git writer", { flag: "wx" })
  }
  await recover(0, /reconciled/iu)
  assert.equal(readFileSync(lock, "utf8"), "another Git writer")
  await fs.unlink(lock)
  assert.equal(git(lane, "rev-parse", "HEAD"), head)
  assert.equal(git(lane, "status", "--porcelain"), "A  track/draft")
})

test("linked recovery keeps a commit another writer makes meanwhile, and keeps its record", async t => {
  const { lane, provider, recover, head, saved, pending } = await interruptedArchive(t)
  let theirs
  provider.onUpdateRef = () => {
    git(lane, "commit", "-qm", "Another writer's commit")
    theirs = git(lane, "rev-parse", "HEAD")
  }
  await recover(1, /branch, checkout or publication record changed/iu)
  assert.equal(git(lane, "rev-parse", "HEAD"), theirs)
  assert.deepEqual(pending(head), saved)
})

test("linked recovery does not report success over files another writer put back, and finishes once they match again", async t => {
  const { lane, provider, recover, head, saved, pending } = await interruptedArchive(t)
  provider.onUpdateRef = () => git(lane, "reset", "-q", "--hard")
  await recover(1, /index or files differ/iu)
  delete provider.onUpdateRef
  assert.equal(git(lane, "rev-parse", "HEAD"), head)
  assert.notEqual(git(lane, "diff", "--cached", "--name-only"), "", "their change is left alone")
  assert.deepEqual(pending(head), saved)
  await recover(1, /index or files differ/iu)
  git(lane, "reset", "-q", "--hard")
  await recover(0, /reconciled/iu)
  assert.equal(pending(head), null)
})

for (const side of ["before", "after"]) test(`linked recovery killed ${side} it moves the branch leaves no lock, and a rerun finishes it`, async t => {
  const { lane, provider, recover, head, parent, lock, recoveryArgs, saved, pending, options: { env } } = await interruptedArchive(t)
  const pull = { url, number: 17, state: "OPEN", baseRefName: provider.base, headRefName: branch, headRefOid: head, isCrossRepository: false }
  const killed = childProcess.spawnSync(process.execPath, [KILLED_RECOVERY, side, JSON.stringify(pull), ...recoveryArgs], { encoding: "utf8", env: { ...process.env, ...env }, timeout: 60_000 })
  assert.notEqual(killed.status, 0)
  assert.equal(killed.stdout + killed.stderr, "")
  assert.equal(git(lane, "rev-parse", "HEAD"), side === "before" ? parent : head)
  assert.equal(existsSync(lock), false)
  git(lane, "update-index", "--refresh")
  assert.deepEqual(pending(head), saved)
  await recover(0, /reconciled/iu)
  assert.equal(git(lane, "rev-parse", "HEAD"), head)
  assert.equal(git(lane, "status", "--porcelain"), "")
})

test("the PR merge and current default must each preserve the archive paths", async t => {
  const f = await interruptedArchive(t)
  const { recover, lane, provider, base, parent } = f
  const commit = mergeArchive(f, true)
  const merge = provider.override.mergeCommit
  provider.override.mergeCommit = { oid: base }
  await recover(1, /paths/iu)
  provider.override.mergeCommit = merge
  const archived = "track/_archive/existing/task.md"
  const original = readFileSync(join(f.options.homeDir, "review", archived))
  commit(archived, "changed archive\n")
  await recover(1, /paths/iu)
  commit(archived, original)
  commit("track/track.md", "other row\n")
  await recover(1, /paths/iu)
  commit("track/track.md", readFileSync(join(lane, "track/track.md")))
  mkdirSync(join(f.options.homeDir, "review/track/existing"))
  commit(card, "new task\n")
  await recover(1, /paths/iu)
  assert.equal(git(lane, "rev-parse", "HEAD"), parent)
})

test("unsafe worktrees refuse before editing and a named desk cannot redirect to the primary clone", async t => {
  const { provider, options, lane, call, origin, base } = fixture(t)
  const before = readFileSync(join(lane, card))
  const refused = async () => {
    const answer = await call("task_update", { ...task, desk: "Solo", note: "must not appear" })
    assert.equal(answer.code, "desk_worktree_blocked", JSON.stringify(answer))
    assert.deepEqual(readFileSync(join(lane, card)), before)
    assert.equal(provider.pushes.length, 0)
  }
  options.env.DESK = join(options.homeDir, "personal-desk")
  options.env.DESK_PUBLICATION = "deferred"
  await refused()
  delete options.env.DESK_PUBLICATION
  git(lane, "switch", "-q", "--detach")
  assert.match(JSON.stringify(await call("task_update", { ...task, note: "no" })), /detached/iu)
  git(lane, "switch", "-q", branch)
  git(lane, "remote", "set-head", "origin", "-d")
  git(lane, "update-ref", `refs/remotes/origin/${branch}`, base)
  git(lane, "remote", "set-head", "origin", branch)
  await refused()
  git(lane, "remote", "set-head", "origin", "-d")
  await refused()
  git(lane, "remote", "set-head", "origin", "main")
  // The branch holds a commit this checkout lacks, so a push from here can't land.
  const theirs = git(origin, "-c", "user.name=Other", "-c", "user.email=other@example.test", "commit-tree", `${base}^{tree}`, "-p", base, "-m", "Theirs")
  git(origin, "update-ref", `refs/heads/${branch}`, theirs)
  await refused()
  assert.match((await call("task_update", { ...task, note: "no" })).message ?? "", /Pull origin\/repairs\/cards/u)
})

test("a card change joins the branch's own commits, and other uncommitted files stay out of it", async t => {
  const { lane, call, origin, provider, base, options: { env } } = fixture(t)
  const draft = join(lane, "track/existing/draft")
  writeFileSync(join(lane, "track/existing/mine"), "my work\n")
  git(lane, "add", "track/existing/mine")
  git(lane, "commit", "-qm", "My own work")
  const mine = git(lane, "rev-parse", "HEAD")
  assert.equal(finalUnpushedCheck({ root: lane, env }).state, "unpushed")
  writeFileSync(draft, "staged\n")
  git(lane, "add", "track/existing/draft")
  writeFileSync(draft, "staged, then edited\n")
  writeFileSync(join(lane, "track/existing/loose"), "untracked\n")
  writeFileSync(join(lane, "track/track.md"), "my edit\n")
  const before = git(lane, "status", "--porcelain")
  const files = head => git(origin, "diff", "--no-renames", "--name-only", `${head}^`, head).split("\n")

  const first = await call("task_update", { ...task, status: "cancelled", note: "With my work." })
  assert.equal(first.desk_pr?.url, url, JSON.stringify(first))
  assert.equal(git(origin, "rev-parse", `${branch}^`), mine)
  assert.equal(git(origin, "rev-parse", `${mine}^`), base)
  assert.deepEqual(files(first.desk_pr.head), [card])
  assert.equal(git(lane, "status", "--porcelain"), before)
  assert.equal(readFileSync(draft, "utf8"), "staged, then edited\n")
  assert.equal(git(lane, "show", ":track/existing/draft"), "staged")
  assert.match(first.desk_note, /also carried a commit of yours.*other uncommitted files are not in it/u)

  // Nothing new of the agent's goes up with the next write, so the answer doesn't say it again.
  const second = await call("task_update", { ...task, log: "Second." })
  assert.equal(second.desk_pr?.url, url, JSON.stringify(second))
  assert.doesNotMatch(second.desk_note, /of yours|uncommitted/u)
  assert.equal(git(lane, "status", "--porcelain"), before)

  // Commits made after the pull request opened, not pushed yet, go up with the next card change.
  git(lane, "commit", "-qm", "More of my work")
  git(lane, "commit", "-q", "--allow-empty", "-m", "And more")
  const third = await call("task_update", { ...task, note: "Third." })
  assert.equal(third.desk_pr?.url, url, JSON.stringify(third))
  assert.match(third.desk_note, /also carried 2 commits of yours/u)
  assert.deepEqual(files(third.desk_pr.head), [card])
  assert.equal(git(origin, "rev-parse", branch), third.desk_pr.head)
  assert.equal(provider.creates, 1)
})

test("a branch the agent already pushed gets its pull request from the first card change", async t => {
  const { lane, call, origin, provider } = fixture(t)
  git(lane, "commit", "-q", "--allow-empty", "-m", "Pushed work")
  git(lane, "push", "-q", "origin", branch)
  const answer = await call("task_update", { ...task, note: "On a pushed branch." })
  assert.equal(answer.desk_pr?.url, url, JSON.stringify(answer))
  assert.equal(git(origin, "rev-parse", branch), answer.desk_pr.head)
  assert.equal(provider.creates, 1)
  assert.match(answer.desk_note, /also carried a commit of yours/u)
})

test("a card change stops before editing when the branch's pull request is settled", async t => {
  const { lane, call, provider } = fixture(t)
  const first = await call("task_update", { ...task, note: "First" })
  assert.equal(first.desk_pr?.url, url, JSON.stringify(first))
  for (const state of ["MERGED", "CLOSED"]) {
    provider.override = { state }
    const answer = await call("task_update", { ...task, note: "Late" })
    assert.equal(answer.code, "desk_worktree_blocked", JSON.stringify(answer))
    assert.match(JSON.stringify(answer), /Create a branch from origin\/main.*pull\/17 already settled/u)
  }
  assert.equal(git(lane, "status", "--porcelain"), "")
  assert.equal(provider.pushes.length, 1)
})

test("a branch behind main takes a card change, unless main changed that card", async t => {
  const f = fixture(t)
  const { lane, call, origin, provider, options } = f
  const reviewer = join(options.homeDir, "reviewer")
  git(options.homeDir, "clone", "-q", origin, reviewer)
  git(reviewer, "config", "user.name", "Reviewer")
  git(reviewer, "config", "user.email", "reviewer@example.test")
  const advance = (file, text) => {
    writeFileSync(join(reviewer, file), text)
    git(reviewer, "commit", "-qam", "Parallel change")
    git(reviewer, "push", "-q", "origin", "main")
    provider.main = git(reviewer, "rev-parse", "HEAD")
  }
  advance("other/work", "parallel edit\n")
  const behind = await call("task_update", { ...task, note: "From behind." })
  assert.equal(behind.desk_pr?.url, url, JSON.stringify(behind))
  advance(card, "parallel edit\n")
  const answer = await call("task_update", { ...task, note: "Too late." })
  assert.equal(answer.code, "desk_worktree_blocked", JSON.stringify(answer))
  assert.match(JSON.stringify(answer), /Pull origin\/main into this worktree.*task\.md changed there/u)
  assert.equal(git(lane, "status", "--porcelain"), "")
  assert.equal(provider.pushes.length, 1)
})

test("an uncommitted change to the card itself is neither published nor overwritten", async t => {
  const { lane, call, provider } = fixture(t)
  const mine = `${readFileSync(join(lane, card), "utf8")}\nMy edit\n`
  writeFileSync(join(lane, card), mine)
  for (const stage of [false, true]) {
    if (stage) git(lane, "add", card)
    const answer = await call("task_update", { ...task, note: "Theirs" })
    assert.equal(answer.code, "desk_worktree_blocked", JSON.stringify(answer))
    assert.match(JSON.stringify(answer), /Commit or restore track\/existing\/task\.md/u)
    assert.equal(readFileSync(join(lane, card), "utf8"), mine)
  }
  assert.equal(provider.pushes.length, 0)
})

test("an archive in a worktree never carries a file the agent left uncommitted in the task folder", async t => {
  const { lane, call, origin } = fixture(t)
  assert.equal((await call("task_update", { ...task, status: "cancelled", note: "Stop." })).status, "updated")
  const draft = join(lane, "track/existing/draft")
  writeFileSync(draft, "mine\n")
  for (const stage of [false, true]) {
    if (stage) git(lane, "add", "track/existing/draft")
    const answer = await call("task_archive", task)
    assert.notEqual(answer.status, "archived", JSON.stringify(answer))
    assert.equal(readFileSync(draft, "utf8"), "mine\n")
    assert.doesNotMatch(git(origin, "ls-tree", "-r", "--name-only", branch), /draft/u)
  }
})

test("naming the worktree's own folder writes there, never in the primary clone", async t => {
  const { primary, lane, call } = fixture(t)
  const before = readFileSync(join(primary, card))
  const result = await call("task_update", { ...task, desk: lane, note: "named by its folder" })
  assert.equal(result.status, "updated", JSON.stringify(result))
  assert.match(readFileSync(join(lane, card), "utf8"), /named by its folder/)
  assert.deepEqual(readFileSync(join(primary, card)), before)
})

test("an unchanged capture needs no push; an interrupted log push is attempted just once", async t => {
  const { lane, provider, call, resolve } = fixture(t)
  await withWorktreePublication(lane, resolve().root.worktree, process.env, () => {
    const saved = publishCardCommit({ root: lane, relPaths: [card], message: "unchanged", defaultBranch: "main", spawnGit: childProcess.spawnSync })
    assert.equal(saved.ok, true)
    return saved
  })
  assert.equal(provider.pushes.length, 0)
  provider.refusePush = true
  const result = await call("task_update", { ...task, log: "once" })
  assert.equal(result.status, "commit_unknown", JSON.stringify(result))
  assert.match(result.commit.reason, /do not repeat/iu)
  assert.equal(provider.pushes.length, 1)
  assert.equal(provider.creates, 0)
})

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

test("a worktree log proof is the log's raw bytes: an invalid-UTF-8 append reads observed, a byte-swap does not (#3460 A.2)", async t => {
  const { lane, origin, provider, call } = fixture(t)
  const rel = "track/existing/log.md"
  const file = join(lane, rel)
  // Seed an existing log committed at HEAD with invalid UTF-8 bytes (`93 41 94`). Read as a UTF-8 string they fold to U+FFFD and re-encode to
  // more bytes, so a proof built from a string (the old path) describes the wrong length. The proof must describe the file's real bytes. The
  // seed commit is made the branch's base (origin/main) so the worktree stays a clean branch at origin/main for the publish.
  const prefix = Buffer.from("# Log: track/existing\n\n")
  writeFileSync(file, Buffer.concat([prefix, Buffer.from([0x93, 0x41, 0x94]), Buffer.from("\n")]))
  git(lane, "add", rel)
  git(lane, "commit", "-qm", "seed an invalid-UTF-8 log")
  const seeded = git(lane, "rev-parse", "HEAD")
  git(lane, "push", "-q", origin, `${seeded}:refs/heads/main`)
  git(lane, "update-ref", "refs/remotes/origin/main", seeded)
  provider.main = seeded
  const result = await call("task_update", { ...task, log: "Appended entry" })
  assert.equal(result.status, "logged", JSON.stringify(result))
  const head = git(lane, "rev-parse", "HEAD")
  const blob = execFileSync("git", ["-C", lane, "show", `${head}:${rel}`]) // raw bytes, no encoding
  // The proof's byte length is HEAD's own raw blob, not a UTF-8 round-trip that would inflate each invalid byte to three.
  assert.equal(result.published_log_bytes, blob.length, "the proof's byte length is the raw blob's, not a mangled UTF-8 length")
  assert.equal(headLogMatchesIntended(lane, process.env, rel, head, result), true, "the correct append reads observed against HEAD's own blob")
  // A clean filter that swapped the invalid bytes for U+FFFD on check-in would give HEAD a different blob (longer, different bytes): the
  // byte-exact proof must not read that as observed, so a filter that dropped our exact bytes can never be mistaken for the entry landing.
  const bad = blob.indexOf(Buffer.from([0x93, 0x41, 0x94]))
  const swapped = Buffer.concat([blob.subarray(0, bad), Buffer.from([0xEF, 0xBF, 0xBD, 0x41, 0xEF, 0xBF, 0xBD]), blob.subarray(bad + 3)])
  const filtered = (cmd, a, o) => (a.includes("show") ? { status: 0, stdout: swapped } : childProcess.spawnSync(cmd, a, o))
  assert.equal(headLogMatchesIntended(lane, process.env, rel, head, result, filtered), false, "a byte-swapped HEAD blob is not observed")
})

test("an explicit linked root remains PR-bound from another folder, and sparse cards still exist", async t => {
  const { lane, options, resolve, provider, call, base } = fixture(t)
  options.cwd = options.homeDir
  options.args.root = lane
  assert.equal(resolve().root.worktree?.primary, join(options.homeDir, "personal-desk"))
  git(lane, "sparse-checkout", "set", "--no-cone", "/_archive/old")
  const created = await call("task_create", { ...task, title: "Replacement" })
  assert.equal(created.code, "task_create_task_already_exists_at", JSON.stringify(created))
  const track = await call("track_create", { slug: "track", title: "Replacement", scope: "Test the cards; not the project." })
  assert.equal(track.code, "track_create_track_already_exists_at", JSON.stringify(track))
  assert.equal(git(lane, "rev-parse", "HEAD"), base)
  assert.equal(provider.pushes.length, 0)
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
  const method = after ? "writeFile" : "readFile"
  const original = fs[method]
  let fired = false
  t.mock.method(fs, method, async (name, ...args) => {
    const result = await original(name, ...args)
    if (!fired && name === file) {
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

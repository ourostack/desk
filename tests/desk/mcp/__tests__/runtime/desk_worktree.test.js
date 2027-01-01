import { test } from "node:test"
import { strict as assert } from "node:assert"
import childProcess from "node:child_process"
import nativeFs, { copyFileSync, existsSync, mkdirSync, promises as fs, readFileSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { createInterface } from "node:readline"
import { main } from "../../../../../plugins/desk/mcp/index.js"
import { bootOnce, resolveBootRoot } from "../../../../../plugins/desk/mcp/src/runtime/boot.js"
import { syncWorkspace } from "../../../../../plugins/desk/mcp/src/runtime/session-sync.js"
import { finalUnpushedCheck, logsMayBePending, runSyncPushCli } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { syncSummary } from "../../../../../plugins/desk/mcp/src/runtime/boot-text.js"
import * as server from "../../../../../plugins/desk/mcp/src/server.js"
import { publishCardCommit } from "../../../../../plugins/desk/mcp/src/util/main-publish.js"
import { withWorktreePublication } from "../../../../../plugins/desk/mcp/src/runtime/worktree-publication.js"
import { sessionClosed } from "./_session_closed.js"
import { osEnv } from "../_os_env.js"
import { git, branch, url, task, card, fixture } from "./_desk_worktree_helpers.js"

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
  const { lane, origin, provider, call, options } = fixture(t)
  if (race === "none") Object.assign(options.env, osEnv({ COPILOT_AGENT_SESSION_ID: "synthetic-merge-chat" }))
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
    const link = nativeFs.linkSync
    t.mock.method(nativeFs, "linkSync", (source, file) => {
      link(source, file)
      if (file === join(lane, merged)) writeFileSync(file, "Another writer.\n")
    })
    syncBuiltinESMExports()
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
  }
  const result = await call("task_update", race === "retry" ? merge : { ...merge, note: "One change.", log: "A log entry.", status: "cancelled" })
  if (race !== "none") {
    assert.match(readFileSync(join(lane, merged), "utf8"), /Another writer/u)
    // A retry's first call had already pushed the older card's entry; the edit and the move stay here.
    assert.equal(provider.pushes.length, race === "retry" ? 1 : 0)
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
  assert.match(git(origin, "ls-tree", "--name-only", `${branch}:track/keeper/_iterations/2026-01-01-existing`), /^\.desk-place-log-/mu)
  assert.equal(git(origin, "ls-tree", branch, "--", card), "")
  assert.equal(git(lane, "status", "--porcelain"), "")
})

test("one call from a pull request's worktree brings an archived task back and folds the new one into it", async t => {
  const { lane, origin, provider, call } = fixture(t)
  git(lane, "sparse-checkout", "add", "/track/keeper/", "/track/_archive/keeper/")
  mkdirSync(join(lane, "track/_archive/keeper"), { recursive: true })
  writeFileSync(join(lane, "track/_archive/keeper/task.md"), readFileSync(join(lane, card), "utf8").replace("processing", "done"))
  git(lane, "add", "track/_archive/keeper/task.md")
  git(lane, "commit", "-qm", "Keeper")
  const result = await call("task_update", { ...task, into_task: "keeper", return_reason: "It broke again" })
  assert.equal(result.desk_push, "pull_request", JSON.stringify(result))
  assert.equal(result.commit, undefined, JSON.stringify(result))
  assert.equal(provider.creates, 1)
  assert.doesNotMatch(JSON.stringify(result.kept_task), /default branch|desk_push/u, "the pull request is said once, for the whole call")
  assert.equal(git(origin, "rev-parse", branch), git(lane, "rev-parse", "HEAD"))
  assert.match(git(origin, "show", `${branch}:track/keeper/task.md`), /^status: processing$/mu)
  assert.match(git(origin, "show", `${branch}:track/keeper/log.md`), /was folded into this task/u)
  assert.match(git(origin, "show", `${branch}:track/keeper/_iterations/2026-01-01-existing/merged-task.md`), /merged_into: keeper/u)
  assert.equal(git(origin, "ls-tree", branch, "--", card, "track/_archive/keeper/task.md"), "")
  assert.equal(git(lane, "status", "--porcelain"), "")
})

for (const stop of ["push", "last push", "error"]) test(`a fold that stops after its first push says what is in the pull request and what isn't (${stop})`, async t => {
  const { lane, origin, call } = fixture(t)
  git(lane, "sparse-checkout", "add", "/track/keeper/", "/track/_archive/keeper/")
  mkdirSync(join(lane, "track/_archive/keeper"), { recursive: true })
  writeFileSync(join(lane, "track/_archive/keeper/task.md"), readFileSync(join(lane, card), "utf8").replace("processing", "done"))
  git(lane, "add", "track/_archive/keeper/task.md")
  git(lane, "commit", "-qm", "Keeper")
  let pushes = 0
  const spawn = childProcess.spawnSync
  const mock = t.mock.method(childProcess, "spawnSync", (command, args, opts) =>
    stop !== "error" && args?.includes("push") && ++pushes > (stop === "push" ? 1 : 2) ? { status: 1, stdout: "", stderr: "refused" } : spawn(command, args, opts))
  syncBuiltinESMExports()
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports() })
  const result = await call("task_update", { ...task, into_task: "keeper", return_reason: "It broke again", ...(stop === "error" && { step: { id: "valve", state: "someday" } }) })
  assert.match(git(origin, "ls-tree", "-r", "--name-only", branch), /track\/keeper\/task\.md/u)
  assert.notEqual(result.desk_pushed, true)
  assert.match(stop === "error" ? result.message : result.desk_note, /earlier part of this call is in pull request https:/u)
  if (stop !== "error") assert.ok(result.commit?.status)
  assert.doesNotMatch(JSON.stringify(result.kept_task ?? {}), /default branch|desk_push/u)
})

test("a create sent again after a refused push says it isn't saved, and the call it gives puts it in the pull request", async t => {
  const { lane, origin, call } = fixture(t)
  let refuse = true
  const spawn = childProcess.spawnSync
  const mock = t.mock.method(childProcess, "spawnSync", (command, args, opts) =>
    refuse && args?.includes("push") ? { status: 1, stdout: "", stderr: "refused" } : spawn(command, args, opts))
  syncBuiltinESMExports()
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports() })
  const ask = { track: "track", slug: "quiet-boiler", title: "The boiler is quiet" }
  assert.ok((await call("task_create", ask)).commit.status)
  refuse = false
  const twice = await call("task_create", ask)
  assert.equal(twice.status, "already_there", JSON.stringify(twice))
  const saved = await call("desk_save", JSON.parse(/desk_save (\{.*\})\.$/u.exec(twice.not_saved)[1]))
  assert.equal(saved.desk_push, "pull_request", JSON.stringify(saved))
  assert.match(git(origin, "show", `${branch}:track/quiet-boiler/task.md`), /The boiler is quiet/u)
  assert.equal(git(lane, "status", "--porcelain"), "")
})

test("a rename whose update isn't pushed doesn't say the whole call was", async t => {
  const { call } = fixture(t)
  let pushes = 0
  const spawn = childProcess.spawnSync
  const mock = t.mock.method(childProcess, "spawnSync", (command, args, opts) =>
    args?.includes("push") && ++pushes > 1 ? { status: 1, stdout: "", stderr: "refused" } : spawn(command, args, opts))
  syncBuiltinESMExports()
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports() })
  const result = await call("task_update", { ...task, to_slug: "renamed", note: "hello" })
  assert.ok(result.update.commit.status, JSON.stringify(result))
  assert.notEqual(result.desk_pushed, true)
  assert.match(result.desk_note, /`update\.commit` says/u)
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

test("a folder origin refuses a worktree note before writing or pushing", async t => {
  const { lane, provider, call } = fixture(t)
  provider.remote = "../example/workspace.git"
  const before = readFileSync(join(lane, card), "utf8")
  const head = git(lane, "rev-parse", "HEAD")
  const answer = await call("task_update", { ...task, note: "A note." })
  assert.equal(answer.code, "pr_publication_give_the_repository_a_github")
  assert.match(JSON.stringify(answer), /publication remote.*GitHub HTTPS or SSH address.*\.\.\/example\/workspace\.git/u)
  assert.equal(readFileSync(join(lane, card), "utf8"), before)
  assert.equal(git(lane, "rev-parse", "HEAD"), head)
  assert.equal(provider.pushes.length, 0)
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

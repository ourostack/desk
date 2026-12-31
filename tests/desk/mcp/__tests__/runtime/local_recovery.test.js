import { test } from "node:test"
import assert from "node:assert/strict"
import { copyFileSync, mkdirSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { PassThrough } from "node:stream"
import * as path from "node:path"
import { realpathSync } from "node:fs"
import { main } from "../../../../../plugins/desk/mcp/index.js"
import * as server from "../../../../../plugins/desk/mcp/src/server.js"
import { runAdmissionJob } from "../../../../../plugins/desk/mcp/src/runtime/admission-worker.js"
import { syncWorkspace } from "../../../../../plugins/desk/mcp/src/runtime/session-sync.js"
import { standingAuthorityLine } from "../../../../../plugins/desk/mcp/src/runtime/standing-authority.js"
import { sessionClosed } from "./_session_closed.js"
import { statusObservedSince } from "./_status_observation.js"
import { mkTempRoot } from "../_temp_roots.js"
import { removeTreeSync } from "../_remove_tree.js"

// A folder of this file's own, removed when the file ends. It was named by the process id alone and never removed, so a later run that got the same process id (Windows reuses them quickly) found the earlier run's repositories and failed 19 tests on their leftover branches, remotes and cards.
const here = realpathSync(await mkTempRoot("local-recovery-fixtures-"))
let sequence = 0
function fixture() {
  const root = path.join(here, `desk-${process.pid}-${++sequence}`)
  mkdirSync(path.join(root, "work", "one"), { recursive: true })
  writeFileSync(path.join(root, "work", "one", "task.md"), "---\nname: One\nstatus: drafting\n---\n\n# One\n")
  git(root, "init", "-b", "main")
  git(root, "config", "user.name", "Fixture")
  git(root, "config", "user.email", "fixture@example.invalid")
  git(root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "add", ".")
  git(root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "fixture")
  return root
}
function git(root, ...args) {
  // Fixture setup and readback only: a git process on a loaded Windows runner can take well over 5 s (#614, #2832).
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8", timeout: 60_000, windowsHide: true })
  assert.equal(
    result.status,
    0,
    `git ${args.join(" ")} (status: ${result.status}, error: ${result.error?.code ?? "none"}, signal: ${result.signal ?? "none"}): ${result.stderr || result.stdout || ""}`,
  )
  return result.stdout.trim()
}
const env = () => ({
  ...process.env,
  GIT_AUTHOR_NAME: "Fixture", GIT_COMMITTER_NAME: "Fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_EMAIL: "fixture@example.invalid",
})
function args(root, operation = "task_update") {
  return ["--root", root, "--operation", operation]
}
function input(value) {
  const stream = new PassThrough()
  stream.end(typeof value === "string" ? value : JSON.stringify(value))
  return stream
}
const update = { track: "work", slug: "one", status: "processing" }

// Admission, front door, card validation and Git writes are production.
async function launch(options) {
  const toServer = new PassThrough()
  const fromServer = new PassThrough()
  const handle = await main({
    ...options, input: toServer, output: fromServer,
    stateHome: path.join(options.cwd, ".session-state"),
    stderr: { write() {} }, admissionKickoffMs: 0,
    offload: runAdmissionJob,
    runtimeInspector: null,
    readinessPolicy: options.readinessPolicy ?? { semantic: "unsupported" },
    runtimeImporter: async () => server,
  })
  return {
    input: toServer, output: fromServer,
    close: async () => {
      // A refusal may arrive before admission settles. This fixture owns that asynchronous in-process launch as well as the front door.
      // `idle` waits for the attempt running when it is called, and a degraded session starts another at once, so ask until none is running.
      const settleBy = Date.now() + 15000
      while (handle.admission.running && Date.now() < settleBy) await handle.admission.idle({ waitMs: settleBy - Date.now() })
      assert.equal(handle.admission.running, false, "fixture admission must settle before the session closes")
      toServer.end()
      await sessionClosed(handle)
    },
  }
}
async function recover(root, value = update, extra = [], launcher = launch, operation) {
  const { runRecovery } = await import("../../../../../plugins/desk/mcp/scripts/local-recovery.js")
  const result = await runRecovery({
    argv: [...args(root, operation), ...extra], env: env(), cwd: root,
    input: input(value), launch: launcher, timeoutMs: 15000,
  })
  // A session that failed to close fails the test with its own error, not with the code the report gives it.
  if (result.shutdownError) throw result.shutdownError
  return result
}

test("local recovery is a maintained entry point", async () => {
  const file = new URL("../../../../../plugins/desk/mcp/scripts/local-recovery.js", import.meta.url)
  assert.doesNotThrow(() => readFileSync(file), "the recovery entry point must exist")
})

test("same-root update commits only the requested card, preserving staged and unstaged work", async () => {
  const root = fixture()
  writeFileSync(path.join(root, "staged.txt"), "staged\n")
  git(root, "add", "staged.txt")
  writeFileSync(path.join(root, "loose.txt"), "unstaged\n")
  const result = await recover(root)
  assert.equal(result.exitCode, 0, JSON.stringify(result.report))
  assert.equal(result.report.actualRoot, root)
  assert.equal(result.report.effects.mutation, "reported_applied")
  assert.match(readFileSync(path.join(root, "work/one/task.md"), "utf8"), /status: processing/u)
  assert.equal(git(root, "show", "--format=", "--name-only", "HEAD"), "work/one/task.md")
  assert.equal(git(root, "diff", "--cached", "--name-only"), "staged.txt")
  assert.equal(readFileSync(path.join(root, "loose.txt"), "utf8"), "unstaged\n")
})

for (const [name, value] of [
  ["JSON", '{"note":"SECRET_PARSE_SENTINEL",'],
  ["status", { ...update, status: "SECRET_INVALID_STATUS" }],
  ["frontmatter", { ...update, frontmatter: "SECRET_INVALID_FRONTMATTER" }],
  ["containment", { ...update, track: ".." }],
  ["missing card", { ...update, slug: "absent" }],
]) {
  test(`invalid ${name} refuses without changing the card or HEAD`, async () => {
    const root = fixture()
    const before = readFileSync(path.join(root, "work/one/task.md"), "utf8")
    const head = git(root, "rev-parse", "HEAD")
    const result = await recover(root, value)
    assert.notEqual(result.exitCode, 0)
    assert.equal(readFileSync(path.join(root, "work/one/task.md"), "utf8"), before)
    assert.equal(git(root, "rev-parse", "HEAD"), head)
    assert.doesNotMatch(JSON.stringify(result.report), /SECRET_/u)
    if (name !== "JSON") assert.equal(result.report.effects.mutation, "unknown", `isError alone cannot prove no write: ${JSON.stringify(result.report)}`)
  })
}

test("a missing explicit root never launches or falls back", async () => {
  const root = fixture()
  const result = await recover(path.join(root, "missing"), update, [], async () => assert.fail("no launch"))
  assert.equal(result.report.code, "root_unavailable")
  assert.equal(result.report.effects.mutation, "not_dispatched")
})

test("actual-root mismatch refuses before dispatch", async () => {
  const requested = fixture()
  const actual = fixture()
  const before = git(actual, "rev-parse", "HEAD")
  const result = await recover(requested, update, [], (options) => launch({ ...options, argv: ["--root", actual] }))
  assert.equal(result.report.code, "root_mismatch")
  assert.equal(result.report.actualRoot, actual)
  assert.equal(result.report.effects.mutation, "not_dispatched")
  assert.equal(git(actual, "rev-parse", "HEAD"), before)
})

test("commit failure remains partial and retains the real applied write", async (t) => {
  const root = fixture()
  const head = git(root, "rev-parse", "HEAD")
  writeFileSync(path.join(root, ".git", "index.lock"), "fixture lock")
  const result = await recover(root)
  assert.equal(result.exitCode, 2, JSON.stringify(result.report))
  assert.equal(result.report.effects.commit, "failed")
  assert.equal(result.report.effects.push, "not_dispatched")
  assert.equal(result.report.result.desk_push, undefined)
  assert.equal(result.report.result.status, "commit_failed")
  assert.match(result.report.result.commit.reason, /index\.lock/u)
  t.diagnostic(JSON.stringify({ exitCode: result.exitCode, status: result.report.result.status, commit: result.report.effects.commit }))
  assert.match(readFileSync(path.join(root, "work/one/task.md"), "utf8"), /status: processing/u)
  assert.equal(git(root, "rev-parse", "HEAD"), head)
})

test("a configured remote without an upstream cannot deliver this card", async () => {
  const root = fixture()
  git(root, "remote", "add", "origin", path.join(root, "nonexistent-remote"))
  const result = await recover(root)
  assert.equal(result.exitCode, 2)
  assert.equal(result.report.effects.push, "blocked")
  assert.equal(result.report.code, "push_blocked")
  assert.equal(result.report.result.desk_push_blocked, "no_upstream")
  assert.match(readFileSync(path.join(root, "work/one/task.md"), "utf8"), /status: processing/u)
})

// No text on a card decides publication. The launcher carries the agreed scope into the server.
for (const deferred of [false, true]) {
  test(`${deferred ? "deferred publication commits and leaves the remote alone" : "without deferral the same write reaches the remote"}`, async () => {
    const root = fixture()
    const project = fixture()
    const projectRemote = `${project}-remote`
    git(here, "init", "--bare", "-b", "main", projectRemote)
    git(project, "remote", "add", "origin", projectRemote)
    git(project, "push", "--quiet", "-u", "origin", "main")
    const refs = () => git(projectRemote, "show-ref")
    const initialRefs = refs()
    git(project, "commit", "--allow-empty", "-m", "Local change")
    const grant = `From now on, update the project when I ask and commit locally. Do not push ${deferred ? "anything, including this desk" : "the project"}.`
    writeFileSync(path.join(root, "AGENTS.md"), `## Standing authority\n\n"${grant}" (operator, chat, 2026-10-01)\n`)
    const card = path.join(root, "work", "one", "task.md")
    writeFileSync(card, readFileSync(card, "utf8").replace("status: drafting", `status: drafting\nrepos:\n  - name: project\n    local_path: ../${path.basename(project)}`))
    git(root, "add", "AGENTS.md", "work/one/task.md")
    git(root, "commit", "-m", "Standing go for project changes")
    assert.ok(standingAuthorityLine({ root }).includes(grant))
    const remote = `${root}-remote`
    git(here, "init", "--bare", "-b", "main", remote)
    git(root, "remote", "add", "origin", remote)
    git(root, "push", "--quiet", "-u", "origin", "main")
    const before = git(root, "--git-dir", remote, "rev-parse", "refs/heads/main")
    let serverEnv
    try {
      const result = await recover(root, update, deferred ? ["--publication", "deferred"] : [], (options) => {
        if (deferred) assert.deepEqual(options.argv.slice(-2), ["--publication", "deferred"])
        serverEnv = process.env
        return launch({ ...options, env: process.env })
      })
      assert.equal(result.report.effects.commit, "observed", JSON.stringify(result.report))
      assert.equal(result.report.effects.push, deferred ? "deferred" : "pending")
      assert.equal(result.exitCode, deferred ? 0 : 2)
      assert.equal(serverEnv.DESK_PUBLICATION, deferred ? "deferred" : undefined)
      const committed = git(root, "rev-parse", "HEAD")
      assert.notEqual(committed, before)
      let landed = before
      for (let waited = 0; waited < 15_000 && landed === before; waited += 250) {
        await new Promise((resolve) => setTimeout(resolve, 250))
        if (deferred && waited >= 6000) break
        landed = git(root, "--git-dir", remote, "rev-parse", "refs/heads/main")
      }
      assert.equal(landed, deferred ? before : committed)
      assert.equal(refs(), initialRefs, "a desk write never publishes the local project commit")
      assert.equal(result.report.result.desk_pushed, false)
      assert.equal(result.report.result.desk_push, deferred ? "deferred" : "pending")
      assert.equal(result.report.result.desk_commit, git(root, "rev-parse", "--short", committed))
      assert.match(result.report.result.desk_note, deferred ? /publication is deferred/iu : /pushing it in the background/u)
    } finally {
      delete process.env.DESK_PUBLICATION
    }
  })
}

test("deferred publication keeps a feature checkout's card and its locally committed log off every remote ref", async () => {
  const root = fixture()
  const remote = `${root}-remote`
  git(here, "init", "--bare", "-b", "main", remote)
  git(root, "remote", "add", "origin", remote)
  git(root, "push", "--quiet", "-u", "origin", "main")
  git(root, "remote", "set-head", "origin", "main")
  git(root, "switch", "-c", "work", "--track", "origin/main")
  const before = git(remote, "show-ref")
  let session
  const result = await recover(root, { ...update, log: "Checked locally." }, ["--publication", "deferred"], options => {
    session = options.env
    return launch(options)
  })
  assert.equal(git(remote, "show-ref"), before, "a synchronous default-branch push bypassed deferral")
  assert.equal(result.report.effects.commit, "observed", JSON.stringify(result.report))
  assert.equal(result.report.effects.log, "observed")
  assert.equal(result.report.effects.push, "deferred")
  assert.equal(result.report.result.desk_pushed, false)
  assert.equal(result.report.result.desk_push, "deferred")
  assert.equal(result.report.result.log.desk_push, "deferred")
  assert.equal(result.report.result.log.commit, "committed")
  assert.equal(result.report.result.log.committer, "this_session")
  assert.match(result.report.result.desk_note, /publication is deferred/iu)
  assert.match(git(root, "show", "HEAD:work/one/task.md"), /status: processing/u)
  // The log now commits locally, the way the card already does on a deferred feature checkout; nothing is pushed.
  assert.equal(git(root, "status", "--porcelain", "--", "work/one/log.md"), "")
  assert.match(git(root, "show", "HEAD:work/one/log.md"), /Checked locally/u)
  const sync = await syncWorkspace({ root, env: session, scheduleDelivery: () => assert.fail("started a background push") })
  assert.equal(sync.unpushed.delivering, false)
  assert.equal(git(remote, "show-ref"), before)
})

test("an unknown publication mode refuses before launch", async () => {
  const root = fixture()
  const result = await recover(root, update, ["--publication", "later"], async () => assert.fail("no launch"))
  assert.equal(result.report.code, "invalid_arguments")
})

test("state-branch options cannot override undeclared branch policy", async () => {
  const root = fixture()
  const head = git(root, "rev-parse", "HEAD")
  const result = await recover(root, update, ["--state-branch", "main"], async () => assert.fail("no launch"))
  assert.equal(result.report.code, "state_branch_not_declared")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
})

// A fake server that answers every request, after `statusDelayMs` for desk_status, and answers task_update after `updateDelayMs`
// (never, when it is null). It records each task_update it receives and applies an effect before answering.
function fakeServer(root, { statusDelayMs = 0, updateDelayMs = null, onDispatch, onStatus, tool = "task_update", result = { status: "nothing_to_commit" } }) {
  return async () => {
    const toServer = new PassThrough()
    const fromServer = new PassThrough()
    const reply = (id, result, delayMs) => setTimeout(() => fromServer.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n"), delayMs)
    toServer.on("data", (chunk) => {
      const request = JSON.parse(chunk.toString())
      if (!request.id) return
      if (request.method === "tools/list") return reply(request.id, { tools: [{ name: tool }] }, 0)
      if (request.params?.name === "desk_status") {
        onStatus?.()
        return reply(request.id, { content: [{ type: "text", text: JSON.stringify({
        state: "ready", root: { valid: true, path: root }, write_scope: { mode: "workspace", person: null, relative_path: "." },
        sync: "no remote configured",
        }) }] }, statusDelayMs)
      }
      if (request.params?.name === tool) {
        onDispatch()
        writeFileSync(path.join(root, "applied.txt"), "effect before answer")
        if (updateDelayMs !== null) reply(request.id, { content: [{ type: "text", text: JSON.stringify(result) }] }, updateDelayMs)
        return
      }
      reply(request.id, {}, 0)
    })
    return { input: toServer, output: fromServer, close: async () => toServer.end() }
  }
}

test("timeout after dispatch is unknown and is never resent", async () => {
  const root = fixture()
  let dispatches = 0
  const { runRecovery } = await import("../../../../../plugins/desk/mcp/scripts/local-recovery.js")
  // The dispatched call's own budget starts when it is sent, so a loaded machine's slow startup cannot spend it first.
  const result = await runRecovery({
    argv: args(root), env: env(), cwd: root, input: input(update), dispatchTimeoutMs: 80,
    launch: fakeServer(root, { onDispatch: () => dispatches++ }),
  })
  assert.equal(result.report.code, "timeout")
  assert.equal(result.report.effects.mutation, "unknown")
  assert.match(result.report.readback, /HEAD/u)
  assert.equal(dispatches, 1)
  assert.equal(readFileSync(path.join(root, "applied.txt"), "utf8"), "effect before answer")
})

test("a slow startup does not shorten the dispatched call's budget", async () => {
  const root = fixture()
  let dispatches = 0
  const { runRecovery } = await import("../../../../../plugins/desk/mcp/scripts/local-recovery.js")
  // Startup spends 300 of its 400 ms; the dispatched call then answers after 300 ms, inside its own 2 s budget. With one deadline
  // for the whole session, the call would time out with an applied but unknown write.
  const result = await runRecovery({
    argv: args(root), env: env(), cwd: root, input: input(update), timeoutMs: 400, dispatchTimeoutMs: 2000,
    launch: fakeServer(root, { statusDelayMs: 300, updateDelayMs: 300, onDispatch: () => dispatches++ }),
  })
  assert.equal(dispatches, 1)
  assert.notEqual(result.report.code, "timeout", JSON.stringify(result.report))
  assert.equal(result.report.effects.mutation, "reported_complete", JSON.stringify(result.report))
})

test("the whole run ends within its total budget, which caps the dispatched call's own budget", async (t) => {
  const root = fixture()
  let dispatches = 0
  const { runRecovery } = await import("../../../../../plugins/desk/mcp/scripts/local-recovery.js")
  // Advance the budget clock by exactly 300 ms at preflight. Real sleeping made
  // this test refuse before dispatch when instrumented Git/setup spent the
  // remaining budget on a loaded host. Keep all budgets and the real elapsed
  // ceiling: the write's real 300 ms answer must lose to its capped 200 ms timer.
  const clockStart = Date.now()
  let clock = clockStart
  t.mock.method(Date, "now", () => clock)
  const started = performance.now()
  const result = await runRecovery({
    argv: args(root), env: env(), cwd: root, input: input(update), timeoutMs: 400, dispatchTimeoutMs: 2000, totalTimeoutMs: 500,
    launch: fakeServer(root, { onStatus: () => { clock = clockStart + 300 }, updateDelayMs: 300, onDispatch: () => dispatches++ }),
  })
  assert.equal(dispatches, 1)
  assert.equal(result.report.code, "timeout", JSON.stringify(result.report))
  assert.equal(result.report.effects.mutation, "unknown")
  assert.equal(readFileSync(path.join(root, "applied.txt"), "utf8"), "effect before answer")
  assert.ok(performance.now() - started < 1500, "the run ended near its 500 ms total, not after the write's 2 s")
})

// task_update used to write such a card and skip the commit, and the recovery reported `commit_not_observed`; it now commits the card
// with the edit it already held, and its answer says so.
test("an already edited card is committed with its earlier edit, and the answer says the commit includes it", async () => {
  const root = fixture()
  const head = git(root, "rev-parse", "HEAD")
  writeFileSync(path.join(root, "work/one/task.md"), readFileSync(path.join(root, "work/one/task.md"), "utf8") + "\nLocal edit\n")
  const result = await recover(root)
  assert.equal(result.report.effects.commit, "observed", JSON.stringify(result.report))
  assert.notEqual(git(root, "rev-parse", "HEAD"), head)
  assert.match(result.report.result.included_uncommitted_changes, /this commit includes them/u)
  assert.match(git(root, "show", "HEAD:work/one/task.md"), /Local edit/u)
  assert.equal(git(root, "status", "--porcelain", "--", "work/one/task.md"), "")
})

for (const [operation, value, expected] of [
  ["task_create", { track: "work", slug: "two", title: "Two" }, "work/two/task.md"],
  ["task_archive", { track: "work", slug: "one", outcome: "cancelled" }, "work/_archive/one/task.md"],
  ["desk_save", { files: [{ path: "report.txt", content: "PRIVATE_CONTENT_SENTINEL" }], message: "Save report" }, "report.txt"],
]) {
  test(`${operation} uses the full validated pipeline and exact-path Git commits`, async () => {
    const root = fixture()
    writeFileSync(path.join(root, "peer.txt"), "peer")
    git(root, "add", "peer.txt")
    const result = await recover(root, value, [], launch, operation)
    assert.equal(result.exitCode, 0, JSON.stringify(result.report))
    assert.equal(result.report.result.desk_push, "not_applicable")
    assert.doesNotMatch(result.report.result.desk_note, /pushing .*in the background/u)
    assert.ok(readFileSync(path.join(root, expected)).length > 0)
    assert.ok(git(root, "show", "--format=", "--name-only", "HEAD").includes(expected))
    assert.equal(git(root, "diff", "--cached", "--name-only"), "peer.txt")
    assert.doesNotMatch(JSON.stringify(result.report), /PRIVATE_CONTENT_SENTINEL/u)
  })
}

for (const file of [undefined, "notes.md"]) for (const [other, change, expected] of [
  ["commits elsewhere", (root) => writeFileSync(path.join(root, "work/other.md"), "other\n"), "observed"],
  ["merges unrelated work", (root) => {
    git(root, "checkout", "-q", "-b", "side", "HEAD^")
    writeFileSync(path.join(root, "side.md"), "side\n")
    git(root, "add", "side.md")
    git(root, "commit", "-m", "side")
    git(root, "checkout", "-q", "main")
    git(root, "merge", "--no-ff", "--no-edit", "side")
    writeFileSync(path.join(root, "work/other.md"), "other\n")
  }, "observed"],
  ["replaces it", (root, to) => writeFileSync(path.join(root, to), "an unrelated card\n"), "unknown"],
  ["moves it away", (root, to) => renameSync(path.join(root, to), path.join(root, "work/elsewhere.md")), "unknown"],
  ["puts it back", (root, to, from) => { mkdirSync(path.dirname(path.join(root, from)), { recursive: true }); renameSync(path.join(root, to), path.join(root, from)) }, "unknown"],
]) test(`an archived ${file ? "file" : "task"} reads ${expected} when another session then ${other}`, async () => {
  const root = fixture()
  writeFileSync(path.join(root, "work/one/notes.md"), "notes\n")
  git(root, "add", ".")
  git(root, "commit", "-m", "notes")
  const from = file ? "work/one/notes.md" : "work/one/task.md"
  const to = file ? "work/one/_archive/notes.md" : "work/_archive/one/task.md"
  const launcher = async (options) => {
    const session = await launch(options)
    const seen = new PassThrough()
    session.output.on("data", (chunk) => {
      if (chunk.toString().includes('\\"archived\\"')) {
        change(root, to, from)
        git(root, "add", "-A", "work")
        git(root, "commit", "-m", "Another session's work")
      }
      seen.write(chunk)
    })
    return { ...session, output: seen }
  }
  const { report } = await recover(root, { track: "work", slug: "one", ...(file ? { file } : { outcome: "cancelled" }) }, [], launcher, "task_archive")
  assert.equal(report.result?.status, "archived", JSON.stringify(report))
  assert.equal(git(root, "log", "-1", "--format=%s"), "Another session's work")
  assert.equal(report.effects.commit, expected, JSON.stringify(report))
})

for (const file of [undefined, "notes.md"]) test(`archiving a ${file ? "file" : "card"} that Git never tracked reads observed`, async () => {
  const root = fixture()
  const seed = file ? "work/one/notes.md" : "work/one/seed.md"
  writeFileSync(path.join(root, seed), "text\n")
  if (!file) {
    git(root, "rm", "-q", "--cached", "work/one/task.md")
    git(root, "add", seed)
    git(root, "commit", "-m", "card not committed yet")
  }
  const { report, exitCode } = await recover(root, { track: "work", slug: "one", ...(file ? { file } : { outcome: "cancelled" }) }, [], launch, "task_archive")
  assert.equal(report.result?.status, "archived", JSON.stringify(report))
  assert.equal(report.effects.commit, "observed", JSON.stringify(report))
  assert.equal(exitCode, 0)
})

test("person authority denial preserves card and HEAD", async () => {
  const root = fixture()
  const head = git(root, "rev-parse", "HEAD")
  const card = readFileSync(path.join(root, "work/one/task.md"), "utf8")
  const result = await recover(root, update, ["--person", "ari"])
  assert.equal(result.report.code, "admission_refused")
  assert.equal(result.report.effects.mutation, "not_dispatched")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(readFileSync(path.join(root, "work/one/task.md"), "utf8"), card)
})

test("provider/person disagreement is not bypassed by local recovery", async () => {
  const root = fixture()
  const head = git(root, "rev-parse", "HEAD")
  const result = await recover(root, update, ["--person", "ari"], (options) => launch({
    ...options,
    readinessPolicy: { semantic: "unsupported", write_authority: "person", authority_provider: "registry" },
    authorityProviders: { registry: async () => ({ mode: "person", person: "bob" }) },
  }))
  assert.equal(result.report.code, "admission_refused")
  assert.equal(result.report.effects.mutation, "not_dispatched")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
})

test("declared state branch preserves the runtime's refusal without switching dirty state", async () => {
  const root = fixture()
  const config = path.join(root, "activation.json")
  writeFileSync(config, JSON.stringify({ schema_version: 1, desk: { root, state_branch: "main" } }))
  git(root, "switch", "-c", "feature")
  writeFileSync(path.join(root, "work/one/task.md"), readFileSync(path.join(root, "work/one/task.md"), "utf8") + "\nDirty\n")
  const head = git(root, "rev-parse", "HEAD")
  const result = await recover(root, update, ["--activation-config", config, "--state-branch", "main"])
  assert.equal(result.report.code, "admission_refused")
  assert.equal(result.report.effects.mutation, "not_dispatched")
  assert.equal(git(root, "branch", "--show-current"), "feature")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.match(readFileSync(path.join(root, "work/one/task.md"), "utf8"), /Dirty/u)
})

test("a legitimately declared person scope writes only that person's card", async () => {
  const root = fixture()
  mkdirSync(path.join(root, "desks/ari/work/one"), { recursive: true })
  writeFileSync(path.join(root, "desks/ari/work/one/task.md"), readFileSync(path.join(root, "work/one/task.md"), "utf8"))
  git(root, "add", "desks")
  git(root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "person fixture")
  const workspaceCard = readFileSync(path.join(root, "work/one/task.md"), "utf8")
  const result = await recover(root, update, ["--person", "ari"], (options) => launch({
    ...options, readinessPolicy: { semantic: "unsupported", write_authority: "person" },
  }))
  assert.equal(result.exitCode, 0, JSON.stringify(result.report))
  assert.equal(git(root, "show", "--format=", "--name-only", "HEAD"), "desks/ari/work/one/task.md")
  assert.equal(readFileSync(path.join(root, "work/one/task.md"), "utf8"), workspaceCard)
})

test("stdin waiting is bounded before any launch", async () => {
  const { runRecovery } = await import("../../../../../plugins/desk/mcp/scripts/local-recovery.js")
  const root = fixture()
  const waiting = new PassThrough()
  // The watchdog is a test bound, not a successful fallback.
  const watchdog = setTimeout(() => waiting.end("{}"), 1000)
  const started = Date.now()
  try {
    const result = await runRecovery({
      argv: args(root), env: env(), cwd: root, input: waiting,
      launch: async () => assert.fail("input timeout must not launch"), timeoutMs: 50,
    })
    assert.equal(result.report.code, "timeout")
    assert.equal(result.report.effects.mutation, "not_dispatched")
    assert.ok(Date.now() - started < 500)
  } finally {
    clearTimeout(watchdog)
    waiting.destroy()
  }
})

for (const [operation, value, refused] of [
  ["task_update", update, false],
  ["task_create", { track: "work", slug: "two", title: "Two" }, false],
  ["task_archive", { track: "work", slug: "one", outcome: "cancelled" }, false],
  ["desk_save", { files: [{ path: "report.txt", content: "Report" }], message: "Save" }, false],
  ["task_update", { ...update, status: "invalid" }, true],
  ["task_update", { ...update, frontmatter: [] }, true],
  ["task_update", { ...update, track: ".." }, true],
  ["task_update", { ...update, slug: "missing" }, true],
]) {
  test(`ordinary MCP and local entry have the same ${refused ? "refusal" : "write"} outcome: ${operation} ${JSON.stringify(value)}`, async () => {
    await import("../_isolated_env.mjs")
    const { startInProcess } = await import("./_in_process_desk.js")
    const mcpRoot = fixture()
    const localRoot = fixture()
    const desk = await startInProcess({
      argv: ["--root", mcpRoot], cwd: mcpRoot, env: env(),
      stateHome: path.join(mcpRoot, ".session-state"), runtimeInspector: null,
      readinessPolicy: { semantic: "unsupported" },
      runtimeImporter: async () => server,
    })
    try {
      const since = Date.now()
      await desk.statusUntil((state) => state.state === "ready" &&
        statusObservedSince(state, { root: mcpRoot, since }), { deadlineMs: 15000 })
      let direct = await desk.call(operation, value)
      if (operation === "task_create" && !refused) {
        assert.equal(direct.payload.status, "not_created", "an agent is shown the cards already there; a recovery goes on by itself")
        direct = await desk.call(operation, value)
      }
      const local = await recover(localRoot, value, [], launch, operation)
      assert.equal(direct.isError, refused, JSON.stringify(direct.payload))
      assert.equal(local.exitCode === 0, !refused, JSON.stringify(local.report))
      // A run that fails before the tool answers has no result; the report then names the code and the step that failed.
      assert.equal(local.report.result?.status, direct.payload.status, JSON.stringify(local.report))
      assert.equal(git(localRoot, "show", "--format=", "--name-only", "HEAD"), git(mcpRoot, "show", "--format=", "--name-only", "HEAD"))
      if (refused) {
        assert.equal(readFileSync(path.join(localRoot, "work/one/task.md"), "utf8"), readFileSync(path.join(mcpRoot, "work/one/task.md"), "utf8"))
      }
    } finally {
      await desk.close()
    }
  })
}

for (const delayedResolution of [false, true]) test(`the spawned CLI updates a real Git desk through ordinary bootstrap with no test runtime${delayedResolution ? " while destination verification is pending" : ""}`, {
  skip: process.platform === "win32" ? "This native Unix fixture verifies exact PID teardown with ps; protocol and in-process Git coverage remain cross-platform." : false,
}, async () => {
  const root = fixture()
  const home = path.join(root, ".child-home")
  mkdirSync(home)
  const activation = path.join(root, "activation.json")
  writeFileSync(activation, JSON.stringify({
    schema_version: 1, desk: { root },
    desk_runtime: { root: "workspace", write_authority: "workspace", lexical: "required", semantic: "unsupported" },
  }))
  const file = path.join(root, "input.json")
  writeFileSync(file, JSON.stringify(update))
  const preload = path.join(root, "delayed-worker.cjs")
  const statusEvidence = path.join(root, "pending-status.jsonl")
  const delayMarker = path.join(root, "completed-status.marker")
  const completedStatus = path.join(root, "completed-status.json")
  const resolverEvidence = path.join(root, "resolver-delay.jsonl")
  const beforeCount = Number(git(root, "rev-list", "--count", "HEAD"))
  if (delayedResolution) {
    // Delay only delivery to the real resolver worker. Bootstrap, admission,
    // runtime, authority, status consumer and mutation all remain production.
    writeFileSync(preload, `
const threads = require("node:worker_threads");
const { syncBuiltinESMExports } = require("node:module");
const { appendFileSync, existsSync } = require("node:fs");
const OriginalWorker = threads.Worker;
threads.Worker = class extends OriginalWorker {
  postMessage(job, ...rest) {
    if (job?.kind === "resolve" && existsSync(${JSON.stringify(delayMarker)})) {
      appendFileSync(${JSON.stringify(resolverEvidence)}, JSON.stringify({
        observedCompletedStatus: true, injectedDelayMs: 150, at: new Date().toISOString(),
      }) + "\\n");
      setTimeout(() => super.postMessage(job, ...rest), 150);
    } else {
      return super.postMessage(job, ...rest);
    }
  }
};
syncBuiltinESMExports();
if (threads.isMainThread) {
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = function(chunk, ...rest) {
    try {
      const response = JSON.parse(String(chunk));
      const status = JSON.parse(response.result?.content?.[0]?.text);
      if (status.admission) appendFileSync(${JSON.stringify(statusEvidence)}, JSON.stringify({
        state: status.state, writes: status.admission.writes,
        detail: status.status_detail, from: status.status_detail_from,
        pending: status.detail_pending, root: status.root?.path, scope: status.write_scope?.mode ?? null, at: new Date().toISOString(),
      }) + "\\n");
    } catch {}
    return write(chunk, ...rest);
  };
}
`)
  }
  const script = delayedResolution
    ? new URL("./_prewarmed_recovery.js", import.meta.url)
    : new URL("../../../../../plugins/desk/mcp/scripts/local-recovery.js", import.meta.url)
  const { fileURLToPath } = await import("node:url")
  const result = spawnSync(process.execPath, [
    fileURLToPath(script), ...args(root), "--activation-config", activation, "--input-file", file,
  ], {
    cwd: root, encoding: "utf8", timeout: 75000,
    env: {
      ...env(), HOME: home, USERPROFILE: home,
      XDG_CACHE_HOME: path.join(home, "cache"), XDG_STATE_HOME: path.join(home, "state"),
      XDG_CONFIG_HOME: path.join(home, "config"), XDG_DATA_HOME: path.join(home, "data"),
      XDG_RUNTIME_DIR: path.join(home, "runtime"),
      ...(delayedResolution ? {
        NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --require=${JSON.stringify(preload)}`,
        DESK_FIXTURE_DELAY_MARKER: delayMarker, DESK_FIXTURE_COMPLETED_STATUS: completedStatus,
      } : {}),
    },
  })
  assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`)
  const report = JSON.parse(result.stdout)
  if (delayedResolution) {
    const completed = JSON.parse(readFileSync(completedStatus, "utf8"))
    assert.equal(completed.state, "ready")
    assert.equal(completed.root, root)
    assert.ok(completed.elapsedMs < 200, "observable completed status retains the unchanged cap")
    assert.ok(completed.readinessElapsedMs < 15000, "prewarm retains the original readiness deadline")
    assert.equal(completed.observations.at(-1).ready, true)
    assert.equal(completed.observations.at(-1).qualified, true)
    assert.equal(completed.observations.at(-1).elapsedMs, completed.elapsedMs)
    assert.ok(completed.observations.every((sample) => Number.isFinite(sample.elapsedMs) && sample.elapsedMs >= 0))
    assert.equal(report.preflight.statusDetail, "cached_in_owned_session")
    assert.ok(Date.parse(report.preflight.statusDetailFrom) > 0)
    const observed = readFileSync(statusEvidence, "utf8").trim().split("\n").map(JSON.parse)
    // Several pending-marked details can be answered while resolution is delayed, and the client keeps polling until a ready status
    // also passes its write-scope check, so its preflight need not be the first one: on Linux CI it was one computed about 0.7 s
    // later. The preflight must be one of the pending-marked details answered after the prewarm finished.
    const answered = observed.filter((status) => Date.parse(status.at) >= Date.parse(completed.completedObservedAt) &&
      status.detail?.includes("Destination verification is pending") && status.detail.startsWith("cached:"))
    assert.ok(answered.length > 0, "the actual bootstrap must publish a completed same-context detail while resolution is pending")
    const pending = answered.find((status) => status.from === report.preflight.statusDetailFrom)
    assert.ok(pending, `the preflight must use a pending-marked detail: ${JSON.stringify({ preflight: report.preflight, answered })}`)
    assert.equal(pending.writes, "refused")
    assert.equal(pending.root, root)
    assert.ok(Date.parse(pending.from) > 0)
    if (completed.from) assert.ok(Date.parse(pending.from) >= Date.parse(completed.from), "pending detail never predates the observed completed cache")
    const delayed = readFileSync(resolverEvidence, "utf8").trim().split("\n").map(JSON.parse)
    assert.ok(delayed.length > 0)
    assert.ok(delayed.every((job) => job.observedCompletedStatus && job.injectedDelayMs === 150 &&
      Date.parse(job.at) >= Date.parse(completed.completedObservedAt)))
  }
  assert.equal(report.actualRoot, root)
  assert.equal(report.effects.commit, "observed")
  assert.equal(git(root, "show", "--format=", "--name-only", "HEAD"), "work/one/task.md")
  assert.equal(Number(git(root, "rev-list", "--count", "HEAD")), beforeCount + 1, "no mutation replay")
  assert.match(readFileSync(path.join(root, "work/one/task.md"), "utf8"), /status: processing/u)
})

// A queued log is in the working tree when the call returns. Its commit belongs to Desk's background writer, so the tests below accept either moment and only assert what holds at both.
async function commitOfLog(root, rel, headBefore) {
  const stop = Date.now() + 30000
  while (Date.now() < stop) {
    if (git(root, "rev-parse", "HEAD") !== headBefore && git(root, "status", "--porcelain", "--", rel) === "") return git(root, "show", "--format=", "--name-only", "HEAD")
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  return null
}
const logOnly = { track: "work", slug: "one", log: "Diagnosed: the P0 cause is the stale index." }

function assertQueuedOrObserved(result, rel, headBefore, root) {
  const { report } = result
  assert.equal(report.effects.mutation, "reported_applied", JSON.stringify(report))
  assert.equal(report.queued.path, rel)
  assert.match(readFileSync(path.join(root, rel), "utf8"), /stale index/u, "the entry is in the log whichever moment this reads")
  assert.notEqual(report.code, "unexpected_tool_result")
  if (report.effects.log === "queued") {
    assert.equal(result.exitCode, 2)
    assert.equal(report.status, "partial")
    assert.equal(report.code, "commit_queued")
    assert.equal(report.effects.commit, "queued")
    assert.equal(report.git.headBefore, report.git.headAfter, "nothing committed at return")
    assert.match(report.readback, /Do not resend/u)
  } else {
    assert.equal(report.effects.log, "observed")
    assert.equal(report.effects.commit, "observed")
    assert.notEqual(report.git.headAfter, headBefore)
  }
}

test("a log-only update is reported as an admitted queued write, not unexpected_tool_result", async () => {
  const root = fixture()
  const headBefore = git(root, "rev-parse", "HEAD")
  const result = await recover(root, logOnly)
  assertQueuedOrObserved(result, "work/one/log.md", headBefore, root)
  assert.equal(result.report.effects.push, "not_applicable")
  assert.equal(await commitOfLog(root, "work/one/log.md", headBefore), "work/one/log.md")
  assert.equal(Number(git(root, "rev-list", "--count", `${headBefore}..HEAD`)), 1, "one commit, no replay")
})

test("a log-only update in a published member desk is queued under the default coordination purpose", async () => {
  const root = fixture()
  mkdirSync(path.join(root, "desks/ari/work/one"), { recursive: true })
  mkdirSync(path.join(root, ".desk"))
  writeFileSync(path.join(root, "desks/ari/work/one/task.md"), readFileSync(path.join(root, "work/one/task.md"), "utf8"))
  writeFileSync(path.join(root, ".desk/content-home.json"), JSON.stringify({
    schema_version: 1, mode: "declared-purpose", repository: "sample/context",
    context_purposes: ["coordination", "project-plan", "metadata", "source-context", "historical-evidence", "migration-pointer"],
    product_purposes: ["product-contract", "product-tool", "product-run-artifact"],
  }))
  git(root, "add", ".")
  git(root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "member desk")
  const remote = path.join(here, `remote-${process.pid}-${++sequence}.git`)
  git(root, "init", "--bare", "-b", "main", remote)
  git(root, "remote", "add", "origin", remote)
  git(root, "push", "--quiet", "-u", "origin", "main")
  const headBefore = git(root, "rev-parse", "HEAD")
  const rel = "desks/ari/work/one/log.md"
  const result = await recover(root, logOnly, ["--person", "ari"], (options) => launch({
    ...options, readinessPolicy: { semantic: "unsupported", write_authority: "person" },
  }))
  assertQueuedOrObserved(result, rel, headBefore, root)
  assert.equal(result.report.effects.push, "pending")
  assert.equal(await commitOfLog(root, rel, headBefore), rel)
  assert.equal(readFileSync(path.join(root, "work/one/task.md"), "utf8").includes("log"), false)
})

test("a mixed update keeps the observed card commit and the queued log separate, at either timing", async () => {
  const root = fixture()
  const headBefore = git(root, "rev-parse", "HEAD")
  const result = await recover(root, { ...logOnly, status: "processing" })
  const { report } = result
  // Under heavy host load the real card commit can exhaust its own time budget; recovery then correctly says commit_unknown, and the deterministic cases below cover the observed path.
  if (report.result.commit?.status === "unknown") return assert.equal(report.code, "commit_unknown")
  assert.equal(report.effects.commit, "observed", JSON.stringify(report))
  assert.equal(report.queued.path, "work/one/log.md")
  assert.ok(["queued", "observed"].includes(report.effects.log), JSON.stringify(report))
  assert.equal(result.exitCode, report.effects.log === "queued" ? 2 : 0)
  if (report.effects.log === "queued") assert.equal(report.code, "commit_queued")
  assert.match(readFileSync(path.join(root, "work/one/task.md"), "utf8"), /status: processing/u)
  // Whichever commit lands first, the log ends committed once, under its own path.
  const stop = Date.now() + 30000
  while (Date.now() < stop && spawnSync("git", ["cat-file", "-e", "HEAD:work/one/log.md"], { cwd: root, timeout: 60_000, windowsHide: true }).status !== 0) await new Promise((resolve) => setTimeout(resolve, 200))
  assert.equal(git(root, "status", "--porcelain", "--", "work/one/log.md"), "")
  assert.equal(Number(git(root, "rev-list", "--count", `${headBefore}..HEAD`)), 2)
  assert.equal(git(root, "log", "--format=%H", "--", "work/one/log.md").split("\n").length, 1)
})

// The fake server's tool call applies `during` to the fixture before answering, so each timing is exact rather than raced.
const MIXED = { status: "updated", commit: { status: "committed" }, log: { path: "work/one/log.md", commit: "queued" } }
function commitCard(root) {
  writeFileSync(path.join(root, "work/one/task.md"), "---\nname: One\nstatus: processing\n---\n\n# One\n")
  git(root, "add", "work/one/task.md")
  git(root, "commit", "-m", "card")
}
async function mixed(during, answer = MIXED, extra = [], before = () => {}) {
  const root = fixture()
  before(root)
  const cardCommit = () => git(root, "log", "-1", "--format=%H", "--", "work/one/task.md")
  const seedCard = cardCommit()
  const stamped = answer === MIXED ? { ...answer } : answer // clone only the shared MIXED constant; keep a test's own object identity
  const { runRecovery } = await import("../../../../../plugins/desk/mcp/scripts/local-recovery.js")
  const result = await runRecovery({
    argv: [...args(root), ...extra], env: env(), cwd: root, input: input(logOnly),
    launch: fakeServer(root, { onDispatch: () => {
      during(root)
      // Mirror the real tool: a call that committed the card returns that commit's id, unless the test set its own desk_commit.
      const now = cardCommit()
      if (now !== seedCard && !("desk_commit" in answer)) stamped.desk_commit = now
    }, updateDelayMs: 0, result: stamped }),
  })
  return { root, ...result }
}
const writeLog = (root) => writeFileSync(path.join(root, "work/one/log.md"), `# Log\n\n## entry\n\n${logOnly.log}\n`)

test("a retained push failure does not override this log's actual worker dispatch", async () => {
  const { report } = await mixed(writeLog, { status: "logged", path: "work/one/log.md", commit: "queued", desk_push_blocked: "push_not_started", committer: "background_worker" })
  assert.equal(report.queued.committer, "background_worker")
  assert.match(report.readback, /background writer/u)
})

test("a committed log with a failed card reports the card failure, keeps the log, and is not resent", async () => {
  const commitLog = (root) => {
    writeFileSync(path.join(root, "work/one/log.md"), `# Log\n\n## entry\n\n${logOnly.log}\n\ncommitted by the fixture\n`)
    git(root, "add", "work/one/log.md")
    git(root, "commit", "-m", "log")
  }
  const answer = { status: "commit_failed", commit: { status: "failed", reason: "fixture card failure" }, log: { path: "work/one/log.md", commit: "committed", committer: "this_session", desk_push: "deferred" } }
  const { report, exitCode, root } = await mixed(commitLog, answer, ["--publication", "deferred"])
  assert.equal(report.effects.commit, "failed", JSON.stringify(report))
  assert.equal(report.code, "commit_failed")
  assert.equal(report.effects.log, "observed")
  assert.equal(report.effects.push, "deferred")
  assert.equal(exitCode, 2)
  assert.match(report.readback, /committed locally/u)
  assert.match(git(root, "show", "HEAD:work/one/log.md"), /committed by the fixture/u)
})

test("a card-only worktree-check failure with a committed log is not a card commit: the log's HEAD move is not credited to the card (#3460)", async () => {
  // Deferred next_step + log: the card's own worktree check fails, so task.md's new next step stays on disk uncommitted, but Desk
  // commits the log. HEAD moves because of the log alone; recovery must read that as incomplete card publication, never a card write.
  const logCommittedCardOnDisk = (root) => {
    writeFileSync(path.join(root, "work/one/task.md"), "---\nname: One\nstatus: processing\n---\n\n# One\n\nnext step stays on disk\n") // edited, never committed
    writeFileSync(path.join(root, "work/one/log.md"), `# Log\n\n## entry\n\n${logOnly.log}\n\ncommitted by the fixture\n`)
    git(root, "add", "work/one/log.md")
    git(root, "commit", "-m", "log")
  }
  const answer = { status: "updated", log: { path: "work/one/log.md", commit: "committed", committer: "this_session", desk_push: "deferred" } }
  const { report, exitCode, root } = await mixed(logCommittedCardOnDisk, answer, ["--publication", "deferred"])
  assert.equal(report.effects.commit, "not_observed", JSON.stringify(report))
  assert.equal(report.effects.log, "observed")
  assert.equal(report.code, "commit_not_observed")
  assert.equal(report.status, "partial")
  assert.equal(exitCode, 2)
  // The only commit the move carried was the log; the card's new next step is still only on disk.
  assert.equal(git(root, "show", "--format=", "--name-only", "HEAD"), "work/one/log.md")
  assert.match(git(root, "show", "HEAD:work/one/task.md"), /status: drafting/u)
  assert.doesNotMatch(git(root, "show", "HEAD:work/one/task.md"), /next step stays on disk/u)
})

test("another writer's unrelated commit during a failed card update is not this card's commit (#3460)", async () => {
  // The card's own Git worktree check fails, so no desk_commit is returned, but a concurrent writer commits an unrelated card in the
  // same window. The HEAD move is the other writer's, not this card's, so the card must read not_observed, never a successful write.
  const otherWriterCommits = (root) => {
    mkdirSync(path.join(root, "work/two"), { recursive: true })
    writeFileSync(path.join(root, "work/two/task.md"), "---\nname: Two\nstatus: processing\n---\n\n# Two\n")
    git(root, "add", "work/two/task.md")
    git(root, "commit", "-m", "another writer")
  }
  const answer = { status: "updated", log: { path: "work/one/log.md", commit: "queued" } } // card failed its worktree check: no desk_commit
  const { report, exitCode, root } = await mixed(otherWriterCommits, answer)
  assert.equal(report.effects.commit, "not_observed", JSON.stringify(report))
  assert.equal(report.code, "commit_not_observed")
  assert.equal(report.status, "partial")
  assert.equal(exitCode, 2)
  assert.match(git(root, "show", "HEAD:work/one/task.md"), /status: drafting/u) // this card's next step never reached HEAD
  assert.equal(git(root, "show", "--format=", "--name-only", "HEAD"), "work/two/task.md") // only the other writer's commit landed
})

test("a desk_commit Git cannot resolve leaves the card unknown, not not_observed (#3460)", async () => {
  // The card really committed, but the reachability check cannot decide (a missing commit object). Recovery must stay unknown rather
  // than claim the card was not committed; a failed history read is not evidence of absence.
  const answer = { status: "updated", desk_commit: "0".repeat(40), log: { path: "work/one/log.md", commit: "queued" } }
  const { report, exitCode } = await mixed((root) => { commitCard(root) }, answer)
  assert.equal(report.effects.commit, "unknown", JSON.stringify(report))
  assert.equal(exitCode, 2)
})

test("a desk_commit already in HEAD before the call is not credited to this card (#3460)", async () => {
  // The tool returns a commit that was already present before the call, and the card then commits. Reachable-now is not enough: it
  // must not have been reachable before, or an older commit would read as this call's card write.
  const root = fixture()
  const seed = git(root, "rev-parse", "HEAD")
  const { runRecovery } = await import("../../../../../plugins/desk/mcp/scripts/local-recovery.js")
  const answer = { status: "updated", desk_commit: seed, log: { path: "work/one/log.md", commit: "queued" } }
  const { report, exitCode } = await runRecovery({
    argv: [...args(root)], env: env(), cwd: root, input: input(logOnly),
    launch: fakeServer(root, { onDispatch: () => commitCard(root), updateDelayMs: 0, result: answer }),
  })
  assert.equal(report.effects.commit, "not_observed", JSON.stringify(report))
  assert.equal(exitCode, 2)
})

test("a committed-log claim is unknown, not observed, when HEAD does not hold it", async () => {
  // The marker says committed, but the fixture only stages the entry, so HEAD never gains it.
  const stageOnly = (root) => {
    writeFileSync(path.join(root, "work/one/log.md"), "# Log\n\n## entry\n\nclaimed but only staged\n")
    git(root, "add", "work/one/log.md")
  }
  const answer = { status: "logged", path: "work/one/log.md", commit: "committed", committer: "this_session", desk_push: "deferred" }
  const { report, exitCode } = await mixed(stageOnly, answer, ["--publication", "deferred"])
  assert.equal(report.effects.log, "unknown", JSON.stringify(report))
  assert.equal(report.code, "log_evidence_unknown")
  assert.equal(exitCode, 2)
})

test("a verified branch PR and the new committed log agree on successful worktree publication", async () => {
  const answer = { status: "logged", path: "work/one/log.md", desk_pushed: true }
  const { report, exitCode } = await mixed(root => {
    writeLog(root)
    git(root, "add", answer.path)
    git(root, "commit", "-m", "log")
    answer.desk_pr = { url: "https://github.example/example/desk/pull/1", head: git(root, "rev-parse", "HEAD") }
    answer.desk_root = root
  }, answer)
  assert.equal(report.effects.log, "observed")
  assert.equal(report.effects.push, "pull_request")
  assert.equal(exitCode, 0)
})

// A clean filter that keeps blank lines and headings and drops the entry's text on its way into Git.
function dropsEntryText(root) {
  git(root, "config", "filter.striptext.clean", `node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>process.stdout.write(d.split(String.fromCharCode(10)).filter(l=>!l||l[0]==='#').join(String.fromCharCode(10))))"`)
  writeFileSync(path.join(root, ".gitattributes"), "work/one/log.md filter=striptext\n")
}
function swapsLetters(root) {
  for (const way of ["clean", "smudge"]) git(root, "config", `filter.swap.${way}`, "tr a-zA-Z n-za-mN-ZA-M")
  writeFileSync(path.join(root, ".gitattributes"), "work/one/log.md filter=swap\n")
}
function dropsNewWording(root) {
  git(root, "config", "filter.dropnow.clean", `node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>process.stdout.write(d.split(String.fromCharCode(10)).filter(l=>!l.startsWith('- Now')).join(String.fromCharCode(10))))"`)
  writeFileSync(path.join(root, ".gitattributes"), "work/one/log.md filter=dropnow\n")
}
const correction = { track: "work", slug: "one", correct: [{ wrong: "The API listens on 4410.", right: "It listens on 4700.", checked: "config" }] }
for (const [name, value, text, answer] of [
  ["a log entry", logOnly, logOnly.log, { status: "logged", path: "work/one/log.md" }],
  ["a log entry beside a card change", { ...logOnly, status: "processing" }, logOnly.log, { status: "updated", log: { path: "work/one/log.md" } }],
  ["a correction", correction, "- Was: The API listens on 4410.\n- Now: It listens on 4700. (checked: config)", { status: "updated", log: { path: "work/one/log.md" } }],
]) for (const [when, prepare, expected] of [
  ["reached HEAD", () => {}, "observed"],
  ["was dropped by a clean filter", dropsEntryText, "unknown"],
  ["was encrypted by a filter that a checkout reverses", swapsLetters, "observed"],
  ...(name === "a correction" ? [["lost its new wording to a clean filter", dropsNewWording, "unknown"]] : []),
  ["was already there before the call", (root, log) => { writeFileSync(path.join(root, "work/one/log.md"), log); git(root, "add", "."); git(root, "commit", "-m", "older") }, "unknown"],
]) test(`${name} published from a worktree reads ${expected} when it ${when}`, async () => {
  const root = fixture()
  const log = `# Log\n\n## 2026-12-28 12:00\n\n${text}\n`
  prepare(root, log)
  const reply = { ...answer, desk_root: root, desk_pushed: true }
  const { runRecovery } = await import("../../../../../plugins/desk/mcp/scripts/local-recovery.js")
  const { report, exitCode } = await runRecovery({
    argv: args(root), env: env(), cwd: root, input: input(value),
    launch: fakeServer(root, { onDispatch: () => {
      writeFileSync(path.join(root, "work/one/log.md"), log)
      commitCard(root)
      git(root, "add", "-A", "work", ...(when.includes("filter") ? [".gitattributes"] : []))
      git(root, "commit", "--allow-empty", "-m", "log")
      const head = git(root, "rev-parse", "HEAD")
      Object.assign(reply, { desk_commit: head, desk_pr: { url: "https://github.example/example/desk/pull/1", head } })
    }, updateDelayMs: 0, result: reply }),
  })
  assert.equal(report.effects.log, expected, JSON.stringify(report))
  assert.equal(exitCode, expected === "observed" ? 0 : 2)
  if (expected === "unknown") {
    assert.equal(report.code, "log_evidence_unknown")
    assert.match(report.readback, /entry at work\/one\/log\.md .*Do not resend/u)
  }
})

// `git` for the recovery's own reads: `failing` maps a shell pattern of its arguments to what happens instead.
function gitThat(root, failing) {
  if (Object.keys(failing).length === 0) return env()
  const bin = path.join(root, ".git", "shim")
  mkdirSync(bin)
  const real = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim()
  const cases = Object.entries(failing).map(([pattern, answer]) => `  ${pattern}) ${answer} ;;`).join("\n")
  writeFileSync(path.join(bin, "git"), `#!/bin/sh\ncase "$*" in\n${cases}\nesac\nexec "${real}" "$@"\n`, { mode: 0o755 })
  return { ...env(), PATH: `${bin}${path.delimiter}${process.env.PATH}` }
}
const needsShell = { skip: process.platform === "win32" && "The stand-in git is a shell script" }

for (const [name, options, result, failing] of [
  ["an archive whose answer names no path", {}, {}, {}],
  ["an archive whose answer names a live path", {}, { path: "work/one/task.md" }, {}],
  ["an archive that no commit shows", {}, { path: "work/_archive/two/task.md" }, {}],
  ["an archive when Git can't read the history", needsShell, { path: "work/_archive/one/task.md" }, { "*full-history*": "exit 1" }],
  ["an archive when Git is cut off reading what a commit holds", needsShell, { path: "work/_archive/one/task.md" }, { "*--quiet*:./*": "kill -9 $$" }],
]) test(`${name} reads unknown`, options, async () => {
  const root = fixture()
  const { runRecovery } = await import("../../../../../plugins/desk/mcp/scripts/local-recovery.js")
  const { report, exitCode } = await runRecovery({
    argv: args(root, "task_archive"), env: gitThat(root, failing), cwd: root, input: input({ track: "work", slug: "one", outcome: "cancelled" }),
    launch: fakeServer(root, { tool: "task_archive", onDispatch: () => {
      mkdirSync(path.join(root, "work/_archive"))
      git(root, "mv", "work/one", "work/_archive/one")
      git(root, "commit", "-m", "archive")
    }, updateDelayMs: 0, result: { status: "archived", ...result } }),
  })
  assert.equal(report.effects.commit, "unknown", JSON.stringify(report))
  assert.equal(report.code, "commit_not_observed")
  assert.equal(exitCode, 2)
})

const corrected = "- Was: The API listens on 4410.\n- Now: It listens on 4700. (checked: config)"
for (const [name, options, value, { text = logOnly.log, answer = { path: "work/one/log.md" }, failing = {}, expected = "unknown" }] of [
  ["a correction sent as JSON text", {}, { ...correction, correct: JSON.stringify(correction.correct) }, { text: corrected, expected: "observed" }],
  ["an entry beside a correction that isn't JSON", {}, { ...logOnly, correct: "not JSON" }, { expected: "observed" }],
  ["an entry beside a correction with a part missing", {}, { ...logOnly, correct: [{ wrong: "Old." }] }, { expected: "observed" }],
  ["an entry whose answer names no log", {}, logOnly, { answer: null }],
  ["an entry when Git can't read the log's text", needsShell, logOnly, { failing: { "*cat-file*": "exit 1" } }],
  ["an entry when Git is cut off finding the log", needsShell, logOnly, { failing: { "*--quiet*:./*": "kill -9 $$" } }],
]) test(`${name}, published from a worktree, reads ${expected}`, options, async () => {
  const root = fixture()
  const reply = { status: "updated", desk_root: root, desk_pushed: true, ...(answer && { log: answer }) }
  const { runRecovery } = await import("../../../../../plugins/desk/mcp/scripts/local-recovery.js")
  const { report, exitCode } = await runRecovery({
    argv: args(root), env: gitThat(root, failing), cwd: root, input: input(value),
    launch: fakeServer(root, { onDispatch: () => {
      writeFileSync(path.join(root, "work/one/log.md"), `# Log\n\n## 2026-12-28 12:00\n\n${text}\n`)
      git(root, "add", "work")
      git(root, "commit", "-m", "log")
      const head = git(root, "rev-parse", "HEAD")
      Object.assign(reply, { desk_commit: head, desk_pr: { url: "https://github.example/example/desk/pull/1", head } })
    }, updateDelayMs: 0, result: reply }),
  })
  assert.equal(report.effects.log, expected, JSON.stringify(report))
  assert.equal(exitCode, expected === "observed" ? 0 : 2)
  if (expected === "unknown") assert.match(report.readback, answer === null ? /^The entry at the task's log\.md was/u : /^The entry at work\/one\/log\.md was/u)
})

for (const [read, failing] of [["finding the log", (before) => ({ [`*--quiet*${before}:./*`]: "kill -9 $$" })], ["reading its text", (before) => ({ [`*cat-file*${before}:./*`]: "exit 1" })]]) test(`an old entry isn't taken for the new one when only ${read} in the commit before the call fails`, needsShell, async () => {
  const root = fixture()
  writeFileSync(path.join(root, "work/one/log.md"), `# Log\n\n## 2026-12-28 12:00\n\n${logOnly.log}\n`)
  git(root, "add", "work")
  git(root, "commit", "-m", "older")
  const before = git(root, "rev-parse", "HEAD")
  const reply = { status: "logged", path: "work/one/log.md", desk_root: root, desk_pushed: true }
  const { runRecovery } = await import("../../../../../plugins/desk/mcp/scripts/local-recovery.js")
  const { report, exitCode } = await runRecovery({
    argv: args(root), env: gitThat(root, failing(before)), cwd: root, input: input(logOnly),
    launch: fakeServer(root, { onDispatch: () => {
      git(root, "commit", "--allow-empty", "-m", "nothing of the entry")
      const head = git(root, "rev-parse", "HEAD")
      Object.assign(reply, { desk_commit: head, desk_pr: { url: "https://github.example/example/desk/pull/1", head } })
    }, updateDelayMs: 0, result: reply }),
  })
  assert.equal(report.effects.log, "unknown", JSON.stringify(report))
  assert.equal(exitCode, 2)
})

test("an archive that left its source behind isn't confirmed when only the read of the source is cut off", needsShell, async () => {
  const root = fixture()
  const { runRecovery } = await import("../../../../../plugins/desk/mcp/scripts/local-recovery.js")
  const { report, exitCode } = await runRecovery({
    argv: args(root, "task_archive"), env: gitThat(root, { "*--quiet*:./work/one": "kill -9 $$" }), cwd: root, input: input({ track: "work", slug: "one", outcome: "cancelled" }),
    launch: fakeServer(root, { tool: "task_archive", onDispatch: () => {
      mkdirSync(path.join(root, "work/_archive/one"), { recursive: true })
      writeFileSync(path.join(root, "work/_archive/one/task.md"), "Copied, not moved.\n")
      git(root, "add", "work")
      git(root, "commit", "-m", "copy")
    }, updateDelayMs: 0, result: { status: "archived", path: "work/_archive/one/task.md" } }),
  })
  assert.equal(report.effects.commit, "unknown", JSON.stringify(report))
  assert.equal(exitCode, 2)
})

test("mixed update, log still pending after the card commit: card observed, log queued, exit 2", async () => {
  const { report, exitCode } = await mixed((root) => { commitCard(root); writeLog(root) })
  assert.equal(report.effects.commit, "observed")
  assert.equal(report.effects.log, "queued")
  assert.equal(report.code, "commit_queued")
  assert.equal(exitCode, 2)
  assert.match(report.readback, /Do not resend/u)
})

test("mixed update, log committed before readback: both observed, exit 0", async () => {
  const { report, exitCode } = await mixed((root) => {
    commitCard(root)
    writeLog(root)
    git(root, "add", "work/one/log.md")
    git(root, "commit", "--allow-empty", "-m", "log")
  })
  assert.equal(report.effects.commit, "observed")
  assert.equal(report.effects.log, "observed")
  assert.equal(exitCode, 0, JSON.stringify(report))
})

for (const [name, during, answer] of [
  ["a missing log path", (root) => commitCard(root), MIXED],
  ["an ignored untracked log (a blank status)", (root) => {
    writeFileSync(path.join(root, ".gitignore"), "log.md\n")
    git(root, "add", ".gitignore")
    commitCard(root)
    writeLog(root)
  }, MIXED],
  ["an invalid log path", (root) => commitCard(root), { ...MIXED, log: { path: "../outside.md", commit: "queued" } }],
]) {
  test(`mixed update with ${name} keeps the card observation but never claims the log observed`, async () => {
    const { report, exitCode } = await mixed(during, answer)
    assert.equal(report.effects.commit, "observed", "the card observation is preserved")
    assert.equal(report.effects.log, "unknown")
    assert.equal(report.status, "partial")
    assert.equal(report.code, "log_evidence_unknown")
    assert.equal(exitCode, 2)
    assert.match(report.readback, /Do not resend/u)
  })
}

// A tracked log that differs from HEAD while Git's status is told to ignore it: the readback compares content with the blob at the reported HEAD.
for (const flag of ["--assume-unchanged", "--skip-worktree"]) {
  test(`a tracked log changed behind ${flag} is pending, not observed`, async () => {
    const { report, exitCode } = await mixed((root) => {
      writeLog(root)
      git(root, "add", "work/one/log.md")
      commitCard(root)
      git(root, "update-index", flag, "work/one/log.md")
      writeFileSync(path.join(root, "work/one/log.md"), "# Log\n\n## entry\n\n## newer queued entry\n")
      assert.equal(git(root, "status", "--porcelain", "--", "work/one/log.md"), "", "status is blind to the change")
    })
    assert.equal(report.effects.log, "queued", JSON.stringify(report.effects))
    assert.equal(report.code, "commit_queued")
    assert.equal(exitCode, 2)
  })
}

// The log lives in a directory literally named "[ab]"; an unrelated dirty file matches that name as a glob.
const globFixture = (root) => {
  mkdirSync(path.join(root, "work/[ab]"), { recursive: true })
  writeFileSync(path.join(root, "work/[ab]/log.md"), `# Log\n\n## entry\n\n${logOnly.log}\n`)
}
const globAnswer = { ...MIXED, log: { path: "work/[ab]/log.md", commit: "queued" } }
const dirtyGlobMatch = (root) => {
  mkdirSync(path.join(root, "work/a"), { recursive: true })
  writeFileSync(path.join(root, "work/a/log.md"), "unrelated dirty file\n")
}

test("an unrelated dirty path matching the log path as a glob does not make a committed log pending", async () => {
  const { report, exitCode } = await mixed((root) => {
    globFixture(root)
    git(root, "add", "-f", "work/[ab]/log.md")
    commitCard(root)
    dirtyGlobMatch(root)
  }, globAnswer)
  assert.equal(report.effects.log, "observed", JSON.stringify(report.effects))
  assert.equal(exitCode, 0, JSON.stringify(report))
})

test("an unrelated dirty path matching an ignored log path as a glob does not make it pending", async () => {
  const { report, exitCode } = await mixed((root) => {
    commitCard(root)
    writeFileSync(path.join(root, ".git/info/exclude"), "work/[[]ab]/\n")
    globFixture(root)
    dirtyGlobMatch(root)
  }, globAnswer)
  assert.equal(report.effects.log, "unknown", JSON.stringify(report.effects))
  assert.equal(exitCode, 2)
})

// Descriptor-bound acquisition, exercised directly. Git's own trace2 event stream (GIT_TRACE2_EVENT, native on every platform) records each hash-object command, and the clean-filter spy records filter runs, so "refused without hashing" is observed on Windows too.
const LOG_TEXT = "# Log\n\n## entry\n"
async function scene({ text = LOG_TEXT, files = {}, logState = "committed" } = {}) {
  const { logCommitState } = await import("../../../../../plugins/desk/mcp/scripts/local-recovery.js")
  const root = fixture()
  for (const [name, body] of Object.entries(files)) writeFileSync(path.join(root, name), body)
  if (logState === "committed") writeFileSync(path.join(root, "work/one/log.md"), text)
  git(root, "add", "-A")
  git(root, "commit", "--allow-empty", "-m", "log")
  if (logState !== "committed") {
    writeFileSync(path.join(root, "work/one/log.md"), text)
    if (logState === "staged") git(root, "add", "work/one/log.md")
    if (logState === "ignored") { writeFileSync(path.join(root, ".gitignore"), "work/one/log.md\n"); }
  }
  const trace = path.join(here, `trace-${sequence}.json`)
  const cleans = path.join(here, `clean-${sequence}.txt`)
  const spy = path.join(here, `spy-${sequence}.js`)
  writeFileSync(trace, "")
  writeFileSync(cleans, "")
  writeFileSync(spy, `require("node:fs").appendFileSync(${JSON.stringify(cleans)}, "clean\\n"); process.stdin.pipe(process.stdout)\n`)
  const sibling = path.join(here, `sibling-${sequence}`)
  mkdirSync(sibling, { recursive: true })
  const head = git(root, "rev-parse", "HEAD")
  const state = (probe, at = root) => logCommitState(at, { ...env(), GIT_TRACE2_EVENT: trace }, "work/one/log.md", head, probe)
  const count = (file, keep) => readFileSync(file, "utf8").split("\n").filter(keep).length
  const hashed = () => count(trace, (line) => /"event":"cmd_name"/.test(line) && /"name":"hash-object"/.test(line)) + count(cleans, Boolean)
  const spyFilter = () => {
    writeFileSync(path.join(root, ".git/info/attributes"), "*.md filter=spy\n")
    git(root, "config", "filter.spy.clean", `"${process.execPath.replaceAll("\\", "/")}" "${spy.replaceAll("\\", "/")}"`)
    // Positive control on a scratch file the same attribute matches: Git must launch the spy and the filtered bytes must survive intact. Only then is the receipt reset, so a later zero is a filter that did not run because nothing read the log, not one that cannot run.
    const probeFile = path.join(root, "control.md")
    writeFileSync(probeFile, LOG_TEXT)
    const filtered = git(root, "hash-object", "--path=control.md", "--", "control.md")
    assert.equal(count(cleans, Boolean), 1, "the clean-filter spy ran for a known filtered read")
    assert.equal(filtered, git(root, "hash-object", "--no-filters", "--", "control.md"), "the spy passed the bytes through unchanged")
    unlinkSync(probeFile)
    writeFileSync(cleans, "")
  }
  const relocate = (copy) => {
    const dir = path.join(root, "work/one")
    if (copy) { mkdirSync(path.join(sibling, "one"), { recursive: true }); copyFileSync(path.join(dir, "log.md"), path.join(sibling, "one/log.md")); removeTreeSync(dir) }
    else renameSync(dir, path.join(sibling, "one"))
    symlinkSync(path.join(sibling, "one"), dir)
  }
  return { root, sibling, state, hashed, relocate, spyFilter }
}

test("an in-root log equal to the HEAD blob is committed and hashed once", async () => {
  const { state, hashed } = await scene()
  assert.equal(state(), "committed")
  assert.equal(hashed(), 1)
})

test("a CRLF working log under an eol=lf attribute still equals its HEAD blob", async () => {
  const { root, state } = await scene({ text: "# Log\n", files: { ".gitattributes": "*.md text eol=lf\n" } })
  writeFileSync(path.join(root, "work/one/log.md"), "# Log\r\n")
  assert.equal(state(), "committed")
})

test("a changed in-root log is pending", async () => {
  const { root, state } = await scene()
  writeFileSync(path.join(root, "work/one/log.md"), `${LOG_TEXT}more\n`)
  assert.equal(state(), "pending")
})

for (const [name, text] of [["matching", LOG_TEXT], ["changed", `${LOG_TEXT}other\n`]]) {
  test(`a task directory relocated outside the root and linked from its old parent is refused without hashing (${name} bytes)`, async () => {
    const { sibling, state, hashed, relocate } = await scene()
    relocate(false)
    writeFileSync(path.join(sibling, "one/log.md"), text)
    assert.equal(state(), "unknown")
    assert.equal(hashed(), 0)
  })
}

test("a different object swapped in between the walk and the open is refused without hashing", async () => {
  const { state, hashed, relocate } = await scene()
  assert.equal(state({ afterWalk: () => relocate(true) }), "unknown")
  assert.equal(hashed(), 0)
})

test("a leaf replaced after the walk and its path restored after the open is refused, the opened descriptor being a different object", async () => {
  const { root, state, hashed } = await scene()
  const log = path.join(root, "work/one/log.md")
  const aside = `${log}.aside`
  const swapped = state({
    afterWalk: () => { renameSync(log, aside); writeFileSync(log, LOG_TEXT.replace("entry", "ENTRY")) },
    afterOpen: () => { unlinkSync(log); renameSync(aside, log) },
  })
  assert.equal(swapped, "unknown")
  assert.equal(hashed(), 0, "the descriptor that was opened is not the walked leaf, so Git is never handed it")
})

test("the very directory walked, relocated and linked from its old parent between walk and open, is refused without hashing", async () => {
  const { state, hashed, relocate } = await scene()
  assert.equal(state({ afterOpen: () => relocate(false), afterWalk: () => {} }), "unknown")
  assert.equal(hashed(), 0)
})

test("the same directory relocated before the open (same inode reached through a link) is refused without hashing", async () => {
  const { state, hashed, relocate } = await scene()
  assert.equal(state({ afterWalk: () => relocate(false) }), "unknown")
  assert.equal(hashed(), 0)
})

test("a leaf symbolic link and a linked root are refused without hashing", async () => {
  const leaf = await scene()
  const target = path.join(leaf.sibling, "log.md")
  writeFileSync(target, LOG_TEXT)
  unlinkSync(path.join(leaf.root, "work/one/log.md"))
  symlinkSync(target, path.join(leaf.root, "work/one/log.md"))
  assert.equal(leaf.state(), "unknown")
  const linked = await scene()
  const alias = path.join(here, `alias-${sequence}`)
  symlinkSync(linked.root, alias)
  assert.equal(linked.state(undefined, alias), "unknown")
  assert.equal(leaf.hashed() + linked.hashed(), 0)
})

test("a regular log swapped for a FIFO between the walk and the open is refused without blocking", { skip: process.platform === "win32" && "POSIX FIFOs only" }, async () => {
  const { root } = await scene()
  const helper = path.join(here, `fifo-${sequence}.mjs`)
  const log = path.join(root, "work/one/log.md")
  writeFileSync(helper, `import { lstatSync, unlinkSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { logCommitState } from ${JSON.stringify(new URL("../../../../../plugins/desk/mcp/scripts/local-recovery.js", import.meta.url).href)}
const swap = () => {
  unlinkSync(${JSON.stringify(log)})
  const made = spawnSync("mkfifo", [${JSON.stringify(log)}], { encoding: "utf8" })
  if (made.status !== 0 || !lstatSync(${JSON.stringify(log)}).isFIFO()) throw new Error("mkfifo failed: " + made.status + " " + made.stderr)
}
console.log(logCommitState(${JSON.stringify(root)}, process.env, "work/one/log.md", ${JSON.stringify(git(root, "rev-parse", "HEAD"))}, { afterWalk: swap }))
`)
  const out = spawnSync(process.execPath, [helper], { encoding: "utf8", timeout: 4000, killSignal: "SIGKILL", env: isolatedEnv() })
  assert.equal(out.error, undefined, "the open must not block on a FIFO")
  assert.equal(out.status, 0, out.stderr)
  assert.equal(out.signal, null)
  assert.equal(out.stderr, "")
  assert.equal(out.stdout.trim(), "unknown")
})

test("a log removed between the walk and the open is unknown without hashing", async () => {
  const { root, state, hashed } = await scene()
  assert.equal(state({ afterWalk: () => unlinkSync(path.join(root, "work/one/log.md")) }), "unknown")
  assert.equal(hashed(), 0)
})

test("a log changed while Git reads it is unknown", async () => {
  const { root, state } = await scene()
  assert.equal(state({ afterHash: () => writeFileSync(path.join(root, "work/one/log.md"), `${LOG_TEXT}appended\n`) }), "unknown")
})

test("log-only update with a missing log path is unknown evidence, not observed", async () => {
  const { report, exitCode } = await mixed(() => {}, { status: "logged", path: "work/one/log.md", commit: "queued" })
  assert.equal(report.effects.log, "unknown")
  assert.equal(exitCode, 2)
  assert.match(report.readback, /Do not resend/u)
})

for (const [name, answer] of [
  ["a log without the queued marker", { status: "logged", path: "work/one/log.md" }],
  ["an unknown status", { status: "SOMETHING_NEW" }],
]) {
  test(`${name} still ends unexpected and is never resent`, async () => {
    const root = fixture()
    let dispatches = 0
    const { runRecovery } = await import("../../../../../plugins/desk/mcp/scripts/local-recovery.js")
    const result = await runRecovery({
      argv: args(root), env: env(), cwd: root, input: input(logOnly),
      launch: fakeServer(root, { onDispatch: () => dispatches++, updateDelayMs: 0, result: answer }),
    })
    assert.equal(result.report.code, "unexpected_tool_result")
    assert.equal(result.report.effects.mutation, "unknown")
    assert.equal(result.exitCode, 2)
    assert.equal(dispatches, 1)
  })
}

test("deferred publication commits a clean log locally and schedules no push", async () => {
  const root = fixture()
  const headBefore = git(root, "rev-parse", "HEAD")
  const result = await recover(root, logOnly, ["--publication", "deferred"])
  assert.equal(result.report.effects.log, "observed", JSON.stringify(result.report))
  assert.equal(result.report.result.commit, "committed")
  assert.equal(result.report.result.committer, "this_session")
  assert.equal(result.report.result.desk_push, "deferred")
  assert.equal(result.report.code, "tool_completed")
  assert.equal(result.exitCode, 0)
  assert.match(result.report.readback, /committed locally/u)
  assert.equal(result.report.queued, undefined, "a committed log is not waiting for a later session")
  assert.notEqual(git(root, "rev-parse", "HEAD"), headBefore)
  assert.equal(git(root, "status", "--porcelain", "--", "work/one/log.md"), "")
  assert.match(git(root, "show", "HEAD:work/one/log.md"), /stale index/u)
})

test("a deferred log entry reads observed when the desk is a subfolder of its repository", async () => {
  const top = fixture()
  const root = path.join(top, "desk")
  mkdirSync(path.join(root, "work", "one"), { recursive: true })
  writeFileSync(path.join(root, "work", "one", "task.md"), "---\nname: One\nstatus: drafting\n---\n\n# One\n")
  git(top, "add", ".")
  git(top, "commit", "-m", "A desk in a subfolder")
  const result = await recover(root, logOnly, ["--publication", "deferred"])
  assert.equal(result.report.effects.log, "observed", JSON.stringify(result.report))
  assert.equal(result.exitCode, 0)
  assert.match(git(top, "show", "HEAD:desk/work/one/log.md"), /stale index/u)
})

for (const [suffix, extra] of [
  ["", {}],
  [" with a literal identity marker", { log: `<!-- desk-log-id: 11111111-1111-4111-8111-111111111111 -->\n\n${logOnly.log}` }],
  [" with a long child session", { child_session: `child-${"x".repeat(122)}` }],
]) {
  test(`an entry added to a log that already held a draft is reported committed, and the draft stays out of the commit${suffix}`, async () => {
    const root = fixture()
    const headBefore = git(root, "rev-parse", "HEAD")
    // Someone else's uncommitted draft at the log path, there before Desk's own entry.
    writeFileSync(path.join(root, "work/one/log.md"), "# Log: work/one\n\n## 2000-01-01 00:00\n\nnot Desk's bytes\n")
    const result = await recover(root, { ...logOnly, ...extra }, ["--publication", "deferred"])
    assert.equal(result.report.effects.log, "observed", JSON.stringify(result.report))
    assert.equal(result.report.code, "tool_completed")
    assert.equal(result.exitCode, 0)
    assert.equal(result.report.queued, undefined)
    assert.match(result.report.readback, /committed locally.*That file may also hold other text that is still uncommitted/u)
    assert.notEqual(git(root, "rev-parse", "HEAD"), headBefore)
    const committed = git(root, "show", "HEAD:work/one/log.md")
    assert.match(committed, /stale index/u)
    assert.doesNotMatch(committed, /not Desk's bytes/u)
    assert.match(readFileSync(path.join(root, "work/one/log.md"), "utf8"), /not Desk's bytes[\s\S]*stale index/u)
  })
}

for (const [name, value, draft] of [
  ["a correction without a log", { correct: [{ wrong: " One\r\ntwo (a+b). ", right: "Three.\nFour.", checked: " the config " }] }],
  ["a correction beside someone's draft", { correct: { wrong: "One", right: "Two", checked: "the config" } }, true],
  ["a very long log with a dated heading, special characters and half an emoji", { log: `Read (a+b).\n\n## 2026-01-01 00:00\n\n${"word ".repeat(12000)}\ud83d`, correct: { wrong: "One", right: "Two", checked: "the config" } }],
  ["a correction as JSON text, with a log and a child session", { log: "  Read the config.\r\nIt changed. ", child_session: "child-1", correct: '[{"wrong":"One","right":"Two","checked":"the config"}]' }],
]) {
  test(`${name} is reported observed when its log entry is committed`, async () => {
    const root = fixture()
    writeFileSync(path.join(root, "work/one/task.md"), "---\nname: One\nstatus: drafting\n---\n\nOne\ntwo (a+b).\n")
    git(root, "commit", "-am", "card")
    if (draft) writeFileSync(path.join(root, "work/one/log.md"), "# Log: work/one\n\n## 2000-01-01 00:00\n\nnot Desk's bytes\n")
    const { report, exitCode } = await recover(root, { track: "work", slug: "one", ...value }, ["--publication", "deferred"])
    assert.equal(report.effects.log, "observed", JSON.stringify(report))
    assert.equal(report.effects.commit, "observed")
    assert.equal(exitCode, 0)
    assert.match(git(root, "show", "HEAD:work/one/log.md"), /Corrected the card\./u)
  })
}

for (const [name, earlier, other = "another entry"] of [
  ["another entry", ""],
  ["the same words from an earlier entry", `\n## 2026-01-01 00:00\n\n${logOnly.log}\n`],
  ["another entry that quotes the words", "", `The report says:\n\n${logOnly.log}`],
  ["another entry that starts with the words", "", `${logOnly.log} That was wrong.`],
]) {
  test(`a committed-log claim is unknown when the new HEAD holds only ${name}`, async () => {
    const answer = { status: "logged", path: "work/one/log.md", commit: "committed", committer: "this_session", desk_push: "deferred" }
    const commitLog = (root, text) => {
      writeFileSync(path.join(root, "work/one/log.md"), text)
      git(root, "add", "work/one/log.md")
      git(root, "commit", "-m", "log")
    }
    const { report, exitCode } = await mixed((root) => {
      commitLog(root, `# Log\n${earlier}\n## 2026-01-01 00:00\n\n${other}\n`)
      writeFileSync(path.join(root, "work/one/log.md"), `# Log\n${earlier}\n## 2026-01-01 00:00\n\n${other}\n\n## 2026-01-01 00:00\n\n${logOnly.log}\n`)
    }, answer, ["--publication", "deferred"], (root) => commitLog(root, `# Log\n${earlier}`))
    assert.equal(report.effects.log, "unknown", JSON.stringify(report))
    assert.equal(exitCode, 2)
  })
}

for (const [name, code, answer] of [
  ["log-only update", "commit_not_observed", { status: "logged", path: "work/one/log.md", commit: "queued" }],
  ["combined update", "log_evidence_unknown", { ...MIXED }],
]) {
  test(`a ${name}'s entry that another writer wiped is unknown, though the file matches the new HEAD`, async () => {
    const { report, exitCode } = await mixed((root) => {
      writeFileSync(path.join(root, "work/one/log.md"), "# Log\n\nan earlier entry\n")
      git(root, "add", "work/one/log.md")
      commitCard(root)
    }, answer, ["--publication", "deferred"])
    assert.equal(report.effects.log, "unknown", JSON.stringify(report))
    assert.equal(report.code, code)
    assert.equal(exitCode, 2)
  })
}

test("a deferred entry Desk could not commit is left for a later session", async () => {
  const answer = { status: "logged", path: "work/one/log.md", commit: "queued", committer: "next_session_start", desk_push: "deferred" }
  const { report, exitCode } = await mixed(writeLog, answer, ["--publication", "deferred"])
  assert.equal(report.queued.committer, "next_session_start")
  assert.equal(report.effects.log, "queued", JSON.stringify(report))
  assert.equal(report.code, "commit_queued")
  assert.match(report.readback, /no background commit is scheduled/u)
  assert.equal(exitCode, 2)
})

test("a detached HEAD refuses the whole deferred write at admission, so nothing is written or lost", async () => {
  const root = fixture()
  git(root, "checkout", "--detach", "HEAD")
  const headBefore = git(root, "rev-parse", "HEAD")
  const result = await recover(root, logOnly, ["--publication", "deferred"])
  // Desk refuses the write before the log is written, so there is no entry to commit or lose.
  assert.equal(result.report.status, "unknown", JSON.stringify(result.report))
  assert.equal(result.report.code, "tool_error")
  assert.equal(result.report.result.code, "write_branch_detached")
  assert.equal(result.report.effects.mutation, "unknown")
  assert.equal(result.exitCode, 2)
  assert.equal(git(root, "rev-parse", "HEAD"), headBefore)
  assert.equal(git(root, "status", "--porcelain", "--", "work/one/log.md"), "")
})

test("a log refused for a missing card changes nothing", async () => {
  const root = fixture()
  const headBefore = git(root, "rev-parse", "HEAD")
  const result = await recover(root, { ...logOnly, slug: "absent" })
  assert.equal(result.report.code, "tool_error")
  assert.equal(git(root, "rev-parse", "HEAD"), headBefore)
  assert.equal(git(root, "status", "--porcelain", "--", "work"), "")
})

// Only PATH is inherited: no tokens, hosts, Git config or default-desk profile reach the real spawned process.
function isolatedEnv() {
  const home = path.join(here, "spawned-home")
  mkdirSync(home, { recursive: true })
  return {
    PATH: process.env.PATH,
    HOME: home, USERPROFILE: home, TMPDIR: home,
    XDG_CACHE_HOME: path.join(home, "cache"), XDG_STATE_HOME: path.join(home, "state"),
    XDG_CONFIG_HOME: path.join(home, "config"), XDG_DATA_HOME: path.join(home, "data"),
    DESK_STATE_HOME: path.join(home, "desk-state"),
    GIT_CONFIG_GLOBAL: path.join(home, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Fixture", GIT_COMMITTER_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  }
}

test("the real bootstrap can save locally in a disposable checkout selected before startup", async t => {
  const source = fixture()
  const remote = `${source}-bare`
  const root = `${source}-isolated`
  git(here, "clone", "--bare", "--no-local", "--", source, remote)
  git(here, "clone", "--no-local", "--", remote, root)
  const before = git(remote, "show-ref")
  const config = `${root}.json`
  writeFileSync(config, JSON.stringify({ schema_version: 1, desk: { root }, desk_runtime: { semantic: "unsupported" } }))
  const { runRecovery } = await import("../../../../../plugins/desk/mcp/scripts/local-recovery.js")
  const { exitCode, report } = await runRecovery({
    argv: [...args(root), "--publication", "deferred"], cwd: root,
    env: { ...isolatedEnv(), DESK_ACTIVATION_CONFIG: config, GIT_ALLOW_PROTOCOL: "file" },
    input: input({ ...update, log: "Save this locally." }),
  })
  assert.equal(report.transport.shutdown, "closed")
  assert.equal(exitCode, 0, JSON.stringify(report))
  assert.equal(report.code, "tool_completed")
  assert.equal(report.effects.log, "observed")
  assert.equal(report.result.desk_push, "deferred")
  assert.equal(report.result.log.desk_push, "deferred")
  assert.equal(report.result.log.commit, "committed")
  assert.equal(report.queued, undefined, "a committed log is not waiting for a later session")
  assert.match(git(root, "show", "HEAD:work/one/task.md"), /status: processing/u)
  // The card and the log both commit locally; neither reaches the remote while publication is deferred.
  assert.equal(git(root, "status", "--porcelain", "--", "work/one/log.md"), "")
  assert.match(git(root, "show", "HEAD:work/one/log.md"), /Save this locally/u)
  assert.equal(git(remote, "show-ref"), before)
  assert.match(git(source, "show", "HEAD:work/one/task.md"), /status: drafting/u)
  t.diagnostic(JSON.stringify({ effects: report.effects, desk_push: report.result.desk_push, note: report.result.desk_note, log: report.result.log }))
})

test("the queued commit survives a real spawned bootstrap being closed", async () => {
  const root = fixture()
  const headBefore = git(root, "rev-parse", "HEAD")
  const { runRecovery, launchBootstrap } = await import("../../../../../plugins/desk/mcp/scripts/local-recovery.js")
  const spawnedEnv = isolatedEnv()
  const allowed = /^(PATH|HOME|USERPROFILE|TMPDIR|XDG_[A-Z]+_HOME|DESK_STATE_HOME|GIT_CONFIG_GLOBAL|GIT_CONFIG_NOSYSTEM|GIT_(AUTHOR|COMMITTER)_(NAME|EMAIL))$/u
  assert.deepEqual(Object.keys(spawnedEnv).filter((key) => !allowed.test(key)), [], "only controlled variables reach the spawned bootstrap")
  for (const key of ["HOME", "TMPDIR", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "DESK_STATE_HOME", "GIT_CONFIG_GLOBAL"]) {
    assert.ok(spawnedEnv[key].startsWith(here), `${key} stays under the synthetic temp root`)
  }
  const result = await runRecovery({
    argv: args(root), env: spawnedEnv, cwd: root,
    input: input(logOnly), launch: launchBootstrap, timeoutMs: 60000,
  })
  assert.equal(result.report.transport.shutdown, "closed", JSON.stringify(result.report))
  assertQueuedOrObserved(result, "work/one/log.md", headBefore, root)
  assert.equal(await commitOfLog(root, "work/one/log.md", headBefore), "work/one/log.md", "the detached worker commits after the child is gone")
})

// Before HEAD holds the log, readback may list Git's names but must not run Git over the file's bytes (a clean filter or hash is a read of them), nor through a namespace that did not qualify.
for (const [logState, expected] of [["staged", "pending"], ["untracked", "pending"], ["ignored", "unknown"], ["missing", "unknown"]]) {
  test(`a ${logState} log not at HEAD is ${expected} without any read of its bytes`, async () => {
    const { root, state, hashed, spyFilter } = await scene({ logState: logState === "missing" ? "ignored" : logState })
    if (logState === "missing") removeTreeSync(path.join(root, "work/one/log.md"))
    spyFilter()
    writeFileSync(path.join(root, "work/one"  , "log.md"), LOG_TEXT.replace("entry", "ENTRY"), { flag: logState === "missing" ? "a" : "w" })
    if (logState === "missing") removeTreeSync(path.join(root, "work/one/log.md"))
    assert.equal(state(), expected)
    assert.equal(hashed(), 0, "no filter or hash ran over the log")
  })
}

for (const [name, when] of [["linked before the readback", null], ["relocated between the walk and the listing", "afterWalk"]]) {
  test(`a staged log not at HEAD, its directory ${name}, is unknown without any read of its bytes`, async () => {
    const { root, sibling, state, hashed, relocate, spyFilter } = await scene({ logState: "staged" })
    spyFilter()
    writeFileSync(path.join(root, "work/one/log.md"), LOG_TEXT.replace("entry", "ENTRY"))
    if (when === null) { relocate(false); assert.equal(state(), "unknown") } else assert.equal(state({ afterWalk: () => relocate(false) }), "unknown")
    assert.equal(hashed(), 0)
    assert.ok(sibling)
  })
}

test("deferred recovery neutralizes an older server's top-level route_around with an isolation hold", async () => {
  // An older installation may still hand back a top-level route that would publish the captured commit; under deferral the
  // recovery drops it rather than return a runnable publication command.
  const answer = { status: "commit_failed", route_around: { steps: [{ step: "git push origin HEAD" }], committed_locally_when: {} }, commit: { status: "failed", reason: "fixture card failure" } }
  const { report } = await mixed(writeLog, answer, ["--publication", "deferred"])
  assert.equal(report.result.route_around.argv_usable, false)
  assert.match(report.result.route_around.argv_note, /Keep this checkout isolated/u)
  assert.match(report.result.next, /Keep this checkout isolated/u)
})

test("a recovery whose result reports a published push records a published effect", async () => {
  const answer = { status: "updated", commit: { status: "committed" }, desk_push: "published", desk_pushed: true }
  const { report } = await mixed(writeLog, answer, [])
  assert.equal(report.effects.push, "published")
})

test("a recovery with an unrecognized push state falls back to the desk's sync view", async () => {
  // The fake server reports sync "no remote configured", so the final fallback resolves to not_applicable.
  const answer = { status: "updated", commit: { status: "committed" }, desk_push: "surprise" }
  const { report } = await mixed(writeLog, answer, [])
  assert.equal(report.effects.push, "not_applicable")
})

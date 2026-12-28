import { test } from "node:test"
import assert from "node:assert/strict"
import { appendFileSync, copyFileSync, mkdirSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { PassThrough } from "node:stream"
import * as path from "node:path"
import { realpathSync } from "node:fs"
import { main } from "../../../../../plugins/desk/mcp/index.js"
import * as server from "../../../../../plugins/desk/mcp/src/server.js"
import { runAdmissionJob } from "../../../../../plugins/desk/mcp/src/runtime/admission-worker.js"
import { syncWorkspace } from "../../../../../plugins/desk/mcp/src/runtime/session-sync.js"
import { standingAuthorityLine } from "../../../../../plugins/desk/mcp/src/runtime/standing-authority.js"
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
// A log entry the way task-log.js writes it: a `## YYYY-MM-DD HH:MM` heading, then the entry text. Successive entries get distinct minutes.
// Recovery's R4.1 (#3460) proves a landing from the commit id, not the text, so a fixture that means to be "observed" commits the log and
// reports that commit's id (`putCommitId`); the text itself no longer has to be shaped any particular way.
const logEntry = (text, minute = 0) => `\n## 2026-12-26 12:${String(minute).padStart(2, "0")}\n\n${text.trim()}\n`
const logDoc = (...texts) => `# Log: work/one\n${texts.map((text, i) => logEntry(text, i)).join("")}`
// Report the id of the log commit Desk made, where task.js puts it: on `result.log` for a card+log result, else on `result` (a log-only
// result). A deferred-log recovery reads `commit_id` from there to confirm the entry landed, so an observed fixture sets it in onDispatch.
const putCommitId = (result, sha) => { (result.log ?? result).commit_id = sha }
// R6.1 (#3460): a synchronous linked-worktree publish reports what Desk MEANT the log to hold — its byte length and SHA-256, CRLF-normalised
// the way task-log.js's logHeadProof and recovery's headLogMatchesIntended both do (a latin1 round-trip so invalid bytes pass through). A
// card+log result carries it on result.log, a log-only one on result. Recovery proves the entry reached HEAD from HEAD's own blob, not disk.
const logProof = (text) => {
  const norm = Buffer.from(Buffer.from(text, "utf8").toString("latin1").replace(/\r\n/gu, "\n"), "latin1")
  return { published_log_bytes: norm.length, published_log_sha256: createHash("sha256").update(norm).digest("hex") }
}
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
      await handle.closed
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
function fakeServer(root, { statusDelayMs = 0, updateDelayMs = null, onDispatch, onStatus, result = { status: "nothing_to_commit" } }) {
  return async () => {
    const toServer = new PassThrough()
    const fromServer = new PassThrough()
    const reply = (id, result, delayMs) => setTimeout(() => fromServer.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n"), delayMs)
    toServer.on("data", (chunk) => {
      const request = JSON.parse(chunk.toString())
      if (!request.id) return
      if (request.method === "tools/list") return reply(request.id, { tools: [{ name: "task_update" }] }, 0)
      if (request.params?.name === "desk_status") {
        onStatus?.()
        return reply(request.id, { content: [{ type: "text", text: JSON.stringify({
        state: "ready", root: { valid: true, path: root }, write_scope: { mode: "workspace", person: null, relative_path: "." },
        sync: "no remote configured",
        }) }] }, statusDelayMs)
      }
      if (request.params?.name === "task_update") {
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

// #3460: a deferred log whose commit was cut off comes back as commit:"unknown". The recovery used to classify only
// "queued"/"committed" as a queued log, so an "unknown" log-only result fell through to unexpected_tool_result (or, on a
// combined update, to a silent exit 0). It must instead carry the entry through the same HEAD-proof evidence and surface it.
test("a deferred log reported with an uncertain commit is surfaced, not dropped as unexpected or silently completed", async () => {
  const root = fixture()
  const { runRecovery } = await import("../../../../../plugins/desk/mcp/scripts/local-recovery.js")
  const result = await runRecovery({
    argv: [...args(root), "--publication", "deferred"], env: env(), cwd: root, input: input(update), timeoutMs: 15000,
    launch: fakeServer(root, { onDispatch() {}, updateDelayMs: 0, result: { status: "logged", path: "work/one/log.md", commit: "unknown", desk_push: "deferred" } }),
  })
  assert.notEqual(result.report.code, "unexpected_tool_result", JSON.stringify(result.report))
  assert.equal(result.report.log.path, "work/one/log.md", "the uncertain entry is tracked, not dropped")
  assert.equal(result.report.queued, undefined, "an unknown entry names no future committer")
  assert.equal(result.report.effects.log, "unknown")
  assert.equal(result.exitCode, 2, "an uncertain log does not exit 0 completed")
  assert.equal(result.report.status, "partial")
  assert.match(result.report.readback, /Do not resend/u)
})

// #3460 point 3: a deferred commit the tool could not confirm ("unknown"), then a later line appended to the same log, leaves the
// working file differing from HEAD. logCommitState reads that bare mismatch as "pending", but the entry may already be committed
// with the extra line on top of it, so the recovery keeps it inconclusive ("unknown"), never "queued" — which would name a later
// session to commit it and so risk a duplicate. It holds for a log alone and for a log carried on a card update.
async function uncertainThenEdited(root, result) {
  writeFileSync(path.join(root, "work/one/log.md"), "# Log: work/one\n\nfirst entry\n")
  git(root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "add", "work/one/log.md")
  git(root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "log committed")
  appendFileSync(path.join(root, "work/one/log.md"), "a later line from another writer\n")
  const { runRecovery } = await import("../../../../../plugins/desk/mcp/scripts/local-recovery.js")
  return runRecovery({
    argv: [...args(root), "--publication", "deferred"], env: env(), cwd: root, input: input(update), timeoutMs: 15000,
    launch: fakeServer(root, { onDispatch() {}, updateDelayMs: 0, result }),
  })
}

test("an uncertain commit then a later edit to the log stays unknown, not queued (log alone)", async () => {
  const root = fixture()
  const result = await uncertainThenEdited(root, { status: "logged", path: "work/one/log.md", commit: "unknown", desk_push: "deferred" })
  assert.equal(result.report.effects.log, "unknown", "a bare mismatch after an uncertain commit is not proof the entry is pending")
  assert.equal(result.report.log.path, "work/one/log.md", "the entry is still surfaced, not dropped")
  assert.equal(result.report.queued, undefined, "an uncertain entry names no future committer")
  assert.equal(result.exitCode, 2)
  assert.match(result.report.readback, /Do not resend/u)
  assert.doesNotMatch(result.report.readback, /later session can commit/u, "it is never reported as queued for a later committer")
})

test("an uncertain commit then a later edit to the log stays unknown, not queued (log with a card change)", async () => {
  const root = fixture()
  const result = await uncertainThenEdited(root, { status: "updated", commit: { status: "committed" }, log: { status: "logged", path: "work/one/log.md", commit: "unknown", desk_push: "deferred" } })
  assert.equal(result.report.effects.log, "unknown", "the log carried on a card update is held inconclusive too")
  assert.equal(result.report.log.path, "work/one/log.md")
  assert.equal(result.report.queued, undefined, "an uncertain entry names no future committer")
  assert.equal(result.exitCode, 2)
  assert.doesNotMatch(result.report.readback, /later session can commit/u, "it is never reported as queued for a later committer")
})

// #3460: a confirmed commit is not the same as an index ready for archive. A deferred local commit moves HEAD but leaves the real
// index behind; the commit helper normally fast-forwards it, but a cut-off parent read (or a late recovery confirmation) can leave
// the log out of the index — committed at HEAD, yet `D`+`??` on disk — and task_archive then refuses it as an untracked companion.
// Recovery used to report that observed/completed/exit 0. It now surfaces it as partial with the path and a no-resend instruction,
// while the commit stays observed and the index is left untouched (deliberate staging, a staged deletion of the log included, preserved).
function commitLogThenDropFromIndex(root) {
  writeFileSync(path.join(root, "work/one/log.md"), logDoc("first entry"))
  git(root, "add", "work/one/log.md")
  git(root, "commit", "-m", "log committed")
  const sha = git(root, "rev-parse", "HEAD") // the id Desk returns for the log commit it made
  git(root, "rm", "--cached", "-q", "work/one/log.md") // the deferred commit left the real index at the old HEAD: committed, but absent from the index
  return sha
}
async function recoverDeferred(root, result) {
  const { runRecovery } = await import("../../../../../plugins/desk/mcp/scripts/local-recovery.js")
  return runRecovery({
    argv: [...args(root), "--publication", "deferred"], env: env(), cwd: root, input: input({ ...update, log: "first entry" }), timeoutMs: 15000,
    launch: fakeServer(root, { onDispatch: () => { if (result.status === "updated") { commitCard(root); result.path = "work/one/task.md"; result.desk_commit = git(root, "rev-parse", "HEAD") } putCommitId(result, commitLogThenDropFromIndex(root)) }, updateDelayMs: 0, result }),
  })
}
function assertUnreconciled(result) {
  assert.equal(result.report.effects.log, "observed", "the commit itself is confirmed at HEAD")
  assert.equal(result.report.log.path, "work/one/log.md")
  assert.equal(result.report.log.archivable, false, "the index does not hold the log, so it is not ready to archive")
  assert.equal(result.report.queued, undefined, "a committed-but-unindexed entry names no future committer")
  assert.equal(result.report.status, "partial")
  assert.equal(result.report.code, "log_index_unreconciled")
  assert.equal(result.exitCode, 2, "observed-but-unindexed does not exit 0 completed")
  assert.match(result.report.readback, /task_archive will refuse the task folder/u)
  assert.match(result.report.readback, /git reset -q -- work\/one\/log\.md/u)
  assert.doesNotMatch(result.report.readback, /git add -- /u, "it never advises `git add`, which would stage a later line or reverse a staged deletion")
  assert.match(result.report.readback, /Do not resend/u)
}

test("a confirmed deferred commit whose log the index lacks is partial, not completed (committed marker)", async () => {
  const root = fixture()
  const result = await recoverDeferred(root, { status: "logged", path: "work/one/log.md", commit: "committed", desk_push: "deferred" })
  assertUnreconciled(result)
  assert.equal(git(root, "ls-files", "--cached", "--", "work/one/log.md"), "", "recovery left the index alone: the deliberate staged state is preserved")
})

test("a confirmed deferred commit whose log the index lacks is partial (uncertain marker, log alone)", async () => {
  const root = fixture()
  const result = await recoverDeferred(root, { status: "logged", path: "work/one/log.md", commit: "unknown", desk_push: "deferred" })
  assertUnreconciled(result)
})

test("a confirmed deferred commit whose log the index lacks is partial (uncertain marker, log with a card update)", async () => {
  const root = fixture()
  const result = await recoverDeferred(root, { status: "updated", commit: { status: "committed" }, log: { path: "work/one/log.md", commit: "unknown", desk_push: "deferred" } })
  assertUnreconciled(result)
})

test("the control: a confirmed deferred commit the index holds is completed, exit 0", async () => {
  const root = fixture()
  const { runRecovery } = await import("../../../../../plugins/desk/mcp/scripts/local-recovery.js")
  const marker = { status: "logged", path: "work/one/log.md", commit: "committed", desk_push: "deferred" }
  const result = await runRecovery({
    argv: [...args(root), "--publication", "deferred"], env: env(), cwd: root, input: input({ ...update, log: "first entry" }), timeoutMs: 15000,
    launch: fakeServer(root, {
      onDispatch: () => { // the ordinary case: the commit lands and the index holds the log, so archive would accept it
        writeFileSync(path.join(root, "work/one/log.md"), logDoc("first entry"))
        git(root, "add", "work/one/log.md")
        git(root, "commit", "-m", "log committed")
        putCommitId(marker, git(root, "rev-parse", "HEAD"))
      },
      updateDelayMs: 0, result: marker,
    }),
  })
  assert.equal(result.report.effects.log, "observed")
  assert.notEqual(result.report.log.archivable, false, "the index holds the log, so it is archivable")
  assert.equal(result.report.status, "completed")
  assert.equal(result.report.code, "tool_completed")
  assert.equal(result.exitCode, 0)
})

// A tracked log the index still has, but at an out-of-date entry, is not ready either: presence alone would pass it, yet task_archive
// runs a staged diff on the folder and refuses. The readiness check compares the index to the commit, so a stale tracked entry is partial too.
test("a confirmed deferred commit whose tracked log the index holds out of date is partial", async () => {
  const root = fixture()
  const { runRecovery } = await import("../../../../../plugins/desk/mcp/scripts/local-recovery.js")
  const marker = { status: "logged", path: "work/one/log.md", commit: "committed", desk_push: "deferred" }
  const result = await runRecovery({
    argv: [...args(root), "--publication", "deferred"], env: env(), cwd: root, input: input({ ...update, log: "first entry" }), timeoutMs: 15000,
    launch: fakeServer(root, {
      onDispatch: () => {
        writeFileSync(path.join(root, "work/one/log.md"), logDoc("first entry")) // v0, tracked
        git(root, "add", "work/one/log.md"); git(root, "commit", "-m", "log v0")
        writeFileSync(path.join(root, "work/one/log.md"), logDoc("first entry", "second entry")) // the deferred commit lands v1
        git(root, "add", "work/one/log.md"); git(root, "commit", "-m", "log v1")
        putCommitId(marker, git(root, "rev-parse", "HEAD")) // the v1 commit's id
        git(root, "reset", "-q", "HEAD~1", "--", "work/one/log.md") // refresh failed: index left at the v0 entry, worktree (v1) untouched
      },
      updateDelayMs: 0, result: marker,
    }),
  })
  assert.equal(result.report.effects.log, "observed", "the v1 commit is confirmed at HEAD")
  assert.equal(result.report.log.archivable, false, "a stale index entry is not archive-ready")
  assert.equal(result.report.status, "partial")
  assert.equal(result.report.code, "log_index_unreconciled")
  assert.equal(result.exitCode, 2)
  assert.notEqual(git(root, "ls-files", "--cached", "--", "work/one/log.md"), "", "the log is tracked in the index (presence alone would have passed it)")
})

// R4.1 (#3460): "observed" used to rest on disk==HEAD plus a moved HEAD. A card commit moves HEAD while the log stays unchanged, so that
// rule read a missing entry as observed. The result carries no log `commit_id` (the card commit is not the log's), so logCommitLanded has
// no id to confirm and the entry reads unknown. The same gate guards the committed-marker branch and the uncertain/fall-through branch.
async function cardCommitMasksMissingEntry(root, result) {
  writeFileSync(path.join(root, "work/one/log.md"), logDoc("an earlier, unrelated entry")) // an older log, committed before this call, without the reported entry
  git(root, "add", "work/one/log.md"); git(root, "commit", "-m", "log seed")
  const { runRecovery } = await import("../../../../../plugins/desk/mcp/scripts/local-recovery.js")
  return runRecovery({
    argv: [...args(root), "--publication", "deferred"], env: env(), cwd: root,
    input: input({ ...update, log: "the entry this run reported" }), timeoutMs: 15000,
    launch: fakeServer(root, {
      onDispatch: () => { // only the card changes in Git; the log on disk and at HEAD both stay the seed
        writeFileSync(path.join(root, "work/one/task.md"), "---\nname: One\nstatus: processing\n---\n\n# One\n")
        git(root, "add", "work/one/task.md"); git(root, "commit", "-m", "card")
      },
      updateDelayMs: 0, result,
    }),
  })
}

test("a card commit that moves HEAD while the log is unchanged is not read as an observed entry (committed marker)", async () => {
  const root = fixture()
  const result = await cardCommitMasksMissingEntry(root, { status: "logged", path: "work/one/log.md", commit: "committed", desk_push: "deferred" })
  assert.equal(result.report.effects.log, "unknown", "HEAD's log never gained the entry, so a moved HEAD does not make it observed")
  assert.equal(result.report.status, "partial")
  assert.equal(result.exitCode, 2, "a moved HEAD with an unchanged log does not complete")
  assert.match(result.report.readback, /Do not resend/u)
})

test("a card commit that moves HEAD while the log is unchanged is not read as observed (uncertain marker, log with a card change)", async () => {
  const root = fixture()
  const result = await cardCommitMasksMissingEntry(root, { status: "updated", commit: { status: "committed" }, log: { path: "work/one/log.md", commit: "unknown", desk_push: "deferred" } })
  assert.equal(result.report.effects.log, "unknown", "the fall-through branch is gated on the entry landing too")
  assert.equal(result.exitCode, 2)
})

// R4.1 (#3460): our ref update was cut off, so the result carries no log `commit_id`; meanwhile another writer commits a fenced example of
// our entry (and may already hold an old copy). The log at HEAD now changes and contains our text, which the text-era rule read as observed.
// With no id of our own to confirm, logCommitLanded returns false and recovery reads unknown. The same gate guards both result shapes.
async function ourRefCutOffAnotherLands(root, result) {
  writeFileSync(path.join(root, "work/one/log.md"), logDoc("our entry, already in the log")) // an old copy is already here
  git(root, "add", "work/one/log.md"); git(root, "commit", "-m", "log seed")
  const { runRecovery } = await import("../../../../../plugins/desk/mcp/scripts/local-recovery.js")
  return runRecovery({
    argv: [...args(root), "--publication", "deferred"], env: env(), cwd: root,
    input: input({ ...update, log: "our entry, already in the log" }), timeoutMs: 15000,
    launch: fakeServer(root, {
      onDispatch: () => { // ours never lands; another session commits a fenced example of our entry, so HEAD's log changes and holds our text
        writeFileSync(path.join(root, "work/one/log.md"), logDoc("our entry, already in the log", "```\n## 2026-12-26 12:00\n\nour entry, already in the log\n```"))
        git(root, "add", "work/one/log.md"); git(root, "commit", "-m", "another session log")
      },
      updateDelayMs: 0, result,
    }),
  })
}

test("our ref cut off while another writer commits our text is not observed (committed marker)", async () => {
  const root = fixture()
  const result = await ourRefCutOffAnotherLands(root, { status: "logged", path: "work/one/log.md", commit: "committed", desk_push: "deferred" })
  assert.equal(result.report.effects.log, "unknown", "with no commit_id of our own, a changed log at HEAD is not proof our entry landed")
  assert.equal(result.report.status, "partial")
  assert.equal(result.exitCode, 2)
  assert.match(result.report.readback, /Do not resend/u)
})

test("our ref cut off while another writer commits our text is not observed (uncertain marker)", async () => {
  const root = fixture()
  const result = await ourRefCutOffAnotherLands(root, { status: "updated", commit: { status: "committed" }, log: { path: "work/one/log.md", commit: "unknown", desk_push: "deferred" } })
  assert.equal(result.report.effects.log, "unknown", "the fall-through branch needs our own commit_id to confirm too")
  assert.equal(result.exitCode, 2)
})

// R4.1 (#3460): our entry carries a fenced timestamp heading (a ```-fenced `## <stamp>` example inside the body). The id proof reads no text,
// so the fence is irrelevant: Desk's commit is in effect at HEAD, confirmed from its id, and the entry reads observed/exit 0. Red on
// bfe7b4753, whose heading regex mistook the fenced stamp for a second entry boundary and split a landed entry into unmatched halves.
test("our entry with a fenced timestamp heading, and it lands, is observed, exit 0", async () => {
  const root = fixture()
  const marker = { status: "logged", path: "work/one/log.md", commit: "committed", desk_push: "deferred" }
  const { runRecovery } = await import("../../../../../plugins/desk/mcp/scripts/local-recovery.js")
  const result = await runRecovery({
    argv: [...args(root), "--publication", "deferred"], env: env(), cwd: root,
    input: input({ ...update, log: "before\n\n```\n## 2026-12-26 09:00\n\nquoted\n```\n\nafter" }), timeoutMs: 15000,
    launch: fakeServer(root, {
      onDispatch: () => {
        writeFileSync(path.join(root, "work/one/log.md"), logDoc("before\n\n```\n## 2026-12-26 09:00\n\nquoted\n```\n\nafter"))
        git(root, "add", "work/one/log.md"); git(root, "commit", "-m", "our entry with a fenced heading")
        putCommitId(marker, git(root, "rev-parse", "HEAD"))
      },
      updateDelayMs: 0, result: marker,
    }),
  })
  assert.equal(result.report.effects.log, "observed", "the id proof reads no text, so a fenced heading inside the entry changes nothing")
  assert.equal(result.report.status, "completed")
  assert.equal(result.exitCode, 0)
})

// R4.1 (#3460): the ref update was reported cut off ("unknown" marker), but Desk's commit in fact landed — its id is an ancestor of headAfter
// and HEAD's log still begins with the commit's log. The id confirms it reached HEAD, so the entry reads observed/exit 0 despite the
// uncertain marker: a cut-off report that actually succeeded is not left unknown when the id proves it.
test("a ref update reported cut off whose commit in fact landed is observed, exit 0", async () => {
  const root = fixture()
  const marker = { status: "logged", path: "work/one/log.md", commit: "unknown", desk_push: "deferred" }
  const { runRecovery } = await import("../../../../../plugins/desk/mcp/scripts/local-recovery.js")
  const result = await runRecovery({
    argv: [...args(root), "--publication", "deferred"], env: env(), cwd: root,
    input: input({ ...update, log: "first entry" }), timeoutMs: 15000,
    launch: fakeServer(root, {
      onDispatch: () => {
        writeFileSync(path.join(root, "work/one/log.md"), logDoc("first entry"))
        git(root, "add", "work/one/log.md"); git(root, "commit", "-m", "the commit did land")
        putCommitId(marker, git(root, "rev-parse", "HEAD"))
      },
      updateDelayMs: 0, result: marker,
    }),
  })
  assert.equal(result.report.effects.log, "observed", "the id is an ancestor of headAfter and HEAD's log begins with the commit's log")
  assert.equal(result.report.status, "completed")
  assert.equal(result.exitCode, 0)
})

// R4.1 (#3460): Desk's commit lands, then another writer commits the OLD log back over it, dropping our appended entry. Our id is still an
// ancestor of headAfter (history keeps it), but HEAD's log no longer begins with the commit's log, so the `begins with` test fails and the
// entry reads unknown/exit 2 — the id alone would wrongly pass it, which is why the prefix check is there.
test("our commit lands then another writer commits the old log over it is unknown, exit 2", async () => {
  const root = fixture()
  const marker = { status: "logged", path: "work/one/log.md", commit: "committed", desk_push: "deferred" }
  writeFileSync(path.join(root, "work/one/log.md"), logDoc("first entry")) // the old log, before our entry
  git(root, "add", "work/one/log.md"); git(root, "commit", "-m", "old log")
  const old = git(root, "rev-parse", "HEAD:work/one/log.md")
  const { runRecovery } = await import("../../../../../plugins/desk/mcp/scripts/local-recovery.js")
  const result = await runRecovery({
    argv: [...args(root), "--publication", "deferred"], env: env(), cwd: root,
    input: input({ ...update, log: "second entry" }), timeoutMs: 15000,
    launch: fakeServer(root, {
      onDispatch: () => {
        writeFileSync(path.join(root, "work/one/log.md"), logDoc("first entry", "second entry")) // our commit appends our entry
        git(root, "add", "work/one/log.md"); git(root, "commit", "-m", "our entry")
        putCommitId(marker, git(root, "rev-parse", "HEAD"))
        writeFileSync(path.join(root, "work/one/log.md"), logDoc("first entry")) // another writer puts the old log back
        git(root, "add", "work/one/log.md"); git(root, "commit", "-m", "another writer reverts the log")
        assert.equal(git(root, "rev-parse", "HEAD:work/one/log.md"), old, "HEAD's log is the pre-entry blob again")
      },
      updateDelayMs: 0, result: marker,
    }),
  })
  assert.equal(result.report.effects.log, "unknown", "HEAD's log no longer begins with our commit's log, so the id is not enough")
  assert.equal(result.exitCode, 2)
  assert.match(result.report.readback, /Do not resend/u)
})

// R4.1 (#3460): Desk's commit lands, then another writer appends and commits a further entry on top. Our id is an ancestor of headAfter and
// HEAD's log still BEGINS WITH the commit's log (the extra entry is appended after), so the prefix test holds and the entry reads observed.
// This is the counterpart to the revert above: a later append does not unseat our confirmed landing.
test("our commit lands then another writer appends and commits is observed, exit 0", async () => {
  const root = fixture()
  const marker = { status: "logged", path: "work/one/log.md", commit: "committed", desk_push: "deferred" }
  const { runRecovery } = await import("../../../../../plugins/desk/mcp/scripts/local-recovery.js")
  const result = await runRecovery({
    argv: [...args(root), "--publication", "deferred"], env: env(), cwd: root,
    input: input({ ...update, log: "first entry" }), timeoutMs: 15000,
    launch: fakeServer(root, {
      onDispatch: () => {
        writeFileSync(path.join(root, "work/one/log.md"), logDoc("first entry"))
        git(root, "add", "work/one/log.md"); git(root, "commit", "-m", "our entry")
        putCommitId(marker, git(root, "rev-parse", "HEAD"))
        writeFileSync(path.join(root, "work/one/log.md"), logDoc("first entry", "a later entry from another writer"))
        git(root, "add", "work/one/log.md"); git(root, "commit", "-m", "another writer appends")
      },
      updateDelayMs: 0, result: marker,
    }),
  })
  assert.equal(result.report.effects.log, "observed", "HEAD's log still begins with our commit's log, so a later append does not unseat it")
  assert.equal(result.report.status, "completed")
  assert.equal(result.exitCode, 0)
})

// R4.1 (#3460): the committed-marker branch has a valid commit_id but of the wrong SHAPE (not a 7–64 hex string): logCommitLanded rejects it
// before running Git, so recovery reads unknown. This guards the id-shape gate so a non-id value in the field can never pass.
test("a committed log whose commit_id is not an id shape is unknown, not observed", async () => {
  const root = fixture()
  const { runRecovery } = await import("../../../../../plugins/desk/mcp/scripts/local-recovery.js")
  const result = await runRecovery({
    argv: [...args(root), "--publication", "deferred"], env: env(), cwd: root,
    input: input({ ...update, log: "first entry" }), timeoutMs: 15000,
    launch: fakeServer(root, {
      onDispatch: () => {
        writeFileSync(path.join(root, "work/one/log.md"), logDoc("first entry"))
        git(root, "add", "work/one/log.md"); git(root, "commit", "-m", "log committed")
      },
      updateDelayMs: 0, result: { status: "logged", path: "work/one/log.md", commit: "committed", commit_id: "not-a-real-id", desk_push: "deferred" },
    }),
  })
  assert.equal(result.report.effects.log, "unknown", "a commit_id of the wrong shape is rejected before any Git call")
  assert.equal(result.exitCode, 2)
})

// R4.1 (#3460): the defensive branches of logCommitLanded, driven with an injected spawn so they are deterministic. A commit that is not an
// ancestor of headAfter (the ref was cut off and did not land) is not observed; and a read that fails while still printing a matching old
// copy is not observed either — the id gate never reads that printed text as proof. Real Git cannot fail a read and print the blob at once.
test("logCommitLanded: a non-ancestor commit, and a failed read that prints a copy, are both not landed", async () => {
  const { logCommitLanded } = await import("../../../../../plugins/desk/mcp/scripts/local-recovery.js")
  const notAncestor = (_cmd, cmdArgs) =>
    cmdArgs.includes("merge-base") ? { status: 1, stdout: "" } : assert.fail("must not read once merge-base fails")
  assert.equal(
    logCommitLanded("/anywhere", {}, "work/one/log.md", "0123456789abcdef", "committed", "deadbeefdeadbeef", notAncestor),
    false, "a commit that is not an ancestor of headAfter did not land",
  )
  const readFailsButPrints = (_cmd, cmdArgs) =>
    cmdArgs.includes("merge-base") ? { status: 0, stdout: "" } : { status: 128, stdout: "## 2026-12-26 12:00\n\nour entry\n", stderr: "fatal: bad object" }
  assert.equal(
    logCommitLanded("/anywhere", {}, "work/one/log.md", "0123456789abcdef", "committed", "deadbeefdeadbeef", readFailsButPrints),
    false, "a failed read is not landed even though it printed a matching copy",
  )
})

// R4.1 point 2 (#3460): deferredEntryIntact's defensive branches, driven directly. A marker missing the byte length or hash cannot be
// proven, and a read that throws is not proven either — both return false, so recovery reads unknown rather than queue an entry it cannot show.
test("deferredEntryIntact: a marker missing its length or hash, and an unreadable file, are both not intact", async () => {
  const { deferredEntryIntact } = await import("../../../../../plugins/desk/mcp/scripts/local-recovery.js")
  assert.equal(deferredEntryIntact("/anywhere", "log.md", { deferred_sha256: "abc" }), false, "no byte length: cannot prove it")
  assert.equal(deferredEntryIntact("/anywhere", "log.md", { deferred_bytes: 10 }), false, "no hash: cannot prove it")
  const throwingRead = () => { throw new Error("ENOENT") }
  assert.equal(deferredEntryIntact("/anywhere", "log.md", { deferred_bytes: 10, deferred_sha256: "abc" }, throwingRead), false, "an unreadable file is not proven intact")
})

// R5.2 (#3460): logEntryUnchangedInHead's branches, driven directly. It compares the tracked entry (mode and blob id) at headBefore and
// headAfter: "clear" when both hold the same entry or both lack it, "unknown" when they differ or either read fails. It reads the blob id
// only, never disk bytes, so a different whole-file prefix on disk and CRLF normalization do not matter.
test("logEntryUnchangedInHead: its branches, driven directly", async () => {
  const { logEntryUnchangedInHead } = await import("../../../../../plugins/desk/mcp/scripts/local-recovery.js")
  const entry = { status: 0, stdout: "100644 blob abc\tlog.md\n" }
  const other = { status: 0, stdout: "100644 blob def\tlog.md\n" }
  const absent = { status: 0, stdout: "" }
  const fail = { status: 128, stdout: "" }
  const seam = (byHead) => (_cmd, a) => byHead[a[2]]
  assert.equal(logEntryUnchangedInHead("/r", {}, "log.md", null, "A", seam({ A: absent })), "unknown", "a null head (Git could not say) cannot be compared")
  assert.equal(logEntryUnchangedInHead("/r", {}, "log.md", "", "A", seam({ A: absent })), "unknown", "an unborn headBefore cannot be compared")
  assert.equal(logEntryUnchangedInHead("/r", {}, "log.md", "B", "", seam({ B: entry })), "unknown", "an unborn headAfter cannot be compared")
  assert.equal(logEntryUnchangedInHead("/r", {}, "log.md", "B", "A", seam({ B: fail, A: entry })), "unknown", "a failed ls-tree is unknown")
  assert.equal(logEntryUnchangedInHead("/r", {}, "log.md", "B", "A", seam({ B: entry, A: entry })), "clear", "the same blob in both commits is clear")
  assert.equal(logEntryUnchangedInHead("/r", {}, "log.md", "B", "A", seam({ B: absent, A: absent })), "clear", "absent in both commits is clear")
  assert.equal(logEntryUnchangedInHead("/r", {}, "log.md", "B", "A", seam({ B: entry, A: other })), "unknown", "a changed blob is unknown")
  assert.equal(logEntryUnchangedInHead("/r", {}, "log.md", "B", "A", seam({ B: absent, A: entry })), "unknown", "HEAD gaining the entry is unknown")
})

// R5.5 (#3460): logCommitLanded reads history with latin1, whether Git hands back a Buffer (production) or a seam hands back a string. Both
// must give the same byte-exact comparison, so the prefix test holds when the two reads carry equal bytes.
test("logCommitLanded compares history byte-exact from a Buffer or a string", async () => {
  const { logCommitLanded } = await import("../../../../../plugins/desk/mcp/scripts/local-recovery.js")
  const seam = (showOut) => (_cmd, a) =>
    a.includes("merge-base") ? { status: 0 } : a.includes("show") ? { status: 0, stdout: showOut } : { status: 0 }
  const invalid = Buffer.from([0x93, 0x41, 0x94])
  assert.equal(logCommitLanded("/r", {}, "log.md", "abc1234", "committed", "headafter", seam(invalid)), true, "equal Buffer reads match")
  assert.equal(logCommitLanded("/r", {}, "log.md", "abc1234", "committed", "headafter", seam("plain string bytes")), true, "equal string reads match")
})

// R7 (#3460): a `git show` of a blob over maxBuffer returns truncated stdout with `error` (ENOBUFS) set while status can stay 0. The two
// truncated reads can satisfy the prefix test though the full blobs differ past the cut, so a status-only gate would read not-landed as landed.
// cleanGitStdout takes the bytes only on a clean run, so a cut-off or signal-killed read counts as no evidence.
test("logCommitLanded rejects a cut-off or signal-killed `git show` whose truncated reads still match (#3460 R7)", async () => {
  const { logCommitLanded } = await import("../../../../../plugins/desk/mcp/scripts/local-recovery.js")
  const enobufs = Object.assign(new Error("stdout maxBuffer length exceeded"), { code: "ENOBUFS" })
  const show = (extra) => (_cmd, a) =>
    a.includes("merge-base") ? { status: 0 } : a.includes("show") ? { status: 0, ...extra, stdout: Buffer.from("## entry\n") } : { status: 0 }
  assert.equal(logCommitLanded("/r", {}, "log.md", "abc1234", "committed", "headafter", show({ error: enobufs })), false, "a cut-off read does not count as landed")
  assert.equal(logCommitLanded("/r", {}, "log.md", "abc1234", "committed", "headafter", show({ signal: "SIGKILL" })), false, "a signal-killed read does not count as landed")
})

// R4.1 point 2 (#3460): a deferred log left `queued` (the file was already dirty, so Desk made no commit and returned no id) carries the
// appended file's byte length and SHA-256. Recovery reads `queued` only if the leading bytes on disk still hash to that, so our entry is
// demonstrably there; a stale save that put HEAD's log or an older draft back reads `unknown`, never queued for a later committer. The
// fixture writes the log, records the byte length and hash on the marker as task-log.js would, moves HEAD with a card commit, then applies
// whatever disk change the case tests.
async function recoverDeferredQueued(root, afterCapture) {
  const marker = { status: "logged", path: "work/one/log.md", commit: "queued", desk_push: "deferred" }
  const { runRecovery } = await import("../../../../../plugins/desk/mcp/scripts/local-recovery.js")
  return runRecovery({
    argv: [...args(root), "--publication", "deferred"], env: env(), cwd: root, input: input({ ...update, log: "first entry" }), timeoutMs: 15000,
    launch: fakeServer(root, {
      onDispatch: () => {
        const doc = logDoc("first entry")
        writeFileSync(path.join(root, "work/one/log.md"), doc)
        const buf = Buffer.from(doc)
        marker.deferred_bytes = buf.length
        marker.deferred_sha256 = createHash("sha256").update(buf).digest("hex")
        writeFileSync(path.join(root, "work/one/task.md"), "---\nname: One\nstatus: processing\n---\n\n# One\n")
        git(root, "add", "work/one/task.md"); git(root, "commit", "-m", "card") // move HEAD, leaving the deferred log uncommitted
        afterCapture(root)
      },
      updateDelayMs: 0, result: marker,
    }),
  })
}

for (const [name, afterCapture] of [
  ["the entry is still the file's tail", () => {}],
  ["a later writer appended below our entry", (root) => appendFileSync(path.join(root, "work/one/log.md"), logEntry("a later entry from another writer", 1))],
]) {
  test(`a deferred queued log is queued when ${name}`, async () => {
    const root = fixture()
    const { report, exitCode } = await recoverDeferredQueued(root, afterCapture)
    assert.equal(report.effects.log, "queued", JSON.stringify(report))
    assert.equal(report.queued.path, "work/one/log.md")
    assert.equal(report.queued.committer, "next_session_start", "a deferred queued log names the next session start, not a background worker")
    assert.equal(exitCode, 2)
    assert.match(report.readback, /Do not resend/u)
  })
}

for (const [name, afterCapture] of [
  ["a stale save restored HEAD's log over our entry", (root) => writeFileSync(path.join(root, "work/one/log.md"), "# Log: work/one\n")],
  ["a stale save restored an older unsaved draft", (root) => writeFileSync(path.join(root, "work/one/log.md"), logDoc("an older draft that was never ours"))],
]) {
  test(`a deferred queued log is unknown when ${name}, never queued for a later committer`, async () => {
    const root = fixture()
    const { report, exitCode } = await recoverDeferredQueued(root, afterCapture)
    assert.equal(report.effects.log, "unknown", JSON.stringify(report))
    assert.equal(report.queued, undefined, "our entry is no longer provably on disk, so no future committer is named")
    assert.equal(report.log.path, "work/one/log.md", "the entry is still surfaced, not dropped")
    assert.equal(exitCode, 2)
    assert.match(report.readback, /Do not resend/u)
  })
}

// R4.1 point 1 (#3460): main reads an ordinary log as observed only when it is committed AND HEAD moved this run. A log already committed
// before the run — so HEAD did not move — is not proof this run's entry landed: unknown, exit 2, and not resent.
test("an ordinary committed log whose HEAD did not move this run is unknown, never observed", async () => {
  const root = fixture()
  writeFileSync(path.join(root, "work/one/log.md"), logDoc("first entry")) // already committed before the run, so disk equals HEAD and HEAD will not move
  git(root, "add", "work/one/log.md"); git(root, "commit", "-m", "log committed before this run")
  const { runRecovery } = await import("../../../../../plugins/desk/mcp/scripts/local-recovery.js")
  const result = await runRecovery({
    argv: [...args(root)], env: env(), cwd: root, input: input({ ...update, log: "first entry" }), timeoutMs: 15000,
    launch: fakeServer(root, { onDispatch: () => {}, updateDelayMs: 0, result: { status: "logged", path: "work/one/log.md", commit: "queued", committer: "background_worker" } }),
  })
  assert.equal(result.report.effects.log, "unknown", JSON.stringify(result.report))
  assert.equal(result.report.queued, undefined, "HEAD did not move, so no future committer is named")
  assert.equal(result.exitCode, 2)
  assert.match(result.report.readback, /Do not resend/u)
})

// R5.2 (#3460): deferredEntryIntact alone is not enough. Someone can commit our entry (so it is already in HEAD) and even append a later
// line, leaving disk different from HEAD again though the entry has in fact landed. A deferred queued claim also requires the tool left it
// pending and HEAD's own log did not change this session (headBefore vs headAfter), so both of these read unknown, with no future committer.
for (const [name, afterCommit] of [
  ["with no later line, so disk equals HEAD", () => {}],
  ["with a later line appended after it, so disk differs from HEAD again", (root) => appendFileSync(path.join(root, "work/one/log.md"), logEntry("a later entry from another writer", 1))],
]) {
  test(`a deferred queued log whose entry is already committed by someone else is unknown ${name}`, async () => {
    const root = fixture()
    const marker = { status: "logged", path: "work/one/log.md", commit: "queued", desk_push: "deferred" }
    const { runRecovery } = await import("../../../../../plugins/desk/mcp/scripts/local-recovery.js")
    const result = await runRecovery({
      argv: [...args(root), "--publication", "deferred"], env: env(), cwd: root, input: input({ ...update, log: "first entry" }), timeoutMs: 15000,
      launch: fakeServer(root, {
        onDispatch: () => {
          const doc = logDoc("first entry")
          const buf = Buffer.from(doc)
          marker.deferred_bytes = buf.length
          marker.deferred_sha256 = createHash("sha256").update(buf).digest("hex")
          writeFileSync(path.join(root, "work/one/log.md"), doc)
          git(root, "add", "work/one/log.md"); git(root, "commit", "-m", "another writer committed our entry") // our entry lands in HEAD
          afterCommit(root)
        },
        updateDelayMs: 0, result: marker,
      }),
    })
    assert.equal(result.report.effects.log, "unknown", JSON.stringify(result.report))
    assert.equal(result.report.queued, undefined, "the entry is already in HEAD, so no future committer is named")
    assert.equal(result.exitCode, 2)
    assert.match(result.report.readback, /Do not resend/u)
  })
}

// R5.2 (#3460): the drain's false-queue repro. Desk appends our entry under deferral to a draft already dirty on disk; another writer then
// commits only the entry (a different whole-file blob than disk keeps). The old byte-prefix check compared disk's leading bytes to HEAD's
// entry-only blob, found them different, and read "clear" → a false queue naming a later committer for an entry that may be in HEAD. Comparing
// HEAD's own log blob before and after shows it changed, so this is unknown with no committer.
test("a deferred queued log reads unknown when HEAD gains an entry-only commit that differs from disk", async () => {
  const root = fixture()
  const onDisk = "# Log: work/one\n\na preceding draft another writer left dirty on disk\n" + logEntry("first entry")
  const marker = { status: "logged", path: "work/one/log.md", commit: "queued", desk_push: "deferred" }
  const { runRecovery } = await import("../../../../../plugins/desk/mcp/scripts/local-recovery.js")
  const result = await runRecovery({
    argv: [...args(root), "--publication", "deferred"], env: env(), cwd: root, input: input({ ...update, log: "first entry" }), timeoutMs: 15000,
    launch: fakeServer(root, {
      onDispatch: () => {
        writeFileSync(path.join(root, "work/one/log.md"), onDisk)
        const buf = Buffer.from(onDisk)
        marker.deferred_bytes = buf.length
        marker.deferred_sha256 = createHash("sha256").update(buf).digest("hex")
        // Another writer commits ONLY the entry — a different, shorter whole-file blob than disk keeps.
        writeFileSync(path.join(root, "work/one/log.md"), "# Log: work/one\n" + logEntry("first entry"))
        git(root, "add", "work/one/log.md"); git(root, "commit", "-m", "another writer committed only the entry")
        writeFileSync(path.join(root, "work/one/log.md"), onDisk) // disk keeps the draft+entry, so it stays pending and still matches the marker
      },
      updateDelayMs: 0, result: marker,
    }),
  })
  assert.equal(result.report.effects.log, "unknown", JSON.stringify(result.report))
  assert.equal(result.report.queued, undefined, "HEAD's log changed this session, so our entry may be in HEAD: no future committer")
  assert.equal(result.exitCode, 2)
  assert.match(result.report.readback, /Do not resend/u)
})

// R5.1 (#3460): a card+log update whose log was neither committed nor queued — the tool returned only its path (e.g. the log's own
// `rev-parse --is-inside-work-tree` failed, so Desk restored the pre-append buffer and committed nothing). The entry is lost; recovery must
// report it unknown (partial, exit 2, no resend), never a clean completed success with no effects.log.
test("a card+log update whose log returns only a path is unknown, never a silent success", async () => {
  const root = fixture()
  const { runRecovery } = await import("../../../../../plugins/desk/mcp/scripts/local-recovery.js")
  const result = await runRecovery({
    argv: [...args(root)], env: env(), cwd: root, input: input({ ...update, log: "first entry" }), timeoutMs: 15000,
    launch: fakeServer(root, {
      onDispatch: () => {
        writeFileSync(path.join(root, "work/one/task.md"), "---\nname: One\nstatus: processing\n---\n\n# One\n")
        git(root, "add", "work/one/task.md"); git(root, "commit", "-m", "card") // the card lands; the log is lost
      },
      updateDelayMs: 0,
      result: { status: "updated", path: "work/one/task.md", log: { path: "work/one/log.md" } },
    }),
  })
  assert.equal(result.report.effects.log, "unknown", JSON.stringify(result.report))
  assert.equal(result.report.queued, undefined, "a lost entry names no future committer")
  assert.equal(result.report.log.path, "work/one/log.md", "the lost entry's path is still surfaced")
  assert.equal(result.exitCode, 2)
  assert.equal(result.report.status, "partial")
  assert.match(result.report.readback, /work\/one\/log\.md/u)
  assert.match(result.report.readback, /Do not resend/u)
})

// R5.1 (#3460), the log dropped entirely: a card update whose result carries no `log` at all, though the call asked for one. Recovery still
// reports it unknown with a null path, never a clean success.
test("a card update that asked for a log but returned none is unknown, with no path", async () => {
  const root = fixture()
  const { runRecovery } = await import("../../../../../plugins/desk/mcp/scripts/local-recovery.js")
  const result = await runRecovery({
    argv: [...args(root)], env: env(), cwd: root, input: input({ ...update, log: "first entry" }), timeoutMs: 15000,
    launch: fakeServer(root, {
      onDispatch: () => {
        writeFileSync(path.join(root, "work/one/task.md"), "---\nname: One\nstatus: processing\n---\n\n# One\n")
        git(root, "add", "work/one/task.md"); git(root, "commit", "-m", "card")
      },
      updateDelayMs: 0,
      result: { status: "updated", path: "work/one/task.md" },
    }),
  })
  assert.equal(result.report.effects.log, "unknown", JSON.stringify(result.report))
  assert.equal(result.report.log.path, null, "no log path was returned")
  assert.equal(result.report.log.state, null, "with no path there is no state to probe")
  assert.equal(result.exitCode, 2)
  assert.match(result.report.readback, /Do not resend/u)
})

// R5.1 (#3460): a `correct` call writes a log entry too (the replaced text goes to log.md), with no `log` field in the call. A lost
// correction entry must be caught the same way: the call asked for a log, so a result with only a path reads unknown, never a clean success.
const correction = [{ wrong: "the API listens on 4410", right: "the API listens on 4700", checked: "config/api.json at 48e83cd" }]
test("a correction whose log returns only a path is unknown, never a silent success", async () => {
  const root = fixture()
  const { runRecovery } = await import("../../../../../plugins/desk/mcp/scripts/local-recovery.js")
  const result = await runRecovery({
    argv: [...args(root)], env: env(), cwd: root, input: input({ track: "work", slug: "one", correct: correction }), timeoutMs: 15000,
    launch: fakeServer(root, {
      onDispatch: () => {
        writeFileSync(path.join(root, "work/one/task.md"), "---\nname: One\nstatus: processing\n---\n\n# One\n")
        git(root, "add", "work/one/task.md"); git(root, "commit", "-m", "card") // the card lands; the correction's log entry is lost
      },
      updateDelayMs: 0,
      result: { status: "updated", path: "work/one/task.md", log: { path: "work/one/log.md" } },
    }),
  })
  assert.equal(result.report.effects.log, "unknown", JSON.stringify(result.report))
  assert.equal(result.report.queued, undefined, "a lost correction names no future committer")
  assert.equal(result.report.log.path, "work/one/log.md")
  assert.equal(result.exitCode, 2)
  assert.match(result.report.readback, /Do not resend/u)
})

test("a correction that asked for a log but returned none is unknown, with no path", async () => {
  const root = fixture()
  const { runRecovery } = await import("../../../../../plugins/desk/mcp/scripts/local-recovery.js")
  const result = await runRecovery({
    argv: [...args(root)], env: env(), cwd: root, input: input({ track: "work", slug: "one", correct: correction }), timeoutMs: 15000,
    launch: fakeServer(root, {
      onDispatch: () => {
        writeFileSync(path.join(root, "work/one/task.md"), "---\nname: One\nstatus: processing\n---\n\n# One\n")
        git(root, "add", "work/one/task.md"); git(root, "commit", "-m", "card")
      },
      updateDelayMs: 0,
      result: { status: "updated", path: "work/one/task.md" },
    }),
  })
  assert.equal(result.report.effects.log, "unknown", JSON.stringify(result.report))
  assert.equal(result.report.log.path, null, "no log path was returned")
  assert.equal(result.exitCode, 2)
  assert.match(result.report.readback, /Do not resend/u)
})

// R4.3 (#3460): only exit 1 from `diff --cached --quiet` means "differs"; any other failure (a timeout, an unreadable index) means Git
// could not read the index, so archivability is unverified — the run reports partial and no-resend but predicts no archive refusal and
// advises no reset. A corrupt index forces that error. On 0608ebccf a non-zero exit was taken for "differs", so it was reported
// log_index_unreconciled with reset advice.
test("a committed log whose index Git cannot read is partial and unverified, without a reset prediction", async () => {
  const root = fixture()
  const { runRecovery } = await import("../../../../../plugins/desk/mcp/scripts/local-recovery.js")
  const marker = { status: "logged", path: "work/one/log.md", commit: "committed", desk_push: "deferred" }
  const result = await runRecovery({
    argv: [...args(root), "--publication", "deferred"], env: env(), cwd: root, input: input({ ...update, log: "first entry" }), timeoutMs: 15000,
    launch: fakeServer(root, {
      onDispatch: () => {
        writeFileSync(path.join(root, "work/one/log.md"), logDoc("first entry"))
        git(root, "add", "work/one/log.md"); git(root, "commit", "-m", "log committed") // the entry lands at HEAD, so it is observed
        putCommitId(marker, git(root, "rev-parse", "HEAD")) // the id of the log commit it made, which recovery confirms from (HEAD reads are unaffected by the corrupt index)
        writeFileSync(path.join(root, ".git/index"), "not a valid git index\n") // the index can no longer be read; HEAD and blob reads are unaffected
      },
      updateDelayMs: 0, result: marker,
    }),
  })
  assert.equal(result.report.effects.log, "observed", "the entry is confirmed at HEAD")
  assert.equal(result.report.log.archivable, false, "an index Git cannot read is not confirmed archive-ready")
  assert.equal(result.report.status, "partial")
  assert.equal(result.report.code, "log_index_unreadable")
  assert.equal(result.exitCode, 2)
  assert.match(result.report.readback, /could not read the index/u)
  assert.doesNotMatch(result.report.readback, /git reset/u, "an unreadable index gets no reset advice, which could clobber an unseen stage")
  assert.doesNotMatch(result.report.readback, /will refuse the task folder/u, "and no prediction that archive will refuse")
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

test("a desk_save that only names paths is credited with the commit holding those files", async () => {
  const root = fixture()
  writeFileSync(path.join(root, "report.txt"), "Written before the call\n")
  const { report, exitCode } = await recover(root, { paths: ["report.txt"], message: "Save report" }, [], launch, "desk_save")
  assert.equal(exitCode, 0, JSON.stringify(report))
  assert.equal(report.effects.commit, "observed", JSON.stringify(report))
  assert.equal(git(root, "show", "HEAD:report.txt"), "Written before the call")
})

// R4.1 for a full archive: when the archive returns no commit id of its own, a HEAD
// that moved cannot be told apart from an unrelated writer's commit, so the commit effect is unknown, never a HEAD-derived observe (#3460).
test("a full archive with no commit id is not observed just because HEAD moved", async () => {
  const root = fixture()
  const { runRecovery } = await import("../../../../../plugins/desk/mcp/scripts/local-recovery.js")
  const archived = { status: "archived", path: "work/_archive/one/task.md" } // no desk_commit: a worktree/pending archive returns none
  const launcher = async () => {
    const toServer = new PassThrough()
    const fromServer = new PassThrough()
    const reply = (id, result) => fromServer.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n")
    toServer.on("data", (chunk) => {
      const request = JSON.parse(chunk.toString())
      if (!request.id) return
      if (request.method === "tools/list") return reply(request.id, { tools: [{ name: "task_archive" }] })
      if (request.params?.name === "desk_status") return reply(request.id, { content: [{ type: "text", text: JSON.stringify({
        state: "ready", root: { valid: true, path: root }, write_scope: { mode: "workspace", person: null, relative_path: "." },
        sync: "no remote configured",
      }) }] })
      if (request.params?.name === "task_archive") {
        // Another session commits, moving HEAD between the recovery's before/after snapshots. It is not this archive's commit.
        writeFileSync(path.join(root, "unrelated.txt"), "another session's work\n")
        git(root, "add", "unrelated.txt")
        git(root, "commit", "-m", "Unrelated change by another session")
        return reply(request.id, { content: [{ type: "text", text: JSON.stringify(archived) }] })
      }
      reply(request.id, {})
    })
    return { input: toServer, output: fromServer, close: async () => toServer.end() }
  }
  const result = await runRecovery({
    argv: args(root, "task_archive"), env: env(), cwd: root,
    input: input({ track: "work", slug: "one", outcome: "cancelled" }), launch: launcher,
  })
  assert.notEqual(result.report.git.headBefore, result.report.git.headAfter, "the unrelated commit must have moved HEAD")
  assert.notEqual(result.report.effects.commit, "observed", "an unrelated HEAD move must not credit the archive")
  assert.equal(result.report.effects.commit, "unknown", JSON.stringify(result.report))
})

// #3460, the Desk drain's read of ecc56b841: whatever another session put at, or took from, the archive's destination must not be read as this archive.
for (const file of [undefined, "notes.md"]) for (const [other, change, expected] of [
  ["leaves it alone", () => {}, "observed"],
  ["replaces the archived text", (root, to) => writeFileSync(path.join(root, to), "an unrelated card\n"), "unknown"],
  ["moves it away", (root, to) => renameSync(path.join(root, to), path.join(root, "elsewhere.md")), "unknown"],
  ["puts the source back", (root, to, from) => { mkdirSync(path.dirname(path.join(root, from)), { recursive: true }); writeFileSync(path.join(root, from), "back\n") }, "unknown"],
]) for (const quoted of [true, false]) test(`an archived ${file ? "file" : "task"} reads ${quoted ? expected : "unknown"} when the reply ${quoted ? "names" : "leaves out"} its commit and another session ${other}`, async () => {
  const root = fixture()
  writeFileSync(path.join(root, "work/one/notes.md"), "notes\n")
  git(root, "add", ".")
  git(root, "commit", "-m", "notes")
  const from = file ? "work/one/notes.md" : "work/one/task.md"
  const to = file ? "work/one/_archive/notes.md" : "work/_archive/one/task.md"
  if (file && other === "moves it away") { // an older archive there makes the removal read as a change; a task archive refuses one
    mkdirSync(path.dirname(path.join(root, to)), { recursive: true })
    writeFileSync(path.join(root, to), "older\n")
    git(root, "add", ".")
    git(root, "commit", "-m", "older archive")
    git(root, "rm", "-q", to)
  }
  const launcher = async (options) => {
    const session = await launch(options)
    const seen = new PassThrough()
    session.output.on("data", (chunk) => {
      for (const line of chunk.toString().split("\n").filter(Boolean)) {
        const message = JSON.parse(line)
        const text = message.result?.content?.[0]?.text
        if (text?.includes('"archived"') && text.includes(to)) {
          const answer = JSON.parse(text)
          if (!quoted) delete answer.desk_commit
          message.result.content[0].text = JSON.stringify(answer)
          delete message.result.structuredContent
          change(root, to, from)
          git(root, "add", "-A", "work", ...(other === "moves it away" ? ["elsewhere.md"] : []))
          git(root, "commit", "--allow-empty", "-m", "Another session's work")
        }
        seen.write(`${JSON.stringify(message)}\n`)
      }
    })
    return { ...session, output: seen }
  }
  const value = { track: "work", slug: "one", ...(file ? { file } : { outcome: "cancelled" }) }
  const { report } = await recover(root, value, [], launcher, "task_archive")
  assert.equal(report.result?.status, "archived", JSON.stringify(report))
  assert.equal(report.effects.commit, quoted ? expected : "unknown", JSON.stringify(report))
})

test("a commit effect Git cannot confirm is not credited to this call", async () => {
  const { archivedAt, savedAt } = await import("../../../../../plugins/desk/mcp/scripts/local-recovery.js")
  const broken = () => ({ status: 128, stdout: "", stderr: "fatal" })
  assert.equal(savedAt("/anywhere", {}, "abc", "def", ["work/one/task.md"], broken), null)
  assert.equal(archivedAt("/anywhere", {}, { commit: "abc", before: "def", head: "abc", result: { path: "work/_archive/one/task.md" } }, broken), null)
})

test("a save is found by the paths as typed, and in a desk that is a subfolder of its repository", async () => {
  const { archivedAt, headLogMatchesIntended, logCommitState, savedAt } = await import("../../../../../plugins/desk/mcp/scripts/local-recovery.js")
  const top = fixture()
  const root = path.join(top, "desk")
  mkdirSync(path.join(root, "notes"), { recursive: true })
  mkdirSync(path.join(root, "work", "one"), { recursive: true })
  writeFileSync(path.join(root, "notes", "a.md"), "a\n")
  writeFileSync(path.join(root, "notes", "b.txt"), "b\n")
  writeFileSync(path.join(root, "work", "one", "task.md"), "card\n")
  const commit = (message) => { git(top, "add", "-A"); git(top, "commit", "-m", message); return git(top, "rev-parse", "HEAD") }
  const before = commit("before")
  writeFileSync(path.join(root, "notes", "a.md"), "edited\n")
  const after = commit("after")
  for (const [typed, expected] of [["notes/*.md", true], [":/desk/notes/a.md", true], ["notes", true], ["notes/a.md", true], ["notes/*.txt", false], [":(literal)notes/*.md", false]])
    assert.equal(savedAt(root, env(), after, before, [typed]), expected, typed)
  assert.equal(savedAt(root, env(), after, before, []), null)

  const text = "edited\n"
  assert.equal(logCommitState(root, env(), "notes/a.md", after), "committed")
  assert.equal(headLogMatchesIntended(root, env(), "notes/a.md", after, logProof(text)), true)
  mkdirSync(path.join(root, "work", "_archive"))
  renameSync(path.join(root, "work", "one"), path.join(root, "work", "_archive", "one"))
  const moved = commit("archive")
  assert.equal(archivedAt(root, env(), { commit: moved, before: after, head: moved, result: { path: "work/_archive/one/task.md" } }), true)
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
      const direct = await desk.call(operation, value)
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
  assert.equal(report.log.path, rel)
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
  assert.equal(report.log.path, "work/one/log.md")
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
async function mixed(during, answer = MIXED, extra = []) {
  const root = fixture()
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
      if (stamped.status === "updated" && !("path" in stamped)) stamped.path = "work/one/task.md"
    }, updateDelayMs: 0, result: stamped }),
  })
  return { root, ...result }
}
const writeLog = (root) => writeFileSync(path.join(root, "work/one/log.md"), `# Log\n\n## 2026-12-26 12:00\n\n${logOnly.log}\n`) // the committed log holds the sent entry text as its own real entry, so an observed read confirms it

test("a retained push failure does not override this log's actual worker dispatch", async () => {
  const { report } = await mixed(writeLog, { status: "logged", path: "work/one/log.md", commit: "queued", desk_push_blocked: "push_not_started", committer: "background_worker" })
  assert.equal(report.queued.committer, "background_worker")
  assert.match(report.readback, /background writer/u)
})

test("a committed log with a failed card reports the card failure, keeps the log, and is not resent", async () => {
  const answer = { status: "commit_failed", commit: { status: "failed", reason: "fixture card failure" }, log: { path: "work/one/log.md", commit: "committed", committer: "this_session", desk_push: "deferred" } }
  const commitLog = (root) => {
    writeFileSync(path.join(root, "work/one/log.md"), `# Log\n\n## 2026-12-26 12:00\n\n${logOnly.log}\n\n## 2026-12-26 12:01\n\ncommitted by the fixture\n`)
    git(root, "add", "work/one/log.md")
    git(root, "commit", "-m", "log")
    putCommitId(answer, git(root, "rev-parse", "HEAD")) // the id of the log commit it made, so recovery confirms it is in effect at HEAD
  }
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
    writeFileSync(path.join(root, "work/one/log.md"), "# Log\n\n## entry\n\ncommitted by the fixture\n")
    git(root, "add", "work/one/log.md")
    git(root, "commit", "-m", "log")
    putCommitId(answer, git(root, "rev-parse", "HEAD"))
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

test("a commit whose id the tool could not learn reads unknown, never a HEAD-derived success (#3460)", async () => {
  // A folder or deletion keeps the plain commit route, which returns no id, so the tool no longer reads HEAD for it: it reports
  // desk_commit_unknown instead. HEAD moves (the commit really landed), but with no id there is nothing to credit, so recovery must
  // read it unknown — never "observed" from the bare HEAD move, and never "not_observed" as if nothing committed.
  const root = fixture()
  const { runRecovery } = await import("../../../../../plugins/desk/mcp/scripts/local-recovery.js")
  const answer = { status: "updated", desk_commit_unknown: true, path: "work/one/task.md" }
  const { report, exitCode } = await runRecovery({
    argv: [...args(root)], env: env(), cwd: root, input: input(logOnly),
    launch: fakeServer(root, { onDispatch: () => commitCard(root), updateDelayMs: 0, result: answer }),
  })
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
  const answer = { status: "logged", path: "work/one/log.md", desk_pushed: true, ...logProof(`# Log\n\n## 2026-12-26 12:00\n\n${logOnly.log}\n`) }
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

// R5.1 (#3460): a linked worktree publishes a card+log update synchronously too — status "updated", log: { path } with no commit marker,
// so queuedLog stays null. A verified publish with the log committed at the new HEAD must read observed, not turn the log partial.
test("a verified worktree card+log update with the log committed at HEAD is observed", async () => {
  const root = fixture()
  const answer = { status: "updated", log: { path: "work/one/log.md", ...logProof("# Log\n\n## 2026-12-26 12:00\n\nfirst entry\n") }, desk_pushed: true }
  const { runRecovery } = await import("../../../../../plugins/desk/mcp/scripts/local-recovery.js")
  const result = await runRecovery({
    argv: [...args(root)], env: env(), cwd: root, input: input({ ...update, log: "first entry" }), timeoutMs: 15000,
    launch: fakeServer(root, {
      onDispatch: () => {
        writeFileSync(path.join(root, "work/one/log.md"), "# Log\n\n## 2026-12-26 12:00\n\nfirst entry\n")
        git(root, "add", "work/one/log.md"); git(root, "commit", "-m", "log")
        commitCard(root); answer.path = "work/one/task.md"; answer.desk_commit = git(root, "rev-parse", "HEAD"); answer.desk_root = root
        answer.desk_pr = { url: "https://github.example/example/desk/pull/1", head: git(root, "rev-parse", "HEAD") }
      },
      updateDelayMs: 0, result: answer,
    }),
  })
  assert.equal(result.report.effects.log, "observed", JSON.stringify(result.report))
  assert.equal(result.report.effects.push, "pull_request")
  assert.equal(result.exitCode, 0)
})

// The same verified publish, but the log never reached the new HEAD (only the card landed): the log is unknown, partial, no resend. The result
// carries the marker a real publish would, but HEAD has no log blob at all, so headLogMatchesIntended cannot prove the entry and reads unknown.
test("a verified worktree card+log update whose log never reached HEAD is unknown", async () => {
  const root = fixture()
  const answer = { status: "updated", log: { path: "work/one/log.md", ...logProof("# Log\n\n## 2026-12-26 12:00\n\nfirst entry\n") }, desk_pushed: true }
  const { runRecovery } = await import("../../../../../plugins/desk/mcp/scripts/local-recovery.js")
  const result = await runRecovery({
    argv: [...args(root)], env: env(), cwd: root, input: input({ ...update, log: "first entry" }), timeoutMs: 15000,
    launch: fakeServer(root, {
      onDispatch: () => {
        writeFileSync(path.join(root, "work/one/task.md"), "---\nname: One\nstatus: processing\n---\n\n# One\n")
        git(root, "add", "work/one/task.md"); git(root, "commit", "-m", "card") // card published; the log never committed
        answer.desk_root = root
        answer.desk_pr = { url: "https://github.example/example/desk/pull/1", head: git(root, "rev-parse", "HEAD") }
      },
      updateDelayMs: 0, result: answer,
    }),
  })
  assert.equal(result.report.effects.log, "unknown", JSON.stringify(result.report))
  assert.equal(result.report.effects.push, "pull_request")
  assert.equal(result.report.queued, undefined, "a lost entry names no future committer")
  assert.equal(result.exitCode, 2)
})

// R6.1 (#3460): an older log was already committed before this session and still equals disk, so every disk-based check read "committed" even
// though only the card landed this run and the requested new entry was lost. HEAD's blob holds only the old entry, not the bytes Desk meant to
// write (the old log plus the new entry), so headLogMatchesIntended cannot prove it and the log reads unknown (partial, exit 2), never observed.
test("a verified worktree card+log update reads unknown when only an older log already in HEAD still matches disk", async () => {
  const root = fixture()
  writeFileSync(path.join(root, "work/one/log.md"), logDoc("old entry"))
  git(root, "add", "work/one/log.md"); git(root, "commit", "-m", "old log") // an earlier entry is committed before the session, and stays on disk
  const answer = { status: "updated", log: { path: "work/one/log.md", ...logProof(logDoc("old entry", "second entry")) }, desk_pushed: true }
  const { runRecovery } = await import("../../../../../plugins/desk/mcp/scripts/local-recovery.js")
  const result = await runRecovery({
    argv: [...args(root)], env: env(), cwd: root, input: input({ ...update, log: "second entry" }), timeoutMs: 15000,
    launch: fakeServer(root, {
      onDispatch: () => {
        writeFileSync(path.join(root, "work/one/task.md"), "---\nname: One\nstatus: processing\n---\n\n# One\n")
        git(root, "add", "work/one/task.md"); git(root, "commit", "-m", "card") // only the card lands; the new entry is lost, the old log is untouched
        answer.desk_root = root
        answer.desk_pr = { url: "https://github.example/example/desk/pull/1", head: git(root, "rev-parse", "HEAD") }
      },
      updateDelayMs: 0, result: answer,
    }),
  })
  assert.equal(result.report.effects.log, "unknown", JSON.stringify(result.report))
  assert.equal(result.report.queued, undefined, "a lost entry names no future committer")
  assert.equal(result.exitCode, 2)
})

// R6.1 (#3460): when the lost entry has no path at all (the tool returned none), the unknown readback must not say "The entry at null" — it
// names no path instead.
test("a lost log entry the tool returned no path for reads unknown without an 'at null' readback", async () => {
  const root = fixture()
  const answer = { status: "updated", desk_pushed: true } // a log was asked for, but the result carries no log path
  const { runRecovery } = await import("../../../../../plugins/desk/mcp/scripts/local-recovery.js")
  const result = await runRecovery({
    argv: [...args(root)], env: env(), cwd: root, input: input({ ...update, log: "first entry" }), timeoutMs: 15000,
    launch: fakeServer(root, {
      onDispatch: () => {
        writeFileSync(path.join(root, "work/one/task.md"), "---\nname: One\nstatus: processing\n---\n\n# One\n")
        git(root, "add", "work/one/task.md"); git(root, "commit", "-m", "card")
        answer.desk_root = root
        answer.desk_pr = { url: "https://github.example/example/desk/pull/1", head: git(root, "rev-parse", "HEAD") }
      },
      updateDelayMs: 0, result: answer,
    }),
  })
  assert.equal(result.report.effects.log, "unknown", JSON.stringify(result.report))
  assert.doesNotMatch(result.report.readback, /at null/u, "no 'The entry at null' when no path came back")
  assert.match(result.report.readback, /no path came back/u)
  assert.equal(result.exitCode, 2)
})

// R6.1 (#3460): a log-only result (status "logged") with no commit marker and no verified publish is neither a queued write nor an unexpected
// result (it used to throw unexpected_tool_result): it falls through to the asked-for-log check and reads unknown (partial, exit 2), the entry's
// path still recorded. The twin that carries no path at all records a null path, so the log-only fall-through is proven both ways.
test("a log-only result with no commit marker and no verified publish reads unknown, with or without a kept path", async () => {
  const { runRecovery } = await import("../../../../../plugins/desk/mcp/scripts/local-recovery.js")
  const withPathRoot = fixture()
  const withPath = await runRecovery({
    argv: [...args(withPathRoot)], env: env(), cwd: withPathRoot, input: input(logOnly), timeoutMs: 15000,
    launch: fakeServer(withPathRoot, {
      onDispatch: () => writeFileSync(path.join(withPathRoot, "work/one/log.md"), `# Log\n\n## 2026-12-26 12:00\n\n${logOnly.log}\n`),
      updateDelayMs: 0, result: { status: "logged", path: "work/one/log.md" }, // no commit marker, never pushed
    }),
  })
  assert.equal(withPath.report.effects.log, "unknown", JSON.stringify(withPath.report))
  assert.notEqual(withPath.report.code, "unexpected_tool_result")
  assert.equal(withPath.report.log.path, "work/one/log.md", "the entry's path is recorded, not dropped")
  assert.equal(withPath.exitCode, 2)

  const noPathRoot = fixture()
  const noPath = await runRecovery({
    argv: [...args(noPathRoot)], env: env(), cwd: noPathRoot, input: input(logOnly), timeoutMs: 15000,
    launch: fakeServer(noPathRoot, { onDispatch: () => {}, updateDelayMs: 0, result: { status: "logged" } }), // log-only, no path at all
  })
  assert.equal(noPath.report.effects.log, "unknown", JSON.stringify(noPath.report))
  assert.notEqual(noPath.report.code, "unexpected_tool_result")
  assert.equal(noPath.report.log.path, null, "a log-only result with no path records a null path")
  assert.equal(noPath.exitCode, 2)
})

// A clean filter that keeps blank lines and `#`-prefixed lines (header, `##` headings) and drops every other line — the entry text. node keeps
// it portable across runners. Returns the path to the log the filter governs.
function stripTextFilter(root) {
  const clean = `node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>process.stdout.write(d.split(String.fromCharCode(10)).filter(l=>!l||l[0]==='#').join(String.fromCharCode(10))))"`
  git(root, "config", "filter.striptext.clean", clean)
  writeFileSync(path.join(root, ".gitattributes"), "work/one/log.md filter=striptext\n")
  git(root, "add", ".gitattributes"); git(root, "commit", "-m", "attrs")
  return path.join(root, "work/one/log.md")
}
const headBlobBytes = (root, rel) => spawnSync("git", ["-C", root, "show", `HEAD:${rel}`], { maxBuffer: 1 << 26 }).stdout
// R6.1 (#3460): a disk-based check can be forged — a Git clean filter that keeps the heading but drops the entry maps a different working file
// onto HEAD's blob, and a stale editor save of that filtered file puts it back on disk, so disk and HEAD agree while the requested text never
// reached HEAD. On c7e1c59f3 all three old checks then passed and the log read "observed". headLogMatchesIntended hashes HEAD's own blob
// against what Desk meant the log to hold (published_log_bytes/published_log_sha256), so the forged entry reads unknown. Both the resave attack
// (disk == HEAD) and the plain filter-drop (disk still holds the text) must stay unknown.
for (const resave of [false, true]) {
  test(`a verified worktree card+log update reads unknown when a clean filter drops the entry text from HEAD (resave ${resave})`, async () => {
    const root = fixture()
    const logFile = stripTextFilter(root)
    const answer = { status: "updated", log: { path: "work/one/log.md", ...logProof(logDoc("secret entry")) }, desk_pushed: true }
    const { runRecovery } = await import("../../../../../plugins/desk/mcp/scripts/local-recovery.js")
    const result = await runRecovery({
      argv: [...args(root)], env: env(), cwd: root, input: input({ ...update, log: "secret entry" }), timeoutMs: 15000,
      launch: fakeServer(root, {
        onDispatch: () => {
          writeFileSync(logFile, logDoc("secret entry")) // the text is on disk
          git(root, "add", "work/one/log.md"); git(root, "commit", "-m", "log") // the filter strips the text; HEAD's blob keeps only the heading
          if (resave) writeFileSync(logFile, headBlobBytes(root, "work/one/log.md")) // an editor saves the filtered (text-dropped) file back, so disk == HEAD
          answer.desk_root = root
          answer.desk_pr = { url: "https://github.example/example/desk/pull/1", head: git(root, "rev-parse", "HEAD") }
        },
        updateDelayMs: 0, result: answer,
      }),
    })
    assert.equal(result.report.effects.log, "unknown", JSON.stringify(result.report))
    assert.equal(result.exitCode, 2)
  })
}

// R6.1 (#3460): the log-only publish (status "logged", marker on result) and a `correct` (its replaced text goes to the log) are forged the same
// way, and the resave makes disk == HEAD so every old disk check passed. Both must read unknown from HEAD's blob alone.
test("a verified worktree log-only publish reads unknown when a clean filter drops the entry, even after a resave", async () => {
  const root = fixture()
  const logFile = stripTextFilter(root)
  const answer = { status: "logged", path: "work/one/log.md", desk_pushed: true, ...logProof(logDoc("secret entry")) }
  const { runRecovery } = await import("../../../../../plugins/desk/mcp/scripts/local-recovery.js")
  const result = await runRecovery({
    argv: [...args(root)], env: env(), cwd: root, input: input({ track: "work", slug: "one", log: "secret entry" }), timeoutMs: 15000,
    launch: fakeServer(root, {
      onDispatch: () => {
        writeFileSync(logFile, logDoc("secret entry"))
        git(root, "add", "work/one/log.md"); git(root, "commit", "-m", "log")
        writeFileSync(logFile, headBlobBytes(root, "work/one/log.md")) // the filtered file saved back: disk == HEAD
        answer.desk_root = root
        answer.desk_pr = { url: "https://github.example/example/desk/pull/1", head: git(root, "rev-parse", "HEAD") }
      },
      updateDelayMs: 0, result: answer,
    }),
  })
  assert.equal(result.report.effects.log, "unknown", JSON.stringify(result.report))
  assert.equal(result.exitCode, 2)
})

test("a verified worktree correction whose log entry a clean filter drops reads unknown, even after a resave", async () => {
  const root = fixture()
  const logFile = stripTextFilter(root)
  const fix = [{ wrong: "the API listens on 4410", right: "the API listens on 4700", checked: "config/api.json at 48e83cd" }]
  const answer = { status: "updated", log: { path: "work/one/log.md", ...logProof(logDoc("the API listens on 4410")) }, desk_pushed: true }
  const { runRecovery } = await import("../../../../../plugins/desk/mcp/scripts/local-recovery.js")
  const result = await runRecovery({
    argv: [...args(root)], env: env(), cwd: root, input: input({ track: "work", slug: "one", correct: fix }), timeoutMs: 15000,
    launch: fakeServer(root, {
      onDispatch: () => {
        writeFileSync(logFile, logDoc("the API listens on 4410"))
        git(root, "add", "work/one/log.md"); git(root, "commit", "-m", "log")
        writeFileSync(logFile, headBlobBytes(root, "work/one/log.md")) // disk == HEAD
        answer.desk_root = root
        answer.desk_pr = { url: "https://github.example/example/desk/pull/1", head: git(root, "rev-parse", "HEAD") }
      },
      updateDelayMs: 0, result: answer,
    }),
  })
  assert.equal(result.report.effects.log, "unknown", JSON.stringify(result.report))
  assert.equal(result.report.queued, undefined, "a lost correction names no future committer")
  assert.equal(result.exitCode, 2)
})

// R6.1 (#3460) controls: a real landing still reads observed. headLogMatchesIntended normalises CRLF on HEAD's blob the same way the marker is
// normalised, so an eol=crlf log that truly landed (disk CRLF, blob LF) matches; a log-only publish that landed matches on its top-level marker.
test("a verified worktree card+log update under eol=crlf reads observed when the entry truly landed", async () => {
  const root = fixture()
  writeFileSync(path.join(root, ".gitattributes"), "work/one/log.md text eol=crlf\n")
  git(root, "add", ".gitattributes"); git(root, "commit", "-m", "attrs")
  const answer = { status: "updated", log: { path: "work/one/log.md", ...logProof("# Log: work/one\r\n\r\n## 2026-12-26 12:00\r\n\r\nfirst entry\r\n") }, desk_pushed: true }
  const { runRecovery } = await import("../../../../../plugins/desk/mcp/scripts/local-recovery.js")
  const result = await runRecovery({
    argv: [...args(root)], env: env(), cwd: root, input: input({ ...update, log: "first entry" }), timeoutMs: 15000,
    launch: fakeServer(root, {
      onDispatch: () => {
        writeFileSync(path.join(root, "work/one/log.md"), "# Log: work/one\r\n\r\n## 2026-12-26 12:00\r\n\r\nfirst entry\r\n") // CRLF on disk
        git(root, "add", "work/one/log.md"); git(root, "commit", "-m", "log")
        commitCard(root); answer.path = "work/one/task.md"; answer.desk_commit = git(root, "rev-parse", "HEAD"); answer.desk_root = root
        answer.desk_pr = { url: "https://github.example/example/desk/pull/1", head: git(root, "rev-parse", "HEAD") }
      },
      updateDelayMs: 0, result: answer,
    }),
  })
  assert.equal(result.report.effects.log, "observed", JSON.stringify(result.report))
  assert.equal(result.exitCode, 0)
})

test("a verified worktree log-only publish reads observed when the entry truly landed", async () => {
  const root = fixture()
  const answer = { status: "logged", path: "work/one/log.md", desk_pushed: true, ...logProof(logDoc("first entry")) }
  const { runRecovery } = await import("../../../../../plugins/desk/mcp/scripts/local-recovery.js")
  const result = await runRecovery({
    argv: [...args(root)], env: env(), cwd: root, input: input({ track: "work", slug: "one", log: "first entry" }), timeoutMs: 15000,
    launch: fakeServer(root, {
      onDispatch: () => {
        writeFileSync(path.join(root, "work/one/log.md"), logDoc("first entry"))
        git(root, "add", "work/one/log.md"); git(root, "commit", "-m", "log")
        answer.desk_root = root
        answer.desk_pr = { url: "https://github.example/example/desk/pull/1", head: git(root, "rev-parse", "HEAD") }
      },
      updateDelayMs: 0, result: answer,
    }),
  })
  assert.equal(result.report.effects.log, "observed", JSON.stringify(result.report))
  assert.equal(result.exitCode, 0)
})

// A verified card-only publish (no log, no correction) asks for no log, so it stays completed with no log evidence — the publishedUpdateLog
// path must not confuse a missing log with a lost one.
test("a verified worktree card-only update stays completed, with no log evidence", async () => {
  const root = fixture()
  const answer = { status: "updated", path: "work/one/task.md", desk_pushed: true }
  const { runRecovery } = await import("../../../../../plugins/desk/mcp/scripts/local-recovery.js")
  const result = await runRecovery({
    argv: [...args(root)], env: env(), cwd: root, input: input(update), timeoutMs: 15000,
    launch: fakeServer(root, {
      onDispatch: () => {
        writeFileSync(path.join(root, "work/one/task.md"), "---\nname: One\nstatus: processing\n---\n\n# One\n")
        git(root, "add", "work/one/task.md"); git(root, "commit", "-m", "card")
        answer.desk_commit = git(root, "rev-parse", "HEAD")
        answer.desk_root = root
        answer.desk_pr = { url: "https://github.example/example/desk/pull/1", head: git(root, "rev-parse", "HEAD") }
      },
      updateDelayMs: 0, result: answer,
    }),
  })
  assert.equal(result.report.effects.log, undefined, JSON.stringify(result.report))
  assert.equal(result.report.effects.commit, "observed")
  assert.equal(result.report.effects.push, "pull_request")
  assert.equal(result.exitCode, 0)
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
  writeFileSync(path.join(root, "work/[ab]/log.md"), `# Log\n\n## 2026-12-26 12:00\n\n${logOnly.log}\n`)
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

test("an unknown status still ends unexpected and is never resent", async () => {
  const root = fixture()
  let dispatches = 0
  const { runRecovery } = await import("../../../../../plugins/desk/mcp/scripts/local-recovery.js")
  const result = await runRecovery({
    argv: args(root), env: env(), cwd: root, input: input(logOnly),
    launch: fakeServer(root, { onDispatch: () => dispatches++, updateDelayMs: 0, result: { status: "SOMETHING_NEW" } }),
  })
  assert.equal(result.report.code, "unexpected_tool_result")
  assert.equal(result.report.effects.mutation, "unknown")
  assert.equal(result.exitCode, 2)
  assert.equal(dispatches, 1)
})

// R6.1 (#3460): a log-only result with a path but no commit marker and no verified publish is no longer thrown as unexpected_tool_result —
// that lost the entry's evidence. The call asked for a log, so its fate reads unknown (partial, exit 2, no resend), with the path recorded.
test("a log-only result with no queued marker and no verified publish reads unknown, not unexpected", async () => {
  const root = fixture()
  let dispatches = 0
  const { runRecovery } = await import("../../../../../plugins/desk/mcp/scripts/local-recovery.js")
  const result = await runRecovery({
    argv: args(root), env: env(), cwd: root, input: input(logOnly),
    launch: fakeServer(root, { onDispatch: () => dispatches++, updateDelayMs: 0, result: { status: "logged", path: "work/one/log.md" } }),
  })
  assert.notEqual(result.report.code, "unexpected_tool_result")
  assert.equal(result.report.effects.log, "unknown")
  assert.equal(result.report.queued, undefined, "an unverified log-only names no future committer")
  assert.equal(result.exitCode, 2)
  assert.equal(dispatches, 1)
})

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

// R4.1 (#3460): a `correct` writes the replaced text to the log itself, so the entry's text is Desk's, not a `log` input — on bfe7b4753 the
// text counter had no reported entry to match and read a landed correction as unknown. Driven through the REAL task_update so the id made by
// task-log.js threads through task.js's result.log into recovery: a fake result with a made-up id would not prove that path. It holds whether
// or not the call also passes `log` text.
for (const withLog of [false, true]) {
  test(`a deferred correct${withLog ? " carrying log text" : ""} commits locally and is observed through the real task_update`, async () => {
    const root = fixture()
    writeFileSync(path.join(root, "work/one/task.md"), "---\nname: One\nstatus: drafting\n---\n\n# One\n\nThe API listens on 4410.\n")
    git(root, "add", "work/one/task.md"); git(root, "commit", "-m", "body with a fact to correct")
    const headBefore = git(root, "rev-parse", "HEAD")
    const value = { track: "work", slug: "one", status: "processing", correct: [{ wrong: "The API listens on 4410.", right: "The API listens on 4700.", checked: "config/api.json at 48e83cd" }] }
    if (withLog) value.log = "Also noting the port move."
    const result = await recover(root, value, ["--publication", "deferred"])
    // observed through the real task_update is the proof the id threads through: recovery reads commit_id from the RAW result (task-log.js
    // → task.js result.log), and without a valid id reaching it the correction would read unknown. (report.result is redacted, so the id is
    // not asserted from there.)
    assert.equal(result.report.effects.log, "observed", JSON.stringify(result.report))
    assert.equal(result.report.result.log.commit, "committed")
    assert.equal(result.report.code, "tool_completed")
    assert.equal(result.exitCode, 0)
    assert.notEqual(git(root, "rev-parse", "HEAD"), headBefore)
    assert.match(git(root, "show", "HEAD:work/one/log.md"), /4410/u, "the replaced text went to the log")
  })
}

test("a log that was already dirty still queues, so Desk never commits foreign bytes", async () => {
  const root = fixture()
  const headBefore = git(root, "rev-parse", "HEAD")
  // Someone else's uncommitted draft at the log path, there before Desk's own entry.
  writeFileSync(path.join(root, "work/one/log.md"), "# Log: work/one\n\n## 2000-01-01 00:00\n\nnot Desk's bytes\n")
  const result = await recover(root, logOnly, ["--publication", "deferred"])
  assert.equal(result.report.queued.committer, "next_session_start")
  assert.equal(result.report.result.desk_push, "deferred")
  assert.equal(result.report.effects.log, "queued", JSON.stringify(result.report))
  assert.equal(result.report.code, "commit_queued")
  assert.match(result.report.readback, /no background commit is scheduled/u)
  assert.match(result.report.result.desk_note, /no background commit/iu)
  assert.doesNotMatch(result.report.result.desk_note, /within a few seconds|pushes once/u)
  assert.equal(git(root, "rev-parse", "HEAD"), headBefore)
  // The foreign draft is left where it was, never committed.
  assert.notEqual(git(root, "status", "--porcelain", "--", "work/one/log.md"), "")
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

// task.js reads HEAD for desk_commit after its card commit, so a branch switched in between hands back another commit's id. A HEAD move
// alone cannot stand as proof the card was saved: recovery must compare the card at desk_commit against the card at headBefore (#3460).
async function cardCommitSampledAfterBranchSwitch(after) {
  const answer = { status: "updated", path: "work/one/task.md", desk_push: "pending" }
  return mixed((root) => {
    writeLog(root); git(root, "add", "work/one/log.md"); git(root, "commit", "-m", "log")
    git(root, "branch", "elsewhere")
    commitCard(root)
    git(root, "checkout", "-q", "elsewhere")
    after?.(root)
    answer.desk_commit = git(root, "rev-parse", "HEAD")
  }, answer)
}
test("a branch switched to the log commit before desk_commit was read makes the card read not_observed (#3460)", async () => {
  const { report } = await cardCommitSampledAfterBranchSwitch()
  assert.equal(report.effects.commit, "not_observed", JSON.stringify(report.effects))
})
test("a branch switch where that branch then gains only an unrelated commit still reads not_observed (#3460)", async () => {
  const { report } = await cardCommitSampledAfterBranchSwitch((root) => { writeFileSync(path.join(root, "other.md"), "x\n"); git(root, "add", "other.md"); git(root, "commit", "-m", "other") })
  assert.equal(report.effects.commit, "not_observed", JSON.stringify(report.effects))
})
test("the card commit with an unrelated commit landed on top before desk_commit was read still reads observed (#3460)", async () => {
  const answer = { status: "updated", path: "work/one/task.md", desk_push: "pending" }
  const { report } = await mixed((root) => { commitCard(root); writeFileSync(path.join(root, "other.md"), "x\n"); git(root, "add", "other.md"); git(root, "commit", "-m", "other"); answer.desk_commit = git(root, "rev-parse", "HEAD") }, answer)
  assert.equal(report.effects.commit, "observed", JSON.stringify(report.effects))
})
test("a lost card commit and an unindexed log together: the card reads not_observed, and the reply still carries the log's index advice and no-resend line (#3460)", async () => {
  const answer = { status: "updated", path: "work/one/task.md", log: { path: "work/one/log.md", commit: "committed", committer: "this_session", desk_push: "deferred" }, desk_push: "pending" }
  const { report, exitCode } = await mixed((root) => {
    writeLog(root); git(root, "add", "work/one/log.md"); git(root, "commit", "-m", "log committed")
    const sha = git(root, "rev-parse", "HEAD")
    git(root, "rm", "--cached", "-q", "work/one/log.md") // the deferred commit left the index at the old HEAD: committed, but absent from the index
    putCommitId(answer, sha)
    answer.desk_commit = sha // the tool read HEAD after the log commit; no card commit of its own rode with it
  }, answer)
  assert.equal(report.effects.commit, "not_observed", JSON.stringify(report.effects))
  assert.equal(report.effects.log, "observed", "the log commit is confirmed at HEAD")
  assert.equal(report.log.archivable, false, "the index lacks the log, so the folder is not ready to archive")
  assert.equal(report.code, "commit_not_observed", "commit_not_observed is the headline when both hold")
  assert.equal(exitCode, 2)
  // The log's index advice and no-resend line must still reach the reader even though commit_not_observed is the code.
  assert.match(report.readback, /git reset -q -- work\/one\/log\.md/u)
  assert.match(report.readback, /Do not resend/u)
})

// With a foreign card edit on the branch that was switched to, the recovery check alone would read that edit as this card's success; the real
// commit id (what commitPaths now returns, #3460) is the proof, because that commit is not reachable from the branch switched to.
test("a branch switched to one carrying its own card edit still reads not_observed when desk_commit is the real commit id (#3460)", async () => {
  const answer = { status: "updated", path: "work/one/task.md", desk_push: "pending" }
  const { report } = await mixed((root) => {
    git(root, "branch", "elsewhere") // elsewhere = HEAD before this card commit
    commitCard(root)
    const real = git(root, "rev-parse", "HEAD") // the card commit Desk actually made
    git(root, "checkout", "-q", "elsewhere")
    writeFileSync(path.join(root, "work/one/task.md"), "---\nname: One\nstatus: paused\n---\n\n# Another writer\n")
    git(root, "add", "work/one/task.md"); git(root, "commit", "-m", "another writer")
    answer.desk_commit = real // the real commit id, not the HEAD (another writer's edit) task.js would otherwise read
  }, answer)
  assert.equal(report.effects.commit, "not_observed", JSON.stringify(report.effects))
})

// Through the real task_update (#3460): a git wrapper switches HEAD to a sibling branch with its own card edit exactly when task.js reads HEAD
// for desk_commit. Because commitPaths now returns the id of the commit it made, task.js's desk_commit is that commit — not the switched HEAD's
// foreign edit — so recovery reads the card as not saved on this checkout. Without the git-stage fix desk_commit is the foreign edit and this reads observed.
// The switch is driven by a native `#!/bin/bash` `git` shim on a `:`-joined PATH, which Windows cannot run as `git`; the same branch-switch
// logic is covered cross-platform by the in-process commitPaths/recovery tests above (cardCommitSampledAfterBranchSwitch and the real-id case).
test("through the real task_update, a branch switch to a foreign card edit at the desk_commit read reads not_observed (#3460)", { skip: process.platform === "win32" ? "native /bin/bash git shim on a POSIX PATH; same logic covered cross-platform above" : false }, async () => {
  const root = fixture()
  const realGit = spawnSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim()
  const bin = path.join(root, ".slg-bin")
  mkdirSync(bin, { recursive: true })
  const flag = path.join(root, ".slg-flag")
  writeFileSync(path.join(bin, "git"), [
    "#!/bin/bash",
    `R='${realGit}'`,
    `if [ -f '${flag}' ] && [ "$1" = -C ] && [ "$3" = rev-parse ] && [ "$4" = --short ] && [ "$#" = 5 ]; then`,
    `  d="$2"; rm -f '${flag}'`,
    `  t=$("$R" -C "$d" rev-parse --show-toplevel)`,
    `  "$R" -C "$t" branch slgother HEAD~1`,
    `  "$R" -C "$t" symbolic-ref HEAD refs/heads/slgother`,
    `  "$R" -C "$t" read-tree -u --reset HEAD`,
    `  echo "another writer edit" > "$t/work/one/task.md"`,
    `  "$R" -C "$t" -c user.name=a -c user.email=a@b.invalid add work/one/task.md`,
    `  "$R" -C "$t" -c user.name=a -c user.email=a@b.invalid commit -qm "another writer" -- work/one/task.md`,
    "fi",
    'exec "$R" "$@"',
    "",
  ].join("\n"), { mode: 0o755 })
  writeFileSync(flag, "go")
  // The test server runs in-process, so task.js's git goes through process.env.PATH; prepend the wrapper there and restore it after.
  const savedPath = process.env.PATH
  process.env.PATH = `${bin}:${savedPath}`
  try {
    const result = await recover(root, update, [])
    if (result.shutdownError) throw result.shutdownError
    assert.equal(result.report.effects.commit, "not_observed", JSON.stringify(result.report))
    assert.equal(result.exitCode, 2)
  } finally {
    process.env.PATH = savedPath
  }
})

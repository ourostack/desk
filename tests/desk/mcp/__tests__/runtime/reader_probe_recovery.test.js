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


// Reader's probe: every case ends by failing with what it saw.
function nested(sub) {
  const top = path.join(here, `probe-${process.pid}-${++sequence}`), root = path.join(top, sub)
  mkdirSync(path.join(root, "work/one"), { recursive: true }); mkdirSync(path.join(root, "notes"), { recursive: true })
  writeFileSync(path.join(root, "work/one/task.md"), "---\nname: One\nstatus: drafting\n---\n\n# One\n")
  writeFileSync(path.join(root, "work/one/log.md"), "# Log\n\nseed\n")
  for (const n of ["a.md", "b.md", "c.txt"]) writeFileSync(path.join(root, "notes", n), `${n} text long enough\n`)
  git(top, "init", "-b", "main"); git(top, "config", "user.name", "F"); git(top, "config", "user.email", "f@example.invalid")
  git(top, "add", "."); git(top, "commit", "-m", "seed")
  return { top, root }
}
const w = (f, n, t) => writeFileSync(path.join(f.root, n), t)
const card = { track: "work", slug: "one" }
const cases = {
  logOnly: ["task_update", { ...card, log: "Entry." }],
  cardAndLog: ["task_update", { ...card, status: "processing", log: "Entry." }],
  newLog: ["task_update", { ...card, log: "Entry." }, (f) => { git(f.top, "rm", "-q", path.join(f.root, "work/one/log.md")); git(f.top, "commit", "-m", "no log") }],
  logWithDraft: ["task_update", { ...card, log: "Entry." }, (f) => appendFileSync(path.join(f.root, "work/one/log.md"), "\nDRAFT\n")],
  cardOnly: ["task_update", { ...card, status: "processing" }],
  archive: ["task_archive", { ...card, outcome: "cancelled" }],
  archiveRepeat: ["task_archive", { ...card, outcome: "cancelled" }, async (f) => { await recover(f.root, { ...card, outcome: "cancelled" }, ["--publication", "deferred"], launch, "task_archive") }],
  saveFile: ["desk_save", { files: [{ path: "notes/new.md", content: "new\n" }], message: "m" }],
  savePath: ["desk_save", { paths: ["notes/a.md"], message: "m" }, (f) => w(f, "notes/a.md", "edit\n")],
  savePattern: ["desk_save", { paths: ["notes/*.md"], message: "m" }, (f) => w(f, "notes/a.md", "edit\n")],
  saveFolder: ["desk_save", { paths: ["notes"], message: "m" }, (f) => w(f, "notes/a.md", "edit\n")],
  saveStagedDelete: ["desk_save", { paths: ["notes/a.md"], message: "m" }, (f) => git(f.top, "rm", "-q", path.join(f.root, "notes/a.md"))],
  saveStagedDeletePattern: ["desk_save", { paths: ["notes/*.md"], message: "m" }, (f) => git(f.top, "rm", "-q", path.join(f.root, "notes/a.md"))],
  saveStagedEdit: ["desk_save", { paths: ["notes/a.md"], message: "m" }, (f) => { w(f, "notes/a.md", "edit\n"); git(f.top, "add", ".") }],
  saveStagedAdd: ["desk_save", { paths: ["notes"], message: "m" }, (f) => { w(f, "notes/n.md", "n\n"); git(f.top, "add", ".") }],
  saveNothing: ["desk_save", { paths: ["notes/*.md"], message: "m" }],
}
for (const [name, [operation, value, prep]] of Object.entries(cases)) for (const sub of ["", "desk"]) test(`READERPROBE recovery ${name} ${sub}`, async () => {
  const f = nested(sub)
  await prep?.(f)
  const head = git(f.top, "rev-parse", "HEAD")
  const { exitCode, report } = await recover(f.root, value, ["--publication", "deferred"], launch, operation)
  assert.fail(`PROBE ${name}/${sub} ${JSON.stringify({ exitCode, code: report.code, status: report.status, effects: report.effects, log: report.log, toolLog: report.result?.log ?? report.result?.commit, message: report.result?.message?.slice?.(0, 200), id: report.result?.desk_commit !== undefined, unknown: report.result?.desk_commit_unknown, made: git(f.top, "diff", "--no-renames", "--name-status", head, "HEAD"), left: git(f.top, "status", "--porcelain"), readback: exitCode ? report.readback : undefined })}`)
})

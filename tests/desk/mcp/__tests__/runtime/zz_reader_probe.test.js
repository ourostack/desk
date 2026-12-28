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

for (const [name, paths] of [["pattern", ["notes/*.md"]], ["file", ["notes/a.md"]], ["dot", ["./notes/a.md"]], ["folder", ["notes"]]]) test(`probe recovery ${name}`, async () => {
  const root = fixture()
  mkdirSync(path.join(root, "notes")); writeFileSync(path.join(root, "notes/a.md"), "a\n"); writeFileSync(path.join(root, "notes/b.md"), "b\n")
  git(root, "add", "."); git(root, "commit", "-m", "notes")
  writeFileSync(path.join(root, "notes/a.md"), "edited\n")
  const { report, exitCode } = await recover(root, { paths, message: "Save" }, ["--publication", "deferred"], launch, "desk_save")
  console.log(`PROBE R ${name}: ${JSON.stringify({ exitCode, status: report.status, code: report.code, effects: report.effects, c: report.result?.desk_commit, unk: report.result?.desk_commit_unknown, log: git(root, "log", "--oneline", "-2"), left: git(root, "status", "--porcelain", "--", "notes"), readback: report.readback })}`)
})

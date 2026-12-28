// #3460: with publication deferred no push worker runs, so a task_update log entry used to sit in the working tree
// uncommitted and block task_archive in the same session (archive refuses a changed or untracked companion, as
// archive_handoff_qualification scenario 07 shows). Desk now commits that one log locally (never a push, never another
// task's waiting log), but only when it owns the file's current bytes.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { promises as fs, writeFileSync, appendFileSync, readFileSync } from "node:fs"
import { createHash } from "node:crypto"
import { spawnSync } from "node:child_process"
import { task_archive, task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { commitOwnLog, logAlreadyDirty, commitDeskLogLocally, headSha, headLogAt, logIgnored } from "../../../../../plugins/desk/mcp/src/tools/task-log.js"
import { assertCleanContentTarget } from "../../../../../plugins/desk/mcp/src/desk/content-home.js"
import { moveTask } from "../../../../../plugins/desk/mcp/src/tools/move.js"
import { mkTempDeskRoot, exists } from "./_helpers.js"

// A spawnGit that runs git for real but makes the branch-moving `update-ref` look cut off (it never dispatches, so the
// branch stays put): the commit object is made but the branch does not hold it, which is exactly the uncertain outcome
// commitDeskLogLocally must report as unknown rather than turn into a false "queued" (fault 3).
const cutOffUpdateRef = (cmd, args, opts) =>
  args.includes("update-ref") ? { status: null, signal: "SIGTERM", stdout: "", stderr: "" } : spawnSync(cmd, args, opts)

const CARD = "---\nschema_version: 1\ntitle: Existing work\nstatus: done\ncreated: 2026-01-01\nupdated: 2026-01-01\nevidence:\n  kind: pr\n  ref: https://github.com/example-org/example-repo/pull/7\n  recorded_at: 2026-01-01T00:00:00.000Z\n---\n\n# Existing work\n\n**Next step:** Keep going.\n"
const deferredEnv = { ...process.env, DESK_PUBLICATION: "deferred" }

function git(cwd, args) {
  const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" })
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`)
  return result.stdout.trim()
}

const dirty = (root, rel) => spawnSync("git", ["-C", root, "status", "--porcelain", "--untracked-files=all", "--", rel], { encoding: "utf8" }).stdout.trim()

async function fixture(extraTasks = [], sub = "") {
  const outer = await mkTempDeskRoot()
  const top = path.join(outer, "desk")
  const root = path.join(top, sub)
  const origin = path.join(outer, "origin.git")
  await fs.mkdir(root, { recursive: true })
  spawnSync("git", ["init", "-q", "--bare", "-b", "main", origin], { encoding: "utf8" })
  git(top, ["init", "-q", "-b", "main"])
  git(root, ["config", "user.email", "test@example.com"])
  git(root, ["config", "user.name", "Test"])
  for (const slug of ["existing", ...extraTasks]) {
    await fs.mkdir(path.join(root, "track", slug), { recursive: true })
    await fs.writeFile(path.join(root, "track", slug, "task.md"), CARD)
  }
  git(root, ["add", "."])
  git(root, ["commit", "-q", "-m", "Published context"])
  git(root, ["remote", "add", "origin", origin])
  git(root, ["push", "-q", "-u", "origin", "main"])
  git(root, ["remote", "set-head", "origin", "main"])
  return { root, origin, originHead: git(origin, ["rev-parse", "HEAD"]) }
}

const update = (root, input, env = deferredEnv) => task_update({ deskRoot: root, input: { track: "track", slug: "existing", ...input }, schedulePush() {}, env })
const rename = (root) => moveTask({ deskRoot: root, input: { track: "track", slug: "existing", to_slug: "renamed" }, schedulePush() {}, env: deferredEnv })
// A completed task archives with neither `outcome` nor `evidence`; a dirty companion makes archive throw.
const archive = (root, slug = "existing", env = deferredEnv) => task_archive({ deskRoot: root, input: { track: "track", slug }, schedulePush() {}, env })
const ARCHIVED = new Set(["archived", "already_archived", "archive_pending"])

test("a deferred new-log entry is committed locally, so the same session can archive, and nothing is pushed", async () => {
  const shared = await fixture()
  const logged = await update(shared.root, { log: "First note." })
  assert.equal(logged.status, "logged")
  assert.equal(logged.committer, "this_session", "the log was committed in this session")
  assert.equal(logged.desk_push, "deferred")
  assert.equal(dirty(shared.root, "track/existing/log.md"), "", "the log is committed, not waiting")
  const archived = await archive(shared.root)
  assert.ok(ARCHIVED.has(archived.status), `archive proceeds past the once-blocking log: ${JSON.stringify(archived)}`)
  assert.equal(git(shared.origin, ["rev-parse", "HEAD"]), shared.originHead, "nothing was pushed")
})

test("a deferred entry on an already-tracked log is committed and lets the session archive", async () => {
  const shared = await fixture()
  await fs.writeFile(path.join(shared.root, "track/existing/log.md"), "# Log: track/existing\n\nseed\n")
  git(shared.root, ["add", "track/existing/log.md"])
  git(shared.root, ["commit", "-q", "-m", "seed log"])
  const logged = await update(shared.root, { log: "Second note." })
  assert.equal(logged.committer, "this_session")
  assert.equal(dirty(shared.root, "track/existing/log.md"), "")
  assert.ok(ARCHIVED.has((await archive(shared.root)).status))
  assert.equal(git(shared.origin, ["rev-parse", "HEAD"]), shared.originHead, "nothing was pushed")
})

// The local read of e46df559f: `<commit>:<path>` starts at the repository's top folder, so a desk in a subfolder never found its own tracked log.
test("a deferred entry on a tracked log is committed when the desk is a subfolder of its repository", async () => {
  const { root } = await fixture([], "desk")
  await fs.writeFile(path.join(root, "track/existing/log.md"), "# Log: track/existing\n\nseed\n")
  git(root, ["add", "track/existing/log.md"])
  git(root, ["commit", "-q", "-m", "seed log"])
  const logged = await update(root, { log: "Second note." })
  assert.equal(logged.commit, "committed", JSON.stringify(logged))
  assert.equal(git(root, ["diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD"]), "desk/track/existing/log.md")
  assert.match(git(root, ["show", "HEAD:./track/existing/log.md"]), /seed[\s\S]*Second note\./u)
  assert.equal(dirty(root, "."), "")
  assert.ok(ARCHIVED.has((await archive(root)).status))
})

// Its second finding: the digest a move trusts also covers a draft that was in the file before Desk's entry.
for (const tracked of [true, false]) test(`a deferred move never commits a draft someone left in ${tracked ? "a tracked" : "a new"} log before Desk's entry`, async () => {
  const { root } = await fixture()
  const log = path.join(root, "track/existing/log.md")
  if (tracked) {
    await fs.writeFile(log, "# Log\n\nseed\n")
    git(root, ["add", "."])
    git(root, ["commit", "-q", "-m", "seed log"])
  }
  await fs.appendFile(log, "\nA person's unsaved draft.\n")
  const head = git(root, ["rev-parse", "HEAD"])
  assert.equal((await update(root, { log: "Desk entry." })).commit, "queued")
  await assert.rejects(rename(root), { code: "move_commit_or_finish_that_work" })
  assert.equal(git(root, ["rev-parse", "HEAD"]), head)
  assert.match(readFileSync(log, "utf8"), /unsaved draft[\s\S]*Desk entry/u)
})

for (const tracked of [true, false]) test(`a deferred move commits its own waiting entries on ${tracked ? "a tracked" : "a new"} log first`, async () => {
  const { root } = await fixture()
  const log = path.join(root, "track/existing/log.md")
  if (tracked) {
    await fs.writeFile(log, "# Log\n\nseed\n")
    git(root, ["add", "."])
    git(root, ["commit", "-q", "-m", "seed log"])
  }
  for (const text of ["First entry.", "Second entry."]) assert.equal((await update(root, { log: text }, process.env)).commit, "queued")
  await rename(root)
  assert.equal(git(root, ["log", "--format=%s", "--grep=^task_update: log"]), "task_update: log track/existing")
  assert.match(git(root, ["show", "HEAD:track/renamed/log.md"]), /First entry[\s\S]*Second entry/u)
})

for (const [what, broken] of [["HEAD", "rev-parse"], ["the log at HEAD", "ls-tree"]]) test(`a deferred move leaves its waiting entry alone when Git cannot read ${what}`, async () => {
  const { root } = await fixture()
  await update(root, { log: "Waiting entry." }, process.env)
  const head = git(root, ["rev-parse", "HEAD"])
  const spawnGit = (command, args, options) => args.includes(broken) && args.at(-1) === (broken === "rev-parse" ? "HEAD" : "track/existing/log.md")
    ? { status: 128, stdout: "", stderr: "fatal" } : spawnSync(command, args, options)
  commitOwnLog(root, path.join(root, "track/existing"), spawnGit, deferredEnv)
  assert.equal(git(root, ["rev-parse", "HEAD"]), head)
})

// R5.5 (#3460): a tracked log with invalid UTF-8 (`93 41 94`) in its history. Desk's deferred commit must carry those bytes through
// unchanged; decoding history to a string first turned them into U+FFFD and re-encoded to `ef bf bd 41 ef bf bd`, rewriting earlier history.
test("a deferred entry on a log with invalid bytes preserves the earlier bytes, never rewriting history", async () => {
  const shared = await fixture()
  const log = path.join(shared.root, "track/existing/log.md")
  const invalid = Buffer.from([0x93, 0x41, 0x94])
  writeFileSync(log, Buffer.concat([Buffer.from("# Log: track/existing\n\nseed "), invalid, Buffer.from("\n")]))
  git(shared.root, ["add", "track/existing/log.md"])
  git(shared.root, ["commit", "-q", "-m", "seed log with invalid bytes"])
  const logged = await update(shared.root, { log: "Note after invalid bytes." })
  assert.equal(logged.committer, "this_session", "the deferred entry was committed locally")
  const committed = spawnSync("git", ["-C", shared.root, "show", "HEAD:track/existing/log.md"], { maxBuffer: 1 << 20 }).stdout
  assert.ok(committed.includes(invalid), "the committed log still holds the exact invalid bytes, not U+FFFD")
  assert.ok(committed.includes(Buffer.from("Note after invalid bytes.")), "the new entry is appended")
  assert.ok(ARCHIVED.has((await archive(shared.root)).status))
})

// R7 (#3460): reading a tracked log over 1 MiB used to hit ENOBUFS (status null) under Node's default 1 MiB `git show` cap, so the deferred
// commit was skipped (prior.error) and the entry stayed queued — a same-session archive then refused the dirty log. headLogAt now reads up to
// 64 MiB, so an ordinary large log commits and archives like any other. 1,048,576 bytes already worked; just over it (1,048,577) regressed.
test("a deferred entry on a tracked log just over 1 MiB is committed, so the session can archive", async () => {
  const shared = await fixture()
  const log = path.join(shared.root, "track/existing/log.md")
  const header = "# Log: track/existing\n\n"
  const seed = Buffer.concat([Buffer.from(header), Buffer.from("a".repeat(1048577 - header.length))])
  assert.equal(seed.length, 1048577, "the seed log is one byte over 1 MiB")
  writeFileSync(log, seed)
  git(shared.root, ["add", "track/existing/log.md"])
  git(shared.root, ["commit", "-q", "-m", "seed a large log"])
  const logged = await update(shared.root, { log: "Note after a large log." })
  assert.equal(logged.committer, "this_session", "the entry on the large log was committed, not left queued")
  assert.equal(dirty(shared.root, "track/existing/log.md"), "", "the large log is committed, not waiting")
  const committed = spawnSync("git", ["-C", shared.root, "show", "HEAD:track/existing/log.md"], { maxBuffer: 64 << 20 }).stdout
  assert.ok(committed.includes("Note after a large log."), "the new entry is appended to HEAD's large log")
  assert.ok(committed.length > 1048577, "the earlier megabyte was carried through, not dropped")
  assert.ok(ARCHIVED.has((await archive(shared.root)).status), "archive proceeds past the large committed log")
  assert.equal(git(shared.origin, ["rev-parse", "HEAD"]), shared.originHead, "nothing was pushed")
})

test("a log changed before Desk's entry is not committed, so archive still refuses and nothing is lost", async () => {
  const shared = await fixture()
  const log = path.join(shared.root, "track/existing/log.md")
  writeFileSync(log, "# Log: track/existing\n\nhand-written draft\n") // untracked, not Desk's bytes
  const logged = await update(shared.root, { log: "Desk note." })
  assert.notEqual(logged.committer, "this_session", "Desk did not commit a file it did not fully own")
  assert.notEqual(dirty(shared.root, "track/existing/log.md"), "", "the log is left in the working tree")
  await assert.rejects(archive(shared.root), "archive refuses a log it cannot prove is clean")
  assert.equal(await exists(path.join(shared.root, "track/existing/task.md")), true, "the task was not moved")
  assert.match(await fs.readFile(log, "utf8"), /hand-written draft/u, "the operator's bytes are intact")
})

// #3460 point 2: a deferred log left queued because the file was already dirty (Desk cannot commit it, so it has no id) returns the
// appended file's byte length and SHA-256. Recovery hashes the leading bytes on disk to prove our entry is still there before it names a
// later committer. A committed deferred entry carries an id instead, never these fields.
test("a deferred queued log returns the file's byte length and hash so recovery can prove the entry is still there", async () => {
  const shared = await fixture()
  const log = path.join(shared.root, "track/existing/log.md")
  writeFileSync(log, "# Log: track/existing\n\nhand-written draft\n") // an untracked draft leaves the log already dirty, so Desk cannot commit it
  const logged = await update(shared.root, { log: "Desk note." })
  assert.notEqual(logged.committer, "this_session", "the dirty file was not committed")
  assert.equal(logged.commit, "queued")
  assert.equal(logged.desk_push, "deferred")
  const buf = await fs.readFile(log)
  assert.match(buf.toString(), /Desk note\./u, "Desk's entry was appended to the file on disk")
  assert.equal(logged.deferred_bytes, buf.length, "the byte length is the whole appended file")
  assert.equal(logged.deferred_sha256, createHash("sha256").update(buf).digest("hex"), "the hash is of the whole appended file")
  assert.equal(logged.commit_id, undefined, "a queued log has no commit id")
})

// #3460 point 2: the byte length and hash ride out on a combined card+log update too, where task.js rebuilds result.log field by field.
test("a deferred queued log carried on a card update keeps the byte length and hash", async () => {
  const shared = await fixture()
  const log = path.join(shared.root, "track/existing/log.md")
  writeFileSync(log, "# Log: track/existing\n\nhand-written draft\n") // already dirty, so the log stays queued on a combined update
  const result = await update(shared.root, { log: "Desk note.", next_step: "Carry on." })
  assert.equal(result.log.commit, "queued")
  assert.equal(result.log.desk_push, "deferred")
  const buf = await fs.readFile(log)
  assert.equal(result.log.deferred_bytes, buf.length)
  assert.equal(result.log.deferred_sha256, createHash("sha256").update(buf).digest("hex"))
})

// #3460 point 2, hardening: the deferred byte length and hash cover the bytes Desk wrote (the pre-append file plus this entry), not a re-read
// of disk that a stale save could replace right after the append. search.noteChange runs after the append and before the integrity is taken,
// so overwriting the file there stands in for that race: the reported hash must still be of what Desk wrote, never the stale bytes on disk.
test("a deferred queued log's byte length and hash cover what Desk wrote, not a stale save landing after the append", async () => {
  const shared = await fixture()
  const log = path.join(shared.root, "track/existing/log.md")
  writeFileSync(log, "# Log: track/existing\n\nhand-written draft\n") // already dirty, so the log stays queued
  let afterAppend
  const search = { noteChange: () => { afterAppend = readFileSync(log); writeFileSync(log, "a stale save that is not ours\n") } } // fires between the append and the integrity
  const logged = await task_update({ deskRoot: shared.root, input: { track: "track", slug: "existing", log: "Desk note." }, schedulePush() {}, env: deferredEnv, search })
  assert.equal(logged.commit, "queued")
  assert.equal(logged.deferred_bytes, afterAppend.length, "the byte length is of what Desk appended, not the stale save")
  assert.equal(logged.deferred_sha256, createHash("sha256").update(afterAppend).digest("hex"), "the hash is of what Desk wrote, even though a stale save replaced the file right after")
  assert.notEqual(logged.deferred_sha256, createHash("sha256").update(readFileSync(log)).digest("hex"), "and not of the stale bytes now on disk")
})

test("a log changed after Desk's committed entry is refused by archive", async () => {
  const shared = await fixture()
  const logged = await update(shared.root, { log: "Desk note." })
  assert.equal(logged.committer, "this_session")
  appendFileSync(path.join(shared.root, "track/existing/log.md"), "\nlater hand edit\n")
  await assert.rejects(archive(shared.root), "a later edit makes the working tree dirty again")
  assert.equal(await exists(path.join(shared.root, "track/existing/task.md")), true, "the task was not moved")
})

test("only this task's log is committed; another task's waiting log is left alone", async () => {
  const shared = await fixture(["other"])
  writeFileSync(path.join(shared.root, "track/other/log.md"), "# Log: track/other\n\nother waiting\n") // a second task's uncommitted log
  const logged = await update(shared.root, { log: "Desk note." })
  assert.equal(logged.committer, "this_session")
  assert.equal(dirty(shared.root, "track/existing/log.md"), "", "this task's log is committed")
  assert.notEqual(dirty(shared.root, "track/other/log.md"), "", "the other task's waiting log is untouched")
})

test("without deferral, today's batching is kept (the log is queued, not committed in-session)", async () => {
  const shared = await fixture()
  const logged = await update(shared.root, { log: "Batched note." }, { ...process.env, DESK_PUBLICATION: "" })
  assert.equal(logged.commit, "queued", "a non-deferred session still batches the commit")
  assert.notEqual(logged.committer, "this_session")
})

test("logAlreadyDirty: a failed status read, or any porcelain output, is dirty; a clean read is not", () => {
  const status = (out) => () => ({ status: 0, stdout: out })
  assert.equal(logAlreadyDirty("/r", "x", () => ({ status: 1, stdout: "" })), true, "a failed read is treated as dirty")
  assert.equal(logAlreadyDirty("/r", "x", status(" M x\n")), true, "porcelain output means changed")
  assert.equal(logAlreadyDirty("/r", "x", status("")), false, "no output means clean")
})

for (const staged of [false, true]) test(`a clean log under a bracketed name is not read as dirty because a sibling's ${staged ? "staged" : "unstaged"} draft is (#3460)`, async () => {
  const shared = await fixture(["[ab]", "a"])
  writeFileSync(path.join(shared.root, "track/a/log.md"), "another task's waiting log\n")
  if (staged) git(shared.root, ["add", "track/a/log.md"])
  assert.equal(logAlreadyDirty(shared.root, "track/[ab]/log.md", spawnSync), false)
  assert.doesNotThrow(() => assertCleanContentTarget(shared.root, "track/[ab]/log.md", {}, "task_update"))
  const logged = await update(shared.root, { slug: "[ab]", log: "Bracket note." })
  assert.equal(logged.committer, "this_session", JSON.stringify(logged))
  assert.equal(git(shared.root, ["show", "--name-only", "--format=", "HEAD"]), "track/[ab]/log.md")
})

// Fault 2 (#3460): a desk whose `status.showUntrackedFiles=no` hid an untracked `log.md` from `git status`, so Desk read it
// as clean and adopted the operator's draft into its own commit. logAlreadyDirty now passes `--untracked-files=all`.
test("an untracked log hidden by status.showUntrackedFiles=no is still read as dirty, not adopted", async () => {
  const shared = await fixture()
  git(shared.root, ["config", "status.showUntrackedFiles", "no"])
  const log = path.join(shared.root, "track/existing/log.md")
  writeFileSync(log, "# Log: track/existing\n\nhand-written draft\n") // untracked; the config hides it from a bare status
  assert.equal(logAlreadyDirty(shared.root, "track/existing/log.md", spawnSync), true, "the untracked draft reads as dirty")
  const logged = await update(shared.root, { log: "Desk note." })
  assert.notEqual(logged.committer, "this_session", "Desk did not adopt the hidden draft into a commit")
  assert.notEqual(dirty(shared.root, "track/existing/log.md"), "", "the draft is left in the working tree")
  await assert.rejects(archive(shared.root), "archive refuses a log it cannot prove is clean")
  assert.match(await fs.readFile(log, "utf8"), /hand-written draft/u, "the operator's bytes are intact")
})

// Fault 1 (#3460): Desk used to `git add` the live log file, so a concurrent writer's edit landing between Desk's append and
// the stage rode into Desk's commit. Desk now commits HEAD's log plus its own entry as an explicit blob, never the live file.
test("a concurrent edit landing between Desk's append and its commit never enters Desk's commit", async () => {
  const shared = await fixture()
  await fs.writeFile(path.join(shared.root, "track/existing/log.md"), "# Log: track/existing\n\nseed\n")
  git(shared.root, ["add", "track/existing/log.md"])
  git(shared.root, ["commit", "-q", "-m", "seed log"])
  const log = path.join(shared.root, "track/existing/log.md")
  // Simulate another writer appending to the live file just before Desk stages/commits it: fire on the `hash-object --stdin`
  // that writes Desk's own commit blob, which runs after Desk's append. `beforeWrite`'s provenance read (`hash-object -- rel`)
  // and `git show` for HEAD's bytes both run before the append and read the file, so neither is disturbed.
  let injected = false
  const spawnGit = (cmd, args, opts) => {
    if (!injected && args.includes("hash-object") && args.includes("--stdin")) {
      injected = true
      appendFileSync(log, "\nconcurrent writer line\n")
    }
    return spawnSync(cmd, args, opts)
  }
  const logged = await task_update({ deskRoot: shared.root, input: { track: "track", slug: "existing", log: "Desk note." }, schedulePush() {}, env: deferredEnv, spawnGit })
  assert.equal(logged.committer, "this_session", "Desk committed its own entry")
  const committed = git(shared.root, ["show", "HEAD:track/existing/log.md"])
  assert.doesNotMatch(committed, /concurrent writer line/u, "the other writer's line never entered Desk's commit")
  assert.match(committed, /Desk note\./u, "Desk's own entry is committed")
  assert.match(await fs.readFile(log, "utf8"), /concurrent writer line/u, "the other writer's line stays on disk")
  await assert.rejects(archive(shared.root), "the on-disk edit now shows as its own change, so archive refuses it")
})

// Fault 3 (#3460): when the commit's outcome was uncertain, commitDeskLogLocally turned it into `false` and the caller said
// "queued", though the entry may already be committed. The uncertain outcome is now reported as `unknown`.
test("an uncertain commit outcome is reported as commit:unknown on a log alone, never a false 'queued'", async () => {
  const shared = await fixture()
  const logged = await task_update({ deskRoot: shared.root, input: { track: "track", slug: "existing", log: "Desk note." }, schedulePush() {}, env: deferredEnv, spawnGit: cutOffUpdateRef })
  assert.equal(logged.commit, "unknown", "an uncertain outcome is surfaced as unknown")
  assert.notEqual(logged.commit, "queued", "it is not reported as cleanly queued")
})

test("an uncertain commit outcome is reported as commit:unknown on a log with a card update too", async () => {
  const shared = await fixture()
  const result = await task_update({ deskRoot: shared.root, input: { track: "track", slug: "existing", log: "Desk note.", next_step: "Carry on." }, schedulePush() {}, env: deferredEnv, spawnGit: cutOffUpdateRef })
  assert.equal(result.log.commit, "unknown", "the log's uncertain outcome rides out as unknown on a combined update")
  assert.notEqual(result.log.commit, "queued", "it is not reported as cleanly queued")
})

// Fault 3 / R4.1 (#3460): the uncertain outcome can also arrive with no commit object made — the commit was cut off before `commit-tree`,
// so there is nothing to return an id for, yet the read-back still cannot rule the entry out. It is reported commit:unknown with no commit_id,
// so a successor re-reads rather than trusting an id that was never made.
test("an uncertain commit cut off before the commit object was made is unknown with no commit_id", async () => {
  const shared = await fixture()
  let attempted = false
  const cutAtCommitTree = (cmd, args, opts) => {
    if (args.includes("commit-tree")) { attempted = true; return { status: null, signal: "SIGTERM", stdout: "", stderr: "" } } // no commit object is made
    if (attempted && args.includes("rev-parse") && args.includes("HEAD")) return { status: 128, stdout: "", stderr: "HEAD read-back blinded" } // and the read-back cannot rule it out
    return spawnSync(cmd, args, opts)
  }
  const logged = await task_update({ deskRoot: shared.root, input: { track: "track", slug: "existing", log: "Desk note." }, schedulePush() {}, env: deferredEnv, spawnGit: cutAtCommitTree })
  assert.equal(logged.commit, "unknown", "the uncertain outcome is surfaced as unknown")
  assert.equal(logged.commit_id, undefined, "no commit object was made, so no id is offered")
  assert.equal(logged.desk_push, "deferred", "it is still a deferred log")
})

test("commitDeskLogLocally commits the given content as its own blob, locally, never the live file", async () => {
  const shared = await fixture()
  await fs.writeFile(path.join(shared.root, "track/existing/log.md"), "# Log: track/existing\n\nseed\n")
  git(shared.root, ["add", "track/existing/log.md"])
  git(shared.root, ["commit", "-q", "-m", "seed log"])
  // A stray edit on disk must not ride along: commit exactly the content passed, not what the working tree holds.
  await fs.writeFile(path.join(shared.root, "track/existing/log.md"), "# Log: track/existing\n\nseed\n\nstray on-disk edit\n")
  const answer = commitDeskLogLocally(shared.root, "track/existing/log.md", "# Log: track/existing\n\nseed\n\n## stamp\n\nDesk entry\n", spawnSync)
  assert.equal(answer.ok, true)
  const committed = git(shared.root, ["show", "HEAD:track/existing/log.md"])
  assert.match(committed, /Desk entry/u, "the passed content is committed")
  assert.doesNotMatch(committed, /stray on-disk edit/u, "the live file's bytes were not committed")
  assert.equal(git(shared.origin, ["rev-parse", "HEAD"]), shared.originHead, "nothing was pushed")
})

test("commitDeskLogLocally reports a clean failure on a detached HEAD, committing nothing", async () => {
  const shared = await fixture()
  git(shared.root, ["checkout", "-q", "--detach", "HEAD"])
  // A detached HEAD refuses a branch-moving commit, so the commit never lands and the outcome is a clean, certain failure.
  const answer = commitDeskLogLocally(shared.root, "track/existing/log.md", "# Log: track/existing\n\nentry\n", spawnSync)
  assert.equal(answer.ok, false, "nothing was committed")
  assert.notEqual(answer.readback, "unknown", "a refusal is a certain failure, not an uncertain outcome")
})

test("commitDeskLogLocally reports a clean failure when the content blob cannot be written", () => {
  const spawnGit = (cmd, args, opts) => args.includes("hash-object") ? { status: 1, stdout: "", stderr: "hash-object refused" } : spawnSync(cmd, args, opts)
  const answer = commitDeskLogLocally("/nonexistent/root", "track/x/log.md", "content\n", spawnGit)
  assert.equal(answer.ok, false, "a blob that cannot be written is a failure")
  assert.notEqual(answer.readback, "unknown", "no commit was attempted, so the outcome is certain")
})

// A commit cleanly refused (here the branch-moving update-ref fails outright, as when another writer moved the branch)
// is a certain failure, not an uncertain one: the deferred log falls back to the batched queue, never a false "committed".
test("a deferred commit that is cleanly refused falls back to the batched queue, not a false 'committed'", async () => {
  const shared = await fixture()
  const refuseUpdateRef = (cmd, args, opts) => args.includes("update-ref") ? { status: 1, stdout: "", stderr: "refused" } : spawnSync(cmd, args, opts)
  const logged = await task_update({ deskRoot: shared.root, input: { track: "track", slug: "existing", log: "Desk note." }, schedulePush() {}, env: deferredEnv, spawnGit: refuseUpdateRef })
  assert.equal(logged.commit, "queued", "a certain commit failure falls back to queued")
  assert.notEqual(logged.committer, "this_session")
})

// Fault 2, second half (#3460): a failed `git show` of HEAD's log must not be read as "the log is new". The pre-fix code
// turned any read error into a header-only rewrite, dropping every earlier entry. A read error now bails to the batched
// queue, committing nothing, so the earlier entries stay in HEAD.
test("a failed read of HEAD's log bails to the queue and never drops the earlier entries", async () => {
  const shared = await fixture()
  await fs.writeFile(path.join(shared.root, "track/existing/log.md"), "# Log: track/existing\n\n## first\n\nearlier entry\n")
  git(shared.root, ["add", "track/existing/log.md"])
  git(shared.root, ["commit", "-q", "-m", "seed log"])
  // Make only the `git show <sha>:./track/existing/log.md` that reads HEAD's bytes fail; ls-tree and everything else run for real.
  const showFails = (cmd, args, opts) =>
    args.includes("show") && args.some((a) => typeof a === "string" && a.endsWith(":./track/existing/log.md"))
      ? { status: 128, stdout: "", stderr: "fatal: bad object" }
      : spawnSync(cmd, args, opts)
  const logged = await task_update({ deskRoot: shared.root, input: { track: "track", slug: "existing", log: "Desk note." }, schedulePush() {}, env: deferredEnv, spawnGit: showFails })
  assert.equal(logged.commit, "queued", "an unreadable HEAD log is not committed")
  assert.notEqual(logged.committer, "this_session")
  assert.match(git(shared.root, ["show", "HEAD:track/existing/log.md"]), /earlier entry/u, "the earlier entries are still in HEAD, not dropped")
})

// Fault 3 (#3460): the commit must parent on exactly the HEAD whose log it read. If another writer moves the branch in
// between, the compare-and-swap refuses rather than replacing their commit with our stale content.
test("a commit built on a now-stale HEAD is refused, leaving a later writer's commit in place", async () => {
  const shared = await fixture()
  await fs.writeFile(path.join(shared.root, "track/existing/log.md"), "# Log: track/existing\n\nseed\n")
  git(shared.root, ["add", "track/existing/log.md"])
  git(shared.root, ["commit", "-q", "-m", "seed log"])
  const stale = git(shared.root, ["rev-parse", "HEAD"])
  const prior = git(shared.root, ["show", `${stale}:track/existing/log.md`]) + "\n"
  // Another writer commits a log change, moving the branch past the HEAD we read.
  await fs.writeFile(path.join(shared.root, "track/existing/log.md"), "# Log: track/existing\n\nseed\n\n## theirs\n\ntheir entry\n")
  git(shared.root, ["add", "track/existing/log.md"])
  git(shared.root, ["commit", "-q", "-m", "their entry"])
  const answer = commitDeskLogLocally(shared.root, "track/existing/log.md", `${prior}\n## ours\n\nour entry\n`, spawnSync, { head: stale })
  assert.equal(answer.ok, false, "a commit parented on the overtaken HEAD is refused")
  const head = git(shared.root, ["show", "HEAD:track/existing/log.md"])
  assert.match(head, /their entry/u, "the later writer's commit still stands")
  assert.doesNotMatch(head, /our entry/u, "our stale content did not replace theirs")
})

// Branch coverage for the read helpers these faults turn on. A stub spawnGit answers each git call, so every outcome is deterministic.
test("headSha returns HEAD's sha, empty for an unborn branch, and null when Git cannot say", () => {
  assert.equal(headSha("/r", () => ({ status: 0, stdout: "abc123\n" })), "abc123", "the sha is trimmed")
  assert.equal(headSha("/r", () => ({ status: 1, stdout: "\n" })), "", "an unborn branch is empty, not null")
  assert.equal(headSha("/r", () => ({ status: 1, stdout: "deadbeef\n" })), null, "status 1 with output is not an unborn branch")
  assert.equal(headSha("/r", () => ({ status: 1 })), "", "an unborn branch with no stdout at all is empty, not null")
  assert.equal(headSha("/r", () => ({ status: 128, stdout: "", stderr: "boom" })), null, "any other failure is null")
})

test("headLogAt distinguishes absent, a read error, and the log's content with its mode", () => {
  assert.deepEqual(headLogAt("/r", "", "track/x/log.md", () => assert.fail("no Git for an unborn head")), { absent: true }, "an unborn head has no log")
  const lsFails = (_cmd, args) => (args.includes("ls-tree") ? { status: 128, stdout: "" } : assert.fail("show must not run after ls-tree fails"))
  assert.deepEqual(headLogAt("/r", "head1", "track/x/log.md", lsFails), { error: true }, "an ls-tree error is not a new log")
  const lsEmpty = (_cmd, args) => (args.includes("ls-tree") ? { status: 0, stdout: "" } : assert.fail("show must not run when the tree lacks the path"))
  assert.deepEqual(headLogAt("/r", "head1", "track/x/log.md", lsEmpty), { absent: true }, "a tree without the path is absent")
  const showFails = (_cmd, args) =>
    args.includes("ls-tree") ? { status: 0, stdout: "100644 blob deadbeef\ttrack/x/log.md\0" } : { status: 128, stdout: "" }
  assert.deepEqual(headLogAt("/r", "head1", "track/x/log.md", showFails), { error: true }, "a failed show is a read error, not a new log")
  const ok = (_cmd, args) =>
    args.includes("ls-tree") ? { status: 0, stdout: "100755 blob deadbeef\ttrack/x/log.md\0" } : { status: 0, stdout: Buffer.from("the log bytes") }
  assert.deepEqual(headLogAt("/r", "head1", "track/x/log.md", ok), { content: Buffer.from("the log bytes"), mode: "100755" }, "the content keeps the file's own mode as raw bytes")
  // R5.5 (#3460): history is kept as a Buffer, never decoded — invalid UTF-8 (`93 41 94`) comes back byte-for-byte, not as U+FFFD.
  const invalid = Buffer.from([0x93, 0x41, 0x94])
  const rawBytes = (_cmd, args) =>
    args.includes("ls-tree") ? { status: 0, stdout: "100644 blob deadbeef\ttrack/x/log.md\0" } : { status: 0, stdout: invalid }
  assert.deepEqual(headLogAt("/r", "head1", "track/x/log.md", rawBytes).content, invalid, "invalid bytes are preserved, not replaced")
  const asString = (_cmd, args) =>
    args.includes("ls-tree") ? { status: 0, stdout: "100644 blob deadbeef\ttrack/x/log.md\0" } : { status: 0, stdout: "a plain string" }
  assert.deepEqual(headLogAt("/r", "head1", "track/x/log.md", asString).content, Buffer.from("a plain string"), "a string show result is wrapped as bytes")
})

// R7 (#3460): a `git show` over maxBuffer returns truncated stdout with `error` (ENOBUFS) set while status can stay 0. Committing that
// truncated content would drop the log's tail from HEAD's own bytes, so headLogAt must read a cut-off or signal-killed show as an error
// (leaving the entry queued), never as the log's short content.
test("headLogAt treats a cut-off or signal-killed `git show` as a read error, never a short log (#3460 R7)", () => {
  const enobufs = Object.assign(new Error("stdout maxBuffer length exceeded"), { code: "ENOBUFS" })
  const show = (extra) => (_cmd, args) =>
    args.includes("ls-tree") ? { status: 0, stdout: "100644 blob deadbeef\ttrack/x/log.md\0" } : { status: 0, ...extra, stdout: Buffer.from("## only the head\n") }
  assert.deepEqual(headLogAt("/r", "head1", "track/x/log.md", show({ error: enobufs })), { error: true }, "a cut-off show is a read error, not a short log")
  assert.deepEqual(headLogAt("/r", "head1", "track/x/log.md", show({ signal: "SIGKILL" })), { error: true }, "a signal-killed show is a read error")
})

test("logIgnored blocks unless Git confirms the log is not ignored", () => {
  assert.equal(logIgnored("/r", "track/x/log.md", () => ({ status: 0 })), true, "exit 0 means Git ignores the path")
  assert.equal(logIgnored("/r", "track/x/log.md", () => ({ status: 1 })), false, "exit 1 is a confirmed non-match, the one case that allows a commit")
  assert.equal(logIgnored("/r", "track/x/log.md", () => ({ status: 128 })), true, "a fatal error is not evidence the path is safe to commit")
  assert.equal(logIgnored("/r", "track/x/log.md", () => ({ status: null })), true, "a timeout is not evidence the path is safe to commit")
})

// Fault 3 guard (#3460): if Git cannot read HEAD, Desk cannot parent a commit on a known commit, so it leaves the entry to the
// batched queue rather than guess a parent. It never commits against an unknown HEAD.
test("a HEAD that Git cannot read leaves the entry queued, not committed against an unknown parent", async () => {
  const shared = await fixture()
  let failed = false
  const headUnreadable = (cmd, args, opts) => {
    if (!failed && args.includes("rev-parse") && args.includes("--verify") && args.at(-1) === "HEAD") {
      failed = true
      return { status: 128, stdout: "", stderr: "fatal: bad revision 'HEAD'" }
    }
    return spawnSync(cmd, args, opts)
  }
  const logged = await task_update({ deskRoot: shared.root, input: { track: "track", slug: "existing", log: "Desk note." }, schedulePush() {}, env: deferredEnv, spawnGit: headUnreadable })
  assert.equal(logged.commit, "queued", "an unreadable HEAD is not committed against")
  assert.notEqual(logged.committer, "this_session")
  assert.notEqual(dirty(shared.root, "track/existing/log.md"), "", "the entry waits in the working tree")
})

// Fault 5 (#3460): an ignored log.md is not listed by `git status`, so it reads as clean, but `git add` on main refuses it.
// Desk must not hash-object-and-commit a file Git is told to ignore; it queues instead and leaves the file alone.
test("a log that .gitignore excludes is not committed, and the session does not archive over it", async () => {
  const shared = await fixture()
  await fs.writeFile(path.join(shared.root, ".gitignore"), "track/existing/log.md\n")
  git(shared.root, ["add", ".gitignore"])
  git(shared.root, ["commit", "-q", "-m", "ignore the log"])
  const logged = await update(shared.root, { log: "Desk note." })
  assert.notEqual(logged.committer, "this_session", "Desk did not commit a file Git is told to ignore")
  assert.notEqual(spawnSync("git", ["-C", shared.root, "cat-file", "-e", "HEAD:track/existing/log.md"], { encoding: "utf8" }).status, 0, "the ignored log never entered a commit")
})

// Fault 2 (#3460): a failed or timed-out ignore check is not evidence the log is safe to commit. With a new log Desk must not
// hash-object-and-commit it on no evidence; only a confirmed non-match (check-ignore exit 1) may allow the local commit.
test("a new log whose ignore check Git cannot answer is left queued, never force-committed", async () => {
  const shared = await fixture()
  const ignoreUnreadable = (cmd, args, opts) =>
    args.includes("check-ignore") ? { status: 128, stdout: "", stderr: "fatal: check-ignore failed" } : spawnSync(cmd, args, opts)
  const logged = await task_update({ deskRoot: shared.root, input: { track: "track", slug: "existing", log: "Desk note." }, schedulePush() {}, env: deferredEnv, spawnGit: ignoreUnreadable })
  assert.notEqual(logged.committer, "this_session", "an unanswerable ignore check is not permission to commit")
  assert.notEqual(dirty(shared.root, "track/existing/log.md"), "", "the entry waits in the working tree")
  assert.notEqual(spawnSync("git", ["-C", shared.root, "cat-file", "-e", "HEAD:track/existing/log.md"], { encoding: "utf8" }).status, 0, "nothing was force-committed")
})

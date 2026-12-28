// Branch coverage for the deferred-publication and no-remote paths of the no-push feature: the "next push" clause a card route
// drops under deferral, the scheduler env a deferred receipt forwards, the no-upstream receipt, and the null short-sha guard.
import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { promises as fs } from "node:fs"
import { spawnSync } from "node:child_process"
import { commitRoute } from "../../../../../plugins/desk/mcp/src/util/route-around.js"
import { deskPushReceipt } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { withPublicationMode } from "../../../../../plugins/desk/mcp/src/runtime/publication-mode.js"
import { task_create, task_archive, headSha } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { mkTempDeskRoot } from "./_helpers.js"
import { osEnv } from "../_os_env.js"

const DEFERRED = { ...process.env, DESK_PUBLICATION: "deferred" }
const PUBLISHING = { ...process.env, DESK_PUBLICATION: "" }
const git = (root, ...args) => {
  const r = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" })
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`)
  return r.stdout
}
function initGit(root) {
  for (const a of [["init", "-q"], ["config", "user.email", "t@example.com"], ["config", "user.name", "T"]]) git(root, ...a)
}

test("a card route built while publication is deferred drops the 'next push' clause from its read-back step", () => {
  // cardRoute is only reached when a capture is carried alongside the card and there is no capture id.
  const capture = { before: "a".repeat(40), branch: "main", expected: [] }
  const route = withPublicationMode(DEFERRED, () =>
    commitRoute({ root: "/tmp/does-not-exist", paths: ["t/s/log.md"], message: "task_update: t/s", card: "t/s", readback: "unknown", capture }))
  const step1 = route.steps[0].step
  assert.match(step1, /committed here/u, "the card read-back step is the one built")
  assert.doesNotMatch(step1, /Desk's next push/u, "a deferred route promises no push")
})

test("deskPushReceipt under deferred publication forwards the env to the scheduler and reports deferred", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  const calls = []
  const result = deskPushReceipt({ root, env: DEFERRED, schedulePush: (args) => { calls.push(args); return "deferred" } })
  assert.equal(result.desk_push, "deferred")
  assert.ok(calls[0] && "env" in calls[0], "the deferred env is handed to the scheduler")
})

test("deskPushReceipt on a branch with a remote but no upstream reports a blocked push", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  await fs.writeFile(path.join(root, "f.txt"), "x")
  git(root, "add", "f.txt")
  git(root, "commit", "-q", "-m", "c")
  git(root, "remote", "add", "origin", "https://example.invalid/x.git")
  const result = deskPushReceipt({ root, env: PUBLISHING, schedulePush: () => "pending" })
  assert.equal(result.desk_push, "blocked")
  assert.equal(result.desk_push_blocked, "no_upstream")
})

test("deskPushReceipt for a queued log on a desk with no remote says the log was written locally", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  await fs.writeFile(path.join(root, "f.txt"), "x")
  git(root, "add", "f.txt")
  git(root, "commit", "-q", "-m", "c")
  const result = deskPushReceipt({ root, env: PUBLISHING, schedulePush: () => "pending", logs: true })
  assert.equal(result.desk_push, "not_applicable")
  assert.match(result.desk_note, /wrote the log locally/iu)
})

test("deskPushReceipt with upstream config but no fetched refs does not report no_upstream", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  await fs.writeFile(path.join(root, "f.txt"), "x")
  git(root, "add", "f.txt")
  git(root, "commit", "-q", "-m", "c")
  git(root, "remote", "add", "origin", "https://example.invalid/x.git")
  const branch = spawnSync("git", ["-C", root, "symbolic-ref", "-q", "--short", "HEAD"], { encoding: "utf8" }).stdout.trim()
  git(root, "config", `branch.${branch}.remote`, "origin")
  git(root, "config", `branch.${branch}.merge`, `refs/heads/${branch}`)
  const result = deskPushReceipt({ root, env: PUBLISHING, schedulePush: () => "pending" })
  assert.notEqual(result.desk_push_blocked, "no_upstream", "a configured upstream is not reported as absent")
})

test("headSha shortens the commit it is given, not HEAD, and answers the full id when Git cannot shorten it", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  await fs.writeFile(path.join(root, "f.txt"), "x")
  git(root, "add", "f.txt")
  git(root, "commit", "-q", "-m", "c")
  const made = git(root, "rev-parse", "HEAD").trim()
  git(root, "commit", "-q", "--allow-empty", "-m", "another writer's commit")
  const short = headSha(root, spawnSync, made)
  assert.ok(short.length < made.length && made.startsWith(short), `${short} is the short id of ${made}`)
  for (const answer of [{ status: 128, stdout: "" }, { status: 0, stdout: "\n" }, { status: 0, stdout: 42 }, null]) {
    assert.equal(headSha(root, () => answer, made), made, JSON.stringify(answer))
  }
})

test("deskPushReceipt falls back to process.env when no env is passed", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  await fs.writeFile(path.join(root, "f.txt"), "x")
  git(root, "add", "f.txt")
  git(root, "commit", "-q", "-m", "c")
  // No env argument, so the default `env = process.env` parameter is exercised.
  const result = deskPushReceipt({ root, schedulePush: () => "pending", logs: true })
  assert.equal(result.desk_push, "not_applicable")
})

test("deskPushReceipt for an already-published write reports the published receipt", () => {
  const result = deskPushReceipt({ root: path.join("/", "nonexistent"), published: true, publishedNote: "Published." })
  assert.equal(result.desk_push, "published")
  assert.equal(result.desk_pushed, true)
})

for (const [label, answer] of [
  ["a nonzero exit", { status: 1, stdout: "", stderr: "" }],
  ["an empty string", { status: 0, stdout: "", stderr: "" }],
  ["a non-string value", { status: 0, stdout: 42, stderr: "" }],
  ["a null result", null],
]) {
  test(`task_create omits desk_commit when the short-sha read returns ${label}`, async () => {
    const root = await mkTempDeskRoot()
    initGit(root)
    await fs.mkdir(path.join(root, "t"), { recursive: true })
    await fs.writeFile(path.join(root, "t", "track.md"), "---\nschema_version: 1\ntitle: T\nstatus: active\n---\n\n## Tasks\n\n| Slug | State | Repos | Tracker link | Doing doc |\n|------|-------|-------|--------------|-----------|\n")
    git(root, "add", "-A")
    git(root, "commit", "-q", "-m", "fixture")
    // Answer only headSha's `rev-parse --short`; every other git call (including the real commit) runs normally.
    const spawnGit = (cmd, args, opts) =>
      (args.includes("rev-parse") && args.includes("--short")) ? answer : spawnSync(cmd, args, opts)
    const result = await task_create({ deskRoot: root, input: { track: "t", slug: "no-sha", title: "T", status: "processing", body: "b" }, spawnGit, schedulePush: () => "pending" })
    assert.equal(result.status, "created")
    assert.equal(result.commit, undefined, "the commit succeeded, so no commit-failure field is set")
    assert.equal(result.desk_commit, undefined, "no hash is reported when the short sha is unreadable")
  })
}

test("refilling an archived card's report link on a non-Git desk writes it without a commit receipt", async () => {
  // The card is already in _archive/ with a stale unavailable reason; on a desk with no Git the refill rewrites the reason but
  // commits nothing (publication.git === null), so no commit or desk_commit is reported.
  const root = await mkTempDeskRoot()
  const env = osEnv({ HOME: root, XDG_STATE_HOME: path.join(root, "state") })
  const dir = path.join(root, "trk", "_archive", "arch")
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(dir, "task.md"),
    "---\nschema_version: 1\ntitle: Archived work\nstatus: done\ncreated: 2020-01-01T00:00:00.000Z\nupdated: 2020-01-01T00:00:00.000Z\n" +
    "evidence:\n  kind: pr\n  ref: https://github.com/example-org/example-repo/pull/1\n  recorded_at: 2020-01-01T00:00:00.000Z\n" +
    "factory_report_unavailable: stale_placeholder\n---\n\nBody.\n")
  const result = await task_archive({ deskRoot: root, env, input: { track: "trk", slug: "arch" } })
  assert.equal(result.status, "already_archived")
  assert.equal(result.commit, undefined, "a non-Git desk reports no commit")
  assert.equal(result.desk_commit, undefined)
  // The refill recomputed the report answer (never the made-up stale reason) and rewrote the card, so the patch and the
  // git === null publish both ran; the stale reason is gone.
  const card = await fs.readFile(path.join(dir, "task.md"), "utf8")
  assert.doesNotMatch(card, /stale_placeholder/u, "the refill rewrote the card, proving it reached the non-Git publish")
})

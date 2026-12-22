import { test } from "node:test"
import assert from "node:assert/strict"
import { promises as fs } from "node:fs"
import path from "node:path"
import { mkTempRoot } from "../_temp_roots.js"
import { dispositionRecord, mergeTidyEvidence, acknowledgeTidyEvidence, encodeTidyReport, decodeTidyReport } from "../../../../../plugins/desk/mcp/src/runtime/workspace-evidence.js"
import { normalizeDeliveryEndpoint, inspectWorkspace, tidyGit, TIDY_GIT_TIMEOUT_MS } from "../../../../../plugins/desk/mcp/src/runtime/workspace-tidy.js"
import { readInspectionGit } from "../../../../../plugins/desk/mcp/src/runtime/git-inspection.js"
import { pathToFileURL } from "node:url"

async function resource() {
  const root = await mkTempRoot("desk-resource-claim-")
  const repository = path.join(root, "repo.git")
  await fs.mkdir(repository)
  return { repository, worktree: path.join(root, "worktree"), branch: "refs/heads/topic", owner: "task/attempt" }
}

test("R3 pending and legacy receipts persist, and stale or empty acknowledgements do not drain them", () => {
  const receipt = { repository: "/repo/.git", worktree: "/work/topic", branch: "refs/heads/topic", head: "abc", owner: "task/attempt" }
  const pending = dispositionRecord(receipt, "cleanup_pending")
  const initial = mergeTidyEvidence({}, {}, pending)
  assert.match(initial.left[0].reason, /cleanup pending/)
  assert.equal(mergeTidyEvidence(initial).resources[0].digest, pending.digest)
  const removed = dispositionRecord(receipt, "removed", true)
  const done = mergeTidyEvidence(initial, {}, removed)
  assert.equal(done.resources.length, 1)
  assert.equal(done.removed.length, 1)
  assert.equal(done.left.length, 0)
  assert.throws(() => acknowledgeTidyEvidence(done, { id: pending.id, digest: pending.digest, canonicalEvidence: "task.md" }), /changed/)
  assert.throws(() => acknowledgeTidyEvidence(done, { id: removed.id, digest: removed.digest, canonicalEvidence: "" }), /canonical/)
  assert.throws(() => acknowledgeTidyEvidence({}, { id: "missing", digest: "", canonicalEvidence: "task.md" }), /missing/)
  const ack = acknowledgeTidyEvidence(done, { id: removed.id, digest: removed.digest, canonicalEvidence: "task.md#resources" })
  assert.equal(ack.resources.length, 0)
  assert.equal(ack.acknowledgements[0].canonicalEvidence, "task.md#resources")
  assert.equal(acknowledgeTidyEvidence({ resources: [removed] }, { id: removed.id, digest: removed.digest, canonicalEvidence: "task.md" }).acknowledgements.length, 1)
  const legacy = { removed: [{ path: "/old/worktree" }], left: [{ path: "/old/branch", reason: "retained" }] }
  const first = mergeTidyEvidence(legacy)
  const second = mergeTidyEvidence(first)
  assert.deepEqual(second.removed, legacy.removed)
  assert.deepEqual(second.left, legacy.left)
  assert.deepEqual(mergeTidyEvidence().resources, [])
})

test("R3 acknowledging one resource never erases other unresolved observations", () => {
  const receipt = { repository: "/repo/.git", worktree: "/work/topic", branch: "refs/heads/topic", head: "abc", owner: "task" }
  const removed = dispositionRecord(receipt, "removed", true)
  const other = { path: "/work/other", reason: "unknown ownership" }
  const first = mergeTidyEvidence({}, { left: [other] }, removed)
  const repeated = mergeTidyEvidence(first, {})
  assert.deepEqual(repeated.left, [other])
  const ack = acknowledgeTidyEvidence(repeated, { id: removed.id, digest: removed.digest, canonicalEvidence: "task.md#resources" })
  assert.deepEqual(ack.left, [other])
  assert.equal(ack.resources.length, 1)
})

test("R7 endpoint normalization is exact, supports Git push spellings and excludes credential-bearing URLs", async () => {
  const r = await resource()
  assert.equal(await normalizeDeliveryEndpoint(r.repository, r.worktree), pathToFileURL(r.repository).href)
  assert.equal(await normalizeDeliveryEndpoint(pathToFileURL(r.repository).href, r.worktree), pathToFileURL(r.repository).href)
  assert.equal(await normalizeDeliveryEndpoint("./repo.git", path.dirname(r.repository)), pathToFileURL(r.repository).href)
  assert.equal(await normalizeDeliveryEndpoint("git@GitHub.com:owner/repo.git", r.worktree), "ssh://git@github.com/owner/repo.git")
  assert.equal(await normalizeDeliveryEndpoint("GitHub.com:owner/repo.git", r.worktree), "ssh://github.com/owner/repo.git")
  assert.equal(await normalizeDeliveryEndpoint("https://GitHub.com/owner/repo.git/", r.worktree), "https://github.com/owner/repo.git")
  for (const endpoint of ["", "bad endpoint", "http://host/repo", "https://token@host/repo", "ssh://user:password@host/repo", "https://host/repo?key=secret", "https://host/repo#fragment"]) {
    await assert.rejects(normalizeDeliveryEndpoint(endpoint, r.worktree), /endpoint/)
  }
})

test("R5 an already-cancelled Git inspection spawns no continuing process", async () => {
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(readInspectionGit(process.cwd(), ["status"], { signal: controller.signal }), /abort/i)
  const result = await inspectWorkspace({ deskRoot: process.cwd(), signal: controller.signal })
  assert.equal(result.complete, false)
  assert.match(result.issues[0], /budget/)
})

// A Git call that runs for a set time: an alias that sleeps in the shell.
const slowGit = (seconds) => ["-c", `alias.slow=!sleep ${seconds}`, "slow"]

test("a Git inspection that runs out of time says so, with the limit it was given", async () => {
  await assert.rejects(readInspectionGit(process.cwd(), slowGit(1), { timeoutMs: 100 }), /Git inspection timed out after 100 ms: git -c alias\.slow=!sleep 1 slow/u)
})

test("workspace tidy gives each Git call longer than the hooks' 2 s, so a loaded machine does not turn repairs into retained worktrees", async () => {
  assert.ok(TIDY_GIT_TIMEOUT_MS > 2000)
  const result = await tidyGit(process.cwd(), slowGit(2.5))
  assert.equal(result.ok, true, JSON.stringify(result))
})

test("F1-I01 stored canonical records reconstruct all unacknowledged projections without duplicate history", () => {
  const receipt = { repository: "/repo/.git", worktree: "/work/topic", branch: "refs/heads/topic", head: "abc", owner: "task" }
  const removed = dispositionRecord(receipt, "removed", false)
  const evidence = mergeTidyEvidence({}, { left: [{ path: "/other", reason: "unknown owner" }] }, removed)
  evidence.acknowledgements = [{ id: "already-accounted", canonicalEvidence: "task.md" }]
  evidence.root = "/desk"
  evidence.updated = "2026-09-26T00:00:00.000Z"
  evidence.line = "retained evidence"
  const bytes = encodeTidyReport(evidence)
  const stored = JSON.parse(bytes)
  assert.equal(Object.hasOwn(stored, "removed"), false)
  assert.equal(Object.hasOwn(stored, "left"), false)
  assert.equal(Object.hasOwn(stored, "acknowledgements"), false)
  const restored = decodeTidyReport(bytes)
  assert.deepEqual(restored.resources, evidence.resources)
  assert.deepEqual(restored.removed, evidence.removed)
  assert.deepEqual(restored.left, evidence.left)
  assert.equal(restored.root, "/desk")
  assert.equal(restored.line, "retained evidence")
  assert.deepEqual(restored.acknowledgements, [])
  const legacy = { resources: evidence.resources, removed: evidence.removed, left: evidence.left }
  assert.deepEqual(decodeTidyReport(JSON.stringify(legacy)), legacy)
})

test("F1-I01 writer and reader enforce the same exact byte boundary, including multibyte text", () => {
  const report = { resources: [], issues: [], root: "/desk", updated: "2026-09-26T00:00:00.000Z", line: "" }
  const overhead = Buffer.byteLength('{"format":"workspace-tidy-compact-v1","resources":[],"issues":[],"root":"/desk","updated":"2026-09-26T00:00:00.000Z","line":""}\n')
  report.line = "x".repeat(1_048_576 - overhead)
  const atLimit = encodeTidyReport(report)
  assert.equal(Buffer.byteLength(atLimit), 1_048_576)
  assert.equal(decodeTidyReport(atLimit).line, report.line)
  report.line += "x"
  assert.throws(() => encodeTidyReport(report), /capacity/)
  assert.throws(() => decodeTidyReport(`${atLimit} `), /capacity/)
  report.line = "\u20ac".repeat(400_000)
  assert.throws(() => encodeTidyReport(report), /capacity/)
  assert.throws(() => decodeTidyReport('{"format":"workspace-tidy-compact-v1","resources":null,"issues":[]}'), /invalid compact/)
  assert.throws(() => decodeTidyReport('{"format":"workspace-tidy-compact-v1","resources":[],"issues":null}'), /invalid compact/)
  assert.throws(() => encodeTidyReport({ resources: null, issues: [] }), /invalid compact/)
  assert.throws(() => encodeTidyReport({ resources: [], issues: null }), /invalid compact/)
})

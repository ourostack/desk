// Admission-refusal isolation: unit attribution/parsing, core PR/direct isolation,
// mixed/deletion/multi-refusal/fail-closed flows, concurrent edits, CLI and status (#2496).

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { promises as fs, readFileSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { spawnSync } from "node:child_process"
import { mkTempRoot } from "../_temp_roots.js"
import {
  attributeDeskPath,
  blockedPathsOf,
  blockingEntriesFor,
  formatBlockingSummary,
  hasStructuredAdmissionRefusal,
  owningTasksOf,
  parseAdmissionRefusal,
  summarizePushFailure,
} from "../../../../../plugins/desk/mcp/src/runtime/admission-isolation.js"
import { blockedWords, deliver, undeliveredCommits } from "../../../../../plugins/desk/mcp/src/runtime/deliver.js"
import {
  deskPushNote,
  readSyncStatus,
  runPushWorker,
  runSyncPushCli,
  updateSyncStatus,
} from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { desk_status } from "../../../../../plugins/desk/mcp/src/tools/status.js"
import { compactStatus } from "../../../../../plugins/desk/mcp/src/runtime/status-compact.js"
import { syncWorkspace } from "../../../../../plugins/desk/mcp/src/runtime/session-sync.js"
import { syncSummary } from "../../../../../plugins/desk/mcp/src/runtime/boot-text.js"
import {
  SYNC_PUSH_SCRIPT,
  bare,
  cliIo,
  commitFiles,
  git,
  instantClock,
  mkCrewFixture,
  prPublicationServer,
  readGuardLog,
} from "./_admission_isolation_helpers.js"

// 1. Unit tests: task attribution & strict refusal parsing boundary.
// ---------------------------------------------------------------------------

test("attributeDeskPath attributes Crew, solo and archived task paths truthfully and leaves non-task paths null", () => {
  assert.deepEqual(attributeDeskPath("desks/alice/tandem-design/headers-model/workbench.html"), {
    path: "desks/alice/tandem-design/headers-model/workbench.html",
    desk: "alice", track: "tandem-design", slug: "headers-model", task: "tandem-design/headers-model", archived: false,
  })
  assert.deepEqual(attributeDeskPath("desks/alice/tandem-design/headers-model/nested/deep.html").task, "tandem-design/headers-model")
  assert.deepEqual(attributeDeskPath("desks/alice/tandem-design/_archive/old-task/workbench.html"), {
    path: "desks/alice/tandem-design/_archive/old-task/workbench.html",
    desk: "alice", track: "tandem-design", slug: "old-task", task: "tandem-design/old-task", archived: true,
  })
  assert.deepEqual(attributeDeskPath("desks/alice/_archive/old-track/old-task/workbench.html").archived, true)
  assert.deepEqual(attributeDeskPath("desks/alice/_meta/config.json"), {
    path: "desks/alice/_meta/config.json", desk: "alice", track: null, slug: null, task: null, archived: false,
  })
  assert.deepEqual(attributeDeskPath("tandem-design/headers-model/workbench.html"), {
    path: "tandem-design/headers-model/workbench.html",
    desk: null, track: "tandem-design", slug: "headers-model", task: "tandem-design/headers-model", archived: false,
  })
  for (const nonTask of ["more.md", "tasks/ship.md", "notes/shared.md", "_shared/team.md", ".desk/publication.json"]) {
    assert.equal(attributeDeskPath(nonTask).task, null, nonTask)
  }
})

test("parseAdmissionRefusal strictly requires local authoritative guard markers and exact changed-path matches", () => {
  const changed = [
    "desks/alice/tandem-design/headers-model/workbench.html",
    "desks/alice/tandem-design/headers-model/task.md",
    "desks/bob/track-b/good-task/bundle.zip",
  ]
  // Authoritative local multiline `cit.context-guard.tree/1` refusal.
  const multi = [
    "cit.context-guard.tree/1",
    "publication-guard: admission: refs/heads/desk/publish/abc: context admission refused",
    "::error::desks/alice/tandem-design/headers-model/workbench.html: HTML not allowed",
    "::error::desks/bob/track-b/good-task/bundle.zip: archive not allowed",
  ].join("\n")
  const parsed = parseAdmissionRefusal(multi, changed)
  assert.equal(parsed.recognized, true)
  assert.equal(parsed.isolatable, true)
  assert.equal(parsed.protocol, "cit.context-guard.tree/1")
  assert.deepEqual(parsed.refusals, [
    { path: "desks/alice/tandem-design/headers-model/workbench.html", reason: "HTML not allowed" },
    { path: "desks/bob/track-b/good-task/bundle.zip", reason: "archive not allowed" },
  ])

  // Single-line `publication-guard: admission:` refusal (issue #2496 shape, untruncated).
  const single = "publication-guard: admission: refs/heads/desk/publish/abc: context admission refused ::error::desks/alice/tandem-design/headers-model/workbench.html: HTML not allowed"
  assert.equal(parseAdmissionRefusal(single, changed).refusals[0].path, "desks/alice/tandem-design/headers-model/workbench.html")

  // Truncated filename (`.htm` instead of `.html`) MUST NOT fuzzy-match `.html` — fails closed.
  const truncated = "publication-guard: admission: refs/heads/desk/publish/abc: context admission refused ::error::desks/alice/tandem-design/headers-model/workbench.htm"
  const truncResult = parseAdmissionRefusal(truncated, changed)
  assert.equal(truncResult.recognized, true)
  assert.equal(truncResult.isolatable, false)
  assert.equal(truncResult.unmatched.length, 1)

  // Remote-prefixed stderr, arbitrary annotations without guard marker, ruleset/auth/network errors MUST NOT be recognized.
  const rejectedInputs = [
    "remote: cit.context-guard.tree/1\nremote: ::error::desks/alice/tandem-design/headers-model/workbench.html: remote hook",
    "remote: ::error::desks/alice/tandem-design/headers-model/workbench.html: arbitrary remote stderr",
    "::error::desks/alice/tandem-design/headers-model/workbench.html: no admission marker",
    "cit.context-guard.tree/1\nremote: error: GH013: Repository rule violations found\n::error::desks/alice/tandem-design/headers-model/workbench.html: rules",
    "cit.context-guard.tree/1\nfatal: Authentication failed\n::error::desks/alice/tandem-design/headers-model/workbench.html: auth",
    "cit.context-guard.tree/1\n! [rejected] main -> main (fetch first)\n::error::desks/alice/tandem-design/headers-model/workbench.html: race",
  ]
  for (const stderr of rejectedInputs) {
    assert.equal(hasStructuredAdmissionRefusal(stderr), false, stderr)
    assert.equal(parseAdmissionRefusal(stderr, changed).isolatable, false, stderr)
  }

  // summarizePushFailure preserves full `.html` path past 200 chars and redacts tokens.
  const longLine = `publication-guard: admission: refs/heads/desk/publish/${"a".repeat(40)} ${"x".repeat(120)}: context admission refused ::error::desks/alice/tandem-design/headers-model/workbench.html: ghp_abcdefghijklmnopqrstuvwxyz0123456789`
  const summarized = summarizePushFailure(longLine)
  assert.match(summarized, /workbench\.html/u)
  assert.doesNotMatch(summarized, /ghp_abcdefghijklmnopqrstuvwxyz0123456789/u)

  // Form A (`::error file=<path>::<reason>`), property unescaping, non-matching file, missing file prop,
  // duplicate path joining multiple reasons, non-string/empty inputs, and >1000 char overflow cap.
  assert.equal(attributeDeskPath("desks/_meta/foo.md").desk, null)
  assert.equal(attributeDeskPath("desks/alice").task, null)
  assert.deepEqual(blockingEntriesFor(null), [])
  assert.deepEqual(blockingEntriesFor({ blocking: [{ path: "desks/alice/tandem-design/_archive/old/a.html" }] }), [
    { path: "desks/alice/tandem-design/_archive/old/a.html", task: "tandem-design/old", desk: "alice", archived: true },
  ])
  assert.deepEqual(blockingEntriesFor({ paths: ["desks/alice/tandem-design/_archive/old/a.html"] }), [
    { path: "desks/alice/tandem-design/_archive/old/a.html", task: "tandem-design/old", desk: "alice", archived: true },
  ])
  assert.deepEqual(blockingEntriesFor({ blocking: [
    { path: "solo/task/a.html", reason: "HTML" }, { path: "solo/task/b.html" }, { path: "solo/task/a.html", reason: "too big" }, { path: "solo/task/a.html", reason: "HTML" },
  ] }), [{ path: "solo/task/a.html", task: "solo/task", reason: "HTML; too big" }, { path: "solo/task/b.html", task: "solo/task" }], "each path once, with its reasons")
  assert.match(blockedWords("admission_blocked", [], [{ path: "solo/task/a.html", reason: "HTML" }, { path: "solo/task/a.html", reason: "too big" }]), /: solo\/task\/a\.html: HTML; too big$/u)
  assert.equal(blockingEntriesFor({ paths: Array(85).fill("solo/task/a.html") }).length, 1)
  assert.deepEqual(blockedPathsOf({ blocking: [{ path: "solo/task/a.html", reason: "HTML" }], paths: ["solo/task/a.html", "state.json"] }), [
    { path: "solo/task/a.html", task: "solo/task", reason: "HTML" }, { path: "state.json", task: null },
  ], "a conflict beside withheld work is named too")
  assert.deepEqual(blockingEntriesFor({ paths: ["solo-track/solo-task/a.html"] }), [
    { path: "solo-track/solo-task/a.html", task: "solo-track/solo-task" },
  ])

  const formA = [
    "cit.context-guard.tree/1",
    "::error file=desks/alice/tandem-design/headers-model/workbench.html,line=1::rule 1",
    "::error file=desks/alice/tandem-design/headers-model/workbench.html::rule 2",
    "::error file=desks/alice/tandem-design/headers-model/workbench.html::rule 2",
    "::error file=unmatched/file%3A1%2C2%25.html::not changed",
    "::error line=1::no file property",
    "::error::   ",
    "::error::desks/bob/track-b/good-task/bundle.zip",
    "::error::desks/bob/track-b/good-task/bundle.zip: second reason",
  ].join("\n")
  const parsedA = parseAdmissionRefusal(formA, changed)
  assert.equal(parsedA.isolatable, true)
  assert.deepEqual(parsedA.refusals, [
    { path: "desks/alice/tandem-design/headers-model/workbench.html", reason: "rule 1; rule 2" },
    { path: "desks/bob/track-b/good-task/bundle.zip", reason: "second reason" },
  ])
  assert.equal(parsedA.unmatched.length, 2)
  assert.equal(hasStructuredAdmissionRefusal(""), false)
  assert.equal(parseAdmissionRefusal("", changed).recognized, false)
  assert.equal(summarizePushFailure("  \n  "), "")
  assert.equal(summarizePushFailure("cit.context-guard.tree/1\nplain line without error marker"), "cit.context-guard.tree/1")
  const manyLines = [
    "cit.context-guard.tree/1",
    ...Array.from({ length: 16 }, (_, i) => `::error::desks/alice/long-track-name/long-task-name-${i}/workbench-artifact-${i}.html: disallowed html artifact`),
  ].join("\n")
  assert.match(summarizePushFailure(manyLines), /\+\d+ more refusal\(s\)$/u)
  assert.match(formatBlockingSummary([{ path: "desks/alice/track/_archive/t/a.html", task: "track/t", desk: "alice", archived: true }], { includeReason: true }), /\(archived\)/u)
  assert.equal(formatBlockingSummary([{ path: "solo/task/a.html", task: "solo/task" }]), "solo/task/a.html (task solo/task)")
  assert.equal(blockingEntriesFor({ blocking: [{ path: "desks/alice/track/t/a.html", archived: true }] })[0].archived, true)
  assert.deepEqual(blockingEntriesFor({ blocking: [{ path: "solo/task/a.html" }] }), [{ path: "solo/task/a.html", task: "solo/task" }])
  assert.deepEqual(owningTasksOf([{ path: "solo/task/a.html", task: "solo/task" }, { path: "solo/task/b.html", task: "solo/task" }]), ["solo/task"])
})

// ---------------------------------------------------------------------------
// 2. Unrelated allowed changes publish while offending commit stays local.
// ---------------------------------------------------------------------------

for (const prPolicy of [true, false]) {
  test(`unrelated allowed changes publish while refused path stays withheld locally (${prPolicy ? "PR policy" : "direct push"})`, async () => {
    const shared = await mkCrewFixture({ prPolicy })
    const badSha = await commitFiles(shared.desk, {
      "desks/alice/tandem-design/headers-model/workbench.html": "<html>synthetic-v1</html>\n",
    }, "alice: add synthetic html")
    const goodSha = await commitFiles(shared.desk, {
      "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- seed\n- bob update\n",
    }, "bob: update card")
    const localHeadBefore = git(shared.desk, ["rev-parse", "HEAD"]).trim()

    const server = prPolicy ? prPublicationServer(shared) : null
    const worker = await runPushWorker({
      root: shared.desk, env: process.env, clock: instantClock, debounceMs: 0,
      ...(server ? { spawnGit: server.spawnGit, publicationClock: server.clock } : {}),
      fileProblem: () => assert.fail("admission refusal is not a Desk defect"),
    })

    assert.equal(worker.result, "blocked")
    assert.equal(worker.reason, prPolicy ? "publication_blocked" : "admission_blocked")
    assert.equal(worker.unpushed, 1)

    // Admissible update landed on origin/main; refused file did not.
    assert.match(bare(shared.origin, ["show", "main:desks/bob/track-b/good-task/task.md"]), /bob update/u)
    const refusedOnOrigin = spawnSync("git", [`--git-dir=${shared.origin}`, "cat-file", "-e", "main:desks/alice/tandem-design/headers-model/workbench.html"])
    assert.notEqual(refusedOnOrigin.status, 0, "refused path never reached origin/main")
    // The commit Desk made to leave it out is by the person saving, so a remote that checks committer emails takes it.
    assert.deepEqual([...new Set(bare(shared.origin, ["log", "--format=%an %ae %cn %ce", "main"]).trim().split("\n"))], ["Test test@example.com Test test@example.com"])

    // Exact original local commits & local bytes preserved untouched.
    assert.equal(git(shared.desk, ["rev-parse", "HEAD"]).trim(), localHeadBefore)
    assert.equal(readFileSync(path.join(shared.desk, "desks/alice/tandem-design/headers-model/workbench.html"), "utf8"), "<html>synthetic-v1</html>\n")

    // Withheld commit is NEVER marked delivered; allowed commit IS delivered.
    const status = readSyncStatus({ root: shared.desk, env: process.env })
    assert.equal(status.blocked, true)
    assert.equal(status.partial_delivery, true)
    assert.ok(status.delivered.includes(goodSha))
    assert.ok(!status.delivered.includes(badSha))
    assert.deepEqual(status.paths, ["desks/alice/tandem-design/headers-model/workbench.html"])
    assert.equal(status.blocking[0].task, "tandem-design/headers-model")
    assert.equal(status.blocking[0].desk, "alice")

    // Authoritative guard actually ran on BOTH the full refused candidate AND the isolated candidate.
    const guardRuns = readGuardLog(shared.logFile)
    assert.ok(guardRuns.length >= 2, `expected authoritative guard to validate both full and isolated candidates; got ${guardRuns.length}`)
    assert.notEqual(guardRuns[0].localSha, guardRuns.at(-1).localSha)
  })
}

// ---------------------------------------------------------------------------
// 3. Mixed commit (offending + allowed in ONE commit), dependent edit, restart
//    idempotence, withheld edit, track move, and rename / deletion repair.
// ---------------------------------------------------------------------------

test("mixed commit publishes allowed files, survives restart/retry, tracks withheld edits and track move, and clears on rename repair", async () => {
  const shared = await mkCrewFixture({ prPolicy: true, guardFormat: "singleline" })
  const server = prPublicationServer(shared)
  const runWorker = () => runPushWorker({
    root: shared.desk, env: process.env, clock: instantClock, debounceMs: 0,
    spawnGit: server.spawnGit, publicationClock: server.clock,
    fileProblem: () => assert.fail("not a Desk defect"),
  })

  // Commit 1: mixed commit with 1 refused file + 3 allowed files.
  const mixedSha = await commitFiles(shared.desk, {
    "desks/alice/tandem-design/headers-model/workbench.html": "<html>v1</html>\n",
    "desks/alice/tandem-design/headers-model/task.md": "---\ntitle: Headers\nstatus: doing\n---\n\n- v1\n",
    "desks/alice/tandem-design/headers-model/notes.md": "notes v1\n",
    "desks/alice/tandem-design/headers-model/log.md": "## entry 1\n",
  }, "alice: mixed commit with workbench + card files")

  // Commit 2: dependent edit on allowed file created in Commit 1.
  const followUpSha = await commitFiles(shared.desk, {
    "desks/alice/tandem-design/headers-model/task.md": "---\ntitle: Headers\nstatus: doing\n---\n\n- v1\n- v2\n",
  }, "alice: update headers task")

  // Commit 3: unrelated allowed card update.
  const unrelatedSha = await commitFiles(shared.desk, {
    "desks/alice/desk-plugin/other-task/task.md": "---\ntitle: Other\nstatus: doing\n---\n\n- seed\n- unrelated\n",
  }, "alice: update other task")

  // Run 1: partial delivery lands all allowed files while withholding workbench.html and keeping mixedSha undelivered.
  const run1 = await runWorker()
  assert.equal(run1.result, "blocked")
  assert.equal(run1.unpushed, 1)
  assert.equal(server.merges.length, 1)
  assert.match(bare(shared.origin, ["show", "main:desks/alice/tandem-design/headers-model/task.md"]), /- v2/u)
  assert.equal(bare(shared.origin, ["show", "main:desks/alice/tandem-design/headers-model/notes.md"]), "notes v1\n")
  assert.equal(bare(shared.origin, ["show", "main:desks/alice/tandem-design/headers-model/log.md"]), "## entry 1\n")
  assert.match(bare(shared.origin, ["show", "main:desks/alice/desk-plugin/other-task/task.md"]), /- unrelated/u)
  const st1 = readSyncStatus({ root: shared.desk, env: process.env })
  assert.equal(st1.partial_delivery, true)
  assert.ok(!st1.delivered.includes(mixedSha), "mixed commit is NEVER marked delivered")
  assert.ok(st1.delivered.includes(followUpSha) && st1.delivered.includes(unrelatedSha))

  // Run 2 (restart/retry with NO new commits): idempotent — no duplicate PR/merge, no conflict, stays partial+blocked.
  const mergesBeforeRetry = server.merges.length
  const run2 = await runWorker()
  assert.equal(run2.result, "blocked")
  assert.equal(run2.unpushed, 1)
  assert.equal(server.merges.length, mergesBeforeRetry, "retry with no new commits creates no duplicate PR or merge")
  const st2 = readSyncStatus({ root: shared.desk, env: process.env })
  assert.equal(st2.blocked, true)
  assert.equal(st2.partial_delivery, true, "partial_delivery survives retry/restart")
  assert.deepEqual(st2.paths, ["desks/alice/tandem-design/headers-model/workbench.html"])

  // Commit 4: subsequent edit to the withheld file itself (`v1 -> v2`).
  const editRefusedSha = await commitFiles(shared.desk, {
    "desks/alice/tandem-design/headers-model/workbench.html": "<html>v2-kept-edit</html>\n",
  }, "alice: edit withheld html")
  const run3 = await runWorker()
  assert.equal(run3.result, "blocked")
  assert.equal(run3.unpushed, 2, "both mixedSha and editRefusedSha remain unpushed")
  assert.equal(server.merges.length, mergesBeforeRetry)
  assert.equal(readFileSync(path.join(shared.desk, "desks/alice/tandem-design/headers-model/workbench.html"), "utf8"), "<html>v2-kept-edit</html>\n")

  // Commit 5: track move re-adding the refused prototype at a new track alongside the allowed card files.
  await fs.mkdir(path.join(shared.desk, "desks/alice/moved-track"), { recursive: true })
  git(shared.desk, ["mv", "desks/alice/tandem-design/headers-model", "desks/alice/moved-track/headers-model"])
  git(shared.desk, ["commit", "-q", "-m", "alice: move task to moved-track"])
  const moveSha = git(shared.desk, ["rev-parse", "HEAD"]).trim()

  const run4 = await runWorker()
  assert.equal(run4.result, "blocked")
  assert.equal(server.merges.length, mergesBeforeRetry + 1, "allowed files from the track move published")
  assert.match(bare(shared.origin, ["show", "main:desks/alice/moved-track/headers-model/task.md"]), /- v2/u)
  assert.notEqual(spawnSync("git", [`--git-dir=${shared.origin}`, "cat-file", "-e", "main:desks/alice/tandem-design/headers-model/task.md"]).status, 0)
  assert.notEqual(spawnSync("git", [`--git-dir=${shared.origin}`, "cat-file", "-e", "main:desks/alice/moved-track/headers-model/workbench.html"]).status, 0)
  const st4 = readSyncStatus({ root: shared.desk, env: process.env })
  assert.deepEqual(st4.paths, ["desks/alice/moved-track/headers-model/workbench.html"])
  assert.equal(st4.blocking[0].task, "moved-track/headers-model")
  assert.ok(!st4.delivered.includes(moveSha) && !st4.delivered.includes(editRefusedSha) && !st4.delivered.includes(mixedSha))

  // Commit 6: rename repair (`.html` -> `.md`) clears quarantine and publishes exact `v2-kept-edit` bytes!
  git(shared.desk, ["mv", "desks/alice/moved-track/headers-model/workbench.html", "desks/alice/moved-track/headers-model/workbench.md"])
  git(shared.desk, ["commit", "-q", "-m", "alice: rename workbench to markdown"])

  const run5 = await runWorker()
  assert.equal(run5.result, "ok", JSON.stringify(run5))
  assert.equal(bare(shared.origin, ["show", "main:desks/alice/moved-track/headers-model/workbench.md"]), "<html>v2-kept-edit</html>\n")
  const st5 = readSyncStatus({ root: shared.desk, env: process.env })
  assert.equal(st5.blocked, false)
  assert.equal(st5.partial_delivery, false)
  assert.equal(st5.quarantine, null)
  assert.equal(st5.unpushed, 0)
  assert.deepEqual(undeliveredCommits({ root: shared.desk, delivered: st5.delivered }), [])
})

test("deletion repair clears quarantine cleanly when all allowed changes already landed", async () => {
  const shared = await mkCrewFixture({ prPolicy: true })
  const server = prPublicationServer(shared)
  const runWorker = () => runPushWorker({
    root: shared.desk, env: process.env, clock: instantClock, debounceMs: 0,
    spawnGit: server.spawnGit, publicationClock: server.clock, fileProblem() {},
  })

  await commitFiles(shared.desk, {
    "desks/alice/tandem-design/headers-model/workbench.html": "<html>temp</html>\n",
    "desks/alice/tandem-design/headers-model/task.md": "---\ntitle: Headers\nstatus: doing\n---\n\n- saved\n",
  }, "mixed add")
  assert.equal((await runWorker()).result, "blocked")
  const mergesAfterPartial = server.merges.length

  // Delete the offending path locally.
  await commitFiles(shared.desk, {
    "desks/alice/tandem-design/headers-model/workbench.html": null,
  }, "remove offending html")

  const cleared = await runWorker()
  assert.equal(cleared.result, "ok", JSON.stringify(cleared))
  assert.equal(server.merges.length, mergesAfterPartial, "no redundant PR needed when origin already matches repaired tree")
  const status = readSyncStatus({ root: shared.desk, env: process.env })
  assert.equal(status.blocked, false)
  assert.equal(status.partial_delivery, false)
  assert.equal(status.quarantine, null)
  assert.equal(status.unpushed, 0)
  assert.match(bare(shared.origin, ["show", "main:desks/alice/tandem-design/headers-model/task.md"]), /- saved/u)
})

// ---------------------------------------------------------------------------
// 4. Multiple refused paths, pinned-file deletion restored to onto, sequential
//    revalidation exposure, and unseparable global refusal (fail closed).
// ---------------------------------------------------------------------------

test("multiple refused paths and deleted pinned allowlisted file are isolated iteratively and revalidated against unchanged guard", async () => {
  const shared = await mkCrewFixture({ prPolicy: true, pinned: true })
  // Guard reveals `.zip` / forbidden content ONLY AFTER `.html` is stripped (testing iterative revalidation).
  shared.setGuardConfig({ requirePinned: true, sequentialReveal: true })
  const server = prPublicationServer(shared)

  await commitFiles(shared.desk, {
    "_meta/pinned-allowlist.txt": null,
    "desks/alice/track-a/task-1/workbench.html": "<html>bad</html>\n",
    "desks/alice/track-a/task-2/payload.zip": "fake-zip\n",
    "desks/alice/track-a/task-3/secret.md": "contains FORBIDDEN_CONTENT_MARKER\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- seed\n- survives\n",
  }, "mixed commit with pinned delete + multiple refused files + allowed update")

  const worker = await runPushWorker({
    root: shared.desk, env: process.env, clock: instantClock, debounceMs: 0,
    spawnGit: server.spawnGit, publicationClock: server.clock, fileProblem() {},
  })

  assert.equal(worker.result, "blocked")
  assert.equal(server.merges.length, 1)
  assert.match(bare(shared.origin, ["show", "main:desks/bob/track-b/good-task/task.md"]), /- survives/u)
  assert.equal(bare(shared.origin, ["show", "main:_meta/pinned-allowlist.txt"]), "pinned-v1\n", "deleted pinned allowlisted file was restored to onto's exact bytes")
  for (const withheld of [
    "desks/alice/track-a/task-1/workbench.html",
    "desks/alice/track-a/task-2/payload.zip",
    "desks/alice/track-a/task-3/secret.md",
  ]) {
    assert.notEqual(spawnSync("git", [`--git-dir=${shared.origin}`, "cat-file", "-e", `main:${withheld}`]).status, 0, `${withheld} must stay off origin`)
  }
  const status = readSyncStatus({ root: shared.desk, env: process.env })
  assert.equal(status.partial_delivery, true)
  assert.deepEqual([...status.paths].sort(), [
    "_meta/pinned-allowlist.txt",
    "desks/alice/track-a/task-1/workbench.html",
    "desks/alice/track-a/task-2/payload.zip",
    "desks/alice/track-a/task-3/secret.md",
  ])
  // Guard ran at least 3 times: full (html+pinned), round 1 (zip+secret revealed), round 2 (clean isolated candidate).
  assert.ok(readGuardLog(shared.logFile).length >= 3)

  // With 0 new commits, if policy relaxes to allow `.zip` while still refusing `.html`, retry delivers `.zip` cleanly!
  const relaxed = await mkCrewFixture({ prPolicy: false })
  await commitFiles(relaxed.desk, {
    "desks/alice/track-a/task-1/workbench.html": "<html>bad</html>\n",
    "desks/alice/track-a/task-2/payload.zip": "fake-zip\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- ok\n",
  }, "two refused + one allowed")
  assert.equal((await runPushWorker({ root: relaxed.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })).result, "blocked")
  // Replace guard with one that only refuses `.html` (allowing `.zip` now) and retry with 0 new commits.
  const relaxGuard = path.join(path.dirname(relaxed.logFile), "relax-guard.cjs")
  await fs.writeFile(relaxGuard, `const { execFileSync } = require("node:child_process")
;(async () => {
let raw = ""
for await (const chunk of process.stdin) raw += chunk
for (const line of raw.trim().split(/\\r?\\n/u).filter(Boolean)) {
  const [, sha] = line.split(/\\s+/u)
  const bad = execFileSync("git", ["ls-tree", "-r", "--name-only", "-z", sha], { encoding: "utf8" }).split("\\0").filter((f) => f.endsWith(".html"))
  if (bad.length > 0) {
    process.stderr.write("cit.context-guard.tree/1\\n::error::" + bad[0] + ": disallowed html\\n")
    process.exit(1)
  }
}
})().catch((err) => { process.stderr.write(String(err) + "\\n"); process.exit(2) })
`)
  await fs.writeFile(path.join(relaxed.desk, ".git", "hooks", "pre-push"), `#!/bin/sh\nNODE_OPTIONS= exec "${process.execPath.replace(/\\/gu, "/")}" "${relaxGuard.replace(/\\/gu, "/")}"\n`, { mode: 0o755 })
  assert.equal((await runPushWorker({ root: relaxed.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })).result, "blocked")
  assert.equal(bare(relaxed.origin, ["show", "main:desks/alice/track-a/task-2/payload.zip"]), "fake-zip\n")
  assert.deepEqual(readSyncStatus({ root: relaxed.desk, env: process.env }).paths, ["desks/alice/track-a/task-1/workbench.html"])
})

test("unseparable refusal exposed on revalidation, guard crash, truncated path, and unstructured prose all fail closed", async () => {
  for (const mode of ["globalFailWhenNoHtml", "crash", "truncatedPath", "unstructuredProse"]) {
    const shared = await mkCrewFixture({ prPolicy: true })
    shared.setGuardConfig({ [mode]: true })
    const server = prPublicationServer(shared)
    const originBefore = bare(shared.origin, ["rev-parse", "main"]).trim()

    await commitFiles(shared.desk, {
      "desks/alice/tandem-design/headers-model/workbench.html": "<html>bad</html>\n",
      "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- seed\n- must-not-bypass\n",
    }, `test fail closed: ${mode}`)

    const worker = await runPushWorker({
      root: shared.desk, env: process.env, clock: instantClock, debounceMs: 0,
      spawnGit: server.spawnGit, publicationClock: server.clock, fileProblem() {},
    })

    assert.equal(worker.result, "blocked", mode)
    assert.equal(server.merges.length, 0, `${mode}: nothing published on unseparable/unknown guard failure`)
    assert.equal(bare(shared.origin, ["rev-parse", "main"]).trim(), originBefore, mode)
    const status = readSyncStatus({ root: shared.desk, env: process.env })
    assert.equal(status.blocked, true, mode)
    assert.equal(status.partial_delivery, false, mode)
  }
})

// ---------------------------------------------------------------------------
// 5. Concurrency: upstream changes on delivered allowed path AND on quarantined
//    path never get clobbered; mid-push local commits are not dropped.
// ---------------------------------------------------------------------------

test("concurrent upstream edits to delivered allowed files and quarantined files are never clobbered", async () => {
  const shared = await mkCrewFixture({ prPolicy: true })
  const server = prPublicationServer(shared)
  const runWorker = () => runPushWorker({
    root: shared.desk, env: process.env, clock: instantClock, debounceMs: 0,
    spawnGit: server.spawnGit, publicationClock: server.clock, fileProblem() {},
  })

  // Seed a tracked file that will later be modified locally to disallowed content.
  await commitFiles(shared.elsewhere, {
    "desks/alice/tandem-design/headers-model/config.txt": "allowed-v0\n",
  }, "seed config.txt")
  git(shared.elsewhere, ["push", "-q", "origin", "main"])
  git(shared.desk, ["pull", "-q", "--ff-only"])

  // Mixed local commit modifies config.txt to forbidden content + adds allowed task.md.
  await commitFiles(shared.desk, {
    "desks/alice/tandem-design/headers-model/config.txt": "FORBIDDEN_CONTENT_MARKER\n",
    "desks/alice/tandem-design/headers-model/task.md": "---\ntitle: Headers\nstatus: doing\n---\n\n- v1\n",
  }, "mixed commit modifying config.txt")
  assert.equal((await runWorker()).result, "blocked")
  assert.equal(bare(shared.origin, ["show", "main:desks/alice/tandem-design/headers-model/config.txt"]), "allowed-v0\n")

  // Meanwhile another writer advances BOTH task.md (already delivered!) AND config.txt (quarantined!) on origin/main.
  git(shared.elsewhere, ["pull", "-q", "--ff-only"])
  await commitFiles(shared.elsewhere, {
    "desks/alice/tandem-design/headers-model/task.md": "---\ntitle: Headers\nstatus: doing\n---\n\n- v1\n- remote-v2\n",
    "desks/alice/tandem-design/headers-model/config.txt": "allowed-remote-v2\n",
  }, "elsewhere: advance both files")
  git(shared.elsewhere, ["push", "-q", "origin", "main"])

  // Even if the guard now allows everything, our local quarantined edit MUST NOT silently overwrite remote's `allowed-remote-v2`!
  shared.setGuardConfig({ allowAll: true })
  await commitFiles(shared.desk, {
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- seed\n- bob-v2\n",
  }, "bob: new update")

  const run2 = await runWorker()
  assert.equal(run2.result, "blocked")
  assert.equal(run2.reason, "conflict")
  assert.equal(bare(shared.origin, ["show", "main:desks/alice/tandem-design/headers-model/config.txt"]), "allowed-remote-v2\n", "remote edit to quarantined path is preserved")
  assert.match(bare(shared.origin, ["show", "main:desks/alice/tandem-design/headers-model/task.md"]), /- remote-v2/u, "remote edit to previously delivered allowed path is preserved")
  assert.match(bare(shared.origin, ["show", "main:desks/bob/track-b/good-task/task.md"]), /- bob-v2/u, "unrelated update still landed")
})

test("a local commit arriving mid-push during partial delivery is also delivered in the same worker run", async () => {
  const shared = await mkCrewFixture({ prPolicy: false })
  await commitFiles(shared.desk, {
    "desks/alice/tandem-design/headers-model/workbench.html": "<html>bad</html>\n",
    "desks/alice/tandem-design/headers-model/task.md": "---\ntitle: Headers\nstatus: doing\n---\n\n- first\n",
  }, "first mixed commit")

  let injected = false
  const spawnGit = (cmd, args, opts) => {
    const res = spawnSync(cmd, args, opts)
    if (!injected && cmd === "git" && args.includes("push") && res.status === 0) {
      injected = true
      writeFileSync(path.join(shared.desk, "desks/bob/track-b/good-task/task.md"), "---\ntitle: Good\nstatus: doing\n---\n\n- arrived-mid-push\n")
      git(shared.desk, ["add", "--", "desks/bob/track-b/good-task/task.md"])
      git(shared.desk, ["commit", "-q", "-m", "mid-push commit", "--", "desks/bob/track-b/good-task/task.md"])
    }
    return res
  }

  const worker = await runPushWorker({ root: shared.desk, env: process.env, clock: instantClock, debounceMs: 0, spawnGit, fileProblem() {} })
  assert.equal(worker.result, "blocked")
  assert.equal(injected, true)
  assert.match(bare(shared.origin, ["show", "main:desks/bob/track-b/good-task/task.md"]), /- arrived-mid-push/u)
  assert.equal(worker.unpushed, 1, "only the mixed commit stays unpushed")
})

// ---------------------------------------------------------------------------
// 6. Truthful `sync-push.js` CLI output (never silent), `desk_status` full +
//    compact, write replies (`deskPushNote`), and boot `syncSummary`.
// ---------------------------------------------------------------------------

test("sync-push.js reports what it actually did on ok, busy, skipped, test_isolation_refused and partial/full blocked", async () => {
  const shared = await mkCrewFixture({ prPolicy: false })
  await commitFiles(shared.desk, {
    "desks/alice/tandem-design/headers-model/workbench.html": "<html>bad</html>\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- delivered-via-cli\n",
  }, "mixed commit for cli proof")

  // 1. Real subprocess run of `sync-push.js`: partial delivery + blocked exits 1 and names path + owning task.
  const partialProc = spawnSync(process.execPath, [SYNC_PUSH_SCRIPT, "--root", shared.desk, "--debounce-ms", "0"], {
    encoding: "utf8", env: process.env,
  })
  assert.equal(partialProc.status, 1, `stderr: ${partialProc.stderr}`)
  assert.match(partialProc.stderr, /partially delivered/iu)
  assert.match(partialProc.stderr, /desks\/alice\/tandem-design\/headers-model\/workbench\.html/u)
  assert.match(partialProc.stderr, /tandem-design\/headers-model/u)
  assert.match(partialProc.stderr, /desk alice/u)

  // 2. `skipped` (no remote) prints why it skipped (never silent!).
  const plain = await mkTempRoot("desk-iso-plain-")
  const skippedProc = spawnSync(process.execPath, [SYNC_PUSH_SCRIPT, "--root", plain, "--debounce-ms", "0"], {
    encoding: "utf8", env: process.env,
  })
  assert.equal(skippedProc.status, 0)
  assert.match(skippedProc.stdout, /sync-push\.js: skipped:.*no remote or upstream/iu)

  // 3. Delete offending file -> `ok` prints reconciled/cleared (never silent!), then second `ok` prints nothing to push.
  await commitFiles(shared.desk, { "desks/alice/tandem-design/headers-model/workbench.html": null }, "repair by delete")
  const okProc = spawnSync(process.execPath, [SYNC_PUSH_SCRIPT, "--root", shared.desk, "--debounce-ms", "0"], {
    encoding: "utf8", env: process.env,
  })
  assert.equal(okProc.status, 0, okProc.stderr)
  assert.match(okProc.stdout, /sync-push\.js: ok:/u)

  const idleProc = spawnSync(process.execPath, [SYNC_PUSH_SCRIPT, "--root", shared.desk, "--debounce-ms", "0"], {
    encoding: "utf8", env: process.env,
  })
  assert.equal(idleProc.status, 0)
  assert.match(idleProc.stdout, /sync-push\.js: ok: nothing to push/u)

  // 5. `upstream_gone` and `test_isolation_refused` through `runSyncPushCli` also print truthful lines.
  for (const [outcome, pattern] of [
    [{ result: "skipped", reason: "upstream_gone" }, /sync-push\.js: skipped: upstream branch disappeared/u],
    [{ result: "test_isolation_refused" }, /sync-push\.js: skipped: test isolation guard refused/u],
  ]) {
    const { out, io } = cliIo()
    assert.equal(await runSyncPushCli({ argv: ["--root", "/made-up/workspace"], env: {}, io, runWorker: async () => outcome }), 0)
    assert.match(out.stdout, pattern)
  }
})

test("desk_status (full and compact), deskPushNote, and boot syncSummary name blocking paths, owning tasks, and partial delivery", async () => {
  const shared = await mkCrewFixture({ prPolicy: false })
  await commitFiles(shared.desk, {
    "desks/alice/tandem-design/headers-model/workbench.html": "<html>bad</html>\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- ok\n",
  }, "mixed commit for status proof")
  assert.equal((await runPushWorker({ root: shared.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })).result, "blocked")

  // Full desk_status payload
  const full = await desk_status({ deskRoot: shared.desk, env: process.env })
  assert.equal(full.sync.blocked, true)
  assert.equal(full.sync.partial_delivery, true)
  assert.deepEqual(full.sync.paths, ["desks/alice/tandem-design/headers-model/workbench.html"])
  assert.equal(full.sync.blocking.length, 1)
  assert.equal(full.sync.blocking[0].path, "desks/alice/tandem-design/headers-model/workbench.html")
  assert.equal(full.sync.blocking[0].task, "tandem-design/headers-model")
  assert.equal(full.sync.blocking[0].desk, "alice")
  assert.match(full.sync.blocking[0].reason, /HTML/u)

  // Compact desk_status payload (default MCP response)
  const compact = compactStatus({ ...full, state: "ready", admission: { summary: "ok", blockers: [] } })
  assert.match(compact.sync, /push partially delivered, blocked/u)
  assert.match(compact.sync, /desks\/alice\/tandem-design\/headers-model\/workbench\.html/u)
  assert.match(compact.sync, /task tandem-design\/headers-model, desk alice/u)
  assert.match(compact.notes[0], /partially delivered and blocked/u)
  assert.match(compact.notes[0], /desks\/alice\/tandem-design\/headers-model\/workbench\.html/u)
  assert.equal(compact.sync_blocking[0].task, "tandem-design/headers-model")

  // Write-tool reply note (`deskPushNote`)
  const pushNote = deskPushNote({ root: shared.desk, env: process.env, note: "pushing" })
  assert.equal(pushNote.desk_partial_delivery, true)
  assert.equal(pushNote.desk_blocking[0].task, "tandem-design/headers-model")
  assert.match(pushNote.desk_note, /partially delivered/u)
  assert.match(pushNote.desk_note, /desks\/alice\/tandem-design\/headers-model\/workbench\.html/u)
  assert.match(pushNote.desk_note, /tandem-design\/headers-model/u)

  // Session boot sync summary (`syncWorkspace` + `syncSummary`)
  const bootSync = await syncWorkspace({ root: shared.desk, env: process.env, scheduleDelivery() {} })
  assert.equal(bootSync.unpushed.blocking[0].task, "tandem-design/headers-model")
  const summary = syncSummary({ sync: bootSync })
  assert.match(summary, /desks\/alice\/tandem-design\/headers-model\/workbench\.html/u)
  assert.match(summary, /task tandem-design\/headers-model, desk alice/u)
})

test("remote pre-receive stderr carrying ::error:: is never mistaken for a local authoritative guard refusal", async () => {
  const shared = await mkCrewFixture({ prPolicy: false })
  // Remove the local pre-push hook and install an arbitrary remote pre-receive hook on bare origin instead.
  await fs.rm(path.join(shared.desk, ".git", "hooks", "pre-push"), { force: true })
  const preReceive = path.join(shared.origin, "hooks", "pre-receive")
  await fs.mkdir(path.dirname(preReceive), { recursive: true })
  await fs.writeFile(preReceive, [
    "#!/bin/sh",
    "echo 'cit.context-guard.tree/1' >&2",
    "echo '::error::desks/alice/tandem-design/headers-model/workbench.html: remote hook' >&2",
    "exit 1",
  ].join("\n") + "\n", { mode: 0o755 })

  const originBefore = bare(shared.origin, ["rev-parse", "main"]).trim()
  await commitFiles(shared.desk, {
    "desks/alice/tandem-design/headers-model/workbench.html": "<html>bad</html>\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- must-not-isolate\n",
  }, "mixed commit against remote-only hook")

  const worker = await runPushWorker({ root: shared.desk, env: process.env, clock: instantClock, retryDelaysMs: [], debounceMs: 0, fileProblem() {} })
  assert.equal(worker.result, "blocked")
  assert.equal(bare(shared.origin, ["rev-parse", "main"]).trim(), originBefore, "remote stderr must never trigger local isolation")
  assert.equal(readSyncStatus({ root: shared.desk, env: process.env }).partial_delivery, false)
})

test("bounded isolation round limit stops cleanly without unbounded push loops", async () => {
  const shared = await mkCrewFixture({ prPolicy: false })
  // Replace guard with one that reveals only 1 bad file per invocation across 7 bad files (exceeding MAX_ISOLATION_ROUNDS = 5).
  const hookPath = path.join(shared.desk, ".git", "hooks", "pre-push")
  const roundScript = path.join(path.dirname(shared.logFile), "round-cap-guard.cjs")
  await fs.writeFile(roundScript, `const { execFileSync } = require("node:child_process")
const fs = require("node:fs")
;(async () => {
let raw = ""
for await (const chunk of process.stdin) raw += chunk
for (const line of raw.trim().split(/\\r?\\n/u).filter(Boolean)) {
  const [, sha] = line.split(/\\s+/u)
  fs.appendFileSync(${JSON.stringify(shared.logFile)}, sha + "\\n")
  const bad = execFileSync("git", ["ls-tree", "-r", "--name-only", "-z", sha], { encoding: "utf8" })
    .split("\\0").filter((f) => f.endsWith(".html")).sort()
  if (bad.length > 0) {
    process.stderr.write("cit.context-guard.tree/1\\n::error::" + bad[0] + ": disallowed html\\n")
    process.exit(1)
  }
}
})().catch((err) => { process.stderr.write(String(err) + "\\n"); process.exit(2) })
`)
  await fs.writeFile(hookPath, `#!/bin/sh\nNODE_OPTIONS= exec "${process.execPath.replace(/\\/gu, "/")}" "${roundScript.replace(/\\/gu, "/")}"\n`, { mode: 0o755 })

  const files = { "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- bounded\n" }
  for (let i = 1; i <= 7; i += 1) files[`desks/alice/track-a/task-${i}/w${i}.html`] = `<html>${i}</html>\n`
  const originBefore = bare(shared.origin, ["rev-parse", "main"]).trim()
  await commitFiles(shared.desk, files, "7 bad html files + 1 good")

  const worker = await runPushWorker({ root: shared.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })
  assert.equal(worker.result, "blocked")
  assert.equal(bare(shared.origin, ["rev-parse", "main"]).trim(), originBefore, "fails closed at round cap without publishing")
  const status = readSyncStatus({ root: shared.desk, env: process.env })
  assert.match(status.error, /isolation round limit/u)
  assert.equal(status.partial_delivery, false)
  // Initial push + at most 5 isolation attempts (plus direct pushFromCandidate at most 2x each -> tightly bounded).
  const calls = readFileSync(shared.logFile, "utf8").trim().split("\n").filter(Boolean).length
  assert.ok(calls <= 12, `expected tightly bounded guard invocations, got ${calls}`)
})

test("concurrent remote conflict on one quarantined path is preserved while another refused path is isolated", async () => {
  const shared = await mkCrewFixture({ prPolicy: true })
  const server = prPublicationServer(shared)
  const runWorker = () => runPushWorker({
    root: shared.desk, env: process.env, clock: instantClock, debounceMs: 0,
    spawnGit: server.spawnGit, publicationClock: server.clock, fileProblem() {},
  })

  await commitFiles(shared.elsewhere, { "desks/alice/track-a/t1/config.txt": "v0\n" }, "seed config")
  git(shared.elsewhere, ["push", "-q", "origin", "main"])
  git(shared.desk, ["pull", "-q", "--ff-only"])

  // Run 1 quarantines BOTH config.txt (content) and workbench.html (extension) while delivering task.md.
  await commitFiles(shared.desk, {
    "desks/alice/track-a/t1/config.txt": "FORBIDDEN_CONTENT_MARKER\n",
    "desks/alice/track-a/t1/workbench.html": "<html>bad</html>\n",
    "desks/alice/track-a/t1/task.md": "---\ntitle: T1\nstatus: doing\n---\n\n- v1\n",
  }, "mixed commit with two refused paths")
  assert.equal((await runWorker()).result, "blocked")

  // Remote edits config.txt while local adds an unrelated allowed update.
  git(shared.elsewhere, ["pull", "-q", "--ff-only"])
  await commitFiles(shared.elsewhere, { "desks/alice/track-a/t1/config.txt": "remote-v2\n" }, "elsewhere edits config")
  git(shared.elsewhere, ["push", "-q", "origin", "main"])
  await commitFiles(shared.desk, { "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- bob-v3\n" }, "bob update")

  const run2 = await runWorker()
  assert.equal(run2.result, "blocked")
  assert.equal(bare(shared.origin, ["show", "main:desks/alice/track-a/t1/config.txt"]), "remote-v2\n")
  assert.match(bare(shared.origin, ["show", "main:desks/bob/track-b/good-task/task.md"]), /- bob-v3/u)
  const st2 = readSyncStatus({ root: shared.desk, env: process.env })
  assert.ok(st2.paths.includes("desks/alice/track-a/t1/workbench.html"))
  assert.ok(st2.paths.includes("desks/alice/track-a/t1/config.txt"), "remote-conflicted path stays tracked in paths and quarantine")
  assert.ok(st2.quarantine.paths.some((entry) => entry.path === "desks/alice/track-a/t1/config.txt"))
})

// ---------------------------------------------------------------------------
// 7. Fault-injection, race, requalification, and CLI/status edge branches.
// ---------------------------------------------------------------------------

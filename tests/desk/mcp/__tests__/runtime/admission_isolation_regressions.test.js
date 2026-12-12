// Admission-refusal isolation: Wave-1 I1-I3/M1-M4 and Wave-2 C1/C2/C4/I1/M3/edge regressions (#2496, #2506).

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { readFileSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { spawnSync } from "node:child_process"
import { parseAdmissionRefusal } from "../../../../../plugins/desk/mcp/src/runtime/admission-isolation.js"
import { deliver } from "../../../../../plugins/desk/mcp/src/runtime/deliver.js"
import {
  readSyncStatus,
  runPushWorker,
  runSyncPushCli,
  updateSyncStatus,
} from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { syncWorkspace } from "../../../../../plugins/desk/mcp/src/runtime/session-sync.js"
import { syncSummary } from "../../../../../plugins/desk/mcp/src/runtime/boot-text.js"
import {
  readPendingIsolations,
  recordPendingIsolation,
  settleSaves,
} from "../../../../../plugins/desk/mcp/src/runtime/unmerged-saves.js"
import { publicationRecovery } from "../../../../../plugins/desk/mcp/src/runtime/pr-publication.js"
import {
  addEmptyCommits,
  bare,
  cliIo,
  commitFiles,
  git,
  instantClock,
  mkCrewFixture,
  prPublicationServer,
} from "./_admission_isolation_helpers.js"

test("I1: >200 commit batch refused on batch 200 when commits 201..205 already repaired the refused file publishes cleanly", async () => {
  const shared = await mkCrewFixture({ prPolicy: true })
  const server = prPublicationServer(shared)
  // Build 205 commits: commit #1 adds workbench.html + allowed file, commits #2..#204 are empty steps, commit #205 deletes workbench.html!
  await commitFiles(shared.desk, {
    "desks/alice/tandem-design/headers-model/workbench.html": "<html>temp-in-batch-1</html>\n",
    "desks/alice/tandem-design/headers-model/task.md": "---\ntitle: Headers\nstatus: doing\n---\n\n- from-205-batch\n",
  }, "commit 1 adds html + task")
  addEmptyCommits(shared.desk, 203)
  await commitFiles(shared.desk, {
    "desks/alice/tandem-design/headers-model/workbench.html": null,
  }, "commit 205 deletes html")

  const worker = await runPushWorker({
    root: shared.desk, env: process.env, clock: instantClock, debounceMs: 0,
    spawnGit: server.spawnGit, publicationClock: server.clock, fileProblem() {},
  })
  assert.equal(worker.result, "ok", `repaired >200 batch must publish cleanly: ${JSON.stringify(worker)}`)
  assert.match(bare(shared.origin, ["show", "main:desks/alice/tandem-design/headers-model/task.md"]), /- from-205-batch/u)
  assert.notEqual(spawnSync("git", [`--git-dir=${shared.origin}`, "cat-file", "-e", "main:desks/alice/tandem-design/headers-model/workbench.html"]).status, 0)
  assert.equal(readSyncStatus({ root: shared.desk, env: process.env }).blocked, false)

  // I1b: >200 batch where commit 1 adds ONLY workbench.html and commit 205 deletes it (net tree === ontoTree) reconciles cleanly.
  const cancel = await mkCrewFixture({ prPolicy: true })
  const cServer = prPublicationServer(cancel)
  await commitFiles(cancel.desk, { "desks/alice/tandem-design/headers-model/workbench.html": "<html>tmp</html>\n" }, "commit 1 bad")
  addEmptyCommits(cancel.desk, 203)
  await commitFiles(cancel.desk, { "desks/alice/tandem-design/headers-model/workbench.html": null }, "commit 205 delete")
  assert.equal((await runPushWorker({ root: cancel.desk, env: process.env, clock: instantClock, debounceMs: 0, spawnGit: cServer.spawnGit, publicationClock: cServer.clock, fileProblem() {} })).result, "ok")

  // I1c: >200 batch where commit 204 deleted file 1 from batch 200, while commit 203 introduced a DIFFERENT refused file (bundle.zip) + allowed card:
  // also checks commit-tree failure on the repaired collapsed commit.
  const secondBad = await mkCrewFixture({ prPolicy: true })
  const sbServer = prPublicationServer(secondBad)
  await commitFiles(secondBad.desk, { "desks/alice/tandem-design/headers-model/workbench.html": "<html>tmp</html>\n" }, "commit 1 html")
  addEmptyCommits(secondBad.desk, 201)
  await commitFiles(secondBad.desk, {
    "desks/alice/track-a/t2/bundle.zip": "fake-zip\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- i1c-ok\n",
  }, "commit 203 zip + good")
  await commitFiles(secondBad.desk, { "desks/alice/tandem-design/headers-model/workbench.html": null }, "commit 204 rm html")
  addEmptyCommits(secondBad.desk, 1)
  // Fault on commit-tree -> replay_failed.
  assert.equal(deliver({
    root: secondBad.desk, env: process.env, publicationClock: sbServer.clock,
    spawnGit: (cmd, args, opts) => (cmd === "git" && args.includes("commit-tree") ? { status: 128, stdout: "", stderr: "fail" } : sbServer.spawnGit(cmd, args, opts)),
  }).reason, "replay_failed")
  // Normal run: repaired commit refused on bundle.zip -> isolates bundle.zip and lands i1c-ok!
  const sbWorker = await runPushWorker({ root: secondBad.desk, env: process.env, clock: instantClock, debounceMs: 0, spawnGit: sbServer.spawnGit, publicationClock: sbServer.clock, fileProblem() {} })
  assert.equal(sbWorker.result, "blocked")
  assert.match(bare(secondBad.origin, ["show", "main:desks/bob/track-b/good-task/task.md"]), /- i1c-ok/u)
  assert.deepEqual(readSyncStatus({ root: secondBad.desk, env: process.env }).paths, ["desks/alice/track-a/t2/bundle.zip"])

  // I1d: post-push gh error on repaired >200 collapsed commit fails closed as publication_blocked.
  const ghErr205 = await mkCrewFixture({ prPolicy: true })
  const geServer = prPublicationServer(ghErr205)
  await commitFiles(ghErr205.desk, {
    "desks/alice/tandem-design/headers-model/workbench.html": "<html>tmp</html>\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- ge\n",
  }, "commit 1")
  addEmptyCommits(ghErr205.desk, 203)
  await commitFiles(ghErr205.desk, { "desks/alice/tandem-design/headers-model/workbench.html": null }, "commit 205 rm")
  const geOut = deliver({
    root: ghErr205.desk, env: process.env, publicationClock: geServer.clock,
    spawnGit: (cmd, args, opts) => (cmd === "gh" ? { status: 1, stdout: "", stderr: "err" } : geServer.spawnGit(cmd, args, opts)),
  })
  assert.equal(geOut.state, "failed")
  assert.equal(geOut.reason, "publication_blocked")
})

test("I2: direct push with conflict/diverg/timed-out text in refused path still triggers strict local admission isolation", async () => {
  const shared = await mkCrewFixture({ prPolicy: false })
  await commitFiles(shared.desk, {
    "desks/alice/conflict-model/divergent-timed-out/workbench.html": "<html>bad</html>\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- i2-ok\n",
  }, "mixed commit with conflict/diverg/timed-out in path")

  const worker = await runPushWorker({ root: shared.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })
  assert.equal(worker.result, "blocked")
  assert.equal(worker.reason, "admission_blocked")
  assert.match(bare(shared.origin, ["show", "main:desks/bob/track-b/good-task/task.md"]), /- i2-ok/u)
  const status = readSyncStatus({ root: shared.desk, env: process.env })
  assert.equal(status.partial_delivery, true)
  assert.deepEqual(status.paths, ["desks/alice/conflict-model/divergent-timed-out/workbench.html"])
})

test("I3: direct-push sequential reveal never leaks a registered .deliver worktree", async () => {
  const shared = await mkCrewFixture({ prPolicy: false })
  shared.setGuardConfig({ sequentialReveal: true })
  await commitFiles(shared.desk, {
    "desks/alice/track-a/t1/workbench.html": "<html>bad</html>\n",
    "desks/alice/track-a/t2/bundle.zip": "fake-zip\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- i3-ok\n",
  }, "fast-forward direct push with sequential reveal")

  const worker = await runPushWorker({ root: shared.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })
  assert.equal(worker.result, "blocked")
  assert.match(bare(shared.origin, ["show", "main:desks/bob/track-b/good-task/task.md"]), /- i3-ok/u)
  const worktrees = git(shared.desk, ["worktree", "list", "--porcelain"]).match(/^worktree /gmu) ?? []
  assert.equal(worktrees.length, 1, `expected no leaked .deliver worktree, got ${worktrees.length}`)
})

test("M1/M2/M3/M4: boot partial wording, annotation colons/backslashes, non-nested CLI fix + conflict-path retention, and lock-release handover race", async () => {
  // M2: colon inside Form A title property and backslashes inside Form B path.
  const changed = ["desks/alice/tandem-design/headers-model/workbench.html"]
  const colonTitle = "cit.context-guard.tree/1\n::error file=desks/alice/tandem-design/headers-model/workbench.html,title=Guard: refused::disallowed HTML"
  assert.equal(parseAdmissionRefusal(colonTitle, changed).refusals[0]?.path, changed[0])
  const backslashB = "cit.context-guard.tree/1\n::error::desks\\alice\\tandem-design\\headers-model\\workbench.html: disallowed HTML"
  assert.equal(parseAdmissionRefusal(backslashB, changed).refusals[0]?.path, changed[0])

  // M1: boot withDelivery preserves partial_delivery and says partially delivered (not failed).
  const m1 = await mkCrewFixture({ prPolicy: false })
  await commitFiles(m1.desk, {
    "desks/alice/tandem-design/headers-model/workbench.html": "<html>bad</html>\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- m1-ok\n",
  }, "m1 mixed")
  assert.equal((await runPushWorker({ root: m1.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })).result, "blocked")
  const bootSync = await syncWorkspace({ root: m1.desk, env: process.env, scheduleDelivery() {} })
  assert.equal(bootSync.unpushed.partial_delivery, true)
  const bootText = syncSummary({ sync: bootSync })
  assert.match(bootText, /partially delivered/u)
  assert.doesNotMatch(bootText, /last push failed because/u)

  // M3a: sync-push.js stderr does not nest duplicate `sync-push.js --root` fix commands.
  const { out: cliOut, io: cliOutIo } = cliIo()
  assert.equal(await runSyncPushCli({
    argv: ["--root", m1.desk], env: process.env, io: cliOutIo,
    runWorker: async () => ({ result: "blocked", reason: "admission_blocked", unpushed: 1 }),
  }), 1)
  const fixMatches = cliOut.stderr.match(/sync-push\.js['"]? --root /gu) ?? []
  assert.equal(fixMatches.length, 1, `expected one non-nested recovery command, got ${fixMatches.length}:\n${cliOut.stderr}`)

  // M3b: empty isolation (no allowed paths left) alongside a skipped merge conflict keeps BOTH paths.
  const m3 = await mkCrewFixture({ prPolicy: false })
  await commitFiles(m3.elsewhere, { "state.json": "{\"v\":0}\n" }, "seed state")
  git(m3.elsewhere, ["push", "-q", "origin", "main"])
  git(m3.desk, ["pull", "-q", "--ff-only"])
  await commitFiles(m3.elsewhere, { "state.json": "{\"v\":2}\n" }, "elsewhere state")
  git(m3.elsewhere, ["push", "-q", "origin", "main"])
  await commitFiles(m3.desk, { "state.json": "{\"v\":1}\n" }, "local state conflict")
  await commitFiles(m3.desk, { "desks/alice/track-a/t1/workbench.html": "<html>bad</html>\n" }, "only refused html")
  const m3Out = deliver({ root: m3.desk, env: process.env })
  assert.equal(m3Out.state, "failed")
  assert.ok(m3Out.paths.includes("desks/alice/track-a/t1/workbench.html"))
  assert.ok(m3Out.paths.includes("state.json"), `empty isolation must retain skipped conflict path state.json: ${JSON.stringify(m3Out.paths)}`)
  assert.equal(m3Out.skipped.length, 1)

  // M4: commit arriving right after partial delivery's headNow check (before lock release) is picked up in pushRounds instead of stranded.
  const m4 = await mkCrewFixture({ prPolicy: false })
  await commitFiles(m4.desk, {
    "desks/alice/tandem-design/headers-model/workbench.html": "<html>bad</html>\n",
    "desks/alice/tandem-design/headers-model/task.md": "---\ntitle: Headers\nstatus: doing\n---\n\n- first\n",
  }, "m4 mixed")
  let injectedAfterHeadCheck = false
  const lateCommitSpawn = (cmd, args, opts) => {
    const res = spawnSync(cmd, args, opts)
    // `recordBlocked` runs `undeliveredCommits` (`--cherry-pick`) AFTER `deliverUntilDone`'s `headNow` check and BEFORE `lock.release()`.
    if (!injectedAfterHeadCheck && cmd === "git" && args.includes("--cherry-pick") && readSyncStatus({ root: m4.desk, env: process.env })?.quarantine != null) {
      injectedAfterHeadCheck = true
      writeFileSync(path.join(m4.desk, "desks/bob/track-b/good-task/task.md"), "---\ntitle: Good\nstatus: doing\n---\n\n- arrived-before-unlock\n")
      git(m4.desk, ["add", "--", "desks/bob/track-b/good-task/task.md"])
      git(m4.desk, ["commit", "-q", "-m", "late commit before unlock", "--", "desks/bob/track-b/good-task/task.md"])
    }
    return res
  }
  const m4Worker = await runPushWorker({ root: m4.desk, env: process.env, clock: instantClock, debounceMs: 0, spawnGit: lateCommitSpawn, fileProblem() {} })
  assert.equal(m4Worker.result, "blocked")
  assert.equal(injectedAfterHeadCheck, true)
  assert.match(bare(m4.origin, ["show", "main:desks/bob/track-b/good-task/task.md"]), /- arrived-before-unlock/u, "commit arriving before lock release must not be stranded")
})

// ---------------------------------------------------------------------------
// 10. Wave-2 review regressions (C1 cross-round, C2-1/C2-2 receipt lifecycle,
//     C4-A/C4-B silent data loss, I1 in-place batch repair, M3 Windows / I2).
// ---------------------------------------------------------------------------

test("Wave2 C1: cross-round 0%-similarity rewritten move and rewritten pinned move stay atomic across Run 2", async () => {
  // Probe 1a: 0%-similarity spec.md -> workbench.html move followed by Run 2 unrelated allowed commit.
  const shared = await mkCrewFixture({ prPolicy: false })
  const seedSpec = "original short spec text alpha beta gamma\n"
  await commitFiles(shared.elsewhere, { "desks/alice/tandem-design/headers-model/spec.md": seedSpec }, "seed spec")
  git(shared.elsewhere, ["push", "-q", "origin", "main"])
  git(shared.desk, ["pull", "-q", "--ff-only"])

  await commitFiles(shared.desk, {
    "desks/alice/tandem-design/headers-model/spec.md": null,
    "desks/alice/tandem-design/headers-model/workbench.html": "<html><body>completely different markup 0123456789 xyzzy quux</body></html>\n",
  }, "0%-similarity rewritten move into refused html")
  await commitFiles(shared.desk, {
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- run1\n",
  }, "bob run1")

  const r1 = await runPushWorker({ root: shared.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })
  assert.equal(r1.result, "blocked")
  assert.equal(bare(shared.origin, ["show", "main:desks/alice/tandem-design/headers-model/spec.md"]), seedSpec, "Run 1 must keep spec.md on origin")

  await commitFiles(shared.desk, {
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- run1\n- run2\n",
  }, "bob run2")
  const r2 = await runPushWorker({ root: shared.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })
  assert.equal(r2.result, "blocked")
  assert.match(bare(shared.origin, ["show", "main:desks/bob/track-b/good-task/task.md"]), /- run2/u)
  assert.equal(
    spawnSync("git", [`--git-dir=${shared.origin}`, "cat-file", "-e", "main:desks/alice/tandem-design/headers-model/spec.md"]).status,
    0,
    "Run 2 must NOT delete spec.md on origin while workbench.html stays withheld",
  )
  assert.equal(bare(shared.origin, ["show", "main:desks/alice/tandem-design/headers-model/spec.md"]), seedSpec)
  const st2 = readSyncStatus({ root: shared.desk, env: process.env })
  assert.ok(st2.paths.includes("desks/alice/tandem-design/headers-model/workbench.html"))
  assert.ok(st2.paths.includes("desks/alice/tandem-design/headers-model/spec.md"), `Run 2 status.paths must still include spec.md: ${JSON.stringify(st2.paths)}`)

  // Probe 1b: 0%-similarity rewritten pinned move followed by Run 2 unrelated allowed commit must not duplicate destination on origin.
  const pinned = await mkCrewFixture({ prPolicy: false, pinned: true })
  await commitFiles(pinned.desk, {
    "_meta/pinned-allowlist.txt": null,
    "_meta/rewritten-allowlist.txt": "totally rewritten destination bytes 999888777 xyz\n",
  }, "0%-similarity rewritten pinned move")
  await commitFiles(pinned.desk, {
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- pin-run1\n",
  }, "bob pin run1")
  assert.equal((await runPushWorker({ root: pinned.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })).result, "blocked")
  assert.notEqual(spawnSync("git", [`--git-dir=${pinned.origin}`, "cat-file", "-e", "main:_meta/rewritten-allowlist.txt"]).status, 0)

  await commitFiles(pinned.desk, {
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- pin-run1\n- pin-run2\n",
  }, "bob pin run2")
  assert.equal((await runPushWorker({ root: pinned.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })).result, "blocked")
  assert.match(bare(pinned.origin, ["show", "main:desks/bob/track-b/good-task/task.md"]), /- pin-run2/u)
  assert.equal(bare(pinned.origin, ["show", "main:_meta/pinned-allowlist.txt"]), "pinned-v1\n")
  assert.notEqual(
    spawnSync("git", [`--git-dir=${pinned.origin}`, "cat-file", "-e", "main:_meta/rewritten-allowlist.txt"]).status,
    0,
    "Run 2 must NOT duplicate rewritten pinned destination on origin",
  )
})

test("Wave2 C2-1: second async isolated PR promotes while activeQuarantine is non-null without replaying intermediate commits", async () => {
  const shared = await mkCrewFixture({ prPolicy: true })
  const server = prPublicationServer(shared)
  let checksPending = false
  const dynSpawn = (cmd, args, opts) => {
    if (cmd === "gh" && args.some((a) => a.includes("/check-runs?"))) {
      return {
        status: 0, stderr: "",
        stdout: JSON.stringify([{
          check_runs: [{
            id: 201, name: "workspace-policy",
            status: checksPending ? "in_progress" : "completed",
            conclusion: checksPending ? null : "success",
          }],
        }]),
      }
    }
    return server.spawnGit(cmd, args, opts)
  }

  // Run 1: mixed C1 publishes config.json=v1 synchronously -> activeQuarantine Q1 (base_head=C1).
  await commitFiles(shared.desk, {
    "desks/alice/tandem-design/headers-model/workbench.html": "<html>bad</html>\n",
    "desks/alice/tandem-design/headers-model/config.json": "{\"v\":1}\n",
  }, "c1 mixed")
  const c1 = git(shared.desk, ["rev-parse", "HEAD"]).trim()
  const w1 = await runPushWorker({ root: shared.desk, env: process.env, clock: instantClock, publicationClock: server.clock, debounceMs: 0, spawnGit: dynSpawn, fileProblem() {} })
  assert.equal(w1.result, "blocked")
  const st1 = readSyncStatus({ root: shared.desk, env: process.env })
  assert.equal(st1.quarantine?.base_head, c1)

  // C2 + C3 advance config.json -> v2 -> v3.
  await commitFiles(shared.desk, { "desks/alice/tandem-design/headers-model/config.json": "{\"v\":2}\n" }, "c2 v2")
  const c2 = git(shared.desk, ["rev-parse", "HEAD"]).trim()
  await commitFiles(shared.desk, { "desks/alice/tandem-design/headers-model/config.json": "{\"v\":3}\n" }, "c3 v3")
  const c3 = git(shared.desk, ["rev-parse", "HEAD"]).trim()

  // Run 2 with pending checks: opens PR #2 (I2 squashing C2+C3) while quarantine stays Q1.
  checksPending = true
  const r2 = deliver({ root: shared.desk, env: process.env, delivered: st1.delivered, quarantine: st1.quarantine, publicationClock: server.clock, spawnGit: dynSpawn })
  assert.equal(r2.state, "failed")
  assert.equal(r2.publication?.pending_checks, true)
  assert.equal(readPendingIsolations({ root: shared.desk, env: process.env }).length, 1)

  // Run 3 with green checks: settleSaves merges PR #2 onto origin/main, then deliver promotes I2 past Q1.
  checksPending = false
  const w3 = await runPushWorker({ root: shared.desk, env: process.env, clock: instantClock, publicationClock: server.clock, debounceMs: 0, spawnGit: dynSpawn, fileProblem() {} })
  assert.equal(w3.result, "blocked")
  assert.equal(bare(shared.origin, ["show", "main:desks/alice/tandem-design/headers-model/config.json"]), "{\"v\":3}\n")
  const st3 = readSyncStatus({ root: shared.desk, env: process.env })
  assert.notEqual(st3.reason, "conflict", `must not falsely conflict on config.json: ${JSON.stringify(st3)}`)
  assert.deepEqual(st3.paths, ["desks/alice/tandem-design/headers-model/workbench.html"])
  assert.ok(st3.delivered.includes(c2), "c2 must be marked delivered")
  assert.ok(st3.delivered.includes(c3), "c3 must be marked delivered")
  assert.ok(!st3.delivered.includes(c1), "c1 must remain withheld")
  assert.equal(st3.unpushed, 1)
  assert.equal(st3.quarantine?.base_head, c3)
  assert.deepEqual(readPendingIsolations({ root: shared.desk, env: process.env }), [])
})

test("Wave2 C2-2: pending isolation receipt survives deliver requalify/early-failure and is retired atomically on durable status or clean quarantine clear", async () => {
  const shared = await mkCrewFixture({ prPolicy: true })
  const server = prPublicationServer(shared)
  let checksPending = true
  let movedMainOnPr2 = false
  const dynSpawn = (cmd, args, opts) => {
    if (cmd === "gh" && args.some((a) => a.includes("/check-runs?"))) {
      return {
        status: 0, stderr: "",
        stdout: JSON.stringify([{
          check_runs: [{
            id: 301, name: "workspace-policy",
            status: checksPending ? "in_progress" : "completed",
            conclusion: checksPending ? null : "success",
          }],
        }]),
      }
    }
    if (cmd === "gh" && args[0] === "pr" && args[1] === "view" && args[2] === "2" && !movedMainOnPr2) {
      movedMainOnPr2 = true
      git(shared.elsewhere, ["pull", "-q", "--ff-only"])
      writeFileSync(path.join(shared.elsewhere, "elsewhere-bump.md"), "bump\n")
      git(shared.elsewhere, ["add", "--", "elsewhere-bump.md"])
      git(shared.elsewhere, ["commit", "-q", "-m", "elsewhere bump"])
      git(shared.elsewhere, ["push", "-q", "origin", "main"])
    }
    return server.spawnGit(cmd, args, opts)
  }

  await commitFiles(shared.desk, {
    "desks/alice/tandem-design/headers-model/workbench.html": "<html>bad</html>\n",
    "desks/alice/tandem-design/headers-model/config.json": "{\"v\":1}\n",
  }, "c1 mixed")
  const c1 = git(shared.desk, ["rev-parse", "HEAD"]).trim()
  await commitFiles(shared.desk, { "desks/alice/tandem-design/headers-model/config.json": "{\"v\":2}\n" }, "c2 v2")
  const c2 = git(shared.desk, ["rev-parse", "HEAD"]).trim()

  // Run 1: PR #1 opens and times out pending_checks -> pending_isolations = [I1], quarantine = null.
  const r1 = deliver({ root: shared.desk, env: process.env, publicationClock: server.clock, spawnGit: dynSpawn })
  assert.equal(r1.state, "failed")
  assert.equal(r1.publication?.pending_checks, true)
  assert.equal(readPendingIsolations({ root: shared.desk, env: process.env }).length, 1)

  // External relay merges PR #1 onto origin/main.
  bare(shared.origin, ["update-ref", "refs/heads/main", r1.publication.head])

  // C3 adds bob's update; Run 2 triggers requalify on PR #2 during Attempt 1 and retries on Attempt 2.
  await commitFiles(shared.desk, { "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- bob-new\n" }, "c3 bob")
  const c3 = git(shared.desk, ["rev-parse", "HEAD"]).trim()
  checksPending = false

  const r2 = deliver({ root: shared.desk, env: process.env, publicationClock: server.clock, spawnGit: dynSpawn })
  assert.equal(movedMainOnPr2, true, "test must trigger requalify on PR #2")
  assert.equal(r2.state, "partial", `requalify retry must preserve promoted receipt and stay partial: ${JSON.stringify(r2)}`)
  assert.equal(r2.skipped.length, 0)
  assert.deepEqual(r2.paths, ["desks/alice/tandem-design/headers-model/workbench.html"])
  assert.ok(r2.delivered.includes(c2), "c2 must be delivered")
  assert.ok(r2.delivered.includes(c3), "c3 must be delivered")
  assert.ok(!r2.delivered.includes(c1), "c1 must remain withheld")
  assert.notEqual(r2.quarantine, null)
  assert.match(bare(shared.origin, ["show", "main:desks/bob/track-b/good-task/task.md"]), /- bob-new/u)

  // Probe 8C: repairing workbench.html and clearing quarantine via runPushWorker prunes any stale pending_isolations.
  await commitFiles(shared.desk, { "desks/alice/tandem-design/headers-model/workbench.html": null }, "repair delete html")
  const clearRes = await runPushWorker({ root: shared.desk, env: process.env, clock: instantClock, publicationClock: server.clock, debounceMs: 0, spawnGit: dynSpawn, fileProblem() {} })
  assert.equal(clearRes.result, "ok")
  assert.equal(readSyncStatus({ root: shared.desk, env: process.env }).quarantine, null)
  assert.deepEqual(readPendingIsolations({ root: shared.desk, env: process.env }), [], "clean quarantine clear must prune stale pending_isolations")
})

test("Wave2 C4-A: multi-section task.md preserves C1 decision on non-repairing C2 and merges all four sections on repairing C2", async () => {
  const seedTask = [
    "---",
    "title: Headers",
    "status: doing",
    "---",
    "",
    "## Plan",
    "- step 1",
    "- step 2",
    "- step 3",
    "- step 4",
    "## Notes",
    "- note 1",
    "- note 2",
    "- note 3",
    "- note 4",
    "## Log",
    "- log 1",
    "",
  ].join("\n")

  // Subcase (i): non-repairing C2 touching only ## Notes must NOT erase C1's critical decision or clear quarantine.
  const sub1 = await mkCrewFixture({ prPolicy: false })
  await commitFiles(sub1.elsewhere, { "desks/alice/track-a/t1/task.md": seedTask }, "seed 12-line task")
  git(sub1.elsewhere, ["push", "-q", "origin", "main"])
  git(sub1.desk, ["pull", "-q", "--ff-only"])

  const c1Task = seedTask.replace("- step 1\n- step 2\n", "- FORBIDDEN_CONTENT_MARKER\n- critical-decision-from-C1\n")
  await commitFiles(sub1.desk, {
    "desks/alice/track-a/t1/task.md": c1Task,
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- bob1\n",
  }, "c1 mixed task.md")
  assert.equal((await runPushWorker({ root: sub1.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })).result, "blocked")

  git(sub1.elsewhere, ["pull", "-q", "--ff-only"])
  await commitFiles(sub1.elsewhere, {
    "desks/alice/track-a/t1/task.md": seedTask.replace("- log 1\n", "- log 1\n- teammate-log\n"),
  }, "upstream log append")
  git(sub1.elsewhere, ["push", "-q", "origin", "main"])

  const c2Task = c1Task.replace("- note 2\n", "- note 2\n- alice-middle-note\n")
  await commitFiles(sub1.desk, { "desks/alice/track-a/t1/task.md": c2Task }, "c2 middle note only")
  const r1 = await runPushWorker({ root: sub1.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })
  assert.equal(r1.result, "blocked", "non-repairing C2 on ## Notes must stay blocked and never silently drop C1")
  assert.notEqual(readSyncStatus({ root: sub1.desk, env: process.env }).quarantine, null)
  const localSub1 = readFileSync(path.join(sub1.desk, "desks/alice/track-a/t1/task.md"), "utf8")
  assert.match(localSub1, /critical-decision-from-C1/u, "local checkout must preserve C1 critical decision")
  assert.match(localSub1, /FORBIDDEN_CONTENT_MARKER/u, "local checkout must preserve exact C1 bytes")
  assert.match(localSub1, /alice-middle-note/u, "local checkout must preserve C2 note")

  // Subcase (ii): repairing C3 replacing FORBIDDEN_CONTENT_MARKER with - repaired-step merges all four lines safely.
  const c3Task = c2Task.replace("- FORBIDDEN_CONTENT_MARKER\n", "- repaired-step\n")
  await commitFiles(sub1.desk, { "desks/alice/track-a/t1/task.md": c3Task }, "c3 repair plan")
  const r2 = await runPushWorker({ root: sub1.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })
  assert.equal(r2.result, "ok", `repairing C3 must merge cleanly and clear quarantine: ${JSON.stringify(r2)}`)
  assert.equal(readSyncStatus({ root: sub1.desk, env: process.env }).quarantine, null)
  for (const text of [
    bare(sub1.origin, ["show", "main:desks/alice/track-a/t1/task.md"]),
    readFileSync(path.join(sub1.desk, "desks/alice/track-a/t1/task.md"), "utf8"),
  ]) {
    assert.match(text, /critical-decision-from-C1/u)
    assert.match(text, /repaired-step/u)
    assert.match(text, /alice-middle-note/u)
    assert.match(text, /teammate-log/u)
  }
})

test("Wave2 C4-B: non-mergeable 12-line config.txt stays blocked on non-overlapping C2 without losing C1 locally or remotely", async () => {
  const seedCfg = Array.from({ length: 12 }, (_, i) => `L${i + 1}`).join("\n") + "\n"
  const shared = await mkCrewFixture({ prPolicy: false })
  await commitFiles(shared.elsewhere, { "desks/alice/track-a/t1/config.txt": seedCfg }, "seed 12-line config")
  git(shared.elsewhere, ["push", "-q", "origin", "main"])
  git(shared.desk, ["pull", "-q", "--ff-only"])

  const c1Cfg = seedCfg.replace("L1\nL2\n", "FORBIDDEN_CONTENT_MARKER\nlocal-C1-L2\n")
  await commitFiles(shared.desk, {
    "desks/alice/track-a/t1/config.txt": c1Cfg,
    "desks/alice/track-a/t1/task.md": "---\ntitle: T1\nstatus: doing\n---\n\n- allowed\n",
  }, "c1 mixed config.txt")
  assert.equal((await runPushWorker({ root: shared.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })).result, "blocked")

  git(shared.elsewhere, ["pull", "-q", "--ff-only"])
  await commitFiles(shared.elsewhere, { "desks/alice/track-a/t1/config.txt": seedCfg.replace("L12\n", "remote-L12\n") }, "upstream L12")
  git(shared.elsewhere, ["push", "-q", "origin", "main"])

  const c2Cfg = c1Cfg.replace("L6\n", "local-C2-L6\n")
  await commitFiles(shared.desk, { "desks/alice/track-a/t1/config.txt": c2Cfg }, "c2 L6 edit")
  const res = await runPushWorker({ root: shared.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })
  assert.equal(res.result, "blocked", "non-mergeable config.txt must remain blocked on upstream conflict")
  assert.notEqual(readSyncStatus({ root: shared.desk, env: process.env }).quarantine, null)
  assert.match(bare(shared.origin, ["show", "main:desks/alice/track-a/t1/config.txt"]), /remote-L12/u)
  assert.doesNotMatch(bare(shared.origin, ["show", "main:desks/alice/track-a/t1/config.txt"]), /local-C2-L6/u)
  const localCfg = readFileSync(path.join(shared.desk, "desks/alice/track-a/t1/config.txt"), "utf8")
  assert.match(localCfg, /FORBIDDEN_CONTENT_MARKER/u)
  assert.match(localCfg, /local-C1-L2/u)
  assert.match(localCfg, /local-C2-L6/u)
})

test("Wave2 I1: >200 commit batch with in-place repair of refused config.txt qualifies final tree and publishes cleanly", async () => {
  const shared = await mkCrewFixture({ prPolicy: true })
  const server = prPublicationServer(shared)
  await commitFiles(shared.elsewhere, { "desks/alice/track-a/t1/config.txt": "v0\n" }, "seed v0")
  git(shared.elsewhere, ["push", "-q", "origin", "main"])
  git(shared.desk, ["pull", "-q", "--ff-only"])

  await commitFiles(shared.desk, { "desks/alice/track-a/t1/config.txt": "FORBIDDEN_CONTENT_MARKER\n" }, "commit 1 forbidden")
  addEmptyCommits(shared.desk, 203)
  await commitFiles(shared.desk, { "desks/alice/track-a/t1/config.txt": "clean-v2\n" }, "commit 205 in-place repair")

  const worker = await runPushWorker({ root: shared.desk, env: process.env, clock: instantClock, publicationClock: server.clock, debounceMs: 0, spawnGit: server.spawnGit, fileProblem() {} })
  assert.equal(worker.result, "ok", `in-place repaired >200 batch must publish cleanly: ${JSON.stringify(worker)}`)
  assert.equal(bare(shared.origin, ["show", "main:desks/alice/track-a/t1/config.txt"]), "clean-v2\n")
  assert.equal(readSyncStatus({ root: shared.desk, env: process.env }).blocked, false)

  // Subcase: >200 batch repairs config.txt in place while leaving workbench.html refused -> config.txt publishes while workbench.html stays quarantined.
  const partial205 = await mkCrewFixture({ prPolicy: true })
  const p205Server = prPublicationServer(partial205)
  await commitFiles(partial205.desk, {
    "desks/alice/track-a/t1/config.txt": "FORBIDDEN_CONTENT_MARKER\n",
    "desks/alice/track-a/t1/workbench.html": "<html>bad</html>\n",
  }, "commit 1 two refused files")
  addEmptyCommits(partial205.desk, 203)
  await commitFiles(partial205.desk, { "desks/alice/track-a/t1/config.txt": "clean-v2\n" }, "commit 205 repair config only")
  const p205Res = await runPushWorker({ root: partial205.desk, env: process.env, clock: instantClock, publicationClock: p205Server.clock, debounceMs: 0, spawnGit: p205Server.spawnGit, fileProblem() {} })
  assert.equal(p205Res.result, "blocked")
  assert.equal(bare(partial205.origin, ["show", "main:desks/alice/track-a/t1/config.txt"]), "clean-v2\n")
  assert.deepEqual(readSyncStatus({ root: partial205.desk, env: process.env }).paths, ["desks/alice/track-a/t1/workbench.html"])
})

test("Wave2 M3/I2: sync-push.js CLI strips Windows and POSIX recovery prefixes cleanly without mangled paths, and timed-out second push is not treated as structured refusal", async () => {
  // M3 Windows drive colon (`C:\...`) and POSIX colon (`/tmp/a:b/desk`) in stored status.error.
  const winRoot = "C:\\Users\\alice\\desk"
  const winFixture = await mkCrewFixture({ prPolicy: false })
  updateSyncStatus(winFixture.desk, process.env, {
    blocked: true,
    reason: "admission_blocked",
    partial_delivery: true,
    last_delivered_paths_count: 1,
    paths: ["desks/alice/tandem-design/headers-model/workbench.html"],
    blocking: [{ path: "desks/alice/tandem-design/headers-model/workbench.html", task: "tandem-design/headers-model", desk: "alice", reason: "HTML not allowed" }],
    error: `Resolve the blocking path(s) in tandem-design/headers-model (desk alice), then run ${publicationRecovery(winRoot, "win32")}: Desk published 1 admissible path(s), while withheld refused path(s) remain only on this local checkout: desks/alice/tandem-design/headers-model/workbench.html (task tandem-design/headers-model, desk alice): HTML not allowed`,
  })
  const { out: winOut, io: winIo } = cliIo()
  assert.equal(await runSyncPushCli({
    argv: ["--root", winFixture.desk], env: process.env, io: winIo,
    runWorker: async () => ({ result: "blocked", reason: "admission_blocked", unpushed: 1 }),
  }), 1)
  assert.doesNotMatch(winOut.stderr, /\\Users\\alice\\desk/u, `Windows recovery path must not leak mangled into stderr:\n${winOut.stderr}`)
  assert.equal((winOut.stderr.match(/sync-push\.js/gu) ?? []).length, 2, `expected only CLI name + single Fix command:\n${winOut.stderr}`)

  // POSIX path containing a colon.
  const colonRoot = "/tmp/team:desk/work"
  updateSyncStatus(winFixture.desk, process.env, {
    error: `Resolve the blocking path(s) in tandem-design/headers-model (desk alice), then run ${publicationRecovery(colonRoot, "linux")}: Desk published 1 admissible path(s), while withheld refused path(s) remain only on this local checkout: desks/alice/tandem-design/headers-model/workbench.html`,
  })
  const { out: posixOut, io: posixIo } = cliIo()
  assert.equal(await runSyncPushCli({
    argv: ["--root", winFixture.desk], env: process.env, io: posixIo,
    runWorker: async () => ({ result: "blocked", reason: "admission_blocked", unpushed: 1 }),
  }), 1)
  assert.doesNotMatch(posixOut.stderr, /team:desk/u, `POSIX colon recovery path must not leak mangled into stderr:\n${posixOut.stderr}`)

  // I2 tiny hardening: timed-out second push (`status === null`) inside pushFromCandidate must classify as deadline, not admission_blocked.
  const timedOut = await mkCrewFixture({ prPolicy: false })
  await commitFiles(timedOut.elsewhere, { "elsewhere-only.md": "remote\n" }, "elsewhere")
  git(timedOut.elsewhere, ["push", "-q", "origin", "main"])
  await commitFiles(timedOut.desk, { "desks/alice/track-a/t1/workbench.html": "<html>bad</html>\n" }, "local html")
  let pushCall = 0
  const timeoutSecondPush = (cmd, args, opts) => {
    if (cmd === "git" && args.includes("push")) {
      pushCall += 1
      if (pushCall === 1) return { status: 1, stdout: "", stderr: "pre-push hook refused without structured marker" }
      return { status: null, stdout: "", stderr: "cit.context-guard.tree/1\n::error::desks/alice/track-a/t1/workbench.html: timed out while checking" }
    }
    return spawnSync(cmd, args, opts)
  }
  const toRes = deliver({ root: timedOut.desk, env: process.env, spawnGit: timeoutSecondPush })
  assert.equal(toRes.state, "failed")
  assert.equal(toRes.reason, "deadline", `timed-out second push must report deadline, not admission_blocked: ${JSON.stringify(toRes)}`)
})

test("Wave2 edges: C4 revert/delete/mode/binary/corrupt/faults and C2 promoted early-failure/stale-receipt/rebase-rollback", async () => {
  // C4 local revert (L === O) clears cleanly while preserving upstream's edit.
  const rev = await mkCrewFixture({ prPolicy: false })
  await commitFiles(rev.elsewhere, { "desks/alice/track-a/t1/config.txt": "base\n" }, "seed")
  git(rev.elsewhere, ["push", "-q", "origin", "main"])
  git(rev.desk, ["pull", "-q", "--ff-only"])
  await commitFiles(rev.desk, {
    "desks/alice/track-a/t1/config.txt": "FORBIDDEN_CONTENT_MARKER\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- rev-ok\n",
  }, "c1")
  assert.equal((await runPushWorker({ root: rev.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })).result, "blocked")
  git(rev.elsewhere, ["pull", "-q", "--ff-only"])
  await commitFiles(rev.elsewhere, { "desks/alice/track-a/t1/config.txt": "upstream-v2\n" }, "upstream v2")
  git(rev.elsewhere, ["push", "-q", "origin", "main"])
  await commitFiles(rev.desk, { "desks/alice/track-a/t1/config.txt": "base\n" }, "revert to base")
  assert.equal((await runPushWorker({ root: rev.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })).result, "ok")
  assert.equal(bare(rev.origin, ["show", "main:desks/alice/track-a/t1/config.txt"]), "upstream-v2\n")

  // C4 delete/modify on .md, binary NUL in .md, mode mismatch on .md, corrupt frontmatter on add/add .md, and git faults all stay conflict/fail-closed.
  const delMd = await mkCrewFixture({ prPolicy: false })
  await commitFiles(delMd.elsewhere, { "desks/alice/track-a/t1/notes.md": "v0\n" }, "seed md")
  git(delMd.elsewhere, ["push", "-q", "origin", "main"])
  git(delMd.desk, ["pull", "-q", "--ff-only"])
  await commitFiles(delMd.desk, {
    "desks/alice/track-a/t1/notes.md": "v0\nFORBIDDEN_CONTENT_MARKER\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- del-ok\n",
  }, "c1 md")
  assert.equal((await runPushWorker({ root: delMd.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })).result, "blocked")
  git(delMd.elsewhere, ["pull", "-q", "--ff-only"])
  await commitFiles(delMd.elsewhere, { "desks/alice/track-a/t1/notes.md": "v0\nremote-keep\n" }, "remote edit")
  git(delMd.elsewhere, ["push", "-q", "origin", "main"])
  const qDel = readSyncStatus({ root: delMd.desk, env: process.env }).quarantine
  // Git faults during post-replay reconciliation: ls-tree, cat-file, hash-object, write-tree.
  for (const [label, matchArgs, targetHit, expectReason] of [
    ["ls-tree-replayed", (a) => a.includes("ls-tree") && a.includes("desks/alice/track-a/t1/notes.md"), 3, "replay_failed"],
    ["cat-file", (a) => a.includes("cat-file") && a.includes("blob"), 1, "conflict"],
    ["hash-object", (a) => a.includes("hash-object"), 1, "conflict"],
    ["write-tree-reconcile", (a) => a.includes("write-tree"), 2, "replay_failed"],
  ]) {
    let seen = 0
    const res = deliver({
      root: delMd.desk, env: process.env, quarantine: qDel,
      spawnGit: (cmd, args, opts) => {
        if (cmd === "git" && matchArgs(args)) {
          seen += 1
          if (seen === targetHit) return { status: 1, stdout: "", stderr: "injected fault" }
        }
        return spawnSync(cmd, args, opts)
      },
    })
    assert.ok(seen >= targetHit, `${label} must actually trigger the injected fault (seen=${seen})`)
    assert.equal(res.state, "failed", `${label} must fail safely`)
    assert.equal(res.reason, expectReason, `${label} reason mismatch: ${JSON.stringify(res)}`)
  }
  // Delete locally -> modify/delete must remain conflict.
  await commitFiles(delMd.desk, { "desks/alice/track-a/t1/notes.md": null }, "delete md")
  assert.equal((await runPushWorker({ root: delMd.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })).result, "blocked")
  assert.match(bare(delMd.origin, ["show", "main:desks/alice/track-a/t1/notes.md"]), /remote-keep/u)
  // Binary NUL byte in .md -> must remain conflict.
  await commitFiles(delMd.desk, { "desks/alice/track-a/t1/notes.md": "v0\n\0binary\n" }, "nul md")
  assert.equal((await runPushWorker({ root: delMd.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })).result, "blocked")
  // Corrupt frontmatter on .md -> mergeDeskText returns null -> must remain conflict.
  await commitFiles(delMd.desk, { "desks/alice/track-a/t1/notes.md": "---\nunterminated\n" }, "corrupt fm")
  assert.equal((await runPushWorker({ root: delMd.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })).result, "blocked")
  // Mode mismatch (100755 vs 100644) on .md -> must remain conflict (also covers ontoBase mode mismatch when restored).
  await commitFiles(delMd.desk, { "desks/alice/track-a/t1/notes.md": "v0\nclean-exec\n" }, "clean md")
  git(delMd.desk, ["update-index", "--chmod=+x", "desks/alice/track-a/t1/notes.md"])
  git(delMd.desk, ["commit", "-q", "-m", "chmod +x md"])
  assert.equal((await runPushWorker({ root: delMd.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })).result, "blocked")
  // Executable mode on both remote and local while ontoBase was 100644 -> ontoBase mode mismatch stays conflict.
  git(delMd.elsewhere, ["update-index", "--chmod=+x", "desks/alice/track-a/t1/notes.md"])
  git(delMd.elsewhere, ["commit", "-q", "-m", "remote chmod +x"])
  git(delMd.elsewhere, ["push", "-q", "origin", "main"])
  assert.equal((await runPushWorker({ root: delMd.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })).result, "blocked")

  // Add/add .md (`ontoBase === null`) with non-conflicting content merges cleanly once repaired.
  const addMd = await mkCrewFixture({ prPolicy: false })
  await commitFiles(addMd.desk, {
    "desks/alice/track-a/t1/fresh.md": "FORBIDDEN_CONTENT_MARKER\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- add-ok\n",
  }, "c1 add fresh")
  assert.equal((await runPushWorker({ root: addMd.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })).result, "blocked")
  git(addMd.elsewhere, ["pull", "-q", "--ff-only"])
  await commitFiles(addMd.elsewhere, { "desks/alice/track-a/t1/fresh.md": "remote-added\n" }, "remote add fresh")
  git(addMd.elsewhere, ["push", "-q", "origin", "main"])
  await commitFiles(addMd.desk, { "desks/alice/track-a/t1/fresh.md": "local-repaired\n" }, "local repair fresh")
  assert.equal((await runPushWorker({ root: addMd.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })).result, "ok")
  const mergedAdd = bare(addMd.origin, ["show", "main:desks/alice/track-a/t1/fresh.md"])
  assert.match(mergedAdd, /remote-added/u)
  assert.match(mergedAdd, /local-repaired/u)

  // C1 + C2 + C4 combined: async promotion of coupled 0%-similarity move preserves couplings, stale pending receipts are ignored,
  // promoted early failure preserves paths/blocking & retires atomically, and rebaseSave rolls back tentative receipt when PR creation fails.
  const comb = await mkCrewFixture({ prPolicy: true })
  const server = prPublicationServer(comb)
  await commitFiles(comb.elsewhere, { "desks/alice/tandem-design/headers-model/spec.md": "original spec bytes alpha beta\n" }, "seed spec")
  git(comb.elsewhere, ["push", "-q", "origin", "main"])
  git(comb.desk, ["pull", "-q", "--ff-only"])
  await commitFiles(comb.desk, {
    "desks/alice/tandem-design/headers-model/spec.md": null,
    "desks/alice/tandem-design/headers-model/workbench.html": "<html>completely different 123456789</html>\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- comb1\n",
  }, "c1 coupled move + bob")
  let checksPending = true
  let failPush = false
  let failView = false
  const combSpawn = (cmd, args, opts) => {
    if (cmd === "git" && failPush && args.includes("push")) return { status: 1, stdout: "", stderr: "push deterministically refused before PR" }
    if (cmd === "gh" && failView && args[0] === "pr" && args[1] === "list") return { status: 1, stdout: "", stderr: "api unavailable" }
    if (cmd === "gh" && args.some((a) => a.includes("/check-runs?"))) {
      return {
        status: 0, stderr: "",
        stdout: JSON.stringify([{ check_runs: [{ id: 401, name: "workspace-policy", status: checksPending ? "in_progress" : "completed", conclusion: checksPending ? null : "success" }] }]),
      }
    }
    return server.spawnGit(cmd, args, opts)
  }
  const r1 = deliver({ root: comb.desk, env: process.env, publicationClock: server.clock, spawnGit: combSpawn })
  assert.equal(r1.state, "failed")
  assert.equal(r1.publication?.pending_checks, true)
  const [p1] = readPendingIsolations({ root: comb.desk, env: process.env })
  assert.ok(p1.couplings.length > 0, "pending receipt must persist couplings")

  // rebaseSave rollback on confirmed nonpublication (`pushRefused: true`) on a conflicting pending PR: tentative rebased receipt is removed, p1 remains.
  await commitFiles(comb.elsewhere, { "desks/bob/track-b/good-task/elsewhere-note.md": "bump\n" }, "bump main")
  git(comb.elsewhere, ["push", "-q", "origin", "main"])
  failPush = true
  const conflictingSpawn = (cmd, args, opts) => {
    if (cmd === "gh" && args[0] === "pr" && args[1] === "view") {
      const orig = server.spawnGit(cmd, args, opts)
      const data = JSON.parse(orig.stdout)
      return { status: 0, stdout: JSON.stringify({ ...data, mergeable: "CONFLICTING" }), stderr: "" }
    }
    return combSpawn(cmd, args, opts)
  }
  settleSaves({ root: comb.desk, env: process.env, spawnGit: conflictingSpawn, clock: server.clock })
  assert.deepEqual(readPendingIsolations({ root: comb.desk, env: process.env }).map((e) => e.candidate), [p1.candidate])
  failPush = false

  // Merge PR #1 via relay, add a second receipt with a non-ancestor base_head (ignored by promotePendingIsolation), then fail PR list on Run 2 (early failure after promotion).
  bare(comb.origin, ["update-ref", "refs/heads/main", p1.candidate])
  const olderCommit = bare(comb.origin, ["rev-parse", "main~1"]).trim()
  recordPendingIsolation({ root: comb.desk, env: process.env, entry: { ...p1, candidate: olderCommit, base_head: "0".repeat(40) } })
  // Commit Bob run2 so Run 2 promotes p1 and then hits a transient gh failure (early failure after promotion!).
  await commitFiles(comb.desk, { "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- comb1\n- comb2\n" }, "bob comb2")
  checksPending = false
  failView = true
  const wEarly = await runPushWorker({ root: comb.desk, env: process.env, clock: instantClock, publicationClock: server.clock, debounceMs: 0, spawnGit: combSpawn, fileProblem() {} })
  assert.equal(wEarly.result, "blocked")
  const stEarly = readSyncStatus({ root: comb.desk, env: process.env })
  assert.equal(stEarly.partial_delivery, true, "promoted early failure must persist partial_delivery")
  assert.ok(stEarly.paths.includes("desks/alice/tandem-design/headers-model/workbench.html"), "promoted early failure must retain paths")
  assert.ok(stEarly.paths.includes("desks/alice/tandem-design/headers-model/spec.md"), "promoted early failure must retain coupled spec.md")
  assert.ok(stEarly.quarantine?.couplings?.length > 0, "async promotion must preserve couplings")
  assert.ok(!readPendingIsolations({ root: comb.desk, env: process.env }).some((e) => e.candidate === p1.candidate), "promoted receipt must be retired atomically once durable status writes")
  assert.ok(readPendingIsolations({ root: comb.desk, env: process.env }).some((e) => e.candidate === olderCommit), "unknown non-ancestor receipt must not be blanket-wiped")

  // Re-record stale p1 (already ancestor of activeQuarantine.remote_tip) AND an older-base_head receipt; both must be ignored when activeQuarantine !== null.
  failView = false
  recordPendingIsolation({ root: comb.desk, env: process.env, entry: p1 })
  recordPendingIsolation({ root: comb.desk, env: process.env, entry: { ...p1, candidate: olderCommit, base_head: olderCommit } })
  // Also upstream-edit spec.md while coupled quarantine is active, then run Bob comb2 -> partial delivery with remote conflict preserves couplings!
  git(comb.elsewhere, ["fetch", "-q", "origin"])
  git(comb.elsewhere, ["reset", "--hard", "-q", "origin/main"])
  await commitFiles(comb.elsewhere, { "desks/alice/tandem-design/headers-model/spec.md": "upstream edited spec\n" }, "upstream edit spec")
  git(comb.elsewhere, ["push", "-q", "origin", "main"])
  const wComb2 = await runPushWorker({ root: comb.desk, env: process.env, clock: instantClock, publicationClock: server.clock, debounceMs: 0, spawnGit: combSpawn, fileProblem() {} })
  assert.equal(wComb2.result, "blocked")
  assert.match(bare(comb.origin, ["show", "main:desks/bob/track-b/good-task/task.md"]), /- comb2/u)
  assert.equal(bare(comb.origin, ["show", "main:desks/alice/tandem-design/headers-model/spec.md"]), "upstream edited spec\n")
  // Repeated remote-conflict partial round must deduplicate couplings by `from\0to` (no linear growth across rounds).
  const couplingsBeforeRepeat = readSyncStatus({ root: comb.desk, env: process.env }).quarantine?.couplings ?? []
  await commitFiles(comb.desk, { "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- comb1\n- comb2\n- comb2b\n" }, "bob comb2b")
  assert.equal((await runPushWorker({ root: comb.desk, env: process.env, clock: instantClock, publicationClock: server.clock, debounceMs: 0, spawnGit: combSpawn, fileProblem() {} })).result, "blocked")
  const couplingsAfterRepeat = readSyncStatus({ root: comb.desk, env: process.env }).quarantine?.couplings ?? []
  assert.equal(couplingsAfterRepeat.length, couplingsBeforeRepeat.length, `repeated remote-conflict partial rounds must not grow couplings: ${JSON.stringify(couplingsAfterRepeat)}`)

  // Repair workbench.html + add bob comb3 while spec.md still has a remote conflict -> initial.ok partial delivery preserves couplings and retires promoted candidate.
  await commitFiles(comb.desk, {
    "desks/alice/tandem-design/headers-model/workbench.html": null,
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- comb1\n- comb2\n- comb3\n",
  }, "repair html + bob comb3 while spec.md conflicts")
  const stBeforeComb3 = readSyncStatus({ root: comb.desk, env: process.env })
  recordPendingIsolation({
    root: comb.desk, env: process.env,
    entry: {
      candidate: stBeforeComb3.quarantine.remote_tip,
      onto: olderCommit,
      base_head: stBeforeComb3.quarantine.base_head,
      delivered: [],
      delivered_paths: ["desks/bob/track-b/good-task/task.md"],
      paths: stBeforeComb3.paths,
      blocking: stBeforeComb3.blocking,
      quarantine_paths: stBeforeComb3.quarantine.paths,
      withheld_commits: stBeforeComb3.quarantine.withheld_commits,
      skipped_commits: [],
      couplings: stBeforeComb3.quarantine.couplings,
    },
  })
  // Pass quarantine=null so deliver promotes the receipt and then lands comb3 via initial.ok with remoteQuarantineConflicts on spec.md.
  const rComb3 = deliver({ root: comb.desk, env: process.env, delivered: stBeforeComb3.delivered, quarantine: null, publicationClock: server.clock, spawnGit: combSpawn })
  assert.equal(rComb3.state, "partial")
  assert.equal(rComb3.reason, "conflict")
  assert.deepEqual(rComb3.paths, ["desks/alice/tandem-design/headers-model/spec.md"])
  assert.ok(rComb3.retire_pending.includes(stBeforeComb3.quarantine.remote_tip))
})

// Admission-refusal isolation: Wave-4 structural-invariant regressions part 1
// (A transitive coupling, B ancestry-maximal/ambiguous receipts, D internal partial attribution) (#2496, #2506).

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { mkdirSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { spawnSync } from "node:child_process"
import { deliver } from "../../../../../plugins/desk/mcp/src/runtime/deliver.js"
import {
  readSyncStatus,
  runPushWorker,
} from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import {
  clearPendingIsolation,
  readPendingIsolations,
  recordPendingIsolation,
} from "../../../../../plugins/desk/mcp/src/runtime/unmerged-saves.js"
import {
  bare,
  commitFiles,
  git,
  instantClock,
  mkCrewFixture,
  prPublicationServer,
} from "./_admission_isolation_helpers.js"

// ---------------------------------------------------------------------------
// 11. Wave-4 structural-invariant regressions part 1 (A transitive coupling graph,
//     B ancestry-maximal / incomparable fail-closed / selective retirement,
//     D atomic partial attribution across internal continue rounds).
// ---------------------------------------------------------------------------

test("Wave4 A: multi-hop transitive move (spec -> oldHTML -> movedHTML) preserves spec on same-push and cross-round, retains couplings on conflict-partial, and guards empty inspectCommits", async () => {
  // Subcase A1: same-push 2-hop move `spec.md -> old/workbench.html -> moved-track/workbench.html` (`old/workbench.html` absent from final diff).
  const samePush = await mkCrewFixture({ prPolicy: false })
  const seedSpec = "original spec bytes alpha beta gamma delta\n"
  await commitFiles(samePush.elsewhere, { "desks/alice/track-a/t1/spec.md": seedSpec }, "seed spec")
  git(samePush.elsewhere, ["push", "-q", "origin", "main"])
  git(samePush.desk, ["pull", "-q", "--ff-only"])

  await commitFiles(samePush.desk, {
    "desks/alice/track-a/t1/spec.md": null,
    "desks/alice/track-a/t1/workbench.html": "<html><body>completely different markup 0123456789 xyzzy</body></html>\n",
  }, "c1 rewritten move spec -> old html")
  mkdirSync(path.join(samePush.desk, "desks/alice/moved-track/t1"), { recursive: true })
  git(samePush.desk, ["mv", "desks/alice/track-a/t1/workbench.html", "desks/alice/moved-track/t1/workbench.html"])
  git(samePush.desk, ["commit", "-q", "-m", "c2 move html to moved-track"])
  await commitFiles(samePush.desk, {
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- same-push-bob\n",
  }, "c3 bob allowed")

  const rSame = await runPushWorker({ root: samePush.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })
  assert.equal(rSame.result, "blocked")
  assert.match(bare(samePush.origin, ["show", "main:desks/bob/track-b/good-task/task.md"]), /- same-push-bob/u)
  assert.equal(
    spawnSync("git", [`--git-dir=${samePush.origin}`, "cat-file", "-e", "main:desks/alice/track-a/t1/spec.md"]).status,
    0,
    "same-push 2-hop move must NOT delete spec.md on origin",
  )
  assert.equal(bare(samePush.origin, ["show", "main:desks/alice/track-a/t1/spec.md"]), seedSpec)
  const stSame = readSyncStatus({ root: samePush.desk, env: process.env })
  assert.ok(stSame.paths.includes("desks/alice/moved-track/t1/workbench.html"))
  assert.ok(stSame.paths.includes("desks/alice/track-a/t1/spec.md"))
  assert.ok(
    stSame.quarantine?.couplings?.some((c) => c.from === "desks/alice/moved-track/t1/workbench.html" && c.to === "desks/alice/track-a/t1/spec.md"),
    `persisted coupling must connect refused seed -> spec.md directly: ${JSON.stringify(stSame.quarantine?.couplings)}`,
  )

  // Subcase A2: cross-round 2-hop move (Run 1 quarantines old/workbench.html + spec.md; Run 2 moves old/workbench.html -> moved-track/workbench.html + Bob).
  const crossRound = await mkCrewFixture({ prPolicy: false })
  await commitFiles(crossRound.elsewhere, { "desks/alice/track-a/t1/spec.md": seedSpec }, "seed spec")
  git(crossRound.elsewhere, ["push", "-q", "origin", "main"])
  git(crossRound.desk, ["pull", "-q", "--ff-only"])

  await commitFiles(crossRound.desk, {
    "desks/alice/track-a/t1/spec.md": null,
    "desks/alice/track-a/t1/workbench.html": "<html><body>completely different markup 0123456789 xyzzy</body></html>\n",
  }, "c1 rewritten move")
  await commitFiles(crossRound.desk, { "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- cr1\n" }, "bob1")
  assert.equal((await runPushWorker({ root: crossRound.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })).result, "blocked")
  assert.equal(bare(crossRound.origin, ["show", "main:desks/alice/track-a/t1/spec.md"]), seedSpec)

  mkdirSync(path.join(crossRound.desk, "desks/alice/moved-track/t1"), { recursive: true })
  git(crossRound.desk, ["mv", "desks/alice/track-a/t1/workbench.html", "desks/alice/moved-track/t1/workbench.html"])
  git(crossRound.desk, ["commit", "-q", "-m", "c2 move html across tracks"])
  await commitFiles(crossRound.desk, { "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- cr1\n- cr2\n" }, "bob2")
  assert.equal((await runPushWorker({ root: crossRound.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })).result, "blocked")
  assert.match(bare(crossRound.origin, ["show", "main:desks/bob/track-b/good-task/task.md"]), /- cr2/u)
  assert.equal(
    spawnSync("git", [`--git-dir=${crossRound.origin}`, "cat-file", "-e", "main:desks/alice/track-a/t1/spec.md"]).status,
    0,
    "cross-round 2-hop move must NOT delete spec.md on origin",
  )

  // Subcase A3: conflict-partial return on initial.ok preserves couplings, and empty inspectCommits never runs git log --stdin on HEAD.
  git(crossRound.elsewhere, ["pull", "-q", "--ff-only"])
  await commitFiles(crossRound.elsewhere, { "desks/alice/track-a/t1/spec.md": "upstream edited spec\n" }, "upstream spec edit")
  git(crossRound.elsewhere, ["push", "-q", "origin", "main"])
  await commitFiles(crossRound.desk, {
    "desks/alice/moved-track/t1/workbench.html": null,
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- cr1\n- cr2\n- cr3\n",
  }, "delete html + bob3 while spec conflicts")
  const stBeforeConflictPartial = readSyncStatus({ root: crossRound.desk, env: process.env })
  const conflictPartialOut = deliver({ root: crossRound.desk, env: process.env, delivered: stBeforeConflictPartial.delivered, quarantine: stBeforeConflictPartial.quarantine })
  assert.equal(conflictPartialOut.state, "partial")
  assert.equal(conflictPartialOut.reason, "conflict")
  assert.ok(conflictPartialOut.quarantine.couplings?.length > 0, `initial.ok conflict-partial must retain couplings: ${JSON.stringify(conflictPartialOut.quarantine)}`)

  // Empty inspectCommits guard: checkpoint with withheld_commits=[] and no newCommits must not run `git log --stdin` on HEAD.
  const emptyLog = await mkCrewFixture({ prPolicy: false })
  await commitFiles(emptyLog.desk, {
    "desks/alice/track-a/t1/workbench.html": "<html>bad</html>\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- e1\n",
  }, "e1")
  assert.equal((await runPushWorker({ root: emptyLog.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })).result, "blocked")
  const qEmpty = { ...readSyncStatus({ root: emptyLog.desk, env: process.env }).quarantine, withheld_commits: [] }
  let emptyStdinLogCalls = 0
  const emptyRes = deliver({
    root: emptyLog.desk, env: process.env, quarantine: qEmpty,
    spawnGit: (cmd, args, opts) => {
      if (cmd === "git" && args.includes("log") && args.includes("--stdin")) emptyStdinLogCalls += 1
      return spawnSync(cmd, args, opts)
    },
  })
  assert.equal(emptyRes.state, "failed")
  assert.equal(emptyStdinLogCalls, 0, "empty inspectCommits must not invoke git log --stdin")
})

test("Wave4 B1: ancestry-maximal promotion prefers I2(base=C4) over appended older I1_rebased(base=C2) and retires both without replaying C3/C4", async () => {
  const shared = await mkCrewFixture({ prPolicy: true })
  const server = prPublicationServer(shared)
  let checksPending = true
  const dynSpawn = (cmd, args, opts) => {
    if (cmd === "gh" && args.some((a) => a.includes("/check-runs?"))) {
      return {
        status: 0, stderr: "",
        stdout: JSON.stringify([{
          check_runs: [{
            id: 501, name: "workspace-policy",
            status: checksPending ? "in_progress" : "completed",
            conclusion: checksPending ? null : "success",
          }],
        }]),
      }
    }
    return server.spawnGit(cmd, args, opts)
  }

  // C1 mixed html + config v1; C2 config v2.
  await commitFiles(shared.desk, {
    "desks/alice/tandem-design/headers-model/workbench.html": "<html>bad</html>\n",
    "desks/alice/tandem-design/headers-model/config.json": "{\"v\":1}\n",
  }, "c1 mixed")
  const c1 = git(shared.desk, ["rev-parse", "HEAD"]).trim()
  await commitFiles(shared.desk, { "desks/alice/tandem-design/headers-model/config.json": "{\"v\":2}\n" }, "c2 v2")
  const c2 = git(shared.desk, ["rev-parse", "HEAD"]).trim()

  // Open pending PR #1 (I1, base=C2, v2).
  const r1 = deliver({ root: shared.desk, env: process.env, publicationClock: server.clock, spawnGit: dynSpawn })
  assert.equal(r1.state, "failed")
  const [p1] = readPendingIsolations({ root: shared.desk, env: process.env })

  // C3 config v3; C4 config v4.
  await commitFiles(shared.desk, { "desks/alice/tandem-design/headers-model/config.json": "{\"v\":3}\n" }, "c3 v3")
  const c3 = git(shared.desk, ["rev-parse", "HEAD"]).trim()
  await commitFiles(shared.desk, { "desks/alice/tandem-design/headers-model/config.json": "{\"v\":4}\n" }, "c4 v4")
  const c4 = git(shared.desk, ["rev-parse", "HEAD"]).trim()

  // Open pending PR #2 (I2, base=C4, v4) — appended after I1.
  const r2 = deliver({ root: shared.desk, env: process.env, publicationClock: server.clock, spawnGit: dynSpawn })
  assert.equal(r2.state, "failed")
  const pending2 = readPendingIsolations({ root: shared.desk, env: process.env })
  const p2 = pending2.find((e) => e.base_head === c4)
  assert.ok(p2 !== undefined)

  // Merge I1 (v2) onto origin/main first, then merge I2 (v4) via merge commit so BOTH I1 and I2 are ancestors of origin/main,
  // AND re-append older I1_rebased (base=C2) AFTER I2 in pending_isolations (simulating rebaseSave appending older PR at tail)!
  bare(shared.origin, ["update-ref", "refs/heads/main", p1.candidate])
  git(shared.elsewhere, ["fetch", "-q", "origin"])
  git(shared.elsewhere, ["reset", "--hard", "-q", "origin/main"])
  git(shared.elsewhere, ["fetch", "-q", "origin", `refs/heads/desk/publish/${p2.candidate}`])
  // Merge p2 with -X theirs so origin/main has v4 and BOTH p1.candidate and p2.candidate are ancestors of origin/main!
  git(shared.elsewhere, ["merge", "-q", "--no-ff", "-X", "theirs", "-m", "merge I2 over I1", "FETCH_HEAD"])
  git(shared.elsewhere, ["push", "-q", "origin", "main"])
  // Now place p1 AFTER p2 in pending_isolations!
  clearPendingIsolation({ root: shared.desk, env: process.env, candidate: p1.candidate })
  recordPendingIsolation({ root: shared.desk, env: process.env, entry: p1 })
  assert.deepEqual(readPendingIsolations({ root: shared.desk, env: process.env }).map((e) => e.base_head), [c4, c2])

  checksPending = false
  const w = await runPushWorker({ root: shared.desk, env: process.env, clock: instantClock, publicationClock: server.clock, debounceMs: 0, spawnGit: dynSpawn, fileProblem() {} })
  assert.equal(w.result, "blocked")
  assert.equal(bare(shared.origin, ["show", "main:desks/alice/tandem-design/headers-model/config.json"]), "{\"v\":4}\n")
  const st = readSyncStatus({ root: shared.desk, env: process.env })
  assert.notEqual(st.reason, "conflict", `must promote maximal I2(C4) instead of tail I1(C2): ${JSON.stringify(st)}`)
  assert.equal(st.quarantine?.base_head, c4, "must promote C4, not C2")
  assert.ok(st.delivered.includes(c2) && st.delivered.includes(c3) && st.delivered.includes(c4))
  assert.ok(!st.delivered.includes(c1))
  assert.deepEqual(readPendingIsolations({ root: shared.desk, env: process.env }), [], "both chosen I2 and subsumed I1 must retire atomically")
})

test("Wave4 B2: incomparable merged maximal receipts fail closed retaining all receipts; semantic duplicates collapse safely; newer unmerged receipt survives older clear", async () => {
  const shared = await mkCrewFixture({ prPolicy: true })
  const server = prPublicationServer(shared)
  await commitFiles(shared.desk, {
    "desks/alice/tandem-design/headers-model/workbench.html": "<html>bad</html>\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- b2-1\n",
  }, "c1 mixed")
  const c1 = git(shared.desk, ["rev-parse", "HEAD"]).trim()
  let checksPending = true
  const dynSpawn = (cmd, args, opts) => {
    if (cmd === "gh" && args.some((a) => a.includes("/check-runs?"))) {
      return { status: 0, stderr: "", stdout: JSON.stringify([{ check_runs: [{ id: 502, name: "workspace-policy", status: checksPending ? "in_progress" : "completed", conclusion: checksPending ? null : "success" }] }]) }
    }
    return server.spawnGit(cmd, args, opts)
  }
  const r1 = deliver({ root: shared.desk, env: process.env, publicationClock: server.clock, spawnGit: dynSpawn })
  assert.equal(r1.state, "failed")
  const [p1] = readPendingIsolations({ root: shared.desk, env: process.env })

  // Create a second merged commit on origin that is incomparable with p1.candidate (same base_head=c1, different candidate commit) with DIFFERENT semantic quarantine_paths!
  bare(shared.origin, ["update-ref", "refs/heads/main", p1.candidate])
  git(shared.elsewhere, ["fetch", "-q", "origin"])
  git(shared.elsewhere, ["reset", "--hard", "-q", "origin/main"])
  await commitFiles(shared.elsewhere, { "elsewhere-peer.md": "peer\n" }, "peer commit")
  const peerCommit = git(shared.elsewhere, ["rev-parse", "HEAD"]).trim()
  git(shared.elsewhere, ["push", "-q", "origin", "main"])
  git(shared.desk, ["fetch", "-q", "origin"])
  // Peer receipt has same base_head=c1 but DIFFERENT semantic quarantine_paths (incomparable candidate & non-equivalent semantic state!).
  // Use two incomparable sibling commits built on the original base so neither candidate is an ancestor of the other!
  const origBase = bare(shared.origin, ["rev-parse", `${p1.candidate}~1`]).trim()
  const treeB = git(shared.desk, ["rev-parse", `${peerCommit}^{tree}`]).trim()
  const candB = git(shared.desk, ["commit-tree", treeB, "-p", origBase, "-m", "incomparable candidate B"]).trim()
  git(shared.desk, ["push", "-q", "--no-verify", "origin", `${candB}:refs/heads/desk/publish/${candB}`])
  git(shared.elsewhere, ["fetch", "-q", "origin", `refs/heads/desk/publish/${candB}`])
  git(shared.elsewhere, ["merge", "-q", "--no-ff", "-X", "ours", "-m", "merge incomparable candB", "FETCH_HEAD"])
  git(shared.elsewhere, ["push", "-q", "origin", "main"])

  const pIncomp = {
    ...p1,
    candidate: candB,
    quarantine_paths: [{ ...p1.quarantine_paths[0], onto_entry: { mode: "100644", type: "blob", sha: "f".repeat(40) } }],
  }
  recordPendingIsolation({ root: shared.desk, env: process.env, entry: pIncomp })

  // Subcase 1: >=2 genuinely incomparable maximal classes MUST fail closed with publication_blocked naming both SHAs and leave receipts unchanged across retries!
  checksPending = false
  const amb1 = deliver({ root: shared.desk, env: process.env, publicationClock: server.clock, spawnGit: dynSpawn })
  assert.equal(amb1.state, "failed", `incomparable merged maxima must fail closed: ${JSON.stringify(amb1)}`)
  assert.equal(amb1.reason, "publication_blocked")
  assert.ok(amb1.error.includes(p1.candidate.slice(0, 12)) && amb1.error.includes(candB.slice(0, 12)), `error must name ambiguous SHAs: ${amb1.error}`)
  assert.equal(readPendingIsolations({ root: shared.desk, env: process.env }).length, 2, "must leave all receipts unchanged on ambiguity")
  const amb2 = deliver({ root: shared.desk, env: process.env, quarantine: { base_head: c1, remote_tip: origBase, paths: p1.quarantine_paths, withheld_commits: [c1], skipped_commits: [] }, publicationClock: server.clock, spawnGit: dynSpawn })
  assert.equal(amb2.state, "failed")
  assert.notEqual(amb2.quarantine, null)
  assert.equal(readPendingIsolations({ root: shared.desk, env: process.env }).length, 2, "retry must remain deterministic without flip-flop")

  // Subcase 1b: same base_head where a newer merged candidate descends from an older merged candidate (strict candidate ancestry subsumption).
  const childCand = git(shared.desk, ["commit-tree", treeB, "-p", candB, "-m", "descendant candidate of candB"]).trim()
  git(shared.desk, ["push", "-q", "--no-verify", "origin", `${childCand}:refs/heads/desk/publish/${childCand}`])
  git(shared.elsewhere, ["fetch", "-q", "origin", `refs/heads/desk/publish/${childCand}`])
  git(shared.elsewhere, ["merge", "-q", "--no-ff", "-X", "ours", "-m", "merge childCand", "FETCH_HEAD"])
  git(shared.elsewhere, ["push", "-q", "origin", "main"])
  clearPendingIsolation({ root: shared.desk, env: process.env, candidate: p1.candidate })
  recordPendingIsolation({ root: shared.desk, env: process.env, entry: { ...pIncomp, candidate: childCand } })
  const subCandRes = deliver({ root: shared.desk, env: process.env, publicationClock: server.clock, spawnGit: dynSpawn })
  assert.equal(subCandRes.quarantine?.remote_tip, childCand, "descendant candidate must strictly subsume ancestor candidate on same base_head")
  assert.ok(subCandRes.retire_pending.includes(candB) && subCandRes.retire_pending.includes(childCand))
  clearPendingIsolation({ root: shared.desk, env: process.env, candidate: childCand })
  recordPendingIsolation({ root: shared.desk, env: process.env, entry: p1 })

  // Subcase 2: semantic duplicate (same base_head + identical quarantine_paths incl. onto_entry, withheld, delivered, skipped, couplings) collapses safely!
  recordPendingIsolation({ root: shared.desk, env: process.env, entry: { ...p1, candidate: candB } })
  // Also add a newer UNMERGED receipt (candidate not ancestor of onto) -> must survive older quarantine clear!
  const unmergedCand = git(shared.desk, ["commit-tree", treeB, "-p", origBase, "-m", "unmerged future candidate"]).trim()
  recordPendingIsolation({ root: shared.desk, env: process.env, entry: { ...p1, candidate: unmergedCand, base_head: c1 } })

  // Repair workbench.html and run worker: semantic duplicates [p1, candB] collapse & retire cleanly, while unmergedCand SURVIVES quarantine clear!
  await commitFiles(shared.desk, { "desks/alice/tandem-design/headers-model/workbench.html": null }, "repair html")
  const cleared = await runPushWorker({ root: shared.desk, env: process.env, clock: instantClock, publicationClock: server.clock, debounceMs: 0, spawnGit: dynSpawn, fileProblem() {} })
  assert.equal(cleared.result, "ok", `semantic duplicates must collapse and allow clean clear: ${JSON.stringify(cleared)}`)
  assert.equal(readSyncStatus({ root: shared.desk, env: process.env }).quarantine, null)
  assert.deepEqual(
    readPendingIsolations({ root: shared.desk, env: process.env }).map((e) => e.candidate),
    [unmergedCand],
    "newer/unmerged receipt must NEVER be wiped by blanket pending_isolations: [] on quarantine clear",
  )
})

test("Wave4 D: mid-push partial continue followed by offline round preserves paths and blocking", async () => {
  // Invariant D: mid-push commit triggers internal deliverUntilDone `continue`, then Round 1 fails offline -> paths and blocking MUST survive!
  const dFix = await mkCrewFixture({ prPolicy: false })
  await commitFiles(dFix.desk, {
    "desks/alice/tandem-design/headers-model/workbench.html": "<html>bad</html>\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- d-round0\n",
  }, "c1 mixed")
  let midPushInjected = false
  let fetchCount = 0
  const midPushOfflineSpawn = (cmd, args, opts) => {
    if (cmd === "git" && args.includes("fetch")) {
      fetchCount += 1
      if (fetchCount >= 2) return { status: 128, stdout: "", stderr: "fatal: Could not resolve host: github.com" }
    }
    const res = spawnSync(cmd, args, opts)
    // Right after Round 0's isolated direct push succeeds, inject a local commit so deliverUntilDone hits `continue` into Round 1!
    if (!midPushInjected && cmd === "git" && args.includes("push") && res.status === 0) {
      midPushInjected = true
      writeFileSync(path.join(dFix.desk, "desks/bob/track-b/good-task/task.md"), "---\ntitle: Good\nstatus: doing\n---\n\n- d-round0\n- d-round1\n")
      git(dFix.desk, ["add", "--", "desks/bob/track-b/good-task/task.md"])
      git(dFix.desk, ["commit", "-q", "-m", "mid-push commit before round 1 offline", "--", "desks/bob/track-b/good-task/task.md"])
    }
    return res
  }
  const dWorker = await runPushWorker({ root: dFix.desk, env: process.env, clock: instantClock, debounceMs: 0, retryDelaysMs: [], spawnGit: midPushOfflineSpawn, fileProblem() {} })
  assert.equal(dWorker.result, "blocked")
  assert.equal(midPushInjected, true)
  const stD = readSyncStatus({ root: dFix.desk, env: process.env })
  assert.equal(stD.partial_delivery, true, "partial_delivery must survive mid-push continue -> offline round")
  assert.notEqual(stD.quarantine, null)
  assert.deepEqual(stD.paths, ["desks/alice/tandem-design/headers-model/workbench.html"], `paths must survive mid-push continue -> offline round: ${JSON.stringify(stD.paths)}`)
  assert.equal(stD.blocking.length, 1, `blocking must survive mid-push continue -> offline round: ${JSON.stringify(stD.blocking)}`)
  assert.equal(stD.blocking[0].task, "tandem-design/headers-model")
  assert.ok(stD.last_delivered_paths_count >= 1)
})


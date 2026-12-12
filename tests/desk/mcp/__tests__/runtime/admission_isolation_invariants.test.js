// Admission-refusal isolation: Wave-4 structural-invariant regressions (A transitive coupling,
// B ancestry-maximal/ambiguous receipts, C unified synthetic publisher/cap, D internal partial attribution) (#2496, #2506).

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { spawnSync } from "node:child_process"
import { deliver } from "../../../../../plugins/desk/mcp/src/runtime/deliver.js"
import {
  readSyncStatus,
  runPushWorker,
  updateSyncStatus,
} from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import {
  clearPendingIsolation,
  readPendingIsolations,
  recordPendingIsolation,
  settleSaves,
} from "../../../../../plugins/desk/mcp/src/runtime/unmerged-saves.js"
import {
  addEmptyCommits,
  bare,
  commitFiles,
  git,
  instantClock,
  mkCrewFixture,
  prPublicationServer,
} from "./_admission_isolation_helpers.js"

// ---------------------------------------------------------------------------
// 11. Wave-4 structural-invariant regressions (A transitive coupling graph,
//     B ancestry-maximal / incomparable fail-closed / selective retirement,
//     C unified synthetic publisher / uncertain readback / strict cap,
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

test("Wave4 C1: >200 in-place repairedCommit PR timeout records full receipt and promotes cleanly on async merge without replaying forbidden C1; activeQuarantine collapsed repair PR does the same", async () => {
  // Part 1: >200 in-place repair collapsed PR times out pending_checks, then merges asynchronously via settleSaves.
  const shared = await mkCrewFixture({ prPolicy: true })
  const server = prPublicationServer(shared)
  let checksPending = true
  const dynSpawn = (cmd, args, opts) => {
    if (cmd === "gh" && args.some((a) => a.includes("/check-runs?"))) {
      return { status: 0, stderr: "", stdout: JSON.stringify([{ check_runs: [{ id: 601, name: "workspace-policy", status: checksPending ? "in_progress" : "completed", conclusion: checksPending ? null : "success" }] }]) }
    }
    return server.spawnGit(cmd, args, opts)
  }
  await commitFiles(shared.elsewhere, { "desks/alice/track-a/t1/config.txt": "v0\n" }, "seed v0")
  git(shared.elsewhere, ["push", "-q", "origin", "main"])
  git(shared.desk, ["pull", "-q", "--ff-only"])
  await commitFiles(shared.desk, { "desks/alice/track-a/t1/config.txt": "FORBIDDEN_CONTENT_MARKER\n" }, "c1 forbidden")
  addEmptyCommits(shared.desk, 203)
  await commitFiles(shared.desk, { "desks/alice/track-a/t1/config.txt": "clean-v2\n" }, "c205 repair")

  const r1 = deliver({ root: shared.desk, env: process.env, publicationClock: server.clock, spawnGit: dynSpawn })
  assert.equal(r1.state, "failed")
  assert.equal(r1.publication?.pending_checks, true)
  const pending205 = readPendingIsolations({ root: shared.desk, env: process.env })
  assert.equal(pending205.length, 1, "repairedCommit must persist a pending full receipt before PR publication")
  assert.deepEqual(pending205[0].quarantine_paths, [])

  // Now checks go green; runPushWorker settles PR onto origin/main, then deliver promotes full receipt without replaying C1!
  checksPending = false
  const w2 = await runPushWorker({ root: shared.desk, env: process.env, clock: instantClock, publicationClock: server.clock, debounceMs: 0, spawnGit: dynSpawn, fileProblem() {} })
  assert.equal(w2.result, "ok", `async merged >200 repairedCommit must promote cleanly without replaying C1: ${JSON.stringify(w2)}`)
  assert.equal(bare(shared.origin, ["show", "main:desks/alice/track-a/t1/config.txt"]), "clean-v2\n")
  assert.equal(readFileSync(path.join(shared.desk, "desks/alice/track-a/t1/config.txt"), "utf8"), "clean-v2\n")
  const st2 = readSyncStatus({ root: shared.desk, env: process.env })
  assert.equal(st2.blocked, false)
  assert.equal(st2.quarantine, null)
  assert.equal(st2.partial_delivery, false)
  assert.deepEqual(readPendingIsolations({ root: shared.desk, env: process.env }), [])

  // Part 2: activeQuarantine collapsed full-repair PR times out pending_checks, then merges asynchronously.
  const qRepair = await mkCrewFixture({ prPolicy: true })
  const qrServer = prPublicationServer(qRepair)
  let qrPending = false
  const qrSpawn = (cmd, args, opts) => {
    if (cmd === "gh" && args.some((a) => a.includes("/check-runs?"))) {
      return { status: 0, stderr: "", stdout: JSON.stringify([{ check_runs: [{ id: 602, name: "workspace-policy", status: qrPending ? "in_progress" : "completed", conclusion: qrPending ? null : "success" }] }]) }
    }
    return qrServer.spawnGit(cmd, args, opts)
  }
  await commitFiles(qRepair.desk, {
    "desks/alice/track-a/t1/notes.md": "line 0\nFORBIDDEN_CONTENT_MARKER\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- qr1\n",
  }, "c1 mixed md")
  assert.equal((await runPushWorker({ root: qRepair.desk, env: process.env, clock: instantClock, publicationClock: qrServer.clock, debounceMs: 0, spawnGit: qrSpawn, fileProblem() {} })).result, "blocked")
  await commitFiles(qRepair.desk, { "desks/alice/track-a/t1/notes.md": "line 0\nrepaired-line\n" }, "c2 repair md")
  qrPending = true
  const stQr1 = readSyncStatus({ root: qRepair.desk, env: process.env })
  const qrTimeout = deliver({ root: qRepair.desk, env: process.env, delivered: stQr1.delivered, quarantine: stQr1.quarantine, publicationClock: qrServer.clock, spawnGit: qrSpawn })
  assert.equal(qrTimeout.state, "failed")
  assert.equal(qrTimeout.publication?.pending_checks, true)
  assert.equal(readPendingIsolations({ root: qRepair.desk, env: process.env }).length, 1, "activeQuarantine collapsed repair PR must persist a pending full receipt")

  qrPending = false
  const qrDone = await runPushWorker({ root: qRepair.desk, env: process.env, clock: instantClock, publicationClock: qrServer.clock, debounceMs: 0, spawnGit: qrSpawn, fileProblem() {} })
  assert.equal(qrDone.result, "ok")
  assert.equal(bare(qRepair.origin, ["show", "main:desks/alice/track-a/t1/notes.md"]), "line 0\nrepaired-line\n")
  assert.equal(readSyncStatus({ root: qRepair.desk, env: process.env }).quarantine, null)
  assert.deepEqual(readPendingIsolations({ root: qRepair.desk, env: process.env }), [])
})

test("Wave4 C2: uncertain post-push readback failure without error.publication retains pending receipt in BOTH deliver and rebaseSave so later relay merge promotes it", async () => {
  // Subcase 1: deliver() pushes branch, `gh pr create` succeeds remotely, readback `gh pr list` returns empty (throws WITHOUT error.publication!).
  const dFix = await mkCrewFixture({ prPolicy: true })
  const dServer = prPublicationServer(dFix)
  let hideReadback = true
  let createdHead = null
  const dSpawn = (cmd, args, opts) => {
    if (cmd === "gh" && args[0] === "pr" && args[1] === "create") {
      const branch = args[args.indexOf("--head") + 1]
      createdHead = branch.split("/").at(-1)
      return dServer.spawnGit(cmd, args, opts)
    }
    if (cmd === "gh" && args[0] === "pr" && args[1] === "list" && hideReadback) {
      return { status: 0, stdout: "[]", stderr: "" }
    }
    return dServer.spawnGit(cmd, args, opts)
  }
  await commitFiles(dFix.desk, {
    "desks/alice/tandem-design/headers-model/workbench.html": "<html>bad</html>\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- unc1\n",
  }, "c1 mixed")
  const dOut = deliver({ root: dFix.desk, env: process.env, publicationClock: dServer.clock, spawnGit: dSpawn })
  assert.equal(dOut.state, "failed")
  assert.equal(dOut.publication, null, "readback failure throws without error.publication")
  assert.ok(createdHead !== null)
  assert.deepEqual(
    readPendingIsolations({ root: dFix.desk, env: process.env }).map((e) => e.candidate),
    [createdHead],
    "deliver must RETAIN pending receipt on uncertain readback failure without error.publication",
  )
  // Later external relay merges that created PR onto origin/main -> next run promotes it cleanly!
  bare(dFix.origin, ["update-ref", "refs/heads/main", createdHead])
  hideReadback = false
  const dPromo = await runPushWorker({ root: dFix.desk, env: process.env, clock: instantClock, publicationClock: dServer.clock, debounceMs: 0, spawnGit: dSpawn, fileProblem() {} })
  assert.equal(dPromo.result, "blocked")
  assert.equal(readSyncStatus({ root: dFix.desk, env: process.env }).partial_delivery, true)
  assert.deepEqual(readPendingIsolations({ root: dFix.desk, env: process.env }), [])

  // Subcase 2: rebaseSave() pushes rebased branch, `gh pr create` succeeds remotely, readback returns empty (NO error.publication) -> MUST retain rebased receipt!
  const rFix = await mkCrewFixture({ prPolicy: true })
  const rServer = prPublicationServer(rFix)
  let rChecksPending = true
  let rHideReadback = false
  let rebasedHead = null
  const rSpawn = (cmd, args, opts) => {
    if (cmd === "gh" && args[0] === "pr" && args[1] === "create") {
      const branch = args[args.indexOf("--head") + 1]
      rebasedHead = branch.split("/").at(-1)
      return rServer.spawnGit(cmd, args, opts)
    }
    if (cmd === "gh" && args[0] === "pr" && args[1] === "list" && rHideReadback) {
      return { status: 0, stdout: "[]", stderr: "" }
    }
    if (cmd === "gh" && args.some((a) => a.includes("/check-runs?"))) {
      return { status: 0, stderr: "", stdout: JSON.stringify([{ check_runs: [{ id: 603, name: "workspace-policy", status: rChecksPending ? "in_progress" : "completed", conclusion: rChecksPending ? null : "success" }] }]) }
    }
    return rServer.spawnGit(cmd, args, opts)
  }
  await commitFiles(rFix.desk, {
    "desks/alice/tandem-design/headers-model/workbench.html": "<html>bad</html>\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- r-unc1\n",
  }, "c1 mixed")
  assert.equal(deliver({ root: rFix.desk, env: process.env, publicationClock: rServer.clock, spawnGit: rSpawn }).state, "failed")
  const [origReceipt] = readPendingIsolations({ root: rFix.desk, env: process.env })
  await commitFiles(rFix.elsewhere, { "elsewhere-bump.md": "bump\n" }, "bump")
  git(rFix.elsewhere, ["push", "-q", "origin", "main"])
  rHideReadback = true
  settleSaves({
    root: rFix.desk, env: process.env, clock: rServer.clock,
    spawnGit: (cmd, args, opts) => {
      if (cmd === "gh" && args[0] === "pr" && args[1] === "view") {
        const orig = rServer.spawnGit(cmd, args, opts)
        return { status: 0, stdout: JSON.stringify({ ...JSON.parse(orig.stdout), mergeable: "CONFLICTING" }), stderr: "" }
      }
      return rSpawn(cmd, args, opts)
    },
  })
  assert.ok(rebasedHead !== null && rebasedHead !== origReceipt.candidate)
  assert.ok(
    readPendingIsolations({ root: rFix.desk, env: process.env }).some((e) => e.candidate === rebasedHead),
    "rebaseSave must RETAIN rebased receipt on uncertain readback failure without error.publication",
  )
  // Later relay merges rebasedHead -> next run promotes it cleanly!
  bare(rFix.origin, ["update-ref", "refs/heads/main", rebasedHead])
  rHideReadback = false
  rChecksPending = false
  const rPromo = await runPushWorker({ root: rFix.desk, env: process.env, clock: instantClock, publicationClock: rServer.clock, debounceMs: 0, spawnGit: rSpawn, fileProblem() {} })
  assert.equal(rPromo.result, "blocked")
  assert.equal(readSyncStatus({ root: rFix.desk, env: process.env }).quarantine?.remote_tip, rebasedHead)
})

test("Wave4 C3-full: full-clear promotion followed by newer-commit offline failure persists quarantine:null, saves delivered, keeps partial_delivery:false, and retains unrelated unmerged receipt", async () => {
  const shared = await mkCrewFixture({ prPolicy: true })
  const server = prPublicationServer(shared)
  let checksPending = false
  const dynSpawn = (cmd, args, opts) => {
    if (cmd === "gh" && args.some((a) => a.includes("/check-runs?"))) {
      return { status: 0, stderr: "", stdout: JSON.stringify([{ check_runs: [{ id: 604, name: "workspace-policy", status: checksPending ? "in_progress" : "completed", conclusion: checksPending ? null : "success" }] }]) }
    }
    return server.spawnGit(cmd, args, opts)
  }
  await commitFiles(shared.desk, {
    "desks/alice/track-a/t1/notes.md": "line 0\nFORBIDDEN_CONTENT_MARKER\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- f1\n",
  }, "c1 mixed")
  const c1 = git(shared.desk, ["rev-parse", "HEAD"]).trim()
  assert.equal((await runPushWorker({ root: shared.desk, env: process.env, clock: instantClock, publicationClock: server.clock, debounceMs: 0, spawnGit: dynSpawn, fileProblem() {} })).result, "blocked")
  await commitFiles(shared.desk, { "desks/alice/track-a/t1/notes.md": "line 0\nclean-repaired\n" }, "c2 repair")
  const c2 = git(shared.desk, ["rev-parse", "HEAD"]).trim()
  checksPending = true
  const st1 = readSyncStatus({ root: shared.desk, env: process.env })
  const tOut = deliver({ root: shared.desk, env: process.env, delivered: st1.delivered, quarantine: st1.quarantine, publicationClock: server.clock, spawnGit: dynSpawn })
  assert.equal(tOut.state, "failed")
  const [fullReceipt] = readPendingIsolations({ root: shared.desk, env: process.env })

  // External relay merges fullReceipt onto origin/main; add an unrelated unmerged receipt; then commit c3 and fail offline on push!
  bare(shared.origin, ["update-ref", "refs/heads/main", fullReceipt.candidate])
  const unrelatedCand = "e".repeat(40)
  recordPendingIsolation({ root: shared.desk, env: process.env, entry: { ...fullReceipt, candidate: unrelatedCand } })
  await commitFiles(shared.desk, { "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- f1\n- f2-offline\n" }, "c3 newer commit")

  const offlinePushSpawn = (cmd, args, opts) => {
    if (cmd === "git" && args.includes("push")) return { status: 128, stdout: "", stderr: "fatal: Could not resolve host: github.com" }
    if (cmd === "gh") return { status: 1, stdout: "", stderr: "network unreachable" }
    return dynSpawn(cmd, args, opts)
  }
  const wOff = await runPushWorker({ root: shared.desk, env: process.env, clock: instantClock, publicationClock: server.clock, debounceMs: 0, retryDelaysMs: [], spawnGit: offlinePushSpawn, fileProblem() {} })
  assert.equal(wOff.result, "blocked")
  const stOff = readSyncStatus({ root: shared.desk, env: process.env })
  assert.equal(stOff.quarantine, null, "full-clear promotion followed by offline failure must persist explicit quarantine: null (not resurrect old Q)")
  assert.equal(stOff.partial_delivery, false, "full-clear promotion must NOT set partial_delivery: true")
  assert.ok(stOff.delivered.includes(c1) && stOff.delivered.includes(c2), `promoted full-clear commits must be saved in delivered: ${JSON.stringify(stOff.delivered)}`)
  assert.deepEqual(
    readPendingIsolations({ root: shared.desk, env: process.env }).map((e) => e.candidate),
    [unrelatedCand],
    "unrelated unmerged receipt must be retained while fullReceipt is retired",
  )
})

test("Wave4 C-cap & D: MAX_PENDING_ISOLATIONS full fails closed before pushing without evicting receipts in BOTH deliver and rebaseSave; mid-push partial continue followed by offline round preserves paths and blocking", async () => {
  // Part 1: Cap full in deliver() and rebaseSave() — never evict unresolved receipts and never push a new candidate!
  const capFix = await mkCrewFixture({ prPolicy: true })
  const capServer = prPublicationServer(capFix)
  const capBase = git(capFix.desk, ["rev-parse", "HEAD"]).trim()
  const seededCandidates = []
  for (let i = 1; i <= 8; i += 1) {
    const cand = `${String(i).padStart(40, "a")}`
    seededCandidates.push(cand)
    recordPendingIsolation({
      root: capFix.desk, env: process.env,
      entry: {
        candidate: cand, onto: capBase, base_head: capBase,
        delivered: [], delivered_paths: [], paths: ["x"], blocking: [],
        quarantine_paths: [{ path: "x", onto_entry: null }], withheld_commits: [], skipped_commits: [],
      },
    })
  }
  assert.equal(readPendingIsolations({ root: capFix.desk, env: process.env }).length, 8)
  await commitFiles(capFix.desk, {
    "desks/alice/tandem-design/headers-model/workbench.html": "<html>bad</html>\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- cap-bob\n",
  }, "c1 mixed under full cap")
  const pushesBefore = capServer.pushes.length
  const capRes = deliver({ root: capFix.desk, env: process.env, publicationClock: capServer.clock, spawnGit: capServer.spawnGit })
  assert.equal(capRes.state, "failed")
  assert.equal(capRes.reason, "publication_blocked")
  assert.match(capRes.error, /8\/8/u)
  // Initial push was refused by guard (1 push); isolated candidate push MUST NOT have been attempted (still 1 push)!
  assert.equal(capServer.pushes.length, pushesBefore + 1, "must fail closed BEFORE pushing new isolated candidate when cap is full")
  assert.deepEqual(
    readPendingIsolations({ root: capFix.desk, env: process.env }).map((e) => e.candidate),
    seededCandidates,
    "all 8 existing unresolved receipts must remain intact without eviction",
  )

  // Cap full in rebaseSave(): seed an unmerged save whose head matches seededCandidates[0], trigger conflict rebase -> must NOT push or evict!
  const capHead = git(capFix.desk, ["commit-tree", git(capFix.desk, ["rev-parse", "HEAD^{tree}"]).trim(), "-p", capBase, "-m", "save head"]).trim()
  // Replace slot 0 with capHead (count stays 8/8!).
  clearPendingIsolation({ root: capFix.desk, env: process.env, candidate: seededCandidates[0] })
  recordPendingIsolation({
    root: capFix.desk, env: process.env,
    entry: {
      candidate: capHead, onto: capBase, base_head: capBase,
      delivered: [], delivered_paths: [], paths: ["x"], blocking: [],
      quarantine_paths: [{ path: "x", onto_entry: null }], withheld_commits: [], skipped_commits: [],
    },
  })
  updateSyncStatus(capFix.desk, process.env, {
    unmerged_saves: [{ url: "https://github.com/example/crew-desk/pull/99", head: capHead, branch: `desk/publish/${capHead}`, base: "main", since: new Date().toISOString() }],
  })
  await commitFiles(capFix.elsewhere, { "elsewhere-cap.md": "bump\n" }, "bump")
  git(capFix.elsewhere, ["push", "-q", "origin", "main"])
  const pushesBeforeRebase = capServer.pushes.length
  const settleCap = settleSaves({
    root: capFix.desk, env: process.env, clock: capServer.clock,
    spawnGit: (cmd, args, opts) => {
      if (cmd === "gh" && args[0] === "pr" && args[1] === "view") {
        return { status: 0, stdout: JSON.stringify({ state: "OPEN", mergeable: "CONFLICTING", baseRefOid: capBase, headRefOid: capHead }), stderr: "" }
      }
      if (cmd === "gh" && args[0] === "pr" && args[1] === "list") return { status: 0, stdout: "[]", stderr: "" }
      return capServer.spawnGit(cmd, args, opts)
    },
  })
  assert.equal(settleCap.rebased.length, 0)
  assert.match(settleCap.errors.join("; "), /8\/8 unresolved publication receipt/u)
  assert.equal(capServer.pushes.length, pushesBeforeRebase, "rebaseSave must NOT push when pending_isolations cap is full")
  assert.equal(readPendingIsolations({ root: capFix.desk, env: process.env }).length, 8)
  assert.ok(readPendingIsolations({ root: capFix.desk, env: process.env }).some((e) => e.candidate === capHead), "existing receipt must not be evicted by rebaseSave cap check")

  // rebaseSave write_failed diagnostic must say could not persist receipt (NOT 0/8 cap).
  const rebaseBlocker = path.join(path.dirname(capFix.desk), "rebase-not-a-dir")
  writeFileSync(rebaseBlocker, "file")
  let armedRebaseWf = false
  let postPruneReads = 0
  const flipRebaseEnv = { ...process.env }
  Object.defineProperty(flipRebaseEnv, "XDG_STATE_HOME", {
    enumerable: true,
    get() {
      if (!armedRebaseWf) return process.env.XDG_STATE_HOME
      postPruneReads += 1
      return postPruneReads > 2 ? rebaseBlocker : process.env.XDG_STATE_HOME
    },
  })
  const settleWf = settleSaves({
    root: capFix.desk, env: flipRebaseEnv, clock: capServer.clock,
    spawnGit: (cmd, args, opts) => {
      if (cmd === "git" && args.includes("prune")) armedRebaseWf = true
      if (cmd === "gh" && args[0] === "pr" && args[1] === "view") {
        return { status: 0, stdout: JSON.stringify({ state: "OPEN", mergeable: "CONFLICTING", baseRefOid: capBase, headRefOid: capHead }), stderr: "" }
      }
      if (cmd === "gh" && args[0] === "pr" && args[1] === "list") return { status: 0, stdout: "[]", stderr: "" }
      return capServer.spawnGit(cmd, args, opts)
    },
  })
  assert.equal(settleWf.rebased.length, 0)
  assert.match(settleWf.errors.join("; "), /could not persist the publication receipt before pushing/u)
  assert.doesNotMatch(settleWf.errors.join("; "), /0\/8/u)

  // Part 2 (Invariant D): mid-push commit triggers internal deliverUntilDone `continue`, then Round 1 fails offline -> paths and blocking MUST survive!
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

  // Part 3: write_failed (unwritable DESK_STATE_DIR), beforePush rollback, repairedCommit/collapsed requalify, and pending.length === 0 selective retirement.
  const wfFix = await mkCrewFixture({ prPolicy: true })
  const wfServer = prPublicationServer(wfFix)
  const blockerFile = path.join(path.dirname(wfFix.desk), "not-a-dir")
  writeFileSync(blockerFile, "file")
  const badStateEnv = { ...process.env, XDG_STATE_HOME: blockerFile }
  await commitFiles(wfFix.desk, {
    "desks/alice/tandem-design/headers-model/workbench.html": "<html>bad</html>\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- wf1\n",
  }, "c1 wf")
  const wfOut = deliver({ root: wfFix.desk, env: badStateEnv, publicationClock: wfServer.clock, spawnGit: wfServer.spawnGit })
  assert.equal(wfOut.state, "failed")
  assert.equal(wfOut.reason, "publication_blocked")
  assert.match(wfOut.error, /could not persist the publication receipt/u)

  // beforePush: true (invalid remote URL) clears tentative receipt cleanly.
  const bpOut = deliver({
    root: wfFix.desk, env: process.env, publicationClock: wfServer.clock,
    spawnGit: (cmd, args, opts) => {
      if (cmd === "git" && args.includes("get-url") && wfServer.pushes.length > 0) return { status: 0, stdout: "ftp://invalid/repo.git\n", stderr: "" }
      return wfServer.spawnGit(cmd, args, opts)
    },
  })
  assert.equal(bpOut.state, "failed")
  assert.deepEqual(readPendingIsolations({ root: wfFix.desk, env: process.env }), [], "beforePush failure must clear tentative receipt")

  // repairedCommit requalify on >200 batch + collapsedSynthetic requalify on activeQuarantine repair.
  const req205 = await mkCrewFixture({ prPolicy: true })
  const reqServer = prPublicationServer(req205)
  await commitFiles(req205.elsewhere, { "desks/alice/track-a/t1/config.txt": "v0\n" }, "seed")
  git(req205.elsewhere, ["push", "-q", "origin", "main"])
  git(req205.desk, ["pull", "-q", "--ff-only"])
  await commitFiles(req205.desk, { "desks/alice/track-a/t1/config.txt": "FORBIDDEN_CONTENT_MARKER\n" }, "c1")
  addEmptyCommits(req205.desk, 203)
  await commitFiles(req205.desk, { "desks/alice/track-a/t1/config.txt": "clean-v2\n" }, "c205")
  let bumped205 = false
  const req205Spawn = (cmd, args, opts) => {
    if (cmd === "gh" && args[0] === "pr" && args[1] === "view" && !bumped205) {
      bumped205 = true
      writeFileSync(path.join(req205.elsewhere, "bump-205.md"), "bump\n")
      git(req205.elsewhere, ["add", "--", "bump-205.md"])
      git(req205.elsewhere, ["commit", "-q", "-m", "bump 205"])
      git(req205.elsewhere, ["push", "-q", "origin", "main"])
    }
    return reqServer.spawnGit(cmd, args, opts)
  }
  const req205Out = await runPushWorker({ root: req205.desk, env: process.env, clock: instantClock, publicationClock: reqServer.clock, debounceMs: 0, spawnGit: req205Spawn, fileProblem() {} })
  assert.equal(req205Out.result, "ok")
  assert.equal(bumped205, true)
  assert.deepEqual(readPendingIsolations({ root: req205.desk, env: process.env }), [])

  // collapsedSynthetic requalify + pending.length === 0 selective retirement (retires confirmed-merged receipt while keeping unmerged receipt).
  const reqCol = await mkCrewFixture({ prPolicy: true })
  const colServer = prPublicationServer(reqCol)
  await commitFiles(reqCol.desk, {
    "desks/alice/track-a/t1/notes.md": "line 0\nFORBIDDEN_CONTENT_MARKER\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- col1\n",
  }, "c1")
  assert.equal((await runPushWorker({ root: reqCol.desk, env: process.env, clock: instantClock, publicationClock: colServer.clock, debounceMs: 0, spawnGit: colServer.spawnGit, fileProblem() {} })).result, "blocked")
  await commitFiles(reqCol.desk, { "desks/alice/track-a/t1/notes.md": "line 0\nclean-col\n" }, "c2 repair")
  let bumpedCol = false
  const colReqSpawn = (cmd, args, opts) => {
    if (cmd === "gh" && args[0] === "pr" && args[1] === "view" && !bumpedCol) {
      bumpedCol = true
      git(reqCol.elsewhere, ["pull", "-q", "--ff-only"])
      writeFileSync(path.join(reqCol.elsewhere, "bump-col.md"), "bump\n")
      git(reqCol.elsewhere, ["add", "--", "bump-col.md"])
      git(reqCol.elsewhere, ["commit", "-q", "-m", "bump col"])
      git(reqCol.elsewhere, ["push", "-q", "origin", "main"])
    }
    return colServer.spawnGit(cmd, args, opts)
  }
  const colDone = await runPushWorker({ root: reqCol.desk, env: process.env, clock: instantClock, publicationClock: colServer.clock, debounceMs: 0, spawnGit: colReqSpawn, fileProblem() {} })
  assert.equal(colDone.result, "ok")
  assert.equal(bumpedCol, true)
  // Now pending.length === 0: record one confirmed-merged receipt (HEAD) and one unmerged receipt -> runPushWorker retires ONLY the confirmed-merged one!
  const syncedHead = git(reqCol.desk, ["rev-parse", "HEAD"]).trim()
  const unmergedOnly = "d".repeat(40)
  recordPendingIsolation({
    root: reqCol.desk, env: process.env,
    entry: { candidate: syncedHead, onto: syncedHead, base_head: syncedHead, delivered: [], delivered_paths: [], paths: [], blocking: [], quarantine_paths: [], withheld_commits: [], skipped_commits: [] },
  })
  recordPendingIsolation({
    root: reqCol.desk, env: process.env,
    entry: { candidate: unmergedOnly, onto: syncedHead, base_head: syncedHead, delivered: [], delivered_paths: [], paths: [], blocking: [], quarantine_paths: [], withheld_commits: [], skipped_commits: [] },
  })
  const zeroRes = await runPushWorker({ root: reqCol.desk, env: process.env, clock: instantClock, publicationClock: colServer.clock, debounceMs: 0, spawnGit: colServer.spawnGit, fileProblem() {} })
  assert.equal(zeroRes.result, "ok")
  assert.deepEqual(readPendingIsolations({ root: reqCol.desk, env: process.env }).map((e) => e.candidate), [unmergedOnly])
})

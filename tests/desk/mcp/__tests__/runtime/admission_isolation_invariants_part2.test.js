// Admission-refusal isolation: Wave-4 structural-invariant regressions part 2
// (C unified synthetic publisher, uncertain post-push readback, full-clear promotion, strict cap, rollback and collapsed requalify) (#2496, #2506).

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { readFileSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { deliver } from "../../../../../plugins/desk/mcp/src/runtime/deliver.js"
import { publicationRecovery } from "../../../../../plugins/desk/mcp/src/runtime/pr-publication.js"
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

test("Wave4 C-cap: MAX_PENDING_ISOLATIONS full fails closed before pushing without evicting receipts in BOTH deliver and rebaseSave", async () => {
  // Cap full in deliver() and rebaseSave() — never evict unresolved receipts and never push a new candidate!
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
  assert.ok(capRes.error.startsWith(`Run ${publicationRecovery(capFix.desk)} after closing or merging`), capRes.error)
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
})

test("Wave4 C-rollback & collapsed requalify: write_failed, beforePush rollback, collapsedSynthetic requalify, and pending.length === 0 selective retirement", async () => {
  // write_failed (unwritable DESK_STATE_DIR), beforePush rollback, collapsedSynthetic requalify, and pending.length === 0 selective retirement.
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
  assert.ok(wfOut.error.startsWith(`Run ${publicationRecovery(wfFix.desk)} after restoring write access`), wfOut.error)
  assert.match(wfOut.error, /could not persist the publication receipt/u)
  assert.equal(wfServer.pushes.length, 1, "only the admission check may push before the receipt write fails")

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

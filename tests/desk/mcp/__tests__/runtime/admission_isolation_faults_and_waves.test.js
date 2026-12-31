// Admission-refusal isolation: PR requalification, fault injection, CLI variants,
// and Wave-1 C1-C4 regressions (#2496, #2506).

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { promises as fs, readFileSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { spawnSync } from "node:child_process"
import { mkTempRoot } from "../_temp_roots.js"
import { deliver } from "../../../../../plugins/desk/mcp/src/runtime/deliver.js"
import {
  deskPushNote,
  readSyncStatus,
  runPushWorker,
  runSyncPushCli,
  updateSyncStatus,
} from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { compactStatus } from "../../../../../plugins/desk/mcp/src/runtime/status-compact.js"
import { clearPendingIsolation } from "../../../../../plugins/desk/mcp/src/runtime/unmerged-saves.js"
import {
  bare,
  cliIo,
  commitFiles,
  git,
  instantClock,
  mkCrewFixture,
  prPublicationServer,
} from "./_admission_isolation_helpers.js"

test("isolation handles PR requalification, post-push PR check failures, direct-push races, and git faults safely", async () => {
  // 1. Direct-push race on the isolated commit retries from outer loop and succeeds.
  const raced = await mkCrewFixture({ prPolicy: false })
  await commitFiles(raced.desk, {
    "desks/alice/track-a/t1/workbench.html": "<html>bad</html>\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- race-ok\n",
  }, "mixed for direct race")
  let directRaceOnce = true
  let pushCount = 0
  const raceSpawn = (cmd, args, opts) => {
    if (cmd === "git" && args.includes("push")) {
      pushCount += 1
      if (pushCount === 2 && directRaceOnce) {
        directRaceOnce = false
        return { status: 1, stdout: "", stderr: " ! [rejected] main -> main (fetch first)\n" }
      }
    }
    return spawnSync(cmd, args, opts)
  }
  const racedOut = deliver({ root: raced.desk, env: process.env, spawnGit: raceSpawn })
  assert.equal(racedOut.state, "partial")
  assert.match(bare(raced.origin, ["show", "main:desks/bob/track-b/good-task/task.md"]), /- race-ok/u)

  // Direct-push non-retryable failure (e.g. unreachable) during isolation fails closed immediately.
  const unreach = await mkCrewFixture({ prPolicy: false })
  await commitFiles(unreach.desk, {
    "desks/alice/track-a/t1/workbench.html": "<html>bad</html>\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- unreach\n",
  }, "mixed for unreachable")
  let unreachPushes = 0
  const unreachSpawn = (cmd, args, opts) => {
    if (cmd === "git" && args.includes("push") && ++unreachPushes === 2) {
      return { status: 128, stdout: "", stderr: "fatal: Could not resolve host: example.invalid\n" }
    }
    return spawnSync(cmd, args, opts)
  }
  assert.equal(deliver({ root: unreach.desk, env: process.env, spawnGit: unreachSpawn }).reason, "unreachable")

  // 2. PR base drift during isolated candidate checks requalifies on new base and closes abandoned PR;
  //    exhausting REQUALIFY_ATTEMPTS and failing post-push PR check both fail closed cleanly.
  const req = await mkCrewFixture({ prPolicy: true })
  await commitFiles(req.desk, {
    "desks/alice/track-a/t1/workbench.html": "<html>bad</html>\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- req-ok\n",
  }, "mixed for requalify")
  const baseServer = prPublicationServer(req)
  let movedOnce = false
  const requalifySpawn = (cmd, args, opts) => {
    if (cmd === "gh" && args[0] === "pr" && args[1] === "view" && !movedOnce) {
      movedOnce = true
      writeFileSync(path.join(req.elsewhere, "desks/bob/track-b/good-task/other.md"), "moved\n")
      git(req.elsewhere, ["add", "--", "desks/bob/track-b/good-task/other.md"])
      git(req.elsewhere, ["commit", "-q", "-m", "advance main"])
      git(req.elsewhere, ["push", "-q", "origin", "main"])
    }
    return baseServer.spawnGit(cmd, args, opts)
  }
  const reqOut = deliver({ root: req.desk, env: process.env, spawnGit: requalifySpawn, publicationClock: baseServer.clock })
  assert.equal(reqOut.state, "partial")
  assert.equal(bare(req.origin, ["show", "main:desks/bob/track-b/good-task/other.md"]), "moved\n")

  // Exhausting requalify on isolated PR fails closed.
  const exhaust = await mkCrewFixture({ prPolicy: true })
  await commitFiles(exhaust.desk, {
    "desks/alice/track-a/t1/workbench.html": "<html>bad</html>\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- exhaust\n",
  }, "mixed for exhaust")
  const exServer = prPublicationServer(exhaust)
  let bump = 0
  const alwaysMove = (cmd, args, opts) => {
    if (cmd === "gh" && args[0] === "pr" && args[1] === "view") {
      bump += 1
      writeFileSync(path.join(exhaust.elsewhere, `bump-${bump}.md`), `${bump}\n`)
      git(exhaust.elsewhere, ["add", "--", `bump-${bump}.md`])
      git(exhaust.elsewhere, ["commit", "-q", "-m", `bump ${bump}`])
      git(exhaust.elsewhere, ["push", "-q", "origin", "main"])
    }
    return exServer.spawnGit(cmd, args, opts)
  }
  const exOut = deliver({ root: exhaust.desk, env: process.env, spawnGit: alwaysMove, publicationClock: exServer.clock })
  assert.equal(exOut.state, "failed")
  assert.equal(exOut.reason, "publication_blocked")

  // Post-push PR check failure on isolated candidate preserves PR receipt and blocking paths.
  const checkFail = await mkCrewFixture({ prPolicy: true })
  await commitFiles(checkFail.desk, {
    "desks/alice/track-a/t1/workbench.html": "<html>bad</html>\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- check-fail\n",
  }, "mixed for check fail")
  const cfServer = prPublicationServer(checkFail)
  const failCheckSpawn = (cmd, args, opts) => {
    if (cmd === "gh" && args.some((a) => a.includes("/check-runs?"))) {
      return { status: 0, stdout: JSON.stringify([{ check_runs: [{ id: 1, name: "workspace-policy", status: "completed", conclusion: "failure" }] }]), stderr: "" }
    }
    return cfServer.spawnGit(cmd, args, opts)
  }
  const cfOut = deliver({ root: checkFail.desk, env: process.env, spawnGit: failCheckSpawn, publicationClock: cfServer.clock })
  assert.equal(cfOut.state, "failed")
  assert.equal(cfOut.reason, "publication_blocked")
  assert.deepEqual(cfOut.paths, ["desks/alice/track-a/t1/workbench.html"])
  assert.ok(cfOut.publication?.url)

  // 3. Git fault-injection during isolation & quarantine checkpoint operations all fail closed cleanly.
  const faults = await mkCrewFixture({ prPolicy: false })
  await commitFiles(faults.desk, {
    "desks/alice/track-a/t1/workbench.html": "<html>bad</html>\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- faults\n",
  }, "mixed for faults")
  const fail = (pred) => (cmd, args, opts) => (cmd === "git" && pred(args) ? { status: 128, stdout: "", stderr: "fatal: injected" } : spawnSync(cmd, args, opts))
  // diff-tree fails -> fails closed (no isolation).
  assert.equal(deliver({ root: faults.desk, env: process.env, spawnGit: fail((a) => a.includes("diff-tree")) }).state, "failed")
  // ls-tree -z fails while reading expectedEntries -> fails closed.
  assert.equal(deliver({ root: faults.desk, env: process.env, spawnGit: fail((a) => a.includes("ls-tree") && a.includes("-z")) }).state, "failed")
  // ls-tree -z fails ONLY when reading ontoEntry inside buildIsolatedCommit (after expectedEntries reads 2 paths).
  let lsCalls = 0
  assert.equal(deliver({ root: faults.desk, env: process.env, spawnGit: fail((a) => a.includes("ls-tree") && a.includes("-z") && ++lsCalls === 3) }).state, "failed")
  // read-tree fails in buildTreeWithOverrides -> fails closed.
  assert.equal(deliver({ root: faults.desk, env: process.env, spawnGit: fail((a) => a.includes("read-tree")) }).state, "failed")
  // update-index fails -> fails closed.
  assert.equal(deliver({ root: faults.desk, env: process.env, spawnGit: fail((a) => a.includes("update-index")) }).state, "failed")
  // write-tree fails -> fails closed.
  assert.equal(deliver({ root: faults.desk, env: process.env, spawnGit: fail((a) => a.includes("write-tree")) }).state, "failed")
  // commit-tree fails -> fails closed.
  assert.equal(deliver({ root: faults.desk, env: process.env, spawnGit: fail((a) => a.includes("commit-tree")) }).state, "failed")
  // second diff-tree --no-renames (verification inside buildIsolatedCommit) fails -> fails closed.
  let dtCalls = 0
  assert.equal(deliver({ root: faults.desk, env: process.env, spawnGit: fail((a) => a.includes("diff-tree") && a.includes("--no-renames") && ++dtCalls === 2) }).state, "failed")

  // Partition fault-injection: `git log --follow` failing marks all candidate commits withheld (never wrongly delivered);
  // per-commit `diff-tree --root` failing also keeps that commit withheld.
  const part1 = await mkCrewFixture({ prPolicy: false })
  const pBad = await commitFiles(part1.desk, { "desks/alice/track-a/t1/workbench.html": "<html>bad</html>\n" }, "bad")
  const pGood = await commitFiles(part1.desk, { "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- ok\n" }, "good")
  const logFail = deliver({ root: part1.desk, env: process.env, spawnGit: fail((a) => a.includes("--follow")) })
  assert.equal(logFail.state, "partial")
  assert.deepEqual(logFail.delivered, [], "unreadable --follow marks zero commits delivered")
  assert.ok(logFail.quarantine.withheld_commits.includes(pBad) && logFail.quarantine.withheld_commits.includes(pGood))

  const part2 = await mkCrewFixture({ prPolicy: false })
  await commitFiles(part2.desk, { "desks/alice/track-a/t1/workbench.html": "<html>bad</html>\n" }, "bad")
  await commitFiles(part2.desk, { "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- ok\n" }, "good")
  // Failing aggregate `diff-tree --name-status` or batched `log --name-status` (rename/coupling inspection) fails closed without publishing.
  assert.equal(deliver({ root: part2.desk, env: process.env, spawnGit: fail((a) => a.includes("diff-tree") && a.includes("--name-status")) }).state, "failed")
  assert.equal(deliver({ root: part2.desk, env: process.env, spawnGit: fail((a) => a.includes("--no-walk=unsorted") && a.includes("--name-status")) }).state, "failed")
  // Failing batched `log --name-only` (commit partitioning) keeps commits withheld rather than marking them delivered.
  const rootDiffFail = deliver({ root: part2.desk, env: process.env, spawnGit: fail((a) => a.includes("--no-walk=unsorted") && a.includes("--name-only")) })
  assert.equal(rootDiffFail.state, "partial")
  assert.deepEqual(rootDiffFail.delivered, [])

  // 4. Active quarantine checkpoint fault branches + invalid checkpoint fallback + pure remote-conflict deletion.
  const qf = await mkCrewFixture({ prPolicy: false })
  await commitFiles(qf.elsewhere, { "desks/alice/track-a/t1/config.txt": "v0\n" }, "seed config")
  git(qf.elsewhere, ["push", "-q", "origin", "main"])
  git(qf.desk, ["pull", "-q", "--ff-only"])
  await commitFiles(qf.desk, {
    "desks/alice/track-a/t1/config.txt": "FORBIDDEN_CONTENT_MARKER\n",
    "desks/alice/track-a/t1/task.md": "---\ntitle: T1\nstatus: doing\n---\n\n- v1\n",
  }, "mixed")
  const q1 = deliver({ root: qf.desk, env: process.env })
  assert.equal(q1.state, "partial")

  // Invalid quarantine shapes fall back cleanly to normal delivery path.
  assert.equal(deliver({ root: qf.desk, env: process.env, quarantine: { base_head: "bad", remote_tip: "bad", paths: [], withheld_commits: [] } }).state, "failed")
  assert.equal(deliver({ root: qf.desk, env: process.env, quarantine: { base_head: q1.quarantine.base_head, remote_tip: q1.quarantine.remote_tip, paths: [], withheld_commits: [] } }).state, "failed")

  // Faults while seeding quarantine replay.
  assert.equal(deliver({ root: qf.desk, env: process.env, quarantine: q1.quarantine, spawnGit: fail((a) => a.includes("ls-tree") && a.includes("-z")) }).reason, "replay_failed")
  assert.equal(deliver({ root: qf.desk, env: process.env, quarantine: q1.quarantine, spawnGit: fail((a) => a.includes("read-tree")) }).reason, "replay_failed")
  let ctCalls = 0
  assert.equal(deliver({ root: qf.desk, env: process.env, quarantine: q1.quarantine, spawnGit: fail((a) => a.includes("commit-tree") && ++ctCalls === 1) }).reason, "replay_failed")
  ctCalls = 0
  assert.equal(deliver({ root: qf.desk, env: process.env, quarantine: q1.quarantine, spawnGit: fail((a) => a.includes("commit-tree") && ++ctCalls === 2) }).reason, "replay_failed")
  // Replay error inside quarantine path (when new commits exist).
  await commitFiles(qf.desk, { "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- next\n" }, "next")
  assert.equal(deliver({ root: qf.desk, env: process.env, quarantine: q1.quarantine, spawnGit: fail((a) => a.includes("worktree") && a.includes("add")) }).reason, "replay_failed")

  // Remote edits config.txt with NO new local changes beyond base_head -> replayedTree === ontoTree with remoteQuarantineConflicts -> conflict!
  git(qf.elsewhere, ["pull", "-q", "--ff-only"])
  await commitFiles(qf.elsewhere, { "desks/alice/track-a/t1/config.txt": "remote-v2\n" }, "remote edit")
  git(qf.elsewhere, ["push", "-q", "origin", "main"])
  const q1Head = q1.quarantine.base_head
  git(qf.desk, ["reset", "--hard", "-q", q1Head])
  const remoteOnlyConflict = deliver({ root: qf.desk, env: process.env, quarantine: q1.quarantine })
  assert.equal(remoteOnlyConflict.state, "failed")
  assert.equal(remoteOnlyConflict.reason, "conflict")
  assert.deepEqual(remoteOnlyConflict.paths, ["desks/alice/track-a/t1/config.txt"])

  // Direct-push unisolatable admission refusal (truncated path with policy === null) + root-level refused file with archived task path.
  const directTrunc = await mkCrewFixture({ prPolicy: false })
  directTrunc.setGuardConfig({ truncatedPath: true })
  await commitFiles(directTrunc.desk, { "desks/alice/track-a/t1/workbench.html": "<html>bad</html>\n" }, "bad")
  const dtOut = deliver({ root: directTrunc.desk, env: process.env })
  assert.equal(dtOut.state, "failed")
  assert.equal(dtOut.reason, "admission_blocked")
  assert.match(dtOut.error, /Inspect the admission guard refusal/u)

  const rootRefused = await mkCrewFixture({ prPolicy: false })
  await commitFiles(rootRefused.desk, { "root-bad.html": "<html>bad</html>\n", "desks/alice/track-a/_archive/old/a.html": "<html>arch</html>\n" }, "root + archived bad")
  const rrOut = deliver({ root: rootRefused.desk, env: process.env })
  assert.equal(rrOut.state, "failed")
  assert.equal(rrOut.blocking.some((b) => b.path === "root-bad.html" && b.task === null), true)
  assert.equal(rrOut.blocking.some((b) => b.archived === true), true)

  const rootOnly = await mkCrewFixture({ prPolicy: false })
  await fs.writeFile(path.join(rootOnly.desk, ".git", "hooks", "pre-push"), "#!/bin/sh\necho 'cit.context-guard.tree/1' >&2\necho '::error::root-bad.html' >&2\nexit 1\n", { mode: 0o755 })
  await commitFiles(rootOnly.desk, { "root-bad.html": "<html>bad</html>\n" }, "root only")
  assert.match(deliver({ root: rootOnly.desk, env: process.env }).error, /Resolve the blocking path\(s\), then run/u)

  // Post-push PR lookup failure on isolated candidate (before PR exists -> publication: null) + direct-push remoteQuarantineConflicts with skipped conflict commit.
  const ghFail = await mkCrewFixture({ prPolicy: true })
  await commitFiles(ghFail.desk, {
    "desks/alice/track-a/t1/workbench.html": "<html>bad</html>\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- gh-fail\n",
  }, "mixed for gh fail")
  const gfServer = prPublicationServer(ghFail)
  const failGhSpawn = (cmd, args, opts) => (cmd === "gh" ? { status: 1, stdout: "", stderr: "error" } : gfServer.spawnGit(cmd, args, opts))
  const gfOut = deliver({ root: ghFail.desk, env: process.env, spawnGit: failGhSpawn, publicationClock: gfServer.clock })
  assert.equal(gfOut.state, "failed")
  assert.equal(gfOut.publication, null)

  // Quarantine checkpoint with a conflicting skipped commit on direct push + remoteQuarantineConflict.
  const qSkip = await mkCrewFixture({ prPolicy: false })
  await commitFiles(qSkip.elsewhere, { "desks/alice/track-a/t1/config.txt": "v0\n", "state.json": "{\"v\":0}\n" }, "seed")
  git(qSkip.elsewhere, ["push", "-q", "origin", "main"])
  git(qSkip.desk, ["pull", "-q", "--ff-only"])
  await commitFiles(qSkip.desk, {
    "desks/alice/track-a/t1/config.txt": "FORBIDDEN_CONTENT_MARKER\n",
    "desks/alice/track-a/t1/task.md": "---\ntitle: T1\nstatus: doing\n---\n\n- v1\n",
  }, "mixed")
  const qs1 = deliver({ root: qSkip.desk, env: process.env })
  assert.equal(qs1.state, "partial")
  git(qSkip.elsewhere, ["pull", "-q", "--ff-only"])
  await commitFiles(qSkip.elsewhere, { "desks/alice/track-a/t1/config.txt": "remote-v2\n", "state.json": "{\"v\":2}\n" }, "remote conflict")
  git(qSkip.elsewhere, ["push", "-q", "origin", "main"])
  await commitFiles(qSkip.desk, { "state.json": "{\"v\":1}\n" }, "local json conflict")
  await commitFiles(qSkip.desk, { "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- qskip\n" }, "bob ok")
  qSkip.setGuardConfig({ allowAll: true })
  const qs2 = deliver({ root: qSkip.desk, env: process.env, quarantine: qs1.quarantine })
  assert.equal(qs2.state, "partial")
  assert.equal(qs2.quarantine.skipped_commits.length, 1)
  // Run again with that skipped_commit in quarantine to exercise priorSkipped filter.
  const qs3 = deliver({ root: qSkip.desk, env: process.env, quarantine: qs2.quarantine })
  assert.equal(qs3.state, "failed")

  // Quarantine deletion repair alongside a skipped merge conflict + active quarantine when initial PR check fails + isolated partial with skipped merge conflict.
  const qBoth = await mkCrewFixture({ prPolicy: true })
  await commitFiles(qBoth.elsewhere, { "state.json": "{\"v\":0}\n" }, "seed json")
  git(qBoth.elsewhere, ["push", "-q", "origin", "main"])
  git(qBoth.desk, ["pull", "-q", "--ff-only"])
  await commitFiles(qBoth.elsewhere, { "state.json": "{\"v\":2}\n" }, "elsewhere json")
  git(qBoth.elsewhere, ["push", "-q", "origin", "main"])
  await commitFiles(qBoth.desk, { "state.json": "{\"v\":1}\n" }, "local json conflict")
  await commitFiles(qBoth.desk, {
    "desks/alice/track-a/t1/workbench.html": "<html>bad</html>\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- with-skip\n",
  }, "mixed alongside json conflict")
  const qbServer = prPublicationServer(qBoth)
  const qb1 = deliver({ root: qBoth.desk, env: process.env, spawnGit: qbServer.spawnGit, publicationClock: qbServer.clock })
  assert.equal(qb1.state, "partial")
  assert.equal(qb1.quarantine.skipped_commits.length, 1)

  // With active quarantine, if initial PR fails post-push (guard allows, gh fails), quarantine is preserved.
  qBoth.setGuardConfig({ allowAll: true })
  const qbFailGh = deliver({
    root: qBoth.desk, env: process.env, quarantine: qb1.quarantine,
    spawnGit: (cmd, args, opts) => (cmd === "gh" ? { status: 1, stdout: "", stderr: "error" } : qbServer.spawnGit(cmd, args, opts)),
    publicationClock: qbServer.clock,
  })
  assert.equal(qbFailGh.state, "failed")
  assert.deepEqual(qbFailGh.quarantine, qb1.quarantine)

  // Deletion repair while skipped conflict commit still exists keeps checkout behind (`skipped_commits`).
  qBoth.setGuardConfig({ allowAll: false })
  await commitFiles(qBoth.desk, { "desks/alice/track-a/t1/workbench.html": null }, "delete bad html")
  const qb2 = deliver({ root: qBoth.desk, env: process.env, quarantine: qb1.quarantine, spawnGit: qbServer.spawnGit, publicationClock: qbServer.clock })
  assert.equal(qb2.state, "delivered")
  assert.deepEqual(qb2.checkout, { state: "behind", reason: "skipped_commits" })
})

test("sync-push.js feature-branch skip, delivered-ok line, and compact root-level paths", async () => {
  // Feature branch with origin/HEAD -> `deliveryIsPublication` skip reason.
  const shared = await mkCrewFixture({ prPolicy: false })
  git(shared.desk, ["remote", "set-head", "origin", "main"])
  git(shared.desk, ["checkout", "-q", "-b", "feature-work"])
  const { out: featOut, io: featIo } = cliIo()
  assert.equal(await runSyncPushCli({ argv: ["--root", shared.desk, "--debounce-ms", "0"], env: process.env, io: featIo }), 0)
  assert.match(featOut.stdout, /sync-push\.js: skipped: this checkout is on a feature branch/u)

  // Switch back to main, commit clean change, and verify `ok: delivered 1 local commit(s)` line.
  git(shared.desk, ["checkout", "-q", "main"])
  await commitFiles(shared.desk, { "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- clean-ok\n" }, "clean ok")
  const { out: okOut, io: okIo } = cliIo()
  assert.equal(await runSyncPushCli({ argv: ["--root", shared.desk, "--debounce-ms", "0"], env: process.env, io: okIo }), 0)
  assert.match(okOut.stdout, /sync-push\.js: ok: delivered 1 local commit\(s\)/u)

  // Skipped with real repo + reconciled ok + blocked partial without delivered_paths_count.
  const { out: skipReal, io: srIo } = cliIo()
  assert.equal(await runSyncPushCli({ argv: ["--root", shared.desk], env: process.env, io: srIo, runWorker: async () => ({ result: "skipped" }) }), 0)
  assert.match(skipReal.stdout, /no push target is configured/u)

  updateSyncStatus(shared.desk, process.env, { blocked: true, reason: null, paths: [], blocking: [], partial_delivery: false, unpushed: null })
  const { out: reconciledOut, io: recIo } = cliIo()
  assert.equal(await runSyncPushCli({
    argv: ["--root", shared.desk], env: process.env, io: recIo,
    runWorker: async () => { updateSyncStatus(shared.desk, process.env, { blocked: false }); return { result: "ok" } },
  }), 0)
  assert.match(reconciledOut.stdout, /earlier block cleared/u)

  updateSyncStatus(shared.desk, process.env, {
    blocked: true, reason: "publication_blocked",
    paths: ["desks/alice/track-a/t1/workbench.html"],
    blocking: [{ path: "desks/alice/track-a/t1/workbench.html", task: "track-a/t1", desk: "alice", reason: "disallowed" }],
    partial_delivery: true, last_delivered_paths_count: 0, error: "PR check workspace-policy failed", unpushed: null,
  })
  const { out: partialFallback, io: pfIo } = cliIo()
  assert.equal(await runSyncPushCli({ argv: ["--root", shared.desk], env: process.env, io: pfIo, runWorker: async () => ({ result: "blocked", reason: "publication_blocked", unpushed: null }) }), 1)
  assert.match(partialFallback.stderr, /partially delivered admissible changes/u)
  assert.match(partialFallback.stderr, /Blocking: desks\/alice\/track-a\/t1\/workbench\.html/u)

  // Compact desk_status with root-level `paths` (non-task file) and `deskPushNote` with publication_blocked + partial_delivery.
  const compactRoot = compactStatus({
    status: "ok", state: "ready", root: { path: "/d", source: "host-project", valid: true },
    runtime: { plugin: { version: "1.0.0" } }, search: { state: "ready", message: "Search is ready." },
    write_scope: { mode: "workspace", person: null }, admission: { summary: "ok", blockers: [] },
    sync: { blocked: true, reason: "conflict", paths: ["state.json"], unpushed: 1 },
  })
  assert.match(compactRoot.sync, /blocking: state\.json$/u)
  assert.deepEqual(compactRoot.sync_blocking, [{ path: "state.json", task: null }])

  await commitFiles(shared.desk, { "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- pub-note\n" }, "pub note")
  const pubNote = deskPushNote({ root: shared.desk, env: process.env, note: "pushing" })
  assert.match(pubNote.desk_note, /admissible changes were partially delivered/u)
})

// ---------------------------------------------------------------------------
// 8. Review-wave regressions (C1–C4, I1–I3, M1–M4): verified red-on-46a175e,
//    green-on-fix.
// ---------------------------------------------------------------------------

test("C1: rename into refused path and rename from pinned source preserve rename-pair atomicity without origin data loss", async () => {
  // Probe C1a: tracked `notes.md` renamed to refused `workbench.html` alongside unrelated allowed change.
  const shared = await mkCrewFixture({ prPolicy: false })
  await commitFiles(shared.elsewhere, {
    "desks/alice/tandem-design/headers-model/notes.md": "valuable tracked notes\n",
  }, "seed tracked notes.md")
  git(shared.elsewhere, ["push", "-q", "origin", "main"])
  git(shared.desk, ["pull", "-q", "--ff-only"])

  git(shared.desk, ["mv", "desks/alice/tandem-design/headers-model/notes.md", "desks/alice/tandem-design/headers-model/workbench.html"])
  git(shared.desk, ["commit", "-q", "-m", "alice: rename notes.md to workbench.html"])
  await commitFiles(shared.desk, {
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- unrelated-allowed\n",
  }, "bob: unrelated update")

  const worker = await runPushWorker({ root: shared.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })
  assert.equal(worker.result, "blocked")
  // Unrelated allowed change landed, AND origin did NOT lose `notes.md`!
  assert.match(bare(shared.origin, ["show", "main:desks/bob/track-b/good-task/task.md"]), /- unrelated-allowed/u)
  assert.equal(bare(shared.origin, ["show", "main:desks/alice/tandem-design/headers-model/notes.md"]), "valuable tracked notes\n", "origin must keep rename source notes.md intact")
  assert.notEqual(spawnSync("git", [`--git-dir=${shared.origin}`, "cat-file", "-e", "main:desks/alice/tandem-design/headers-model/workbench.html"]).status, 0)

  // Repair by renaming `workbench.html` -> `notes-v2.md` cleanly moves `notes.md` -> `notes-v2.md` on origin.
  git(shared.desk, ["mv", "desks/alice/tandem-design/headers-model/workbench.html", "desks/alice/tandem-design/headers-model/notes-v2.md"])
  git(shared.desk, ["commit", "-q", "-m", "alice: repair rename to markdown"])
  const repaired = await runPushWorker({ root: shared.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })
  assert.equal(repaired.result, "ok", JSON.stringify(repaired))
  assert.equal(bare(shared.origin, ["show", "main:desks/alice/tandem-design/headers-model/notes-v2.md"]), "valuable tracked notes\n")
  assert.notEqual(spawnSync("git", [`--git-dir=${shared.origin}`, "cat-file", "-e", "main:desks/alice/tandem-design/headers-model/notes.md"]).status, 0)

  // Probe C1b: renaming a pinned allowlisted file to an allowed path must not duplicate it on origin.
  const pinned = await mkCrewFixture({ prPolicy: false, pinned: true })
  git(pinned.desk, ["mv", "_meta/pinned-allowlist.txt", "_meta/moved-allowlist.txt"])
  git(pinned.desk, ["commit", "-q", "-m", "move pinned file"])
  await commitFiles(pinned.desk, {
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- bob-ok\n",
  }, "bob: ok")
  const pWorker = await runPushWorker({ root: pinned.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })
  assert.equal(pWorker.result, "blocked")
  assert.equal(bare(pinned.origin, ["show", "main:_meta/pinned-allowlist.txt"]), "pinned-v1\n")
  assert.notEqual(spawnSync("git", [`--git-dir=${pinned.origin}`, "cat-file", "-e", "main:_meta/moved-allowlist.txt"]).status, 0, "destination of refused pinned rename must not be duplicated on origin")

  // Probe C1c: tracked source deleted and destination completely rewritten (0% similarity — below git -M threshold)
  // in the same commit as a refused destination MUST still preserve the tracked source on origin.
  const rewritten = await mkCrewFixture({ prPolicy: false })
  await commitFiles(rewritten.elsewhere, {
    "desks/alice/tandem-design/headers-model/spec.md": "original short spec text alpha beta gamma\n",
  }, "seed spec.md")
  git(rewritten.elsewhere, ["push", "-q", "origin", "main"])
  git(rewritten.desk, ["pull", "-q", "--ff-only"])
  await commitFiles(rewritten.desk, {
    "desks/alice/tandem-design/headers-model/spec.md": null,
    "desks/alice/tandem-design/headers-model/workbench.html": "<html><body>completely different markup 0123456789 xyzzy quux</body></html>\n",
  }, "alice: replace spec.md with rewritten workbench.html")
  await commitFiles(rewritten.desk, {
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- c1c-unrelated\n",
  }, "bob: unrelated")
  const rwWorker = await runPushWorker({ root: rewritten.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })
  assert.equal(rwWorker.result, "blocked")
  assert.match(bare(rewritten.origin, ["show", "main:desks/bob/track-b/good-task/task.md"]), /- c1c-unrelated/u)
  assert.equal(bare(rewritten.origin, ["show", "main:desks/alice/tandem-design/headers-model/spec.md"]), "original short spec text alpha beta gamma\n", "0%-similarity rewritten move must not delete tracked source on origin")
})

test("C2: pending isolated PR settled or relay-merged later promotes its quarantine checkpoint without replaying mixed v1", async () => {
  // Probe C2a: isolated PR times out pending checks, then settleSaves merges it on the retry round.
  const shared = await mkCrewFixture({ prPolicy: true })
  let checksPending = true
  let sleepCalls = 0
  const baseServer = prPublicationServer(shared)
  const spawnGit = (cmd, args, opts) => {
    if (cmd === "gh" && args.some((a) => a.includes("/check-runs?"))) {
      return {
        status: 0,
        stdout: JSON.stringify([{
          check_runs: [{ id: 101, name: "workspace-policy", status: checksPending ? "in_progress" : "completed", conclusion: checksPending ? null : "success" }],
        }]),
        stderr: "",
      }
    }
    return baseServer.spawnGit(cmd, args, opts)
  }

  // Mixed commit 1 adds refused workbench.html + allowed config.json v1; commit 2 updates config.json to v2.
  const mixedSha = await commitFiles(shared.desk, {
    "desks/alice/tandem-design/headers-model/workbench.html": "<html>bad</html>\n",
    "desks/alice/tandem-design/headers-model/config.json": "{\"version\":1}\n",
  }, "mixed v1")
  const v2Sha = await commitFiles(shared.desk, {
    "desks/alice/tandem-design/headers-model/config.json": "{\"version\":2}\n",
  }, "update config.json to v2")

  // Flip `checksPending = false` ONLY after Run 1 actually timed out and recorded `publication.pending_checks === true`.
  const run1 = await runPushWorker({
    root: shared.desk, env: process.env,
    clock: {
      sleep: () => {
        sleepCalls += 1
        if (readSyncStatus({ root: shared.desk, env: process.env })?.publication?.pending_checks === true) checksPending = false
        return Promise.resolve()
      },
    },
    retryDelaysMs: [], debounceMs: 0, spawnGit, publicationClock: baseServer.clock, fileProblem() {},
  })
  assert.ok(baseServer.clock.now() >= 300_000, "expected Run 1 to hit the pending-checks timeout before settlement")
  assert.equal(checksPending, false, "expected retry after pending_checks timeout")
  assert.equal(run1.result, "blocked")
  assert.equal(bare(shared.origin, ["show", "main:desks/alice/tandem-design/headers-model/config.json"]), "{\"version\":2}\n")
  const status = readSyncStatus({ root: shared.desk, env: process.env })
  assert.equal(status.blocked, true)
  assert.equal(status.partial_delivery, true, "partial_delivery must survive async PR settlement")
  assert.deepEqual(status.paths, ["desks/alice/tandem-design/headers-model/workbench.html"])
  assert.equal(status.blocking[0].task, "tandem-design/headers-model")
  assert.ok(status.delivered.includes(v2Sha) && !status.delivered.includes(mixedSha))
  assert.notEqual(status.reason, "conflict", "must not replay mixed v1 into a false conflict on config.json")

  // Probe C2b: isolated PR is merged externally by a merge-when-green relay between runs.
  const relay = await mkCrewFixture({ prPolicy: true })
  const relayServer = prPublicationServer(relay)
  let relayPending = true
  const relaySpawn = (cmd, args, opts) => {
    if (cmd === "gh" && args.some((a) => a.includes("/check-runs?"))) {
      return {
        status: 0,
        stdout: JSON.stringify([{
          check_runs: [{ id: 202, name: "workspace-policy", status: relayPending ? "in_progress" : "completed", conclusion: relayPending ? null : "success" }],
        }]),
        stderr: "",
      }
    }
    return relayServer.spawnGit(cmd, args, opts)
  }
  const rMixed = await commitFiles(relay.desk, {
    "desks/alice/tandem-design/headers-model/workbench.html": "<html>bad</html>\n",
    "desks/alice/tandem-design/headers-model/config.json": "{\"version\":1}\n",
  }, "relay mixed v1")
  const rV2 = await commitFiles(relay.desk, {
    "desks/alice/tandem-design/headers-model/config.json": "{\"version\":2}\n",
  }, "relay config v2")
  // Single deliver() call times out waiting on checks after opening the isolated PR.
  const pendingOut = deliver({ root: relay.desk, env: process.env, spawnGit: relaySpawn, publicationClock: relayServer.clock })
  assert.equal(pendingOut.state, "failed")
  assert.equal(pendingOut.publication?.pending_checks, true)
  // Simulate external GitHub merge-when-green relay merging that exact PR head onto origin/main.
  bare(relay.origin, ["update-ref", "refs/heads/main", pendingOut.publication.head])
  relayPending = false

  const afterRelay = await runPushWorker({
    root: relay.desk, env: process.env, clock: instantClock, debounceMs: 0,
    spawnGit: relaySpawn, publicationClock: relayServer.clock, fileProblem() {},
  })
  assert.equal(afterRelay.result, "blocked")
  assert.notEqual(afterRelay.reason, "conflict", "external relay merge must promote pending isolation receipt instead of conflicting")
  const relayStatus = readSyncStatus({ root: relay.desk, env: process.env })
  assert.equal(relayStatus.partial_delivery, true)
  assert.deepEqual(relayStatus.paths, ["desks/alice/tandem-design/headers-model/workbench.html"])
  assert.ok(relayStatus.delivered.includes(rV2) && !relayStatus.delivered.includes(rMixed))

  // Probe C2c: isolated PR conflicts with upstream; settleSaves rebases it onto newest main (carrying pending_isolations forward),
  // merges the rebased PR, and deliver() promotes the quarantine cleanly. Also verifies non-ancestor base_head is ignored safely.
  const rebased = await mkCrewFixture({ prPolicy: true })
  const rebasedServer = prPublicationServer(rebased)
  let rebasedPending = true
  let conflictPrHead = null
  const rebasedSpawn = (cmd, args, opts) => {
    if (cmd === "gh" && args[0] === "pr" && args[1] === "view" && args.includes("state,mergeable,mergeStateStatus,baseRefOid,headRefOid,author") && conflictPrHead !== null) {
      const res = rebasedServer.spawnGit(cmd, args, opts)
      const data = JSON.parse(res.stdout)
      if (data.headRefOid === conflictPrHead) return { ...res, stdout: JSON.stringify({ ...data, mergeable: "CONFLICTING" }) }
      return res
    }
    if (cmd === "gh" && args.some((a) => a.includes("/check-runs?"))) {
      return {
        status: 0,
        stdout: JSON.stringify([{
          check_runs: [{ id: 303, name: "workspace-policy", status: rebasedPending ? "in_progress" : "completed", conclusion: rebasedPending ? null : "success" }],
        }]),
        stderr: "",
      }
    }
    return rebasedServer.spawnGit(cmd, args, opts)
  }
  await commitFiles(rebased.desk, {
    "desks/alice/tandem-design/headers-model/workbench.html": "<html>bad</html>\n",
    "desks/alice/tandem-design/headers-model/task.md": "---\ntitle: Headers\nstatus: doing\n---\n\n- local-v1\n",
  }, "rebased mixed")
  const pendingRebase = deliver({ root: rebased.desk, env: process.env, spawnGit: rebasedSpawn, publicationClock: rebasedServer.clock })
  assert.equal(pendingRebase.publication?.pending_checks, true)
  conflictPrHead = pendingRebase.publication.head
  // Advance upstream with an unrelated file so settleSaves rebases the conflicting PR cleanly.
  await commitFiles(rebased.elsewhere, { "desks/bob/track-b/good-task/extra.md": "extra\n" }, "elsewhere extra")
  git(rebased.elsewhere, ["push", "-q", "origin", "main"])
  rebasedPending = false
  const afterRebase = await runPushWorker({
    root: rebased.desk, env: process.env, clock: instantClock, debounceMs: 0,
    spawnGit: rebasedSpawn, publicationClock: rebasedServer.clock, fileProblem() {},
  })
  assert.equal(afterRebase.result, "blocked")
  assert.equal(readSyncStatus({ root: rebased.desk, env: process.env }).partial_delivery, true)
  assert.match(bare(rebased.origin, ["show", "main:desks/alice/tandem-design/headers-model/task.md"]), /- local-v1/u)

  // Stale pending isolation whose `base_head` is no longer an ancestor of HEAD is skipped without promoting.
  updateSyncStatus(rebased.desk, process.env, {
    quarantine: null,
    pending_isolations: [{
      candidate: bare(rebased.origin, ["rev-parse", "main"]).trim(),
      base_head: "f".repeat(40),
      delivered: [], delivered_paths: [], paths: [], blocking: [],
      quarantine_paths: [{ path: "desks/alice/tandem-design/headers-model/workbench.html", onto_entry: null }],
      withheld_commits: [], skipped_commits: [],
    }],
  })
  assert.equal(deliver({ root: rebased.desk, env: process.env, spawnGit: rebasedSpawn, publicationClock: rebasedServer.clock }).state, "failed")

  // Post-push gh failure after promoting a pending isolation still preserves `promoted` and `quarantine`.
  const promoFail = await mkCrewFixture({ prPolicy: true })
  const pfServer = prPublicationServer(promoFail)
  let pfPending = true
  let pfFailGh = false
  const pfSpawn = (cmd, args, opts) => {
    if (cmd === "gh" && pfFailGh) return { status: 1, stdout: "", stderr: "error" }
    if (cmd === "gh" && args.some((a) => a.includes("/check-runs?"))) {
      return { status: 0, stdout: JSON.stringify([{ check_runs: [{ id: 404, name: "workspace-policy", status: pfPending ? "in_progress" : "completed", conclusion: pfPending ? null : "success" }] }]), stderr: "" }
    }
    return pfServer.spawnGit(cmd, args, opts)
  }
  await commitFiles(promoFail.desk, {
    "desks/alice/tandem-design/headers-model/workbench.html": "<html>bad</html>\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- pf\n",
  }, "pf mixed")
  const pf1 = deliver({ root: promoFail.desk, env: process.env, spawnGit: pfSpawn, publicationClock: pfServer.clock })
  bare(promoFail.origin, ["update-ref", "refs/heads/main", pf1.publication.head])
  promoFail.setGuardConfig({ allowAll: true })
  pfPending = false
  pfFailGh = true
  const pf2 = deliver({ root: promoFail.desk, env: process.env, spawnGit: pfSpawn, publicationClock: pfServer.clock })
  assert.equal(pf2.state, "failed")
  assert.ok(pf2.promoted && pf2.quarantine)
  clearPendingIsolation({ root: await mkTempRoot("desk-iso-empty-pending-"), env: process.env, candidate: "a".repeat(40) })
})

test("C3: transient offline/auth/deadline failure after partial delivery preserves partial_delivery, paths, blocking, and delivered count", async () => {
  const shared = await mkCrewFixture({ prPolicy: false })
  await commitFiles(shared.desk, {
    "desks/alice/tandem-design/headers-model/workbench.html": "<html>bad</html>\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- ok\n",
  }, "mixed commit")
  assert.equal((await runPushWorker({ root: shared.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })).result, "blocked")
  const afterPartial = readSyncStatus({ root: shared.desk, env: process.env })
  assert.equal(afterPartial.partial_delivery, true)
  assert.equal(afterPartial.last_delivered_paths_count, 1)

  // Transient offline failure on the next worker run must NOT wipe partial_delivery, paths, blocking, or last_delivered_paths_count.
  const offline = (cmd, args, opts) => (cmd === "git" && args.includes("fetch")
    ? { status: 128, stdout: "", stderr: "fatal: Could not resolve host: example.invalid\n" }
    : spawnSync(cmd, args, opts))
  const run2 = await runPushWorker({ root: shared.desk, env: process.env, clock: instantClock, retryDelaysMs: [], debounceMs: 0, spawnGit: offline, fileProblem() {} })
  assert.equal(run2.result, "blocked")
  assert.equal(run2.reason, "unreachable")
  const afterOffline = readSyncStatus({ root: shared.desk, env: process.env })
  assert.equal(afterOffline.partial_delivery, true, "partial_delivery must not be wiped by transient offline failure")
  assert.deepEqual(afterOffline.paths, ["desks/alice/tandem-design/headers-model/workbench.html"])
  assert.equal(afterOffline.blocking[0].task, "tandem-design/headers-model")
  assert.equal(afterOffline.last_delivered_paths_count, 1, "last_delivered_paths_count must be preserved across retry")

  // Legacy partial status lacking numeric count fields still preserves partial_delivery safely with 0 fallback.
  updateSyncStatus(shared.desk, process.env, { last_delivered_count: undefined, last_delivered_paths_count: undefined })
  assert.equal((await runPushWorker({ root: shared.desk, env: process.env, clock: instantClock, retryDelaysMs: [], debounceMs: 0, spawnGit: offline, fileProblem() {} })).reason, "unreachable")
  assert.equal(readSyncStatus({ root: shared.desk, env: process.env }).partial_delivery, true)

  // Side B: explicit `quarantine: null` after verified clearance (deletion repair) alongside an unrelated merge conflict
  // MUST NOT resurrect the legitimately cleared quarantine checkpoint, partial_delivery, or old blocking path.
  const clearSide = await mkCrewFixture({ prPolicy: false })
  await commitFiles(clearSide.elsewhere, { "state.json": "{\"v\":0}\n" }, "seed json")
  git(clearSide.elsewhere, ["push", "-q", "origin", "main"])
  git(clearSide.desk, ["pull", "-q", "--ff-only"])
  await commitFiles(clearSide.elsewhere, { "state.json": "{\"v\":2}\n" }, "elsewhere json")
  git(clearSide.elsewhere, ["push", "-q", "origin", "main"])
  await commitFiles(clearSide.desk, { "state.json": "{\"v\":1}\n" }, "local json conflict")
  await commitFiles(clearSide.desk, {
    "desks/alice/tandem-design/headers-model/workbench.html": "<html>bad</html>\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- ok\n",
  }, "mixed alongside conflict")
  assert.equal((await runPushWorker({ root: clearSide.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })).result, "blocked")
  assert.equal(readSyncStatus({ root: clearSide.desk, env: process.env }).partial_delivery, true)

  // Now delete the offending workbench.html locally: quarantine clears explicitly (`quarantine: null`), only state.json conflict stays blocked.
  await commitFiles(clearSide.desk, { "desks/alice/tandem-design/headers-model/workbench.html": null }, "delete bad html")
  const clearedRun = await runPushWorker({ root: clearSide.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })
  assert.equal(clearedRun.result, "blocked")
  assert.equal(clearedRun.reason, "conflict")
  const clearedStatus = readSyncStatus({ root: clearSide.desk, env: process.env })
  assert.equal(clearedStatus.quarantine, null, "explicitly cleared quarantine must stay null")
  assert.equal(clearedStatus.partial_delivery, false, "partial_delivery must clear once quarantine is verified cleared")
  assert.deepEqual(clearedStatus.paths, ["state.json"])
  assert.deepEqual(clearedStatus.blocking, [])
})

test("C4: remote edit to quarantined path clears cleanly when local repair matches upstream exactly or merges cleanly", async () => {
  // Probe C4a: exact local repair matching upstream clears quarantine cleanly.
  const exact = await mkCrewFixture({ prPolicy: false })
  await commitFiles(exact.elsewhere, { "desks/alice/track-a/t1/config.txt": "v0\n" }, "seed config")
  git(exact.elsewhere, ["push", "-q", "origin", "main"])
  git(exact.desk, ["pull", "-q", "--ff-only"])
  await commitFiles(exact.desk, {
    "desks/alice/track-a/t1/config.txt": "FORBIDDEN_CONTENT_MARKER\n",
    "desks/alice/track-a/t1/task.md": "---\ntitle: T1\nstatus: doing\n---\n\n- v1\n",
  }, "mixed")
  assert.equal((await runPushWorker({ root: exact.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })).result, "blocked")

  git(exact.elsewhere, ["pull", "-q", "--ff-only"])
  await commitFiles(exact.elsewhere, { "desks/alice/track-a/t1/config.txt": "v2-clean\n" }, "elsewhere v2")
  git(exact.elsewhere, ["push", "-q", "origin", "main"])

  // Locally repair config.txt to the exact upstream bytes (`v2-clean\n`).
  await commitFiles(exact.desk, { "desks/alice/track-a/t1/config.txt": "v2-clean\n" }, "local repair matches upstream")
  const exactRes = await runPushWorker({ root: exact.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })
  assert.equal(exactRes.result, "ok", `exact repair matching upstream must clear quarantine: ${JSON.stringify(exactRes)}`)
  assert.equal(readSyncStatus({ root: exact.desk, env: process.env }).blocked, false)
  assert.equal(readSyncStatus({ root: exact.desk, env: process.env }).quarantine, null)

  // Probe C4b: clean `.md` merge on a quarantined path clears quarantine once merged and landed.
  const md = await mkCrewFixture({ prPolicy: false })
  await commitFiles(md.elsewhere, { "desks/alice/track-a/t1/notes.md": "line 0\n" }, "seed notes")
  git(md.elsewhere, ["push", "-q", "origin", "main"])
  git(md.desk, ["pull", "-q", "--ff-only"])
  await commitFiles(md.desk, {
    "desks/alice/track-a/t1/notes.md": "line 0\nFORBIDDEN_CONTENT_MARKER\n",
    "desks/alice/track-a/t1/task.md": "---\ntitle: T1\nstatus: doing\n---\n\n- v1\n",
  }, "mixed md")
  assert.equal((await runPushWorker({ root: md.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })).result, "blocked")

  git(md.elsewhere, ["pull", "-q", "--ff-only"])
  await commitFiles(md.elsewhere, { "desks/alice/track-a/t1/notes.md": "line 0\nfrom-remote\n" }, "elsewhere notes")
  git(md.elsewhere, ["push", "-q", "origin", "main"])

  // Locally replace forbidden marker with admissible line.
  await commitFiles(md.desk, { "desks/alice/track-a/t1/notes.md": "line 0\nfrom-local-repaired\n" }, "repair notes.md")
  const notes = "desks/alice/track-a/t1/notes.md"
  const upstreamBlob = bare(md.origin, ["rev-parse", `main:${notes}`]).trim()
  const before = bare(md.origin, ["rev-parse", "main"])
  for (const command of ["merge-file", "cat-file"]) {
    const spawnGit = (cmd, args, opts) => {
      if (cmd === "git" && args.includes(command) && (command === "merge-file" || args.at(-1) === upstreamBlob)) {
        return command === "merge-file"
          ? { status: null, signal: "SIGTERM", stdout: "line 0\n", stderr: "", error: { code: "ETIMEDOUT" } }
          : { status: 0, stdout: Buffer.from("line 0\n"), stderr: Buffer.alloc(0), error: { code: "ENOBUFS" } }
      }
      return spawnSync(cmd, args, opts)
    }
    const interrupted = await runPushWorker({
      root: md.desk, clock: instantClock, debounceMs: 0, retryDelaysMs: [], fileProblem() {}, spawnGit,
    })
    assert.equal(interrupted.reason, "conflict")
    assert.equal(bare(md.origin, ["rev-parse", "main"]), before)
    assert.ok(readSyncStatus({ root: md.desk, env: process.env }).quarantine.paths.some(entry => entry.path === notes))
  }
  const mdRes = await runPushWorker({ root: md.desk, env: process.env, clock: instantClock, debounceMs: 0, fileProblem() {} })
  assert.equal(mdRes.result, "ok", `clean .md merge must clear quarantine: ${JSON.stringify(mdRes)}`)
  const mergedMd = bare(md.origin, ["show", "main:desks/alice/track-a/t1/notes.md"])
  assert.match(mergedMd, /from-remote/u)
  assert.match(mergedMd, /from-local-repaired/u)
  assert.equal(readSyncStatus({ root: md.desk, env: process.env }).blocked, false)
  assert.equal(readSyncStatus({ root: md.desk, env: process.env }).quarantine, null)
})

test("a timed-out commit for the saves that can go is made again instead of holding them back (#4181)", async () => {
  const { desk } = await mkCrewFixture({ prPolicy: false })
  await commitFiles(desk, {
    "desks/alice/track-a/t1/workbench.html": "<html>bad</html>\n",
    "desks/bob/track-b/good-task/task.md": "---\ntitle: Good\nstatus: doing\n---\n\n- ok\n",
  }, "mixed")
  let tries = 0
  const spawnGit = (cmd, args, opts) => cmd === "git" && args.includes("commit-tree") && ++tries === 1
    ? { status: null, signal: "SIGTERM", stdout: "", stderr: "", error: { code: "ETIMEDOUT" } }
    : spawnSync(cmd, args, opts)
  assert.equal(deliver({ root: desk, env: process.env, spawnGit }).state, "partial")
  assert.equal(tries, 2)
})

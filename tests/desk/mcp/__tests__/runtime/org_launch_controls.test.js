import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { mkdirSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { runLaunch } from "../../../../../plugins/desk/mcp/src/runtime/launch.js"
import { defaultOrgLaunchMission } from "../../../../../plugins/desk/mcp/src/runtime/org-launch.js"
import { cloneSeeded, makeIsolatedEnv, makeOrgMockCli, NOW, pluginRoot, runGit, scratch, seedPreexistingLeaderRepos } from "./_org_launch_helpers.js"

test("wrong-output control, cross-role regression guard, and worker/observer/publication failure modes fail closed", async () => {
  // 1. Wrong output on parser-builder skips observer & blocks downstream report-publisher while leaving repo.git untouched.
  const spec = defaultOrgLaunchMission()
  const sWrong = seedPreexistingLeaderRepos(spec)
  const rWrong = await runLaunch({
    mission: spec,
    desk: sWrong.deskBare,
    repo: sWrong.repoBare,
    host: "copilot",
    now: NOW,
    env: makeIsolatedEnv(makeOrgMockCli({ workerBehaviors: { "parser-builder": "wrong_output" } })),
    pluginRoot,
  })
  assert.equal(rWrong.ok, false)
  assert.equal(rWrong.action, "rejected_verification")
  assert.equal(rWrong.workersSpawned, 1)
  assert.equal(rWrong.observersSpawned, 0)
  assert.equal(rWrong.target.headCommit, sWrong.baselineSha)
  assert.equal(rWrong.orgChart.find((s) => s.role === "parser-builder").seatStatus, "rejected")
  assert.equal(rWrong.orgChart.find((s) => s.role === "report-publisher").holdReason, "waiting_on_handoff:parser-builder")

  // 2. Cross-role regression: report-publisher breaks schema-lead's schema/expense-schema.json while passing its own check!
  const sReg = seedPreexistingLeaderRepos(spec)
  const rReg = await runLaunch({
    mission: spec,
    desk: sReg.deskBare,
    repo: sReg.repoBare,
    host: "copilot",
    now: NOW,
    env: makeIsolatedEnv(makeOrgMockCli({ workerBehaviors: { "report-publisher": "break_upstream_and_report" } })),
    pluginRoot,
  })
  assert.equal(rReg.ok, false)
  assert.equal(rReg.action, "rejected_verification")
  assert.match(rReg.holdReason, /^regression_broke_verified_role:schema-lead:/u)
  assert.equal(rReg.orgChart.find((s) => s.role === "parser-builder").seatStatus, "launched")
  assert.equal(rReg.orgChart.find((s) => s.role === "report-publisher").seatStatus, "rejected")

  // 3. Worker failure modes: timeout, exit_fail, no_commit, amend_baseline, dirty_tree, commit_symlink, mutate_shared, observer mutate, observer reject.
  for (const [behavior, expectedReason] of [
    ["timeout", "worker_timeout"],
    ["exit_fail", "worker_exit_closed_2"],
    ["no_commit", "worker_made_no_commit"],
    ["amend_baseline", "worker_rewrote_baseline_history"],
    ["dirty_tree", "worker_left_uncommitted_changes"],
    ["commit_symlink", "symlink_not_allowed:badlink.md"],
  ]) {
    const s = seedPreexistingLeaderRepos(spec)
    const r = await runLaunch({
      mission: spec,
      desk: s.deskBare,
      repo: s.repoBare,
      host: "copilot",
      timeoutMs: behavior === "timeout" ? 1000 : 30_000,
      now: NOW,
      env: makeIsolatedEnv(makeOrgMockCli({ workerBehaviors: { "parser-builder": behavior } })),
      pluginRoot,
    })
    assert.equal(r.ok, false)
    assert.equal(r.orgChart.find((seat) => seat.role === "parser-builder").holdReason, expectedReason)
  }

  const sMut = seedPreexistingLeaderRepos(spec)
  const rMut = await runLaunch({
    mission: spec,
    desk: sMut.deskBare,
    repo: sMut.repoBare,
    host: "copilot",
    now: NOW,
    env: makeIsolatedEnv(makeOrgMockCli({ workerBehaviors: { "parser-builder": "mutate_shared" }, sharedRepoForAttack: sMut.repoBare })),
    pluginRoot,
  })
  assert.equal(rMut.ok, false)
  assert.match(rMut.orgChart.find((seat) => seat.role === "parser-builder").holdReason, /unauthorized_shared_repo_mutation;shared_target_mutated/u)

  for (const [obsBehavior, match] of [["mutate", /observer_mutated_target_files/u], ["reject", /observer_rejected:/u]]) {
    const s = seedPreexistingLeaderRepos(spec)
    const r = await runLaunch({
      mission: spec,
      desk: s.deskBare,
      repo: s.repoBare,
      host: "copilot",
      now: NOW,
      env: makeIsolatedEnv(makeOrgMockCli({ observerBehaviors: { "catalog/parser-builder": obsBehavior } })),
      pluginRoot,
    })
    assert.equal(r.ok, false)
    assert.match(r.orgChart.find((seat) => seat.role === "parser-builder").holdReason, match)
  }

  // 4. Mid-run publication fencing: another session appears before publish, target moved before publish, desk card modified before publish, and desk blocked-publish conflict.
  // An earlier session appears while the worker runs: this one stands down before publishing.
  const sElder = seedPreexistingLeaderRepos(spec)
  const elderScript = path.join(scratch("elder-"), "show.mjs")
  writeFileSync(elderScript, `import { showSession } from ${JSON.stringify(new URL("./_org_launch_helpers.js", import.meta.url).href)}\nshowSession(${JSON.stringify(sElder.deskBare)}, "catalog/parser-builder")\n`)
  const rElder = await runLaunch({
    mission: spec,
    desk: sElder.deskBare,
    repo: sElder.repoBare,
    host: "copilot",
    now: NOW,
    env: makeIsolatedEnv(makeOrgMockCli({ onCallScript: `if (agent === "desk:worker") spawnSync(process.execPath, [${JSON.stringify(elderScript)}]);` })),
    pluginRoot,
  })
  assert.equal(rElder.action, "stood_down")
  assert.equal(rElder.orgChart.find((s) => s.role === "parser-builder").holdReason, "stood_down:running_on:other-host")

  // Another commit lands during verification: this one is rebased onto it, verified again and published.
  const sTarget = seedPreexistingLeaderRepos(spec)
  const rTarget = await runLaunch({
    mission: spec,
    desk: sTarget.deskBare,
    repo: sTarget.repoBare,
    host: "copilot",
    now: NOW,
    env: makeIsolatedEnv(makeOrgMockCli({
      onCallScript: `if (agent === "desk:observer") { const tmp = ${JSON.stringify(scratch("target-mover-"))}; if (!existsSync(path.join(tmp, "r"))) { spawnSync("git", ["-C", tmp, "clone", "-q", "-b", "main", ${JSON.stringify(sTarget.repoBare)}, "r"]); const r = path.join(tmp, "r"); spawnSync("git", ["-C", r, "config", "user.name", "M"]); spawnSync("git", ["-C", r, "config", "user.email", "m@example.invalid"]); writeFileSync(path.join(r, "moved.txt"), "1"); spawnSync("git", ["-C", r, "add", "moved.txt"]); spawnSync("git", ["-C", r, "commit", "-q", "-m", "move"]); spawnSync("git", ["-C", r, "push", "-q", "origin", "main"]); } }`,
    })),
    pluginRoot,
  })
  const moved = rTarget.orgChart.find((s) => s.role === "parser-builder")
  assert.equal(moved.seatStatus, "launched", moved.holdReason)
  assert.equal(runGit(sTarget.repoBare, ["show", "main:moved.txt"], { bare: true }), "1")

  // Someone changed the card while this one worked: it stands down, publishing neither a second copy of the work nor a rejection.
  const sDeskPub = seedPreexistingLeaderRepos(spec)
  const headBeforeDeskPub = runGit(sDeskPub.repoBare, ["rev-parse", "main"], { bare: true })
  const deskMutTmp1 = scratch("desk-mut-1-")
  const rDeskPub = await runLaunch({
    mission: spec,
    desk: sDeskPub.deskBare,
    repo: sDeskPub.repoBare,
    host: "copilot",
    now: NOW,
    env: makeIsolatedEnv(makeOrgMockCli({
      onCallScript: `if (agent === "desk:observer") { const t = ${JSON.stringify(deskMutTmp1)}; spawnSync("git", ["-C", t, "clone", "-q", "-b", "main", ${JSON.stringify(sDeskPub.deskBare)}, "d"]); const d = path.join(t, "d"); spawnSync("git", ["-C", d, "config", "user.name", "M"]); spawnSync("git", ["-C", d, "config", "user.email", "m@example.invalid"]); const f = path.join(d, "catalog", "parser-builder", "task.md"); writeFileSync(f, readFileSync(f, "utf8") + "\\n<!-- race -->\\n"); spawnSync("git", ["-C", d, "add", "-A"]); spawnSync("git", ["-C", d, "commit", "-q", "-m", "race"]); spawnSync("git", ["-C", d, "push", "-q", "origin", "main"]); }`,
    })),
    pluginRoot,
  })
  assert.equal(rDeskPub.ok, false)
  assert.equal(rDeskPub.orgChart.find((s) => s.role === "parser-builder").holdReason, "stood_down:card_changed")
  assert.equal(runGit(sDeskPub.repoBare, ["rev-parse", "main"], { bare: true }), headBeforeDeskPub)

  const sDeskBlk = seedPreexistingLeaderRepos(spec)
  const deskMutTmp2 = scratch("desk-mut-2-")
  const rDeskBlk = await runLaunch({
    mission: spec,
    desk: sDeskBlk.deskBare,
    repo: sDeskBlk.repoBare,
    host: "copilot",
    now: NOW,
    env: makeIsolatedEnv(makeOrgMockCli({
      workerBehaviors: { "parser-builder": "wrong_output" },
      onCallScript: `if (agent === "desk:worker") { const t = ${JSON.stringify(deskMutTmp2)}; spawnSync("git", ["-C", t, "clone", "-q", "-b", "main", ${JSON.stringify(sDeskBlk.deskBare)}, "d"]); const d = path.join(t, "d"); spawnSync("git", ["-C", d, "config", "user.name", "M"]); spawnSync("git", ["-C", d, "config", "user.email", "m@example.invalid"]); const f = path.join(d, "catalog", "parser-builder", "task.md"); writeFileSync(f, readFileSync(f, "utf8") + "\\n<!-- race -->\\n"); spawnSync("git", ["-C", d, "add", "-A"]); spawnSync("git", ["-C", d, "commit", "-q", "-m", "race"]); spawnSync("git", ["-C", d, "push", "-q", "origin", "main"]); }`,
    })),
    pluginRoot,
  })
  assert.equal(rDeskBlk.ok, false)
  assert.equal(rDeskBlk.orgChart.find((s) => s.role === "parser-builder").holdReason, "stood_down:card_changed")
  assert.match(runGit(sDeskBlk.deskBare, ["show", "main:catalog/parser-builder/task.md"], { bare: true }), /<!-- race -->\s*$/u)
})

test("independent org criticism failure, mutation, timeout, authority drift, umbrella collision, and log-rejection controls fail closed", async () => {
  const spec = defaultOrgLaunchMission()
  // Run executable seats ONCE (with critic offline so critic is skipped), then cpSync this pre-critic verified state across all critic-control tests!
  const prepSpec = defaultOrgLaunchMission()
  prepSpec.resources.find((r) => r.id === "host-audit-c").available = false
  const prepBase = seedPreexistingLeaderRepos(prepSpec, { includeUmbrella: true })
  const prepRun = await runLaunch({ mission: prepSpec, desk: prepBase.deskBare, repo: prepBase.repoBare, host: "copilot", now: NOW, env: makeIsolatedEnv(makeOrgMockCli()), pluginRoot })
  assert.equal(prepRun.ok, false)
  assert.equal(prepRun.progress.verifiedRequired, 3)
  assert.equal(prepRun.critic.skipped, true)
  const freshPreCritic = () => cloneSeeded(prepBase)

  // 1. Critic rejection persisted -> ok: false, action: rejected_org_criticism; subsequent cold rerun sees org_critic_rejected_in_log (0 observers!).
  const sRej = freshPreCritic()
  const envRej = makeIsolatedEnv(makeOrgMockCli({ criticBehavior: "reject" }))
  const rRej = await runLaunch({ mission: spec, desk: sRej.deskBare, repo: sRej.repoBare, host: "copilot", now: NOW, env: envRej, pluginRoot })
  assert.equal(rRej.ok, false)
  assert.equal(rRej.action, "rejected_org_criticism")
  assert.equal(rRej.critic.verified, false)
  assert.equal(rRej.critic.persistedRecord, true)

  const rRejAgain = await runLaunch({ mission: spec, desk: sRej.deskBare, repo: sRej.repoBare, host: "copilot", now: NOW + 1000, env: makeIsolatedEnv(makeOrgMockCli()), pluginRoot })
  assert.equal(rRejAgain.ok, false)
  assert.equal(rRejAgain.action, "held_unauditable_effect")
  assert.equal(rRejAgain.holdReason, "org_critic_rejected_in_log")
  assert.equal(rRejAgain.observersSpawned, 0)

  // 2. Critic blocker finding, mutation, timeout, exit_fail, invalid_json.
  for (const [behavior, match] of [
    ["blocker_with_verified", /critic_blocker_finding/u],
    ["mutate", /critic_mutated_target_files/u],
    ["timeout", /critic_timeout/u],
    ["exit_fail", /critic_failed_closed_2/u],
    ["invalid_json", /critic_invalid_json/u],
  ]) {
    const s = freshPreCritic()
    const r = await runLaunch({
      mission: spec,
      desk: s.deskBare,
      repo: s.repoBare,
      host: "copilot",
      timeoutMs: behavior === "timeout" ? 1000 : 30_000,
      now: NOW,
      env: makeIsolatedEnv(makeOrgMockCli({ criticBehavior: behavior })),
      pluginRoot,
    })
    assert.equal(r.ok, false)
    assert.equal(r.action, "rejected_org_criticism")
    assert.match(r.holdReason, match)
  }

  // 3. Authority drift while org critic runs: target repo changed, umbrella card modified concurrently, and post-push desk rejection (cross-platform spawnSync wrapper!).
  const sDriftTarget = freshPreCritic()
  const driftT1 = scratch("drift-t1-")
  const rDriftT = await runLaunch({
    mission: spec,
    desk: sDriftTarget.deskBare,
    repo: sDriftTarget.repoBare,
    host: "copilot",
    now: NOW,
    env: makeIsolatedEnv(makeOrgMockCli({
      onCallScript: `if (prompt.includes("organization critic")) { const t = ${JSON.stringify(driftT1)}; spawnSync("git", ["-C", t, "clone", "-q", "-b", "main", ${JSON.stringify(sDriftTarget.repoBare)}, "r"]); const r = path.join(t, "r"); spawnSync("git", ["-C", r, "config", "user.name", "M"]); spawnSync("git", ["-C", r, "config", "user.email", "m@example.invalid"]); writeFileSync(path.join(r, "drift.txt"), "1"); spawnSync("git", ["-C", r, "add", "drift.txt"]); spawnSync("git", ["-C", r, "commit", "-q", "-m", "drift"]); spawnSync("git", ["-C", r, "push", "-q", "origin", "main"]); }`,
    })),
    pluginRoot,
  })
  assert.equal(rDriftT.ok, false)
  assert.equal(rDriftT.action, "held_authority_changed")
  assert.match(rDriftT.holdReason, /target_repo_changed/u)

  const sDriftUmb = freshPreCritic()
  const driftT2 = scratch("drift-t2-")
  const rDriftU = await runLaunch({
    mission: spec,
    desk: sDriftUmb.deskBare,
    repo: sDriftUmb.repoBare,
    host: "copilot",
    now: NOW,
    env: makeIsolatedEnv(makeOrgMockCli({
      onCallScript: `if (prompt.includes("organization critic")) { const t = ${JSON.stringify(driftT2)}; spawnSync("git", ["-C", t, "clone", "-q", "-b", "main", ${JSON.stringify(sDriftUmb.deskBare)}, "d"]); const d = path.join(t, "d"); spawnSync("git", ["-C", d, "config", "user.name", "M"]); spawnSync("git", ["-C", d, "config", "user.email", "m@example.invalid"]); const f = path.join(d, "catalog", "expense-catalog-org", "task.md"); writeFileSync(f, readFileSync(f, "utf8") + "\\n<!-- race -->\\n"); spawnSync("git", ["-C", d, "add", "-A"]); spawnSync("git", ["-C", d, "commit", "-q", "-m", "race"]); spawnSync("git", ["-C", d, "push", "-q", "origin", "main"]); }`,
    })),
    pluginRoot,
  })
  assert.equal(rDriftU.ok, false)
  assert.equal(rDriftU.action, "held_authority_changed")
  assert.match(rDriftU.holdReason, /umbrella_card_modified_concurrently/u)

  // Post-critic desk push failure (cross-platform: reject git push via spawnSyncImpl without POSIX shell hooks!).
  const sPushFail = freshPreCritic()
  const rPushFail = await runLaunch({
    mission: spec,
    desk: sPushFail.deskBare,
    repo: sPushFail.repoBare,
    host: "copilot",
    now: NOW,
    env: makeIsolatedEnv(makeOrgMockCli()),
    pluginRoot,
    spawnSyncImpl: (cmd, args, opts) => {
      if (cmd === "git" && Array.isArray(args) && args.includes("push") && args.some((a) => a.includes("HEAD:refs/heads/main"))) {
        return { status: 1, stdout: "", stderr: "simulated desk push refusal" }
      }
      return spawnSync(cmd, args, opts)
    },
  })
  assert.equal(rPushFail.ok, false)
  assert.equal(rPushFail.action, "held_observer_publish_failed")
  assert.match(rPushFail.holdReason, /org_critic_publish_failed:desk_push_conflict/u)

  // 4. Umbrella card collision with an unrelated card & unreadable umbrella card.
  const sCol = seedPreexistingLeaderRepos(spec)
  const colTmp = scratch("col-tmp-")
  runGit(colTmp, ["clone", "-q", "-b", "main", sCol.deskBare, "d"])
  const colDesk = path.join(colTmp, "d")
  runGit(colDesk, ["config", "user.name", "U"])
  runGit(colDesk, ["config", "user.email", "u@example.invalid"])
  const uDir = path.join(colDesk, spec.mission.track, spec.mission.id)
  mkdirSync(uDir, { recursive: true })
  writeFileSync(path.join(uDir, "task.md"), "---\nschema_version: 1\ntitle: \"Unrelated\"\nstatus: processing\n---\n\n# Unrelated\n", "utf8")
  runGit(colDesk, ["add", "-A"])
  runGit(colDesk, ["commit", "-q", "-m", "unrelated card"])
  runGit(colDesk, ["push", "-q", "origin", "main"])
  const rCol = await runLaunch({ mission: spec, desk: sCol.deskBare, repo: sCol.repoBare, host: "copilot", now: NOW, env: makeIsolatedEnv(makeOrgMockCli()), pluginRoot })
  assert.equal(rCol.ok, false)
  assert.equal(rCol.holdReason, "umbrella_card_collision")

  writeFileSync(path.join(uDir, "task.md"), "---\n<<<<<<< HEAD\nstatus: done\n---\n", "utf8")
  runGit(colDesk, ["add", "-A"])
  runGit(colDesk, ["commit", "-q", "-m", "corrupt umbrella"])
  runGit(colDesk, ["push", "-q", "origin", "main"])
  const rUnr = await runLaunch({ mission: spec, desk: sCol.deskBare, repo: sCol.repoBare, host: "copilot", now: NOW, env: makeIsolatedEnv(makeOrgMockCli()), pluginRoot })
  assert.equal(rUnr.ok, false)
  assert.equal(rUnr.holdReason, "umbrella_card_unreadable")
})

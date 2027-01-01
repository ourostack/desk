import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import * as path from "node:path"
import { defaultOrgLaunchMission } from "../../../../../plugins/desk/mcp/src/runtime/org-launch.js"
import { commitElsewhere, launchWith, runGit, seedPreexistingLeaderRepos } from "./_org_launch_helpers.js"

for (const fault of ["unknown push", "fetch", "merge-base"]) {
  test(`a competing tip is never overwritten when recovery cannot confirm the result: ${fault}`, async () => {
    let pushes = 0
    let failed = false
    const { run, seat, seeded } = await launchWith({ intercept: (cmd, args, repos) => {
      if (cmd !== "git" || path.basename(args[1]) !== "target-publish") return null
      if (args.includes("push")) {
        pushes += 1
        commitElsewhere(repos.repoBare, "unrelated.txt", "theirs\n")
        return { status: fault === "unknown push" ? null : 1 }
      }
      if (pushes && args.includes(fault === "unknown push" ? "--refs" : fault)) {
        failed = true
        return { status: 128 }
      }
      return null
    } })
    assert.equal(failed, true)
    assert.equal(pushes, 1)
    assert.equal(run.ok, false)
    assert.equal(seat.outcomeVerified, false)
    assert.match(seat.holdReason, fault === "unknown push" ? /could not be asked/ : /target_repo_unreadable/)
    assert.equal(runGit(seeded.repoBare, ["rev-parse", "main^"], { bare: true }), seeded.baselineSha)
  })
}

test("a failed target refresh returns completed seats and holds later work", async () => {
  for (const failAt of [1, 2, 3, 4]) {
    let fetches = 0
    const { run } = await launchWith({ intercept: (cmd, args) => {
      if (cmd === "git" && args.includes("fetch") && path.basename(args[1]) === "target-inspect" && ++fetches === failAt) {
        return { status: 1, stdout: "", stderr: "unreachable" }
      }
      return null
    } })
    assert.equal(run.orgChart.find((s) => s.role === "schema-lead").outcomeVerified, true)
    const finished = run.orgChart.find((s) => s.role === "parser-builder")
    assert.equal(finished.outcomeVerified, failAt > 1)
    if (failAt > 1) {
      assert.equal(finished.seatStatus, "launched")
      assert.ok(finished.verifiedCommit)
    }
    if (failAt === 4) assert.equal(run.orgChart.find((s) => s.role === "report-publisher").outcomeVerified, true)
    assert.equal(run.ok, false)
    assert.equal(run.workersSpawned, Math.floor(failAt / 2))
    assert.equal(run.critic.skipped, true)
    assert.match(run.holdReason, /target_repo_unreadable/u)
    assert.equal(run.target.headCommit, null)
    assert.equal(run.target.headTree, null)
  }
})

test("a failed target refresh returns results even when the Desk is unreachable too", async () => {
  let fetches = 0
  let unavailable = false
  const { run } = await launchWith({ intercept: (cmd, args) => {
    if (cmd === "git" && args.includes("fetch") && path.basename(args[1]) === "target-inspect" && ++fetches === 2) unavailable = true
    if (unavailable && cmd === "git" && args.includes("fetch")) return { status: 1, stdout: "", stderr: "unreachable" }
    return null
  } })
  assert.equal(run.orgChart.find((s) => s.role === "parser-builder").outcomeVerified, true)
  assert.equal(run.holdReason, "target_repo_unreadable")
})

test("a failed candidate transfer keeps the earlier publication even if the Desk also goes away", async () => {
  let transfers = 0
  const { run, seat } = await launchWith({ intercept: (cmd, args) => {
    if (cmd === "git" && args.includes("fetch") && path.basename(args[1]) === "target-publish") transfers += 1
    if (transfers === 2 && args.includes("fetch")) return { status: 1, stderr: "transfer interrupted" }
  } })
  assert.equal(run.ok, false)
  assert.equal(run.holdReason, "candidate_fetch_failed")
  assert.equal(seat.outcomeVerified, true)
  assert.ok(seat.verifiedCommit)
  assert.equal(run.orgChart.find((s) => s.role === "report-publisher").outcomeVerified, false)
  assert.equal(run.critic.skipped, true)
})

test("a role edit and an unreadable target are reported separately after the critic writes", async () => {
  let checks = 0
  const { run } = await launchWith({ intercept: (cmd, args, seeded) => {
    if (cmd === "git" && args.includes("ls-remote") && args.at(-1) === "refs/heads/main" && ++checks === 2) {
      commitElsewhere(seeded.deskBare, "catalog/parser-builder/log.md", "A new request\n")
      return { status: 1 }
    }
  } })
  assert.equal(run.holdReason, "org_critic_authority_changed:role_card_modified_concurrently;target_repo_unreadable")
  assert.equal(run.critic.verified, false)
  assert.equal(run.desk.published, false)
})

test("a failed refresh after a rejected push holds the seat and keeps prior results", async () => {
  let pushFailed = false
  const { run, seat } = await launchWith({ intercept: (cmd, args) => {
    if (cmd === "git" && args.includes("push") && path.basename(args[1]) === "target-publish") {
      pushFailed = true
      return { status: 1, stdout: "", stderr: "connection lost" }
    }
    if (pushFailed && cmd === "git" && args.includes("fetch") && path.basename(args[1]) === "target-inspect") {
      return { status: 1, stdout: "", stderr: "unreachable" }
    }
    return null
  } })
  assert.equal(pushFailed, true)
  assert.equal(seat.holdReason, "target_repo_unreadable")
  assert.equal(seat.outcomeVerified, false)
  assert.equal(run.orgChart.find((s) => s.role === "schema-lead").outcomeVerified, true)
  assert.equal(run.holdReason, "target_repo_unreadable")
  assert.equal(run.target.headCommit, null)
})

test("an unreadable Desk cannot be mistaken for an absent umbrella card", async () => {
  let audit = false
  const { run } = await launchWith({ intercept: (cmd, args) => {
    if (cmd === "git" && args.includes("ls-remote") && args.at(-1) === "refs/heads/main") audit = true
    if (audit && cmd === "git" && args.includes("fetch") && path.basename(args[1]) === "desk-authority") {
      return { status: 1, stdout: "", stderr: "unreachable" }
    }
    return null
  } })
  assert.equal(run.ok, false)
  assert.equal(run.holdReason, "desk_fetch_failed")
  assert.equal(run.desk.cardStatus, null)
  assert.equal(run.desk.published, false)
})

test("unreadable target audits hold adopted seats and the organization critic", async () => {
  for (const includeObserverLog of [false, true]) {
    const spec = defaultOrgLaunchMission()
    const seeded = seedPreexistingLeaderRepos(spec, { includeObserverLog })
    const { run } = await launchWith({ spec, seeded, intercept: (cmd, args) => {
      if (cmd === "git" && args.includes("ls-remote") && args.at(-1) === "refs/heads/main") {
        return { status: 1, stdout: "", stderr: "unreachable" }
      }
      return null
    } })
    if (includeObserverLog) {
      assert.equal(run.holdReason, "target_repo_unreadable")
      assert.equal(run.desk.published, false)
    } else {
      const leader = run.orgChart.find((s) => s.role === "schema-lead")
      assert.equal(leader.holdReason, "target_repo_unreadable")
      assert.equal(leader.outcomeVerified, false)
    }
  }
})

test("an adopted seat is held when its card cannot be read after recording verification", async () => {
  const spec = defaultOrgLaunchMission()
  const seeded = seedPreexistingLeaderRepos(spec, { includeObserverLog: false })
  let reads = 0
  const { run } = await launchWith({ spec, seeded, intercept: (cmd, args) => {
    if (cmd === "git" && args.includes("show") && args.some((arg) => arg.endsWith(":catalog/schema-lead/task.md")) && ++reads === 2) {
      return { status: 1, stdout: "", stderr: "unreadable" }
    }
    return null
  } })
  const leader = run.orgChart.find((s) => s.role === "schema-lead")
  assert.equal(leader.holdReason, "adopted_observer_publish_failed:audit_mismatch")
  assert.equal(leader.outcomeVerified, false)
  assert.equal(run.ok, false)
})

test("a rejected seat reports an unreadable target even when its blocked card was published", async () => {
  const { seat, run } = await launchWith({
    workerBehaviors: { "parser-builder": "wrong_output" },
    intercept: (cmd, args) => cmd === "git" && args.includes("ls-remote") && args.at(-1) === "refs/heads/main"
      ? { status: 1, stdout: "", stderr: "unreachable" }
      : null,
  })
  assert.equal(seat.seatStatus, "rejected")
  assert.match(seat.holdReason, /target_repo_unreadable/u)
  assert.equal(run.ok, false)
})

test("a push reported failed but already on the branch is recorded as the seat's work", async () => {
  let intercepted = false
  const { run, seat } = await launchWith({ intercept: (cmd, args, _seeded, opts) => {
    if (!intercepted && cmd === "git" && args.includes("push") && path.basename(args[1]) === "target-publish") {
      intercepted = true
      const pushed = spawnSync(cmd, args, opts)
      assert.equal(pushed.status, 0)
      return { status: 1, stdout: "", stderr: "connection lost" }
    }
    return null
  } })
  assert.equal(intercepted, true)
  assert.equal(seat.seatStatus, "launched")
  assert.equal(seat.outcomeVerified, true)
  assert.equal(run.observersSpawned, 3)
  assert.equal(run.ok, true)
})

test("a stopped push that lands after the first remote check is recorded as the seat's work", async () => {
  let pendingPush = null
  let checkedBeforeLanding = false
  let landedAfterCheck = false
  const { run, seat } = await launchWith({ intercept: (cmd, args, seeded) => {
    if (!pendingPush && !landedAfterCheck && cmd === "git" && args.includes("push") && path.basename(args[1]) === "target-publish") {
      pendingPush = args[1]
      return { status: null, stdout: "", stderr: "" }
    }
    if (pendingPush && args.includes("ls-remote") && args.includes("--refs")) checkedBeforeLanding = true
    if (pendingPush && checkedBeforeLanding && cmd === "git" && args.includes("fetch") && path.basename(args[1]) === "target-inspect") {
      runGit(seeded.repoBare, ["fetch", "-q", pendingPush, "+HEAD:refs/heads/main"], { bare: true })
      pendingPush = null
      landedAfterCheck = true
    }
    return null
  } })
  assert.equal(landedAfterCheck, true)
  assert.equal(seat.seatStatus, "launched")
  assert.equal(seat.outcomeVerified, true)
  assert.equal(run.observersSpawned, 3)
  assert.equal(run.ok, true)
})

for (const status of [1, null]) {
  test(`a push returning ${status} followed by another change does not verify the new head`, async () => {
    let ours
    const { run, seat, seeded } = await launchWith({ intercept: (cmd, args, seeded, opts) => {
      if (!ours && cmd === "git" && args.includes("push") && path.basename(args[1]) === "target-publish") {
        assert.equal(spawnSync(cmd, args, opts).status, 0)
        ours = runGit(seeded.repoBare, ["rev-parse", "main"], { bare: true })
        commitElsewhere(seeded.repoBare, "src/reconcile.js", "export const changedAfter = true\n")
        return { status, stdout: "", stderr: "connection lost" }
      }
      return null
    } })
    assert.equal(seat.seatStatus, "held")
    assert.equal(seat.holdReason, "target_advanced_after_own_push")
    assert.equal(seat.verifiedCommit, ours)
    assert.notEqual(run.target.headCommit, ours)
    assert.equal(seat.outcomeVerified, false)
    assert.equal(run.ok, false)
    const card = runGit(seeded.deskBare, ["show", `main:${run.mission.card}/task.md`], { bare: true })
    assert.match(card, /Reconcile .*parser-builder.*run drains launch again/u)
    assert.doesNotMatch(card, /Missing 0 seat/u)
    assert.match(run.status.join("\n"), /Reconcile .*parser-builder.*run drains launch again/u)
  })
}

test("a branch advancing after recovery keeps the recorded owner and commit but holds the new tip", async () => {
  let ours
  let refreshes = 0
  const { run, seat } = await launchWith({ intercept: (cmd, args, repos, opts) => {
    if (cmd !== "git") return null
    if (!ours && args.includes("push") && path.basename(args[1]) === "target-publish") {
      assert.equal(spawnSync(cmd, args, opts).status, 0)
      ours = runGit(repos.repoBare, ["rev-parse", "main"], { bare: true })
      return { status: null }
    }
    if (ours && args.includes("fetch") && path.basename(args[1]) === "target-inspect" && ++refreshes === 2) {
      commitElsewhere(repos.repoBare, "later.txt", "Unreviewed work\n")
    }
  } })
  assert.equal(seat.holdReason, "unrecorded_commits_past_verified_roles")
  assert.equal(seat.verifiedCommit, ours)
  assert.match(seat.owner, /^org-parser-builder-/)
  assert.equal(seat.outcomeVerified, false)
  assert.equal(run.critic.skipped, true)
  assert.match(run.status.join("\n"), /Reconcile .*parser-builder.*run drains launch again/u)
})

test("a confirmed stopped push that disappears before refresh is not replayed", async () => {
  let pushes = 0
  let observed = false
  const { run, seat, seeded } = await launchWith({ intercept: (cmd, args, repos, opts) => {
    if (cmd !== "git") return null
    if (args.includes("push") && path.basename(args[1]) === "target-publish") {
      pushes += 1
      assert.equal(spawnSync(cmd, args, opts).status, 0)
      return { status: null }
    }
    if (pushes && args.includes("ls-remote") && args.includes("--refs")) {
      const result = spawnSync(cmd, args, opts)
      observed = true
      runGit(repos.repoBare, ["update-ref", "refs/heads/main", repos.baselineSha], { bare: true })
      commitElsewhere(repos.repoBare, "unrelated.txt", "replacement\n")
      return result
    }
    return null
  } })
  assert.equal(observed, true)
  assert.equal(pushes, 1)
  assert.equal(seat.holdReason, "target_replaced_after_own_push")
  assert.equal(seat.outcomeVerified, false)
  assert.equal(run.critic.skipped, true)
  assert.equal(runGit(seeded.repoBare, ["rev-parse", "main^"], { bare: true }), seeded.baselineSha)
})

test("a stopped push followed by an unreadable refresh retains prior results", async () => {
  let stopped = false
  let ours
  const { run, seat } = await launchWith({ intercept: (cmd, args, _seeded, opts) => {
    if (!stopped && cmd === "git" && args.includes("push") && path.basename(args[1]) === "target-publish") {
      stopped = true
      assert.equal(spawnSync(cmd, args, opts).status, 0)
      ours = runGit(args[1], ["rev-parse", "HEAD"])
      return { status: null, stdout: "", stderr: "" }
    }
    if (stopped && cmd === "git" && args.includes("fetch") && path.basename(args[1]) === "target-inspect") {
      return { status: 1, stdout: "", stderr: "unreachable" }
    }
    return null
  } })
  assert.equal(stopped, true)
  assert.equal(seat.holdReason, "target_repo_unreadable")
  assert.equal(seat.verifiedCommit, ours)
  assert.equal(seat.outcomeVerified, false)
  assert.equal(run.orgChart.find((s) => s.role === "schema-lead").outcomeVerified, true)
  assert.equal(run.holdReason, "target_repo_unreadable")
})

test("an intervening commit between roles gives reconciliation guidance on both surfaces", async () => {
  let refreshes = 0
  const { run, seat, seeded } = await launchWith({ intercept: (cmd, args, repos) => {
    if (cmd === "git" && args.includes("fetch") && path.basename(args[1]) === "target-inspect" && ++refreshes === 3) {
      commitElsewhere(repos.repoBare, "later.txt", "Unreviewed work\n")
    }
  } })
  assert.equal(run.workersSpawned, 1)
  assert.equal(seat.outcomeVerified, true)
  assert.match(run.holdReason, /unrecorded_commits_past_verified_roles/)
  assert.match(run.status.join("\n"), /Reconcile .*report-publisher.*run drains launch again/)
  const card = runGit(seeded.deskBare, ["show", `main:${run.mission.card}/task.md`], { bare: true })
  assert.match(card, /Reconcile .*report-publisher.*run drains launch again/)
  assert.doesNotMatch(card, /Missing 0 seat/)
})

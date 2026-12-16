import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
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

  // 4. Mid-run publication fencing: lease stolen before publish, target moved before publish, desk card modified before publish, and desk blocked-publish conflict.
  const mutateDeskCard = (deskBare, relCard, msg) => {
    const c = scratch("desk-interferer-")
    runGit(c, ["clone", "-q", "-b", "main", deskBare, "d"])
    const d = path.join(c, "d")
    runGit(d, ["config", "user.name", "Interferer"])
    runGit(d, ["config", "user.email", "i@example.invalid"])
    const f = path.join(d, ...relCard.split("/"), "task.md")
    writeFileSync(f, `${readFileSync(f, "utf8")}\n<!-- modified -->\n`, "utf8")
    runGit(d, ["add", "-A"])
    runGit(d, ["commit", "-q", "-m", msg])
    runGit(d, ["push", "-q", "origin", "main"])
  }
  const deleteLeaseRef = (deskBare, card) => {
    const refs = runGit(deskBare, ["for-each-ref", "--format=%(refname)", "refs/leases/"], { bare: true }).split(/\r?\n/u).filter(Boolean)
    for (const ref of refs) runGit(deskBare, ["update-ref", "-d", ref], { bare: true })
  }

  // Lease deleted while worker runs -> lease_invalid_before_publish:no_lease.
  const sLease = seedPreexistingLeaderRepos(spec)
  const rLease = await runLaunch({
    mission: spec,
    desk: sLease.deskBare,
    repo: sLease.repoBare,
    host: "copilot",
    now: NOW,
    env: makeIsolatedEnv(makeOrgMockCli({
      onCallScript: `if (agent === "desk:worker") { const refs = spawnSync("git", ["--git-dir", ${JSON.stringify(sLease.deskBare)}, "for-each-ref", "--format=%(refname)", "refs/leases/"], { encoding: "utf8" }).stdout.trim().split(/\\r?\\n/u).filter(Boolean); for (const r of refs) spawnSync("git", ["--git-dir", ${JSON.stringify(sLease.deskBare)}, "update-ref", "-d", r]); }`,
    })),
    pluginRoot,
  })
  assert.equal(rLease.ok, false)
  assert.match(rLease.orgChart.find((s) => s.role === "parser-builder").holdReason, /^lease_invalid_before_publish:no_lease$/u)

  // Target branch moved during observer -> target_push_rejected.
  const sTarget = seedPreexistingLeaderRepos(spec)
  const rTarget = await runLaunch({
    mission: spec,
    desk: sTarget.deskBare,
    repo: sTarget.repoBare,
    host: "copilot",
    now: NOW,
    env: makeIsolatedEnv(makeOrgMockCli({
      onCallScript: `if (agent === "desk:observer") { const tmp = ${JSON.stringify(scratch("target-mover-"))}; spawnSync("git", ["-C", tmp, "clone", "-q", "-b", "main", ${JSON.stringify(sTarget.repoBare)}, "r"]); const r = path.join(tmp, "r"); spawnSync("git", ["-C", r, "config", "user.name", "M"]); spawnSync("git", ["-C", r, "config", "user.email", "m@example.invalid"]); writeFileSync(path.join(r, "moved.txt"), "1"); spawnSync("git", ["-C", r, "add", "moved.txt"]); spawnSync("git", ["-C", r, "commit", "-q", "-m", "move"]); spawnSync("git", ["-C", r, "push", "-q", "origin", "main"]); }`,
    })),
    pluginRoot,
  })
  assert.equal(rTarget.ok, false)
  assert.equal(rTarget.orgChart.find((s) => s.role === "parser-builder").holdReason, "target_push_rejected")

  // Desk card modified concurrently before verified publish -> desk_publish_failed:card_modified_concurrently.
  const sDeskPub = seedPreexistingLeaderRepos(spec)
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
  assert.equal(rDeskPub.orgChart.find((s) => s.role === "parser-builder").holdReason, "desk_publish_failed:card_modified_concurrently")

  // Desk card modified concurrently before blocked publish -> desk_blocked_publish_failed.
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
  assert.match(rDeskBlk.orgChart.find((s) => s.role === "parser-builder").holdReason, /desk_blocked_publish_failed:card_modified_concurrently/u)
  assert.ok(typeof mutateDeskCard === "function" && typeof deleteLeaseRef === "function")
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

test("blind observer and org critic receive exact-byte file-digests.json (no verify.files or verdict leaks), pass correct-digest claims, reject wrong-digest claims, and surface unobserved reasons", async () => {
  const { createHash } = await import("node:crypto")
  const spec = defaultOrgLaunchMission()
  const expectedCsvBuf = Buffer.from(spec.mission.seed.files["data/dépenses.csv"], "utf8")
  const expectedCsvSha = createHash("sha256").update(expectedCsvBuf).digest("hex")
  const wrongCsvSha = "0".repeat(64)

  // Custom mock CLI where BOTH per-role observer and org critic inspect file-digests.json directly from --add-dir (zero shell!)
  // and verify that (a) file-digests.json holds exact { path, bytes, sha256 } for data/dépenses.csv (non-ASCII!),
  // (b) file-digests.json NEVER exposes __desk_verify__ held-out files or deterministic pass/fail verdicts,
  // and (c) reports/résumé-conformité.md embeds the matching SHA-256 of data/dépenses.csv!
  const makeDigestMockCli = (embeddedSha, { roleUnobserved = null } = {}) => {
    const dir = scratch("mock-digest-cli-")
    const scriptPath = path.join(dir, "mock-copilot.mjs")
    const reconcileCode = [
      "export function reconcileExpenses(csvText, schema) {",
      "  const lines = csvText.trim().split(/\\r?\\n/u).filter((l) => l.trim().length > 0)",
      "  const seen = new Set(); const totals = new Map(); let totalUsdCents = 0; let duplicateCount = 0",
      "  for (let i = 1; i < lines.length; i += 1) {",
      "    const [id, dept, cur, raw] = lines[i].split(\",\").map((s) => s.trim())",
      "    const amt = Number(raw); const rate = schema.centsPerUnit[cur]",
      "    if (!id || !dept || !Number.isInteger(rate) || !Number.isInteger(amt)) throw new TypeError(\"bad\")",
      "    if (seen.has(id)) { duplicateCount += 1; continue }",
      "    seen.add(id); const c = amt * rate; totals.set(dept, (totals.get(dept) ?? 0) + c); totalUsdCents += c",
      "  }",
      "  return { departments: Object.fromEntries([...totals.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))), totalUsdCents, rowCount: seen.size, duplicateCount }",
      "}",
      "",
    ].join("\n")
    const reportCode = [
      "import { reconcileExpenses } from \"./reconcile.js\"",
      "export function formatComplianceReport(csv, schema) {",
      "  const out = reconcileExpenses(csv, schema)",
      `  return ["# Compliance Summary", "", ...Object.entries(out.departments).map(([d, c]) => "- " + d + ": " + c), "- Total USD cents: " + out.totalUsdCents, "- Unique rows: " + out.rowCount, "- Duplicates ignored: " + out.duplicateCount, "- Source CSV SHA-256: ${embeddedSha}", ""].join("\\n")`,
      "}",
      "",
    ].join("\n")
    const code = `
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { pathToFileURL } from "node:url"

const args = process.argv.slice(2)
const agent = args[args.indexOf("--agent") + 1] ?? ""
const prompt = args[args.indexOf("-p") + 1] ?? ""
const addDirIdx = args.indexOf("--add-dir")
const evidenceDir = addDirIdx >= 0 ? args[addDirIdx + 1] : null
const cwd = process.cwd()
const emit = (text) => {
  process.stdout.write(JSON.stringify({ type: "subagent.selected", data: { agentName: agent } }) + "\\n")
  process.stdout.write(JSON.stringify({ type: "assistant.message", data: { content: text } }) + "\\n")
  process.stdout.write(JSON.stringify({ type: "result", exitCode: 0 }) + "\\n")
}
const git = (a) => spawnSync("git", ["-C", cwd, "-c", "core.quotePath=false", ...a], { encoding: "utf8", windowsHide: true })

if (agent === "desk:worker") {
  const roleId = (/^Role:\\s*([A-Za-z0-9._-]+)/mu.exec(prompt) ?? [])[1] ?? ""
  if (roleId === "parser-builder") {
    writeFileSync(path.join(cwd, "src", "reconcile.js"), ${JSON.stringify(reconcileCode)}, "utf8")
    git(["add", "src/reconcile.js"])
    git(["commit", "-q", "-m", "Implement reconcileExpenses"])
    emit("Done"); process.exit(0)
  }
  writeFileSync(path.join(cwd, "src", "report.js"), ${JSON.stringify(reportCode)}, "utf8")
  const mod = await import(pathToFileURL(path.join(cwd, "src", "report.js")).href)
  const schema = JSON.parse(readFileSync(path.join(cwd, "schema", "expense-schema.json"), "utf8"))
  const csv = readFileSync(path.join(cwd, "data", "dépenses.csv"), "utf8")
  mkdirSync(path.join(cwd, "reports"), { recursive: true })
  writeFileSync(path.join(cwd, "reports", "résumé-conformité.md"), mod.formatComplianceReport(csv, schema), "utf8")
  git(["add", "-A"])
  git(["commit", "-q", "-m", "Publish report with embedded source SHA-256"])
  emit("Done"); process.exit(0)
}

if (agent === "desk:observer") {
  const digestPath = path.join(evidenceDir, "file-digests.json")
  const digestRaw = readFileSync(digestPath, "utf8")
  const digests = JSON.parse(digestRaw)
  // Guard: no held-out verifier files or deterministic pass/fail spoiler leaked into file-digests.json!
  const leaked = digests.files.some((f) => f.path.includes("__desk_verify__")) || /deterministicCheckPassed|verify_exited/u.test(digestRaw)
  const csvEntry = digests.files.find((f) => f.path === "data/dépenses.csv")
  const isOrgCritic = prompt.includes("organization critic")

  if (leaked || !csvEntry || csvEntry.bytes !== ${expectedCsvBuf.length} || csvEntry.sha256 !== ${JSON.stringify(expectedCsvSha)}) {
    const msg = "file-digests.json missing or leaked"
    emit(JSON.stringify(isOrgCritic
      ? { verdict: "rejected", evidenceSupported: false, summary: msg, inspectedFiles: ["data/dépenses.csv"], findings: [{ severity: "blocker", aspect: "deliverable", detail: msg }], unobserved: [] }
      : { evidenceSupported: false, summary: msg, inspectedFiles: ["data/dépenses.csv"], defects: [msg], unobserved: [] }))
    process.exit(0)
  }

  if (!isOrgCritic) {
    if (${JSON.stringify(roleUnobserved)} && prompt.includes("catalog/parser-builder")) {
      emit(JSON.stringify({ evidenceSupported: true, summary: "Format ok", inspectedFiles: ["src/reconcile.js", "file-digests.json"], defects: [], unobserved: [${JSON.stringify(roleUnobserved)}] }))
      process.exit(0)
    }
    const target = existsSync(path.join(cwd, "reports", "résumé-conformité.md")) ? "reports/résumé-conformité.md" : "src/reconcile.js"
    emit(JSON.stringify({ evidenceSupported: true, summary: "Verified with file-digests.json", inspectedFiles: [target, "file-digests.json"], defects: [], unobserved: [] }))
    process.exit(0)
  }

  // Blind org critic checks embedded SHA-256 in reports/résumé-conformité.md strictly against file-digests.json!
  const reportText = readFileSync(path.join(cwd, "reports", "résumé-conformité.md"), "utf8")
  const matched = reportText.includes("Source CSV SHA-256: " + csvEntry.sha256)
  if (matched) {
    emit(JSON.stringify({
      verdict: "verified",
      evidenceSupported: true,
      summary: "Embedded source CSV SHA-256 matches exact-byte file-digests.json",
      inspectedFiles: ["reports/résumé-conformité.md", "data/dépenses.csv", "file-digests.json"],
      findings: [],
      unobserved: [],
    }))
  } else {
    emit(JSON.stringify({
      verdict: "rejected",
      evidenceSupported: false,
      summary: "Embedded source CSV SHA-256 disagrees with file-digests.json",
      inspectedFiles: ["reports/résumé-conformité.md", "data/dépenses.csv", "file-digests.json"],
      findings: [{ severity: "blocker", aspect: "handoff", role: "report-publisher", detail: "Report embedded wrong SHA-256 for data/dépenses.csv" }],
      unobserved: ["Upstream digest mismatch prevented attestation"],
    }))
  }
  process.exit(0)
}
`
    writeFileSync(scriptPath, code, "utf8")
    return scriptPath
  }

  // 1. Correct-digest control -> blind observer & org critic verify exact SHA-256 via file-digests.json and pass!
  const sGood = seedPreexistingLeaderRepos(spec)
  const rGood = await runLaunch({ mission: spec, desk: sGood.deskBare, repo: sGood.repoBare, host: "copilot", now: NOW, env: makeIsolatedEnv(makeDigestMockCli(expectedCsvSha)), pluginRoot })
  assert.equal(rGood.ok, true)
  assert.equal(rGood.critic.verified, true)
  assert.equal(rGood.critic.handsOff, true)

  // 2. Wrong-digest control -> deterministic check passes, yet blind org critic catches wrong SHA-256 via file-digests.json and surfaces BOTH blocker & unobserved!
  const sWrong = seedPreexistingLeaderRepos(spec)
  const rWrong = await runLaunch({ mission: spec, desk: sWrong.deskBare, repo: sWrong.repoBare, host: "copilot", now: NOW, env: makeIsolatedEnv(makeDigestMockCli(wrongCsvSha)), pluginRoot })
  assert.equal(rWrong.ok, false)
  assert.equal(rWrong.action, "rejected_org_criticism")
  assert.equal(rWrong.critic.handsOff, true)
  assert.match(rWrong.holdReason, /Report embedded wrong SHA-256 for data\/dépenses\.csv/u)
  assert.match(rWrong.holdReason, /unobserved: Upstream digest mismatch prevented attestation/u)
  assert.match(rWrong.status[0], /unobserved: Upstream digest mismatch prevented attestation/u)

  // 3. Per-role blind observer unobserved reason surfaced directly in holdReason & status!
  const sUnobs = seedPreexistingLeaderRepos(spec)
  const rUnobs = await runLaunch({ mission: spec, desk: sUnobs.deskBare, repo: sUnobs.repoBare, host: "copilot", now: NOW, env: makeIsolatedEnv(makeDigestMockCli(expectedCsvSha, { roleUnobserved: "cannot verify external checksum" })), pluginRoot })
  assert.equal(rUnobs.ok, false)
  assert.equal(rUnobs.action, "rejected_verification")
  assert.match(rUnobs.holdReason, /unobserved: cannot verify external checksum/u)
  assert.match(rUnobs.status[0], /unobserved: cannot verify external checksum/u)
})


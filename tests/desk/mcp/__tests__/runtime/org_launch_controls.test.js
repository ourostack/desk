import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { mkdirSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { runLaunch } from "../../../../../plugins/desk/mcp/src/runtime/launch.js"
import { defaultOrgLaunchMission } from "../../../../../plugins/desk/mcp/src/runtime/org-launch.js"
import { cloneSeeded, makeIsolatedEnv, makeOrgMockCli, NOW, pluginRoot, runGit, scratch, seedPreexistingLeaderRepos, showSession } from "./_org_launch_helpers.js"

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

/** One launch of the default organization whose git and gh calls go through `intercept`, which returns a result to use instead of running them. */
async function launchWith({ intercept = () => null, spec = defaultOrgLaunchMission(), workerBehaviors = {}, seeded = seedPreexistingLeaderRepos(spec) }) {
  const run = await runLaunch({
    mission: spec, desk: seeded.deskBare, repo: seeded.repoBare, host: "copilot", now: NOW, pluginRoot, env: makeIsolatedEnv(makeOrgMockCli({ workerBehaviors })),
    spawnSyncImpl: (cmd, args, opts) => intercept(cmd, args, seeded) ?? spawnSync(cmd, args, opts),
  })
  return { run, seeded, seat: run.orgChart.find((s) => s.role === "parser-builder") }
}

/** Commits `content` to `file` on main of a shared repository, as another host would. */
function commitElsewhere(bare, file, content) {
  const dir = scratch("elsewhere-")
  runGit(dir, ["clone", "-q", "-b", "main", bare, "r"])
  writeFileSync(path.join(dir, "r", ...file.split("/")), content)
  runGit(path.join(dir, "r"), ["add", "-A"])
  runGit(path.join(dir, "r"), ["-c", "user.name=O", "-c", "user.email=o@example.invalid", "commit", "-q", "-m", "theirs"])
  runGit(path.join(dir, "r"), ["push", "-q", "origin", "main"])
}

test("a seat is left alone when its work is someone else's, cannot be read, or its card has just changed", async () => {
  const owned = () => {
    const spec = defaultOrgLaunchMission()
    delete spec.judgment.allowPartialProgress
    spec.roles.find((r) => r.id === "parser-builder").work = "https://github.com/o/r/issues/12"
    return spec
  }
  const theirs = await launchWith({ spec: owned(), intercept: (cmd, args) => (cmd === "gh" ? { status: 0, stdout: args.includes("user") ? "me" : "alice" } : null) })
  assert.deepEqual([theirs.seat.seatStatus, theirs.seat.holdReason, theirs.run.action], ["owned", "owned_by:alice", "left_to_owner"])
  const unread = await launchWith({ spec: owned(), intercept: (cmd) => (cmd === "gh" ? { status: 1, stderr: "HTTP 502" } : null) })
  assert.deepEqual([unread.seat.seatStatus, unread.seat.holdReason, unread.run.action], ["held", "owner_unreadable:HTTP 502", "held_owner_unreadable"])

  let changed = false
  const card = await launchWith({ intercept: (_cmd, args, seeded) => {
    if (!changed && args.some((arg) => arg.startsWith("+refs/seats/"))) {
      changed = true
      commitElsewhere(seeded.deskBare, "catalog/parser-builder/log.md", "theirs\n")
      commitElsewhere(seeded.deskBare, "catalog/parser-builder/task.md", "---\nstatus: processing\n---\n")
    }
    return null
  } })
  assert.deepEqual([card.seat.holdReason, card.run.action, card.run.workersSpawned], ["stood_down:card_changed", "stood_down", 0])
})

test("the critic's seat is left to a session already on it", async () => {
  const spec = defaultOrgLaunchMission()
  const seeded = seedPreexistingLeaderRepos(spec)
  showSession(seeded.deskBare, `${spec.mission.track}/${spec.mission.id}`)
  const { run } = await launchWith({ spec, seeded })
  assert.equal(run.action, "left_to_owner")
  assert.equal(run.holdReason, "running_on:other-host")
})

test("a push to the shared branch or the Desk that does not go through is reported as what happened", async () => {
  const toTarget = (args) => args.includes("push") && path.basename(args[1]) === "target-publish"
  const refused = await launchWith({ intercept: (_cmd, args) => (toTarget(args) ? { status: 1, stdout: "", stderr: "protected branch\nmore" } : null) })
  assert.equal(refused.seat.holdReason, "target_push_rejected:protected branch")

  // The other host changed the same file, so this seat's commits cannot be carried onto it.
  let moved = false
  const conflict = await launchWith({ intercept: (_cmd, args, seeded) => {
    if (!moved && toTarget(args)) {
      moved = true
      commitElsewhere(seeded.repoBare, "src/reconcile.js", "export const theirs = true\n")
    }
    return null
  } })
  assert.equal(conflict.seat.holdReason, "stood_down:branch_moved")
  assert.equal(runGit(conflict.seeded.repoBare, ["show", "main:src/reconcile.js"], { bare: true }), "export const theirs = true")

  for (const [workerBehaviors, commit, reason] of [
    [{}, "Complete role parser-builder", /^desk_publish_failed:desk_push_conflict$/u],
    [{ "parser-builder": "wrong_output" }, "Record rejected launch for role parser-builder", /;desk_blocked_publish_failed:desk_push_conflict$/u],
  ]) {
    let recording = false
    const { seat } = await launchWith({ workerBehaviors, intercept: (_cmd, args) => {
      if (args.includes("commit")) recording = args.at(-1).startsWith(commit)
      return recording && args.includes("push") && args.includes("HEAD:refs/heads/main") ? { status: 1, stdout: "", stderr: "non-fast-forward" } : null
    } })
    assert.match(seat.holdReason, reason)
  }
})

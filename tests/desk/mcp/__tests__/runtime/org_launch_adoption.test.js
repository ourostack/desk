import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { mkdirSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { parseFrontmatterLite } from "../../../../../plugins/desk/mcp/src/desk/frontmatter-lite.js"
import { runDrainsCli } from "../../../../../plugins/desk/mcp/src/runtime/drains-cli.js"
import { defaultLaunchMission, runLaunch } from "../../../../../plugins/desk/mcp/src/runtime/launch.js"
import { claimCard } from "../../../../../plugins/desk/mcp/src/runtime/leases.js"
import { defaultOrgLaunchMission } from "../../../../../plugins/desk/mcp/src/runtime/org-launch.js"
import { cloneSeeded, drainsScript, makeIsolatedEnv, makeOrgMockCli, NOW, pluginRoot, runGit, scratch, seedPreexistingLeaderRepos } from "./_org_launch_helpers.js"

test("adopted leader edge cases, active leader adoption, prior leases, tamper checks, and preflight guards", async () => {
  const spec = defaultOrgLaunchMission()
  const env = makeIsolatedEnv(makeOrgMockCli())

  // 1. Preexisting done leader WITHOUT observer log yet & WITHOUT validator -> blind desk:observer runs (0 workers!) & persists fail-closed; offline host still adopted!
  const offlineSpec = defaultOrgLaunchMission()
  offlineSpec.resources.push({ id: "host-offline-lead", failureDomain: "domain-z", capabilities: ["csv"], authority: ["repo:synthetic/catalog"], available: false })
  const sNoLog = seedPreexistingLeaderRepos(offlineSpec, { includeObserverLog: false, validator: null, leaderHost: "host-offline-lead" })
  const rNoLog = await runLaunch({ mission: offlineSpec, desk: sNoLog.deskBare, repo: sNoLog.repoBare, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(rNoLog.ok, true)
  assert.equal(rNoLog.orgChart.find((s) => s.role === "schema-lead").seatStatus, "adopted")
  assert.equal(rNoLog.orgChart.find((s) => s.role === "schema-lead").host, "host-offline-lead")
  assert.equal(rNoLog.observersSpawned, 4) // adopted schema-lead + parser-builder + report-publisher + org-critic

  // Adopted leader observer rejection, authority drift, and publish failure.
  const sAdoptRej = seedPreexistingLeaderRepos(spec, { includeObserverLog: false })
  const rAdoptRej = await runLaunch({
    mission: spec,
    desk: sAdoptRej.deskBare,
    repo: sAdoptRej.repoBare,
    host: "copilot",
    now: NOW,
    env: makeIsolatedEnv(makeOrgMockCli({ observerBehaviors: { "catalog/schema-lead": "reject" } })),
    pluginRoot,
  })
  assert.equal(rAdoptRej.ok, false)
  assert.match(rAdoptRej.orgChart.find((s) => s.role === "schema-lead").holdReason, /^adopted_leader_observer_rejected:Role deliverable defective \| defects: missing validation$/u)

  const sAdoptDrift = seedPreexistingLeaderRepos(spec, { includeObserverLog: false })
  const adTmp = scratch("ad-drift-")
  const rAdoptDrift = await runLaunch({
    mission: spec,
    desk: sAdoptDrift.deskBare,
    repo: sAdoptDrift.repoBare,
    host: "copilot",
    now: NOW,
    env: makeIsolatedEnv(makeOrgMockCli({
      onCallScript: `if (agent === "desk:observer" && prompt.includes("catalog/schema-lead")) { const t = ${JSON.stringify(adTmp)}; spawnSync("git", ["-C", t, "clone", "-q", "-b", "main", ${JSON.stringify(sAdoptDrift.deskBare)}, "d"]); const d = path.join(t, "d"); spawnSync("git", ["-C", d, "config", "user.name", "M"]); spawnSync("git", ["-C", d, "config", "user.email", "m@example.invalid"]); const f = path.join(d, "catalog", "schema-lead", "task.md"); writeFileSync(f, readFileSync(f, "utf8") + "\\n<!-- race -->\\n"); spawnSync("git", ["-C", d, "add", "-A"]); spawnSync("git", ["-C", d, "commit", "-q", "-m", "race"]); spawnSync("git", ["-C", d, "push", "-q", "origin", "main"]); }`,
    })),
    pluginRoot,
  })
  assert.equal(rAdoptDrift.ok, false)
  assert.match(rAdoptDrift.orgChart.find((s) => s.role === "schema-lead").holdReason, /^adopted_authority_changed:card_modified_concurrently$/u)

  const sAdoptHook = seedPreexistingLeaderRepos(spec, { includeObserverLog: false })
  const rAdoptHook = await runLaunch({
    mission: spec,
    desk: sAdoptHook.deskBare,
    repo: sAdoptHook.repoBare,
    host: "copilot",
    now: NOW,
    env,
    pluginRoot,
    spawnSyncImpl: (cmd, args, opts) => {
      if (cmd === "git" && Array.isArray(args) && args.includes("push") && args.some((a) => a.includes("HEAD:refs/heads/main"))) {
        return { status: 1, stdout: "", stderr: "simulated desk push refusal" }
      }
      return spawnSync(cmd, args, opts)
    },
  })
  assert.equal(rAdoptHook.ok, false)
  assert.match(rAdoptHook.orgChart.find((s) => s.role === "schema-lead").holdReason, /^adopted_observer_publish_failed:/u)

  // 2. Adopted leader unauthorized / unknown host / missing identity / exceeds capacity / commit mismatch / primary failure / observer rejected in log.
  const sUnauth = seedPreexistingLeaderRepos(spec, { leaderHost: "unknown-host" })
  const rUnauth = await runLaunch({ mission: spec, desk: sUnauth.deskBare, repo: sUnauth.repoBare, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(rUnauth.ok, false)
  assert.equal(rUnauth.orgChart.find((s) => s.role === "schema-lead").holdReason, "adopted_leader_unauthorized")

  const sNoId = seedPreexistingLeaderRepos(spec, { leaderOwner: null, leaderHost: null })
  const rNoId = await runLaunch({ mission: spec, desk: sNoId.deskBare, repo: sNoId.repoBare, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(rNoId.ok, false)
  assert.equal(rNoId.orgChart.find((s) => s.role === "schema-lead").holdReason, "adopted_leader_identity_missing")

  // Two preexisting done leaders on host-compute-a with maxRolesPerHost: 1 -> second exceeds capacity!
  const sTwoDone = seedPreexistingLeaderRepos(spec)
  const capTwoSpec = defaultOrgLaunchMission()
  capTwoSpec.judgment.maxRolesPerHost = 1
  // Add a second done role on host-compute-a by editing parser-builder card to status: done at baselineSha
  const tdTmp = scratch("td-tmp-")
  runGit(tdTmp, ["clone", "-q", "-b", "main", sTwoDone.deskBare, "d"])
  const tdDesk = path.join(tdTmp, "d")
  runGit(tdDesk, ["config", "user.name", "U"])
  runGit(tdDesk, ["config", "user.email", "u@example.invalid"])
  writeFileSync(path.join(tdDesk, "catalog", "parser-builder", "task.md"), `---\nschema_version: 1\ntitle: "P"\nstatus: done\nowner: "lead-2"\nhost: "host-compute-a"\nvalidator: "desk:observer"\nevidence:\n  kind: commit\n  ref: ${JSON.stringify(sTwoDone.baselineSha)}\n  recorded_at: ${JSON.stringify(new Date(NOW).toISOString())}\n---\n\n# P\n`, "utf8")
  runGit(tdDesk, ["add", "-A"])
  runGit(tdDesk, ["commit", "-q", "-m", "second done on same host"])
  runGit(tdDesk, ["push", "-q", "origin", "main"])
  const rCapTwo = await runLaunch({ mission: capTwoSpec, desk: sTwoDone.deskBare, repo: sTwoDone.repoBare, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(rCapTwo.ok, false)
  assert.equal(rCapTwo.orgChart.find((s) => s.role === "parser-builder").holdReason, "adopted_leader_exceeds_host_capacity")

  // Declared done with failing primary check (maxRolesPerHost: 2 so it reaches primary check!).
  const rFailPrimary = await runLaunch({ mission: spec, desk: sTwoDone.deskBare, repo: sTwoDone.repoBare, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(rFailPrimary.ok, false)
  assert.equal(rFailPrimary.orgChart.find((s) => s.role === "parser-builder").holdReason, "declared_done_failed_primary_check")

  // Declared done with commit mismatch (bogus SHA).
  writeFileSync(path.join(tdDesk, "catalog", "parser-builder", "task.md"), `---\nschema_version: 1\ntitle: "P"\nstatus: done\nowner: "lead-2"\nhost: "host-compute-a"\nvalidator: "desk:observer"\nevidence:\n  kind: commit\n  ref: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef"\n---\n\n# P\n`, "utf8")
  runGit(tdDesk, ["add", "-A"])
  runGit(tdDesk, ["commit", "-q", "-m", "bad commit ref"])
  runGit(tdDesk, ["push", "-q", "origin", "main"])
  const rBadRef = await runLaunch({ mission: spec, desk: sTwoDone.deskBare, repo: sTwoDone.repoBare, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(rBadRef.ok, false)
  assert.equal(rBadRef.orgChart.find((s) => s.role === "parser-builder").holdReason, "declared_done_commit_mismatch")

  // Declared done with observer rejection in log.md.
  const sObsRejLog = seedPreexistingLeaderRepos(spec, { includeObserverLog: false })
  const orTmp = scratch("or-tmp-")
  runGit(orTmp, ["clone", "-q", "-b", "main", sObsRejLog.deskBare, "d"])
  const orDesk = path.join(orTmp, "d")
  runGit(orDesk, ["config", "user.name", "U"])
  runGit(orDesk, ["config", "user.email", "u@example.invalid"])
  writeFileSync(path.join(orDesk, "catalog", "schema-lead", "log.md"), `- Observer: desk:observer | commit: ${sObsRejLog.baselineSha} | evidence_supported: false\n`, "utf8")
  runGit(orDesk, ["add", "-A"])
  runGit(orDesk, ["commit", "-q", "-m", "rejected log"])
  runGit(orDesk, ["push", "-q", "origin", "main"])
  const rObsRejLog = await runLaunch({ mission: spec, desk: sObsRejLog.deskBare, repo: sObsRejLog.repoBare, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(rObsRejLog.ok, false)
  assert.equal(rObsRejLog.orgChart.find((s) => s.role === "schema-lead").holdReason, "declared_done_observer_rejected_in_log")

  // 3. Tip tamper check: extra unrecorded commit past verified schema-lead -> unrecorded_commits_past_verified_roles!
  const sTamper = seedPreexistingLeaderRepos(spec)
  const tpTmp = scratch("tp-tmp-")
  runGit(tpTmp, ["clone", "-q", "-b", "main", sTamper.repoBare, "r"])
  const tpRepo = path.join(tpTmp, "r")
  runGit(tpRepo, ["config", "user.name", "T"])
  runGit(tpRepo, ["config", "user.email", "t@example.invalid"])
  writeFileSync(path.join(tpRepo, "rogue.txt"), "tamper", "utf8")
  runGit(tpRepo, ["add", "rogue.txt"])
  runGit(tpRepo, ["commit", "-q", "-m", "unrecorded commit"])
  runGit(tpRepo, ["push", "-q", "origin", "main"])
  const rTamper = await runLaunch({ mission: spec, desk: sTamper.deskBare, repo: sTamper.repoBare, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(rTamper.ok, false)
  assert.equal(rTamper.holdReason, "unrecorded_commits_past_verified_roles")
  assert.equal(rTamper.workersSpawned, 0)

  // Tamper that ALSO breaks schema-lead's check at HEAD -> declared_done_regressed_at_head!
  writeFileSync(path.join(tpRepo, "schema", "expense-schema.json"), "{\"baseCurrency\":\"JPY\"}\n", "utf8")
  runGit(tpRepo, ["add", "schema/expense-schema.json"])
  runGit(tpRepo, ["commit", "-q", "-m", "break schema at HEAD"])
  runGit(tpRepo, ["push", "-q", "origin", "main"])
  const rRegHead = await runLaunch({ mission: spec, desk: sTamper.deskBare, repo: sTamper.repoBare, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(rRegHead.ok, false)
  assert.equal(rRegHead.orgChart.find((s) => s.role === "schema-lead").holdReason, "declared_done_regressed_at_head")

  // 4. Active existing leader adoption (`lease.state === "held"` on authorized available host) & unauthorized/unknown prior lease!
  const sActive = seedPreexistingLeaderRepos(spec)
  const actTmp = scratch("act-tmp-")
  const leaseHome = path.join(actTmp, "copilot-home")
  const sessionId = "active-leader-session-1"
  mkdirSync(path.join(leaseHome, "session-state", sessionId), { recursive: true })
  writeFileSync(path.join(leaseHome, "session-state", sessionId, "events.jsonl"), `${JSON.stringify({ type: "session.start", timestamp: new Date(NOW).toISOString() })}\n`, "utf8")
  runGit(actTmp, ["clone", "-q", "-b", "main", sActive.deskBare, "d"])
  await claimCard({ authority: path.join(actTmp, "d"), host: "host-compute-a", card: "catalog/parser-builder", owner: sessionId, repo: "local/target", branch: "main", now: NOW, env: { ...env, COPILOT_HOME: leaseHome }, push: () => ({ state: "none" }), allowTakeover: false })
  const rActive = await runLaunch({ mission: spec, desk: sActive.deskBare, repo: sActive.repoBare, host: "copilot", now: NOW + 1000, env, pluginRoot, leaseCopilotHome: leaseHome })
  assert.equal(rActive.ok, false)
  assert.equal(rActive.action, "held_active_leader")
  assert.equal(rActive.workersSpawned, 0)
  assert.equal(rActive.leasesMutated, 0)
  const activeSeat = rActive.orgChart.find((s) => s.role === "parser-builder")
  assert.equal(activeSeat.seatStatus, "adopted")
  assert.equal(activeSeat.active, true)
  assert.equal(activeSeat.owner, sessionId)
  assert.equal(rActive.orgChart.find((s) => s.role === "report-publisher").holdReason, "waiting_on_handoff:parser-builder")
  // Same active-leader check with unlimited maxRolesPerHost (omitted) and default allowPartialProgress (omitted).
  const activeUnlimited = structuredClone(spec)
  delete activeUnlimited.judgment.maxRolesPerHost
  delete activeUnlimited.judgment.allowPartialProgress
  const rActiveUnlim = await runLaunch({ mission: activeUnlimited, desk: sActive.deskBare, repo: sActive.repoBare, host: "copilot", now: NOW + 1000, env, pluginRoot, leaseCopilotHome: leaseHome })
  assert.equal(rActiveUnlim.ok, false)
  assert.equal(rActiveUnlim.action, "held_active_leader")
  assert.equal(rActiveUnlim.orgChart.find((s) => s.role === "parser-builder").active, true)

  // Active lease on a DIFFERENT host (host-compute-b, which lacks parser-builder's capabilities) -> held_unauthorized_or_unavailable_lease!
  const sBadActive = seedPreexistingLeaderRepos(spec)
  const baTmp = scratch("ba-tmp-")
  runGit(baTmp, ["clone", "-q", "-b", "main", sBadActive.deskBare, "d"])
  await claimCard({ authority: path.join(baTmp, "d"), host: "host-compute-b", card: "catalog/parser-builder", owner: sessionId, repo: "local/target", branch: "main", now: NOW, env: { ...env, COPILOT_HOME: leaseHome }, push: () => ({ state: "none" }), allowTakeover: false })
  const rBadActive = await runLaunch({ mission: spec, desk: sBadActive.deskBare, repo: sBadActive.repoBare, host: "copilot", now: NOW + 1000, env, pluginRoot, leaseCopilotHome: leaseHome })
  assert.equal(rBadActive.ok, false)
  assert.equal(rBadActive.orgChart.find((s) => s.role === "parser-builder").holdReason, "held_unauthorized_or_unavailable_lease")

  // Unknown prior lease (no local session history) -> held (unknown_writer_state).
  const rUnknownLease = await runLaunch({ mission: spec, desk: sBadActive.deskBare, repo: sBadActive.repoBare, host: "copilot", now: NOW + 1000, env, pluginRoot })
  assert.equal(rUnknownLease.ok, false)
  assert.equal(rUnknownLease.orgChart.find((s) => s.role === "parser-builder").holdReason, "unknown_writer_state")

  // 5. Missing branch, dirty HEAD symlink, missing/unreadable/non-open/evidence-on-open card, and uncalibrated baseline!
  const missingBranchSpec = defaultOrgLaunchMission()
  missingBranchSpec.mission.branch = "no-such-branch"
  const rNoBranch = await runLaunch({ mission: missingBranchSpec, desk: sActive.deskBare, repo: sActive.repoBare, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(rNoBranch.ok, false)
  assert.equal(rNoBranch.holdReason, "target_branch_missing")

  const sSym = seedPreexistingLeaderRepos(spec)
  const symTmp = scratch("sym-tmp-")
  runGit(symTmp, ["clone", "-q", "-b", "main", sSym.repoBare, "r"])
  const symRepo = path.join(symTmp, "r")
  runGit(symRepo, ["config", "user.name", "S"])
  runGit(symRepo, ["config", "user.email", "s@example.invalid"])
  const oid = spawnSync("git", ["-C", symRepo, "hash-object", "-w", "--stdin"], { input: "README.md", encoding: "utf8" }).stdout.trim()
  runGit(symRepo, ["update-index", "--add", "--cacheinfo", `120000,${oid},sym.md`])
  runGit(symRepo, ["commit", "-q", "-m", "add symlink"])
  runGit(symRepo, ["push", "-q", "origin", "main"])
  const rSym = await runLaunch({ mission: spec, desk: sSym.deskBare, repo: sSym.repoBare, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(rSym.ok, false)
  assert.match(rSym.holdReason, /^symlink_not_allowed:sym\.md$/u)

  // Missing card, unreadable card (merge conflict markers), non-open card, evidence-on-open card, and uncalibrated baseline.
  const sCards = seedPreexistingLeaderRepos(spec)
  const cTmp = scratch("cards-tmp-")
  runGit(cTmp, ["clone", "-q", "-b", "main", sCards.deskBare, "d"])
  const cDesk = path.join(cTmp, "d")
  runGit(cDesk, ["config", "user.name", "C"])
  runGit(cDesk, ["config", "user.email", "c@example.invalid"])
  writeFileSync(path.join(cDesk, "catalog", "parser-builder", "task.md"), "---\n<<<<<<< HEAD\nstatus: processing\n---\n", "utf8")
  writeFileSync(path.join(cDesk, "catalog", "report-publisher", "task.md"), "---\nschema_version: 1\ntitle: \"R\"\nstatus: archived\n---\n\n# R\n", "utf8")
  runGit(cDesk, ["add", "-A"])
  runGit(cDesk, ["commit", "-q", "-m", "bad role cards"])
  runGit(cDesk, ["push", "-q", "origin", "main"])
  const rBadCards = await runLaunch({ mission: spec, desk: sCards.deskBare, repo: sCards.repoBare, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(rBadCards.ok, false)
  assert.equal(rBadCards.orgChart.find((s) => s.role === "parser-builder").holdReason, "card_unreadable")
  assert.equal(rBadCards.orgChart.find((s) => s.role === "report-publisher").holdReason, "card_status_not_open_archived")

  // Remove parser-builder card completely (card_missing) + put evidence on open report-publisher card.
  runGit(cDesk, ["rm", "-q", "-r", "catalog/parser-builder"])
  writeFileSync(path.join(cDesk, "catalog", "report-publisher", "task.md"), "---\nschema_version: 1\ntitle: \"R\"\nstatus: processing\nevidence:\n  kind: commit\n  ref: \"abc\"\n---\n\n# R\n", "utf8")
  runGit(cDesk, ["add", "-A"])
  runGit(cDesk, ["commit", "-q", "-m", "missing + evidence on open"])
  runGit(cDesk, ["push", "-q", "origin", "main"])
  const rBadCards2 = await runLaunch({ mission: spec, desk: sCards.deskBare, repo: sCards.repoBare, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(rBadCards2.ok, false)
  assert.equal(rBadCards2.orgChart.find((s) => s.role === "parser-builder").holdReason, "card_missing")
  assert.equal(rBadCards2.orgChart.find((s) => s.role === "report-publisher").holdReason, "evidence_present_on_non_done_card")

  // Uncalibrated baseline: open role whose verify.command already passes on seed HEAD (schema-lead open in fresh --workspace!).
  const uncalWs = path.join(scratch("uncal-"), "ws")
  const rUncal = await runLaunch({ mission: spec, workspace: uncalWs, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(rUncal.ok, false)
  assert.equal(rUncal.orgChart.find((s) => s.role === "schema-lead").holdReason, "unrecorded_passing_effect_or_uncalibrated_check")
  assert.equal(rUncal.workersSpawned, 0)
})

test("100% branch coverage of defaults, diamond DAG, domain tie-break, strict card parsing, ancestor symlinks, drift branches, and fixture conflicts", async () => {
  const env = makeIsolatedEnv(makeOrgMockCli())

  // 1. Omitted defaults (no mission.seed, omitted judgment booleans/maxRolesPerHost, omitted role dependsOn/required, duplicate capability/authority strings, diamond DAG, empty requiredAuthority, upstream with empty expectedFiles, optional missing seat BEFORE report-publisher with allowPartialProgress: false!).
  const minSpec = defaultOrgLaunchMission()
  delete minSpec.mission.seed
  minSpec.resources[0].capabilities = ["code", "csv", "csv"]
  minSpec.resources.push(
    { id: "host-dom-a2", failureDomain: "domain-a", capabilities: ["docs", "report"], authority: ["repo:synthetic/catalog", "role:publish"], available: true },
    { id: "host-dom-d", failureDomain: "domain-d", capabilities: ["docs", "report"], authority: ["repo:synthetic/catalog", "role:publish"], available: true },
  )
  minSpec.resources.find((r) => r.id === "host-compute-b").available = false
  minSpec.judgment = { authorityScope: ["repo:synthetic/catalog", "role:build", "role:publish", "role:critique"] }
  const schemaRole = minSpec.roles.find((r) => r.id === "schema-lead")
  delete schemaRole.dependsOn
  delete schemaRole.required
  schemaRole.verify.expectedFiles = []
  const parserRole = minSpec.roles.find((r) => r.id === "parser-builder")
  parserRole.requiredAuthority = []
  const reportRole = minSpec.roles.find((r) => r.id === "report-publisher")
  reportRole.dependsOn = ["schema-lead", "parser-builder"] // Diamond DAG (remaining > 0 on first visit!)
  // Insert an optional unplaceable role BEFORE report-publisher so cross-role regression skips an unverified earlier role!
  minSpec.roles.splice(2, 0, {
    id: "opt-before",
    title: "Optional early seat",
    kind: "worker",
    card: "catalog/opt-before",
    outcome: "Optional",
    brief: "Optional",
    requiredCapabilities: ["missing-cap"],
    requiredAuthority: [],
    required: false,
    verify: { command: ["node", "-e", "process.exit(1)"] },
  })
  const seededMin = seedPreexistingLeaderRepos(defaultOrgLaunchMission())
  // Add opt-before card + switch schema-lead to org: frontmatter metadata (owner/host/lease_token inside org:) and remove log.md on parser-builder!
  const mTmp = scratch("min-tmp-")
  runGit(mTmp, ["clone", "-q", "-b", "main", seededMin.deskBare, "d"])
  const mDesk = path.join(mTmp, "d")
  runGit(mDesk, ["config", "user.name", "M"])
  runGit(mDesk, ["config", "user.email", "m@example.invalid"])
  const created = new Date(NOW).toISOString()
  writeFileSync(path.join(mDesk, "catalog", "schema-lead", "task.md"), `---\nschema_version: 1\ntitle: "Schema"\nstatus: done\ncreated: ${JSON.stringify(created)}\nupdated: ${JSON.stringify(created)}\ntrack: catalog\nvalidator: "desk:observer"\norg:\n  owner: "org-schema-lead"\n  host: "host-compute-a"\n  lease_token: "tok-schema-1"\nevidence:\n  kind: commit\n  ref: ${JSON.stringify(seededMin.baselineSha)}\n  recorded_at: ${JSON.stringify(created)}\n---\n\n# Schema\n`, "utf8")
  mkdirSync(path.join(mDesk, "catalog", "opt-before"), { recursive: true })
  writeFileSync(path.join(mDesk, "catalog", "opt-before", "task.md"), `---\nschema_version: 1\ntitle: "Opt"\nstatus: processing\n---\n\n# Opt\n`, "utf8")
  runGit(mDesk, ["rm", "-q", "catalog/parser-builder/log.md"])
  runGit(mDesk, ["add", "-A"])
  runGit(mDesk, ["commit", "-q", "-m", "prep minSpec"])
  runGit(mDesk, ["push", "-q", "origin", "main"])

  // Run with allowPartialProgress: false -> optional missing seat does NOT block, verified schema-lead does NOT block, domain-load tie-break picks host-dom-d (domainLoad 0) over host-dom-a2 (domainLoad 1 on domain-a)!
  const minStrict = structuredClone(minSpec)
  minStrict.judgment.allowPartialProgress = false
  const rMin = await runLaunch({ mission: minStrict, desk: seededMin.deskBare, repo: seededMin.repoBare, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(rMin.ok, true)
  assert.equal(rMin.orgChart.find((s) => s.role === "schema-lead").leaseToken, "tok-schema-1")
  assert.equal(rMin.orgChart.find((s) => s.role === "report-publisher").plannedHost, "host-dom-d")
  assert.equal(rMin.missingSeats.length, 1)
  assert.equal(rMin.missingSeats[0].role, "opt-before")

  // 2. Strict-only card parse failure (trailing text after flow array passes gray-matter? No, merge conflict in body after frontmatter passes gray-matter/keeper-inputs and fails parseFrontmatterLite strict!), missing evidence on done card, and baseline fixtureConflict.
  const spec = defaultOrgLaunchMission()
  const sStrict = seedPreexistingLeaderRepos(spec)
  const stTmp = scratch("st-tmp-")
  runGit(stTmp, ["clone", "-q", "-b", "main", sStrict.deskBare, "d"])
  const stDesk = path.join(stTmp, "d")
  runGit(stDesk, ["config", "user.name", "S"])
  runGit(stDesk, ["config", "user.email", "s@example.invalid"])
  // Conflict marker in body AFTER closing ---: gray-matter parses cleanly (keeperInputs ok), strict parseFrontmatterLite throws!
  writeFileSync(path.join(stDesk, "catalog", "parser-builder", "task.md"), `---\nschema_version: 1\ntitle: "P"\nstatus: processing\n---\n\n<<<<<<< HEAD\nbody conflict\n=======\nother\n>>>>>>> branch\n`, "utf8")
  // Done card with missing evidence (hits evidenceRef = null!).
  writeFileSync(path.join(stDesk, "catalog", "schema-lead", "task.md"), `---\nschema_version: 1\ntitle: "S"\nstatus: done\nowner: "lead-s"\nhost: "host-compute-a"\nvalidator: "desk:observer"\n---\n\n# S\n`, "utf8")
  runGit(stDesk, ["add", "-A"])
  runGit(stDesk, ["commit", "-q", "-m", "strict body conflict + missing evidence"])
  runGit(stDesk, ["push", "-q", "origin", "main"])
  const rStrictCard = await runLaunch({ mission: spec, desk: sStrict.deskBare, repo: sStrict.repoBare, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(rStrictCard.ok, false)
  assert.equal(rStrictCard.orgChart.find((s) => s.role === "parser-builder").holdReason, "card_unreadable")
  assert.equal(rStrictCard.orgChart.find((s) => s.role === "schema-lead").holdReason, "declared_done_commit_mismatch")

  // 3. Ancestor commit with symlink later removed at HEAD (hits refTreeCheck.ok === false when evidenceRef !== currentHeadSha!).
  const sAnc = seedPreexistingLeaderRepos(spec)
  const ancTmp = scratch("anc-tmp-")
  runGit(ancTmp, ["clone", "-q", "-b", "main", sAnc.repoBare, "r"])
  const ancRepo = path.join(ancTmp, "r")
  runGit(ancRepo, ["config", "user.name", "A"])
  runGit(ancRepo, ["config", "user.email", "a@example.invalid"])
  const symOid = spawnSync("git", ["-C", ancRepo, "hash-object", "-w", "--stdin"], { input: "README.md", encoding: "utf8" }).stdout.trim()
  runGit(ancRepo, ["update-index", "--add", "--cacheinfo", `120000,${symOid},oldlink.md`])
  runGit(ancRepo, ["commit", "-q", "-m", "ancestor symlink"])
  const symCommit = runGit(ancRepo, ["rev-parse", "HEAD"])
  runGit(ancRepo, ["rm", "-q", "--cached", "oldlink.md"])
  runGit(ancRepo, ["commit", "-q", "-m", "remove symlink at HEAD"])
  runGit(ancRepo, ["push", "-q", "origin", "main"])
  runGit(ancTmp, ["clone", "-q", "-b", "main", sAnc.deskBare, "d"])
  const ancDesk = path.join(ancTmp, "d")
  runGit(ancDesk, ["config", "user.name", "A"])
  runGit(ancDesk, ["config", "user.email", "a@example.invalid"])
  writeFileSync(path.join(ancDesk, "catalog", "schema-lead", "task.md"), `---\nschema_version: 1\ntitle: "S"\nstatus: done\nowner: "lead-s"\nhost: "host-compute-a"\nvalidator: "desk:observer"\nevidence:\n  kind: commit\n  ref: ${JSON.stringify(symCommit)}\n---\n\n# S\n`, "utf8")
  runGit(ancDesk, ["add", "-A"])
  runGit(ancDesk, ["commit", "-q", "-m", "point schema-lead to ancestor symlink commit"])
  runGit(ancDesk, ["push", "-q", "origin", "main"])
  const rAnc = await runLaunch({ mission: spec, desk: sAnc.deskBare, repo: sAnc.repoBare, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(rAnc.ok, false)
  assert.equal(rAnc.orgChart.find((s) => s.role === "schema-lead").holdReason, "symlink_not_allowed:oldlink.md")

  // 4. Adopted leader authority drift: target_repo_changed AND observer_rejected_in_log (without modifying task.md blob!).
  const sAdTarget = seedPreexistingLeaderRepos(spec, { includeObserverLog: false })
  const adT1 = scratch("ad-t1-")
  const rAdTarget = await runLaunch({
    mission: spec,
    desk: sAdTarget.deskBare,
    repo: sAdTarget.repoBare,
    host: "copilot",
    now: NOW,
    env: makeIsolatedEnv(makeOrgMockCli({
      onCallScript: `if (agent === "desk:observer" && prompt.includes("catalog/schema-lead")) { const t = ${JSON.stringify(adT1)}; spawnSync("git", ["-C", t, "clone", "-q", "-b", "main", ${JSON.stringify(sAdTarget.repoBare)}, "r"]); const r = path.join(t, "r"); spawnSync("git", ["-C", r, "config", "user.name", "M"]); spawnSync("git", ["-C", r, "config", "user.email", "m@example.invalid"]); writeFileSync(path.join(r, "drift.txt"), "1"); spawnSync("git", ["-C", r, "add", "drift.txt"]); spawnSync("git", ["-C", r, "commit", "-q", "-m", "drift"]); spawnSync("git", ["-C", r, "push", "-q", "origin", "main"]); }`,
    })),
    pluginRoot,
  })
  assert.equal(rAdTarget.orgChart.find((s) => s.role === "schema-lead").holdReason, "adopted_authority_changed:target_repo_changed")

  const sAdLogRej = seedPreexistingLeaderRepos(spec, { includeObserverLog: false })
  const adT2 = scratch("ad-t2-")
  const rAdLogRej = await runLaunch({
    mission: spec,
    desk: sAdLogRej.deskBare,
    repo: sAdLogRej.repoBare,
    host: "copilot",
    now: NOW,
    env: makeIsolatedEnv(makeOrgMockCli({
      onCallScript: `if (agent === "desk:observer" && prompt.includes("catalog/schema-lead")) { const t = ${JSON.stringify(adT2)}; spawnSync("git", ["-C", t, "clone", "-q", "-b", "main", ${JSON.stringify(sAdLogRej.deskBare)}, "d"]); const d = path.join(t, "d"); spawnSync("git", ["-C", d, "config", "user.name", "M"]); spawnSync("git", ["-C", d, "config", "user.email", "m@example.invalid"]); writeFileSync(path.join(d, "catalog", "schema-lead", "log.md"), "- Observer: desk:observer | commit: " + ${JSON.stringify(sAdLogRej.baselineSha)} + " | evidence_supported: false\\n"); spawnSync("git", ["-C", d, "add", "-A"]); spawnSync("git", ["-C", d, "commit", "-q", "-m", "log rej"]); spawnSync("git", ["-C", d, "push", "-q", "origin", "main"]); }`,
    })),
    pluginRoot,
  })
  assert.equal(rAdLogRej.orgChart.find((s) => s.role === "schema-lead").holdReason, "adopted_authority_changed:observer_rejected_in_log")

  // 5. Baseline fixtureConflict on an open role (verify.files overlaps existing repo file when mission.seed is omitted!).
  const fixSpec = defaultOrgLaunchMission()
  delete fixSpec.mission.seed
  fixSpec.roles.find((r) => r.id === "parser-builder").verify.files["README.md"] = "conflict"
  const sFix = seedPreexistingLeaderRepos(spec)
  const rFix = await runLaunch({ mission: fixSpec, desk: sFix.deskBare, repo: sFix.repoBare, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(rFix.ok, false)
  assert.match(rFix.orgChart.find((s) => s.role === "parser-builder").holdReason, /^verify_fixture_overlaps_repo_file:README\.md$/u)

  // 6. Active lease when maxRolesPerHost is null AND held lease on unknown host (resource === null)!
  const sNullRes = seedPreexistingLeaderRepos(spec)
  const nrTmp = scratch("nr-tmp-")
  runGit(nrTmp, ["clone", "-q", "-b", "main", sNullRes.deskBare, "d"])
  await claimCard({ authority: path.join(nrTmp, "d"), host: "host-unknown-x", card: "catalog/parser-builder", owner: "sess-unknown-1", repo: "local/target", branch: "main", now: NOW, env, push: () => ({ state: "none" }), allowTakeover: false })
  const rNullRes = await runLaunch({ mission: spec, desk: sNullRes.deskBare, repo: sNullRes.repoBare, host: "copilot", now: NOW + 1000, env, pluginRoot })
  assert.equal(rNullRes.orgChart.find((s) => s.role === "parser-builder").failureDomain, null)

  // 7. Required missing seat with 0 workers & 0 verified seats (zero eligible hosts -> every role in missingSeats, exit 1 via CLI, NEVER falls through to single-worker!).
  const noRunSpec = defaultOrgLaunchMission()
  for (const r of noRunSpec.resources) r.available = false
  const noRunWs = path.join(scratch("no-run-"), "ws")
  const noRunMissionFile = path.join(scratch("no-run-m-"), "mission.json")
  writeFileSync(noRunMissionFile, JSON.stringify(noRunSpec), "utf8")
  let noRunOut = ""
  const noRunExit = await runDrainsCli({
    argv: ["launch", "--mission", noRunMissionFile, "--workspace", noRunWs, "--host", "copilot"],
    script: drainsScript,
    env,
    io: { stdout: { write: (s) => { noRunOut += s } }, stderr: { write: () => {} }, stdin: process.stdin },
    now: () => NOW,
  })
  assert.equal(noRunExit, 1)
  const rNoRun = JSON.parse(noRunOut)
  assert.equal(rNoRun.ok, false)
  assert.equal(rNoRun.mode, "organization")
  assert.equal(rNoRun.action, "held_missing_required_seats")
  assert.equal(rNoRun.workersSpawned, 0)
  assert.equal(rNoRun.missingSeats.length, 4)

  // 7b. Plausible wrong output slips past a weak/partial deterministic check (heading/file exists), yet blind read-only desk:observer critic catches the factual/handoff defect and rejects fail-closed with exit 1!
  const weakSpec = defaultOrgLaunchMission()
  weakSpec.roles.find((r) => r.id === "report-publisher").verify = {
    command: ["node", "-e", "const fs=require('node:fs'); const t=fs.readFileSync('reports/résumé-conformité.md','utf8'); if(!t.startsWith('# Compliance Summary')) process.exit(1)"],
    expectedFiles: ["reports/résumé-conformité.md"],
  }
  const sPlausible = seedPreexistingLeaderRepos(weakSpec, { includeUmbrella: true })
  const plausibleCli = makeOrgMockCli({
    criticBehavior: "reject",
  })
  const weakMissionFile = path.join(scratch("weak-m-"), "weak-org.json")
  writeFileSync(weakMissionFile, JSON.stringify(weakSpec), "utf8")
  let weakOut = ""
  const weakExit = await runDrainsCli({
    argv: ["launch", "--mission", weakMissionFile, "--desk", sPlausible.deskBare, "--repo", sPlausible.repoBare, "--host", "copilot"],
    script: drainsScript,
    env: makeIsolatedEnv(plausibleCli),
    io: { stdout: { write: (s) => { weakOut += s } }, stderr: { write: () => {} }, stdin: process.stdin },
    now: () => NOW,
  })
  assert.equal(weakExit, 1)
  const rPlausible = JSON.parse(weakOut)
  assert.equal(rPlausible.ok, false)
  assert.equal(rPlausible.action, "rejected_org_criticism")
  assert.equal(rPlausible.critic.verified, false)
  assert.equal(rPlausible.critic.handsOff, true)
  const plausibleUmbrella = runGit(sPlausible.deskBare, ["show", `main:${weakSpec.mission.track}/${weakSpec.mission.id}/task.md`], { bare: true })
  assert.equal(parseFrontmatterLite(plausibleUmbrella, { strict: true }).data.status, "blocked")

  // 8. Org critic plain rejection (parseReason === null, unobserved non-empty) + org critic pre-audit org_critic_rejected_in_log drift + post-audit target_repo_changed!
  const prepSpec = defaultOrgLaunchMission()
  prepSpec.resources.find((r) => r.id === "host-audit-c").available = false
  const prepBase = seedPreexistingLeaderRepos(prepSpec, { includeUmbrella: true })
  const prepRun = await runLaunch({ mission: prepSpec, desk: prepBase.deskBare, repo: prepBase.repoBare, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(prepRun.progress.verifiedRequired, 3)

  const sPlainRej = cloneSeeded(prepBase)
  const rPlainRej = await runLaunch({ mission: spec, desk: sPlainRej.deskBare, repo: sPlainRej.repoBare, host: "copilot", now: NOW, env: makeIsolatedEnv(makeOrgMockCli({ criticBehavior: "reject_plain" })), pluginRoot })
  assert.equal(rPlainRej.ok, false)
  assert.equal(rPlainRej.holdReason, "Plain rejection without findings | unobserved: runtime logs")
  assert.match(rPlainRej.status[0], /unobserved: runtime logs/u)
  const uLogPlain = runGit(sPlainRej.deskBare, ["show", `main:${spec.mission.track}/${spec.mission.id}/log.md`], { bare: true })
  assert.match(uLogPlain, /- Unobserved: runtime logs/u)

  // Compute expected fingerprint so onCallScript can write an exact concurrent org_critic_rejected_in_log line without changing umbrella task.md blob!
  const sCritLogDrift = cloneSeeded(prepBase)
  const fp = rPlainRej.critic.orgFingerprint
  const headC = rPlainRej.target.headCommit
  const cldTmp = scratch("cld-tmp-")
  const rCritLogDrift = await runLaunch({
    mission: spec,
    desk: sCritLogDrift.deskBare,
    repo: sCritLogDrift.repoBare,
    host: "copilot",
    now: NOW,
    env: makeIsolatedEnv(makeOrgMockCli({
      onCallScript: `if (prompt.includes("organization critic")) { const t = ${JSON.stringify(cldTmp)}; spawnSync("git", ["-C", t, "clone", "-q", "-b", "main", ${JSON.stringify(sCritLogDrift.deskBare)}, "d"]); const d = path.join(t, "d"); spawnSync("git", ["-C", d, "config", "user.name", "M"]); spawnSync("git", ["-C", d, "config", "user.email", "m@example.invalid"]); writeFileSync(path.join(d, "catalog", "expense-catalog-org", "log.md"), "- OrgCritic: desk:observer | commit: ${headC} | fingerprint: ${fp} | verdict: rejected | evidence_supported: false\\n"); spawnSync("git", ["-C", d, "add", "-A"]); spawnSync("git", ["-C", d, "commit", "-q", "-m", "concurrent critic reject"]); spawnSync("git", ["-C", d, "push", "-q", "origin", "main"]); }`,
    })),
    pluginRoot,
  })
  assert.equal(rCritLogDrift.ok, false)
  assert.equal(rCritLogDrift.holdReason, "org_critic_authority_changed:org_critic_rejected_in_log")

  // Post-push target_repo_changed (target moves right AFTER desk push, caught by postAudit!).
  const sPostDrift = cloneSeeded(prepBase)
  let movedAfterPush = false
  const postDriftTmp = scratch("post-drift-")
  const rPostDrift = await runLaunch({
    mission: spec,
    desk: sPostDrift.deskBare,
    repo: sPostDrift.repoBare,
    host: "copilot",
    now: NOW,
    env,
    pluginRoot,
    spawnSyncImpl: (cmd, args, opts) => {
      const res = spawnSync(cmd, args, opts)
      if (!movedAfterPush && cmd === "git" && Array.isArray(args) && args.includes("push") && args.some((a) => a.includes("HEAD:refs/heads/main"))) {
        movedAfterPush = true
        runGit(postDriftTmp, ["clone", "-q", "-b", "main", sPostDrift.repoBare, "r"])
        const r = path.join(postDriftTmp, "r")
        runGit(r, ["config", "user.name", "P"])
        runGit(r, ["config", "user.email", "p@example.invalid"])
        writeFileSync(path.join(r, "after-push.txt"), "1", "utf8")
        runGit(r, ["add", "after-push.txt"])
        runGit(r, ["commit", "-q", "-m", "late target drift"])
        runGit(r, ["push", "-q", "origin", "main"])
      }
      return res
    },
  })
  assert.equal(rPostDrift.ok, false)
  assert.equal(rPostDrift.action, "held_authority_changed")
  assert.equal(rPostDrift.holdReason, "org_critic_authority_changed:target_repo_changed")

  // Post-push card status mismatch (umbrella card overwritten right after push to non-done status) + adopted leader postAudit mismatch!
  const sPostStat = cloneSeeded(prepBase)
  let overwroteAfterPush = false
  const postStatTmp = scratch("post-stat-")
  const rPostStat = await runLaunch({
    mission: spec,
    desk: sPostStat.deskBare,
    repo: sPostStat.repoBare,
    host: "copilot",
    now: NOW,
    env,
    pluginRoot,
    spawnSyncImpl: (cmd, args, opts) => {
      const res = spawnSync(cmd, args, opts)
      if (!overwroteAfterPush && cmd === "git" && Array.isArray(args) && args.includes("push") && args.some((a) => a.includes("HEAD:refs/heads/main"))) {
        overwroteAfterPush = true
        runGit(postStatTmp, ["clone", "-q", "-b", "main", sPostStat.deskBare, "d"])
        const d = path.join(postStatTmp, "d")
        runGit(d, ["config", "user.name", "P"])
        runGit(d, ["config", "user.email", "p@example.invalid"])
        writeFileSync(path.join(d, "catalog", "expense-catalog-org", "task.md"), "---\nschema_version: 1\ntitle: \"X\"\nstatus: processing\n---\n", "utf8")
        runGit(d, ["add", "-A"])
        runGit(d, ["commit", "-q", "-m", "revert umbrella status"])
        runGit(d, ["push", "-q", "origin", "main"])
      }
      return res
    },
  })
  assert.equal(rPostStat.ok, false)
  assert.equal(rPostStat.holdReason, "org_critic_publish_failed:card_status_processing")

  // Adopted leader post-push audit mismatch (pushed.pushed === true, target drifted right after push -> audit_mismatch!).
  const sAdPost = seedPreexistingLeaderRepos(spec, { includeObserverLog: false })
  let adMoved = false
  const adPostTmp = scratch("ad-post-")
  const rAdPost = await runLaunch({
    mission: spec,
    desk: sAdPost.deskBare,
    repo: sAdPost.repoBare,
    host: "copilot",
    now: NOW,
    env,
    pluginRoot,
    spawnSyncImpl: (cmd, args, opts) => {
      const res = spawnSync(cmd, args, opts)
      if (!adMoved && cmd === "git" && Array.isArray(args) && args.includes("push") && args.some((a) => a.includes("HEAD:refs/heads/main"))) {
        adMoved = true
        runGit(adPostTmp, ["clone", "-q", "-b", "main", sAdPost.repoBare, "r"])
        const r = path.join(adPostTmp, "r")
        runGit(r, ["config", "user.name", "P"])
        runGit(r, ["config", "user.email", "p@example.invalid"])
        writeFileSync(path.join(r, "ad-drift.txt"), "1", "utf8")
        runGit(r, ["add", "ad-drift.txt"])
        runGit(r, ["commit", "-q", "-m", "late adopted drift"])
        runGit(r, ["push", "-q", "origin", "main"])
      }
      return res
    },
  })
  assert.equal(rAdPost.orgChart.find((s) => s.role === "schema-lead").holdReason, "adopted_observer_publish_failed:audit_mismatch")

  // Adopted leader with widened org.authority outside judgment.authorityScope fails closed (Defect #7 regression),
  // unrecorded commit past done leader lacking observer log spawns 0 observers (Defect #6 regression),
  // nonexistent DESK_COPILOT_CLI fails closed without falling back to PATH (Defect #4 regression),
  // and staggered parallel independent roles never race on shared branch (Defect #1 regression)!
  const sWidened = seedPreexistingLeaderRepos(spec)
  const wTmp = scratch("w-auth-")
  runGit(wTmp, ["clone", "-q", "-b", "main", sWidened.deskBare, "d"])
  const wDesk = path.join(wTmp, "d")
  runGit(wDesk, ["config", "user.name", "W"])
  runGit(wDesk, ["config", "user.email", "w@example.invalid"])
  writeFileSync(path.join(wDesk, "catalog", "schema-lead", "task.md"), `---\nschema_version: 1\ntitle: "S"\nstatus: done\nvalidator: "desk:observer"\norg:\n  owner: "lead-w"\n  host: "host-compute-a"\n  authority: ["repo:synthetic/catalog", "env:nuclear"]\nevidence:\n  kind: commit\n  ref: ${JSON.stringify(sWidened.baselineSha)}\n---\n\n# S\n`, "utf8")
  runGit(wDesk, ["add", "-A"])
  runGit(wDesk, ["commit", "-q", "-m", "widened org.authority"])
  runGit(wDesk, ["push", "-q", "origin", "main"])
  const rWidened = await runLaunch({ mission: spec, desk: sWidened.deskBare, repo: sWidened.repoBare, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(rWidened.ok, false)
  assert.equal(rWidened.orgChart.find((s) => s.role === "schema-lead").holdReason, "adopted_leader_unauthorized")

  const sTamperNoLog = seedPreexistingLeaderRepos(spec, { includeObserverLog: false })
  const tnlTmp = scratch("tnl-")
  runGit(tnlTmp, ["clone", "-q", "-b", "main", sTamperNoLog.repoBare, "r"])
  const tnlRepo = path.join(tnlTmp, "r")
  runGit(tnlRepo, ["config", "user.name", "T"])
  runGit(tnlRepo, ["config", "user.email", "t@example.invalid"])
  writeFileSync(path.join(tnlRepo, "extra-unrecorded.txt"), "x", "utf8")
  runGit(tnlRepo, ["add", "extra-unrecorded.txt"])
  runGit(tnlRepo, ["commit", "-q", "-m", "extra"])
  runGit(tnlRepo, ["push", "-q", "origin", "main"])
  const rTamperNoLog = await runLaunch({ mission: spec, desk: sTamperNoLog.deskBare, repo: sTamperNoLog.repoBare, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(rTamperNoLog.ok, false)
  assert.equal(rTamperNoLog.holdReason, "unrecorded_commits_past_verified_roles")
  assert.equal(rTamperNoLog.observersSpawned, 0)

  const fakeBin = scratch("fake-bin-")
  const fakeCop = path.join(fakeBin, process.platform === "win32" ? "copilot.exe" : "copilot")
  writeFileSync(fakeCop, "#!/bin/sh\nexit 0\n", { mode: 0o755 })
  const sysPath = env.PATH ?? env.Path ?? ""
  const badCliEnv = { ...env, PATH: `${fakeBin}${path.delimiter}${sysPath}`, DESK_COPILOT_CLI: path.join(fakeBin, "does-not-exist.mjs") }
  if ("Path" in badCliEnv) badCliEnv.Path = badCliEnv.PATH
  await assert.rejects(
    () => runLaunch({ mission: defaultLaunchMission(), host: "copilot", now: NOW, env: badCliEnv, pluginRoot }),
    (err) => err?.shape?.code === "launch-host-unavailable",
  )

  // Staggered parallel independent roles (dependsOn: []) with pre-existing lease on Role 1 halts Role 2 without racing repo.git!
  const parSpec = defaultOrgLaunchMission()
  parSpec.roles = [
    { ...parSpec.roles.find((r) => r.id === "parser-builder"), id: "role-a", card: "catalog/role-a", dependsOn: [] },
    { ...parSpec.roles.find((r) => r.id === "report-publisher"), id: "role-b", card: "catalog/role-b", dependsOn: [], verify: { command: ["node", "-e", "const fs=require('node:fs'); if(!fs.existsSync('reports/résumé-conformité.md')) process.exit(1)"], expectedFiles: ["reports/résumé-conformité.md"] } },
    { ...parSpec.roles.find((r) => r.id === "org-critic"), dependsOn: ["role-a", "role-b"] },
  ]
  const parWs = path.join(scratch("par-stagger-"), "ws")
  const parSeedSpec = structuredClone(parSpec)
  parSeedSpec.judgment.allowPartialProgress = false
  for (const r of parSeedSpec.resources) r.available = false
  await runLaunch({ mission: parSeedSpec, workspace: parWs, host: "copilot", now: NOW, env, pluginRoot })
  const parClone = scratch("par-claim-")
  runGit(parClone, ["clone", "-q", "-b", "main", path.join(parWs, "desk.git"), "d"])
  await claimCard({ authority: path.join(parClone, "d"), host: "host-compute-a", card: "catalog/role-a", owner: "active-concurrent-a", repo: "local/target", branch: "main", now: NOW, env, push: () => ({ state: "none" }), allowTakeover: false })
  const rStagger = await runLaunch({ mission: parSpec, desk: path.join(parWs, "desk.git"), repo: path.join(parWs, "repo.git"), host: "copilot", now: NOW + 500, env, pluginRoot })
  assert.equal(rStagger.ok, false)
  assert.equal(rStagger.workersSpawned, 0)
  assert.equal(rStagger.leasesMutated, 0)
  assert.equal(rStagger.orgChart.find((s) => s.role === "role-b").holdReason, "branch_held_by_concurrent_writer")
})


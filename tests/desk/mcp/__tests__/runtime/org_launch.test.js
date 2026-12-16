import { test } from "node:test"
import { strict as assert } from "node:assert"
import { readdirSync, readFileSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { parseFrontmatterLite } from "../../../../../plugins/desk/mcp/src/desk/frontmatter-lite.js"
import { runDrainsCli } from "../../../../../plugins/desk/mcp/src/runtime/drains-cli.js"
import { defaultLaunchMission, runLaunch, validateLaunchMission } from "../../../../../plugins/desk/mcp/src/runtime/launch.js"
import { defaultOrgLaunchMission, isOrgMissionSpec, parseOrgCriticReport, validateOrgLaunchMission } from "../../../../../plugins/desk/mcp/src/runtime/org-launch.js"
import { drainsScript, makeIsolatedEnv, makeOrgMockCli, NOW, pluginRoot, runGit, scratch, seedPreexistingLeaderRepos } from "./_org_launch_helpers.js"

test("happy path adopts preexisting verified leader, launches missing roles with inter-role handoff + blind org critic, and cold-resumes via CLI with zero workers/observers/lease mutations", async () => {
  const spec = defaultOrgLaunchMission()
  const seeded = seedPreexistingLeaderRepos(spec)
  const cli = makeOrgMockCli()
  const env = makeIsolatedEnv(cli)

  const res = await runLaunch({ mission: spec, desk: seeded.deskBare, repo: seeded.repoBare, host: "copilot", hostId: "local-runner-01", now: NOW, env, pluginRoot })
  assert.equal(res.ok, true)
  assert.equal(res.mode, "organization")
  assert.equal(res.action, "executed_verified")
  assert.equal(res.workersSpawned, 2)
  assert.equal(res.observersSpawned, 3)
  assert.equal(res.leasesMutated, 2)
  assert.deepEqual(res.missingSeats, [])
  assert.equal(res.progress.verifiedRequired, 3)
  assert.equal(res.progress.totalRequired, 3)

  const byRole = Object.fromEntries(res.orgChart.map((r) => [r.role, r]))
  assert.equal(byRole["schema-lead"].seatStatus, "adopted")
  assert.equal(byRole["schema-lead"].owner, "preexisting-schema-lead")
  assert.equal(byRole["schema-lead"].plannedHost, "host-compute-a")
  assert.equal(byRole["schema-lead"].plannedFailureDomain, "domain-a")
  assert.equal(byRole["schema-lead"].executionHost, "host-compute-a")
  assert.equal(byRole["schema-lead"].executionLocality, "adopted_recorded")
  assert.equal(byRole["schema-lead"].verifiedCommit, seeded.baselineSha)
  assert.equal(byRole["parser-builder"].seatStatus, "launched")
  assert.equal(byRole["parser-builder"].plannedHost, "host-compute-a")
  assert.equal(byRole["parser-builder"].plannedFailureDomain, "domain-a")
  assert.equal(byRole["parser-builder"].host, "local-runner-01")
  assert.equal(byRole["parser-builder"].failureDomain, null)
  assert.equal(byRole["parser-builder"].executionHost, "local-runner-01")
  assert.equal(byRole["parser-builder"].executionFailureDomain, null)
  assert.equal(byRole["parser-builder"].executionLocality, "local_single_host")
  assert.equal(byRole["report-publisher"].seatStatus, "launched")
  assert.equal(byRole["report-publisher"].plannedHost, "host-compute-b")
  assert.equal(byRole["report-publisher"].plannedFailureDomain, "domain-b")
  assert.equal(byRole["report-publisher"].host, "local-runner-01")
  assert.equal(byRole["report-publisher"].failureDomain, null)
  assert.equal(byRole["report-publisher"].executionHost, "local-runner-01")
  assert.equal(byRole["report-publisher"].executionFailureDomain, null)
  assert.equal(byRole["report-publisher"].executionLocality, "local_single_host")
  assert.equal(byRole["org-critic"].seatStatus, "launched")
  assert.equal(byRole["org-critic"].plannedHost, "host-audit-c")
  assert.equal(byRole["org-critic"].plannedFailureDomain, "domain-c")
  assert.equal(byRole["org-critic"].host, "local-runner-01")
  assert.equal(byRole["org-critic"].failureDomain, null)
  assert.equal(byRole["org-critic"].executionHost, "local-runner-01")
  assert.equal(byRole["org-critic"].executionFailureDomain, null)
  assert.equal(byRole["org-critic"].executionLocality, "local_single_host")
  assert.equal(res.critic.plannedHost, "host-audit-c")
  assert.equal(res.critic.plannedFailureDomain, "domain-c")
  assert.equal(res.critic.host, "local-runner-01")
  assert.equal(res.critic.failureDomain, null)
  assert.equal(res.critic.executionHost, "local-runner-01")
  assert.equal(res.critic.executionFailureDomain, null)
  assert.equal(res.critic.executionLocality, "local_single_host")
  assert.equal(res.critic.verified, true)
  assert.equal(res.critic.handsOff, true)
  assert.equal(res.critic.persistedRecord, true)
  assert.equal(res.handoffs.length, 2)
  assert.ok(res.handoffs.every((h) => h.status === "completed"))

  // Verify persisted ordinary Desk umbrella card & role card parse cleanly under frontmatter-lite (zero node_modules parity).
  const umbrellaRaw = runGit(seeded.deskBare, ["show", `main:${spec.mission.track}/${spec.mission.id}/task.md`], { bare: true })
  const umbrellaParsed = parseFrontmatterLite(umbrellaRaw, { strict: true })
  assert.equal(umbrellaParsed.data.status, "done")
  assert.equal(umbrellaParsed.data.org.kind, "org-mission")
  assert.equal(umbrellaParsed.data.org.org_fingerprint, res.critic.orgFingerprint)
  assert.match(umbrellaRaw, /\| Planned Host \(Domain\) \| Execution Host \(Locality\) \|/u)
  assert.match(umbrellaRaw, /\| parser-builder \| worker \| catalog\/parser-builder \| launched \| [^|]+ \| host-compute-a \(domain-a\) \| local-runner-01 \(local_single_host\) \|/u)

  const pubRaw = runGit(seeded.deskBare, ["show", "main:catalog/report-publisher/task.md"], { bare: true })
  const pubParsed = parseFrontmatterLite(pubRaw, { strict: true })
  assert.equal(pubParsed.data.status, "done")
  assert.deepEqual(pubParsed.data.org.authority, ["repo:synthetic/catalog", "role:publish"])
  assert.deepEqual(pubParsed.data.org.depends_on, ["parser-builder"])
  assert.equal(pubParsed.data.org.execution_host, "local-runner-01")
  assert.equal(pubParsed.data.org.execution_locality, "local_single_host")
  assert.equal(pubParsed.data.evidence.ref, res.target.headCommit)
  // Monotonic audit timestamps across sequential roles -> umbrella org critic (Defect #3 regression).
  const parserRaw = runGit(seeded.deskBare, ["show", "main:catalog/parser-builder/task.md"], { bare: true })
  const parserUpdated = Date.parse(parseFrontmatterLite(parserRaw, { strict: true }).data.updated)
  const pubUpdated = Date.parse(pubParsed.data.updated)
  const umbrellaUpdated = Date.parse(umbrellaParsed.data.updated)
  assert.ok(parserUpdated < pubUpdated && pubUpdated < umbrellaUpdated, "persisted timestamps must advance monotonically across role 1 -> role 2 -> org critic")

  // Cold resume through the real drains launch CLI from a separate directory pointing ONLY at --desk + --repo.
  const missionFile = path.join(scratch("org-cli-"), "org-mission.json")
  writeFileSync(missionFile, JSON.stringify(spec), "utf8")
  let out = ""
  let err = ""
  const exitCode = await runDrainsCli({
    argv: ["launch", "--mission", missionFile, "--desk", seeded.deskBare, "--repo", seeded.repoBare, "--host", "copilot"],
    script: drainsScript,
    env,
    io: { stdout: { write: (s) => { out += s } }, stderr: { write: (s) => { err += s } }, stdin: process.stdin },
    now: () => NOW + 10_000,
  })
  assert.equal(exitCode, 0, err)
  const resumed = JSON.parse(out)
  assert.equal(resumed.ok, true)
  assert.equal(resumed.action, "resumed_verified")
  assert.equal(resumed.workersSpawned, 0)
  assert.equal(resumed.observersSpawned, 0)
  assert.equal(resumed.leasesMutated, 0)
  assert.equal(resumed.critic.reusedRecord, true)
  const resumedByRole = Object.fromEntries(resumed.orgChart.map((r) => [r.role, r]))
  assert.equal(resumedByRole["schema-lead"].seatStatus, "adopted")
  assert.equal(resumedByRole["parser-builder"].seatStatus, "resumed_verified")
  assert.equal(resumedByRole["parser-builder"].executionHost, "local-runner-01")
  assert.equal(resumedByRole["parser-builder"].executionLocality, "local_single_host")
  assert.equal(resumedByRole["report-publisher"].seatStatus, "resumed_verified")
  assert.equal(resumedByRole["report-publisher"].executionHost, "local-runner-01")
  assert.equal(resumedByRole["report-publisher"].executionLocality, "local_single_host")
  assert.equal(resumedByRole["org-critic"].seatStatus, "resumed_verified")
  assert.equal(resumedByRole["org-critic"].plannedHost, "host-audit-c")
  assert.equal(resumedByRole["org-critic"].host, "local-runner-01")
  assert.equal(resumedByRole["org-critic"].executionHost, "local-runner-01")
  assert.equal(resumedByRole["org-critic"].executionLocality, "local_single_host")
  assert.equal(resumed.critic.host, "local-runner-01")
  assert.equal(resumed.critic.executionHost, "local-runner-01")
  assert.equal(resumed.critic.executionLocality, "local_single_host")

  // Host A -> Host B cold reuse via runLaunch: explicitly pass a DIFFERENT reader hostId and verify BOTH orgChart critic
  // and critic summary retain original executor "local-runner-01" (NEVER crediting cold reader "cold-reader-host-02"!).
  const resumedHostB = await runLaunch({ mission: spec, desk: seeded.deskBare, repo: seeded.repoBare, host: "copilot", hostId: "cold-reader-host-02", now: NOW + 15_000, env, pluginRoot })
  assert.equal(resumedHostB.ok, true)
  assert.equal(resumedHostB.observersSpawned, 0)
  assert.equal(resumedHostB.critic.reusedRecord, true)
  assert.equal(resumedHostB.critic.host, "local-runner-01")
  assert.equal(resumedHostB.critic.executionHost, "local-runner-01")
  assert.equal(resumedHostB.critic.executionLocality, "local_single_host")
  assert.equal(resumedHostB.orgChart.find((s) => s.role === "org-critic").host, "local-runner-01")
  assert.equal(resumedHostB.orgChart.find((s) => s.role === "org-critic").executionHost, "local-runner-01")

  // Incomplete historic OrgCritic log record lacking executed_host/locality -> reports "unknown" on cold reuse (NEVER substitutes Host B's hostId!).
  const histTmp = scratch("hist-critic-")
  runGit(histTmp, ["clone", "-q", "-b", "main", seeded.deskBare, "d"])
  const histDesk = path.join(histTmp, "d")
  runGit(histDesk, ["config", "user.name", "H"])
  runGit(histDesk, ["config", "user.email", "h@example.invalid"])
  writeFileSync(
    path.join(histDesk, spec.mission.track, spec.mission.id, "log.md"),
    `# Org Log\n\n## ${new Date(NOW).toISOString()} — org_critic_verified\n- OrgCritic: desk:observer | commit: ${res.target.headCommit} | fingerprint: ${res.critic.orgFingerprint} | verdict: verified | evidence_supported: true\n`,
    "utf8",
  )
  runGit(histDesk, ["add", "-A"])
  runGit(histDesk, ["commit", "-q", "-m", "legacy critic log without executed_host"])
  runGit(histDesk, ["push", "-q", "origin", "main"])
  const resumedLegacy = await runLaunch({ mission: spec, desk: seeded.deskBare, repo: seeded.repoBare, host: "copilot", hostId: "cold-reader-host-02", now: NOW + 18_000, env, pluginRoot })
  assert.equal(resumedLegacy.ok, true)
  assert.equal(resumedLegacy.observersSpawned, 0)
  assert.equal(resumedLegacy.critic.reusedRecord, true)
  assert.equal(resumedLegacy.critic.host, "unknown")
  assert.equal(resumedLegacy.critic.executionHost, "unknown")
  assert.equal(resumedLegacy.critic.executionLocality, "unknown")
  assert.equal(resumedLegacy.orgChart.find((s) => s.role === "org-critic").host, "unknown")
  assert.equal(resumedLegacy.orgChart.find((s) => s.role === "org-critic").executionHost, "unknown")
  assert.equal(resumedLegacy.orgChart.find((s) => s.role === "org-critic").executionLocality, "unknown")

  // Changing judgment invalidates orgFingerprint and automatically re-runs blind org critic (0 workers!).
  const changedJudgment = structuredClone(spec)
  changedJudgment.judgment.maxRolesPerHost = 3
  const recrit = await runLaunch({ mission: changedJudgment, desk: seeded.deskBare, repo: seeded.repoBare, host: "copilot", now: NOW + 20_000, env, pluginRoot })
  assert.equal(recrit.ok, true)
  assert.equal(recrit.workersSpawned, 0)
  assert.equal(recrit.observersSpawned, 1)
  assert.equal(recrit.leasesMutated, 0)
  assert.equal(recrit.critic.reusedRecord, false)
  assert.notEqual(recrit.critic.orgFingerprint, res.critic.orgFingerprint)
})

test("incremental missing-seat handoff across runs, allowPartialProgress: false, optional missing seats, and every missing-seat reason", async () => {
  const run1Spec = defaultOrgLaunchMission()
  run1Spec.resources.find((r) => r.id === "host-compute-b").available = false
  const seeded = seedPreexistingLeaderRepos(run1Spec)
  const cli = makeOrgMockCli()
  const env = makeIsolatedEnv(cli)

  // Run 1: host-compute-b offline -> schema-lead adopted, parser-builder launched & verified, report-publisher exposed in missingSeats.
  const r1 = await runLaunch({ mission: run1Spec, desk: seeded.deskBare, repo: seeded.repoBare, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(r1.ok, false)
  assert.equal(r1.action, "partial_progress_missing_seats")
  assert.equal(r1.workersSpawned, 1)
  assert.equal(r1.observersSpawned, 1)
  assert.equal(r1.leasesMutated, 1)
  assert.equal(r1.missingSeats.length, 1)
  assert.equal(r1.missingSeats[0].role, "report-publisher")
  assert.match(r1.missingSeats[0].reason, /^missing_capabilities:/u)
  assert.equal(r1.critic.skipped, true)
  const umb1 = runGit(seeded.deskBare, ["show", `main:${run1Spec.mission.track}/${run1Spec.mission.id}/task.md`], { bare: true })
  assert.match(umb1, /report-publisher.*missing_capabilities/u)

  // Run 2: host-compute-b back online against the SAME --desk + --repo -> adopts schema-lead & resumes parser-builder (0 duplicate workers!), launches ONLY report-publisher + org-critic.
  const run2Spec = defaultOrgLaunchMission()
  const r2 = await runLaunch({ mission: run2Spec, desk: seeded.deskBare, repo: seeded.repoBare, host: "copilot", now: NOW + 5000, env, pluginRoot })
  assert.equal(r2.ok, true)
  assert.equal(r2.action, "executed_verified")
  assert.equal(r2.workersSpawned, 1)
  assert.equal(r2.observersSpawned, 2)
  assert.equal(r2.leasesMutated, 1)
  assert.deepEqual(r2.missingSeats, [])
  assert.equal(r2.orgChart.find((s) => s.role === "parser-builder").seatStatus, "resumed_verified")
  assert.equal(r2.orgChart.find((s) => s.role === "report-publisher").seatStatus, "launched")

  // allowPartialProgress: false aborts before taking any lease or spawning any worker when a required executable or critic seat is missing.
  const strictSpec = defaultOrgLaunchMission()
  strictSpec.judgment.allowPartialProgress = false
  strictSpec.resources.find((r) => r.id === "host-compute-b").available = false
  strictSpec.resources.find((r) => r.id === "host-audit-c").available = false
  const strictWs = path.join(scratch("org-strict-"), "ws")
  const rStrict = await runLaunch({ mission: strictSpec, workspace: strictWs, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(rStrict.ok, false)
  assert.equal(rStrict.action, "held_missing_required_seats")
  assert.equal(rStrict.workersSpawned, 0)
  assert.equal(rStrict.observersSpawned, 0)
  assert.equal(rStrict.leasesMutated, 0)
  assert.ok(rStrict.missingSeats.some((m) => m.role === "report-publisher"))
  assert.ok(rStrict.missingSeats.some((m) => m.role === "org-critic"))

  // allowPartialProgress: false also catches an already-held required seat without spawning any workers.
  const strictHeld = seedPreexistingLeaderRepos(defaultOrgLaunchMission(), { leaderOwner: null, leaderHost: null })
  const strictHeldSpec = defaultOrgLaunchMission()
  strictHeldSpec.judgment.allowPartialProgress = false
  const rStrictHeld = await runLaunch({ mission: strictHeldSpec, desk: strictHeld.deskBare, repo: strictHeld.repoBare, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(rStrictHeld.ok, false)
  assert.equal(rStrictHeld.action, "held_missing_required_seats")
  assert.equal(rStrictHeld.workersSpawned, 0)
  assert.match(rStrictHeld.status[0], /0 missing, 1 held/u)

  // Every remaining missing-seat reason: authority_outside_judgment_scope, no_available_resource, insufficient_host_authority, no_distinct_critic_failure_domain, host_capacity_exhausted.
  const scopeSpec = defaultOrgLaunchMission()
  scopeSpec.roles.find((r) => r.id === "parser-builder").requiredAuthority.push("env:prod")
  const seededScope = seedPreexistingLeaderRepos(scopeSpec)
  const rScope = await runLaunch({ mission: scopeSpec, desk: seededScope.deskBare, repo: seededScope.repoBare, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(rScope.ok, false)
  assert.match(rScope.missingSeats.find((m) => m.role === "parser-builder").reason, /^authority_outside_judgment_scope:env:prod$/u)
  assert.match(rScope.orgChart.find((s) => s.role === "report-publisher").holdReason, /^waiting_on_handoff:parser-builder$/u)

  const noneAvail = defaultOrgLaunchMission()
  for (const h of noneAvail.resources) h.available = false
  const seededNone = seedPreexistingLeaderRepos(noneAvail)
  const rNone = await runLaunch({ mission: noneAvail, desk: seededNone.deskBare, repo: seededNone.repoBare, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(rNone.ok, false)
  assert.equal(rNone.action, "partial_progress_missing_seats")
  assert.equal(rNone.missingSeats.find((m) => m.role === "parser-builder").reason, "no_available_resource")

  const noHostAuth = defaultOrgLaunchMission()
  noHostAuth.resources.find((r) => r.id === "host-compute-a").authority = ["repo:synthetic/catalog"]
  const seededAuth = seedPreexistingLeaderRepos(noHostAuth)
  const rAuth = await runLaunch({ mission: noHostAuth, desk: seededAuth.deskBare, repo: seededAuth.repoBare, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(rAuth.ok, false)
  assert.match(rAuth.missingSeats.find((m) => m.role === "parser-builder").reason, /^insufficient_host_authority:/u)

  const distinctCritic = defaultOrgLaunchMission()
  distinctCritic.judgment.requireDistinctCriticFailureDomain = true
  distinctCritic.resources.find((r) => r.id === "host-audit-c").failureDomain = "domain-a"
  const seededDist = seedPreexistingLeaderRepos(distinctCritic)
  const rDist = await runLaunch({ mission: distinctCritic, desk: seededDist.deskBare, repo: seededDist.repoBare, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(rDist.ok, false)
  assert.equal(rDist.missingSeats.find((m) => m.role === "org-critic").reason, "no_distinct_critic_failure_domain")

  // Mandatory physical failure-domain separation (requireDistinctCriticFailureDomain: true) with distinct declared labels
  // ("domain-a", "domain-b", "domain-c") CANNOT be certified by local single-host execution from labels alone -> fails closed!
  const distinctPhysical = defaultOrgLaunchMission()
  distinctPhysical.judgment.requireDistinctCriticFailureDomain = true
  distinctPhysical.judgment.allowPartialProgress = false
  const seededPhys = seedPreexistingLeaderRepos(distinctPhysical)
  const rPhysStrict = await runLaunch({ mission: distinctPhysical, desk: seededPhys.deskBare, repo: seededPhys.repoBare, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(rPhysStrict.ok, false)
  assert.equal(rPhysStrict.action, "held_missing_required_seats")
  assert.equal(rPhysStrict.workersSpawned, 0)
  assert.equal(rPhysStrict.observersSpawned, 0)
  assert.equal(rPhysStrict.missingSeats.find((m) => m.role === "org-critic").reason, "cannot_certify_distinct_physical_failure_domain_locally")
  assert.equal(rPhysStrict.critic.executionLocality, null)

  distinctPhysical.judgment.allowPartialProgress = true
  const rPhysPartial = await runLaunch({ mission: distinctPhysical, desk: seededPhys.deskBare, repo: seededPhys.repoBare, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(rPhysPartial.ok, false)
  assert.equal(rPhysPartial.action, "partial_progress_missing_seats")
  assert.equal(rPhysPartial.missingSeats.find((m) => m.role === "org-critic").reason, "cannot_certify_distinct_physical_failure_domain_locally")
  assert.equal(rPhysPartial.critic.skipped, true)
  assert.equal(rPhysPartial.critic.executionHost, null)

  const capSpec = defaultOrgLaunchMission()
  capSpec.judgment.maxRolesPerHost = 1
  const seededCap = seedPreexistingLeaderRepos(capSpec)
  const rCap = await runLaunch({ mission: capSpec, desk: seededCap.deskBare, repo: seededCap.repoBare, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(rCap.ok, false)
  assert.equal(rCap.missingSeats.find((m) => m.role === "parser-builder").reason, "host_capacity_exhausted")

  // Optional (required: false) missing seat + host load/domain/lexicographic tie-breaks + unretained temp workspace cleanup.
  const optSpec = defaultOrgLaunchMission()
  optSpec.judgment.requireDistinctCriticFailureDomain = false
  optSpec.resources.push(
    { id: "host-audit-a", failureDomain: "domain-a", capabilities: ["observe"], authority: ["repo:synthetic/catalog", "role:critique"], available: true },
    { id: "host-audit-d", failureDomain: "domain-d", capabilities: ["observe"], authority: ["repo:synthetic/catalog", "role:critique"], available: true },
    { id: "host-compute-a2", failureDomain: "domain-e", capabilities: ["code", "csv"], authority: ["repo:synthetic/catalog", "role:build"], available: true },
  )
  optSpec.roles.push({
    id: "optional-notes",
    title: "Optional notes seat",
    kind: "worker",
    card: "catalog/optional-notes",
    outcome: "Optional notes file",
    brief: "Write docs/notes.md",
    requiredCapabilities: ["unavailable-cap"],
    requiredAuthority: ["repo:synthetic/catalog"],
    dependsOn: [],
    required: false,
    verify: { command: ["node", "-e", "process.exit(1)"] },
  })
  const seededOpt = seedPreexistingLeaderRepos(optSpec)
  const rOpt = await runLaunch({ mission: optSpec, desk: seededOpt.deskBare, repo: seededOpt.repoBare, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(rOpt.ok, true)
  assert.equal(rOpt.missingSeats.length, 1)
  assert.equal(rOpt.missingSeats[0].role, "optional-notes")
  assert.equal(rOpt.missingSeats[0].required, false)
  // Critic preferred distinct failure domain (domain-c over domain-a, lexicographic host-audit-c over host-audit-d) for planned placement.
  assert.equal(rOpt.critic.plannedHost, "host-audit-c")
  assert.equal(rOpt.critic.executionLocality, "local_single_host")
  // Parser-builder preferred least-loaded host-compute-a2 (load 0) over host-compute-a (load 1 from adopted schema-lead) for planned placement.
  assert.equal(rOpt.orgChart.find((s) => s.role === "parser-builder").plannedHost, "host-compute-a2")

  // Unretained workspace (no --workspace/--desk/--repo) cleans up temporary shared root cleanly.
  const twoRoleSpec = defaultOrgLaunchMission()
  twoRoleSpec.roles = twoRoleSpec.roles.filter((r) => r.id !== "schema-lead")
  twoRoleSpec.roles.find((r) => r.id === "parser-builder").dependsOn = []
  twoRoleSpec.roles.find((r) => r.id === "org-critic").dependsOn = ["parser-builder", "report-publisher"]
  twoRoleSpec.judgment.allowPartialProgress = false
  const privateTmp = scratch("org-priv-tmp-")
  const rUnretained = await runLaunch({ mission: twoRoleSpec, host: "copilot", now: NOW, env, pluginRoot, tmpDir: privateTmp })
  assert.equal(rUnretained.ok, true)
  assert.equal(rUnretained.workspace.cleaned, true)
  assert.deepEqual(readdirSync(privateTmp), [])
})

test("concurrent unmodified cold starts elect strictly one writer via Git CAS and halt competing roles with zero duplicate workers", async () => {
  const spec = defaultOrgLaunchMission()
  spec.roles = [
    {
      ...spec.roles.find((r) => r.id === "parser-builder"),
      id: "role-a",
      card: "catalog/role-a",
      dependsOn: [],
    },
    {
      ...spec.roles.find((r) => r.id === "report-publisher"),
      id: "role-b",
      card: "catalog/role-b",
      dependsOn: [], // Parallel root to prove CAS loss halts remaining roles in the loser!
      verify: {
        command: ["node", "-e", "const fs=require('node:fs'); if(!fs.existsSync('reports/résumé-conformité.md')) process.exit(1)"],
        expectedFiles: ["reports/résumé-conformité.md"],
      },
    },
    {
      ...spec.roles.find((r) => r.id === "org-critic"),
      dependsOn: ["role-a", "role-b"],
    },
  ]
  // Pre-seed desk & repo cleanly first so both callers race on role-a's CAS lease simultaneously.
  const ws = path.join(scratch("org-race-"), "ws")
  const seedCli = makeOrgMockCli()
  const seedEnv = makeIsolatedEnv(seedCli)
  // Seed workspace by running with allowPartialProgress=false and no available hosts (seeds repos, spawns 0 workers!).
  const seedOnlySpec = structuredClone(spec)
  seedOnlySpec.judgment.allowPartialProgress = false
  for (const r of seedOnlySpec.resources) r.available = false
  const seeded = await runLaunch({ mission: seedOnlySpec, workspace: ws, host: "copilot", now: NOW, env: seedEnv, pluginRoot })
  assert.equal(seeded.workersSpawned, 0)
  assert.equal(seeded.leasesMutated, 0)

  const cli = makeOrgMockCli({ delayMs: 250 })
  const env = makeIsolatedEnv(cli)
  const [a, b] = await Promise.all([
    runLaunch({ mission: spec, desk: path.join(ws, "desk.git"), repo: path.join(ws, "repo.git"), host: "copilot", now: NOW, env, pluginRoot }),
    runLaunch({ mission: spec, desk: path.join(ws, "desk.git"), repo: path.join(ws, "repo.git"), host: "copilot", now: NOW, env, pluginRoot }),
  ])
  const results = [a, b]
  const winner = results.find((r) => r.ok)
  const loser = results.find((r) => !r.ok)
  assert.ok(winner, "one concurrent caller must win")
  assert.ok(loser, "the competing caller must fail closed")
  assert.equal(winner.workersSpawned, 2)
  assert.equal(loser.workersSpawned, 0)
  assert.equal(loser.leasesMutated, 0)
  assert.equal(loser.orgChart.find((s) => s.role === "role-a").seatStatus, "held")
})

test("validateOrgLaunchMission and parseOrgCriticReport reject every invalid schema, cycle, overlap, shortcut, and ungrounded citation", async () => {
  const valid = defaultOrgLaunchMission()
  assert.equal(isOrgMissionSpec(valid), true)
  assert.equal(isOrgMissionSpec(null), false)
  assert.equal(isOrgMissionSpec({ card: "a/b" }), false)

  const checkInvalid = async (mutate, pattern) => {
    const copy = structuredClone(valid)
    const target = mutate(copy) ?? copy
    await assert.rejects(
      () => runLaunch({ mission: target, host: "copilot", now: NOW, env: makeIsolatedEnv(makeOrgMockCli()), pluginRoot }),
      (err) => err?.shape?.code === "launch-mission-invalid" && pattern.test(err.message),
    )
  }

  await checkInvalid((s) => { s.card = "a/b" }, /cannot mix single-job/u)
  await checkInvalid((s) => { s.schemaVersion = 2 }, /unknown top-level key/u)
  await checkInvalid((s) => { s.org = { id: "x" } }, /unknown top-level key/u)
  await checkInvalid(() => ({ ...defaultLaunchMission(), roles: [] }), /cannot mix single-job/u)
  await checkInvalid(() => ({ roles: [valid.roles[0]] }), /mission must be a JSON object/u)
  await checkInvalid((s) => { s.passed = true }, /cannot declare passed or verified/u)

  // Strict single-job allowlist: validateLaunchMission never silently strips org or unknown keys.
  assert.throws(
    () => validateLaunchMission({ ...defaultLaunchMission(), roles: [] }),
    (err) => err?.shape?.code === "launch-mission-invalid" && /unknown or mixed top-level key/u.test(err.message),
  )
  assert.throws(
    () => validateLaunchMission({ ...defaultLaunchMission(), schemaVersion: 2 }),
    (err) => err?.shape?.code === "launch-mission-invalid" && /unknown or mixed top-level key/u.test(err.message),
  )
  assert.equal(isOrgMissionSpec({ org: {} }), true)
  await checkInvalid((s) => { s.mission = null }, /mission must be a JSON object/u)
  await checkInvalid((s) => { s.mission.verified = true }, /cannot declare passed or verified/u)
  await checkInvalid((s) => { s.mission.extra = 1 }, /mission contains unknown key/u)
  await checkInvalid((s) => { s.mission.seed.extra = 1 }, /mission\.seed contains unknown key/u)
  await checkInvalid((s) => { s.resources[0].extra = 1 }, /resources\[0\] contains unknown key/u)
  await checkInvalid((s) => { s.judgment.requireDistinctCriticFailureDomains = true }, /judgment contains unknown key/u)
  await checkInvalid((s) => { s.roles[0].extra = 1 }, /roles\[0\] contains unknown key/u)
  await checkInvalid((s) => { s.roles[0].verify.extra = 1 }, /roles\[0\]\.verify contains unknown key/u)
  await checkInvalid((s) => { s.mission.id = "../bad" }, /mission\.id/u)
  await checkInvalid((s) => { s.mission.track = "bad/track" }, /mission\.track/u)
  await checkInvalid((s) => { s.mission.title = "" }, /mission\.title/u)
  await checkInvalid((s) => { s.mission.seed = { files: {} } }, /mission\.seed/u)
  await checkInvalid((s) => { s.mission.seed.passed = true }, /cannot declare passed or verified/u)
  await checkInvalid((s) => { s.resources = [] }, /resources must be a non-empty array/u)
  await checkInvalid((s) => { s.resources = [null] }, /resources\[0\] must be a JSON object/u)
  await checkInvalid((s) => { s.resources[0].id = "bad/id" }, /resources\[0\]\.id/u)
  await checkInvalid((s) => { s.resources.push(structuredClone(s.resources[0])) }, /duplicate host id/u)
  await checkInvalid((s) => { s.resources[0].failureDomain = "" }, /failureDomain/u)
  await checkInvalid((s) => { s.resources[0].available = "yes" }, /available must be a boolean/u)
  await checkInvalid((s) => { s.resources[0].capabilities = "code" }, /must be an array of strings/u)
  await checkInvalid((s) => { s.resources[0].capabilities = [""] }, /empty or non-string/u)
  await checkInvalid((s) => { s.judgment = null }, /judgment must be a JSON object/u)
  await checkInvalid((s) => { s.judgment.requireIndependentCritic = false }, /cannot be disabled/u)
  await checkInvalid((s) => { s.judgment.authorityScope = [] }, /must name at least one entry/u)
  await checkInvalid((s) => { s.judgment.allowPartialProgress = "yes" }, /allowPartialProgress must be a boolean/u)
  await checkInvalid((s) => { s.judgment.maxRolesPerHost = 0 }, /maxRolesPerHost must be a positive integer/u)
  await checkInvalid((s) => { s.judgment.requireDistinctCriticFailureDomain = 1 }, /requireDistinctCriticFailureDomain must be a boolean/u)
  await checkInvalid((s) => { s.roles = [] }, /roles must be a non-empty array/u)
  await checkInvalid((s) => { s.roles = [null] }, /roles\[0\] must be a JSON object/u)
  await checkInvalid((s) => { s.roles[0].id = "bad/id" }, /roles\[0\]\.id/u)
  await checkInvalid((s) => { s.roles[1].id = s.roles[0].id }, /duplicate role id/u)
  await checkInvalid((s) => { s.roles[0].kind = "manager" }, /kind must be/u)
  await checkInvalid((s) => { s.roles[0].card = "badcard" }, /card must be/u)
  await checkInvalid((s) => { s.roles[0].card = `${s.mission.track}/${s.mission.id}` }, /collides with mission umbrella card/u)
  await checkInvalid((s) => { s.roles[1].card = s.roles[0].card }, /collides with role card/u)
  await checkInvalid((s) => { s.roles[0].outcome = "" }, /requires non-empty title, outcome, and brief/u)
  await checkInvalid((s) => { s.roles[0].required = "yes" }, /required must be a boolean/u)
  await checkInvalid((s) => { s.roles[3].required = false }, /critic role .* must have required: true/u)
  await checkInvalid((s) => { s.roles[3].verify = { command: ["node"] } }, /cannot declare verify/u)
  await checkInvalid((s) => { s.roles[0].verify = null }, /verify must declare/u)
  await checkInvalid((s) => { s.roles[0].verify.command = [] }, /verify\.command/u)
  await checkInvalid((s) => { s.roles[0].verify.expectedFiles = "src/a.js" }, /verify\.expectedFiles/u)
  await checkInvalid((s) => { s.roles = [s.roles[3]] }, /at least one executable/u)
  await checkInvalid((s) => { s.roles = s.roles.filter((r) => r.kind !== "critic") }, /exactly one critic role/u)
  await checkInvalid((s) => { s.roles[1].verify.expectedFiles = ["schema/expense-schema.json"] }, /expectedFiles path .* overlaps role/u)
  await checkInvalid((s) => { s.roles[1].verify.files["reports/résumé-conformité.md"] = "x" }, /verify\.files path .* overlaps expectedFiles/u)
  await checkInvalid((s) => { s.roles[1].verify.files["README.md"] = "x" }, /overlaps mission\.seed\.files/u)
  await checkInvalid((s) => { s.roles[0].dependsOn = ["schema-lead"] }, /cannot depend on itself/u)
  await checkInvalid((s) => { s.roles[0].dependsOn = ["ghost"] }, /unknown role/u)
  await checkInvalid((s) => { s.roles[0].dependsOn = ["org-critic"] }, /cannot depend on critic role/u)
  await checkInvalid((s) => { s.roles[0].dependsOn = ["report-publisher"] }, /dependency cycle/u)

  // Direct validateOrgLaunchMission non-object check.
  assert.throws(
    () => validateOrgLaunchMission(null, { ax: (c, p) => Object.assign(new Error(p), { code: c }), CARD_ID: /./u, assertSafeRelativePath: (x) => x, aliasPathsOverlap: () => false, validateFileMap: (x) => x, validateBranchName: () => "main" }),
    /must be a JSON object/u,
  )

  // parseOrgCriticReport exhaustive edge cases.
  const files = ["src/reconcile.js", "reports/re\u0301sume\u0301.md"]
  assert.equal(parseOrgCriticReport("", files).reason, "critic_empty_output")
  assert.equal(parseOrgCriticReport("{bad", files).reason, "critic_invalid_json")
  assert.equal(parseOrgCriticReport(JSON.stringify({ verdict: "maybe", evidenceSupported: true, summary: "s" }), files).reason, "critic_missing_fields")
  assert.equal(parseOrgCriticReport(JSON.stringify({ verdict: "verified", evidenceSupported: false, summary: "s", inspectedFiles: ["src/reconcile.js"], findings: [], unobserved: [] }), files).reason, "critic_verdict_contradiction")
  assert.equal(parseOrgCriticReport(JSON.stringify({ verdict: "verified", evidenceSupported: true, summary: "s", inspectedFiles: "x", findings: [], unobserved: [] }), files).reason, "critic_missing_arrays")
  assert.equal(parseOrgCriticReport(JSON.stringify({ verdict: "verified", evidenceSupported: true, summary: "s", inspectedFiles: [""], findings: [], unobserved: [] }), files).reason, "critic_invalid_list_entry")
  assert.equal(parseOrgCriticReport(JSON.stringify({ verdict: "verified", evidenceSupported: true, summary: "s", inspectedFiles: ["src/reconcile.js"], findings: [{ severity: "bad", aspect: "handoff", detail: "d" }], unobserved: [] }), files).reason, "critic_invalid_finding")
  assert.equal(parseOrgCriticReport(JSON.stringify({ verdict: "verified", evidenceSupported: true, summary: "s", inspectedFiles: [], findings: [], unobserved: [] }), files).reason, "critic_no_files_inspected")
  assert.equal(parseOrgCriticReport(JSON.stringify({ verdict: "verified", evidenceSupported: true, summary: "s", inspectedFiles: ["ghost.js"], findings: [], unobserved: [] }), files).reason, "critic_cited_missing_files:ghost.js")
  assert.equal(parseOrgCriticReport(JSON.stringify({ verdict: "verified", evidenceSupported: true, summary: "s", inspectedFiles: ["org-chart.json"], findings: [], unobserved: [] }), files, ["org-chart.json"]).reason, "critic_no_target_files_inspected")
  const fencedOk = parseOrgCriticReport("```json\n" + JSON.stringify({
    verdict: "verified",
    evidenceSupported: true,
    summary: "Good org",
    inspectedFiles: ["./reports/résumé.md", "org-chart.json"],
    findings: [{ severity: "warning", aspect: "coverage", detail: "Optional seat omitted" }],
    unobserved: ["runtime metric"],
  }) + "\n```", files, ["org-chart.json"])
  assert.equal(fencedOk.valid, true)
  assert.equal(fencedOk.report.inspectedFiles.length, 1)
  assert.equal(fencedOk.report.findings[0].severity, "warning")
  assert.deepEqual(fencedOk.report.unobserved, ["runtime metric"])
})

test("execution-honesty regressions: spaced/piped hostId cold reuse, legacy/malformed log tokens, tampered execution_host fingerprint, planned-only card, pre-observer abort, and hostless lease", async () => {
  const { hostname } = await import("node:os")
  const spec = defaultOrgLaunchMission()
  const seeded = seedPreexistingLeaderRepos(spec)
  const cli = makeOrgMockCli()
  const env = makeIsolatedEnv(cli)

  // 1. Spaced + piped hostId survives JSON-quoted OrgCritic log serialization across Host A -> Host B cold reuse.
  const spacedHost = "Build Host | 01"
  const r1 = await runLaunch({ mission: spec, desk: seeded.deskBare, repo: seeded.repoBare, host: "copilot", hostId: spacedHost, now: NOW, env, pluginRoot })
  assert.equal(r1.ok, true)
  assert.equal(r1.critic.executionHost, spacedHost)
  const r2 = await runLaunch({ mission: spec, desk: seeded.deskBare, repo: seeded.repoBare, host: "copilot", hostId: "other-reader-host", now: NOW + 1000, env, pluginRoot })
  assert.equal(r2.ok, true)
  assert.equal(r2.observersSpawned, 0)
  assert.equal(r2.critic.reusedRecord, true)
  assert.equal(r2.critic.executionHost, spacedHost)
  assert.equal(r2.orgChart.find((s) => s.role === "org-critic").executionHost, spacedHost)

  // 2. Tampering with org.execution_host on a verified role invalidates orgFingerprint and forces critic re-run (no stale reuse!).
  const tmp1 = scratch("tamper-exec-host-")
  runGit(tmp1, ["clone", "-q", "-b", "main", seeded.deskBare, "d"])
  const d1 = path.join(tmp1, "d")
  runGit(d1, ["config", "user.name", "T"])
  runGit(d1, ["config", "user.email", "t@example.invalid"])
  const pbTask = path.join(d1, "catalog", "parser-builder", "task.md")
  const pbOrig = readFileSync(pbTask, "utf8")
  writeFileSync(pbTask, pbOrig.replace(JSON.stringify(spacedHost), JSON.stringify("spoofed-host-99")), "utf8")
  runGit(d1, ["add", "-A"])
  runGit(d1, ["commit", "-q", "-m", "spoof execution_host"])
  runGit(d1, ["push", "-q", "origin", "main"])
  const rSpoof = await runLaunch({ mission: spec, desk: seeded.deskBare, repo: seeded.repoBare, host: "copilot", hostId: "   ", now: NOW + 2000, env, pluginRoot })
  assert.equal(rSpoof.ok, true)
  assert.equal(rSpoof.observersSpawned, 1)
  assert.equal(rSpoof.critic.reusedRecord, false)
  assert.notEqual(rSpoof.critic.orgFingerprint, r1.critic.orgFingerprint)
  // Blank hostId normalized cleanly to os.hostname().
  assert.equal(rSpoof.critic.executionHost, hostname())

  // 3. Legacy unquoted executed_host token parses cleanly, and malformed quoted executed_host degrades cleanly to "unknown".
  const uLog = path.join(d1, spec.mission.track, spec.mission.id, "log.md")
  runGit(d1, ["pull", "-q", "origin", "main"])
  writeFileSync(uLog, `# Log\n\n- OrgCritic: desk:observer | commit: ${rSpoof.target.headCommit} | fingerprint: ${rSpoof.critic.orgFingerprint} | verdict: verified | evidence_supported: true | executed_host: legacy-unquoted-host | locality: local_single_host\n`, "utf8")
  runGit(d1, ["add", "-A"])
  runGit(d1, ["commit", "-q", "-m", "legacy unquoted host"])
  runGit(d1, ["push", "-q", "origin", "main"])
  const rUnquoted = await runLaunch({ mission: spec, desk: seeded.deskBare, repo: seeded.repoBare, host: "copilot", hostId: "reader-z", now: NOW + 3000, env, pluginRoot })
  assert.equal(rUnquoted.observersSpawned, 0)
  assert.equal(rUnquoted.critic.executionHost, "legacy-unquoted-host")

  writeFileSync(uLog, `# Log\n\n- OrgCritic: desk:observer | commit: ${rSpoof.target.headCommit} | fingerprint: ${rSpoof.critic.orgFingerprint} | verdict: verified | evidence_supported: true | executed_host: "\\x" | locality: local_single_host\n`, "utf8")
  runGit(d1, ["add", "-A"])
  runGit(d1, ["commit", "-q", "-m", "malformed quoted host"])
  runGit(d1, ["push", "-q", "origin", "main"])
  const rMalformed = await runLaunch({ mission: spec, desk: seeded.deskBare, repo: seeded.repoBare, host: "copilot", hostId: "reader-z", now: NOW + 4000, env, pluginRoot })
  assert.equal(rMalformed.observersSpawned, 0)
  assert.equal(rMalformed.critic.executionHost, "unknown")

  // 4. Legacy drains-launch done card without execution_host/execution_locality AND external card with ONLY planned_host report executionHost: "unknown" (never laundering planned_host!).
  const sLeg = seedPreexistingLeaderRepos(spec)
  const tmpLeg = scratch("leg-card-")
  runGit(tmpLeg, ["clone", "-q", "-b", "main", sLeg.deskBare, "d"])
  const dLeg = path.join(tmpLeg, "d")
  runGit(dLeg, ["config", "user.name", "L"])
  runGit(dLeg, ["config", "user.email", "l@example.invalid"])
  const slPath = path.join(dLeg, "catalog", "schema-lead", "task.md")
  writeFileSync(slPath, `---\nschema_version: 1\ntitle: "S"\nstatus: done\nvalidator: "desk:observer"\norg:\n  mission: ${JSON.stringify(spec.mission.id)}\n  owner: "legacy-launcher"\n  host: "host-compute-a"\n  launched_by: "drains-launch"\nevidence:\n  kind: commit\n  ref: ${JSON.stringify(sLeg.baselineSha)}\n---\n\n# S\n`, "utf8")
  runGit(dLeg, ["add", "-A"])
  runGit(dLeg, ["commit", "-q", "-m", "legacy drains-launch card without execution_host"])
  runGit(dLeg, ["push", "-q", "origin", "main"])
  const rLeg = await runLaunch({ mission: spec, desk: sLeg.deskBare, repo: sLeg.repoBare, host: "copilot", hostId: "runner-a", now: NOW, env, pluginRoot })
  assert.equal(rLeg.orgChart.find((s) => s.role === "schema-lead").executionHost, "unknown")
  assert.equal(rLeg.orgChart.find((s) => s.role === "schema-lead").executionLocality, "unknown")

  // External done card carrying ONLY org.planned_host (no host, no execution_host, no lease) -> BOTH executionHost AND executionLocality are "unknown"!
  runGit(dLeg, ["pull", "-q", "origin", "main"])
  writeFileSync(slPath, `---\nschema_version: 1\ntitle: "S"\nstatus: done\nvalidator: "desk:observer"\norg:\n  owner: "ext-lead"\n  planned_host: "host-compute-a"\nevidence:\n  kind: commit\n  ref: ${JSON.stringify(sLeg.baselineSha)}\n---\n\n# S\n`, "utf8")
  runGit(dLeg, ["add", "-A"])
  runGit(dLeg, ["commit", "-q", "-m", "external card with planned_host only"])
  runGit(dLeg, ["push", "-q", "origin", "main"])
  const rPlanOnly = await runLaunch({ mission: spec, desk: sLeg.deskBare, repo: sLeg.repoBare, host: "copilot", hostId: "runner-a", now: NOW + 1000, env, pluginRoot })
  assert.equal(rPlanOnly.orgChart.find((s) => s.role === "schema-lead").executionHost, "unknown")
  assert.equal(rPlanOnly.orgChart.find((s) => s.role === "schema-lead").executionLocality, "unknown")
  assert.equal(rPlanOnly.orgChart.find((s) => s.role === "schema-lead").plannedHost, "host-compute-a")

  // Cross-mission legacy drains-launch card without execution_host -> also reports "unknown" (never launders org.host!).
  runGit(dLeg, ["pull", "-q", "origin", "main"])
  writeFileSync(slPath, `---\nschema_version: 1\ntitle: "S"\nstatus: done\nvalidator: "desk:observer"\norg:\n  mission: "prior-mission-id"\n  owner: "legacy-launcher"\n  host: "host-compute-a"\n  launched_by: "drains-launch"\nevidence:\n  kind: commit\n  ref: ${JSON.stringify(sLeg.baselineSha)}\n---\n\n# S\n`, "utf8")
  runGit(dLeg, ["add", "-A"])
  runGit(dLeg, ["commit", "-q", "-m", "cross-mission legacy drains-launch card"])
  runGit(dLeg, ["push", "-q", "origin", "main"])
  const rCrossLeg = await runLaunch({ mission: spec, desk: sLeg.deskBare, repo: sLeg.repoBare, host: "copilot", hostId: "runner-a", now: NOW + 2000, env, pluginRoot })
  assert.equal(rCrossLeg.orgChart.find((s) => s.role === "schema-lead").executionHost, "unknown")
  assert.equal(rCrossLeg.orgChart.find((s) => s.role === "schema-lead").executionLocality, "unknown")

  // 5. allowPartialProgress: false + requireDistinctCriticFailureDomain: true + adopted leader lacking observer log aborts BEFORE spawning observer or mutating desk.git!
  const sPreAbort = seedPreexistingLeaderRepos(spec, { includeObserverLog: false })
  const deskHeadBefore = runGit(sPreAbort.deskBare, ["rev-parse", "refs/heads/main"], { bare: true })
  const preAbortSpec = defaultOrgLaunchMission()
  preAbortSpec.judgment.allowPartialProgress = false
  preAbortSpec.judgment.requireDistinctCriticFailureDomain = true
  const rPreAbort = await runLaunch({ mission: preAbortSpec, desk: sPreAbort.deskBare, repo: sPreAbort.repoBare, host: "copilot", now: NOW, env, pluginRoot })
  assert.equal(rPreAbort.ok, false)
  assert.equal(rPreAbort.action, "held_missing_required_seats")
  assert.equal(rPreAbort.observersSpawned, 0)
  assert.equal(rPreAbort.workersSpawned, 0)
  assert.equal(runGit(sPreAbort.deskBare, ["rev-parse", "refs/heads/main"], { bare: true }), deskHeadBefore)

  // 6. allowPartialProgress: false + Phase 3b adoption observer rejection halts independent root roles with 0 workers & 0 leases mutated!
  const sPostAbort = seedPreexistingLeaderRepos(spec, { includeObserverLog: false })
  const postAbortSpec = defaultOrgLaunchMission()
  postAbortSpec.judgment.allowPartialProgress = false
  postAbortSpec.roles.find((r) => r.id === "parser-builder").dependsOn = []
  const rPostAbort = await runLaunch({
    mission: postAbortSpec,
    desk: sPostAbort.deskBare,
    repo: sPostAbort.repoBare,
    host: "copilot",
    now: NOW,
    env: makeIsolatedEnv(makeOrgMockCli({ observerBehaviors: { "catalog/schema-lead": "reject" } })),
    pluginRoot,
  })
  assert.equal(rPostAbort.ok, false)
  assert.equal(rPostAbort.action, "held_missing_required_seats")
  assert.equal(rPostAbort.workersSpawned, 0)
  assert.equal(rPostAbort.leasesMutated, 0)
})


import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { writeFileSync } from "node:fs"
import * as path from "node:path"
import { runLaunch } from "../../../../../plugins/desk/mcp/src/runtime/launch.js"
import { defaultOrgLaunchMission } from "../../../../../plugins/desk/mcp/src/runtime/org-launch.js"
import { makeIsolatedEnv, makeOrgMockCli, NOW, pluginRoot, runGit, scratch, seedPreexistingLeaderRepos, showSession } from "./_org_launch_helpers.js"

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
    spawnSyncImpl: (cmd, args, opts) => intercept(cmd, args, seeded, opts) ?? spawnSync(cmd, args, opts),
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

  // The push landed, and only its answer was cut off.
  let cut = 0
  const landed = await launchWith({ intercept: (cmd, args, seeded) => {
    if (cut > 0 || !toTarget(args)) return null
    cut += 1
    runGit(seeded.repoBare, ["fetch", "-q", args[1], "+HEAD:refs/heads/main"], { bare: true })
    return { status: null, stdout: "", stderr: "" }
  } })
  assert.equal(cut, 1)
  assert.equal(landed.seat.holdReason ?? null, null)

  // The remote could not be asked straight after, so the branch itself decides.
  for (const arrived of [true, false]) {
    const { seat } = await launchWith({ intercept: (_cmd, args, seeded) => {
      if (args.includes("--refs")) return { status: 128, stdout: "", stderr: "" }
      if (!toTarget(args)) return null
      if (arrived) runGit(seeded.repoBare, ["fetch", "-q", args[1], "+HEAD:refs/heads/main"], { bare: true })
      return { status: null, stdout: "", stderr: "" }
    } })
    assert.equal(seat.holdReason ?? null, arrived ? null : "target_push_rejected:the push did not finish, and the server could not be asked whether it arrived")
  }

  // The server stays silent from that push on, for the Desk too: the launch still answers with the seat's reason.
  let silent = false
  const outage = await launchWith({ intercept: (_cmd, args) => {
    silent ||= toTarget(args)
    return silent && ["push", "ls-remote", "fetch"].some((verb) => args.includes(verb)) ? { status: null, stdout: "", stderr: "" } : null
  } })
  assert.equal(outage.seat.holdReason, "target_push_rejected:the push did not finish, and the server could not be asked whether it arrived")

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

test("a failed target refresh returns completed seats and holds later work", async () => {
  for (const failAt of [1, 2, 4]) {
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
    assert.match(run.holdReason, /target_repo_unreadable/u)
    assert.equal(run.target.headCommit, null)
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
  assert.equal(run.holdReason, "org_critic_authority_changed:desk_repo_unreadable")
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
      assert.equal(run.holdReason, "org_critic_authority_changed:target_repo_unreadable")
      assert.equal(run.desk.published, false)
    } else {
      const leader = run.orgChart.find((s) => s.role === "schema-lead")
      assert.equal(leader.holdReason, "adopted_authority_changed:target_repo_unreadable")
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

test("a landed seat commit followed by another change is identified without verifying the new head", async () => {
  let intercepted = false
  const { run, seat } = await launchWith({ intercept: (cmd, args, seeded, opts) => {
    if (!intercepted && cmd === "git" && args.includes("push") && path.basename(args[1]) === "target-publish") {
      intercepted = true
      assert.equal(spawnSync(cmd, args, opts).status, 0)
      commitElsewhere(seeded.repoBare, "src/reconcile.js", "export const changedAfter = true\n")
      return { status: 1, stdout: "", stderr: "connection lost" }
    }
    return null
  } })
  assert.equal(seat.seatStatus, "held")
  assert.equal(seat.holdReason, "target_advanced_after_own_push")
  assert.ok(seat.verifiedCommit)
  assert.equal(seat.outcomeVerified, false)
  assert.equal(run.ok, false)
})

test("a stopped push followed by another change does not verify the new head", async () => {
  let intercepted = false
  const { run, seat } = await launchWith({ intercept: (cmd, args, seeded, opts) => {
    if (!intercepted && cmd === "git" && args.includes("push") && path.basename(args[1]) === "target-publish") {
      intercepted = true
      assert.equal(spawnSync(cmd, args, opts).status, 0)
      commitElsewhere(seeded.repoBare, "src/reconcile.js", "export const changedAfter = true\n")
      return { status: null, stdout: "", stderr: "" }
    }
    return null
  } })
  assert.equal(intercepted, true)
  assert.equal(seat.seatStatus, "held")
  assert.equal(seat.holdReason, "target_advanced_after_own_push")
  assert.ok(seat.verifiedCommit)
  assert.equal(seat.outcomeVerified, false)
  assert.equal(run.ok, false)
})

test("a stopped push followed by an unreadable refresh retains prior results", async () => {
  let stopped = false
  const { run, seat } = await launchWith({ intercept: (cmd, args, _seeded, opts) => {
    if (!stopped && cmd === "git" && args.includes("push") && path.basename(args[1]) === "target-publish") {
      stopped = true
      assert.equal(spawnSync(cmd, args, opts).status, 0)
      return { status: null, stdout: "", stderr: "" }
    }
    if (stopped && cmd === "git" && args.includes("fetch") && path.basename(args[1]) === "target-inspect") {
      return { status: 1, stdout: "", stderr: "unreachable" }
    }
    return null
  } })
  assert.equal(stopped, true)
  assert.equal(seat.holdReason, "target_repo_unreadable")
  assert.equal(seat.outcomeVerified, false)
  assert.equal(run.orgChart.find((s) => s.role === "schema-lead").outcomeVerified, true)
  assert.equal(run.holdReason, "target_repo_unreadable")
})

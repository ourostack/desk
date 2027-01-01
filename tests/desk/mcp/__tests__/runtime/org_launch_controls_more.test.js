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
    if (!changed && args.some((arg) => arg.includes(":refs/seats/"))) {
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

test("a recorded tip survives a role reopening, but a new unknown tip is held even after preflight", async () => {
  const spec = defaultOrgLaunchMission()
  const [leader, parser, , critic] = spec.roles
  spec.roles = [leader, parser, { ...critic, dependsOn: [parser.id] }]
  const seeded = seedPreexistingLeaderRepos(spec)
  const { run } = await launchWith({ spec, seeded })
  assert.ok(run.ok, JSON.stringify(run))
  const card = `${parser.card}/task.md`
  const done = runGit(seeded.deskBare, ["show", `main:${card}`], { bare: true })
  const open = done.replace("status: done", "status: processing").replace(/evidence:\n(?:  .*\n)+/, "")
  commitElsewhere(seeded.deskBare, card, open)
  const reopened = await launchWith({ spec, seeded })
  assert.equal(reopened.run.workersSpawned, 1)
  assert.match(reopened.seat.holdReason, /why it was reopened/)
  const log = `${parser.card}/log.md`
  const old = runGit(seeded.deskBare, ["show", `main:${log}`], { bare: true })
  commitElsewhere(seeded.deskBare, log, `${old}\n- Observer: desk:observer | commit: ${run.target.headCommit} | evidence_supported: false | requirements: ${"a".repeat(64)}\n`)
  commitElsewhere(seeded.deskBare, card, `${open}\nNew ask: check that negative amounts are supported.\n`)
  const revised = await launchWith({ spec, seeded })
  assert.equal(revised.run.workersSpawned, 1)
  assert.equal(revised.seat.holdReason, "worker_made_no_commit")
  commitElsewhere(seeded.deskBare, card, open)
  let intervened = false
  const drift = await launchWith({ spec, seeded, intercept: (cmd, args) => {
    if (!intervened && cmd === "git" && args.includes("fetch") && path.basename(args[1]) === "target-inspect") {
      intervened = true
      commitElsewhere(seeded.repoBare, "unrelated.txt", "Not reviewed\n")
    }
  } })
  assert.ok(intervened)
  assert.equal(drift.run.workersSpawned, 0)
  assert.match(drift.seat.holdReason, /unrecorded_commits_past_verified_roles/)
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

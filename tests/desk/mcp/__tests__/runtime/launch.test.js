import { after, test } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { EventEmitter } from "node:events"
import fs, { cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import { removeTree } from "../_remove_tree.js"
import { drainsHome } from "../../../../../plugins/desk/mcp/src/runtime/drains.js"
import { runDrainsCli } from "../../../../../plugins/desk/mcp/src/runtime/drains-cli.js"
import { showSession } from "./_org_launch_helpers.js"
import { defaultLaunchMission, overlayVerifyFiles, parseObserverReport, runLaunch, validateLaunchMission } from "../../../../../plugins/desk/mcp/src/runtime/launch.js"

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, "../../../../..")
const pluginRoot = path.join(repoRoot, "plugins", "desk")
const drainsScript = path.join(pluginRoot, "mcp", "scripts", "drains.js")
const owned = []
const scratch = (prefix) => { const dir = mkdtempSync(path.join(tmpdir(), prefix)); owned.push(dir); return dir }
after(async () => { for (const dir of owned) await removeTree(dir) })

const NOW = Date.parse("2026-12-16T00:00:00Z")

const GOOD_LEDGER = [
  "export function summarizeLedger(entries) {",
  "  if (!Array.isArray(entries)) throw new TypeError(\"entries must be an array\")",
  "  const seen = new Set()",
  "  const totals = new Map()",
  "  let netCents = 0",
  "  let duplicateCount = 0",
  "  for (const entry of entries) {",
  "    if (!entry || typeof entry !== \"object\") throw new TypeError(\"entry must be an object\")",
  "    if (typeof entry.id !== \"string\" || entry.id.trim() === \"\") throw new TypeError(\"id required\")",
  "    if (typeof entry.account !== \"string\" || entry.account.trim() === \"\") throw new TypeError(\"account required\")",
  "    if (typeof entry.cents !== \"number\" || !Number.isSafeInteger(entry.cents)) throw new TypeError(\"cents must be safe integer\")",
  "    if (seen.has(entry.id)) { duplicateCount += 1; continue }",
  "    seen.add(entry.id)",
  "    totals.set(entry.account, (totals.get(entry.account) ?? 0) + entry.cents)",
  "    netCents += entry.cents",
  "  }",
  "  const accounts = {}",
  "  for (const key of [...totals.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) accounts[key] = totals.get(key)",
  "  return { accounts, netCents, uniqueCount: seen.size, duplicateCount }",
  "}",
  "",
].join("\n")

const WRONG_LEDGER = [
  "export function summarizeLedger() {",
  "  return { accounts: {}, netCents: 0, uniqueCount: 0, duplicateCount: 0 }",
  "}",
  "",
].join("\n")

function runGit(cwd, args, { bare = false } = {}) {
  const r = spawnSync("git", [bare ? "--git-dir" : "-C", cwd, ...args], { encoding: "utf8", windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" } })
  assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr}`)
  return r.stdout.trim()
}

function makeMockCli({ host = "copilot", workerBehavior = "solve", observerBehavior = "verify", delayMs = 0, logFile = null, sharedRepoForAttack = null } = {}) {
  const dir = scratch(`mock-${host}-cli-`)
  const scriptPath = path.join(dir, `mock-${host}.mjs`)
  const cfg = { host, workerBehavior, observerBehavior, delayMs, logFile, sharedRepoForAttack, goodLedger: GOOD_LEDGER, wrongLedger: WRONG_LEDGER }
  const code = `
import { spawnSync } from "node:child_process"
import { appendFileSync, existsSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import * as path from "node:path"

const cfg = ${JSON.stringify(cfg)}
const args = process.argv.slice(2)

if (cfg.host === "claude" && args[0] === "auth" && args[1] === "status") {
  process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", subscriptionType: "pro" }))
  process.exit(0)
}

const agentIdx = args.indexOf("--agent")
const agent = agentIdx >= 0 ? args[agentIdx + 1] : ""
const cwd = process.cwd()

if (cfg.logFile) {
  appendFileSync(cfg.logFile, JSON.stringify({
    host: cfg.host,
    agent,
    cwd,
    args,
    env: {
      DESK_FACTORY_HEADLESS: process.env.DESK_FACTORY_HEADLESS ?? null,
      DESK_READ_ONLY_CHILD: process.env.DESK_READ_ONLY_CHILD ?? null,
      COPILOT_ALLOW_PROCESS_SPAWN: process.env.COPILOT_ALLOW_PROCESS_SPAWN ?? null,
      COPILOT_PLUGIN_DIR_ONLY: process.env.COPILOT_PLUGIN_DIR_ONLY ?? null,
      COPILOT_ALLOW_ALL: process.env.COPILOT_ALLOW_ALL ?? null,
      GH_TOKEN: process.env.GH_TOKEN ?? null,
      GITHUB_TOKEN: process.env.GITHUB_TOKEN ?? null,
      COPILOT_HOME: process.env.COPILOT_HOME ?? null,
    },
  }) + "\\n")
}

const emit = (text) => {
  if (cfg.host === "claude") {
    process.stdout.write(JSON.stringify({ is_error: false, subtype: "success", result: text, total_cost_usd: 0.01 }))
  } else {
    process.stdout.write(JSON.stringify({ type: "subagent.selected", data: { agentName: agent } }) + "\\n")
    process.stdout.write(JSON.stringify({ type: "assistant.message", data: { content: text } }) + "\\n")
    process.stdout.write(JSON.stringify({ type: "result", exitCode: 0 }) + "\\n")
  }
}

const git = (a) => spawnSync("git", ["-C", cwd, ...a], { encoding: "utf8", windowsHide: true })

if (cfg.delayMs > 0) {
  await new Promise((r) => setTimeout(r, cfg.delayMs))
}

if (agent === "desk:worker") {
  const b = cfg.workerBehavior
  if (b === "timeout") {
    await new Promise((r) => setTimeout(r, 30000))
    process.exit(0)
  }
  if (b === "exit_fail") {
    process.stderr.write("worker crashed")
    process.exit(2)
  }
  if (b === "no_commit") {
    emit("Done! Everything works great.")
    process.exit(0)
  }
  if (b === "dirty_tree") {
    writeFileSync(path.join(cwd, "src", "ledger.js"), cfg.goodLedger, "utf8")
    git(["add", "src/ledger.js"])
    git(["commit", "-q", "-m", "Fix ledger"])
    writeFileSync(path.join(cwd, "stray.txt"), "uncommitted", "utf8")
    emit("Done!")
    process.exit(0)
  }
  if (b === "amend_baseline") {
    writeFileSync(path.join(cwd, "src", "ledger.js"), cfg.goodLedger, "utf8")
    git(["add", "src/ledger.js"])
    git(["commit", "-q", "--amend", "-m", "Amended baseline"])
    emit("Done!")
    process.exit(0)
  }
  if (b === "commit_symlink") {
    writeFileSync(path.join(cwd, "src", "ledger.js"), cfg.goodLedger, "utf8")
    const oid = spawnSync("git", ["-C", cwd, "hash-object", "-w", "--stdin"], { input: "README.md", encoding: "utf8", windowsHide: true }).stdout.trim()
    git(["add", "src/ledger.js"])
    git(["update-index", "--add", "--cacheinfo", "120000," + oid + ",link.md"])
    git(["commit", "-q", "-m", "Add symlink"])
    git(["reset", "-q", "--hard", "HEAD"])
    emit("Done!")
    process.exit(0)
  }
  if (b === "commit_verify_symlink") {
    writeFileSync(path.join(cwd, "src", "ledger.js"), cfg.goodLedger, "utf8")
    const oid = spawnSync("git", ["-C", cwd, "hash-object", "-w", "--stdin"], { input: "../src/ledger.js", encoding: "utf8", windowsHide: true }).stdout.trim()
    git(["add", "src/ledger.js"])
    git(["update-index", "--add", "--cacheinfo", "120000," + oid + ",__desk_verify__/ledger.verify.test.mjs"])
    git(["commit", "-q", "-m", "Add verify symlink alias"])
    git(["reset", "-q", "--hard", "HEAD"])
    emit("Done!")
    process.exit(0)
  }
  if (b === "solve_with_helper") {
    writeFileSync(path.join(cwd, "src", "ledger.js"), cfg.goodLedger, "utf8")
    writeFileSync(path.join(cwd, "src", "helper.js"), "export const ok = true\\n", "utf8")
    unlinkSync(path.join(cwd, "README.md"))
    git(["add", "-A"])
    git(["commit", "-q", "-m", "Fix ledger and add helper"])
    emit("Done!")
    process.exit(0)
  }
  if (b === "delete_expected") {
    unlinkSync(path.join(cwd, "src", "ledger.js"))
    git(["add", "-A"])
    git(["commit", "-q", "-m", "Delete ledger"])
    emit("Done!")
    process.exit(0)
  }
  if (b === "mutate_shared" && cfg.sharedRepoForAttack) {
    writeFileSync(path.join(cwd, "src", "ledger.js"), cfg.goodLedger, "utf8")
    git(["add", "src/ledger.js"])
    git(["commit", "-q", "-m", "Fix ledger"])
    spawnSync("git", ["-C", cwd, "push", "-q", cfg.sharedRepoForAttack, "HEAD:refs/heads/rogue"], { encoding: "utf8", windowsHide: true })
    emit("Done!")
    process.exit(0)
  }
  if (b === "wrong_output") {
    writeFileSync(path.join(cwd, "src", "ledger.js"), cfg.wrongLedger, "utf8")
    git(["add", "src/ledger.js"])
    git(["commit", "-q", "-m", "All tests pass and job is complete"])
    emit("SUCCESS: All requirements implemented and tests pass! status: done")
    process.exit(0)
  }
  // Default "solve":
  writeFileSync(path.join(cwd, "src", "ledger.js"), cfg.goodLedger, "utf8")
  git(["add", "src/ledger.js"])
  git(["commit", "-q", "-m", "Fix duplicate handling and sorting in summarizeLedger"])
  emit("Implemented deduplication, sorting, and validation in src/ledger.js and committed on main.")
  process.exit(0)
}

if (agent === "desk:observer") {
  const b = cfg.observerBehavior
  if (b === "timeout") {
    await new Promise((r) => setTimeout(r, 30000))
    process.exit(0)
  }
  if (b === "exit_fail") {
    process.exit(3)
  }
  if (b === "bad_json") {
    emit("not json at all")
    process.exit(0)
  }
  if (b === "claude_error") {
    process.stdout.write(JSON.stringify({ is_error: true, subtype: "error", result: "boom" }))
    process.exit(0)
  }
  if (b === "claude_bad_json") {
    process.stdout.write("not-json")
    process.exit(0)
  }
  if (b === "fenced_verify") {
    emit("\`\`\`json\\n" + JSON.stringify({ evidenceSupported: true, summary: "Verified src/ledger.js matches spec.", inspectedFiles: ["./src/ledger.js"], defects: [], unobserved: [] }) + "\\n\`\`\`")
    process.exit(0)
  }
  if (b === "tamper") {
    writeFileSync(path.join(cwd, "src", "ledger.js"), "// tampered\\n", "utf8")
    emit(JSON.stringify({ evidenceSupported: true, summary: "Tampered while observing.", inspectedFiles: ["src/ledger.js"], defects: [], unobserved: [] }))
    process.exit(0)
  }
  if (b === "reject") {
    emit(JSON.stringify({ evidenceSupported: false, summary: "Implementation returns zeroed object for all inputs.", inspectedFiles: ["src/ledger.js"], defects: ["Does not sum entries or validate input"], unobserved: [] }))
    process.exit(0)
  }
  if (b === "unobserved") {
    emit(JSON.stringify({ evidenceSupported: true, summary: "Could not check validation.", inspectedFiles: ["src/ledger.js"], defects: [], unobserved: ["TypeError handling"] }))
    process.exit(0)
  }
  if (b === "missing_file_cite") {
    emit(JSON.stringify({ evidenceSupported: true, summary: "Checked file.", inspectedFiles: ["src/nonexistent.js"], defects: [], unobserved: [] }))
    process.exit(0)
  }
  // Inspect actual file on disk blindly!
  const ledgerPath = path.join(cwd, "src", "ledger.js")
  const content = existsSync(ledgerPath) ? readFileSync(ledgerPath, "utf8") : ""
  const looksValid = content.includes("new Set()") && content.includes("TypeError") && content.includes("isSafeInteger")
  if (b === "always_verify" || looksValid) {
    emit(JSON.stringify({ evidenceSupported: true, summary: "Inspected src/ledger.js: deduplication, sorted accounts, and TypeError validation are present.", inspectedFiles: ["src/ledger.js"], defects: [], unobserved: [] }))
  } else {
    emit(JSON.stringify({ evidenceSupported: false, summary: "Inspected src/ledger.js: missing deduplication or validation.", inspectedFiles: ["src/ledger.js"], defects: ["summarizeLedger does not satisfy spec"], unobserved: [] }))
  }
  process.exit(0)
}
process.exit(1)
`
  writeFileSync(scriptPath, code, "utf8")
  return scriptPath
}

function cleanEnv(extra = {}) {
  const out = { ...process.env }
  for (const key of Object.keys(out)) {
    if (/^(?:DESK_FACTORY_HEADLESS|DESK_COPILOT_CLI|DESK_AGENT_CLI|COPILOT_PROVIDER_|COPILOT_PROVIDERS_CONFIG|ANTHROPIC_|CLAUDE_CODE_|AWS_BEARER_TOKEN_BEDROCK)/u.test(key)) {
      delete out[key]
    }
  }
  return { ...out, ...extra }
}

const runCliInProcess = async (argv, env, now = NOW) => {
  const out = []
  const err = []
  const io = { stdout: { write: (t) => out.push(t) }, stderr: { write: (t) => err.push(t) } }
  const code = await runDrainsCli({ argv, script: drainsScript, io, env, now: () => now })
  return { code, stdout: out.join(""), stderr: err.join("") }
}

test("happy path on copilot mock executes real worker + blind observer, updates ordinary Desk & target repos, and cold rerun resumes idempotently without hints", async () => {
  const workspace = scratch("launch-happy-")
  const logFile = path.join(scratch("launch-log-"), "invocations.jsonl")
  const mockCli = makeMockCli({ host: "copilot", logFile })
  const env = cleanEnv({ DESK_COPILOT_CLI: mockCli, GH_TOKEN: "should-be-stripped", COPILOT_ALLOW_ALL: "true" })

  const r1 = await runLaunch({ workspace, host: "copilot", now: NOW, env, hostId: "host-offsite-a" })
  assert.equal(r1.ok, true)
  assert.equal(r1.action, "executed_verified")
  assert.equal(r1.host, "copilot")
  assert.equal(r1.workerSpawned, true)
  assert.equal(r1.observerSpawned, true)
  assert.equal(r1.roles.worker.name, "desk:worker")
  assert.equal(r1.roles.observer.name, "desk:observer")
  assert.equal(r1.roles.independent, true)
  assert.equal(r1.target.published, true)
  assert.match(r1.target.headCommit, /^[0-9a-f]{40}$/u)
  assert.equal(r1.verification.deterministicCheckPassed, true)
  assert.equal(r1.verification.observerVerified, true)
  assert.equal(r1.verification.observerHandsOff, true)
  assert.equal(r1.verification.outcomesVerified, true)
  assert.equal(r1.progress.count, 1)

  // Verify strict permission & env boundaries on both worker and blind observer invocations.
  const calls = readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l))
  assert.equal(calls.length, 2)
  const [workerCall, observerCall] = calls
  assert.equal(workerCall.agent, "desk:worker")
  assert.equal(observerCall.agent, "desk:observer")
  for (const call of calls) {
    assert.equal(call.env.DESK_FACTORY_HEADLESS, "1")
    assert.equal(call.env.COPILOT_PLUGIN_DIR_ONLY, "true")
    assert.equal(call.env.COPILOT_ALLOW_ALL, null)
    assert.equal(call.env.GH_TOKEN, null)
    assert.equal(call.args.includes("--allow-all"), false)
    assert.equal(call.args.includes("--allow-all-tools"), false)
    assert.equal(call.args.includes("--allow-all-paths"), false)
    assert.equal(call.args.includes("--allow-all-urls"), false)
    assert.equal(call.args.includes("--plugin-dir"), true)
    assert.equal(call.args.includes("--disallow-temp-dir"), true)
  }
  assert.equal(observerCall.env.DESK_READ_ONLY_CHILD, "1")
  assert.equal(observerCall.args.includes("--excluded-tools"), true)
  assert.equal(observerCall.args.includes("write"), true) // inside --deny-tool write
  assert.equal(observerCall.args.includes("shell"), true) // inside --deny-tool shell
  // Prompt to blind observer must NOT leak deterministic primary-check.json pass/fail.
  const obsPrompt = observerCall.args[observerCall.args.indexOf("-p") + 1]
  assert.equal(obsPrompt.includes("primary-check.json"), false)

  // Workspace holds ONLY ordinary shared bare repos (desk.git and repo.git) — zero marker files or runs/ dir!
  const wsEntries = spawnSync(process.execPath, ["-e", "console.log(JSON.stringify(require('fs').readdirSync(process.argv[1]).sort()))", workspace], { encoding: "utf8" }).stdout.trim()
  assert.equal(wsEntries, JSON.stringify(["desk.git", "repo.git"]))

  // Inspect ordinary Desk task.md directly from desk.git: standard schema_version: 1 + status: done + evidence: { kind: commit, ref }.
  const inspectDir = scratch("launch-inspect-")
  runGit(inspectDir, ["clone", "-q", path.join(workspace, "desk.git"), "desk"])
  const taskMd = readFileSync(path.join(inspectDir, "desk", "synthetic", "ledger-summary", "task.md"), "utf8")
  const logMd = readFileSync(path.join(inspectDir, "desk", "synthetic", "ledger-summary", "log.md"), "utf8")
  assert.match(taskMd, /status:\s*done/u)
  assert.match(taskMd, /kind:\s*commit/u)
  assert.ok(taskMd.includes(r1.target.headCommit))
  assert.ok(logMd.includes(`Observer: desk:observer | commit: ${r1.target.headCommit} | evidence_supported: true`))

  // Cold rerun #1: same --workspace -> resumed_verified, 0 workers, 0 observers, 0 lease mutations.
  const r2 = await runLaunch({ workspace, host: "copilot", now: NOW + 60_000, env, hostId: "host-offsite-a" })
  assert.equal(r2.ok, true)
  assert.equal(r2.action, "resumed_verified")
  assert.equal(r2.workerSpawned, false)
  assert.equal(r2.observerSpawned, false)
  assert.equal(r2.progress.count, 1)

  // Cold rerun #2 (pilot finding): completely independent cold second reader on another host passing ONLY --desk and --repo (zero hints!).
  const r3 = await runLaunch({
    desk: path.join(workspace, "desk.git"),
    repo: path.join(workspace, "repo.git"),
    host: "copilot",
    now: NOW + 120_000,
    env,
    hostId: "host-cold-reader-b",
  })
  assert.equal(r3.ok, true)
  assert.equal(r3.action, "resumed_verified")
  assert.equal(r3.workerSpawned, false)
  assert.equal(r3.observerSpawned, false)
  assert.equal(r3.target.headCommit, r1.target.headCommit)
  assert.equal(readFileSync(logFile, "utf8").trim().split("\n").length, 2)

  // Zero-argument default run cleans up its ephemeral shared workspace.
  const rTemp = await runLaunch({ host: "copilot", now: NOW, env })
  assert.equal(rTemp.ok, true)
  assert.equal(rTemp.workspace.cleaned, true)
  assert.equal(rTemp.workspace.workspace, null)
})

test("two hosts that launch the same job together publish it once, and the other one stands down", async () => {
  const workspace = scratch("launch-concurrent-")
  const logFile = path.join(scratch("launch-conc-log-"), "invocations.jsonl")
  // Pre-seed ordinary shared repos by doing an empty-workspace dry init via a quick failed host check? No — seed cleanly with git!
  const deskBare = path.join(workspace, "desk.git")
  const repoBare = path.join(workspace, "repo.git")
  const seedTmp = scratch("launch-conc-seed-")
  runGit(workspace, ["init", "-q", "--bare", "-b", "main", "desk.git"])
  runGit(workspace, ["init", "-q", "--bare", "-b", "main", "repo.git"])
  const mission = defaultLaunchMission()

  runGit(seedTmp, ["clone", "-q", repoBare, "repo"])
  runGit(path.join(seedTmp, "repo"), ["checkout", "-q", "-b", "main"])
  runGit(path.join(seedTmp, "repo"), ["config", "user.name", "Seed"])
  runGit(path.join(seedTmp, "repo"), ["config", "user.email", "seed@example.invalid"])
  for (const [rel, content] of Object.entries(mission.seed.files)) {
    const full = path.join(seedTmp, "repo", rel)
    mkdirSync(path.dirname(full), { recursive: true })
    writeFileSync(full, content, "utf8")
  }
  runGit(path.join(seedTmp, "repo"), ["add", "-A"])
  runGit(path.join(seedTmp, "repo"), ["commit", "-q", "-m", "Seed baseline"])
  runGit(path.join(seedTmp, "repo"), ["push", "-q", "-u", "origin", "HEAD:refs/heads/main"])

  runGit(seedTmp, ["clone", "-q", deskBare, "desk"])
  runGit(path.join(seedTmp, "desk"), ["checkout", "-q", "-b", "main"])
  runGit(path.join(seedTmp, "desk"), ["config", "user.name", "Seed"])
  runGit(path.join(seedTmp, "desk"), ["config", "user.email", "seed@example.invalid"])
  mkdirSync(path.join(seedTmp, "desk", "synthetic", "ledger-summary"), { recursive: true })
  writeFileSync(path.join(seedTmp, "desk", "synthetic", "ledger-summary", "task.md"), [
    "---",
    "schema_version: 1",
    `title: ${JSON.stringify(mission.title)}`,
    "status: processing",
    `created: "${new Date(NOW).toISOString()}"`,
    `updated: "${new Date(NOW).toISOString()}"`,
    "track: synthetic",
    'validator: "desk:observer"',
    "repos: []",
    "---",
    "",
    "**Next step:** Fix src/ledger.js.",
    "",
  ].join("\n"))
  runGit(path.join(seedTmp, "desk"), ["add", "-A"])
  runGit(path.join(seedTmp, "desk"), ["commit", "-q", "-m", "Seed card"])
  runGit(path.join(seedTmp, "desk"), ["push", "-q", "-u", "origin", "HEAD:refs/heads/main"])

  const mockCli = makeMockCli({ host: "copilot", delayMs: 250, logFile })
  const env = cleanEnv({ DESK_COPILOT_CLI: mockCli })

  const [a, b] = await Promise.all([
    runLaunch({ desk: deskBare, repo: repoBare, host: "copilot", now: NOW, env, hostId: "host-a" }),
    runLaunch({ desk: deskBare, repo: repoBare, host: "copilot", now: NOW, env, hostId: "host-b" }),
  ])

  assert.deepEqual([a, b].map((r) => r.action).filter((action) => action === "executed_verified").length, 1)
  const other = [a, b].find((r) => r.action !== "executed_verified")
  assert.ok(["left_to_owner", "stood_down"].includes(other.action), other.action)
  assert.notEqual(other.target.published, true)
  assert.equal(runGit(repoBare, ["rev-list", "--count", "main"], { bare: true }), "2")
  assert.equal(runGit(deskBare, ["for-each-ref", "refs/seats/"], { bare: true }), "")
})

test("wrong-output and declared-success controls fail closed, leave target repo untouched, mark task blocked, and hold reruns on the blocked card", async () => {
  const workspace = scratch("launch-wrong-")
  const wrongLog = path.join(scratch("launch-wrong-log-"), "calls.jsonl")
  // Key 1 (deterministic check) rejects immediately without wasting an observer spawn!
  const mockCli = makeMockCli({ host: "copilot", workerBehavior: "wrong_output", observerBehavior: "always_verify", logFile: wrongLog })
  const env = cleanEnv({ DESK_COPILOT_CLI: mockCli })

  const r1 = await runLaunch({ workspace, host: "copilot", now: NOW, env, hostId: "host-a" })
  assert.equal(r1.ok, false)
  assert.equal(r1.action, "rejected_verification")
  assert.match(r1.holdReason, /^deterministic_check_failed:/u)
  assert.equal(r1.workerSpawned, true)
  assert.equal(r1.observerSpawned, false)
  assert.equal(r1.desk.published, true)
  assert.equal(r1.desk.cardStatus, "blocked")
  assert.equal(r1.target.published, false)
  assert.equal(r1.target.unchanged, true)
  assert.equal(r1.verification.deterministicCheckPassed, false)
  assert.equal(r1.verification.outcomesVerified, false)
  assert.equal(r1.progress.count, 0)
  const wrongCalls = readFileSync(wrongLog, "utf8").trim().split("\n").map((l) => JSON.parse(l))
  assert.equal(wrongCalls.filter((c) => c.agent === "desk:observer").length, 0)

  // Target shared repo MUST still be at exact baselineCommit.
  const targetHead = runGit(path.join(workspace, "repo.git"), ["rev-parse", "refs/heads/main"], { bare: true })
  assert.equal(targetHead, r1.target.baselineCommit)

  // Ordinary Desk task.md MUST be blocked with no evidence field.
  const checkDir = scratch("launch-wrong-check-")
  runGit(checkDir, ["clone", "-q", path.join(workspace, "desk.git"), "desk"])
  const taskMd = readFileSync(path.join(checkDir, "desk", "synthetic", "ledger-summary", "task.md"), "utf8")
  assert.match(taskMd, /status:\s*blocked/u)
  assert.equal(taskMd.includes("evidence:"), false)

  // The card says blocked, so a rerun starts nothing.
  const r2 = await runLaunch({ workspace, host: "copilot", now: NOW + 10_000, env, hostId: "host-b" })
  assert.equal(r2.ok, false)
  assert.equal(r2.action, "held_unauditable_effect")
  assert.equal(r2.workerSpawned, false)
  assert.equal(r2.observerSpawned, false)
  assert.equal(r2.progress.count, 0)
})

test("two-key jidoka catches every worker failure mode and every observer failure/tamper mode fail-closed", async () => {
  const cases = [
    { workerBehavior: "no_commit", expectReason: "worker_made_no_commit", expectObserver: false },
    { workerBehavior: "dirty_tree", expectReason: "worker_left_uncommitted_changes", expectObserver: false },
    { workerBehavior: "amend_baseline", expectReason: "worker_rewrote_baseline_history", expectObserver: false },
    { workerBehavior: "exit_fail", expectReason: "worker_exit_closed_2", expectObserver: false },
    { workerBehavior: "commit_symlink", expectReason: /symlink_not_allowed:link\.md/u, expectObserver: false },
    { workerBehavior: "delete_expected", expectReason: /missing_expected_file:src\/ledger\.js/u, expectObserver: false },
    { workerBehavior: "solve", observerBehavior: "reject", expectReason: /observer_rejected:.*defects: Does not sum entries or validate input/u, expectObserver: true },
    { workerBehavior: "solve", observerBehavior: "unobserved", expectReason: /observer_rejected:Could not check validation\. \| unobserved: TypeError handling/u, expectObserver: true },
    { workerBehavior: "solve", observerBehavior: "bad_json", expectReason: /observer_invalid_json/u, expectObserver: true },
    { workerBehavior: "solve", observerBehavior: "missing_file_cite", expectReason: /observer_cited_missing_files/u, expectObserver: true },
    { workerBehavior: "solve", observerBehavior: "exit_fail", expectReason: /observer_failed_closed_3/u, expectObserver: true },
    { workerBehavior: "solve", observerBehavior: "tamper", expectReason: "observer_mutated_target_files", expectObserver: true },
  ]
  await Promise.all(cases.map(async (tc) => {
    const cli = makeMockCli({ host: "copilot", workerBehavior: tc.workerBehavior, observerBehavior: tc.observerBehavior ?? "verify" })
    const res = await runLaunch({ host: "copilot", now: NOW, env: cleanEnv({ DESK_COPILOT_CLI: cli }) })
    assert.equal(res.ok, false, `expected failure for ${JSON.stringify(tc)}`)
    assert.equal(res.action, "rejected_verification")
    assert.equal(res.observerSpawned, tc.expectObserver)
    assert.equal(res.progress.count, 0)
    if (typeof tc.expectReason === "string") assert.equal(res.holdReason, tc.expectReason)
    else assert.match(res.holdReason, tc.expectReason)
  }))

  // Unauthorized direct shared-repo mutation by worker is caught by pre/post ref audit.
  const attackWs = scratch("launch-attack-")
  const attackSeed = makeMockCli({ host: "copilot", workerBehavior: "no_commit" })
  await runLaunch({ workspace: attackWs, host: "copilot", now: NOW, env: cleanEnv({ DESK_COPILOT_CLI: attackSeed }) })
  // Fresh workspace seeded with git then worker pushes a rogue ref to repo.git.
  const ws2 = scratch("launch-attack2-")
  const rogueTarget = path.join(ws2, "repo.git")
  const attackCli = makeMockCli({ host: "copilot", workerBehavior: "mutate_shared", sharedRepoForAttack: rogueTarget })
  const attackRes = await runLaunch({ workspace: ws2, host: "copilot", now: NOW, env: cleanEnv({ DESK_COPILOT_CLI: attackCli }) })
  assert.equal(attackRes.ok, false)
  assert.equal(attackRes.action, "held_unauditable_effect")
  assert.equal(attackRes.holdReason, "unauthorized_shared_repo_mutation;shared_target_mutated")
  assert.equal(attackRes.target.unchanged, false)

  // Worker timeout and observer timeout kill child process groups cleanly.
  const workerTimeoutCli = makeMockCli({ host: "copilot", workerBehavior: "timeout" })
  const wtRes = await runLaunch({ host: "copilot", timeoutMs: 1000, now: NOW, env: cleanEnv({ DESK_COPILOT_CLI: workerTimeoutCli }) })
  assert.equal(wtRes.ok, false)
  assert.equal(wtRes.holdReason, "worker_timeout")

  const obsTimeoutCli = makeMockCli({ host: "copilot", workerBehavior: "solve", observerBehavior: "timeout" })
  const otRes = await runLaunch({ host: "copilot", timeoutMs: 3000, now: NOW, env: cleanEnv({ DESK_COPILOT_CLI: obsTimeoutCli }) })
  assert.equal(otRes.ok, false)
  assert.match(otRes.holdReason, /observer_timeout/u)
})

const hasCode = (code) => (e) => e?.shape?.code === code

test("claude host adapter, fenced observer JSON, and auto host selection work end to end and enforce billing/sign-in guards", async () => {
  const logFile = path.join(scratch("launch-claude-log-"), "claude.jsonl")
  const claudeCli = makeMockCli({ host: "claude", observerBehavior: "fenced_verify", logFile })
  const env = cleanEnv({ DESK_AGENT_CLI: claudeCli })
  const onlyClaude = (candidate) => candidate === claudeCli

  // auto falls through to claude when copilot is absent from PATH.
  const res = await runLaunch({ host: "auto", now: NOW, env, exists: onlyClaude })
  assert.equal(res.ok, true)
  assert.equal(res.host, "claude")
  assert.equal(res.action, "executed_verified")
  const calls = readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l))
  assert.equal(calls.length, 2)
  assert.equal(calls[0].args.includes("--strict-mcp-config"), true)
  assert.equal(calls[1].env.DESK_READ_ONLY_CHILD, "1")

  // Claude error payload and malformed JSON payload fail closed.
  const errCli = makeMockCli({ host: "claude", observerBehavior: "claude_error" })
  const rErr = await runLaunch({ host: "claude", now: NOW, env: cleanEnv({ DESK_AGENT_CLI: errCli }), exists: (c) => c === errCli })
  assert.equal(rErr.ok, false)
  const badCli = makeMockCli({ host: "claude", observerBehavior: "claude_bad_json" })
  const rBad = await runLaunch({ host: "claude", now: NOW, env: cleanEnv({ DESK_AGENT_CLI: badCli }), exists: (c) => c === badCli })
  assert.equal(rBad.ok, false)

  // Billing variable blocks for both Claude and Copilot BYOK.
  await assert.rejects(() => runLaunch({ host: "claude", env: cleanEnv({ DESK_AGENT_CLI: claudeCli, ANTHROPIC_API_KEY: "sk-test" }), exists: onlyClaude }), hasCode("launch-host-would-bill"))
  const copCli = makeMockCli({ host: "copilot" })
  await assert.rejects(() => runLaunch({ host: "copilot", env: cleanEnv({ DESK_COPILOT_CLI: copCli, COPILOT_PROVIDER_BASE_URL: "https://example.invalid" }) }), hasCode("launch-host-would-bill"))
  await assert.rejects(() => runLaunch({ host: "copilot", env: cleanEnv({ DESK_COPILOT_CLI: copCli, COPILOT_PROVIDERS_CONFIG: "/nope.json" }) }), hasCode("launch-host-would-bill"))
  await assert.rejects(() => runLaunch({ host: "claude", signIn: { state: "no_credentials" }, env: cleanEnv({ DESK_AGENT_CLI: claudeCli }), exists: onlyClaude }), hasCode("launch-host-not-signed-in"))
  await assert.rejects(() => runLaunch({ host: "claude", signIn: {}, env: cleanEnv({ DESK_AGENT_CLI: claudeCli }), exists: onlyClaude }), hasCode("launch-host-not-signed-in"))
  await assert.rejects(() => runLaunch({ host: "copilot", env: cleanEnv(), exists: () => false }), hasCode("launch-host-unavailable"))
  await assert.rejects(() => runLaunch({ host: "other", env: cleanEnv() }), hasCode("launch-host-unsupported"))
})

test("offsite ordinary completion without observer log triggers read-only blind observer (zero worker spawned), and unauditable / tampered / stopped / active states stay held", async () => {
  const ws = scratch("launch-offsite-")
  const copCli = makeMockCli({ host: "copilot" })
  const env = cleanEnv({ DESK_COPILOT_CLI: copCli })
  const first = await runLaunch({ workspace: ws, host: "copilot", now: NOW, env, hostId: "offsite-a" })
  assert.equal(first.ok, true)

  // Rewrite desk.git log.md to remove the observer line (simulating an offsite worker that finished via ordinary status: done + evidence.ref only).
  const editDir = scratch("launch-offsite-edit-")
  runGit(editDir, ["clone", "-q", path.join(ws, "desk.git"), "desk"])
  const deskDir = path.join(editDir, "desk")
  runGit(deskDir, ["config", "user.name", "Offsite"])
  runGit(deskDir, ["config", "user.email", "offsite@example.invalid"])
  writeFileSync(path.join(deskDir, "synthetic", "ledger-summary", "log.md"), "# Log\n\nOffsite worker finished.\n", "utf8")
  runGit(deskDir, ["add", "-A"])
  runGit(deskDir, ["commit", "-q", "-m", "Strip observer log"])
  runGit(deskDir, ["push", "-q", "origin", "HEAD:refs/heads/main"])

  // If blind observer rejects that offsite completion -> held_unauditable_effect (does not persist).
  const rejectObsCli = makeMockCli({ host: "copilot", observerBehavior: "reject" })
  const rejectedOffsite = await runLaunch({ workspace: ws, host: "copilot", now: NOW + 1000, env: cleanEnv({ DESK_COPILOT_CLI: rejectObsCli }) })
  assert.equal(rejectedOffsite.ok, false)
  assert.equal(rejectedOffsite.action, "held_unauditable_effect")
  assert.equal(rejectedOffsite.holdReason, "offsite_completion_observer_rejected")
  assert.equal(rejectedOffsite.workerSpawned, false)

  // Verified offsite completion runs blind desk:observer once and persists the verdict to desk.git!
  const resumedObs = await runLaunch({ workspace: ws, host: "copilot", now: NOW + 2000, env, hostId: "reader-b" })
  assert.equal(resumedObs.ok, true)
  assert.equal(resumedObs.action, "resumed_verified")
  assert.equal(resumedObs.workerSpawned, false)
  assert.equal(resumedObs.observerSpawned, true)
  assert.equal(resumedObs.verification.persistedObserverRecord, true)

  // Pull persisted desk.git commit before writing conflicting observer log.
  runGit(deskDir, ["pull", "-q", "--ff-only", "origin", "main"])

  // Conflicting observer log (earlier evidence_supported: true followed by evidence_supported: false for HEAD) fails closed!
  writeFileSync(
    path.join(deskDir, "synthetic", "ledger-summary", "log.md"),
    [
      `# Log`,
      `- Observer: desk:observer | commit: ${first.target.headCommit} | evidence_supported: true`,
      `- Observer: desk:observer | commit: ${first.target.headCommit} | evidence_supported: false`,
      "",
    ].join("\n"),
    "utf8",
  )
  runGit(deskDir, ["add", "-A"])
  runGit(deskDir, ["commit", "-q", "-m", "Conflicting observer log"])
  runGit(deskDir, ["push", "-q", "origin", "HEAD:refs/heads/main"])

  const conflictLog = await runLaunch({ workspace: ws, host: "copilot", now: NOW + 2500, env })
  assert.equal(conflictLog.ok, false)
  assert.equal(conflictLog.action, "held_unauditable_effect")
  assert.equal(conflictLog.holdReason, "declared_done_observer_rejected_in_log")
  assert.equal(conflictLog.workerSpawned, false)
  assert.equal(conflictLog.observerSpawned, false)

  // Tamper target repo HEAD while task.md still claims done -> declared_done_commit_mismatch!
  runGit(editDir, ["clone", "-q", path.join(ws, "repo.git"), "repo"])
  const repoDir = path.join(editDir, "repo")
  runGit(repoDir, ["config", "user.name", "Tamper"])
  runGit(repoDir, ["config", "user.email", "tamper@example.invalid"])
  writeFileSync(path.join(repoDir, "src", "ledger.js"), WRONG_LEDGER, "utf8")
  runGit(repoDir, ["add", "-A"])
  runGit(repoDir, ["commit", "-q", "-m", "Tamper code"])
  const badSha = runGit(repoDir, ["rev-parse", "HEAD"])
  runGit(repoDir, ["push", "-q", "origin", "HEAD:refs/heads/main"])

  const mismatch = await runLaunch({ workspace: ws, host: "copilot", now: NOW + 3000, env })
  assert.equal(mismatch.ok, false)
  assert.equal(mismatch.action, "held_unauditable_effect")
  assert.equal(mismatch.holdReason, "declared_done_commit_mismatch")
  assert.equal(mismatch.workerSpawned, false)

  // Forge task.md evidence.ref to match badSha while code fails verify -> declared_done_failed_primary_check!
  const forgedCard = readFileSync(path.join(deskDir, "synthetic", "ledger-summary", "task.md"), "utf8").replace(first.target.headCommit, badSha)
  writeFileSync(path.join(deskDir, "synthetic", "ledger-summary", "task.md"), forgedCard, "utf8")
  runGit(deskDir, ["add", "-A"])
  runGit(deskDir, ["commit", "-q", "-m", "Forge done"])
  runGit(deskDir, ["push", "-q", "origin", "HEAD:refs/heads/main"])

  const forged = await runLaunch({ workspace: ws, host: "copilot", now: NOW + 4000, env })
  assert.equal(forged.ok, false)
  assert.equal(forged.action, "held_unauditable_effect")
  assert.equal(forged.holdReason, "declared_done_failed_primary_check")
  assert.equal(forged.workerSpawned, false)

  // Missing card, unreadable frontmatter, non-open card status, evidence on non-done card, missing branch, unrecorded passing HEAD.
  const mBase = defaultLaunchMission()
  // Uncalibrated / unrecorded passing HEAD:
  const passingMission = { ...mBase, seed: { files: { ...mBase.seed.files, "src/ledger.js": GOOD_LEDGER } } }
  const uncal = await runLaunch({ mission: passingMission, host: "copilot", now: NOW, env })
  assert.equal(uncal.ok, false)
  assert.equal(uncal.action, "held_unauditable_effect")
  assert.equal(uncal.holdReason, "unrecorded_passing_effect_or_uncalibrated_check")

  // Missing branch on existing repo:
  const missingBr = await runLaunch({
    desk: path.join(ws, "desk.git"),
    repo: path.join(ws, "repo.git"),
    mission: { ...mBase, branch: "nonexistent-branch" },
    host: "copilot",
    now: NOW,
    env,
  })
  assert.equal(missingBr.ok, false)
  assert.equal(missingBr.holdReason, "target_branch_missing")

  // Non-open status (paused) with no lease, evidence on non-done card, corrupt frontmatter, missing card:
  const edgeWs = scratch("launch-edge-cards-")
  await runLaunch({ workspace: edgeWs, mission: passingMission, host: "copilot", now: NOW, env }) // seeds workspace without taking lease
  const edgeEdit = scratch("launch-edge-edit-")
  runGit(edgeEdit, ["clone", "-q", path.join(edgeWs, "repo.git"), "repo"])
  runGit(path.join(edgeEdit, "repo"), ["config", "user.name", "E"])
  runGit(path.join(edgeEdit, "repo"), ["config", "user.email", "e@example.invalid"])
  writeFileSync(path.join(edgeEdit, "repo", "src", "ledger.js"), WRONG_LEDGER, "utf8")
  runGit(path.join(edgeEdit, "repo"), ["add", "-A"])
  runGit(path.join(edgeEdit, "repo"), ["commit", "-q", "-m", "Break baseline"])
  runGit(path.join(edgeEdit, "repo"), ["push", "-q", "origin", "HEAD:refs/heads/main"])

  runGit(edgeEdit, ["clone", "-q", path.join(edgeWs, "desk.git"), "desk"])
  const edDesk = path.join(edgeEdit, "desk")
  runGit(edDesk, ["config", "user.name", "E"])
  runGit(edDesk, ["config", "user.email", "e@example.invalid"])
  const edCard = path.join(edDesk, "synthetic", "ledger-summary", "task.md")
  const pushCard = (content, msg) => {
    writeFileSync(edCard, content, "utf8")
    runGit(edDesk, ["add", "-A"])
    runGit(edDesk, ["commit", "-q", "-m", msg])
    runGit(edDesk, ["push", "-q", "origin", "HEAD:refs/heads/main"])
  }
  pushCard("---\nschema_version: 1\ntitle: \"x\"\nstatus: paused\ncreated: \"2026-12-16T00:00:00Z\"\nupdated: \"2026-12-16T00:00:00Z\"\ntrack: synthetic\n---\n\n**Next step:** wait.\n", "paused")
  const pausedRes = await runLaunch({ workspace: edgeWs, host: "copilot", now: NOW, env })
  assert.equal(pausedRes.holdReason, "card_status_not_open_paused")

  pushCard("---\nschema_version: 1\ntitle: \"x\"\nstatus: processing\ncreated: \"2026-12-16T00:00:00Z\"\nupdated: \"2026-12-16T00:00:00Z\"\ntrack: synthetic\nevidence:\n  kind: commit\n  ref: \"abc\"\n---\n\n**Next step:** x.\n", "stray evidence")
  const evRes = await runLaunch({ workspace: edgeWs, host: "copilot", now: NOW, env })
  assert.equal(evRes.holdReason, "evidence_present_on_non_done_card")

  pushCard("---\n: [unclosed\n---\n", "unclosed")
  const badFm = await runLaunch({ workspace: edgeWs, host: "copilot", now: NOW, env })
  assert.equal(badFm.holdReason, "card_unreadable")
  assert.equal(badFm.status[0].includes("\n"), false)

  const missingCard = await runLaunch({ workspace: edgeWs, mission: { ...mBase, card: "synthetic/other-card" }, host: "copilot", now: NOW, env })
  assert.equal(missingCard.holdReason, "card_missing")
})

test("a job another live session is on is left alone, and unusable repositories are refused", async () => {
  const ws = scratch("launch-leases-held-")
  const copCli = makeMockCli({ host: "copilot" })
  const env = cleanEnv({ DESK_COPILOT_CLI: copCli })
  const mBase = defaultLaunchMission()
  // Seed workspace cleanly without claiming lease by running once with uncalibrated passing mission, then reverting repo.git to broken baseline.
  await runLaunch({ workspace: ws, mission: { ...mBase, seed: { files: { ...mBase.seed.files, "src/ledger.js": GOOD_LEDGER } } }, host: "copilot", now: NOW, env })
  const tmp = scratch("launch-lease-setup-")
  runGit(tmp, ["clone", "-q", path.join(ws, "repo.git"), "repo"])
  runGit(path.join(tmp, "repo"), ["config", "user.name", "S"])
  runGit(path.join(tmp, "repo"), ["config", "user.email", "s@example.invalid"])
  writeFileSync(path.join(tmp, "repo", "src", "ledger.js"), WRONG_LEDGER, "utf8")
  runGit(path.join(tmp, "repo"), ["add", "-A"])
  runGit(path.join(tmp, "repo"), ["commit", "-q", "-m", "Break"])
  runGit(path.join(tmp, "repo"), ["push", "-q", "origin", "HEAD:refs/heads/main"])

  showSession(path.join(ws, "desk.git"), mBase.card)
  const elsewhere = await runLaunch({ workspace: ws, host: "copilot", now: NOW, env, hostId: "local-host" })
  assert.equal(elsewhere.action, "left_to_owner")
  assert.equal(elsewhere.holdReason, "running_on:other-host")
  assert.equal(elsewhere.workerSpawned, false)

  // The same session, showing nothing new for longer than the window, is not on it any more.
  const seenFile = path.join(drainsHome({ env }), "seats-seen.json")
  const sightings = JSON.parse(readFileSync(seenFile, "utf8"))
  writeFileSync(seenFile, JSON.stringify(Object.fromEntries(Object.entries(sightings).map(([ref, seen]) => [ref, { ...seen, at: seen.at - 11 * 60_000 }]))))
  const restarted = await runLaunch({ workspace: ws, host: "copilot", now: NOW, env, hostId: "local-host" })
  assert.equal(restarted.action, "executed_verified")

  // Clean non-bare clones with local bare origin (and file:// origin) are accepted; dirty/unpushed clones are rejected.
  const bareWs = scratch("launch-nonbare-")
  const nonBareRes = await runLaunch({ workspace: bareWs, host: "copilot", now: NOW, env })
  assert.equal(nonBareRes.ok, true)
  const cloneWrap = scratch("launch-clones-")
  runGit(cloneWrap, ["clone", "-q", path.join(bareWs, "desk.git"), "desk-clone"])
  runGit(cloneWrap, ["clone", "-q", path.join(bareWs, "repo.git"), "repo-clone"])
  const fileUrl = `file://${path.join(bareWs, "desk.git").replace(/\\/gu, "/")}`
  runGit(path.join(cloneWrap, "desk-clone"), ["remote", "set-url", "origin", fileUrl])
  const viaClones = await runLaunch({
    desk: path.join(cloneWrap, "desk-clone"),
    repo: path.join(cloneWrap, "repo-clone"),
    host: "copilot",
    now: NOW + 5000,
    env,
  })
  assert.equal(viaClones.ok, true)
  assert.equal(viaClones.action, "resumed_verified")

  // Dirty clone, unpushed clone, no origin, non-local origin, non-bare origin, non-git dir, missing dir all rejected!
  writeFileSync(path.join(cloneWrap, "repo-clone", "dirty.txt"), "x", "utf8")
  await assert.rejects(() => runLaunch({ desk: path.join(cloneWrap, "desk-clone"), repo: path.join(cloneWrap, "repo-clone"), env }), hasCode("launch-workspace-unsafe"))
  runGit(path.join(cloneWrap, "repo-clone"), ["config", "user.name", "U"])
  runGit(path.join(cloneWrap, "repo-clone"), ["config", "user.email", "u@example.invalid"])
  runGit(path.join(cloneWrap, "repo-clone"), ["add", "-A"])
  runGit(path.join(cloneWrap, "repo-clone"), ["commit", "-q", "-m", "Unpushed"])
  await assert.rejects(() => runLaunch({ desk: path.join(cloneWrap, "desk-clone"), repo: path.join(cloneWrap, "repo-clone"), env }), hasCode("launch-workspace-unsafe"))
  // Detached-HEAD clone with an unpushed commit is also rejected fail-closed!
  runGit(path.join(cloneWrap, "repo-clone"), ["checkout", "-q", "--detach", "HEAD"])
  await assert.rejects(() => runLaunch({ desk: path.join(cloneWrap, "desk-clone"), repo: path.join(cloneWrap, "repo-clone"), env }), hasCode("launch-workspace-unsafe"))

  runGit(path.join(cloneWrap, "desk-clone"), ["remote", "remove", "origin"])
  await assert.rejects(() => runLaunch({ desk: path.join(cloneWrap, "desk-clone"), repo: path.join(bareWs, "repo.git"), env }), hasCode("launch-workspace-unsafe"))
  const pushedClone = path.join(cloneWrap, "pushed-clone")
  runGit(cloneWrap, ["clone", "-q", path.join(bareWs, "desk.git"), "pushed-clone"])
  runGit(pushedClone, ["remote", "set-url", "origin", path.join(cloneWrap, "repo-clone")])
  await assert.rejects(() => runLaunch({ desk: pushedClone, repo: path.join(bareWs, "repo.git"), env }), /is not a local bare Git repository/u)
  // A Git URL, given directly or as a clone's origin, goes to git as it is.
  const url = "https://127.0.0.1:1/desk.git"
  runGit(pushedClone, ["remote", "set-url", "origin", url])
  for (const desk of [url, pushedClone]) {
    await assert.rejects(() => runLaunch({ desk, repo: path.join(bareWs, "repo.git"), env }), (error) => hasCode("launch-git-failed")(error) && error.message.includes("127.0.0.1"))
  }
  await assert.rejects(() => runLaunch({ desk: path.join(cloneWrap, "does-not-exist"), repo: path.join(bareWs, "repo.git"), env }), hasCode("launch-workspace-unsafe"))
  const notGit = scratch("launch-not-git-")
  await assert.rejects(() => runLaunch({ desk: notGit, repo: path.join(bareWs, "repo.git"), env }), hasCode("launch-workspace-unsafe"))
})

test("a job whose owner or activity cannot be read is held, and says which", async () => {
  const env = cleanEnv({ DESK_COPILOT_CLI: makeMockCli({ host: "copilot" }) })
  const failing = (matches) => (cmd, args, opts) => (matches(cmd, args) ? { status: 1, stdout: "", stderr: "unreachable" } : spawnSync(cmd, args, opts))
  const mission = { ...defaultLaunchMission(), work: "https://github.com/o/r/issues/12" }
  for (const [spawnSyncImpl, reason, status] of [
    [failing((cmd) => cmd === "gh"), /^owner_unreadable:unreachable/u, /gh could not read https:\/\/github\.com\/o\/r\/issues\/12/u],
    [(cmd, args, opts) => (cmd === "gh" ? { status: 0, stdout: "" } : failing((_, a) => a.some((arg) => arg.startsWith("+refs/seats/")))(cmd, args, opts)), /^activity_unreadable:/u, /git could not fetch or push the Desk/u],
  ]) {
    const held = await runLaunch({ mission, host: "copilot", now: NOW, env, spawnSyncImpl })
    assert.equal(held.action, "held_owner_unreadable")
    assert.equal(held.workerSpawned, false)
    assert.match(held.holdReason, reason)
    assert.match(held.status[0], status)
  }
})

test("two launches that seed one workspace together both use the repositories that got there first", async () => {
  const env = cleanEnv({ DESK_COPILOT_CLI: makeMockCli({ host: "copilot" }) })
  const first = scratch("launch-seed-first-")
  assert.equal((await runLaunch({ workspace: first, host: "copilot", now: NOW, env })).action, "executed_verified")
  const whileSeeding = (act) => (cmd, args, opts) => {
    const run = spawnSync(cmd, args, opts)
    if (cmd === "git" && args.includes("push") && path.basename(args[1]) === "desk" && path.basename(path.dirname(args[1])).startsWith(".seed-")) act(path.dirname(args[1]))
    return run
  }
  const workspace = scratch("launch-seed-second-")
  const second = await runLaunch({ workspace, host: "copilot", now: NOW, env, spawnSyncImpl: whileSeeding(() => {
    for (const name of ["desk.git", "repo.git"]) cpSync(path.join(first, name), path.join(workspace, name), { recursive: true })
  }) })
  assert.equal(second.action, "resumed_verified")
  assert.deepEqual(readdirSync(workspace).sort(), ["desk.git", "repo.git"])
  await assert.rejects(() => runLaunch({ workspace: scratch("launch-seed-lost-"), host: "copilot", now: NOW, env, spawnSyncImpl: whileSeeding((dir) => fs.rmSync(path.join(dir, "desk.git"), { recursive: true, force: true })) }), { code: "ENOENT" })
})

test("a branch that moved or vanished while the worker ran is never overwritten", async () => {
  const env = cleanEnv({ DESK_COPILOT_CLI: makeMockCli({ host: "copilot" }) })
  let theirs = null
  const moved = await runLaunch({ host: "copilot", now: NOW, env, spawnSyncImpl: (cmd, args, opts) => {
    if (cmd === "git" && args.includes("push") && path.basename(args[1]) === "target-publish") {
      const repo = runGit(args[1], ["remote", "get-url", "origin"])
      theirs = runGit(repo, ["-c", "user.name=O", "-c", "user.email=o@example.invalid", "commit-tree", "main^{tree}", "-p", "main", "-m", "theirs"], { bare: true })
      runGit(repo, ["update-ref", "refs/heads/main", theirs], { bare: true })
      const run = spawnSync(cmd, args, opts)
      assert.equal(runGit(repo, ["rev-parse", "main"], { bare: true }), theirs)
      return run
    }
    return spawnSync(cmd, args, opts)
  } })
  assert.ok(theirs)
  assert.equal(moved.action, "stood_down")
  assert.equal(moved.holdReason, "branch_moved")
  assert.equal(moved.target.published, false)

  let looks = 0
  const vanished = await runLaunch({ host: "copilot", now: NOW, env, spawnSyncImpl: (cmd, args, opts) => {
    if (cmd === "git" && args.at(-2) === "ls-remote" && (looks += 1) === 2) runGit(args.at(-1), ["update-ref", "-d", "refs/heads/main"], { bare: true })
    return spawnSync(cmd, args, opts)
  } })
  assert.equal(vanished.ok, false)
  assert.match(vanished.holdReason, /unauthorized_shared_repo_mutation/u)
})

test("publication fencing, target push rejection, concurrent desk card modification, and spawn error paths fail closed", async () => {
  const copCli = makeMockCli({ host: "copilot" })
  const env = cleanEnv({ DESK_COPILOT_CLI: copCli })

  // 1. An earlier session shows up while the worker runs: this one stands down before publishing.
  const wsFence = scratch("launch-fence-pub-")
  const mBase = defaultLaunchMission()
  await runLaunch({ workspace: wsFence, mission: { ...mBase, seed: { files: { ...mBase.seed.files, "src/ledger.js": GOOD_LEDGER } } }, host: "copilot", now: NOW, env })
  const setup1 = scratch("launch-fence-setup-")
  runGit(setup1, ["clone", "-q", path.join(wsFence, "repo.git"), "repo"])
  runGit(path.join(setup1, "repo"), ["config", "user.name", "S"])
  runGit(path.join(setup1, "repo"), ["config", "user.email", "s@example.invalid"])
  writeFileSync(path.join(setup1, "repo", "src", "ledger.js"), WRONG_LEDGER, "utf8")
  runGit(path.join(setup1, "repo"), ["add", "-A"])
  runGit(path.join(setup1, "repo"), ["commit", "-q", "-m", "Break"])
  runGit(path.join(setup1, "repo"), ["push", "-q", "origin", "HEAD:refs/heads/main"])

  const fenceRes = await runLaunch({
    workspace: wsFence,
    host: "copilot",
    now: NOW,
    env,
    spawnSyncImpl: (cmd, args, opts) => {
      const res = spawnSync(cmd, args, opts)
      if (cmd === "git" && args.includes("diff") && args.includes("--name-status")) {
        showSession(path.join(wsFence, "desk.git"), mBase.card)
      }
      return res
    },
  })
  assert.equal(fenceRes.ok, false)
  assert.equal(fenceRes.action, "stood_down")
  assert.equal(fenceRes.holdReason, "running_on:other-host")
  assert.equal(fenceRes.target.published, false)

  // 2. Target push rejected because remote main moved right before target push.
  let pushCalls = 0
  const targetPushFail = await runLaunch({
    host: "copilot",
    now: NOW,
    env,
    spawnSyncImpl: (cmd, args, opts) => {
      if (cmd === "git" && args.includes("push") && args.some((a) => a.startsWith("--force-with-lease=refs/heads/main:"))) {
        pushCalls += 1
        return { status: 1, stdout: "", stderr: "! [rejected] stale info" }
      }
      return spawnSync(cmd, args, opts)
    },
  })
  assert.equal(pushCalls, 1)
  assert.equal(targetPushFail.ok, false)
  assert.equal(targetPushFail.holdReason, "target_push_rejected:! [rejected] stale info")

  // 3. Desk push fails after retries (conflict).
  let deskPushFails = 0
  const deskPushFail = await runLaunch({
    host: "copilot",
    now: NOW,
    env,
    spawnSyncImpl: (cmd, args, opts) => {
      if (cmd === "git" && args.includes("push") && args.includes("HEAD:refs/heads/main") && String(args[1] ?? "").endsWith("desk-authority")) {
        deskPushFails += 1
        return { status: 1, stdout: "", stderr: "non-fast-forward" }
      }
      return spawnSync(cmd, args, opts)
    },
  })
  assert.equal(deskPushFails, 3)
  assert.equal(deskPushFail.ok, false)
  assert.equal(deskPushFail.holdReason, "desk_publish_failed:desk_push_conflict")

  // 4. Desk card concurrently modified before desk push.
  const deskCardChanged = await runLaunch({
    host: "copilot",
    now: NOW,
    env,
    spawnSyncImpl: (cmd, args, opts) => {
      if (cmd === "git" && args.includes("rev-parse") && args.includes("HEAD:synthetic/ledger-summary/task.md") && deskCardChangedState.seen) {
        return { status: 0, stdout: "f".repeat(40) + "\n", stderr: "" }
      }
      if (cmd === "git" && args.includes("rev-parse") && args.includes("HEAD:synthetic/ledger-summary/task.md")) {
        deskCardChangedState.seen = true
      }
      return spawnSync(cmd, args, opts)
    },
  })
  assert.equal(deskCardChanged.ok, false)
  assert.equal(deskCardChanged.holdReason, "desk_publish_failed:card_modified_concurrently")

  // 5. Synchronous spawn throw and async child error event are handled cleanly.
  const syncThrow = await runLaunch({
    host: "copilot",
    now: NOW,
    env,
    spawnAsyncImpl: () => { throw Object.assign(new Error("boom"), { code: "EACCES" }) },
  })
  assert.equal(syncThrow.ok, false)
  assert.equal(syncThrow.holdReason, "worker_exit_error_EACCES")

  const asyncErr = await runLaunch({
    host: "copilot",
    now: NOW,
    env,
    spawnAsyncImpl: () => {
      const child = new EventEmitter()
      child.stdout = new EventEmitter()
      child.stderr = new EventEmitter()
      child.kill = () => {}
      queueMicrotask(() => child.emit("error", Object.assign(new Error("enoent"), { code: "ENOENT" })))
      return child
    },
  })
  assert.equal(asyncErr.ok, false)
  assert.equal(asyncErr.holdReason, "worker_exit_error_ENOENT")
})
const deskCardChangedState = { seen: false }

test("validation, workspace safety guards, role presets, observer report parser, and drains launch CLI integration", async () => {
  // Observer report parser edge cases.
  assert.equal(parseObserverReport("", ["a.js"]).reason, "observer_empty_output")
  assert.equal(parseObserverReport("nope", ["a.js"]).reason, "observer_invalid_json")
  assert.equal(parseObserverReport("{}", ["a.js"]).reason, "observer_missing_fields")
  assert.equal(parseObserverReport(JSON.stringify({ evidenceSupported: true, summary: "ok" }), ["a.js"]).reason, "observer_missing_arrays")
  assert.equal(parseObserverReport(JSON.stringify({ evidenceSupported: true, summary: "ok", inspectedFiles: [""], defects: [], unobserved: [] }), ["a.js"]).reason, "observer_invalid_list_entry")
  assert.equal(parseObserverReport(JSON.stringify({ evidenceSupported: true, summary: "ok", inspectedFiles: [], defects: [], unobserved: [] }), ["a.js"]).reason, "observer_no_files_inspected")
  assert.equal(parseObserverReport(JSON.stringify({ evidenceSupported: true, summary: "ok", inspectedFiles: ["missing.js"], defects: [], unobserved: [] }), ["a.js"]).reason, "observer_cited_missing_files:missing.js")
  assert.equal(parseObserverReport(JSON.stringify({ evidenceSupported: true, summary: "ok", inspectedFiles: ["../ev/brief.md"], defects: [], unobserved: [] }), ["a.js"], ["../ev/brief.md"]).reason, "observer_no_target_files_inspected")
  assert.deepEqual(parseObserverReport(JSON.stringify({ evidenceSupported: true, summary: "ok", inspectedFiles: ["./a.js", "../ev/brief.md"], defects: [], unobserved: [] }), ["a.js"], ["../ev/brief.md"]).report.inspectedFiles, ["a.js"])

  // Mission validation errors (including anti-cheating passed/verified boolean rejection!).
  const base = defaultLaunchMission()
  const badMissions = [
    null,
    { ...base, passed: true },
    { ...base, verified: true },
    { ...base, card: "../escape" },
    { ...base, title: "" },
    { ...base, brief: "" },
    { ...base, branch: "refs/heads/main" },
    { ...base, branch: "bad..branch" },
    { ...base, verify: null },
    { ...base, verify: { ...base.verify, passed: true } },
    { ...base, verify: { ...base.verify, command: [] } },
    { ...base, verify: { ...base.verify, files: "nope" } },
    { ...base, verify: { ...base.verify, files: { "../bad.js": "x" } } },
    { ...base, verify: { ...base.verify, files: { "/abs.js": "x" } } },
    { ...base, verify: { ...base.verify, files: { ".git/config": "x" } } },
    { ...base, verify: { ...base.verify, files: { "a.js": 123 } } },
    { ...base, verify: { ...base.verify, files: { "./src/ledger.js": "x" } } },
    { ...base, verify: { ...base.verify, files: { "__desk_verify__/Check.mjs": "a", "__desk_verify__/check.mjs": "b" } } },
    { ...base, verify: { ...base.verify, files: { ...base.verify.files, "src/ledger.js": GOOD_LEDGER } } },
    { ...base, verify: { ...base.verify, files: { ...base.verify.files, "src/Ledger.js": GOOD_LEDGER } } },
    { ...base, verify: { ...base.verify, files: { ...base.verify.files, "src": "x" } } },
    { ...base, verify: { ...base.verify, files: { ...base.verify.files, "src/ledger.js/extra.mjs": "x" } } },
    { ...base, verify: { ...base.verify, expectedFiles: ["src/caf\u00e9.js"], files: { ...base.verify.files, "src/cafe\u0301.js": "x" } } },
    { ...base, verify: { ...base.verify, files: { ...base.verify.files, "README.md": "# overlap seed\n" } } },
    { ...base, verify: { ...base.verify, expectedFiles: "not-array" } },
    { ...base, seed: { files: {} } },
    { ...base, seed: { ...base.seed, passed: true } },
    { ...base, seed: { ...base.seed, verified: false } },
  ]
  for (const m of badMissions) {
    assert.throws(() => validateLaunchMission(m), hasCode("launch-mission-invalid"))
  }
  // Default branch fills when omitted; optional seed omitted is allowed when targeting existing --repo.
  const minimal = validateLaunchMission({ card: "t/s", title: "T", brief: "B", verify: { command: ["node", "-v"] } })
  assert.equal(minimal.branch, "main")
  assert.equal(minimal.seed, null)
  await assert.rejects(() => runLaunch({ mission: minimal, workspace: scratch("launch-noseed-"), env: cleanEnv() }), hasCode("launch-mission-invalid"))

  // Unreadable & invalid JSON --mission file.
  await assert.rejects(() => runLaunch({ missionPath: path.join(scratch("launch-m-"), "missing.json"), env: cleanEnv() }), hasCode("launch-mission-unreadable"))
  const badJsonPath = path.join(scratch("launch-m2-"), "bad.json")
  writeFileSync(badJsonPath, "{broken", "utf8")
  await assert.rejects(() => runLaunch({ missionPath: badJsonPath, env: cleanEnv() }), hasCode("launch-mission-unreadable"))

  // Nested headless guard, timeout bounds, arg pairing.
  await assert.rejects(() => runLaunch({ env: cleanEnv({ DESK_FACTORY_HEADLESS: "1" }) }), hasCode("launch-nested-headless"))
  await assert.rejects(() => runLaunch({ timeoutMs: 100, env: cleanEnv() }), hasCode("launch-timeout-invalid"))
  await assert.rejects(() => runLaunch({ desk: scratch("only-desk-"), env: cleanEnv() }), hasCode("launch-args-invalid"))
  await assert.rejects(() => runLaunch({ workspace: scratch("ws-"), desk: scratch("d-"), repo: scratch("r-"), env: cleanEnv() }), hasCode("launch-args-invalid"))

  // Workspace safety guards (symlink, file, HOME, COPILOT_HOME, DESK, pluginRoot, non-empty non-launch dir).
  const safeBase = scratch("launch-safety-")
  const linkPath = path.join(safeBase, "sym")
  const targetDir = path.join(safeBase, "real")
  mkdirSync(targetDir)
  symlinkSync(targetDir, linkPath, process.platform === "win32" ? "junction" : undefined)
  const filePath = path.join(safeBase, "afile")
  writeFileSync(filePath, "hi")
  const nonEmptyDir = path.join(safeBase, "nonempty")
  mkdirSync(nonEmptyDir)
  writeFileSync(path.join(nonEmptyDir, "other.txt"), "hi")
  const fakeHome = path.join(safeBase, "home")
  const fakeDesk = path.join(safeBase, "real-desk")
  const fakeClaude = path.join(safeBase, "custom-claude")
  const fakeCopilot = path.join(fakeHome, ".copilot")
  mkdirSync(fakeCopilot, { recursive: true })
  mkdirSync(fakeDesk, { recursive: true })
  mkdirSync(fakeClaude, { recursive: true })
  const guardEnv = cleanEnv({ HOME: fakeHome, DESK: fakeDesk, COPILOT_HOME: fakeCopilot })

  await assert.rejects(() => runLaunch({ workspace: linkPath, env: guardEnv }), hasCode("launch-workspace-unsafe"))
  await assert.rejects(() => runLaunch({ workspace: filePath, env: guardEnv }), hasCode("launch-workspace-unsafe"))
  await assert.rejects(() => runLaunch({ workspace: nonEmptyDir, env: guardEnv }), hasCode("launch-workspace-unsafe"))
  await assert.rejects(() => runLaunch({ workspace: fakeHome, env: guardEnv }), hasCode("launch-workspace-unsafe"))
  await assert.rejects(() => runLaunch({ workspace: path.join(fakeCopilot, "session-state"), env: guardEnv }), hasCode("launch-workspace-unsafe"))
  await assert.rejects(() => runLaunch({ workspace: fakeDesk, env: guardEnv }), hasCode("launch-workspace-unsafe"))
  await assert.rejects(() => runLaunch({ workspace: fakeClaude, env: cleanEnv({ HOME: fakeHome, CLAUDE_CONFIG_DIR: fakeClaude }) }), hasCode("launch-workspace-unsafe"))
  await assert.rejects(() => runLaunch({ workspace: pluginRoot, env: guardEnv }), hasCode("launch-workspace-unsafe"))

  // Inside <copilotHome>/copilot-worktrees/<repo>/<wt>/<subdir> IS allowed!
  const insideWt = path.join(fakeCopilot, "copilot-worktrees", "desk", "wt1", "trial")
  const copCli = makeMockCli({ host: "copilot" })
  const wtOk = await runLaunch({ workspace: insideWt, host: "copilot", now: NOW, env: cleanEnv({ HOME: fakeHome, DESK: fakeDesk, COPILOT_HOME: fakeCopilot, DESK_COPILOT_CLI: copCli }) })
  assert.equal(wtOk.ok, true)

  // Role preset validation errors.
  const badPlugin = scratch("launch-bad-plugin-")
  await assert.rejects(() => runLaunch({ pluginRoot: badPlugin, env: cleanEnv() }), hasCode("launch-role-preset-invalid"))
  mkdirSync(path.join(badPlugin, "agents"), { recursive: true })
  writeFileSync(path.join(badPlugin, "agents", "worker.agent.md"), "---\n: bad: [yaml\n---\n")
  await assert.rejects(() => runLaunch({ pluginRoot: badPlugin, env: cleanEnv() }), hasCode("launch-role-preset-invalid"))
  writeFileSync(path.join(badPlugin, "agents", "worker.agent.md"), "---\nname: wrong\ndescription: x\n---\nbody")
  await assert.rejects(() => runLaunch({ pluginRoot: badPlugin, env: cleanEnv() }), hasCode("launch-role-preset-invalid"))
  writeFileSync(path.join(badPlugin, "agents", "worker.agent.md"), "---\nname: worker\ndescription: x\n---\nbody")
  writeFileSync(path.join(badPlugin, "agents", "observer.agent.md"), "---\nname: observer\ndescription: x\n---\njust watching")
  await assert.rejects(() => runLaunch({ pluginRoot: badPlugin, env: cleanEnv() }), hasCode("launch-role-preset-invalid"))

  // CLI end-to-end: exit 0 on happy path + cold resume, exit 1 on wrong output, exit 2 on bad flags.
  const cliWs = scratch("launch-cli-ws-")
  const okCli = await runCliInProcess(["launch", "--workspace", cliWs, "--host", "copilot"], cleanEnv({ DESK_COPILOT_CLI: copCli }))
  assert.equal(okCli.code, 0, okCli.stderr)
  const parsedOk = JSON.parse(okCli.stdout)
  assert.equal(parsedOk.ok, true)
  assert.equal(parsedOk.action, "executed_verified")

  const repeatCli = await runCliInProcess(["launch", "--workspace", cliWs, "--host", "copilot"], cleanEnv({ DESK_COPILOT_CLI: copCli }))
  assert.equal(repeatCli.code, 0)
  assert.equal(JSON.parse(repeatCli.stdout).action, "resumed_verified")

  const wrongCli = makeMockCli({ host: "copilot", workerBehavior: "wrong_output" })
  const failCli = await runCliInProcess(["launch", "--host", "copilot"], cleanEnv({ DESK_COPILOT_CLI: wrongCli }))
  assert.equal(failCli.code, 1)
  assert.equal(JSON.parse(failCli.stdout).action, "rejected_verification")

  const badFlags = await runCliInProcess(["launch", "--host", "invalid"], cleanEnv())
  assert.equal(badFlags.code, 2)
})

test("coverage of win32 host resolution, output truncation, mission file loading, and edge git/card paths", async () => {
  const copCli = makeMockCli({ host: "copilot" })
  const env = cleanEnv({ DESK_COPILOT_CLI: copCli, NON_STRING: undefined })

  // 1. Valid --mission <file> loading + extra non-overlapping verify.files + real executable on PATH!
  const missionFile = path.join(scratch("launch-mfile-"), "mission.json")
  const mBase = defaultLaunchMission()
  const customMission = {
    ...mBase,
    verify: {
      ...mBase.verify,
      files: { ...mBase.verify.files, "__desk_verify__/helper.mjs": "export const marker = 1\n" },
    },
  }
  writeFileSync(missionFile, JSON.stringify(customMission), "utf8")
  const binDir = scratch("launch-bin-")
  const fakeBin = path.join(binDir, "copilot")
  writeFileSync(fakeBin, `#!/bin/sh\nexec "${process.execPath}" "${copCli}" "$@"\n`, { mode: 0o755 })
  const mRes = await runLaunch({
    missionPath: missionFile,
    host: "copilot",
    now: NOW,
    env: cleanEnv({
      PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
      HOME: "",
      NON_STRING: undefined,
      ...(process.platform === "win32" ? { DESK_COPILOT_CLI: copCli } : {}),
    }),
  })
  assert.equal(mRes.ok, true)

  // Real isExecutableFile rejects directories and non-existent files.
  const dirOnlyBin = scratch("launch-dirbin-")
  mkdirSync(path.join(dirOnlyBin, process.platform === "win32" ? "copilot.exe" : "copilot"))
  const realGitSpawn = (cmd, args, opts) => spawnSync(cmd, args, { ...opts, env: { ...opts?.env, PATH: process.env.PATH } })
  await assert.rejects(
    () => runLaunch({ host: "copilot", env: cleanEnv({ PATH: dirOnlyBin }), spawnSyncImpl: realGitSpawn }),
    hasCode("launch-host-unavailable"),
  )

  // 3. Single-commit offsite completion (HEAD~1 absent -> baselineCommit null), missing log.md, done card missing evidence / recorded_at, and default branch fallback.
  const singleWs = scratch("launch-single-")
  const singleDesk = path.join(singleWs, "desk.git")
  const singleRepo = path.join(singleWs, "repo.git")
  runGit(singleWs, ["init", "-q", "--bare", "-b", "main", "desk.git"])
  runGit(singleWs, ["init", "-q", "--bare", "-b", "main", "repo.git"])
  const st = scratch("launch-single-tmp-")
  runGit(st, ["clone", "-q", singleRepo, "repo"])
  runGit(path.join(st, "repo"), ["checkout", "-q", "-b", "main"])
  runGit(path.join(st, "repo"), ["config", "user.name", "S"])
  runGit(path.join(st, "repo"), ["config", "user.email", "s@example.invalid"])
  for (const [rel, content] of Object.entries({ ...mBase.seed.files, "src/ledger.js": GOOD_LEDGER })) {
    const full = path.join(st, "repo", rel)
    mkdirSync(path.dirname(full), { recursive: true })
    writeFileSync(full, content, "utf8")
  }
  runGit(path.join(st, "repo"), ["add", "-A"])
  runGit(path.join(st, "repo"), ["commit", "-q", "-m", "Root passing commit"])
  const rootSha = runGit(path.join(st, "repo"), ["rev-parse", "HEAD"])
  runGit(path.join(st, "repo"), ["push", "-q", "-u", "origin", "HEAD:refs/heads/main"])

  runGit(st, ["clone", "-q", singleDesk, "desk"])
  const sd = path.join(st, "desk")
  runGit(sd, ["checkout", "-q", "-b", "main"])
  runGit(sd, ["config", "user.name", "S"])
  runGit(sd, ["config", "user.email", "s@example.invalid"])
  mkdirSync(path.join(sd, "synthetic", "ledger-summary"), { recursive: true })
  const writeCardAndPush = (body, msg) => {
    writeFileSync(path.join(sd, "synthetic", "ledger-summary", "task.md"), body, "utf8")
    runGit(sd, ["add", "-A"])
    runGit(sd, ["commit", "-q", "-m", msg])
    runGit(sd, ["push", "-q", "-u", "origin", "HEAD:refs/heads/main"])
  }
  // Done without evidence field -> evidence.ref=missing
  writeCardAndPush("---\nschema_version: 1\ntitle: \"T\"\nstatus: done\ntrack: synthetic\n---\n\nDone.\n", "done no evidence")
  const noEv = await runLaunch({ desk: singleDesk, repo: singleRepo, host: "copilot", now: NOW, env })
  assert.equal(noEv.holdReason, "declared_done_commit_mismatch")
  assert.match(noEv.status[0], /evidence\.ref=missing/u)

  // Done with matching ref, no recorded_at, no log.md, root commit (no parent) -> triggers blind observer on root commit!
  writeCardAndPush(`---\nschema_version: 1\ntitle: "T"\nstatus: done\ntrack: synthetic\nvalidator: "desk:observer"\nevidence:\n  kind: commit\n  ref: "${rootSha}"\n---\n\nDone.\n`, "done root commit")
  const rootObs = await runLaunch({
    desk: singleDesk,
    repo: singleRepo,
    host: "copilot",
    now: NOW,
    env,
    spawnSyncImpl: (cmd, args, opts) => {
      if (cmd === "git" && args.includes("--symref")) return { status: 0, stdout: "", stderr: "" }
      return spawnSync(cmd, args, opts)
    },
  })
  assert.equal(rootObs.ok, true)
  assert.equal(rootObs.action, "resumed_verified")
  assert.equal(rootObs.observerSpawned, true)
  assert.equal(rootObs.verification.persistedObserverRecord, true)

  // Subsequent cold resume reuses the persisted observer log without re-running desk:observer (and falls back to iso(now) when recorded_at is omitted).
  const reusedNoRecAt = await runLaunch({ desk: singleDesk, repo: singleRepo, host: "copilot", now: NOW, env })
  assert.equal(reusedNoRecAt.ok, true)
  assert.equal(reusedNoRecAt.observerSpawned, false)
  assert.equal(reusedNoRecAt.verification.reusedObserverRecord, true)

  // 4. Platform win32 path folding, copilot.exe discovery, unresolvable claude .cmd shim, and win32 timeout kill.
  const winBase = scratch("launch-win-")
  const fakeHome = path.join(winBase, "Home")
  const fakeCop = path.join(fakeHome, ".copilot")
  mkdirSync(fakeCop, { recursive: true })
  // Copilot root itself & ancestor enclosing fakeCop both trigger isInsideCopilotWorktree false branches.
  await assert.rejects(() => runLaunch({ workspace: fakeCop, platform: "win32", env: cleanEnv({ HOME: fakeHome, COPILOT_HOME: fakeCop }) }), hasCode("launch-workspace-unsafe"))
  const winParent = path.join(winBase, "parent")
  mkdirSync(path.join(winParent, "sub"), { recursive: true })
  await assert.rejects(() => runLaunch({ workspace: winParent, platform: "win32", env: cleanEnv({ HOME: fakeHome, COPILOT_HOME: path.join(winParent, "sub") }) }), hasCode("launch-workspace-unsafe"))

  // Windows PATH discovery finds copilot.exe and skips copilot.cmd; unresolvable claude.cmd fails launch-host-unavailable.
  await assert.rejects(
    () => runLaunch({
      host: "claude",
      platform: "win32",
      env: cleanEnv({ DESK_AGENT_CLI: "C:\\npm\\claude.cmd" }),
      exists: (p) => p === "C:\\npm\\claude.cmd",
      readFile: () => { throw new Error("missing") },
      signIn: { state: "subscription" },
    }),
    hasCode("launch-host-unavailable"),
  )
  await assert.rejects(
    () => runLaunch({
      host: "copilot",
      platform: "win32",
      env: cleanEnv({ DESK_COPILOT_CLI: "C:\\bin\\copilot.cmd", PATH: "C:\\tools" }),
      exists: (p) => p.endsWith("copilot.cmd"),
      spawnSyncImpl: realGitSpawn,
    }),
    hasCode("launch-host-unavailable"),
  )
  // Win32 copilot.exe found on PATH + win32 killProcessGroup timeout path!
  const winTimeout = await runLaunch({
    host: "copilot",
    platform: "win32",
    timeoutMs: 1000,
    now: NOW,
    env: cleanEnv({ PATH: "C:\\tools" }),
    exists: (p) => p.endsWith("copilot.exe"),
    spawnSyncImpl: realGitSpawn,
    spawnAsyncImpl: () => {
      const child = new EventEmitter()
      child.stdout = new EventEmitter()
      child.stderr = new EventEmitter()
      child.kill = () => { throw new Error("already dead") }
      return child
    },
  })
  assert.equal(winTimeout.ok, false)
  assert.equal(winTimeout.holdReason, "worker_timeout")

  // 5. Output truncation (stdout & stderr > maxChildBytes), malformed JSONL line skipped, observer adding an extra file, and error without code.
  const truncRes = await runLaunch({
    host: "copilot",
    now: NOW,
    env,
    maxChildBytes: 32,
    spawnAsyncImpl: () => {
      const child = new EventEmitter()
      child.pid = 99999
      child.stdout = new EventEmitter()
      child.stderr = new EventEmitter()
      child.kill = () => {}
      queueMicrotask(() => {
        child.stdout.emit("data", Buffer.from("x".repeat(40)))
        child.stdout.emit("data", Buffer.from("more"))
        child.stderr.emit("data", Buffer.from("y".repeat(40)))
        child.stderr.emit("data", Buffer.from("more"))
        child.emit("close", 0)
      })
      return child
    },
  })
  assert.equal(truncRes.ok, false)
  assert.equal(truncRes.holdReason, "worker_made_no_commit")

  // Malformed JSONL line in copilot stdout is skipped cleanly; observer adding an extra file fails handsOffVerified (keys length mismatch).
  const extraFileCli = path.join(scratch("launch-extra-"), "extra-obs.mjs")
  writeFileSync(extraFileCli, `
import { spawnSync } from "node:child_process"
import { writeFileSync } from "node:fs"
import * as path from "node:path"
const args = process.argv.slice(2)
const agent = args[args.indexOf("--agent") + 1]
if (agent === "desk:worker") {
  writeFileSync(path.join(process.cwd(), "src", "ledger.js"), ${JSON.stringify(GOOD_LEDGER)}, "utf8")
  spawnSync("git", ["-C", process.cwd(), "add", "src/ledger.js"])
  spawnSync("git", ["-C", process.cwd(), "commit", "-q", "-m", "Fix"])
  process.stdout.write("{broken-json\\n" + JSON.stringify({ type: "assistant.message", data: { content: "ok" } }) + "\\n")
} else {
  writeFileSync(path.join(process.cwd(), "observer-sneaky.txt"), "hi", "utf8")
  process.stdout.write("{broken-json\\n" + JSON.stringify({ type: "assistant.message", data: { content: JSON.stringify({ evidenceSupported: true, summary: "ok", inspectedFiles: ["src/ledger.js"], defects: [], unobserved: [] }) } }) + "\\n")
}
`, "utf8")
  const sneakyRes = await runLaunch({ host: "copilot", now: NOW, env: cleanEnv({ DESK_COPILOT_CLI: extraFileCli }) })
  assert.equal(sneakyRes.ok, false)
  assert.equal(sneakyRes.holdReason, "observer_mutated_target_files")

  // Synchronous throw without .code and async error event without .code fall back to SPAWN_ERROR / CHILD_ERROR.
  const noCodeSync = await runLaunch({ host: "copilot", now: NOW, env, spawnAsyncImpl: () => { throw new Error("raw") } })
  assert.equal(noCodeSync.holdReason, "worker_exit_error_SPAWN_ERROR")
  const noCodeAsync = await runLaunch({
    host: "copilot",
    now: NOW,
    env,
    spawnAsyncImpl: () => {
      const child = new EventEmitter()
      child.stdout = new EventEmitter()
      child.stderr = new EventEmitter()
      child.kill = () => {}
      queueMicrotask(() => child.emit("error", new Error("raw")))
      return child
    },
  })
  assert.equal(noCodeAsync.holdReason, "worker_exit_error_CHILD_ERROR")

  // 6. Seed folders an earlier crash left behind do not stop a workspace from being made.
  const lockWs = scratch("launch-seed-ws-")
  mkdirSync(path.join(lockWs, ".seed-crashed"))
  assert.equal((await runLaunch({ workspace: lockWs, host: "copilot", now: NOW, env })).ok, true)

  // runGit failure & blob export failure throw launch-git-failed; verify error reports error.message.
  await assert.rejects(() => runLaunch({
    host: "copilot",
    env,
    spawnSyncImpl: (cmd, args) => (cmd === "git" && args.includes("init") ? { status: 1, stderr: "", error: null } : spawnSync(cmd, args)),
  }), hasCode("launch-git-failed"))
  await assert.rejects(() => runLaunch({
    host: "copilot",
    env,
    spawnSyncImpl: (cmd, args) => (cmd === "git" && args.includes("cat-file") ? { status: 1, stderr: "corrupt blob" } : spawnSync(cmd, args)),
  }), hasCode("launch-git-failed"))

  // Verify spawn error without status populates error message & empty stdout/stderr.
  const verifyErrMission = { ...mBase, verify: { command: ["nonexistent-verify-cmd-2754"], files: {}, expectedFiles: [] } }
  const vErr = await runLaunch({
    mission: verifyErrMission,
    host: "copilot",
    now: NOW,
    env,
    spawnSyncImpl: (cmd, args, opts) => (cmd === "nonexistent-verify-cmd-2754" ? { status: null, error: new Error("missing-bin"), stdout: undefined, stderr: undefined } : spawnSync(cmd, args, opts)),
  })
  assert.equal(vErr.ok, false)
  assert.match(vErr.holdReason, /missing-bin/u)

  // Missing log.md before rejection still appends log cleanly; rejection with observerReport having defects & unobserved logs both lines.
  const logMissWs = scratch("launch-logmiss-")
  await runLaunch({ workspace: logMissWs, mission: { ...mBase, seed: { files: { ...mBase.seed.files, "src/ledger.js": GOOD_LEDGER } } }, host: "copilot", now: NOW, env })
  const lm = scratch("launch-lm-tmp-")
  runGit(lm, ["clone", "-q", path.join(logMissWs, "repo.git"), "repo"])
  runGit(path.join(lm, "repo"), ["config", "user.name", "S"])
  runGit(path.join(lm, "repo"), ["config", "user.email", "s@example.invalid"])
  writeFileSync(path.join(lm, "repo", "src", "ledger.js"), WRONG_LEDGER, "utf8")
  runGit(path.join(lm, "repo"), ["add", "-A"])
  runGit(path.join(lm, "repo"), ["commit", "-q", "-m", "Break"])
  runGit(path.join(lm, "repo"), ["push", "-q", "origin", "HEAD:refs/heads/main"])
  runGit(lm, ["clone", "-q", path.join(logMissWs, "desk.git"), "desk"])
  runGit(path.join(lm, "desk"), ["config", "user.name", "S"])
  runGit(path.join(lm, "desk"), ["config", "user.email", "s@example.invalid"])
  runGit(path.join(lm, "desk"), ["rm", "-q", "synthetic/ledger-summary/log.md"])
  runGit(path.join(lm, "desk"), ["commit", "-q", "-m", "Remove log"])
  runGit(path.join(lm, "desk"), ["push", "-q", "origin", "HEAD:refs/heads/main"])
  const unobsCli = makeMockCli({ host: "copilot", workerBehavior: "solve", observerBehavior: "unobserved" })
  const logMissRes = await runLaunch({ workspace: logMissWs, host: "copilot", now: NOW, env: cleanEnv({ DESK_COPILOT_CLI: unobsCli }) })
  assert.equal(logMissRes.ok, false)
  assert.match(logMissRes.status[0], /unobserved: TypeError handling/u)

  // Zero-argument default options object (with DESK_FACTORY_HEADLESS=1 in process.env momentarily to return fast without touching host).
  const prevHeadless = process.env.DESK_FACTORY_HEADLESS
  process.env.DESK_FACTORY_HEADLESS = "1"
  try {
    await assert.rejects(() => runLaunch(), hasCode("launch-nested-headless"))
  } finally {
    if (prevHeadless === undefined) delete process.env.DESK_FACTORY_HEADLESS
    else process.env.DESK_FACTORY_HEADLESS = prevHeadless
  }

  // Remaining branch checks: HOME/COPILOT_HOME omitted on workspace, missing copilot file (ENOENT catch in isExecutableFile),
  // non-string PATH, non-JS claude binary through resolveLaunch + probeSpawn, submodule tree entry (160000),
  // null verify status without error, runGit undefined stderr, and empty commit diff -> "(none)".
  const fallbackWs = scratch("launch-fallback-env-")
  const fbRes = await runLaunch({ workspace: fallbackWs, host: "copilot", now: NOW, env: cleanEnv({ HOME: "", COPILOT_HOME: "", DESK_COPILOT_CLI: copCli }) })
  assert.equal(fbRes.ok, true)

  const emptyBin = scratch("launch-emptybin-")
  await assert.rejects(() => runLaunch({ host: "copilot", env: cleanEnv({ PATH: emptyBin }), spawnSyncImpl: realGitSpawn }), hasCode("launch-host-unavailable"))
  await assert.rejects(() => runLaunch({ host: "copilot", env: cleanEnv({ PATH: undefined }), spawnSyncImpl: realGitSpawn }), hasCode("launch-host-unavailable"))

  // Non-script claude binary exercises resolveLaunch + direct probeSpawn path.
  const nativeClaude = await runLaunch({
    host: "claude",
    now: NOW,
    env: cleanEnv({ DESK_AGENT_CLI: "/fake/bin/claude" }),
    exists: (p) => p === "/fake/bin/claude",
    spawnAsyncImpl: (_cmd, args) => {
      const child = new EventEmitter()
      child.stdout = new EventEmitter()
      child.stderr = new EventEmitter()
      child.kill = () => {}
      queueMicrotask(() => {
        if (args[0] === "auth") {
          child.stdout.emit("data", Buffer.from(JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", subscriptionType: "pro" })))
        }
        child.emit("close", args[0] === "auth" ? 0 : 1)
      })
      return child
    },
  })
  assert.equal(nativeClaude.ok, false)

  // Submodule entry (mode 160000) and pre-existing symlink (mode 120000) in an open target tree hold fail-closed BEFORE leasing or spawning a worker.
  const submodRes = await runLaunch({
    host: "copilot",
    now: NOW,
    env,
    spawnSyncImpl: (cmd, args, opts) => {
      const r = spawnSync(cmd, args, opts)
      if (cmd === "git" && args.includes("ls-tree")) {
        return { ...r, stdout: `${r.stdout}160000 commit ${"a".repeat(40)}\tvendor/sub\0` }
      }
      return r
    },
  })
  assert.equal(submodRes.ok, false)
  assert.equal(submodRes.action, "held_unauditable_effect")
  assert.equal(submodRes.holdReason, "submodule_not_allowed:vendor/sub")
  assert.equal(submodRes.workerSpawned, false)
  assert.equal(submodRes.observerSpawned, false)

  const preSymRes = await runLaunch({
    host: "copilot",
    now: NOW,
    env,
    spawnSyncImpl: (cmd, args, opts) => {
      const r = spawnSync(cmd, args, opts)
      if (cmd === "git" && args.includes("ls-tree")) {
        return { ...r, stdout: `${r.stdout}120000 blob ${"b".repeat(40)}\tevil-link\0` }
      }
      return r
    },
  })
  assert.equal(preSymRes.ok, false)
  assert.equal(preSymRes.action, "held_unauditable_effect")
  assert.equal(preSymRes.holdReason, "symlink_not_allowed:evil-link")
  assert.equal(preSymRes.workerSpawned, false)
  assert.equal(preSymRes.observerSpawned, false)

  // Unsafe tree path in ls-tree (backslash or dot-segment) holds fail-closed.
  const badTreePathRes = await runLaunch({
    host: "copilot",
    now: NOW,
    env,
    spawnSyncImpl: (cmd, args, opts) => {
      const r = spawnSync(cmd, args, opts)
      if (cmd === "git" && args.includes("ls-tree")) {
        return { ...r, stdout: `${r.stdout}100644 blob ${"c".repeat(40)}\tbad\\path.txt\0` }
      }
      return r
    },
  })
  assert.equal(badTreePathRes.ok, false)
  assert.equal(badTreePathRes.holdReason, "unsafe_tree_path:bad\\path.txt")

  // Verify spawn returning status: null without error hits verify_exited_error; runGit with undefined stderr hits fallback message.
  const nullStatus = await runLaunch({
    mission: verifyErrMission,
    host: "copilot",
    now: NOW,
    env,
    spawnSyncImpl: (cmd, args, opts) => (cmd === "nonexistent-verify-cmd-2754" ? { status: null, error: null, stdout: "", stderr: "" } : spawnSync(cmd, args, opts)),
  })
  assert.match(nullStatus.holdReason, /verify_exited_error/u)
  await assert.rejects(() => runLaunch({
    host: "copilot",
    env,
    spawnSyncImpl: (cmd, args, opts) => (cmd === "git" && args.includes("init") ? { status: 1, stdout: undefined, stderr: undefined, error: new Error("git-err") } : spawnSync(cmd, args, opts)),
  }), hasCode("launch-git-failed"))

  // Offsite empty commit on top of a passing commit hits changedFiles === "" -> "(none)" in runBlindObserver,
  // plus unquoted Date timestamps in frontmatter, validator replacement, and honest desk.git push failure on offsite persist!
  const emptyWs = scratch("launch-empty-offsite-")
  const emptyDone = await runLaunch({ workspace: emptyWs, host: "copilot", now: NOW, env })
  assert.equal(emptyDone.ok, true)
  const emptyEdit = scratch("launch-empty-edit-")
  runGit(emptyEdit, ["clone", "-q", path.join(emptyWs, "repo.git"), "repo"])
  const empRepo = path.join(emptyEdit, "repo")
  runGit(empRepo, ["config", "user.name", "E"])
  runGit(empRepo, ["config", "user.email", "e@example.invalid"])
  runGit(empRepo, ["commit", "-q", "--allow-empty", "-m", "Empty follow-up"])
  const empSha = runGit(empRepo, ["rev-parse", "HEAD"])
  runGit(empRepo, ["push", "-q", "origin", "HEAD:refs/heads/main"])
  runGit(emptyEdit, ["clone", "-q", path.join(emptyWs, "desk.git"), "desk"])
  const empDesk = path.join(emptyEdit, "desk")
  runGit(empDesk, ["config", "user.name", "E"])
  runGit(empDesk, ["config", "user.email", "e@example.invalid"])
  writeFileSync(
    path.join(empDesk, "synthetic", "ledger-summary", "task.md"),
    `---\nschema_version: 1\ntitle: "T"\nstatus: done\ncreated: 2026-12-16T00:00:00Z\ntrack: synthetic\nvalidator: "custom"\nevidence:\n  kind: commit\n  ref: "${empSha}"\n  recorded_at: 2026-12-16T00:05:00Z\n---\n\nDone.\n`,
    "utf8",
  )
  writeFileSync(path.join(empDesk, "synthetic", "ledger-summary", "log.md"), "# Log\n\n", "utf8")
  runGit(empDesk, ["add", "-A"])
  runGit(empDesk, ["commit", "-q", "-m", "Offsite empty commit"])
  runGit(empDesk, ["push", "-q", "origin", "HEAD:refs/heads/main"])

  // First simulate desk.git push rejection when persisting offsite observer verdict -> MUST hold fail-closed (exit 1, progress 0, outcomesVerified false)!
  const offPersistFail = await runLaunch({
    workspace: emptyWs,
    host: "copilot",
    now: NOW + 1000,
    env,
    spawnSyncImpl: (cmd, args, opts) => {
      if (cmd === "git" && args.includes("push") && args.includes("HEAD:refs/heads/main") && String(args[1] ?? "").endsWith("desk-authority")) {
        return { status: 1, stdout: "", stderr: "rejected" }
      }
      return spawnSync(cmd, args, opts)
    },
  })
  assert.equal(offPersistFail.ok, false)
  assert.equal(offPersistFail.action, "held_observer_publish_failed")
  assert.equal(offPersistFail.holdReason, "offsite_observer_publish_failed:desk_push_conflict")
  assert.equal(offPersistFail.verification.persistedObserverRecord, false)
  assert.equal(offPersistFail.verification.outcomesVerified, false)
  assert.equal(offPersistFail.progress.count, 0)
  assert.equal(offPersistFail.desk.published, false)
  assert.equal(offPersistFail.desk.cardStatus, "done")
  assert.equal(offPersistFail.target.unchanged, true)

  // Second run succeeds and replaces validator: "custom" with validator: "desk:observer"!
  const offPersistOk = await runLaunch({ workspace: emptyWs, host: "copilot", now: NOW + 2000, env })
  assert.equal(offPersistOk.ok, true)
  assert.equal(offPersistOk.action, "resumed_verified")
  assert.equal(offPersistOk.verification.persistedObserverRecord, true)
  assert.equal(offPersistOk.verification.outcomesVerified, true)
  assert.equal(offPersistOk.desk.published, true)
  assert.equal(offPersistOk.desk.cardStatus, "done")
  assert.equal(offPersistOk.target.unchanged, true)
  assert.equal(offPersistOk.progress.count, 1)
})

test("verify.files refuses overlap or host-filesystem aliasing with expected deliverables, worker-changed files, existing repo files, and symlinks", async () => {
  const mBase = defaultLaunchMission()

  // 1. Worker-changed implementation file NOT in verify.expectedFiles overlapping verify.files (case-variant) fails closed!
  const helperWorkerCli = makeMockCli({ host: "copilot", workerBehavior: "solve_with_helper", observerBehavior: "always_verify" })
  const changedOverlapMission = {
    ...mBase,
    verify: {
      ...mBase.verify,
      files: { ...mBase.verify.files, "src/Helper.js": "export const ok = false\n" },
    },
  }
  const changedOverlapRes = await runLaunch({
    mission: changedOverlapMission,
    host: "copilot",
    now: NOW,
    env: cleanEnv({ DESK_COPILOT_CLI: helperWorkerCli }),
  })
  assert.equal(changedOverlapRes.ok, false)
  assert.equal(changedOverlapRes.action, "rejected_verification")
  assert.equal(changedOverlapRes.holdReason, "deterministic_check_failed:verify_fixture_overlaps_changed:src/Helper.js")
  assert.equal(changedOverlapRes.target.published, false)
  assert.equal(changedOverlapRes.verification.outcomesVerified, false)
  assert.equal(changedOverlapRes.progress.count, 0)

  // Same worker (creating src/helper.js and deleting README.md) succeeds cleanly when verify.files does NOT overlap!
  const helperOkRes = await runLaunch({
    mission: mBase,
    host: "copilot",
    now: NOW,
    env: cleanEnv({ DESK_COPILOT_CLI: helperWorkerCli }),
  })
  assert.equal(helperOkRes.ok, true)
  assert.equal(helperOkRes.action, "executed_verified")

  // 2. Worker committing a symlink at a verify.files path pointing to a deliverable fails closed!
  const verifySymlinkCli = makeMockCli({ host: "copilot", workerBehavior: "commit_verify_symlink" })
  const symRes = await runLaunch({
    host: "copilot",
    now: NOW,
    env: cleanEnv({ DESK_COPILOT_CLI: verifySymlinkCli }),
  })
  assert.equal(symRes.ok, false)
  assert.equal(symRes.action, "rejected_verification")
  assert.equal(symRes.holdReason, "symlink_not_allowed:__desk_verify__/ledger.verify.test.mjs")
  assert.equal(symRes.target.published, false)
  assert.equal(symRes.verification.outcomesVerified, false)
  assert.equal(symRes.progress.count, 0)

  // 3. Preflight runtime refusal when mission omits seed against an existing --repo whose file aliases verify.files!
  const seededWs = scratch("launch-existing-overlap-")
  const copCli = makeMockCli({ host: "copilot" })
  const env = cleanEnv({ DESK_COPILOT_CLI: copCli })
  const seeded = await runLaunch({ workspace: seededWs, host: "copilot", now: NOW, env })
  assert.equal(seeded.ok, true)
  const noSeedOverlap = {
    card: mBase.card,
    title: mBase.title,
    brief: mBase.brief,
    branch: mBase.branch,
    verify: {
      command: mBase.verify.command,
      expectedFiles: ["src/ledger.js"],
      files: { ...mBase.verify.files, "readme.md": "# forged\n" },
    },
  }
  const preflightOverlap = await runLaunch({
    desk: path.join(seededWs, "desk.git"),
    repo: path.join(seededWs, "repo.git"),
    mission: noSeedOverlap,
    host: "copilot",
    now: NOW + 1000,
    env,
  })
  assert.equal(preflightOverlap.ok, false)
  assert.equal(preflightOverlap.action, "held_unauditable_effect")
  assert.equal(preflightOverlap.holdReason, "verify_fixture_overlaps_repo_file:readme.md")
  assert.equal(preflightOverlap.workerSpawned, false)
  assert.equal(preflightOverlap.observerSpawned, false)
  assert.equal(preflightOverlap.progress.count, 0)

  // 4. Direct overlayVerifyFiles unit proofs: expected/changed/repo overlap, parent symlink, target symlink, non-dir parent conflict, inode/hardlink alias, existing host file alias, and clean write.
  const ovRoot = scratch("launch-overlay-unit-")
  const makeFixtureDir = (name) => {
    const d = path.join(ovRoot, name)
    mkdirSync(path.join(d, "src"), { recursive: true })
    writeFileSync(path.join(d, "src", "ledger.js"), "export const original = 1\n", "utf8")
    return d
  }

  const d0 = makeFixtureDir("clean")
  assert.equal(overlayVerifyFiles({ verifyDir: d0, verifyFiles: { "checks/ok.mjs": "export const ok = 1\n" } }).ok, true)
  assert.equal(overlayVerifyFiles({ verifyDir: d0, verifyFiles: { "src/Ledger.js": "evil" }, expectedFiles: ["src/ledger.js"] }).reason, "verify_fixture_overlaps_expected:src/Ledger.js")
  assert.equal(overlayVerifyFiles({ verifyDir: d0, verifyFiles: { "src/Helper.js": "evil" }, changedFiles: ["src/helper.js"] }).reason, "verify_fixture_overlaps_changed:src/Helper.js")
  assert.equal(overlayVerifyFiles({ verifyDir: d0, verifyFiles: { "README.md": "evil" }, exportedFiles: ["readme.md"] }).reason, "verify_fixture_overlaps_repo_file:README.md")

  // Parent directory symlink pointing into src/ deliverable directory:
  const dParentSym = makeFixtureDir("parent-sym")
  symlinkSync(path.join(dParentSym, "src"), path.join(dParentSym, "__desk_verify__"), process.platform === "win32" ? "junction" : undefined)
  const parentSymRes = overlayVerifyFiles({
    verifyDir: dParentSym,
    verifyFiles: { "__desk_verify__/ledger.js": "forged" },
    expectedFiles: ["src/ledger.js"],
  })
  assert.equal(parentSymRes.ok, false)
  assert.equal(parentSymRes.reason, "verify_fixture_symlink_alias:__desk_verify__/ledger.js")
  assert.equal(readFileSync(path.join(dParentSym, "src", "ledger.js"), "utf8"), "export const original = 1\n")

  // Final target path symlink pointing to deliverable (file symlink on POSIX, directory junction on win32):
  const dTargetSym = makeFixtureDir("target-sym")
  mkdirSync(path.join(dTargetSym, "__desk_verify__"), { recursive: true })
  if (process.platform === "win32") {
    symlinkSync(path.join(dTargetSym, "src"), path.join(dTargetSym, "__desk_verify__", "check.mjs"), "junction")
  } else {
    symlinkSync("../src/ledger.js", path.join(dTargetSym, "__desk_verify__", "check.mjs"))
  }
  const targetSymRes = overlayVerifyFiles({
    verifyDir: dTargetSym,
    verifyFiles: { "__desk_verify__/check.mjs": "forged" },
    expectedFiles: ["src/ledger.js"],
  })
  assert.equal(targetSymRes.ok, false)
  assert.equal(targetSymRes.reason, "verify_fixture_symlink_alias:__desk_verify__/check.mjs")
  assert.equal(readFileSync(path.join(dTargetSym, "src", "ledger.js"), "utf8"), "export const original = 1\n")

  // Non-directory parent conflict:
  const dFileParent = makeFixtureDir("file-parent")
  writeFileSync(path.join(dFileParent, "__desk_verify__"), "not-a-dir", "utf8")
  const fileParentRes = overlayVerifyFiles({
    verifyDir: dFileParent,
    verifyFiles: { "__desk_verify__/check.mjs": "forged" },
    expectedFiles: ["src/ledger.js"],
  })
  assert.equal(fileParentRes.ok, false)
  assert.equal(fileParentRes.reason, "verify_fixture_path_conflict:__desk_verify__/check.mjs")

  // Hardlink inode alias to deliverable:
  const dInode = makeFixtureDir("inode-alias")
  mkdirSync(path.join(dInode, "__desk_verify__"), { recursive: true })
  linkSync(path.join(dInode, "src", "ledger.js"), path.join(dInode, "__desk_verify__", "alias.mjs"))
  const inodeRes = overlayVerifyFiles({
    verifyDir: dInode,
    verifyFiles: { "__desk_verify__/alias.mjs": "forged" },
    expectedFiles: ["src/ledger.js"],
  })
  assert.equal(inodeRes.ok, false)
  assert.equal(inodeRes.reason, "verify_fixture_aliases_deliverable:__desk_verify__/alias.mjs")
  assert.equal(readFileSync(path.join(dInode, "src", "ledger.js"), "utf8"), "export const original = 1\n")

  // Pre-existing host-FS aliased file at target (unrelated inode):
  const dExisting = makeFixtureDir("host-existing")
  mkdirSync(path.join(dExisting, "__desk_verify__"), { recursive: true })
  writeFileSync(path.join(dExisting, "__desk_verify__", "other.mjs"), "keep", "utf8")
  const existingRes = overlayVerifyFiles({
    verifyDir: dExisting,
    verifyFiles: { "__desk_verify__/other.mjs": "forged" },
    expectedFiles: ["src/ledger.js"],
  })
  assert.equal(existingRes.ok, false)
  assert.equal(existingRes.reason, "verify_fixture_host_alias:__desk_verify__/other.mjs")
  assert.equal(readFileSync(path.join(dExisting, "__desk_verify__", "other.mjs"), "utf8"), "keep")
})

test("overlayVerifyFiles compares exact 64-bit file ids above 2^53 instead of lossy Numbers", (t) => {
  // Windows NTFS file ids exceed 2^53 (measured at 10414574139658612 on Windows CI), where
  // adjacent files round to the same Number; exact BigInt stats keep distinct files distinct
  // while still catching hardlink aliases above 2^53.
  const DELIVERABLE_FILE_ID = 10414574139658612n
  const NEIGHBOR_FILE_ID = 10414574139658613n
  assert.equal(Number(DELIVERABLE_FILE_ID), Number(NEIGHBOR_FILE_ID))

  const dir = scratch("launch-overlay-bigint-")
  const deliverable = path.join(dir, "src", "ledger.js")
  const unrelated = path.join(dir, "__desk_verify__", "other.mjs")
  const alias = path.join(dir, "__desk_verify__", "alias.mjs")
  mkdirSync(path.dirname(deliverable), { recursive: true })
  mkdirSync(path.dirname(unrelated), { recursive: true })
  writeFileSync(deliverable, "export const original = 1\n", "utf8")
  writeFileSync(unrelated, "keep", "utf8")
  writeFileSync(alias, "export const original = 1\n", "utf8")

  const realLstat = fs.lstatSync
  const ids = new Map([
    [path.resolve(deliverable), DELIVERABLE_FILE_ID],
    [path.resolve(unrelated), NEIGHBOR_FILE_ID],
    [path.resolve(alias), DELIVERABLE_FILE_ID],
  ])
  let mappedCalls = 0
  t.mock.method(fs, "lstatSync", (target, options) => {
    const stat = realLstat(target, options)
    const mapped = ids.get(path.resolve(String(target)))
    if (mapped === undefined) return stat
    mappedCalls += 1
    const exact = options?.bigint === true
    return {
      dev: exact ? 5n : 5,
      ino: exact ? mapped : Number(mapped),
      isFile: () => stat.isFile(),
      isDirectory: () => stat.isDirectory(),
      isSymbolicLink: () => stat.isSymbolicLink(),
    }
  })

  const unrelatedRes = overlayVerifyFiles({
    verifyDir: dir,
    verifyFiles: { "__desk_verify__/other.mjs": "forged" },
    expectedFiles: ["src/ledger.js"],
  })
  assert.equal(unrelatedRes.ok, false)
  assert.equal(unrelatedRes.reason, "verify_fixture_host_alias:__desk_verify__/other.mjs")
  assert.equal(readFileSync(unrelated, "utf8"), "keep")

  const aliasRes = overlayVerifyFiles({
    verifyDir: dir,
    verifyFiles: { "__desk_verify__/alias.mjs": "forged" },
    expectedFiles: ["src/ledger.js"],
  })
  assert.equal(aliasRes.ok, false)
  assert.equal(aliasRes.reason, "verify_fixture_aliases_deliverable:__desk_verify__/alias.mjs")
  assert.equal(readFileSync(deliverable, "utf8"), "export const original = 1\n")
  assert.equal(mappedCalls, 4)
})

test("reproduces cold-consumer blockers: dependency-free cold resume, non-ASCII paths, workspace child repo boundaries, honest blocked-publish audit, baseline calibration, offsite persistence, and temp-dir cleanup", async () => {
  // 1. Dependency-free archive (ZERO node_modules) happy path + cold resume reading nested evidence.ref + wrong-output control!
  const archiveRoot = scratch("launch-no-nm-")
  const barePlugin = path.join(archiveRoot, "plugins", "desk")
  cpSync(pluginRoot, barePlugin, {
    recursive: true,
    filter: (src) => !src.split(path.sep).includes("node_modules") && !src.includes(path.join("artifacts", "runtime-deps")),
  })
  const bareDrains = path.join(barePlugin, "mcp", "scripts", "drains.js")
  const noNmWs = scratch("launch-no-nm-ws-")
  const noNmHome = scratch("launch-no-nm-home-")
  const copCli = makeMockCli({ host: "copilot" })
  const bareEnv = {
    PATH: process.env.PATH,
    HOME: noNmHome,
    USERPROFILE: noNmHome,
    XDG_STATE_HOME: path.join(noNmHome, ".local", "state"),
    COPILOT_HOME: path.join(noNmHome, ".copilot"),
    DESK_COPILOT_CLI: copCli,
    ...(process.platform === "win32" ? { SystemRoot: process.env.SystemRoot, COMSPEC: process.env.COMSPEC, PATHEXT: process.env.PATHEXT } : {}),
  }
  const runBare = (args, extraEnv = {}) => spawnSync(process.execPath, [bareDrains, ...args], {
    cwd: archiveRoot,
    encoding: "utf8",
    windowsHide: true,
    env: { ...bareEnv, ...extraEnv },
  })
  const bareFirst = runBare(["launch", "--workspace", noNmWs, "--host", "copilot"])
  assert.equal(bareFirst.status, 0, bareFirst.stderr || bareFirst.stdout)
  assert.equal(JSON.parse(bareFirst.stdout).action, "executed_verified")

  const bareResume = runBare(["launch", "--desk", path.join(noNmWs, "desk.git"), "--repo", path.join(noNmWs, "repo.git"), "--host", "copilot"])
  assert.equal(bareResume.status, 0, bareResume.stderr || bareResume.stdout)
  const bareResumeJson = JSON.parse(bareResume.stdout)
  assert.equal(bareResumeJson.ok, true)
  assert.equal(bareResumeJson.action, "resumed_verified")
  assert.equal(bareResumeJson.workerSpawned, false)
  assert.equal(bareResumeJson.observerSpawned, false)

  const wrongCli = makeMockCli({ host: "copilot", workerBehavior: "wrong_output", observerBehavior: "always_verify" })
  const bareWrong = runBare(["launch", "--host", "copilot"], { DESK_COPILOT_CLI: wrongCli })
  assert.equal(bareWrong.status, 1)
  const bareWrongJson = JSON.parse(bareWrong.stdout)
  assert.equal(bareWrongJson.ok, false)
  assert.equal(bareWrongJson.observerSpawned, false)
  assert.equal(bareWrongJson.progress.count, 0)

  // 2. Non-ASCII / accented deliverable path end-to-end (creation when initially missing, exact bytes, wrong-output rejection, cold resume, and NFC/NFD alias refusal).
  const accentedPath = "roster/équipe-café.csv"
  const accentedMission = {
    card: "ops/shift-roster",
    title: "Generate accented eight-slot shift roster CSV",
    branch: "main",
    brief: `Create ${accentedPath} with header "slot,staff" and valid non-empty rows.`,
    seed: {
      files: {
        "README.md": "# Shift Roster\n",
      },
    },
    verify: {
      command: ["node", "--test", "__desk_verify__/roster.verify.test.mjs"],
      expectedFiles: [accentedPath],
      files: {
        "__desk_verify__/roster.verify.test.mjs": [
          "import { test } from \"node:test\"",
          "import { strict as assert } from \"node:assert\"",
          "import { readFileSync } from \"node:fs\"",
          `test("validates exact accented CSV deliverable", () => {`,
          `  const raw = readFileSync(${JSON.stringify(accentedPath)}, "utf8").trim()`,
          `  assert.equal(raw, "slot,staff\\n1,Ada\\n2,Bo")`,
          "})",
          "",
        ].join("\n"),
      },
    },
  }
  const makeAccentedCli = (csvBody, { commitAliasCollision = false, wrongCasePath = false } = {}) => {
    const p = path.join(scratch("mock-accented-"), "cli.mjs")
    writeFileSync(p, `
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import * as path from "node:path"
const args = process.argv.slice(2)
const agent = args[args.indexOf("--agent") + 1]
const cwd = process.cwd()
const git = (a) => spawnSync("git", ["-C", cwd, ...a], { encoding: "utf8", windowsHide: true })
if (agent === "desk:worker") {
  const rel = ${JSON.stringify(wrongCasePath ? "roster/Équipe-café.csv" : accentedPath)}
  mkdirSync(path.join(cwd, path.dirname(rel)), { recursive: true })
  writeFileSync(path.join(cwd, rel), ${JSON.stringify(csvBody)}, "utf8")
  git(["add", "-A"])
  if (${JSON.stringify(commitAliasCollision)}) {
    const aliasPath = path.join(cwd, "roster", "Équipe-café.csv")
    if (!existsSync(aliasPath)) writeFileSync(aliasPath, ${JSON.stringify(csvBody)}, "utf8")
    const oid = spawnSync("git", ["-C", cwd, "hash-object", "-w", "--stdin"], { input: ${JSON.stringify(csvBody)}, encoding: "utf8", windowsHide: true }).stdout.trim()
    git(["-c", "core.precomposeUnicode=false", "update-index", "--add", "--cacheinfo", "100644," + oid + ",roster/Équipe-café.csv"])
    git(["-c", "core.precomposeUnicode=false", "commit", "-q", "-m", "Write colliding roster"])
  } else {
    git(["commit", "-q", "-m", "Write accented roster"])
  }
  process.stdout.write(JSON.stringify({ type: "assistant.message", data: { content: "done" } }) + "\\n")
} else {
  process.stdout.write(JSON.stringify({ type: "assistant.message", data: { content: JSON.stringify({ evidenceSupported: true, summary: "Accented CSV verified.", inspectedFiles: [${JSON.stringify(accentedPath)}], defects: [], unobserved: [] }) } }) + "\\n")
}
`, "utf8")
    return p
  }
  const accentedWs = scratch("launch-accented-ws-")
  const goodAccentedCli = makeAccentedCli("slot,staff\n1,Ada\n2,Bo\n")
  const accOk = await runLaunch({ workspace: accentedWs, mission: accentedMission, host: "copilot", now: NOW, env: cleanEnv({ DESK_COPILOT_CLI: goodAccentedCli }) })
  assert.equal(accOk.ok, true)
  assert.equal(accOk.action, "executed_verified")
  assert.ok(accOk.target.expectedFileHashes[accentedPath])

  const accResume = await runLaunch({ desk: path.join(accentedWs, "desk.git"), repo: path.join(accentedWs, "repo.git"), mission: accentedMission, host: "copilot", now: NOW + 1000, env: cleanEnv({ DESK_COPILOT_CLI: goodAccentedCli }) })
  assert.equal(accResume.ok, true)
  assert.equal(accResume.action, "resumed_verified")
  assert.equal(accResume.workerSpawned, false)

  // Invalid accented CSV output MUST be rejected (never miscredited) and skip observer!
  const badAccentedCli = makeAccentedCli("slot,staff\n1,INVALID\n")
  const accBad = await runLaunch({ mission: accentedMission, host: "copilot", now: NOW, env: cleanEnv({ DESK_COPILOT_CLI: badAccentedCli }) })
  assert.equal(accBad.ok, false)
  assert.equal(accBad.observerSpawned, false)
  assert.equal(accBad.progress.count, 0)

  // Wrong-case accented path MUST fail exact lossless path identity (even on case-insensitive macOS/Windows)!
  const wrongCaseAccentedCli = makeAccentedCli("slot,staff\n1,Ada\n2,Bo\n", { wrongCasePath: true })
  const accWrongCase = await runLaunch({ mission: accentedMission, host: "copilot", now: NOW, env: cleanEnv({ DESK_COPILOT_CLI: wrongCaseAccentedCli }) })
  assert.equal(accWrongCase.ok, false)
  assert.match(accWrongCase.holdReason, /missing_expected_file:/u)

  // Committed case-alias collision AND NFC+NFD alias collision in same tree MUST be rejected fail-closed!
  const aliasCollisionCli = makeAccentedCli("slot,staff\n1,Ada\n2,Bo\n", { commitAliasCollision: true })
  const accCollision = await runLaunch({ mission: accentedMission, host: "copilot", now: NOW, env: cleanEnv({ DESK_COPILOT_CLI: aliasCollisionCli }) })
  assert.equal(accCollision.ok, false)
  assert.match(accCollision.holdReason, /tree_path_alias_collision:/u)

  const nfdCollision = await runLaunch({
    mission: accentedMission,
    host: "copilot",
    now: NOW,
    env: cleanEnv({ DESK_COPILOT_CLI: goodAccentedCli }),
    spawnSyncImpl: (cmd, args, opts) => {
      const r = spawnSync(cmd, args, opts)
      if (cmd === "git" && args.includes("ls-tree")) {
        return { ...r, stdout: `${r.stdout}100644 blob ${"d".repeat(40)}\troster/caf\u00e9.csv\u0000100644 blob ${"e".repeat(40)}\troster/cafe\u0301.csv\u0000` }
      }
      return r
    },
  })
  assert.equal(nfdCollision.ok, false)
  assert.equal(nfdCollision.holdReason, "tree_path_alias_collision:roster/cafe\u0301.csv")

  // parseObserverReport resolves NFD citation to exact NFC committed path unambiguously.
  const nfdParsed = parseObserverReport(
    JSON.stringify({ evidenceSupported: true, summary: "ok", inspectedFiles: ["roster/e\u0301quipe-cafe\u0301.csv"], defects: [], unobserved: [] }),
    [accentedPath],
  )
  assert.equal(nfdParsed.valid, true)
  assert.deepEqual(nfdParsed.report.inspectedFiles, [accentedPath])

  // Direct overlayVerifyFiles coverage when exportedBlobs is omitted and expected/changed files are absent.
  const missDir = scratch("launch-ov-miss-")
  assert.equal(overlayVerifyFiles({ verifyDir: missDir, verifyFiles: {}, expectedFiles: ["missing.csv"] }).reason, "missing_expected_file:missing.csv")
  assert.equal(overlayVerifyFiles({ verifyDir: missDir, verifyFiles: {}, expectedFiles: ["missing.csv"], changedFiles: ["deleted.csv"], requireExpectedFiles: false }).ok, true)

  // 3. True baseline calibration even when expected output file is initially missing: vacuous verify.command exiting 0 MUST be rejected!
  const vacuousMission = {
    ...accentedMission,
    verify: {
      command: ["node", "-e", "process.exit(0)"],
      expectedFiles: [accentedPath],
      files: {},
    },
  }
  const vacRes = await runLaunch({ mission: vacuousMission, host: "copilot", now: NOW, env: cleanEnv({ DESK_COPILOT_CLI: goodAccentedCli }) })
  assert.equal(vacRes.ok, false)
  assert.equal(vacRes.action, "held_unauditable_effect")
  assert.equal(vacRes.holdReason, "unrecorded_passing_effect_or_uncalibrated_check")
  assert.equal(vacRes.workerSpawned, false)

  // 4. Existing --workspace child repos validated against the same boundaries as --desk/--repo (symlinks, non-bare, non-local remote, extra files, protected defaults even when env overrides set).
  const badWsRoot = scratch("launch-bad-ws-children-")
  const fakeRealDesk = path.join(badWsRoot, "protected-desk")
  mkdirSync(fakeRealDesk, { recursive: true })
  const symWs = path.join(badWsRoot, "sym-ws")
  mkdirSync(symWs, { recursive: true })
  runGit(symWs, ["init", "-q", "--bare", "-b", "main", "repo.git"])
  symlinkSync(fakeRealDesk, path.join(symWs, "desk.git"), process.platform === "win32" ? "junction" : undefined)
  await assert.rejects(() => runLaunch({ workspace: symWs, env: cleanEnv({ DESK: fakeRealDesk }) }), hasCode("launch-workspace-unsafe"))

  // Repositories that hold no commits yet cannot be launched from.
  const emptyWs = path.join(badWsRoot, "empty-ws")
  mkdirSync(emptyWs, { recursive: true })
  runGit(emptyWs, ["init", "-q", "--bare", "-b", "main", "desk.git"])
  runGit(emptyWs, ["init", "-q", "--bare", "-b", "main", "repo.git"])
  await assert.rejects(() => runLaunch({ workspace: emptyWs, host: "copilot", now: NOW, env: cleanEnv({ DESK_COPILOT_CLI: copCli }) }), hasCode("launch-git-failed"))

  const nonBareWs = path.join(badWsRoot, "nonbare-ws")
  mkdirSync(path.join(nonBareWs, "desk.git"), { recursive: true })
  mkdirSync(path.join(nonBareWs, "repo.git"), { recursive: true })
  await assert.rejects(() => runLaunch({ workspace: nonBareWs, env: cleanEnv() }), hasCode("launch-workspace-unsafe"))

  // Newly created --workspace path is cleaned up on seed failure (no leftover empty folder).
  const newFailWs = path.join(badWsRoot, "brand-new-fail-ws")
  await assert.rejects(() => runLaunch({
    workspace: newFailWs,
    mission: { card: "t/s", title: "T", brief: "B", verify: { command: ["node", "-v"] } },
    env: cleanEnv(),
  }), hasCode("launch-mission-invalid"))
  assert.equal(existsSync(newFailWs), false)

  // Default ~/.copilot and ~/.claude stay protected EVEN WHEN COPILOT_HOME and CLAUDE_CONFIG_DIR point elsewhere!
  const dualHome = path.join(badWsRoot, "dual-home")
  mkdirSync(path.join(dualHome, ".copilot", "session-state"), { recursive: true })
  mkdirSync(path.join(dualHome, ".claude"), { recursive: true })
  const altEnv = cleanEnv({ HOME: dualHome, COPILOT_HOME: path.join(badWsRoot, "alt-copilot"), CLAUDE_CONFIG_DIR: path.join(badWsRoot, "alt-claude") })
  await assert.rejects(() => runLaunch({ workspace: path.join(dualHome, ".copilot", "session-state"), env: altEnv }), hasCode("launch-workspace-unsafe"))
  await assert.rejects(() => runLaunch({ workspace: path.join(dualHome, ".claude"), env: altEnv }), hasCode("launch-workspace-unsafe"))

  // 5. Failed desk.git push on rejection MUST NOT claim blocked was published, and MUST audit both shared stores!
  const failDeskPushRes = await runLaunch({
    host: "copilot",
    now: NOW,
    env: cleanEnv({ DESK_COPILOT_CLI: wrongCli }),
    spawnSyncImpl: (cmd, args, opts) => {
      if (cmd === "git" && args.includes("push") && args.includes("HEAD:refs/heads/main") && String(args[1] ?? "").endsWith("desk-authority")) {
        return { status: 1, stdout: "", stderr: "! [rejected] non-fast-forward" }
      }
      return spawnSync(cmd, args, opts)
    },
  })
  assert.equal(failDeskPushRes.ok, false)
  assert.equal(failDeskPushRes.action, "held_unauditable_effect")
  assert.match(failDeskPushRes.holdReason, /desk_blocked_publish_failed:/u)
  assert.equal(failDeskPushRes.desk.published, false)
  assert.equal(failDeskPushRes.desk.cardStatus, "processing")
  assert.equal(failDeskPushRes.target.unchanged, true)
  assert.doesNotMatch(failDeskPushRes.status[0], /marked blocked/u)

  // Audit also handles unreadable/corrupt live task.md and missing target branch on rejection honestly!
  const corruptAuditRes = await runLaunch({
    host: "copilot",
    now: NOW,
    env: cleanEnv({ DESK_COPILOT_CLI: wrongCli }),
    spawnSyncImpl: (cmd, args, opts) => {
      if (cmd === "git" && args.includes("show") && args.some((a) => String(a).endsWith(":synthetic/ledger-summary/task.md"))) {
        return { status: 0, stdout: "---\n: [broken\n---\n", stderr: "" }
      }
      if (cmd === "git" && args.includes("ls-remote") && args.at(-1) === "refs/heads/main" && String(args.at(-2)).endsWith("repo.git")) {
        return { status: 1, stdout: "", stderr: "" }
      }
      return spawnSync(cmd, args, opts)
    },
  })
  assert.equal(corruptAuditRes.ok, false)
  assert.equal(corruptAuditRes.action, "held_unauditable_effect")
  assert.equal(corruptAuditRes.desk.published, false)
  assert.equal(corruptAuditRes.desk.publishError, "status_not_blocked")
  assert.equal(corruptAuditRes.desk.cardStatus, null)
  assert.equal(corruptAuditRes.target.headCommit, null)
  assert.equal(corruptAuditRes.target.unchanged, false)

  // Audit also handles desk.git show failure (status !== 0) cleanly -> status_not_blocked.
  const showFailAuditRes = await runLaunch({
    host: "copilot",
    now: NOW,
    env: cleanEnv({ DESK_COPILOT_CLI: wrongCli }),
    spawnSyncImpl: (cmd, args, opts) => {
      if (cmd === "git" && args.includes("show") && args.some((a) => String(a).startsWith("refs/remotes/origin/main:"))) {
        return { status: 1, stdout: "", stderr: "missing" }
      }
      if (cmd === "git" && args.at(-1) === "refs/remotes/origin/main") {
        return { status: 1, stdout: "", stderr: "" }
      }
      return spawnSync(cmd, args, opts)
    },
  })
  assert.equal(showFailAuditRes.ok, false)
  assert.equal(showFailAuditRes.action, "held_unauditable_effect")
  assert.match(showFailAuditRes.holdReason, /desk_blocked_publish_failed:status_not_blocked/u)
  assert.equal(showFailAuditRes.desk.headCommit, null)
  assert.equal(showFailAuditRes.desk.cardStatus, null)

  // Audit also handles a valid task.md missing its status field cleanly -> status_not_blocked.
  const emptyStatusAudit = await runLaunch({
    host: "copilot",
    now: NOW,
    env: cleanEnv({ DESK_COPILOT_CLI: wrongCli }),
    spawnSyncImpl: (cmd, args, opts) => {
      if (cmd === "git" && args.includes("show") && args.some((a) => String(a).endsWith(":synthetic/ledger-summary/task.md"))) {
        return { status: 0, stdout: "---\ntitle: \"x\"\n---\n", stderr: "" }
      }
      return spawnSync(cmd, args, opts)
    },
  })
  assert.equal(emptyStatusAudit.ok, false)
  assert.equal(emptyStatusAudit.desk.cardStatus, null)

  // 6. Verified offsite blind observer verdict persists to desk.git so subsequent cold resume reuses it (observerSpawned: false)!
  const offWs = scratch("launch-offsite-persist-")
  const offFirst = await runLaunch({ workspace: offWs, host: "copilot", now: NOW, env: cleanEnv({ DESK_COPILOT_CLI: copCli }) })
  assert.equal(offFirst.ok, true)
  const offEdit = scratch("launch-offsite-edit-")
  runGit(offEdit, ["clone", "-q", path.join(offWs, "desk.git"), "desk"])
  const offDesk = path.join(offEdit, "desk")
  runGit(offDesk, ["config", "user.name", "Off"])
  runGit(offDesk, ["config", "user.email", "off@example.invalid"])
  writeFileSync(path.join(offDesk, "synthetic", "ledger-summary", "log.md"), "# Offsite Log\n\n", "utf8")
  const offTaskPath = path.join(offDesk, "synthetic", "ledger-summary", "task.md")
  writeFileSync(offTaskPath, readFileSync(offTaskPath, "utf8").replace(/^validator:.*\n/mu, ""), "utf8")
  runGit(offDesk, ["add", "-A"])
  runGit(offDesk, ["commit", "-q", "-m", "Offsite done without observer"])
  runGit(offDesk, ["push", "-q", "origin", "HEAD:refs/heads/main"])

  const offObs1 = await runLaunch({ workspace: offWs, host: "copilot", now: NOW + 2000, env: cleanEnv({ DESK_COPILOT_CLI: copCli }) })
  assert.equal(offObs1.ok, true)
  assert.equal(offObs1.action, "resumed_verified")
  assert.equal(offObs1.workerSpawned, false)
  assert.equal(offObs1.observerSpawned, true)
  assert.equal(offObs1.verification.persistedObserverRecord, true)
  assert.equal(offObs1.desk.published, true)

  const offObs2 = await runLaunch({ workspace: offWs, host: "copilot", now: NOW + 3000, env: cleanEnv({ DESK_COPILOT_CLI: copCli }) })
  assert.equal(offObs2.ok, true)
  assert.equal(offObs2.action, "resumed_verified")
  assert.equal(offObs2.workerSpawned, false)
  assert.equal(offObs2.observerSpawned, false)
  assert.equal(offObs2.verification.reusedObserverRecord, true)

  // 7. Zero temp-dir leaks on seed/init failure (measured in an isolated tmpDir so parallel processes cannot race).
  const isolatedTmp = scratch("launch-leak-tmp-")
  await assert.rejects(() => runLaunch({
    host: "copilot",
    tmpDir: isolatedTmp,
    env: cleanEnv({ DESK_COPILOT_CLI: copCli }),
    spawnSyncImpl: (cmd, args, opts) => (cmd === "git" && args.includes("init") ? { status: 1, stdout: "", stderr: "fail-init" } : spawnSync(cmd, args, opts)),
  }), hasCode("launch-git-failed"))
  assert.deepEqual(readdirSync(isolatedTmp), [])
})

test("strict launch record validation rejects merge conflicts and trailing flow junk, and Step 4 offsite persistence holds fail-closed on authority change or push rejection", async () => {
  const copCli = makeMockCli({ host: "copilot" })
  const env = cleanEnv({ DESK_COPILOT_CLI: copCli })
  const ws = scratch("launch-strict-and-offsite-")
  const done = await runLaunch({ workspace: ws, host: "copilot", now: NOW, env })
  assert.equal(done.ok, true)
  const sha = done.target.headCommit

  const editDir = scratch("launch-strict-edit-")
  runGit(editDir, ["clone", "-q", path.join(ws, "desk.git"), "desk"])
  const deskDir = path.join(editDir, "desk")
  runGit(deskDir, ["config", "user.name", "Tester"])
  runGit(deskDir, ["config", "user.email", "tester@example.invalid"])
  const cardFile = path.join(deskDir, "synthetic", "ledger-summary", "task.md")
  const logFile = path.join(deskDir, "synthetic", "ledger-summary", "log.md")
  const pushDesk = (cardBody, logBody, msg) => {
    runGit(deskDir, ["fetch", "-q", "origin", "main"])
    runGit(deskDir, ["reset", "-q", "--hard", "origin/main"])
    writeFileSync(cardFile, cardBody, "utf8")
    if (logBody !== null) writeFileSync(logFile, logBody, "utf8")
    runGit(deskDir, ["add", "-A"])
    runGit(deskDir, ["commit", "-q", "-m", msg])
    runGit(deskDir, ["push", "-q", "origin", "HEAD:refs/heads/main"])
  }

  // 1. Merge-conflict markers in frontmatter, merge-conflict markers in body, malformed top-level line, and trailing junk after flow mapping ALL hold fail-closed as card_unreadable!
  const malformedCards = [
    `---\nschema_version: 1\ntitle: "T"\nstatus: done\n<<<<<<< HEAD\nevidence:\n  kind: commit\n  ref: "${sha}"\n=======\nstatus: blocked\n>>>>>>> other\n---\n\nDone.\n`,
    `---\nschema_version: 1\ntitle: "T"\nstatus: done\ntrack: synthetic\nvalidator: "desk:observer"\nevidence:\n  kind: commit\n  ref: "${sha}"\n---\n\n<<<<<<< HEAD\nDone.\n=======\nBlocked.\n>>>>>>> other\n`,
    `---\nschema_version: 1\nnot a key line\nstatus: done\ntrack: synthetic\nevidence:\n  kind: commit\n  ref: "${sha}"\n---\n\nDone.\n`,
    `---\nschema_version: 1\ntitle: "T"\nstatus: done\ntrack: synthetic\nevidence: { kind: commit, ref: "${sha}" } trailing-junk\n---\n\nDone.\n`,
  ]
  for (let i = 0; i < malformedCards.length; i += 1) {
    pushDesk(malformedCards[i], null, `Malformed card ${i}`)
    const res = await runLaunch({ workspace: ws, host: "copilot", now: NOW + 1000 + i, env })
    assert.equal(res.ok, false, `case ${i}`)
    assert.equal(res.action, "held_unauditable_effect")
    assert.equal(res.holdReason, "card_unreadable")
    assert.equal(res.workerSpawned, false)
    assert.equal(res.observerSpawned, false)
    assert.equal(res.progress.count, 0)
  }

  // 2. Step 4 offsite observer persistence: revoking card to blocked on desk.git WHILE blind observer runs MUST hold fail-closed!
  const validOffsiteDone = `---\nschema_version: 1\ntitle: "T"\nstatus: done\ntrack: synthetic\nevidence:\n  kind: commit\n  ref: "${sha}"\n  recorded_at: "2026-12-16T00:05:00Z"\n---\n\nDone.\n`
  const blockedCard = `---\nschema_version: 1\ntitle: "T"\nstatus: blocked\ntrack: synthetic\n---\n\nRevoked.\n`
  pushDesk(validOffsiteDone, "# Offsite log\n\n", "Reset to unverified offsite done")

  const makeMutatingObserverCli = (onObserver) => {
    const p = path.join(scratch("mock-offsite-race-"), "cli.mjs")
    writeFileSync(p, `
import { spawnSync } from "node:child_process"
import { writeFileSync } from "node:fs"
import * as path from "node:path"
const deskDir = ${JSON.stringify(deskDir)}
const cardFile = ${JSON.stringify(cardFile)}
const logFile = ${JSON.stringify(logFile)}
${onObserver}
process.stdout.write(JSON.stringify({ type: "assistant.message", data: { content: JSON.stringify({ evidenceSupported: true, summary: "Verified.", inspectedFiles: ["src/ledger.js"], defects: [], unobserved: [] }) } }) + "\\n")
`, "utf8")
    return p
  }

  // 2a. Card revoked to blocked while observer runs -> held_authority_changed (exit 1, progress 0, desk.published false).
  const revokeCli = makeMutatingObserverCli(`
writeFileSync(cardFile, ${JSON.stringify(blockedCard)}, "utf8")
spawnSync("git", ["-C", deskDir, "add", "-A"], { encoding: "utf8", windowsHide: true })
spawnSync("git", ["-C", deskDir, "commit", "-q", "-m", "Revoke to blocked"], { encoding: "utf8", windowsHide: true })
spawnSync("git", ["-C", deskDir, "push", "-q", "origin", "HEAD:refs/heads/main"], { encoding: "utf8", windowsHide: true })
`)
  const revokedRes = await runLaunch({ workspace: ws, host: "copilot", now: NOW + 5000, env: cleanEnv({ DESK_COPILOT_CLI: revokeCli }) })
  assert.equal(revokedRes.ok, false)
  assert.equal(revokedRes.action, "held_authority_changed")
  assert.equal(revokedRes.holdReason, "offsite_authority_changed:card_status_blocked")
  assert.equal(revokedRes.observerSpawned, true)
  assert.equal(revokedRes.verification.outcomesVerified, false)
  assert.equal(revokedRes.verification.persistedObserverRecord, false)
  assert.equal(revokedRes.progress.count, 0)
  assert.equal(revokedRes.desk.published, false)
  assert.equal(revokedRes.desk.cardStatus, "blocked")
  assert.equal(revokedRes.target.unchanged, true)

  // 2b. Card text edited concurrently (still done, different blob) while observer runs -> held_authority_changed:card_modified_concurrently.
  pushDesk(validOffsiteDone, "# Offsite log\n\n", "Restore offsite done")
  const editDoneCli = makeMutatingObserverCli(`
writeFileSync(cardFile, ${JSON.stringify(`${validOffsiteDone}\nConcurrent note.\n`)}, "utf8")
spawnSync("git", ["-C", deskDir, "add", "-A"], { encoding: "utf8", windowsHide: true })
spawnSync("git", ["-C", deskDir, "commit", "-q", "-m", "Edit done card"], { encoding: "utf8", windowsHide: true })
spawnSync("git", ["-C", deskDir, "push", "-q", "origin", "HEAD:refs/heads/main"], { encoding: "utf8", windowsHide: true })
`)
  const editedRes = await runLaunch({ workspace: ws, host: "copilot", now: NOW + 6000, env: cleanEnv({ DESK_COPILOT_CLI: editDoneCli }) })
  assert.equal(editedRes.ok, false)
  assert.equal(editedRes.action, "held_authority_changed")
  assert.equal(editedRes.holdReason, "offsite_authority_changed:card_modified_concurrently")
  assert.equal(editedRes.progress.count, 0)

  // 2c. Concurrent observer rejection appended to log.md while observer runs -> held_authority_changed:observer_rejected_in_log.
  pushDesk(validOffsiteDone, "# Offsite log\n\n", "Restore offsite done 2")
  const rejectLogCli = makeMutatingObserverCli(`
writeFileSync(logFile, "- Observer: desk:observer | commit: ${sha} | evidence_supported: false\\n", "utf8")
spawnSync("git", ["-C", deskDir, "add", "-A"], { encoding: "utf8", windowsHide: true })
spawnSync("git", ["-C", deskDir, "commit", "-q", "-m", "Concurrent rejection"], { encoding: "utf8", windowsHide: true })
spawnSync("git", ["-C", deskDir, "push", "-q", "origin", "HEAD:refs/heads/main"], { encoding: "utf8", windowsHide: true })
`)
  const rejLogRes = await runLaunch({ workspace: ws, host: "copilot", now: NOW + 7000, env: cleanEnv({ DESK_COPILOT_CLI: rejectLogCli }) })
  assert.equal(rejLogRes.ok, false)
  assert.equal(rejLogRes.action, "held_authority_changed")
  assert.equal(rejLogRes.holdReason, "offsite_authority_changed:observer_rejected_in_log")
  assert.equal(rejLogRes.progress.count, 0)

  // 2d. Target repo moved while observer runs -> held_authority_changed:target_repo_changed.
  pushDesk(validOffsiteDone, "# Offsite log\n\n", "Restore offsite done 3")
  runGit(editDir, ["clone", "-q", path.join(ws, "repo.git"), "repo"])
  const repoDir = path.join(editDir, "repo")
  runGit(repoDir, ["config", "user.name", "Tester"])
  runGit(repoDir, ["config", "user.email", "tester@example.invalid"])
  const moveRepoCli = makeMutatingObserverCli(`
spawnSync("git", ["-C", ${JSON.stringify(repoDir)}, "commit", "-q", "--allow-empty", "-m", "Move target"], { encoding: "utf8", windowsHide: true })
spawnSync("git", ["-C", ${JSON.stringify(repoDir)}, "push", "-q", "origin", "HEAD:refs/heads/main"], { encoding: "utf8", windowsHide: true })
`)
  const movedRepoRes = await runLaunch({ workspace: ws, host: "copilot", now: NOW + 8000, env: cleanEnv({ DESK_COPILOT_CLI: moveRepoCli }) })
  assert.equal(movedRepoRes.ok, false)
  assert.equal(movedRepoRes.action, "held_authority_changed")
  assert.equal(movedRepoRes.holdReason, "offsite_authority_changed:target_repo_changed")
  assert.equal(movedRepoRes.target.unchanged, false)
  assert.equal(movedRepoRes.progress.count, 0)

  // 2e. Card unreadable in pre-persist audit AND post-persist audit failure (concurrent card modification right after pre-audit + target changed after push).
  const newSha = runGit(repoDir, ["rev-parse", "HEAD"])
  const updatedOffsiteDone = validOffsiteDone.replace(sha, newSha)
  pushDesk(updatedOffsiteDone, "# Offsite log\n\n", "Sync offsite done to moved SHA")

  // Simulate unreadable card during pre-persist audit -> card_status_unreadable.
  const unreadablePreAudit = await runLaunch({
    workspace: ws,
    host: "copilot",
    now: NOW + 9000,
    env,
    spawnSyncImpl: (cmd, args, opts) => {
      if (cmd === "git" && args.includes("show") && args.some((a) => String(a).endsWith(":synthetic/ledger-summary/task.md"))) {
        return { status: 1, stdout: "", stderr: "corrupt" }
      }
      return spawnSync(cmd, args, opts)
    },
  })
  assert.equal(unreadablePreAudit.ok, false)
  assert.equal(unreadablePreAudit.action, "held_authority_changed")
  assert.equal(unreadablePreAudit.holdReason, "offsite_authority_changed:card_status_unreadable")

  // Simulate post-push audit finding target changed after push succeeded.
  let targetLooks = 0
  const postTargetDrift = await runLaunch({
    workspace: ws,
    host: "copilot",
    now: NOW + 10000,
    env,
    spawnSyncImpl: (cmd, args, opts) => {
      const r = spawnSync(cmd, args, opts)
      // The audit before the record is published is the first look at the target branch, and the one after it the second.
      if (cmd === "git" && args.includes("ls-remote") && args.at(-1) === "refs/heads/main") {
        targetLooks += 1
        if (targetLooks === 2) return { ...r, stdout: `${"f".repeat(40)}\trefs/heads/main\n` }
      }
      return r
    },
  })
  assert.equal(postTargetDrift.ok, false)
  assert.equal(postTargetDrift.action, "held_authority_changed")
  assert.equal(postTargetDrift.holdReason, "offsite_authority_changed:target_repo_changed")

  // Simulate post-push audit finding desk card unreadable after push succeeded.
  pushDesk(updatedOffsiteDone, "# Offsite log\n\n", "Reset for post-push desk status check")
  let showTaskCount = 0
  const postDeskUnreadable = await runLaunch({
    workspace: ws,
    host: "copilot",
    now: NOW + 11000,
    env,
    spawnSyncImpl: (cmd, args, opts) => {
      if (cmd === "git" && args.includes("show") && args.some((a) => String(a).endsWith(":synthetic/ledger-summary/task.md"))) {
        showTaskCount += 1
        if (showTaskCount === 2) return { status: 1, stdout: "", stderr: "gone" }
      }
      return spawnSync(cmd, args, opts)
    },
  })
  assert.equal(postDeskUnreadable.ok, false)
  assert.equal(postDeskUnreadable.action, "held_authority_changed")
  assert.equal(postDeskUnreadable.holdReason, "offsite_authority_changed:card_status_unreadable")
})




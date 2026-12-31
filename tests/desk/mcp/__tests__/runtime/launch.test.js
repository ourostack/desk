import { after, test } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { EventEmitter } from "node:events"
import fs, { cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import { removeTree, removeTreeSync } from "../_remove_tree.js"
import { drainsHome } from "../../../../../plugins/desk/mcp/src/runtime/drains.js"
import { runDrainsCli } from "../../../../../plugins/desk/mcp/src/runtime/drains-cli.js"
import { showSession } from "./_org_launch_helpers.js"
import { defaultLaunchMission, overlayVerifyFiles, parseObserverReport, validateLaunchMission } from "../../../../../plugins/desk/mcp/src/runtime/launch.js"
import { runLaunch } from "./_run_launch.js"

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
  for (const call of calls) assert.equal(call.args.includes("--max-budget-usd"), false, "neither the worker nor its checker has a dollar limit")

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
  await assert.rejects(() => runLaunch({ workspace: scratch("launch-seed-lost-"), host: "copilot", now: NOW, env, spawnSyncImpl: whileSeeding((dir) => removeTreeSync(path.join(dir, "desk.git"))) }), { code: "ENOENT" })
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

const deskCardChangedState = { seen: false }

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

  // A push that was cut off before it reached the remote is reported as that, with nothing claimed about the remote's answer.
  const targetPushCut = await runLaunch({
    host: "copilot",
    now: NOW,
    env,
    spawnSyncImpl: (cmd, args, opts) => (cmd === "git" && args.includes("push") && args.some((a) => a.startsWith("--force-with-lease=refs/heads/main:")) ? { status: null } : spawnSync(cmd, args, opts)),
  })
  assert.equal(targetPushCut.holdReason, "target_push_rejected:the push did not finish, and the server did not have it when asked")
  assert.equal(targetPushCut.target.published, false)

  // When the remote can't be asked straight after, the branch itself decides: it holds the commit, or nobody can say.
  for (const landed of [true, false]) {
    let asks = 0
    let sent = false
    const unsure = await runLaunch({
      host: "copilot",
      now: NOW,
      env,
      spawnSyncImpl: (cmd, args, opts) => {
        if (cmd === "git" && args.includes("push") && args.some((a) => a.startsWith("--force-with-lease=refs/heads/main:"))) {
          if (landed) spawnSync(cmd, args, opts)
          sent = true
          return { status: null }
        }
        // The server stays away for one question, or for good.
        if (cmd === "git" && sent && args.includes("ls-remote") && (asks === 0 || !landed)) return (asks += 1, { status: 128, stdout: "", stderr: "" })
        return spawnSync(cmd, args, opts)
      },
    })
    assert.equal(asks, landed ? 1 : 2)
    assert.equal(unsure.ok, landed)
    assert.equal(unsure.action, landed ? "executed_verified" : "held_unauditable_effect")
    if (landed) continue
    assert.equal(unsure.target.published, null)
    assert.match(unsure.status[0], /^Check whether [0-9a-f]{12} reached main on .*could not be asked whether it arrived/u)
  }

  // The card's push landed and the server could not be asked: the next try finds it there.
  let cardPushes = 0
  const cardLanded = await runLaunch({
    host: "copilot",
    now: NOW,
    env,
    spawnSyncImpl: (cmd, args, opts) => {
      if (cmd === "git" && args.includes("push") && args.includes("HEAD:refs/heads/main") && String(args[1] ?? "").endsWith("desk-authority")) {
        cardPushes += 1
        spawnSync(cmd, args, opts)
        return { status: null }
      }
      if (cmd === "git" && cardPushes > 0 && args.includes("--refs")) return { status: 128, stdout: "", stderr: "" }
      return spawnSync(cmd, args, opts)
    },
  })
  assert.equal(cardPushes, 1)
  assert.equal(cardLanded.action, "executed_verified")

  // The server stays silent from the card's push on: the launch still answers, and says the push is unconfirmed.
  let silent = false
  const cardUnsure = await runLaunch({
    host: "copilot",
    now: NOW,
    env,
    spawnSyncImpl: (cmd, args, opts) => {
      if (cmd === "git" && args.includes("push") && args.includes("HEAD:refs/heads/main") && String(args[1] ?? "").endsWith("desk-authority")) silent = true
      return cmd === "git" && silent && ["push", "ls-remote", "fetch"].some((verb) => args.includes(verb)) ? { status: null } : spawnSync(cmd, args, opts)
    },
  })
  assert.equal(cardUnsure.ok, false)
  assert.equal(cardUnsure.holdReason, "desk_publish_failed:desk_push_unconfirmed")

  // The same silence as a rejection is recorded: the target could not be read, which is no sign that the worker changed it.
  silent = false
  const rejectionUnsure = await runLaunch({
    host: "copilot",
    now: NOW,
    env: cleanEnv({ DESK_COPILOT_CLI: makeMockCli({ host: "copilot", workerBehavior: "wrong_output" }) }),
    spawnSyncImpl: (cmd, args, opts) => {
      if (cmd === "git" && args.includes("push") && args.includes("HEAD:refs/heads/main") && String(args[1] ?? "").endsWith("desk-authority")) silent = true
      return cmd === "git" && silent && ["push", "ls-remote", "fetch"].some((verb) => args.includes(verb)) ? { status: null } : spawnSync(cmd, args, opts)
    },
  })
  assert.equal(rejectionUnsure.target.unchanged, null)
  assert.match(rejectionUnsure.status[0], /target repo could not be read, desk\.git blocked update not published \(desk_push_unconfirmed/u)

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

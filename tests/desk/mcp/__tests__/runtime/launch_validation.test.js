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

const hasCode = (code) => (e) => e?.shape?.code === code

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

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
import { commitElsewhere, showSession } from "./_org_launch_helpers.js"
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

const hasCode = (code) => (e) => e?.shape?.code === code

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

  // 3. A vacuous check does not stop a worker from creating the missing output.
  const vacuousMission = {
    ...accentedMission,
    verify: {
      command: ["node", "-e", "process.exit(0)"],
      expectedFiles: [accentedPath],
      files: {},
    },
  }
  const vacRes = await runLaunch({ mission: vacuousMission, host: "copilot", now: NOW, env: cleanEnv({ DESK_COPILOT_CLI: goodAccentedCli }) })
  assert.equal(vacRes.ok, true, JSON.stringify(vacRes))
  assert.equal(vacRes.workerSpawned, true)
  assert.equal(vacRes.observerSpawned, true)
  assert.ok(vacRes.target.expectedFileHashes[accentedPath])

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
        return { status: 0, stdout: "", stderr: "" }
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

  const unreadableTarget = await runLaunch({
    workspace: ws,
    host: "copilot",
    now: NOW + 8500,
    env,
    spawnSyncImpl: (cmd, args, opts) => {
      if (cmd === "git" && args.includes("ls-remote") && args.at(-1) === "refs/heads/main") {
        return { status: 1, stdout: `${newSha}\trefs/heads/main\n`, stderr: "unreachable" }
      }
      return spawnSync(cmd, args, opts)
    },
  })
  assert.equal(unreadableTarget.target.unchanged, null)
  assert.equal(unreadableTarget.target.headCommit, null)
  assert.equal(unreadableTarget.action, "held_unauditable_effect")
  assert.equal(unreadableTarget.holdReason, "target_repo_unreadable")
  assert.equal(unreadableTarget.desk.published, false)
  assert.doesNotMatch(unreadableTarget.status[0], /authority changed/u)

  const deletedTarget = await runLaunch({
    workspace: ws,
    host: "copilot",
    now: NOW + 8600,
    env,
    spawnSyncImpl: (cmd, args, opts) => {
      if (cmd === "git" && args.includes("ls-remote") && args.at(-1) === "refs/heads/main") {
        return { status: 0, stdout: "", stderr: "" }
      }
      return spawnSync(cmd, args, opts)
    },
  })
  assert.equal(deletedTarget.target.unchanged, false)
  assert.equal(deletedTarget.holdReason, "offsite_authority_changed:target_repo_changed")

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
  assert.equal(postDeskUnreadable.action, "held_observer_publish_failed")
  assert.equal(postDeskUnreadable.holdReason, "offsite_observer_publish_failed:card_status_unreadable")

  // The server goes silent as the verdict is recorded: nobody saw the card or the target change, so neither is called changed.
  pushDesk(updatedOffsiteDone, "# Offsite log\n\n", "Reset for silent server check")
  let silent = false
  const outage = await runLaunch({
    workspace: ws,
    host: "copilot",
    now: NOW + 12000,
    env,
    spawnSyncImpl: (cmd, args, opts) => {
      silent ||= cmd === "git" && args.includes("push")
      return cmd === "git" && silent && ["push", "ls-remote", "fetch"].some((verb) => args.includes(verb)) ? { status: null } : spawnSync(cmd, args, opts)
    },
  })
  assert.equal(outage.action, "held_observer_publish_failed")
  assert.equal(outage.holdReason, "offsite_observer_publish_failed:desk_push_unconfirmed")
  assert.equal(outage.target.unchanged, null)

  // Only the target can't be read once the verdict is recorded. The outage left the desk as it was, so the log differs.
  pushDesk(updatedOffsiteDone, "# Offsite log\n\nAfter the outage.\n", "Reset for unreadable target check")
  let looks = 0
  const targetUnread = await runLaunch({
    workspace: ws,
    host: "copilot",
    now: NOW + 13000,
    env,
    spawnSyncImpl: (cmd, args, opts) => {
      if (cmd === "git" && args.includes("ls-remote") && args.at(-1) === "refs/heads/main" && (looks += 1) === 2) return { status: null }
      return spawnSync(cmd, args, opts)
    },
  })
  assert.equal(targetUnread.holdReason, "offsite_observer_publish_failed:target_repo_unreadable")

  pushDesk(updatedOffsiteDone, "# Offsite log\n\nCheck concurrent edit.\n", "Reset for concurrent edit")
  let checking = 0
  const editedDuringOutage = await runLaunch({
    workspace: ws, host: "copilot", now: NOW + 14000, env,
    spawnSyncImpl: (cmd, args, opts) => {
      if (cmd === "git" && args.includes("ls-remote") && args.at(-1) === "refs/heads/main" && ++checking === 2) {
        commitElsewhere(path.join(ws, "desk.git"), "synthetic/ledger-summary/task.md", `${updatedOffsiteDone}\nA new request.\n`)
        return { status: 1 }
      }
      return spawnSync(cmd, args, opts)
    },
  })
  assert.equal(editedDuringOutage.holdReason, "offsite_authority_changed:card_modified_concurrently;target_repo_unreadable")
  assert.equal(editedDuringOutage.target.unchanged, null)

  pushDesk(updatedOffsiteDone, "# Offsite log\n\nCheck read failure.\n", "Reset for simultaneous read failure")
  let audits = 0
  const neitherReadable = await runLaunch({
    workspace: ws, host: "copilot", now: NOW + 15000, env,
    spawnSyncImpl: (cmd, args, opts) => {
      if (cmd === "git" && args.includes("ls-remote") && args.at(-1) === "refs/heads/main" && ++audits === 2) return { status: 1 }
      if (audits === 2 && args.includes("show") && args.at(-1).endsWith("/task.md")) return { status: 1 }
      return spawnSync(cmd, args, opts)
    },
  })
  assert.equal(neitherReadable.desk.cardStatus, null)
  assert.equal(neitherReadable.holdReason, "offsite_observer_publish_failed:target_repo_unreadable")
  assert.equal(neitherReadable.verification.outcomesVerified, false)

  pushDesk(updatedOffsiteDone, "# Offsite log\n\nCheck blob failure.\n", "Reset for stopped card lookup")
  let published = false
  const stoppedLookup = await runLaunch({
    workspace: ws, host: "copilot", now: NOW + 16000, env,
    spawnSyncImpl: (cmd, args, opts) => {
      if (cmd === "git" && args.includes("push") && args.includes("HEAD:refs/heads/main")) published = true
      if (published && args.includes("rev-parse") && args.at(-1) === "refs/remotes/origin/main:synthetic/ledger-summary/task.md") return { status: null }
      return spawnSync(cmd, args, opts)
    },
  })
  assert.equal(stoppedLookup.holdReason, "offsite_observer_publish_failed:card_blob_unreadable")
  assert.equal(stoppedLookup.verification.outcomesVerified, false)
})

test("a failed Desk audit fetch never describes cached card status as live", async () => {
  let audit = false
  const result = await runLaunch({
    host: "copilot",
    now: NOW,
    env: cleanEnv({ DESK_COPILOT_CLI: makeMockCli({ workerBehavior: "wrong_output" }) }),
    spawnSyncImpl: (cmd, args, opts) => {
      if (cmd === "git" && args.includes("ls-remote") && args.at(-1) === "refs/heads/main") audit = true
      if (audit && cmd === "git" && args.includes("fetch") && path.basename(args[1]) === "desk-authority") {
        return { status: 1, stdout: "", stderr: "unreachable" }
      }
      return spawnSync(cmd, args, opts)
    },
  })
  assert.equal(result.desk.published, false)
  assert.equal(result.desk.cardStatus, null)
  assert.equal(result.desk.headCommit, null)
  assert.equal(result.desk.publishError, "desk_fetch_failed")
  assert.doesNotMatch(result.status.join("\n"), /live status=/u)
})

test("a rejected worker with an unreadable target is held even when blocked is published", async () => {
  const result = await runLaunch({
    host: "copilot",
    now: NOW,
    env: cleanEnv({ DESK_COPILOT_CLI: makeMockCli({ workerBehavior: "wrong_output" }) }),
    spawnSyncImpl: (cmd, args, opts) => {
      if (cmd === "git" && args.includes("ls-remote") && args.at(-1) === "refs/heads/main") {
        return { status: 1, stdout: "", stderr: "unreachable" }
      }
      return spawnSync(cmd, args, opts)
    },
  })
  assert.equal(result.action, "held_unauditable_effect")
  assert.equal(result.desk.published, true)
  assert.equal(result.target.unchanged, null)
  assert.match(result.holdReason, /target_repo_unreadable/u)
  assert.match(result.status[0], /target repo could not be read/u)
})

test("a single-seat push that landed despite a lost acknowledgement is recorded", async () => {
  let intercepted = false
  const result = await runLaunch({
    host: "copilot",
    now: NOW,
    env: cleanEnv({ DESK_COPILOT_CLI: makeMockCli() }),
    spawnSyncImpl: (cmd, args, opts) => {
      if (!intercepted && cmd === "git" && args.includes("push") && path.basename(args[1]) === "target-publish") {
        intercepted = true
        assert.equal(spawnSync(cmd, args, opts).status, 0)
        return { status: 1, stdout: "", stderr: "connection lost" }
      }
      return spawnSync(cmd, args, opts)
    },
  })
  assert.equal(intercepted, true)
  assert.equal(result.ok, true)
  assert.equal(result.target.published, true)
})

test("a recovered single-seat push cannot certify a branch that advances before the Desk write", async () => {
  let bare
  let advanced = false
  const result = await runLaunch({
    host: "copilot", now: NOW, env: cleanEnv({ DESK_COPILOT_CLI: makeMockCli() }),
    spawnSyncImpl: (cmd, args, opts) => {
      if (cmd === "git" && args.includes("push") && path.basename(args[1]) === "target-publish") {
        assert.equal(spawnSync(cmd, args, opts).status, 0)
        bare = runGit(args[1], ["remote", "get-url", "origin"])
        return { status: null }
      }
      if (bare && !advanced && args.includes("fetch") && path.basename(args[1]) === "desk-authority") {
        advanced = true
        commitElsewhere(bare, "later.txt", "Unverified change\n")
      }
      return spawnSync(cmd, args, opts)
    },
  })
  assert.equal(advanced, true)
  assert.equal(result.ok, false)
  assert.equal(result.target.published, true)
  assert.equal(result.holdReason, "desk_publish_failed:target_repo_changed")
  assert.equal(result.verification.outcomesVerified, false)
})

test("an unreadable target after a failed push does not claim the commit was absent", async () => {
  const result = await runLaunch({
    host: "copilot",
    now: NOW,
    env: cleanEnv({ DESK_COPILOT_CLI: makeMockCli() }),
    spawnSyncImpl: (cmd, args, opts) => {
      if (cmd === "git" && args.includes("push") && path.basename(args[1]) === "target-publish") {
        return { status: 1, stdout: "", stderr: "connection lost" }
      }
      if (cmd === "git" && args.includes("ls-remote") && args.at(-1) === "refs/heads/main") {
        return { status: 1, stdout: "", stderr: "unreachable" }
      }
      return spawnSync(cmd, args, opts)
    },
  })
  assert.equal(result.holdReason, "target_repo_unreadable")
  assert.equal(result.target.published, null)
  assert.match(result.status[0], /may have landed/u)
})

for (const state of ["stopped", "failed", "deleted", "history unavailable"]) {
  test(`a single-seat push with a later branch change never verifies the new tip: ${state}`, async () => {
    let ours
    const result = await runLaunch({
      host: "copilot", now: NOW, env: cleanEnv({ DESK_COPILOT_CLI: makeMockCli() }),
      spawnSyncImpl: (cmd, args, opts) => {
        if (cmd === "git" && args.includes("push") && path.basename(args[1]) === "target-publish") {
          assert.equal(spawnSync(cmd, args, opts).status, 0)
          const bare = runGit(args[1], ["remote", "get-url", "origin"])
          ours = runGit(bare, ["rev-parse", "main"], { bare: true })
          if (state === "deleted") runGit(bare, ["update-ref", "-d", "refs/heads/main"], { bare: true })
          else commitElsewhere(bare, "later.txt", "Not checked\n")
          return { status: state === "stopped" ? null : 1 }
        }
        if (ours && state === "history unavailable" && args.includes("fetch") && path.basename(args[1]) === "target-publish") return { status: 1 }
        return spawnSync(cmd, args, opts)
      },
    })
    assert.equal(result.ok, false)
    const advanced = state === "stopped" || state === "failed"
    assert.equal(result.holdReason, advanced ? "target_advanced_after_own_push" : state === "deleted" ? "target_branch_missing" : "target_repo_unreadable")
    assert.equal(result.target.candidateCommit, ours)
    assert.equal(result.target.published, advanced ? true : null)
    assert.equal(result.verification.outcomesVerified, false)
    assert.match(result.status[0], /run drains launch again/u)
  })
}

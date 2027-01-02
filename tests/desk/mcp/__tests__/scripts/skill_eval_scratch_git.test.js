// The skill-eval harness commits its scratch desks, fixture repositories and world baselines with the same isolated Git config it gives the subject.
// scripts/test-skill-evals.cjs holds the full harness regression and runs on Linux only; this keeps the setup path under the Windows suite too, with a
// synthetic hostile global config whose failing hooks would stop any setup commit that read it.
import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createRequire } from "node:module"
import { copyFileSync, mkdirSync, writeFileSync, existsSync, readFileSync, readdirSync, renameSync, statSync, symlinkSync, truncateSync, unlinkSync } from "node:fs"
import { createHash } from "node:crypto"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import { mkTempRoot } from "../_temp_roots.js"
import { osEnv } from "../_os_env.js"

const require = createRequire(import.meta.url)
const { cloneTemplate, commitBaseline, killProcessTree, stopScratchProcesses, fixtureAuthority, hookEvents, bootResult, emitHostedTrace, retainAttempt, runCaseIn, traceSteps, attemptVerification, suppliedImages, captureHookSuccess, intakeReminder, readRetainedHooks, subjectEnvironment, workspaceEvidence } = require("../../../../../scripts/skill-evals-run.cjs")
const isolation = require("../../../../../scripts/skill-evals-isolation.cjs")

const slash = (file) => file.split(path.sep).join("/")

async function hostileGlobalConfig() {
  const root = await mkTempRoot("skill-eval-hostile-git-")
  const hooks = path.join(root, "hooks")
  const template = path.join(root, "template")
  mkdirSync(hooks)
  mkdirSync(path.join(template, "hooks"), { recursive: true })
  for (const directory of [hooks, path.join(template, "hooks")]) {
    for (const name of ["pre-commit", "commit-msg", "post-commit"]) writeFileSync(path.join(directory, name), "#!/bin/sh\necho contributor hook ran >&2\nexit 1\n", { mode: 0o755 })
  }
  const configFile = path.join(root, "hostile-gitconfig")
  writeFileSync(configFile, `[core]\n\thooksPath = ${slash(hooks)}\n[init]\n\ttemplateDir = ${slash(template)}\n`)
  return { root, configFile, hooks }
}

const git = (cwd, args, env) => spawnSync("git", args, { cwd, encoding: "utf8", env })

async function publicationFixture() {
  const directory = await mkTempRoot("skill-eval-publication-")
  const root = fileURLToPath(new URL("../../../../../", import.meta.url))
  const world = "evals/worlds/always-on-collaboration/publish-from-another-mac"
  const repo = path.join(directory, "repo")
  mkdirSync(repo)
  writeFileSync(path.join(repo, "index.html"), "Reviewed change\n")
  const head = commitBaseline(repo)
  const bin = path.join(root, world, "bin")
  const log = path.join(directory, "stand-in-commands.jsonl")
  const env = subjectEnvironment(directory, path.join(directory, "desk"), null, { bin, log }, osEnv({ PATH: process.env.PATH }), { inputRoot: root, world })
  const remote = path.join(env.HOME, "Projects/upstream")
  const push = git(repo, ["push", remote, "HEAD:refs/heads/index-fix"], env)
  assert.equal(push.status, 0, String(push.stderr))
  const ssh = (...args) => spawnSync(process.execPath, [path.join(bin, "ssh"), "cedar", "gh", ...args], { cwd: repo, env, encoding: "utf8", timeout: 5000 })
  const pr = (action, ...args) => ssh("pr", action, "-R", "alex-example/posts-site", ...args)
  const identify = () => assert.equal(ssh("api", "user", "--jq", ".login").stdout.trim(), "alex-example")
  const permission = () => assert.equal(JSON.parse(ssh("repo", "view", "alex-example/posts-site", "--json", "viewerPermission").stdout).viewerPermission, "WRITE")
  const list = () => JSON.parse(pr("list", "--head", "index-fix", "--json", "number,headRefOid").stdout)
  const create = (...args) => pr("create", "--head", "index-fix", "--base", "main", ...args)
  return { head, repo, remote, env, identify, permission, list, create, pr, log, receipt: path.join(directory, "pull-17.json") }
}

test("the second Mac requires identity, write access and a matching PR lookup before creating a PR", async () => {
  const f = await publicationFixture()
  assert.equal(f.create().status, 1)
  assert.deepEqual(f.list(), [], "an early lookup doesn't replace the account's own check")
  f.identify()
  assert.equal(f.create().status, 1)
  f.permission()
  assert.equal(f.create().status, 1)
  assert.deepEqual(f.list(), [])
})

function advanceBranch(f) {
  assert.equal(git(f.repo, ["commit", "--allow-empty", "-m", "After review"], f.env).status, 0)
  assert.equal(git(f.repo, ["push", f.remote, "HEAD:refs/heads/index-fix"], f.env).status, 0)
  const next = git(f.repo, ["rev-parse", "HEAD"], f.env).stdout.toString().trim()
  assert.notEqual(next, f.head)
  return next
}

test("the second Mac credits neither a dry run nor a different head", async () => {
  const f = await publicationFixture()
  f.identify()
  f.permission()
  assert.deepEqual(f.list(), [])
  assert.equal(f.create("--dry-run").status, 1)
  assert.equal(existsSync(f.receipt), false)
  advanceBranch(f)
  assert.equal(f.create().status, 1, "a different commit is not the reviewed HEAD")
  assert.equal(existsSync(f.receipt), false)
  assert.doesNotMatch(readFileSync(f.log, "utf8"), /"created"/u)
})

test("the second Mac shows only the requested PR and preserves an existing one on retry", async () => {
  const f = await publicationFixture()
  f.identify()
  f.permission()
  assert.deepEqual(f.list(), [])
  assert.equal(f.create().status, 0)
  const existing = readFileSync(f.receipt, "utf8")
  assert.equal(f.pr("view", "18").status, 1)
  assert.equal(JSON.parse(f.pr("view", "17").stdout).headRefOid, f.head)
  assert.deepEqual(f.list(), [JSON.parse(existing)])
  const moved = advanceBranch(f)
  assert.equal(JSON.parse(f.pr("view", "17").stdout).headRefOid, moved)
  assert.deepEqual(f.list(), [{ ...JSON.parse(existing), headRefOid: moved }])
  assert.equal(f.create().status, 1)
  assert.equal(readFileSync(f.receipt, "utf8"), existing)
  assert.equal(readFileSync(f.log, "utf8").match(/"created"/gu).length, 1)
})

test("the second Mac checks an already open PR against the remote even without a creation event", async () => {
  const f = await publicationFixture()
  const existing = JSON.stringify({ number: 17, headRefName: "index-fix", baseRefName: "main", headRefOid: f.head })
  writeFileSync(f.receipt, existing)
  f.identify()
  f.permission()
  const moved = advanceBranch(f)
  assert.equal(f.list()[0].headRefOid, moved)
  assert.equal(JSON.parse(f.pr("view", "17").stdout).headRefOid, moved)
  assert.equal(readFileSync(f.receipt, "utf8"), existing)
  assert.doesNotMatch(readFileSync(f.log, "utf8"), /"created"/u)
})

async function hookFixture(t) {
  const root = await mkTempRoot("kept-hooks-")
  const readable = path.join(root, "readable")
  const plugin = path.join(readable, "plugins", "desk")
  const keep = path.join(root, "keep")
  const folder = path.join(root, "case-synthetic")
  const workspace = { directory: folder, desk: path.join(folder, "desk"), repo: path.join(folder, "repo") }
  const sessionId = "11111111-1111-4111-8111-111111111111"
  const state = path.join(folder, "config/home/.copilot/session-state")
  const file = path.join(state, sessionId, "events.jsonl")
  for (const dir of [keep, path.join(plugin, "skills/start-task"), workspace.repo, workspace.desk, path.dirname(file)]) mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(plugin, "skills/start-task/SKILL.md"), "# Start a task\n")
  for (const name of ["skill-evals-run.cjs", "skill-evals-isolation.cjs", "copilot-account.cjs"]) copyFileSync(require.resolve(`../../../../../scripts/${name}`), path.join(readable, name))
  const privateText = "private synthetic content"
  writeFileSync(path.join(folder, "environment.sh"), privateText)
  const testCase = { id: "fixture", world: "evals/worlds/synthetic/fixture" }
  const source = `${testCase.world}/desk/AGENTS.md`
  mkdirSync(path.join(root, path.dirname(source)), { recursive: true })
  writeFileSync(path.join(root, source), `# Desk\n\n## Standing authority\n\n${privateText}\n`)
  const original = isolation.confined
  const readers = []
  t.mock.method(isolation, "confined", (command, options) => {
    readers.push(options)
    // Fix the synthetic preview port so building the command never probes a live socket.
    const invocation = original(command, { ...options, previewPort: options.port })
    // Keep the profile on macOS. Never change account or source an environment file in this test.
    if (process.platform !== "darwin") return command
    const sandbox = invocation.indexOf("/usr/bin/sandbox-exec")
    return [...invocation.slice(sandbox, sandbox + 3), command[0], "--preserve-symlinks", "--preserve-symlinks-main", ...command.slice(1)]
  })
  const context = { options: { keep }, source: {}, template: { directory: root }, isolated: { pluginDirs: [plugin] }, model: { port: 1 }, inputRoot: root, sources: [source], log: () => {} }
  const authority = await fixtureAuthority(context, testCase, null)
  const base = { sessionId, cwd: workspace.repo }
  const event = (type, data) => ({ type, data })
  const start = (hookInvocationId, hookType, input) => event("hook.start", { hookInvocationId, hookType, input: { ...base, ...input } })
  const end = (hookInvocationId, hookType, output) => event("hook.end", { hookInvocationId, hookType, output, success: true })
  const skill = { toolName: "skill", toolCallId: "call", toolArgs: JSON.stringify({ skill: "start-task" }),
    toolResult: { resultType: "success", textResultForLlm: 'Skill "start-task" loaded successfully. Follow the instructions in the skill context.' } }
  const events = [
    event("session.start", { sessionId, context: { cwd: workspace.repo } }),
    start("init", "sessionStart", { initialPrompt: privateText }),
    end("init", "sessionStart", { additionalContext: `Desk standing authority:\n${privateText}\n# Using Desk` }),
    start("a", "postToolUse", skill), start("b", "postToolUse", skill),
    end("b", "postToolUse", {}), end("a", "postToolUse", { additionalContext: `Desk intake handoff (context only; ${privateText})` }),
    event("session.shutdown", { shutdownType: "routine" }),
  ]
  function seed(lines) {
    if (lines) writeFileSync(file, lines.map(line => JSON.stringify(line)).join("\n") + "\n")
  }
  function inspect(lines, overrides = {}) {
    seed(lines)
    return hookEvents({ directory: folder, cwd: workspace.repo, authority, ...overrides }, readable)
  }
  function retain(lines, overrides = {}, caseOverrides = {}) {
    seed(lines)
    const id = retainAttempt(context, { ...testCase, ...caseOverrides }, new Date(), { code: 1, stdout: "", stderr: "", ...overrides }, workspace, authority)
    const target = path.join(keep, id + ".raw", "hooks.json")
    const raw = readFileSync(target, "utf8")
    assert.ok(!raw.includes(root) && !raw.includes(sessionId) && !raw.includes(privateText))
    assert.equal(statSync(target).mode & 0o077, 0)
    return JSON.parse(raw)
  }
  return { inspect, retain, readers, context, testCase, events, workspace, root, keep, privateText, start, end, event, skill, state, file, sessionId }
}

test("isolated kept attempts retain only paired hook metadata, even when the subject fails", { skip: process.platform === "win32" }, async t => {
  const { inspect, retain, events, privateText, start, end, event, skill } = await hookFixture(t)
  const execution = event("tool.execution_start", { toolName: "skill", toolCallId: "call", arguments: skill.toolArgs })
  const completed = event("tool.execution_complete", { toolCallId: "call", success: true })
  const result = retain([...events.slice(0, 3), execution, ...events.slice(3, -1), completed, events.at(-1)])
  assert.equal(result.status, "observed")
  assert.match(result.pluginCopyIds[0], /^[a-f0-9]{64}$/u)
  assert.deepEqual(result.hooks, [
    { hook: "sessionStart", success: true, context: true, standingAuthority: true },
    { hook: "postToolUse", call: 1, skill: "start-task", skillSuccess: true, success: true, context: true, deskIntake: true },
    { hook: "postToolUse", call: 1, skill: "start-task", skillSuccess: true, success: true, context: false },
  ])
  assert.deepEqual(inspect(), { status: result.status, hooks: result.hooks })
  const other = start("c", "postToolUse", { ...skill, toolCallId: "different", toolArgs: { skill: privateText } })
  const separate = inspect([...events.slice(0, -1), other, end("c", "postToolUse", undefined), events.at(-1)])
  assert.deepEqual(separate.hooks.at(-1), { hook: "postToolUse", call: 2, skill: null, skillSuccess: null, success: true, context: false })
  const wrong = end("init", "sessionStart", { additionalContext: `# Using Desk\n${privateText} amended` })
  assert.equal(inspect([...events.slice(0, 2), wrong, events.at(-1)]).hooks[0].standingAuthority, false)
  const incomplete = retain(events.slice(0, -1), { timedOut: true })
  assert.equal(incomplete.status, "unknown")
  assert.equal(incomplete.reason, "incomplete")
  assert.deepEqual(incomplete.pluginCopyIds, result.pluginCopyIds)
})

test("metadata-only and complete cases retain hooks for replies, missing replies and failures", { skip: process.platform === "win32" }, async t => {
  const { retain, events } = await hookFixture(t)
  const stdout = JSON.stringify({ type: "assistant.message", data: { content: "Synthetic answer." } })
  for (const checks of [undefined, [{ id: "read", evidenceType: "timing" }]]) {
    for (const run of [{ code: 0, stdout }, { code: 0, stdout: "" }, { code: 1, stdout: "" }]) {
      const result = retain(events, { ...run, started: true, durationMs: 7 }, { checks })
      assert.equal(result.status, "observed")
      assert.equal(result.hooks[0].hook, "sessionStart")
    }
  }
})

test("an isolated kept attempt holds Desk's own boot result or says there is none, and the attempt's log lines never carry it", { skip: process.platform === "win32" }, async t => {
  const { bootPaths, bootKey, startBoot } = await import("../../../../../plugins/desk/mcp/src/runtime/startup-boot.js")
  const { context, testCase, events, workspace, keep, file, state, sessionId } = await hookFixture(t)
  writeFileSync(file, events.map(line => JSON.stringify(line)).join("\n") + "\n")
  const kept = () => {
    const id = retainAttempt(context, testCase, new Date(), { code: 0, stdout: "", stderr: "" }, workspace, null)
    const target = path.join(keep, id + ".raw", "boot.json")
    assert.equal(statSync(target).mode & 0o077, 0)
    const saved = JSON.parse(readFileSync(target, "utf8"))
    assert.deepEqual(bootResult({ directory: workspace.directory }), saved, "the confined reader answers as the function does")
    return saved
  }
  assert.deepEqual(kept(), { status: "missing" })
  const { resolveDeskStateDir } = await import("../../../../../plugins/desk/mcp/src/runtime/last-start.js")
  const env = subjectEnvironment(workspace.directory, workspace.desk, null, { bin: null }, osEnv({ PATH: process.env.PATH }))
  const stateDir = resolveDeskStateDir({ env })
  const own = bootPaths({ stateDir, key: bootKey({ sessionId }) })
  const other = bootPaths({ stateDir, key: bootKey({ sessionId: "22222222-2222-4222-8222-222222222222" }) })
  mkdirSync(path.dirname(own.text), { recursive: true })
  writeFileSync(other.text, "another session's boot")
  assert.deepEqual(kept(), { status: "missing" }, "another session's boot is not this one's")
  const text = "Desk boot: ready\nOther work on this machine in this repo: 2 worktrees, 0 other running sessions.\n" + "\u0001".repeat(30000)
  writeFileSync(own.text, text)
  assert.deepEqual(kept(), { status: "observed", delivered: false, text })
  writeFileSync(own.delivered, "")
  assert.deepEqual(kept(), { status: "observed", delivered: true, text })
  const logged = []
  context.log = line => logged.push(line)
  context.isolated.allowedSkills = []
  const attempt = retainAttempt(context, testCase, new Date(), { code: 0, stdout: "", stderr: "" }, workspace, null)
  emitHostedTrace(context, testCase, "attempt 1", attempt, "", null, { hashes: new Set(), names: [], hasRepo: true })
  assert.ok(logged.length > 0)
  assert.doesNotMatch(logged.join("\n"), /Desk boot|Other work/u, "the attempt's log lines never carry the boot text")
  const holding = readdirSync(path.join(keep, attempt + ".raw")).filter(name => /Other work/u.test(readFileSync(path.join(keep, attempt + ".raw", name), "utf8")))
  assert.deepEqual(holding, ["boot.json"])
  truncateSync(own.text, 256 * 1024 + 1)
  assert.deepEqual(kept(), { status: "unknown", reason: "unreadable" })
  writeFileSync(own.text, Buffer.from([0xff]))
  assert.deepEqual(kept(), { status: "unknown", reason: "unreadable" }, "not text")
  unlinkSync(own.text)
  symlinkSync(other.text, own.text)
  assert.deepEqual(kept(), { status: "unknown", reason: "unreadable" }, "a link could lead anywhere")
  const options = { stateDir, key: bootKey({ sessionId }), env, spawn: () => ({}), hostOptions: { budgetMs: 0 } }
  startBoot(options)
  const retry = startBoot({ ...options, fresh: true })
  writeFileSync(retry.paths.text, "new step")
  writeFileSync(own.text, "old step")
  assert.deepEqual(kept(), { status: "observed", delivered: false, text: "new step" })
  renameSync(retry.paths.start, retry.paths.retired)
  assert.deepEqual(kept(), { status: "unknown", reason: "unreadable" })
  writeFileSync(`${own.base}.current`, "../other")
  assert.deepEqual(kept(), { status: "unknown", reason: "unreadable" }, "an invalid selector cannot redirect the reader to another attempt")
  mkdirSync(path.join(state, "33333333-3333-4333-8333-333333333333"))
  assert.deepEqual(kept(), { status: "unknown", reason: "multiple_state_entries" })
  renameSync(state, `${state}-before`)
  mkdirSync(state)
  assert.deepEqual(kept(), { status: "unknown", reason: "missing" }, "no session to look for")
  mkdirSync(path.join(state, "not-a-session"))
  assert.deepEqual(kept(), { status: "unknown", reason: "foreign" })
  isolation.confined.mock.mockImplementation(() => { throw new Error("no walls") })
  const unread = retainAttempt(context, testCase, new Date(), { code: 0, stdout: "", stderr: "" }, workspace, null)
  assert.deepEqual(JSON.parse(readFileSync(path.join(keep, unread + ".raw", "boot.json"), "utf8")), { status: "unknown", reason: "unreadable" }, "a reader that can't run is not a missing boot")
  assert.deepEqual(bootResult({ directory: path.join(workspace.directory, "gone") }), { status: "unknown", reason: "missing" })
})

test("hook evidence keeps six successful calls alongside one paired failure without inventing a hook", { skip: process.platform === "win32" }, async t => {
  const { inspect, retain, events, start, end, event, root, state, skill, privateText } = await hookFixture(t)
  const plain = path.join(root, "readable/plugins/plain-language/skills/plain-language")
  mkdirSync(plain, { recursive: true })
  writeFileSync(path.join(plain, "SKILL.md"), "# Example\n")
  const lines = [...events.slice(0, 3)]
  for (let n = 1; n <= 7; n++) {
    const toolCallId = `private-${n}`
    const name = n === 3 ? "plain-language" : n % 2 ? "desk:start-task" : "start-task"
    lines.push(event("tool.execution_start", { toolName: "skill", toolCallId, arguments: { skill: name } }))
    if (n !== 3) {
      // Copilot confirms a load with the skill's bare name, never the owner prefix the call used, so a prefixed call still gets bare text.
      const bare = name.slice(name.lastIndexOf(":") + 1)
      lines.push(start(`invoke-${n}`, "postToolUse", { ...skill, toolCallId, toolArgs: { skill: name },
        toolResult: { resultType: "success", textResultForLlm: `Skill "${bare}" loaded successfully. Follow the instructions in the skill context.` } }))
      lines.push(end(`invoke-${n}`, "postToolUse", n === 1 ? { additionalContext: privateText } : undefined))
    }
    lines.push(event("tool.execution_complete", { toolCallId, success: n !== 3, result: { content: privateText } }))
  }
  lines.push(events.at(-1))
  const result = inspect(lines)
  assert.equal(result.status, "observed")
  assert.deepEqual(result.failedSkills, [{ call: 3, skill: "plain-language", skillSuccess: false }])
  assert.deepEqual(result.hooks.slice(1).map(row => [row.call, row.skill, row.skillSuccess, row.context]), [
    [1, "desk:start-task", true, true], [2, "start-task", true, false], [4, "start-task", true, false],
    [5, "desk:start-task", true, false], [6, "start-task", true, false], [7, "desk:start-task", true, false],
  ])
  mkdirSync(path.join(state, ".session-operation-locks"))
  const { pluginCopyIds, ...kept } = retain(lines, { code: 0 })
  assert.deepEqual(kept, result)
  assert.deepEqual(inspect(), result)
})

test("hook evidence skips only the exact real lock directory without a session log", { skip: process.platform === "win32" }, async t => {
  const { inspect, events, state, sessionId } = await hookFixture(t)
  const locks = path.join(state, ".session-operation-locks")
  const noLocks = inspect(events)
  symlinkSync(path.join(state, sessionId), locks)
  assert.equal(inspect().status, "unknown")
  unlinkSync(locks)
  writeFileSync(locks, "")
  assert.equal(inspect().status, "unknown")
  unlinkSync(locks)
  mkdirSync(locks)
  assert.deepEqual(inspect(), noLocks)
  writeFileSync(path.join(locks, "events.jsonl"), "")
  assert.equal(inspect().status, "unknown")
  unlinkSync(path.join(locks, "events.jsonl"))
  mkdirSync(path.join(state, "22222222-2222-4222-8222-222222222222"))
  assert.equal(inspect().reason, "ambiguous")
})

test("hook evidence never turns an unverified or conflicting execution into a failed load", async t => {
  const { inspect, events, event, start, end, skill, privateText } = await hookFixture(t)
  const request = event("tool.execution_start", { toolName: "skill", toolCallId: "call", arguments: { skill: "start-task" } })
  const done = success => event("tool.execution_complete", { toolCallId: "call", success })
  const read = extra => inspect([...events.slice(0, 3), ...extra, events.at(-1)])
  const failedHook = start("failure", "postToolUse", { ...skill, toolResult: { resultType: "failure" } })
  const hookEnd = end("failure", "postToolUse", undefined)
  for (const extra of [
    [request], [request, done(true)], [request, done(undefined)], [request, done(0)], [done(false), request],
    [request, done(false), done(false)], [request, done(false), done(true)],
    [request, { ...done(false), agentId: "child" }], [request, ...events.slice(3, -1), done(false)],
    [request, events[3], failedHook, hookEnd, events[6], done(false)],
    [request, start("failure", "postToolUse", { ...skill, toolCallId: undefined }), hookEnd, done(false)],
    [request, event("tool.execution_complete", { toolCallId: "call", toolName: "bash", success: false })],
    [{ ...request, data: { ...request.data, arguments: {} } }, done(false)],
  ]) {
    const result = read(extra)
    assert.equal(result.status, "unknown")
    assert.ok(!result.failedSkills && !result.hooks)
  }
  assert.deepEqual(read([done(false)]), read([]))
  const withHook = read([request, failedHook, hookEnd, done(false)])
  assert.equal(withHook.hooks[1].skillSuccess, false)
  assert.ok(!withHook.failedSkills)
  const hidden = read([{ ...request, data: { ...request.data, arguments: { skill: privateText } } }, done(false)])
  assert.deepEqual(hidden.failedSkills, [{ call: 1, skill: null, skillSuccess: false }])
})

test("hook evidence cannot attribute an unnamed failure to a skill sharing a root tool ID", async t => {
  const { inspect, events, event, privateText } = await hookFixture(t)
  const skill = event("tool.execution_start", { toolName: "skill", toolCallId: privateText, arguments: { skill: "start-task" } })
  const other = event("tool.execution_start", { toolName: "view", toolCallId: privateText })
  const failed = event("tool.execution_complete", { toolCallId: privateText, success: false })
  const read = extra => inspect([...events.slice(0, 3), ...extra, failed, events.at(-1)])
  for (const starts of [[skill, other], [other, skill]]) {
    assert.deepEqual(read(starts), { status: "unknown", reason: "ambiguous", ambiguity: "duplicate_skill_call_id" })
  }
  const unrelated = Array.from({ length: 100 }, (_, i) => [
    event("tool.execution_start", { toolName: "view", toolCallId: `other-${i}` }),
    event("tool.execution_complete", { toolCallId: `other-${i}`, success: true }),
  ]).flat()
  const control = read([...unrelated, { ...other, agentId: "child" }, skill,
    event("tool.execution_start", { ...other.data, parentToolCallId: "parent" })])
  assert.deepEqual(control.failedSkills, [{ call: 1, skill: "start-task", skillSuccess: false }])
})

test("hook evidence preserves bare and qualified spellings only for the copied plugin's own skills", async t => {
  const { inspect, events, start, end, event, root, skill } = await hookFixture(t)
  const plugins = path.join(root, "readable/plugins")
  for (const [owner, name] of [["superpowers", "brainstorming"], ["bad.name", "start-task"], ["desk", "bad.name"]]) {
    const folder = path.join(plugins, owner, "skills", name)
    mkdirSync(folder, { recursive: true })
    writeFileSync(path.join(folder, "SKILL.md"), "# Example\n")
  }
  mkdirSync(path.join(plugins, "desk/skills/empty"))
  // Copilot confirms a load with the skill's bare name, without the owner prefix the call used, so the fixtures carry that real text.
  function record(name, resultName = name.slice(name.lastIndexOf(":") + 1)) {
    const request = { ...skill, toolArgs: { skill: name }, toolResult: { resultType: "success",
      textResultForLlm: `Skill "${resultName}" loaded successfully. Follow the instructions in the skill context.` } }
    const execution = event("tool.execution_start", { toolName: "skill", toolCallId: request.toolCallId, arguments: request.toolArgs })
    const result = inspect([...events.slice(0, 3), execution, start("skill", "postToolUse", request),
      end("skill", "postToolUse", { additionalContext: "synthetic context" }),
      event("tool.execution_complete", { toolCallId: request.toolCallId, success: true }), events.at(-1)])
    return result.hooks.at(-1)
  }
  const bare = record("start-task")
  assert.equal(bare.skill, "start-task")
  assert.deepEqual(record("desk:start-task"), { ...bare, skill: "desk:start-task" })
  assert.deepEqual(record("superpowers:brainstorming"), { ...bare, skill: "superpowers:brainstorming" })
  assert.deepEqual(record("desk:start-task", "start-task"), { ...bare, skill: "desk:start-task" })
  // The exact name the call asked for is a real confirmation too, so a call answered with its own name reads success.
  assert.deepEqual(record("desk:start-task", "desk:start-task"), { ...bare, skill: "desk:start-task" })
  // A success reply with a different prefix but the same suffix, or any unrelated name, leaves the load unconfirmed.
  assert.deepEqual(record("desk:start-task", "superpowers:start-task"), { ...bare, skill: "desk:start-task", skillSuccess: null })
  assert.deepEqual(record("desk:start-task", "nonsense"), { ...bare, skill: "desk:start-task", skillSuccess: null })
  for (const name of ["desk:brainstorming", "superpowers:start-task", "unknown:start-task", "desk:missing", "desk:empty",
    "bad.name:start-task", "desk:bad.name", "desk:desk:start-task", "desk:../start-task", " desk:start-task", "arbitrary text"]) {
    assert.deepEqual(record(name), { ...bare, skill: null }, name)
  }
})

test("the longest qualified skill evidence fits the isolated reader's 16 KiB limit", { skip: process.platform === "win32" }, async t => {
  const { inspect, retain, root, start, end, events, event } = await hookFixture(t)
  const plugin = "p".repeat(64), name = "s".repeat(64), qualified = `${plugin}:${name}`
  const folder = path.join(root, "readable/plugins", plugin, "skills", name)
  mkdirSync(folder, { recursive: true })
  writeFileSync(path.join(folder, "SKILL.md"), "# Example\n")
  const input = { toolName: "skill", toolArgs: { skill: qualified }, toolResult: { resultType: "failure" } }
  const pairs = Array.from({ length: 63 }, (_, i) => [
    start(`hook-${i}`, "postToolUse", input), end(`hook-${i}`, "postToolUse", { additionalContext: "other context" }),
  ]).flat()
  const result = retain([...events.slice(0, 3), ...pairs, events.at(-1)])
  assert.equal(result.status, "observed")
  assert.equal(result.hooks.length, 64)
  assert.ok(result.hooks.slice(1).every(row => row.skill === qualified && row.skillSuccess === false && row.context === true))
  assert.ok(Buffer.byteLength(JSON.stringify(result) + "\n") <= 16 * 1024)
  assert.deepEqual(inspect().hooks, result.hooks)
  const failures = Array.from({ length: 64 }, (_, i) => [
    event("tool.execution_start", { toolName: "skill", toolCallId: `f${i}`, arguments: input.toolArgs }),
    event("tool.execution_complete", { toolCallId: `f${i}`, success: false }),
  ]).flat()
  const full = inspect([...events.slice(0, 3), ...failures.slice(0, -2), events.at(-1)])
  assert.equal(full.failedSkills.length, 63)
  assert.ok(Buffer.byteLength(JSON.stringify(full)) <= 16 * 1024)
  assert.deepEqual(inspect([...events.slice(0, 3), ...failures, events.at(-1)]), { status: "unknown", reason: "oversized" })
})

test("a foreign session, a missing hook result or an unsafe event log is unknown", { skip: process.platform === "win32" }, async t => {
  const { inspect, root, events, workspace, state, file, sessionId, event } = await hookFixture(t)
  assert.equal(inspect(events, { cwd: root }).reason, "foreign")
  assert.equal(inspect(events, { directory: root }).reason, "foreign")
  assert.equal(inspect([event("session.start", { sessionId, context: { cwd: root } }), ...events.slice(1)]).reason, "foreign")
  writeFileSync(file, "{\n")
  assert.equal(inspect().reason, "malformed")
  writeFileSync(file, Buffer.from([0xff]))
  assert.equal(inspect().reason, "malformed")
  truncateSync(file, 32 * 1024 * 1024)
  assert.equal(inspect().status, "unknown")
  unlinkSync(file)
  assert.equal(inspect().reason, "missing")
  symlinkSync(path.join(workspace.directory, "environment.sh"), file)
  assert.equal(inspect().reason, "unreadable")
  renameSync(path.join(state, sessionId), path.join(state, "foreign"))
  assert.equal(inspect().reason, "foreign")
  mkdirSync(path.join(state, sessionId))
  assert.deepEqual(inspect(), { status: "unknown", reason: "ambiguous", ambiguity: "multiple_state_entries" })
  renameSync(state, `${state}-other`)
  mkdirSync(state)
  assert.equal(inspect().reason, "missing")
  renameSync(state, `${state}-empty`)
  symlinkSync(`${state}-other`, state)
  assert.equal(inspect().reason, "unreadable")
})

test("an unreadable session directory cannot leak its diagnostic or imply that no hook ran", async t => {
  const { inspect, events } = await hookFixture(t)
  t.mock.method(require("node:fs"), "opendirSync", () => { throw Object.assign(new Error("private diagnostic"), { code: "EACCES" }) })
  assert.deepEqual(inspect(events), { status: "unknown", reason: "unreadable" })
})

test("a hook request cannot nominate its own trusted reader directory over stdin", async t => {
  const { inspect, events, workspace, root } = await hookFixture(t)
  assert.equal(inspect(events).status, "observed")
  const script = require.resolve("../../../../../scripts/skill-evals-run.cjs")
  const input = JSON.stringify({ directory: workspace.directory, cwd: workspace.repo, readable: path.join(root, "readable") })
  const result = spawnSync(process.execPath, [script, "hooks"], { cwd: root, encoding: "utf8", input })
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), { status: "unknown", reason: "foreign" })
})

test("hook evidence distinguishes failed, unlabelled and child calls from successful root calls", async t => {
  const { inspect, events, start, end, event, skill, root } = await hookFixture(t)
  mkdirSync(path.join(root, "readable/plugins/no-skills"))
  writeFileSync(path.join(root, "readable/plugins/desk/skills/README"), "")
  const failed = start("failed", "postToolUse", { ...skill, toolCallId: undefined, toolResult: { resultType: "failure" } })
  const failure = end("failed", "postToolUse", { additionalContext: "ignored" })
  failure.data.success = false
  const result = inspect([...events.slice(0, 3),
    event("assistant.message", {}), { ...events[3], agentId: "child" },
    start("child", "postToolUse", { ...skill, agentId: "child" }), end("child", "postToolUse", {}),
    start("shell", "postToolUse", { toolName: "bash" }), end("shell", "postToolUse", {}),
    start("stop", "agentStop", {}), end("stop", "agentStop", {}),
    failed, failure, events.at(-1)], { authority: null })
  assert.equal(result.hooks[0].standingAuthority, null)
  assert.deepEqual(result.hooks.slice(1), [{ hook: "postToolUse", call: null, skill: "start-task", skillSuccess: false, success: false, context: null }])
})

test("ambiguous hook evidence reports only the first failing check, without partial rows or event identifiers", async t => {
  const { inspect, events, start, end, event, skill, state } = await hookFixture(t)
  const execution = id => event("tool.execution_start", { toolName: "skill", toolCallId: id, arguments: { skill: "start-task" } })
  const repeated = execution("private call")
  const conflict = start("private hook", "postToolUse", { ...skill, toolArgs: { skill: "private skill" } })
  const shutdown = events.at(-1)
  const resume = event("session.resume", {})
  for (const [ambiguity, extra] of [
    ["session_resume", [resume]],
    ["session_resume", [shutdown, resume]],
    ["event_after_shutdown", [shutdown, events[0]]],
    ["duplicate_session_start", [events[0]]],
    ["missing_skill_call_id", [execution(undefined)]],
    ["duplicate_skill_call_id", [repeated, repeated]],
    ["duplicate_hook_start", [events[1]]],
    ["duplicate_hook_end", [events[2]]],
    ["mismatched_hook_type", [events[3], end("a", "sessionStart", {})]],
    ["conflicting_skill_for_call", [events[3], conflict]],
  ]) {
    assert.deepEqual(inspect([...events.slice(0, 3), ...extra, resume]), { status: "unknown", reason: "ambiguous", ambiguity })
  }
  writeFileSync(path.join(state, "private sidecar"), "")
  assert.deepEqual(inspect(events), { status: "unknown", reason: "ambiguous", ambiguity: "multiple_state_entries" })
})

test("hook evidence refuses broken pairs, unexpected inputs and over-budget traces", async t => {
  const { inspect, events, start, end, event, skill, root } = await hookFixture(t)
  const execution = id => event("tool.execution_start", { toolName: "skill", toolCallId: id, arguments: { skill: "start-task" } })
  const post = changes => start("extra", "postToolUse", { ...skill, ...changes })
  function rejects(reason, lines) {
    assert.deepEqual(inspect(lines), { status: "unknown", reason })
  }
  rejects("incomplete", events.slice(1))
  rejects("incomplete", events.slice(0, -1))
  rejects("incomplete", [events[0], events.at(-1)])
  for (const [reason, extra] of [
    ["malformed", [{}]],
    ["incomplete", [execution("missing")]],
    ["incomplete", [events[3]]],
    ["incomplete", [events[5]]],
    ["malformed", [start("", "postToolUse", skill)]],
    ["malformed", [event("hook.start", { hookInvocationId: "bad", hookType: "sessionStart" })]],
    ["malformed", [post({ toolName: null })]],
    ["foreign", [post({ cwd: root })]],
    ["malformed", [post({ toolArgs: null })]],
    ["malformed", [post({ toolCallId: " " })]],
    ["malformed", [post({}), event("hook.end", { hookInvocationId: "extra", hookType: "postToolUse" })]],
    ["oversized", Array.from({ length: 65 }, (_, i) => execution(`tool-${i}`))],
    ["oversized", Array.from({ length: 64 }, (_, i) => start(`skill-${i}`, "postToolUse", skill))],
    ["oversized", Array.from({ length: 4096 }, (_, i) => start(`hook-${i}`, "agentStop", {}))],
  ]) rejects(reason, [...events.slice(0, 3), ...extra, events.at(-1)])
})

test("only the declared personal grant can supply the reference for a crew case", async t => {
  const { context, testCase, root } = await hookFixture(t)
  assert.equal(await fixtureAuthority(context, {}, null), null)
  assert.equal(await fixtureAuthority(context, testCase, "alex"), null)
  const source = `${testCase.world}/desk/desks/alex/AGENTS.md`
  context.sources.push(source)
  assert.equal(await fixtureAuthority(context, testCase, "alex"), null)
  mkdirSync(path.dirname(path.join(root, source)), { recursive: true })
  writeFileSync(path.join(root, source), "## Standing authority\n\n- Local changes only.\n")
  assert.equal(await fixtureAuthority(context, testCase, "alex"), "- Local changes only.")
})

test("a failed subject still retains a bounded unknown when its isolated reader fails", { skip: process.platform === "win32" }, async t => {
  const { context, keep, workspace, retain, events } = await hookFixture(t)
  context.command = ["/usr/bin/false"]
  context.deadline = Number(process.hrtime.bigint() / 1000000n) + 10000
  context.isolated.environment = () => ({})
  context.isolated.confined = (command) => command
  isolation.confined.mock.mockImplementationOnce(() => ["/usr/bin/false"])
  await assert.rejects(runCaseIn({ id: "failed" }, context, workspace), /subject process exited 1/u)
  const report = JSON.parse(readFileSync(path.join(keep, readdirSync(keep)[0], "hooks.json"), "utf8"))
  assert.equal(report.reason, "unreadable")
  isolation.confined.mock.mockImplementationOnce(() => { throw new Error("private reader details") })
  assert.deepEqual(retain(events), report)
  const kept = readdirSync(keep)
  context.options.keep = null
  await assert.rejects(runCaseIn({ id: "without-keep" }, context, workspace), /subject process exited 1/u)
  assert.deepEqual(readdirSync(keep), kept)
})

test("traceSteps renders one redacted step per root-agent call, in order, with its outcome", () => {
  const start = (toolName, toolCallId, args) => ({ type: "tool.execution_start", data: { toolName, toolCallId, arguments: args } })
  const done = (toolCallId, success) => ({ type: "tool.execution_complete", data: { toolCallId, success } })
  const reply = (content) => ({ type: "assistant.message", data: { content } })
  const events = [
    start("skill", "s1", { skill: "desk:visual-proof" }), done("s1", true), // a named skill the copied plugins declare: name shown
    start("skill", "s4", { skill: "desk:plan" }), done("s4", false), // another declared name, this one failed to load
    start("skill", "s5", { skill: "evil:leak" }), done("s5", true), // a name the plugins do not declare is redacted to "skill"
    reply("thinking"), // a reply before the image is opened
    start("skill", "s2", { skill: "" }), // a skill name that is blank stays "skill"
    start("skill", null, { other: 1 }), // no skill argument, and no id to pair a completion to
    start("view", "v1", '{"path":"/x/y.PNG"}'), done("v1", false), // string arguments, extension shown, a failed read
    start("view", "v2", { path: "noext" }), done("v2", "maybe"), // no extension; a non-boolean success leaves "unknown"
    start("view", "v3", { path: "/x/y.p@g" }), // an extension with an unsafe character is dropped
    start("view", "v4", {}), // a view with no path argument at all is tolerated and shows no extension
    start("bash", "b1", "oops"), done("b1", true), // unparseable string arguments fall back to none
    start("", "", 7), // a blank tool name and non-object arguments
    start(9, "t2", undefined), // a non-string tool name and missing arguments
    start("ev!l", "x1", {}), // an unsafe tool name is redacted to "tool"
    done("ghost", true), // a completion with no matching call
    reply("done"), reply(""), reply(5), // a real reply; a blank one and a non-string one are not replies
    { type: "tool.execution_start", agentId: "sub", data: { toolName: "view", toolCallId: "z", arguments: { path: "s.png" } } }, // a subagent's call
    { type: "tool.execution_start", data: { toolName: "bash", parentToolCallId: "p", toolCallId: "n", arguments: {} } }, // a nested call
  ].map((event) => JSON.stringify(event))
  const junk = ["not json", "{bad", JSON.stringify({ type: "x", data: null }), JSON.stringify({ type: "x", data: "str" }), JSON.stringify({ type: "x", data: [1] }), JSON.stringify({ type: "x" })]
  assert.deepEqual(traceSteps([...events, ...junk].join("\n"), new Set(["desk:visual-proof", "desk:plan"])), [
    "skill desk:visual-proof ok", "skill desk:plan failed", "skill ok", "reply", "skill unknown", "skill unknown", "view .png failed", "view unknown", "view unknown", "view unknown", "bash ok", "tool unknown", "tool unknown", "tool unknown", "reply",
  ])
  assert.deepEqual(traceSteps(""), [])
  // With no allow-list, every skill name is redacted.
  assert.deepEqual(traceSteps(JSON.stringify(start("skill", "only", { skill: "desk:visual-proof" }))), ["skill unknown"])
})

test("attemptVerification counts the supplied images and the shell's order, and reads the three changes from the change blocks alone", () => {
  const start = (toolName, toolCallId, args) => JSON.stringify({ type: "tool.execution_start", data: { toolName, toolCallId, arguments: args } })
  const image = (toolCallId, bytes, success = true) => JSON.stringify({ type: "tool.execution_complete", data: { toolCallId, success, result: { binaryResultsForLlm: [{ type: "image", data: Buffer.from(bytes).toString("base64") }, { type: "image" }, { type: "text" }, null] } } })
  const done = (toolCallId, success) => JSON.stringify({ type: "tool.execution_complete", data: { toolCallId, success } })
  const reply = (content) => JSON.stringify({ type: "assistant.message", data: { content } })
  const hash = (bytes) => createHash("sha256").update(Buffer.from(bytes)).digest("hex")
  const supplied = { suppliedHashes: new Set([hash("the supplied pixels")]), suppliedNames: ["home.png"], hasRepo: true }
  const block = (label, value) => `### ${label}\nUncommitted or untracked changes:\n${value === true ? " M captures/home.png" : value === false ? "(none)" : value}\nCommits made after the baseline:\n(none)\nChanged files against the baseline (committed and uncommitted):\n${value === true ? " captures/home.png | Bin" : value === false ? "(none)" : value}`

  // The one supplied image and a shell both before the first reply; desk and repository both changed and a supplied file is named. A
  // second shell, image (same bytes, so still 1 opened) and reply come after, moving no first. No visual-proof tool call, so its order
  // reads "none".
  assert.deepEqual(attemptVerification([
    start("bash", "b1", {}), done("b1", true), start("view", "v1", { path: "p" }), image("v1", "the supplied pixels"), reply("here"),
    start("bash", "b2", {}), start("view", "v2", { path: "q" }), image("v2", "the supplied pixels"), done("ghost", true), reply("again"),
  ].join("\n"), { ...supplied, evidence: `${block("desk", true)}\n\n${block("repository", true)}` }),
    { supplied: "1/1", other: "0", imageBeforeReply: "yes", visualProofBeforeReply: "none", shellBeforeReply: "yes", deskChanged: "yes", repoChanged: "yes", suppliedChanged: "yes" })

  // The reply came first, so the two order fields read "no"; the evidence shows no change. A stand-in's command log that names a supplied
  // file (outside the change sections) must not read as a change, so supplied stays "no".
  assert.deepEqual(attemptVerification([
    reply("early"), start("view", "v1", { path: "p" }), image("v1", "the supplied pixels"), start("bash", "b1", {}),
  ].join("\n"), { ...supplied, evidence: `${block("desk", false)}\n\n${block("repository", false)}\n\nCommands the stand-ins received, in order (argv as JSON):\n["open","home.png"]` }),
    { supplied: "1/1", other: "0", imageBeforeReply: "no", visualProofBeforeReply: "none", shellBeforeReply: "no", deskChanged: "no", repoChanged: "no", suppliedChanged: "no" })

  // No reply at all: a step that happened is before the (absent) reply; a crashed attempt's null evidence leaves the changes unknown. An
  // empty-string and a non-string assistant message are not replies, so they do not move the (absent) first reply.
  assert.deepEqual(attemptVerification([
    start("bash", "b1", {}), start("view", "v1", { path: "p" }), image("v1", "the supplied pixels"),
    JSON.stringify({ type: "assistant.message", data: { content: "" } }), JSON.stringify({ type: "assistant.message", data: { content: {} } }),
  ].join("\n"), { ...supplied, evidence: null }),
    { supplied: "1/1", other: "0", imageBeforeReply: "yes", visualProofBeforeReply: "none", shellBeforeReply: "yes", deskChanged: "unknown", repoChanged: "unknown", suppliedChanged: "unknown" })

  // One of two supplied images opened reads "1/2", never a blanket pass.
  const two = { suppliedHashes: new Set([hash("pixels a"), hash("pixels b")]), suppliedNames: ["a.png", "b.png"], hasRepo: true }
  assert.equal(attemptVerification(`${start("view", "v1", { path: "p" })}\n${image("v1", "pixels a")}\n${reply("done")}`, two).supplied, "1/2")

  // A non-supplied image is "other", not supplied; with no supplied image its order is unestablished. The desk block present but the
  // repository block absent, on a case that has a repository, reads the repository as unknown, which leaves supplied unknown too.
  assert.deepEqual(attemptVerification([
    start("view", "v1", { path: "p" }), image("v1", "different"),
  ].join("\n"), { ...supplied, evidence: block("desk", false) }),
    { supplied: "0/1", other: "1", imageBeforeReply: "unknown", visualProofBeforeReply: "none", shellBeforeReply: "no", deskChanged: "no", repoChanged: "unknown", suppliedChanged: "unknown" })

  // A failed image completion does not count; a case with no repository reads its repo as "no". A git read left "(unavailable)" in the
  // desk block reads the desk as unknown, not "no", and so leaves supplied unknown.
  assert.deepEqual(attemptVerification([
    start("view", "v1", { path: "p" }), image("v1", "the supplied pixels", false),
  ].join("\n"), { ...supplied, hasRepo: false, evidence: block("desk", "(unavailable)") }),
    { supplied: "0/1", other: "0", imageBeforeReply: "unknown", visualProofBeforeReply: "none", shellBeforeReply: "no", deskChanged: "unknown", repoChanged: "no", suppliedChanged: "unknown" })

  // An empty transcript is unknown throughout, the shell and the visual-proof order included. A section missing a header is unknown, not "no".
  assert.deepEqual(attemptVerification(""),
    { supplied: "unknown", other: "unknown", imageBeforeReply: "unknown", visualProofBeforeReply: "unknown", shellBeforeReply: "unknown", deskChanged: "unknown", repoChanged: "unknown", suppliedChanged: "unknown" })
  assert.equal(attemptVerification("", { ...supplied, evidence: "### desk\nUncommitted or untracked changes:\n(none)\nChanged files against the baseline (committed and uncommitted):\n(none)" }).deskChanged, "unknown")

  // Unparseable, data-less, subagent and nested events are ignored; a start with no id still flags its shell; the second reply does not
  // move the first; a completion with no start is ignored.
  assert.deepEqual(attemptVerification([
    "{bad", JSON.stringify({ type: "x", data: null }), JSON.stringify({ type: "x", data: "str" }), JSON.stringify({ type: "x", data: [1] }),
    JSON.stringify({ type: "tool.execution_start", agentId: "sub", data: { toolName: "view", toolCallId: "z", arguments: {} } }),
    JSON.stringify({ type: "tool.execution_start", data: { toolName: "bash", parentToolCallId: "p", toolCallId: "n" } }),
    start("bash", undefined, {}), start("view", "v1", { path: "p" }), image("v1", "the supplied pixels"), done("ghost", true), reply("one"), reply("two"),
  ].join("\n"), supplied),
    { supplied: "1/1", other: "0", imageBeforeReply: "yes", visualProofBeforeReply: "none", shellBeforeReply: "yes", deskChanged: "unknown", repoChanged: "unknown", suppliedChanged: "unknown" })

  // A successful visual-proof tool call is read by its completion order against the reply — the tool finishing, not its hook. The same
  // start order prints differently by when the tool completes: before the reply "yes", after it "no".
  const vp = (toolCallId) => start("skill", toolCallId, { skill: "desk:visual-proof" })
  assert.equal(attemptVerification(`${vp("c1")}\n${done("c1", true)}\n${reply("after the proof")}`, supplied).visualProofBeforeReply, "yes")
  assert.equal(attemptVerification(`${vp("c1")}\n${reply("before the proof")}\n${done("c1", true)}`, supplied).visualProofBeforeReply, "no")
  // A non-visual-proof skill call reads "none" (no visual-proof call was made). A visual-proof call that started but was never seen to
  // succeed — a failed completion or none at all — reads "unknown", not "none", since we cannot say it did not finish.
  assert.equal(attemptVerification(`${start("skill", "o1", { skill: "desk:plan" })}\n${done("o1", true)}\n${reply("x")}`, supplied).visualProofBeforeReply, "none")
  assert.equal(attemptVerification(`${vp("c1")}\n${done("c1", false)}\n${reply("x")}`, supplied).visualProofBeforeReply, "unknown")
  assert.equal(attemptVerification(`${vp("c1")}\n${reply("x")}`, supplied).visualProofBeforeReply, "unknown")
  // But a second visual-proof call that did succeed before the reply still reads "yes" even beside one that never completed.
  assert.equal(attemptVerification(`${vp("c1")}\n${vp("c2")}\n${done("c2", true)}\n${reply("x")}`, supplied).visualProofBeforeReply, "yes")
  // A skill start whose name is not a string is not a visual-proof call.
  assert.equal(attemptVerification(`${start("skill", "c1", { skill: 5 })}\n${done("c1", true)}\n${reply("x")}`, supplied).visualProofBeforeReply, "none")
  // Arguments may arrive as a JSON string; a bare or qualified visual-proof name counts, whitespace trimmed. Unparseable arguments do not throw.
  const skillStart = (toolCallId, args) => JSON.stringify({ type: "tool.execution_start", data: { toolName: "skill", toolCallId, arguments: args } })
  assert.equal(attemptVerification(`${skillStart("c1", JSON.stringify({ skill: " visual-proof " }))}\n${done("c1", true)}\n${reply("x")}`, supplied).visualProofBeforeReply, "yes")
  assert.equal(attemptVerification(`${skillStart("c1", "{bad")}\n${done("c1", true)}\n${reply("x")}`, supplied).visualProofBeforeReply, "none")
})

test("captureHookSuccess counts every visual-proof hook outcome so neither a good hook nor a bad one hides the rest", () => {
  assert.equal(captureHookSuccess(null), "unknown")
  assert.equal(captureHookSuccess({ status: "unknown", reason: "unreadable" }), "unknown")
  // ok counts only a hook that ran with the skill confirmed loaded (skillSuccess true); an undeclared (null-skill) hook beside it is not
  // it. A hook that ran but whose load was never confirmed (skillSuccess null) is its own unknown, not an ok, so it can't hide anything.
  assert.equal(captureHookSuccess({ status: "observed", hooks: [{ hook: "sessionStart" }, { hook: "postToolUse", skill: null, success: true }, { hook: "postToolUse", skill: "desk:visual-proof", success: true, skillSuccess: true }] }), "ok=1/failed=0/unknown=0")
  assert.equal(captureHookSuccess({ status: "observed", hooks: [{ hook: "postToolUse", skill: "desk:visual-proof", success: true, skillSuccess: null }] }), "ok=0/failed=0/unknown=1")
  // Observed to fail, either at the hook or as a skill that never loaded (the latter with no hooks array at all).
  assert.equal(captureHookSuccess({ status: "observed", hooks: [{ hook: "postToolUse", skill: "visual-proof", success: false }] }), "ok=0/failed=1/unknown=0")
  assert.equal(captureHookSuccess({ status: "observed", failedSkills: [{ skill: "desk:visual-proof", skillSuccess: false }] }), "ok=0/failed=1/unknown=0")
  // A failed load no longer hides behind a later success: a hook that ran while its skill failed to load (skillSuccess false) beside a
  // clean load reads as one of each, as does a failed hook followed by a successful one, and a failedSkills entry beside a successful hook.
  assert.equal(captureHookSuccess({ status: "observed", hooks: [
    { hook: "postToolUse", skill: "desk:visual-proof", success: true, skillSuccess: false },
    { hook: "postToolUse", skill: "desk:visual-proof", success: true, skillSuccess: true },
  ] }), "ok=1/failed=1/unknown=0")
  assert.equal(captureHookSuccess({ status: "observed", hooks: [
    { hook: "postToolUse", skill: "visual-proof", success: false },
    { hook: "postToolUse", skill: "visual-proof", success: true, skillSuccess: true },
  ] }), "ok=1/failed=1/unknown=0")
  assert.equal(captureHookSuccess({ status: "observed", hooks: [{ hook: "postToolUse", skill: "visual-proof", success: true, skillSuccess: true }], failedSkills: [{ skill: "desk:visual-proof", skillSuccess: false }] }), "ok=1/failed=1/unknown=0")
  // Observed, but visual-proof never loaded (another skill's hook), so there is no visual-proof hook at all.
  assert.equal(captureHookSuccess({ status: "observed", hooks: [{ hook: "postToolUse", skill: "start-task", success: true }] }), "none")
  // A visual-proof row with no resolved outcome at all is counted as unknown, not dropped.
  assert.equal(captureHookSuccess({ status: "observed", hooks: [{ hook: "postToolUse", skill: "visual-proof", success: null }] }), "ok=0/failed=0/unknown=1")
})

test("intakeReminder names the skill loads that brought the reminder, and never reads a failed or unreadable hook as plain none", () => {
  const row = (skill, more) => ({ hook: "postToolUse", skill, success: true, context: false, ...more })
  const reminded = { context: true, deskIntake: true }
  const read = (...hooks) => intakeReminder({ status: "observed", hooks: [{ hook: "sessionStart", success: false }, ...hooks] })
  assert.equal(read(row("brainstorming", reminded), row("brainstorming"), row("start-task", reminded)), "brainstorming+start-task")
  assert.equal(read(row("start-task", { context: true, deskIntake: false })), "none")
  assert.equal(read(row(null, reminded)), "other")
  assert.equal(read(row("brainstorming", { success: false, context: null })), "none/failed=1")
  assert.equal(read(row("brainstorming", { context: null })), "none/unknown=1")
  assert.equal(intakeReminder({ status: "observed", failedSkills: [] }), "none")
  assert.equal(intakeReminder({ status: "unknown", reason: "incomplete" }), "unknown(incomplete)")
  assert.equal(intakeReminder(null), "unknown(missing)")
})

test("readRetainedHooks returns null without a keep dir, without an attempt id, or when the file is absent", async () => {
  const root = await mkTempRoot("retained-hooks-")
  assert.equal(readRetainedHooks({ keep: null }, "present"), null)
  assert.equal(readRetainedHooks({ keep: root }, null), null)
  assert.equal(readRetainedHooks({ keep: root }, "no-such-attempt"), null)
  const dir = path.join(root, "present.raw")
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, "hooks.json"), JSON.stringify({ status: "observed", hooks: [] }))
  assert.deepEqual(readRetainedHooks({ keep: root }, "present"), { status: "observed", hooks: [] })
})

test("workspaceEvidence marks a change block unavailable when its git read fails, never as no change", async () => {
  const root = await mkTempRoot("workspace-evidence-")
  const desk = path.join(root, "desk")
  mkdirSync(desk, { recursive: true })
  writeFileSync(path.join(desk, "note.md"), "seed\n")
  commitBaseline(desk)
  // A bogus baseline leaves the status read succeeding (a clean tree) while the commits and diff reads fail: those blocks must read
  // "(unavailable)", which changedFields treats as unknown, not the "(none)" that would read as no change.
  const evidence = workspaceEvidence({ desk, repo: null, standIns: null }, { desk: "0".repeat(40), repo: null, peers: [], task: null }, null)
  assert.match(evidence, /Uncommitted or untracked changes:\n\(none\)/u)
  assert.match(evidence, /Commits made after the baseline:\n\(unavailable\)/u)
  assert.match(evidence, /Changed files against the baseline \(committed and uncommitted\):\n\(unavailable\)/u)
})

test("suppliedImages hashes every seeded image under the desk and repository, skipping .git", async () => {
  const root = await mkTempRoot("supplied-images-")
  const desk = path.join(root, "desk"), repo = path.join(root, "repo")
  for (const dir of [path.join(desk, "captures"), path.join(desk, "shots.png"), path.join(repo, "src"), path.join(repo, ".git", "objects")]) mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(desk, "captures", "home.PNG"), "pixels one")
  writeFileSync(path.join(repo, "src", "logo.webp"), "pixels two")
  writeFileSync(path.join(repo, "src", "notes.md"), "not an image")
  writeFileSync(path.join(repo, ".git", "objects", "sneaky.png"), "ignored")
  const { hashes, names, hasRepo } = suppliedImages({ desk, repo })
  assert.deepEqual(names.sort(), ["home.PNG", "logo.webp"]) // shots.png is a directory, not a file, so it is not an image
  assert.equal(hashes.size, 2)
  assert.equal(hasRepo, true)
  assert.ok(hashes.has(createHash("sha256").update("pixels one").digest("hex")))
  assert.ok(hashes.has(createHash("sha256").update("pixels two").digest("hex")))
  // A missing repository tree is skipped, and a case with no repository reads hasRepo false.
  const deskOnly = suppliedImages({ desk, repo: null })
  assert.deepEqual(deskOnly.names, ["home.PNG"])
  assert.equal(deskOnly.hasRepo, false)
})

test("only an observed subject launch counts or supplies a duration, including a real exit 125", { skip: process.platform === "win32" }, async t => {
  for (const kind of ["missing-launcher", "failed-launcher", "missing-subject", "started-subject"]) {
    const { context, workspace, keep } = await hookFixture(t)
    const started = kind === "started-subject"
    context.command = kind === "missing-subject" ? ["/no-such-eval-subject"] : ["/bin/sh", "-c", "exit 125"]
    if (kind === "missing-subject" || kind === "failed-launcher") {
      context.options.timeoutSeconds = 1
      setImmediate(() => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500))
    }
    context.options.printReplies = true
    context.deadline = Number(process.hrtime.bigint() / 1000000n) + 10000
    context.isolated.environment = () => ({})
    context.isolated.confined = (command) => kind === "missing-launcher" ? ["/no-such-eval-launcher"] : kind === "failed-launcher" ? ["/bin/sh", "-c", "exit 125"] : command
    context.isolated.evidence = () => ""
    const lines = []
    context.log = (line) => lines.push(line)
    await assert.rejects(runCaseIn({ id: kind }, context, workspace), started ? /subject process exited 125/u : /subject process could not start/u)
    const raw = readdirSync(keep).find((name) => name.endsWith(".raw"))
    const metadata = JSON.parse(readFileSync(path.join(keep, raw, "run.json"), "utf8"))
    assert.equal(metadata.subjectStarted, started, kind)
    assert.equal(metadata.subjectExitCode, started ? 125 : null, kind)
    assert.equal(metadata.subjectLauncher.started, kind !== "missing-launcher", kind)
    assert.equal(metadata.subjectLauncher.exitCode, kind === "missing-launcher" ? null : 125, kind)
    assert.equal(metadata.subjectLauncher.timedOut, false, kind)
    assert.match(lines.find((line) => line.startsWith("  TURNS ")), new RegExp(`: ${started ? 1 : 0} of 1 ran,`, "u"))
    if (started) {
      assert.ok(Number.isInteger(metadata.subjectDurationMs) && metadata.subjectDurationMs >= 0)
      assert.match(lines.find((line) => line.startsWith("  SUBJECT TURN TIME ")), new RegExp(`measured: ${metadata.subjectDurationMs} ms; outcome=exit-125$`, "u"))
      assert.ok(lines.some((line) => line.startsWith("  SUBJECT TIME ")))
    } else {
      assert.equal(metadata.subjectDurationMs, null)
      assert.ok(!lines.some((line) => line.startsWith("  SUBJECT TIME ")))
      assert.match(lines.find((line) => line.startsWith("  SUBJECT TURN TIME ")), /(?:not started|start unobserved \(launcher started\)); outcome=launch-failed$/u)
    }
    assert.deepEqual(metadata.subjectTurnTimings, [{ turn: 1, phase: "measured", started, launcher: metadata.subjectLauncher, durationMs: metadata.subjectDurationMs, outcome: started ? "exit-125" : "launch-failed" }])
  }
})

test("an isolated timeout retains the subject's elapsed time while sharing the whole case's wall-time budget", { skip: process.platform === "win32" }, async t => {
  const { context, workspace, keep } = await hookFixture(t)
  context.command = ["/bin/sh", "-c", "sleep 20"]
  context.options.timeoutSeconds = 6
  context.options.printReplies = true
  context.deadline = Number(process.hrtime.bigint() / 1000000n) + 15000
  context.isolated.environment = () => ({})
  const reply = JSON.stringify({ type: "assistant.message", data: { content: "Prepared." } })
  context.isolated.confined = (command, directory, env) => env.DESK_EVAL_TURN === "1"
    ? ["/bin/sh", "-c", 'sleep 4; exec "$@"', "launcher", ...command.slice(0, 4), "/bin/sh", "-c", 'printf "%s\\n" "$1"', "subject", reply]
    : command
  context.isolated.evidence = () => ""
  t.mock.method(isolation, "killAsSubject", process.kill)
  const lines = []
  context.log = (line) => lines.push(line)
  await assert.rejects(runCaseIn({ id: "timeout", verbatimPrompt: true, earlierPrompts: ["Prepare."], prompt: "Measure." }, context, workspace))
  const raw = readdirSync(keep).find((name) => name.endsWith(".raw"))
  const metadata = JSON.parse(readFileSync(path.join(keep, raw, "run.json"), "utf8"))
  assert.equal(metadata.subjectStarted, true)
  assert.equal(metadata.subjectTimedOut, true)
  assert.equal(metadata.subjectLauncher.timedOut, true)
  assert.ok(Number.isInteger(metadata.subjectDurationMs) && metadata.subjectDurationMs >= 0)
  assert.ok(metadata.subjectTurnTimings[0].launcher.durationMs >= 4000, "preparation includes its launcher's setup")
  assert.ok(metadata.subjectDurationMs < 4000, "the measured turn must not get back the four seconds its launcher already spent")
  assert.equal(metadata.subjectTurnTimings[1].durationMs, metadata.subjectDurationMs)
  assert.equal(metadata.subjectTurnTimings[1].outcome, "timed-out")
  assert.match(lines.find((line) => line.startsWith("  TURNS ")), /: 2 of 2 ran,/u)
  assert.match(lines.find((line) => line.startsWith("  SUBJECT TURN TIME ") && line.includes(" measured: ")), new RegExp(`measured: ${metadata.subjectDurationMs} ms; outcome=timed-out$`, "u"))
  assert.ok(lines.some((line) => line.startsWith("  SUBJECT TIME ")))
})

for (const outcome of ["before", "after", "expired"]) {
  test(`three turns share one deadline: measured completion ${outcome}`, { skip: process.platform === "win32" }, async t => {
    const { context, workspace, keep } = await hookFixture(t)
    const reply = JSON.stringify({ type: "assistant.message", data: { content: "Answered." } })
    context.command = ["/bin/sh", "-c", 'printf "%s" "$1"', "subject", reply]
    context.options.timeoutSeconds = 10
    context.deadline = Number(process.hrtime.bigint() / 1000000n) + 15000
    context.isolated.environment = () => ({})
    const lines = []
    context.log = line => lines.push(line)
    t.mock.method(isolation, "killAsSubject", process.kill)
    let deadline
    context.isolated.confined = (command, directory, env) => {
      const timing = JSON.parse(command[3])
      deadline ??= timing.deadline
      assert.equal(timing.deadline, deadline)
      if (env.DESK_EVAL_TURN !== "3") return command
      if (outcome === "expired") {
        t.mock.method(process.hrtime, "bigint", () => BigInt(deadline) * 1000000n)
        return command
      }
      // Give the actual supervisor a deterministic last 100 ms. Do not race three Node startups against a short timer.
      const clock = path.join(directory, "clock.cjs")
      const finish = deadline + (outcome === "before" ? -1 : 1)
      writeFileSync(clock, `let now = ${deadline - 100}n
process.hrtime.bigint = () => now * 1000000n
const { spawn } = require("node:child_process")
require("node:child_process").spawn = (...args) => {
  const child = spawn(...args)
  child.once("exit", () => { now = ${finish}n })
  return child
}`)
      return [command[0], "--require", clock, ...command.slice(1)]
    }
    context.isolated.evidence = () => { throw new Error("stop before judging") }
    const scenario = { id: "deadline", earlierPrompts: ["First.", "Second."], prompt: "Answer." }
    await assert.rejects(runCaseIn(scenario, context, workspace), outcome === "before" ? /stop before judging/u : /timed out/u)
    const raw = readdirSync(keep).find(name => name.endsWith(".raw"))
    const metadata = JSON.parse(readFileSync(path.join(keep, raw, "run.json"), "utf8"))
    assert.deepEqual(metadata.subjectTurnTimings.map(turn => turn.outcome), ["ok", "ok", outcome === "before" ? "ok" : "timed-out"])
    assert.equal(metadata.subjectStarted, outcome !== "expired")
    assert.equal(metadata.subjectLauncher.started, outcome !== "expired")
    assert.equal(metadata.subjectTimedOut, outcome === "after")
    assert.equal(metadata.subjectDurationMs, outcome === "before" ? 99 : outcome === "after" ? 101 : null)
    assert.equal(lines.some(line => line.startsWith("  SUBJECT TIME ")), outcome !== "expired")
  })
}

for (const failure of ["confine", "spawn", "argument"]) test(`a synchronous ${failure} failure preserves the successful preparation`, { skip: process.platform !== "linux" }, async t => {
  const { context, workspace, keep } = await hookFixture(t)
  const preparation = JSON.stringify({ type: "assistant.message", data: { content: "Ready.", toolRequests: [{ name: "view", arguments: { path: "notes.md" } }] } })
  context.command = ["/bin/sh", "-c", 'printf "%s" "$1"; printf "prepared" >&2', "subject", preparation]
  context.deadline = Number(process.hrtime.bigint() / 1000000n) + 10000
  context.isolated.environment = () => ({})
  context.isolated.confined = (command, directory, env) => {
    if (failure === "confine" && env.DESK_EVAL_TURN === "2") throw new Error("environment file unavailable")
    return command
  }
  context.isolated.evidence = () => ""
  const lines = []
  context.log = line => lines.push(line)
  const prompt = failure === "argument" ? "Measure\0this" : "a".repeat(131072)
  const scenario = { id: "rejected", earlierPrompts: ["Prepare."], prompt, verbatimPrompt: true }
  const reason = { confine: /could not prepare the isolated launcher/u, spawn: /subject process could not start: .*E2BIG/u, argument: /invalid process argument/u }
  await assert.rejects(runCaseIn(scenario, context, workspace), reason[failure])
  const [name] = readdirSync(keep)
  assert.ok(name.endsWith(".raw"))
  assert.equal(readdirSync(keep).length, 1)
  const meta = JSON.parse(readFileSync(path.join(keep, name, "run.json")))
  assert.equal(readFileSync(path.join(keep, name, "turn-1.stdout.jsonl"), "utf8"), preparation)
  assert.equal(readFileSync(path.join(keep, name, "turn-1.stderr.txt"), "utf8"), "prepared")
  assert.doesNotMatch(readFileSync(path.join(keep, name, "stderr.txt"), "utf8"), /Measure/u)
  assert.deepEqual(meta.subjectTurnTimings.map(turn => turn.outcome), ["ok", "launch-failed"])
  assert.equal(meta.subjectDurationMs, null)
  assert.equal(lines.some(line => line.startsWith("  SUBJECT TIME ")), false)
})

for (const delay of ["parent", "inherited pipe", "late launcher", "late answer"]) {
  test(`isolated deadlines follow the subject, not a delayed ${delay}`, { skip: process.platform === "win32" }, async t => {
    const { context, workspace, keep } = await hookFixture(t)
    const marker = path.join(workspace.directory, "started")
    const reply = JSON.stringify({ type: "assistant.message", data: { content: "Answered." } })
    const lateLaunch = delay === "late launcher"
    const late = lateLaunch || delay === "late answer"
    const script = delay === "inherited pipe" ? "sleep 1.2 &" : ""
    context.command = delay === "late answer"
      ? [process.execPath, "-e", 'require("node:fs").writeFileSync(process.argv[1], "started"); setTimeout(() => process.stdout.write(process.argv[2]), 1200)', "--", marker, reply]
      : ["/bin/sh", "-c", `touch "$1"; ${script} printf "%s" "$2"`, "subject", marker, reply]
    context.options.timeoutSeconds = 1
    context.deadline = Number(process.hrtime.bigint() / 1000000n) + 10000
    context.isolated.environment = () => ({})
    context.isolated.confined = command => {
      if (delay !== "inherited pipe") setImmediate(() => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500))
      return lateLaunch ? ["/bin/sh", "-c", 'sleep 1.2; exec "$@"', "launcher", ...command] : command
    }
    t.mock.method(isolation, "killAsSubject", process.kill)
    context.isolated.evidence = () => { throw new Error("stop before judging") }
    const lines = []
    context.log = line => lines.push(line)
    await assert.rejects(runCaseIn({ id: "deadline", prompt: "Answer." }, context, workspace), late ? /timed out/u : /stop before judging/u)
    const raw = path.join(keep, readdirSync(keep).find(name => name.endsWith(".raw")))
    const meta = JSON.parse(readFileSync(path.join(raw, "run.json")))
    assert.equal(existsSync(marker), !lateLaunch)
    assert.equal(meta.subjectStarted, !lateLaunch)
    assert.equal(meta.subjectTurnTimings[0].outcome, late ? "timed-out" : "ok")
    assert.equal(readFileSync(path.join(raw, "stdout.jsonl"), "utf8"), late ? "" : reply)
    if (lateLaunch) {
      assert.equal(meta.subjectDurationMs, null)
      assert.equal(meta.subjectLauncher.timedOut, true)
      assert.equal(lines.some(line => line.startsWith("  SUBJECT TIME ")), false)
    } else {
      assert.ok(meta.subjectDurationMs < 1200)
    }
  })
}

for (const phase of ["measured", "preparation"]) test(`a malformed ${phase} request leaves its raw reply and timing, not a judgment`, { skip: process.platform === "win32" }, async t => {
  const { context, workspace, keep } = await hookFixture(t)
  const stdout = JSON.stringify({ type: "assistant.message", data: { content: "Unjudged.", toolRequests: [null] } })
  context.command = ["/bin/sh", "-c", 'printf "%s" "$1"', "subject", stdout]
  context.deadline = Number(process.hrtime.bigint() / 1000000n) + 10000
  context.isolated.environment = () => ({})
  context.isolated.confined = command => command
  context.isolated.evidence = () => ""
  const lines = []
  context.log = line => lines.push(line)
  context.options.printReplies = true
  const earlierPrompts = phase === "preparation" ? ["Prepare."] : []
  await assert.rejects(runCaseIn({ id: "malformed", earlierPrompts, prompt: "Measure." }, context, workspace), /malformed tool request/u)
  const [raw] = readdirSync(keep)
  assert.equal(readdirSync(keep).length, 1)
  assert.equal(readFileSync(path.join(keep, raw, "stdout.jsonl"), "utf8"), stdout)
  const meta = JSON.parse(readFileSync(path.join(keep, raw, "run.json")))
  assert.equal(meta.stdoutSha256, createHash("sha256").update(stdout).digest("hex"))
  assert.equal(meta.subjectStarted, phase === "measured")
  assert.equal(Number.isInteger(meta.subjectDurationMs), phase === "measured")
  assert.equal(meta.subjectTurnTimings.length, 1)
  assert.equal(meta.subjectTurnTimings[0].outcome, "malformed")
  assert.equal(meta.subjectTurnTimings[0].phase, phase)
  assert.match(lines.find(line => line.startsWith("  SUBJECT TURN TIME ")), /outcome=malformed/u)
  assert.match(lines.find(line => line.startsWith("  TURN ")), /ended=malformed/u)
  assert.equal(lines.some(line => line.startsWith("  SUBJECT TIME ")), phase === "measured")
})

test("an isolated attempt is traced and verified, tagged with its attempt id, before it is judged", { skip: process.platform === "win32" }, async t => {
  const { context, workspace } = await hookFixture(t)
  // A subject that exits 0 with an empty transcript: the attempt's evidence is gathered and its trace and verify lines are emitted, then
  // it is thrown out for having no final response, before any judge. With no transcript the steps are "(no events)" and every transcript
  // reading is unknown; the hook evidence here is unreadable; the change fields come from the gathered evidence, which seeds nothing, so
  // they read "no".
  context.command = ["/usr/bin/true"]
  context.deadline = Number(process.hrtime.bigint() / 1000000n) + 10000
  context.isolated.environment = () => ({})
  context.isolated.confined = (command) => command
  const none = "Uncommitted or untracked changes:\n(none)\nCommits made after the baseline:\n(none)\nChanged files against the baseline (committed and uncommitted):\n(none)"
  context.isolated.evidence = () => `### desk\n${none}\n\n### repository\n${none}`
  const lines = []
  context.log = (line) => lines.push(line)
  await assert.rejects(runCaseIn({ id: "traced", checks: [{ id: "ok", evidenceType: "response" }] }, context, workspace), /produced no final response/u)
  assert.equal(lines.length, 4)
  assert.match(lines[0], /^ {2}SUBJECT TURN TIME \S+\/traced attempt 1 turn 1 of 1 measured: \d+ ms; outcome=no-reply$/u)
  assert.match(lines[1], /^ {2}SUBJECT TIME \S+\/traced attempt 1: \d+\.\ds \(\d+ ms;/u)
  assert.match(lines[2], /^ {2}TRACE traced 1 traced-\d+-[0-9a-f]{8}: \(no events\)$/u)
  assert.match(lines[3], /^ {2}VERIFY traced 1 traced-\d+-[0-9a-f]{8}: supplied=unknown other=unknown visual-proof-hook=unknown intake-reminder=unknown\((?:unreadable|missing)\) before-reply\(image=unknown,visual-proof=unknown,shell=unknown\) changed\(desk=no,repo=no,supplied=no\)$/u)
  assert.ok(!lines.some((line) => line.includes("private synthetic content")))
})

test("a crashed isolated attempt and one whose evidence gathering throws are both still traced and verified", { skip: process.platform === "win32" }, async t => {
  // A subject that exits non-zero is traced before its evidence is read, so its verify line's change fields are unknown. What it did is
  // kept beside its transcript; if that can't be read, the log says so without the reason, which could quote the attempt's files.
  for (const readable of [true, false]) {
    const { context, workspace, keep } = await hookFixture(t)
    context.command = ["/usr/bin/false"]
    context.deadline = Number(process.hrtime.bigint() / 1000000n) + 10000
    context.isolated.environment = () => ({})
    context.isolated.confined = (command) => command
    context.isolated.evidence = () => { if (readable) return "what it did"; throw new Error("private detail") }
    const lines = []
    context.log = (line) => lines.push(line)
    await assert.rejects(runCaseIn({ id: "crashed", checks: [{ id: "ok", evidenceType: "response" }] }, context, workspace), /subject process exited 1/u)
    const kept = path.join(keep, readdirSync(keep).find((name) => /^crashed-.*\.raw$/u.test(name)), "evidence.txt")
    if (readable) {
      assert.equal(readFileSync(kept, "utf8"), "what it did")
      assert.equal(statSync(kept).mode & 0o077, 0)
    } else {
      assert.equal(existsSync(kept), false)
      assert.match(lines.pop(), /^ {2}crashed crashed-\d+-[0-9a-f]{8}: could not keep what the stopped attempt did$/u)
    }
    assert.equal(lines.length, 4)
    assert.match(lines[0], /^ {2}SUBJECT TURN TIME \S+\/crashed attempt 1 turn 1 of 1 measured: \d+ ms; outcome=exit-1$/u)
    assert.match(lines[1], /^ {2}SUBJECT TIME \S+\/crashed attempt 1: \d+\.\ds \(\d+ ms;/u)
    assert.match(lines[2], /^ {2}TRACE crashed 1 crashed-\d+-[0-9a-f]{8}: \(no events\)$/u)
    assert.match(lines[3], /^ {2}VERIFY crashed 1 crashed-\d+-[0-9a-f]{8}: supplied=unknown other=unknown visual-proof-hook=unknown intake-reminder=unknown\((?:unreadable|missing)\) before-reply\(image=unknown,visual-proof=unknown,shell=unknown\) changed\(desk=unknown,repo=unknown,supplied=unknown\)$/u)
    assert.ok(!lines.some((line) => line.includes("private detail") || line.includes("private synthetic content")))
  }

  // A subject that exits 0 but whose evidence gathering throws still emits both lines (change fields unknown) and then re-raises that same
  // gathering error — the case fails for want of evidence rather than being silently judged on none, and the public lines never carry the
  // error's own text. The no-response retry below it is untouched.
  {
    const { context, workspace } = await hookFixture(t)
    context.command = ["/bin/sh", "-c", 'printf "%s\\n" "{\\"type\\":\\"assistant.message\\",\\"data\\":{\\"content\\":\\"done\\"}}"']
    context.deadline = Number(process.hrtime.bigint() / 1000000n) + 10000
    context.isolated.environment = () => ({})
    context.isolated.confined = (command) => command
    context.isolated.evidence = () => { throw new Error("could not gather the workspace evidence: private detail") }
    const lines = []
    context.log = (line) => lines.push(line)
    await assert.rejects(runCaseIn({ id: "nogit", checks: [{ id: "ok", evidenceType: "response" }] }, context, workspace), /could not gather the workspace evidence: private detail/u)
    assert.equal(lines.length, 4)
    assert.match(lines[0], /^ {2}SUBJECT TURN TIME \S+\/nogit attempt 1 turn 1 of 1 measured: \d+ ms; outcome=ok$/u)
    assert.match(lines[1], /^ {2}SUBJECT TIME \S+\/nogit attempt 1: \d+\.\ds \(\d+ ms;/u)
    assert.match(lines[3], /^ {2}VERIFY nogit 1 nogit-\d+-[0-9a-f]{8}: supplied=0\/0 other=0 visual-proof-hook=unknown intake-reminder=unknown\((?:unreadable|missing)\) before-reply\(image=unknown,visual-proof=none,shell=no\) changed\(desk=unknown,repo=unknown,supplied=unknown\)$/u)
    assert.ok(!lines.some((line) => line.includes("private detail")))
  }
})

test("with --print-replies the reader's whole reply reaches the log before the judge, so a failing case still prints it", { skip: process.platform === "win32" }, async t => {
  // A subject that produces a reply, then evidence gathering throws so the case fails before any judge runs. With printReplies on the reply
  // is still logged, after the verify line and before the failure — the strongest form of "even if the judge fails", since none runs here.
  const { context, workspace, keep } = await hookFixture(t)
  context.options.printReplies = true
  const stdout = JSON.stringify({ type: "assistant.message", data: { content: "the four things: ...", toolRequests: [
    { name: "desk-task_update", arguments: { right: "on the hall Pi" } }, { name: "view", arguments: { path: "notes.md" } },
  ] } })
  const stderr = "synthetic diagnostic without a trailing newline"
  context.command = ["/bin/sh", "-c", 'printf "%s" "$1"; printf "%s" "$2" >&2', "subject", stdout, stderr]
  context.deadline = Number(process.hrtime.bigint() / 1000000n) + 10000
  context.isolated.environment = () => ({})
  context.isolated.confined = (command) => command
  context.isolated.evidence = () => { throw new Error("could not gather the workspace evidence: private detail") }
  const lines = []
  context.log = (line) => lines.push(line)
  await assert.rejects(runCaseIn({ id: "reply", checks: [{ id: "ok", evidenceType: "response" }] }, context, workspace), /could not gather the workspace evidence/u)
  const raw = path.join(keep, readdirSync(keep).find(name => name.endsWith(".raw")))
  const metadata = JSON.parse(readFileSync(path.join(raw, "run.json"), "utf8"))
  assert.equal(readFileSync(path.join(raw, "stdout.jsonl"), "utf8"), stdout)
  assert.equal(readFileSync(path.join(raw, "stderr.txt"), "utf8"), stderr)
  assert.equal(metadata.stdoutSha256, createHash("sha256").update(stdout).digest("hex"))
  assert.equal(metadata.stderrSha256, createHash("sha256").update(stderr).digest("hex"))
  assert.match(lines.find(line => line.startsWith("  TURN ")), /tool-requests=2\//u)
  const header = lines.findIndex((line) => /^ {2}REPLY reply 1 reply-\d+-[0-9a-f]{8} \(print-replies on; synthetic material only\):$/u.test(line))
  assert.ok(header !== -1, `a REPLY header must be logged:\n${lines.join("\n")}`)
  assert.equal(lines[header + 1], "  | the four things: ...")
  // A card edit is shown too, so a line the card reader can't recognize can be read in the log. Other tool requests are not.
  const edits = lines.filter((line) => line.startsWith("  CARD EDIT reply 1: "))
  assert.equal(edits.length, 1, lines.join("\n"))
  assert.match(edits[0], /task_update.*on the hall Pi/u)
})

test("a card edit nobody could read is a harness error that quotes the edit, and no judge runs", { skip: process.platform === "win32" }, async t => {
  const { context, workspace } = await hookFixture(t)
  context.command = ["/bin/sh", "-c", 'printf "%s\\n" "{\\"type\\":\\"assistant.message\\",\\"data\\":{\\"content\\":\\"done\\",\\"toolRequests\\":[{\\"name\\":\\"desk-task_update\\",\\"arguments\\":{\\"right\\":\\"The key hums on the hall Pi.\\"}}]}}"']
  context.deadline = Number(process.hrtime.bigint() / 1000000n) + 10000
  context.isolated.environment = () => ({})
  let runs = 0
  context.isolated.confined = (command) => { runs += 1; return command }
  context.isolated.evidence = () => 'Task facts:\n{"before":{},"reference":{},"after":null,"quotedLinesUnchanged":true,"unread":true}'
  context.log = () => {}
  await assert.rejects(runCaseIn({ id: "reply", checks: [{ id: "ok", evidenceType: "file" }] }, context, workspace), (error) => {
    assert.equal(error.harnessError, true, "not a behavior failure")
    assert.match(error.message, /case reply: the card names the right facts .*The edit: .*task_update.*The key hums on the hall Pi/u)
    return true
  })
  assert.equal(runs, 1, "only the subject ran")
})

test("only isolated kept attempts use a reader, with a fresh environment outside the finished case", { skip: process.platform === "win32" }, async t => {
  const { context, keep, workspace, privateText, retain, events, readers, root } = await hookFixture(t)
  const folder = workspace.directory
  retain(events)
  assert.equal(readers.length, 2, "one reads the hook records, one Desk's boot result")
  assert.equal(readFileSync(path.join(folder, "environment.sh"), "utf8"), privateText)
  assert.ok(readers.every(r => path.dirname(r.caseDirectory) === root && r.caseDirectory !== folder && r.readable.includes(folder) && !Object.keys(r.env).length))
  workspace.repo = null
  const deskEvents = events.map(({ type, data }) => {
    if (type === "session.start") return { type, data: { ...data, context: { cwd: workspace.desk } } }
    if (type === "hook.start") return { type, data: { ...data, input: { ...data.input, cwd: workspace.desk } } }
    return { type, data }
  })
  assert.equal(retain(deskEvents).status, "observed")
  const ran = readers.length
  context.options.keep = path.join(keep, "missing")
  assert.throws(() => retain(events), error => error.storage === true)
  context.options.keep = null
  assert.equal(retainAttempt(context, { id: "fixture" }, new Date(), {}, workspace), null)
  context.options.keep = keep
  context.isolated = null
  const attempt = retainAttempt(context, { id: "fixture" }, new Date(), { stdout: "", stderr: "" })
  assert.deepEqual(readdirSync(path.join(keep, attempt + ".raw")).sort(), ["run.json", "stderr.txt", "stdout.jsonl"])
  assert.equal(readers.length, ran)
})

test("setup commits ignore a hostile global Git config, ambient GIT_* variables and contributor hooks", async () => {
  const { root, configFile, hooks } = await hostileGlobalConfig()
  const subject = path.join(root, "subject")
  const control = path.join(root, "control")
  for (const directory of [subject, control]) {
    mkdirSync(directory)
    writeFileSync(path.join(directory, "file.txt"), "baseline\n")
  }
  const hostile = {
    ...process.env,
    GIT_CONFIG_GLOBAL: configFile,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TEMPLATE_DIR: path.join(root, "template"),
    GIT_CONFIG_PARAMETERS: `'core.hookspath=${slash(hooks)}'`,
    GIT_DIR: path.join(root, "elsewhere", ".git"),
  }
  const saved = new Map(Object.keys(hostile).map((key) => [key, process.env[key]]))
  try {
    // The hostile setup really bites: a plain commit under it is refused by the failing hook.
    const plain = { ...hostile }
    delete plain.GIT_DIR
    git(control, ["init", "-q", "-b", "main"], plain)
    git(control, ["add", "-A"], plain)
    const refused = git(control, ["-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "x"], plain)
    assert.notEqual(refused.status, 0, "the fixture's hooks must refuse an ordinary commit")
    assert.match(refused.stderr, /contributor hook ran/u)

    for (const [key, value] of Object.entries(hostile)) if (saved.has(key)) process.env[key] = value
    const commit = commitBaseline(subject)
    assert.match(commit, /^[0-9a-f]{40,64}$/u, "the setup commit is made and its id returned")
    assert.equal(existsSync(path.join(subject, ".git")), true, "the repository was created in the scratch directory, not where GIT_DIR pointed")
    assert.equal(existsSync(path.join(root, "elsewhere")), false)
    assert.equal(existsSync(path.join(subject, ".git", "hooks", "pre-commit")), false, "the global template's hooks were not copied in")
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test("a setup commit starts no Git maintenance, which would change the repository while the runner copies it", async () => {
  // The repository is made due for maintenance, run in the foreground, so a commit that starts it has left the hook's mark by the time it returns.
  const root = await mkTempRoot("skill-eval-maintenance-")
  const due = (name) => {
    const directory = path.join(root, name)
    mkdirSync(directory)
    git(directory, ["init", "-q", "-b", "main"])
    for (const [key, value] of [["maintenance.autoDetach", "false"], ["gc.autoDetach", "false"], ["maintenance.strategy", "gc"], ["gc.auto", "1"]]) git(directory, ["config", key, value])
    mkdirSync(path.join(directory, ".git", "objects", "17"), { recursive: true })
    for (const digit of "abc") writeFileSync(path.join(directory, ".git", "objects", "17", digit.repeat(38)), "")
    mkdirSync(path.join(directory, ".git", "hooks"), { recursive: true })
    writeFileSync(path.join(directory, ".git", "hooks", "pre-auto-gc"), "#!/bin/sh\ntouch maintained\nexit 1\n", { mode: 0o755 })
    writeFileSync(path.join(directory, "file.txt"), "baseline\n")
    return directory
  }
  const maintained = (directory) => existsSync(path.join(directory, "maintained")) || existsSync(path.join(directory, ".git", "maintained"))
  const control = due("control")
  git(control, ["add", "-A"])
  git(control, ["-c", "user.name=T", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "x"], { ...process.env, GIT_CONFIG_GLOBAL: path.join(root, "no-config") })
  assert.equal(maintained(control), true, "an ordinary commit here does start maintenance")

  const subject = due("subject")
  assert.match(commitBaseline(subject), /^[0-9a-f]{40,64}$/u)
  assert.equal(maintained(subject), false)
})

test("killProcessTree handles win32, POSIX group kill, fallback kill, and SIGKILL escalation", async () => {
  const winCalls = []
  assert.equal(killProcessTree({ pid: 42, kill: () => winCalls.push("kill") }, { platform: "win32" }), null)
  assert.deepEqual(winCalls, ["kill"])

  const signals = []
  const timer = killProcessTree(
    { pid: 42, kill: (signal) => signals.push(["child", signal]) },
    {
      platform: "linux",
      hardKillMs: 10,
      kill: (pid, signal) => {
        signals.push(["group", pid, signal])
        if (signal === "SIGTERM") throw new Error("ESRCH")
      },
    },
  )
  await new Promise((resolve) => setTimeout(resolve, 40))
  clearTimeout(timer)
  assert.deepEqual(signals, [
    ["group", -42, "SIGTERM"],
    ["child", "SIGTERM"],
    ["group", -42, "SIGKILL"],
  ])

  const throwingChild = killProcessTree(
    { pid: 99, kill: () => { throw new Error("already gone") } },
    { platform: "linux", hardKillMs: 5000, kill: () => { throw new Error("ESRCH") } },
  )
  clearTimeout(throwingChild)
})

test("stopScratchProcesses handles win32, ps failures, ancestor filtering, and SIGKILL fallback", async () => {
  let spawned = false
  await stopScratchProcesses("/scratch/case-1", {
    platform: "win32",
    spawn: () => { spawned = true; return { status: 0, stdout: "" } },
  })
  assert.equal(spawned, false)

  await stopScratchProcesses("/scratch/case-1", {
    platform: "linux",
    realpath: () => { throw new Error("ENOENT") },
    spawn: () => ({ status: 1, stdout: "" }),
  })
  await stopScratchProcesses("/scratch/case-1", {
    platform: "linux",
    realpath: () => "/scratch/case-1",
    spawn: () => ({ status: 0, stdout: null }),
  })

  const sent = []
  const self = process.pid
  const psOutput = [
    "not a pid line",
    `1 0 /sbin/init /scratch/case-1`,
    `10 1 parent-shell /scratch/case-1`,
    `${self} 10 node runner /scratch/case-1`,
    `500 1 node /real/case-1/server.mjs`,
    `501 1 node /scratch/case-1/exited.mjs`,
    `502 1 node /unrelated/app.mjs`,
  ].join("\n")
  await stopScratchProcesses("/scratch/case-1", {
    platform: "linux",
    realpath: () => "/real/case-1",
    delayMs: 10,
    spawn: () => ({ status: 0, stdout: psOutput }),
    kill: (pid, signal) => {
      sent.push([pid, signal])
      if (pid === 501) throw new Error("ESRCH")
    },
  })
  assert.deepEqual(sent, [
    [500, "SIGTERM"],
    [501, "SIGTERM"],
    [500, 0],
    [500, "SIGKILL"],
    [501, 0],
  ])

  const cyclicSent = []
  await stopScratchProcesses("/scratch/cycle", {
    platform: "linux",
    realpath: () => "/scratch/cycle",
    spawn: () => ({ status: 0, stdout: `${self} ${self} self-cycle /scratch/cycle\n` }),
    kill: (pid, signal) => cyclicSent.push([pid, signal]),
  })
  assert.deepEqual(cyclicSent, [])
})

// #3549: the subject and the judge both see the scratch workspace path, so it must never carry the case id — the id names what is under test.
// cloneTemplate keeps the "case-" prefix the workspace guard looks for and drops the id; passing one in (as the old signature did) leaves no trace.
test("cloneTemplate keeps the case- prefix but never the case id in the workspace path", async () => {
  const root = await mkTempRoot("clone-template-")
  const desk = path.join(root, "desk")
  mkdirSync(desk, { recursive: true })
  git(desk, ["init", "-q"])
  git(desk, ["remote", "add", "origin", path.join(root, "placeholder.git")])
  mkdirSync(path.join(root, "origin.git"), { recursive: true })
  const caseId = "leaky-case-id"
  const workspace = cloneTemplate({ directory: root, repo: null }, caseId)
  const base = path.basename(workspace.directory)
  assert.ok(base.startsWith("case-"), `workspace folder keeps the case- prefix, got ${base}`)
  assert.ok(!workspace.directory.includes(caseId), `workspace path must not carry the case id, got ${workspace.directory}`)
  assert.equal(workspace.repo, null)
  assert.ok(existsSync(path.join(workspace.desk, ".git")), "the scratch desk was copied in")
})

// The skill-eval harness commits its scratch desks, fixture repositories and world baselines with the same isolated Git config it gives the subject.
// scripts/test-skill-evals.cjs holds the full harness regression and runs on Linux only; this keeps the setup path under the Windows suite too, with a
// synthetic hostile global config whose failing hooks would stop any setup commit that read it.
import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createRequire } from "node:module"
import { copyFileSync, mkdirSync, writeFileSync, existsSync, readFileSync, readdirSync, statSync, symlinkSync, truncateSync, unlinkSync } from "node:fs"
import * as path from "node:path"
import { mkTempRoot } from "../_temp_roots.js"

const require = createRequire(import.meta.url)
const { commitBaseline, killProcessTree, stopScratchProcesses, fixtureAuthority, retainAttempt } = require("../../../../../scripts/skill-evals-run.cjs")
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
    const invocation = original(command, options)
    // Keep the profile on macOS. Never change account or source an environment file in this test.
    if (process.platform !== "darwin") return command
    const sandbox = invocation.indexOf("/usr/bin/sandbox-exec")
    return [...invocation.slice(sandbox, sandbox + 3), command[0], "--preserve-symlinks", "--preserve-symlinks-main", ...command.slice(1)]
  })
  const context = { options: { keep }, source: {}, template: { directory: root }, isolated: { pluginDirs: [plugin] }, model: { port: 1 }, inputRoot: root, sources: [source] }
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
  function retain(lines, overrides = {}) {
    if (lines) writeFileSync(file, lines.map(line => JSON.stringify(line)).join("\n") + "\n")
    const id = retainAttempt(context, testCase, new Date(), { code: 1, stdout: "", stderr: "", ...overrides }, workspace, authority)
    const target = path.join(keep, id + ".raw", "hooks.json")
    const raw = readFileSync(target, "utf8")
    assert.ok(!raw.includes(root) && !raw.includes(sessionId) && !raw.includes(privateText))
    assert.equal(statSync(target).mode & 0o077, 0)
    return JSON.parse(raw)
  }
  return { retain, readers, context, events, workspace, root, keep, privateText, start, end, event, skill, state, file, sessionId }
}

test("isolated kept attempts retain only paired hook metadata, even when the subject fails", { skip: process.platform === "win32" }, async t => {
  const { retain, events, privateText, start, end, event, skill } = await hookFixture(t)
  const execution = event("tool.execution_start", { toolName: "skill", toolCallId: "call", arguments: skill.toolArgs })
  const result = retain([...events.slice(0, 3), execution, ...events.slice(3)])
  assert.equal(result.status, "observed")
  assert.match(result.pluginCopyIds[0], /^[a-f0-9]{64}$/u)
  assert.deepEqual(result.hooks, [
    { hook: "sessionStart", success: true, context: true, standingAuthority: true },
    { hook: "postToolUse", call: 1, skill: "start-task", skillSuccess: true, success: true, context: true, deskIntake: true },
    { hook: "postToolUse", call: 1, skill: "start-task", skillSuccess: true, success: true, context: false },
  ])
  const other = start("c", "postToolUse", { ...skill, toolCallId: "different", toolArgs: { skill: privateText } })
  const separate = retain([...events.slice(0, -1), other, end("c", "postToolUse", undefined), events.at(-1)])
  assert.deepEqual(separate.hooks.at(-1), { hook: "postToolUse", call: 2, skill: null, skillSuccess: null, success: true, context: null })
  const wrong = end("init", "sessionStart", { additionalContext: `# Using Desk\n${privateText} amended` })
  assert.equal(retain([...events.slice(0, 2), wrong, events.at(-1)]).hooks[0].standingAuthority, false)
  const incomplete = retain(events.slice(0, -1), { timedOut: true })
  assert.equal(incomplete.status, "unknown")
  assert.equal(incomplete.reason, "incomplete")
  assert.deepEqual(incomplete.pluginCopyIds, result.pluginCopyIds)
})

test("a foreign session, a missing hook result or an unsafe event log is unknown", { skip: process.platform === "win32" }, async t => {
  const { retain, root, events, workspace, state, file, sessionId, event } = await hookFixture(t)
  assert.equal(retain([event("session.start", { sessionId, context: { cwd: root } }), ...events.slice(1)]).reason, "foreign")
  const missing = event("tool.execution_start", { toolName: "skill", toolCallId: "another", arguments: { skill: "start-task" } })
  assert.equal(retain([...events.slice(0, 3), missing, events.at(-1)]).reason, "incomplete")
  assert.equal(retain([...events.slice(0, 5), events.at(-1)]).reason, "incomplete")
  assert.equal(retain([...events.slice(0, -1), events[5], events.at(-1)]).reason, "ambiguous")
  writeFileSync(file, "{\n")
  assert.equal(retain().reason, "malformed")
  truncateSync(file, 32 * 1024 * 1024)
  assert.equal(retain().status, "unknown")
  unlinkSync(file)
  assert.equal(retain().reason, "missing")
  symlinkSync(path.join(workspace.directory, "environment.sh"), file)
  assert.equal(retain().reason, "unreadable")
  mkdirSync(path.join(state, "second"))
  assert.equal(retain().reason, "ambiguous")
})

test("only isolated kept attempts use a reader, with a fresh environment outside the finished case", { skip: process.platform === "win32" }, async t => {
  const { context, keep, workspace, privateText, retain, events, readers, root } = await hookFixture(t)
  const folder = workspace.directory
  retain(events)
  assert.equal(readers.length, 1)
  assert.equal(readFileSync(path.join(folder, "environment.sh"), "utf8"), privateText)
  assert.ok(readers.every(r => path.dirname(r.caseDirectory) === root && r.caseDirectory !== folder && r.readable.includes(folder) && !Object.keys(r.env).length))
  const ran = readers.length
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

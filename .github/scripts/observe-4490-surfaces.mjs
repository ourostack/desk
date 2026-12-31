import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createRequire } from "node:module"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs"
import * as path from "node:path"
import { pathToFileURL } from "node:url"

const install = process.cwd()
const version = JSON.parse(readFileSync(path.join(install, "plugins/desk/.claude-plugin/plugin.json"))).version
const fixed = version === "3.2.1649"
const root = mkdtempSync(path.join(process.env.RUNNER_TEMP, `observe-4490-surfaces-${version}-`))
console.log(JSON.stringify({ kind: "identity", version, sha: process.env.RELEASE_SHA, install, created: root }))
const plugin = path.join(install, "plugins", "desk")
const load = (name) => import(pathToFileURL(path.join(plugin, name)).href)
const require = createRequire(import.meta.url)
const envAt = (name) => {
  const home = path.join(root, name)
  mkdirSync(home, { recursive: true })
  const env = {
    ...process.env, HOME: home, USERPROFILE: home,
    XDG_STATE_HOME: path.join(home, "state"), XDG_CACHE_HOME: path.join(home, "cache"),
    XDG_CONFIG_HOME: path.join(home, "config"), XDG_DATA_HOME: path.join(home, "data"),
    COPILOT_HOME: path.join(home, "copilot"), DESK_HOOKS_CURRENT: "0", DESK_FACTORY_HEADLESS: "0",
    GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: "Synthetic observer", GIT_AUTHOR_EMAIL: "observer@example.invalid",
    GIT_COMMITTER_NAME: "Synthetic observer", GIT_COMMITTER_EMAIL: "observer@example.invalid",
  }
  for (const key of ["GH_TOKEN", "GITHUB_TOKEN", "COPILOT_GITHUB_TOKEN", "DESK", "DESK_ACTIVATION_CONFIG", "NODE_OPTIONS", "NODE_TEST_CONTEXT", "DESK_TEST_RUN_DIR"]) delete env[key]
  return env
}
const git = (cwd, args, env = process.env) => {
  const result = spawnSync("git", ["-C", cwd, "-c", "user.name=Synthetic observer", "-c", "user.email=observer@example.invalid", ...args], { env, encoding: "utf8", timeout: 20_000 })
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`)
  return result.stdout.trim()
}

if (process.argv.includes("--sessions")) {
  const { parseProcesses, sessionProcesses } = await load("mcp/src/runtime/other-sessions.js")
  const alone = ["node 2 1 01:00 node /synthetic/bin/copilot", "copilot 24 2 00:59 /synthetic/copilot-linux-x64/copilot"]
  const cases = {
    alone: [[], []],
    second: [["node 50 1 00:40 node /synthetic/bin/copilot", "copilot 51 50 00:39 /synthetic/copilot-linux-x64/copilot"], [50]],
    shellChild: [["bash 60 24 00:21 /bin/bash", "node 61 60 00:20 node /synthetic/bin/copilot", "copilot 62 61 00:19 /synthetic/copilot-linux-x64/copilot"], [61]],
    nativeChild: [["copilot 70 24 00:10 /synthetic/copilot-linux-x64/copilot"], [70]],
  }
  for (let repeat = 1; repeat <= 3; repeat++) for (const hostPid of [2, 24]) for (const [name, [extra, expected]] of Object.entries(cases)) {
    const observed = sessionProcesses(parseProcesses([...alone, ...extra].join("\n")), { hostPid }).map((row) => row.pid)
    console.log(JSON.stringify({ kind: "synthetic-process-table", version, repeat, hostPid, name, observed, expected }))
    if (fixed) assert.deepEqual(observed, expected)
  }
}

if (process.argv.includes("--hooks")) {
  const { SHARED_COMPUTER_RULE } = require(path.join(plugin, "hooks/lib/shared-computer.cjs"))
  const { setNote } = require(path.join(plugin, "hooks/lib/turn-end-note.cjs"))
  const cuts = {
    stdout: 'const write=process.stdout.write.bind(process.stdout); process.stdout.write=(...a)=>{write(...a);process.kill(process.pid,"SIGKILL")}',
    exit: 'process.on("exit",()=>process.kill(process.pid,"SIGKILL"))',
    epipe: 'process.stdout.write=()=>process.stdout.destroy(Object.assign(new Error("write EPIPE"),{code:"EPIPE"}))',
  }
  for (const [mode, code] of Object.entries(cuts)) {
    const preload = path.join(root, `cut-${mode}.cjs`)
    writeFileSync(preload, code)
    for (let repeat = 1; repeat <= 3; repeat++) {
      const env = envAt(`hook-${mode}-${repeat}`)
      const sessionId = `synthetic-${mode}-${repeat}`
      const note = "Synthetic turn-end recovery note."
      setNote(env, sessionId, note)
      const run = (cut = false) => spawnSync(process.execPath, [
        ...(cut ? ["--require", preload] : []), path.join(plugin, "hooks/copilot-boot-prompt.cjs"),
      ], { env, cwd: env.HOME, input: JSON.stringify({ sessionId, cwd: env.HOME, prompt: "Synthetic observation." }), encoding: "utf8", timeout: 30_000 })
      const first = run(true)
      assert.notEqual(first.status, 0, "the interruption must actually happen")
      const next = run()
      const last = run()
      assert.equal(next.status, 0, next.stderr)
      assert.equal(last.status, 0, last.stderr)
      const text = JSON.parse(next.stdout).additionalContext ?? ""
      const finalText = JSON.parse(last.stdout).additionalContext ?? ""
      const row = {
        kind: "hook", version, mode, repeat, pid: first.pid, deadlineMs: 30_000,
        firstStatus: first.status, signal: first.signal,
        retryRule: text.includes(SHARED_COMPUTER_RULE), retryNote: text.includes(note),
        thirdRule: finalText.includes(SHARED_COMPUTER_RULE), thirdNote: finalText.includes(note),
        retryOutput: next.stdout, thirdOutput: last.stdout,
      }
      console.log(JSON.stringify(row))
      if (fixed) {
        assert.ok(row.retryRule && row.retryNote, "the next prompt recovers both unread items")
        assert.ok(!row.thirdRule && !row.thirdNote, "a read item is not repeated")
      }
    }
  }
}

if (process.argv.includes("--health")) {
  const { fastForwardStateBranch } = await load("mcp/src/runtime/desk-health.js")
  const { lesson_add } = await load("mcp/src/tools/lesson.js")
  for (const [name, seconds, foreground] of [["slow", 60, false], ["hang", 310, false], ["foreground", 60, true]]) {
    const env = envAt(`health-${name}`)
    const base = path.join(env.HOME, "fixture")
    mkdirSync(base)
    const origin = path.join(base, "origin.git")
    const desk = path.join(base, "desk")
    const peer = path.join(base, "peer")
    git(base, ["init", "-q", "--bare", "-b", "main", origin], env)
    git(base, ["clone", "-q", origin, desk], env)
    git(desk, ["checkout", "-q", "-b", "main"], env)
    writeFileSync(path.join(desk, "AGENTS.md"), "# Synthetic desk\n")
    git(desk, ["add", "."], env)
    git(desk, ["commit", "-qm", "Synthetic seed"], env)
    git(desk, ["push", "-q", "-u", "origin", "main"], env)
    git(base, ["clone", "-q", origin, peer], env)
    writeFileSync(path.join(peer, "incoming.md"), "Synthetic incoming change.\n")
    git(peer, ["add", "."], env)
    git(peer, ["commit", "-qm", "Synthetic incoming change"], env)
    git(peer, ["push", "-q", "origin", "main"], env)
    const before = git(desk, ["rev-parse", "HEAD"], env)
    const expected = git(peer, ["rev-parse", "HEAD"], env)
    const ssh = path.join(base, "synthetic-ssh.sh")
    writeFileSync(ssh, `#!/bin/sh\nsleep ${seconds}\nexec git-upload-pack '${origin}'\n`, { mode: 0o700 })
    git(desk, ["remote", "set-url", "origin", "ssh://synthetic.invalid/fixture"], env)
    env.GIT_SSH_COMMAND = ssh
    env.GIT_SSH_VARIANT = "ssh"
    const started = Date.now()
    const result = foreground
      ? await lesson_add({ deskRoot: desk, env, input: { scope: "personal", topic: "Synthetic observation", body: "Synthetic lesson." }, personOf: async () => ({ status: "ok", personPrefix: "" }), schedulePush() {} })
      : await fastForwardStateBranch({ root: desk, env, background: true })
    const elapsedMs = Date.now() - started
    const after = git(desk, ["rev-parse", "HEAD"], env)
    const logPath = path.join(env.XDG_STATE_HOME, "ouroboros-skills", "desk", "repairs.log")
    const log = existsSync(logPath) ? readFileSync(logPath, "utf8") : ""
    const row = { kind: "health", version, name, seconds, elapsedMs, result, advanced: after === expected, unchanged: after === before, incoming: existsSync(path.join(desk, "incoming.md")), log }
    console.log(JSON.stringify(row))
    if (fixed) {
      if (name === "slow") assert.ok(row.advanced && elapsedMs >= 60_000, "a real 60-second fetch completes")
      if (name === "hang") assert.ok(row.unchanged && /timed out/.test(log), "a hung fetch is bounded and logged")
      if (foreground) {
        assert.ok(elapsedMs < 40_000 && !row.incoming, "the lesson is saved without waiting for the slow remote fetch")
        assert.equal(result.status, "added")
        assert.match(readFileSync(path.join(desk, result.path), "utf8"), /Synthetic lesson/)
        assert.ok(!row.unchanged, "the lesson was committed locally")
      }
    }
  }
  for (const name of ["no-upstream", "empty-upstream", "empty-with-incoming"]) {
    const env = envAt(`health-${name}`)
    const origin = path.join(env.HOME, "origin.git")
    const desk = path.join(env.HOME, "desk")
    git(env.HOME, ["init", "-q", "--bare", "-b", "main", origin], env)
    git(env.HOME, ["init", "-q", "-b", "main", desk], env)
    if (name !== "no-upstream") {
      git(desk, ["remote", "add", "origin", origin], env)
      git(desk, ["config", "branch.main.remote", "origin"], env)
      git(desk, ["config", "branch.main.merge", "refs/heads/main"], env)
    }
    if (name === "empty-with-incoming") {
      const peer = path.join(env.HOME, "peer")
      git(env.HOME, ["clone", "-q", origin, peer], env)
      writeFileSync(path.join(peer, "incoming.md"), "Synthetic incoming change.\n")
      git(peer, ["add", "."], env)
      git(peer, ["commit", "-qm", "Synthetic seed"], env)
      git(peer, ["push", "-q", "origin", "main"], env)
      git(desk, ["fetch", "-q", "origin"], env)
    }
    const result = await fastForwardStateBranch({ root: desk, env, background: true })
    const logPath = path.join(env.XDG_STATE_HOME, "ouroboros-skills", "desk", "repairs.log")
    console.log(JSON.stringify({ kind: "health-control", version, name, result, incoming: existsSync(path.join(desk, "incoming.md")), log: existsSync(logPath) ? readFileSync(logPath, "utf8") : "" }))
  }
}

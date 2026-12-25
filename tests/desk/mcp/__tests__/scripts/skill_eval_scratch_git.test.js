// The skill-eval harness commits its scratch desks, fixture repositories and world baselines with the same isolated Git config it gives the subject.
// scripts/test-skill-evals.cjs holds the full harness regression and runs on Linux only; this keeps the setup path under the Windows suite too, with a
// synthetic hostile global config whose failing hooks would stop any setup commit that read it.
import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createRequire } from "node:module"
import { mkdirSync, writeFileSync, existsSync } from "node:fs"
import * as path from "node:path"
import { mkTempRoot } from "../_temp_roots.js"

const require = createRequire(import.meta.url)
const { commitBaseline, killProcessTree, stopScratchProcesses } = require("../../../../../scripts/skill-evals-run.cjs")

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

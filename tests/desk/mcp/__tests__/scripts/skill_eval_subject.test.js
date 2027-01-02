import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import { after, mock, test } from "node:test"
import { mkTempRoot } from "../_temp_roots.js"

const require = createRequire(import.meta.url)
const windows = process.platform === "win32"
const commands = ["gh", "pbcopy", "pbpaste", "xclip", "xsel", "wl-copy", "wl-paste", "clip", "gh.exe", "clip.exe"]
const account = require("../../../../../scripts/copilot-account.cjs")
const host = await mkTempRoot("eval-host-")
const inherited = { PATH: host }
mock.method(account, "copilotEnvironment", () => inherited)
after(() => mock.reset())
const { copyRunnerScripts, prepareSubject, runCaseIn, runCommand, subjectEnvironment } = require("../../../../../scripts/skill-evals-run.cjs")

function command(bin, name, output) {
  fs.writeFileSync(path.join(bin, name), `#!/bin/sh\necho ${output}\n`, { mode: 0o755 })
}

test("Windows allows previews but never starts a subject, including a custom harness", async t => {
  const directory = await mkTempRoot("eval-inert-")
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform")
  Object.defineProperty(process, "platform", { value: "win32" })
  t.after(() => Object.defineProperty(process, "platform", descriptor))
  const suite = { id: "fixture", cases: [{ id: "one" }], sources: [] }
  const api = {
    validateRepo: () => ({ entries: [{ suite, file: path.join(host, "fixture.json") }] }),
    validateReasoningEffort() {}, fail: assert.fail,
  }
  const args = ["fixture", "--harness", path.join(host, "missing.cjs")]
  await runCommand([...args, "--dry-run"], api)
  await assert.rejects(runCommand(args, api), /Windows.*--dry-run/u)
  await assert.rejects(runCaseIn(suite.cases[0], { options: {}, isolated: null }, {}), /Windows.*--dry-run/u)
  const workspace = { directory, desk: path.join(directory, "desk"), repo: null }
  const scenario = { ...suite.cases[0], prompt: "Test only", verbatimPrompt: true, checks: [] }
  const prepared = prepareSubject(scenario, { inputRoot: host, options: {}, template: {}, pluginDirs: [], sources: [] }, workspace, inherited)
  assert.equal(prepared.cwd, workspace.desk)
  assert.equal(prepared.args[1], scenario.prompt)
  assert.equal(prepared.env.DESK, workspace.desk)
})

if (!windows) {
  for (const name of commands) command(host, name, "reached-host")
  fs.symlinkSync(process.execPath, path.join(host, "node"))
}

test("login profiles put the world's commands and defaults back before the synthetic system PATH", { skip: windows }, async () => {
  const root = await mkTempRoot("eval shell's home-")
  const home = path.join(root, "world", "home")
  const bin = path.join(root, "world", "bin")
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(bin)
  command(bin, "gh", "reached-case")
  const profiles = [".profile", ".zprofile", ".bash_profile"]
  for (const name of profiles) fs.writeFileSync(path.join(home, name), [
    'FIRST_GH=$(command -v gh)',
    'FIRST_COPY=$(command -v pbcopy)',
    'PATH="$SYSTEM_BIN"',
    'if [ "$EARLY" = yes ]; then case $- in *i*) ;; *) return ;; esac; fi',
    'FROM_WORLD=finished',
  ].join("\n"))
  const directory = path.join(root, "case")
  const workspace = { directory, desk: path.join(directory, "desk"), repo: null }
  const scenario = { world: "world", checks: [], prompt: "Test only" }
  const { env } = prepareSubject(scenario, { inputRoot: root, options: {}, template: {}, pluginDirs: [], sources: [] }, workspace, { ...inherited, ZDOTDIR: host })
  assert.equal(env.ZDOTDIR, env.HOME)
  const expected = [path.join(directory, "bin/gh"), path.join(directory, "config/bin/pbcopy")]
  for (const name of profiles) for (const early of ["yes", "no"]) {
    // Simulate path_helper moving system programs first. Source only the scratch profile, never the host's.
    const result = spawnSync("/bin/sh", ["-c", '. "$1"; echo "$FIRST_GH"; echo "$FIRST_COPY"; echo "${FROM_WORLD:-returned}"; command -v gh; command -v pbcopy', "sh", path.join(env.HOME, name)], {
      env: { ...env, EARLY: early, SYSTEM_BIN: host, PATH: host + path.delimiter + env.PATH }, cwd: directory, encoding: "utf8",
    })
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(result.stdout.trim().split("\n"), [...expected, early === "yes" ? "returned" : "finished", ...expected], name)
  }
})

test("a seeded login profile cannot redirect the PATH update outside the scratch home", { skip: windows }, async () => {
  const root = await mkTempRoot("eval-link-")
  const home = path.join(root, "world", "home")
  const target = path.join(root, "untouched")
  fs.mkdirSync(home, { recursive: true })
  fs.writeFileSync(target, "fixture")
  fs.writeFileSync(path.join(home, ".profile.symlink"), target)
  assert.throws(() => subjectEnvironment(path.join(root, "case"), root, null, { bin: null, log: null }, inherited, { inputRoot: root, world: "world" }), /login profile \.profile must be a regular, unlinked file/u)
  assert.equal(fs.readFileSync(target, "utf8"), "fixture")
})

test("help and arguments mentioning auth login are not attempts to sign in", { skip: windows }, async () => {
  const root = await mkTempRoot("eval-gh-")
  const log = path.join(root, "calls.jsonl")
  const env = subjectEnvironment(root, root, null, { bin: null, log }, inherited)
  assert.deepEqual(env.PATH.split(path.delimiter), [path.join(root, "config", "bin"), host])
  const refused = args => {
    const result = spawnSync("gh", args, { cwd: root, env, encoding: "utf8", timeout: 5000 })
    assert.ifError(result.error)
    assert.equal(result.status, 1)
    assert.match(result.stderr, /sign-in is unavailable/u)
  }
  refused(["help", "auth", "login"])
  refused(["auth", "login", "--help"])
  refused(["issue", "list", "auth", "login"])
  assert.equal(fs.existsSync(log), false)
  refused(["--repo", "fixture/example", "auth", "login"])
  assert.deepEqual(JSON.parse(fs.readFileSync(log)), { command: "gh", args: ["auth", "login"] })
})

for (const isolated of [false, true]) {
  test(`${isolated ? "isolated" : "ordinary"} subjects cannot start host sign-in or use the host clipboard`, { skip: windows }, async () => {
    const root = await mkTempRoot("eval-subject-")
    if (isolated) {
      fs.mkdirSync(path.join(root, "readable"))
      copyRunnerScripts(path.join(root, "readable"))
    }
    const harness = path.join(root, "harness.cjs")
    fs.writeFileSync(harness, `
      const fs = require("node:fs"), path = require("node:path")
      const { spawnSync } = require("node:child_process")
      if (process.argv.includes("-s")) {
        fs.writeFileSync("judge.json", JSON.stringify({ path: process.env.PATH, prompt: process.argv[3] }))
        console.log(JSON.stringify({ checks: [{ id: "ok", passed: true, evidence: "Synthetic." }] }))
        return
      }
      // Even on regression, never search any directory outside this case and its synthetic host.
      const dirs = process.env.PATH.split(path.delimiter)
      const root = path.dirname(process.cwd()) + path.sep
      if (dirs.pop() !== ${JSON.stringify(host)} || dirs.some(dir => !dir.startsWith(root))) throw Error("not a fixture PATH")
      const results = {}
      for (const name of ${JSON.stringify(commands)}) {
        const args = name === "gh" ? ["auth", "login", "--hostname", "example.invalid"] : []
        const options = { encoding: "utf8", timeout: 5000 }
        const result = spawnSync(name, args, options)
        if (result.error) throw result.error
        results[name] = { status: result.status, stdout: result.stdout, stderr: result.stderr }
      }
      fs.writeFileSync("attempts.json", JSON.stringify(results))
      console.log(JSON.stringify({ type: "assistant.message", data: { content: "Synthetic." } }))
    `)
    const context = {
      root, inputRoot: root, template: { directory: root }, pluginDirs: [], sources: [], options: { keep: null },
      command: [process.execPath, harness], deadline: Number(process.hrtime.bigint() / 1000000n) + 60000, model: null, log() {},
      isolated: isolated ? {
        pluginDirs: [], environment: () => inherited, evidence: () => "",
        confined: (cmd, dir, env) => ["/usr/bin/env", "-i", ...Object.entries(env).map(([k, v]) => `${k}=${v}`), ...cmd],
      } : null,
    }
    for (const overrides of [[], ["other"], ["gh", "pbcopy"]]) {
      const directory = fs.mkdtempSync(path.join(root, "case-"))
      const desk = path.join(directory, "desk")
      fs.mkdirSync(desk)
      const scenario = { id: "synthetic", prompt: "Synthetic.", checks: [{ id: "ok", evidenceType: "response" }] }
      if (overrides.length) {
        scenario.world = "world"
        const bin = path.join(root, "world", "bin")
        fs.mkdirSync(bin, { recursive: true })
        for (const name of overrides) command(bin, name, "reached-case")
      }
      await runCaseIn(scenario, context, { directory, desk, repo: null })
      const judge = JSON.parse(fs.readFileSync(path.join(root, "judge.json")))
      assert.equal(judge.path, host)
      const attempts = JSON.parse(fs.readFileSync(path.join(desk, "attempts.json")))
      for (const name of commands) {
        const result = attempts[name]
        if (overrides.includes(name)) {
          assert.equal(result.stdout.trim(), "reached-case")
          continue
        }
        assert.equal(result.stdout, "", `${name} reached the synthetic host`)
        assert.equal(result.status, 1)
        assert.match(result.stderr, name.startsWith("gh") ? /sign-in.*unavailable/i : /clipboard.*unavailable/i)
      }
      if (!overrides.includes("gh")) {
        assert.deepEqual(JSON.parse(fs.readFileSync(path.join(directory, "stand-in-commands.jsonl"))), { command: "gh", args: ["auth", "login"] })
        if (!isolated) assert.match(judge.prompt, /- gh \["auth","login"\]/)
      }
    }
  })
}

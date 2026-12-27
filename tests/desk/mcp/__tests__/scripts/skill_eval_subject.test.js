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
const { runCaseIn, runCommand, subjectEnvironment } = require("../../../../../scripts/skill-evals-run.cjs")

function command(bin, name, output) {
  fs.writeFileSync(path.join(bin, name), `#!/bin/sh\necho ${output}\n`, { mode: 0o755 })
}

test("Windows allows previews but never starts a subject, including a custom harness", async t => {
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
})

if (!windows) {
  for (const name of commands) command(host, name, "reached-host")
  fs.symlinkSync(process.execPath, path.join(host, "node"))
}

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
      root, inputRoot: root, template: {}, pluginDirs: [], sources: [], options: { keep: null },
      command: [process.execPath, harness], deadline: Date.now() + 60000, model: null, log() {},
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

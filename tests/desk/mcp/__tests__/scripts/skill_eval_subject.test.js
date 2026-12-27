import assert from "node:assert/strict"
import fs from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import { after, mock, test } from "node:test"
import { osEnv } from "../_os_env.js"
import { mkTempRoot } from "../_temp_roots.js"

const require = createRequire(import.meta.url)
const windows = process.platform === "win32"
const commands = ["gh", "pbcopy", "pbpaste", "xclip", "xsel", "wl-copy", "wl-paste", "clip"]
if (!windows) commands.push("gh.exe", "clip.exe")
const account = require("../../../../../scripts/copilot-account.cjs")
const host = await mkTempRoot("eval-host-")
const inherited = osEnv(windows ? { Path: host } : { PATH: host })
mock.method(account, "copilotEnvironment", () => inherited)
after(() => mock.reset())
const { runCaseIn } = require("../../../../../scripts/skill-evals-run.cjs")

function command(bin, name, output) {
  fs.writeFileSync(path.join(bin, name), `#!/bin/sh\necho ${output}\n`, { mode: 0o755 })
  fs.writeFileSync(path.join(bin, `${name}.cmd`), `@echo ${output}\r\n`, "utf8")
}

for (const name of commands) command(host, name, "reached-host")
if (windows) fs.writeFileSync(path.join(host, "node.cmd"), `@"${process.execPath}" %*\r\n`)
else fs.symlinkSync(process.execPath, path.join(host, "node"))

for (const isolated of [false, true]) {
  if (isolated && windows) continue
  test(`${isolated ? "isolated" : "ordinary"} subjects cannot start host sign-in or use the host clipboard`, async () => {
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
        const result = process.platform === "win32"
          ? spawnSync(process.env.ComSpec, ["/d", "/c", name, ...args], options)
          : spawnSync(name, args, options)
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

import { test } from "node:test"
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { readFileSync } from "node:fs"
const require = createRequire(import.meta.url)
const verifier = require("../../../../../scripts/test-desk-host-manifests.cjs")
const read = (name) => JSON.parse(readFileSync(new URL(`../../../../../plugins/desk/hooks/${name}`, import.meta.url), "utf8"))

test("host manifests register the session-end events and only the turn-end gate per turn, no factory hook, and detect drift", () => {
  assert.equal(typeof verifier.validateFactoryHooks, "function")
  assert.deepEqual(verifier.validateFactoryHooks(read("hooks.json"), read("copilot-hooks.json")), [])
  assert.equal(verifier.validateFactoryHooks({}, {}).length, 4)
  for (const event of ["SessionEnd", "sessionEnd"]) {
    const claude = read("hooks.json")
    const copilot = read("copilot-hooks.json")
    const manifest = /^[A-Z]/u.test(event) ? claude : copilot
    manifest.hooks[event] = []
    assert.equal(verifier.validateFactoryHooks(claude, copilot).length, 1)
  }
  const claude = read("hooks.json")
  const copilot = read("copilot-hooks.json")
  claude.hooks.Stop = [{ hooks: [{ type: "command", command: "other-command" }] }]
  copilot.hooks.agentStop = [{ type: "command", bash: "other-command" }]
  assert.equal(verifier.validateFactoryHooks(claude, copilot).length, 2)
  for (const [m, hook] of [[claude, "factory-end.cjs"], [copilot, "factory-end.cjs"]]) {
    const c = read("hooks.json"), p = read("copilot-hooks.json")
    if (m === claude) c.hooks.Stop[0].hooks[0].command = c.hooks.Stop[0].hooks[0].command.replaceAll("turn-end.sh", hook)
    else p.hooks.agentStop[0].bash = p.hooks.agentStop[0].bash.replaceAll("turn-end.sh", hook)
    assert.equal(verifier.validateFactoryHooks(c, p).length, 1)
  }
})

test("the capture docs keep the factory-end Stop row for custom hosts and say the plugin's own Stop runs only the gate", () => {
  const doc = readFileSync(new URL("../../../../../plugins/desk/docs/factory-local-capture.md", import.meta.url), "utf8")
  assert.match(doc, /\| Claude `Stop`, Copilot `agentStop` \| Refresh the protected session marker\. \| Run `factory\.js finalize/u)
  assert.match(doc, /own `Stop` and `agentStop` entries run only the \[turn-end gate\].*custom capture setup/su)
})

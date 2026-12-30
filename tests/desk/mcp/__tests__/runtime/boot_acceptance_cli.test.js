import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { mkTempRoot } from "../_temp_roots.js"

const root = fileURLToPath(new URL("../../../../../", import.meta.url))
const cli = path.join(root, "evals", "boot-acceptance", "run.mjs")
const guard = path.join(root, "tests", "desk", "mcp", "__tests__", "_offline_agent_preload.cjs")

test("boot acceptance CLI reaches say-hi with an offline agent, and cleans up without touching the shared cache", async () => {
  const temp = await mkTempRoot("boot acceptance ")
  const home = path.join(temp, "home")
  const out = path.join(temp, "output")
  const config = path.join(temp, "gitconfig")
  mkdirSync(home)
  writeFileSync(config, "")
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    USERPROFILE: home,
    SystemRoot: process.env.SystemRoot,
    TEMP: temp,
    TMP: temp,
    GIT_CONFIG_GLOBAL: config,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ALLOW_PROTOCOL: "file",
    GIT_TERMINAL_PROMPT: "0",
    CLAUDE_CODE_OAUTH_TOKEN: "offline",
  }
  const result = spawnSync(process.execPath, ["--require", guard, cli, "--out-dir", "output", "--scenario", "say-hi", "--runs", "1"], {
    cwd: temp, env, encoding: "utf8", timeout: 120000,
  })
  assert.equal(result.status, 0, `${result.error ?? ""}\n${result.stdout}\n${result.stderr}`)
  const summary = JSON.parse(readFileSync(path.join(out, "say-hi", "run-1", "summary.json"), "utf8"))
  assert.equal(summary.scenario, "say-hi")
  assert.equal(summary.prompt, "hi")
  assert.equal(summary.spawn_exit_code, 0)
  assert.equal(summary.final_reply, "You have watering-schedule-api in progress.")
  assert.equal(summary.auto_boot, false)
  assert.equal(summary.outcome, "fail")
  assert.ok(summary.outcome_notes.includes("FAIL: never got the boot: Desk's own boot left no result for the agent"))
  assert.equal(summary.critique, "Offline critique.")
  assert.equal(summary.total_cost_usd, 0)
  assert.equal(readFileSync(path.join(out, ".shared-runtime-cache", "offline-agent.log"), "utf8"), "You have watering-schedule-api in progress.\nOffline critique.\n")
  assert.deepEqual(readdirSync(temp).filter((name) => name.startsWith("boot-acceptance-")), [], result.stderr)
})

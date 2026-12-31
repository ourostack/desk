import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { killTree, runBinary } from "../../../../../evals/boot-acceptance/run.mjs"
import { mkTempRoot } from "../_temp_roots.js"

const root = fileURLToPath(new URL("../../../../../", import.meta.url))
const cli = path.join(root, "evals", "boot-acceptance", "run.mjs")
const guard = path.join(root, "tests", "desk", "mcp", "__tests__", "_offline_agent_preload.cjs")

const windows = process.platform === "win32"
// The CLI refuses to start an agent on Windows while a real gh is on PATH, and GitHub's machines have one.
const PATH = windows ? process.env.PATH.split(";").filter((dir) => !existsSync(path.join(dir.replaceAll('"', ""), "gh.exe"))).join(";") : process.env.PATH

test("boot acceptance CLI reaches say-hi with an offline agent, and cleans up without touching the shared cache", async () => {
  const temp = await mkTempRoot("boot acceptance ")
  const home = path.join(temp, "home")
  const out = path.join(temp, "output")
  const config = path.join(temp, "gitconfig")
  mkdirSync(home)
  writeFileSync(config, "")
  const env = {
    PATH,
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

  if (windows) {
    const tools = path.join(temp, "tools")
    mkdirSync(tools)
    writeFileSync(path.join(tools, "gh.exe"), "")
    const refused = spawnSync(process.execPath, ["--require", guard, cli, "--out-dir", "refused", "--scenario", "say-hi", "--runs", "1"], {
      cwd: temp, env: { ...env, PATH: `${PATH};${tools}` }, encoding: "utf8", timeout: 120000,
    })
    assert.equal(refused.status, 1, `${refused.stdout}\n${refused.stderr}`)
    assert.ok(refused.stderr.includes(path.join(tools, "gh.exe")), refused.stderr)
    assert.deepEqual(readdirSync(path.join(temp, "refused")), [])
  }
})

test("a boot acceptance call ends at its time limit, with the agent it is still running", async () => {
  // Both end by themselves and say so, so a limit that ends nothing fails the test and leaves nothing running.
  const wait = "setTimeout(() => { console.log('ended by itself') }, 90000)"
  const idle = JSON.stringify(wait)
  const agent = (then, detached) => `const c = require("node:child_process").spawn(process.execPath, ["-e", ${idle}], { detached: ${detached}, windowsHide: true, stdio: "inherit" }); console.log(c.pid); ${then}`
  const call = (then, detached = false) => runBinary({ binary: process.execPath, args: ["-e", agent(then, detached)], cwd: root, env: process.env, timeoutMs: 20000 })
  const alive = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }
  // On Windows, Node ends an ordinary child when it exits; only a detached one outlives its agent.
  const [hung, gone] = await Promise.all([call(wait, windows), call("c.unref()", windows)])
  const [hungChild, goneChild] = [hung, gone].map((result) => {
    assert.equal(result.timedOut, true)
    assert.doesNotMatch(result.stdout, /ended by itself/u)
    const pid = Number.parseInt(result.stdout, 10)
    assert.ok(pid > 0, `no process number: ${result.stdout}\n${result.stderr}`)
    return pid
  })
  // On Windows the limit closes the agent's output whether or not it ended the agent, so there only its exit status shows that it ended by itself.
  assert.notEqual(hung.status, 0, "the limit ended nothing")
  assert.equal(gone.status, 0, "this agent exits before the limit; only what it started is left")
  // Windows can't trace a process whose parent has exited, so the test ends that one itself.
  if (windows) process.kill(goneChild)
  const deadline = Date.now() + 20000
  while (Date.now() < deadline && (alive(hungChild) || alive(goneChild))) await new Promise((resolve) => setTimeout(resolve, 50))
  assert.deepEqual([alive(hungChild), alive(goneChild)], [false, false])
})

test("on Windows an agent that has exited is never named to taskkill", () => {
  const killed = []
  const run = (_command, args) => { killed.push(args[1]); return { status: 0 } }
  const stream = { destroy() {} }
  killTree({ pid: 11, exitCode: 0, signalCode: null, stdout: stream, stderr: stream }, { platform: "win32", run })
  killTree({ pid: 12, exitCode: null, signalCode: null, stdout: stream, stderr: stream }, { platform: "win32", run })
  assert.deepEqual(killed, ["12"])
})

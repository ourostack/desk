import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { runBinary } from "../../../../../evals/boot-acceptance/launch.mjs"
import { installOfflineAgent } from "../_offline_agent.cjs"
import { mkTempRoot } from "../_temp_roots.js"

const root = fileURLToPath(new URL("../../../../../", import.meta.url))
const cli = path.join(root, "evals", "boot-acceptance", "run.mjs")

const windows = process.platform === "win32"
// The CLI refuses to start an agent on Windows while a real gh is on PATH, and GitHub's machines have one.
const PATH = windows ? process.env.PATH.split(";").filter((dir) => !existsSync(path.join(dir.replaceAll('"', ""), "gh.exe"))).join(";") : process.env.PATH

/** A folder with a space in its name, and a way to run the CLI there with `agent` (see `installOfflineAgent`) as the only Claude Code on PATH. */
async function setUp(agent) {
  const temp = await mkTempRoot("boot acceptance ")
  const home = path.join(temp, "home")
  const config = path.join(temp, "gitconfig")
  mkdirSync(home)
  writeFileSync(config, "")
  const bin = path.join(temp, "agent bin")
  if (agent !== null) installOfflineAgent(bin, agent)
  const others = PATH.split(path.delimiter).filter((dir) => !["claude", "claude.exe", "claude.cmd"].some((name) => existsSync(path.join(dir.replaceAll('"', ""), name))))
  const env = {
    PATH: [bin, ...others].join(path.delimiter),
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
  const run = (extra = {}, flags = []) => spawnSync(process.execPath, [cli, "--out-dir", "output", "--scenario", "say-hi", "--runs", "1", ...flags], {
    cwd: temp, env: { ...env, ...extra }, encoding: "utf8", timeout: 120000,
  })
  return { temp, out: path.join(temp, "output"), env, run }
}

const alive = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }

const summaries = (out) => (existsSync(out) ? readdirSync(out, { recursive: true }).filter((name) => path.basename(name) === "summary.json") : [])

test("boot acceptance CLI reaches say-hi with an offline agent, and cleans up without touching the shared cache", async () => {
  const { temp, out, env, run } = await setUp("answer")
  const result = run()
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
    const refused = run({ PATH: `${env.PATH};${tools}` }, ["--out-dir", "refused"])
    assert.equal(refused.status, 1, `${refused.stdout}\n${refused.stderr}`)
    assert.ok(refused.stderr.includes(path.join(tools, "gh.exe")), refused.stderr)
    assert.deepEqual(readdirSync(path.join(temp, "refused")), [])
  }
})

for (const [what, agent, message] of [
  ["isn't installed", null, /no agent was started: Claude Code isn't on PATH/u],
  ["stops after initialization", "crash", /the agent stopped before it did anything \(exit code 3\): offline agent: a library is missing/u],
  ["reports a startup error as result text", "crash-result", /stopped before it did anything \(exit code 3\): Failed to initialize the CLI/u],
  ["refuses its sign-in", "refuse", /Claude Code refused its sign-in: Not logged in .* Set CLAUDE_CODE_OAUTH_TOKEN/u],
  ["reports sign-in refusal in its result errors", "refuse-result", /Claude Code refused its sign-in: Please run \/login\. Set CLAUDE_CODE_OAUTH_TOKEN/u],
  ["reports sign-in refusal on stderr", "refuse-stderr", /Claude Code refused its sign-in: Please run \/login\. Set CLAUDE_CODE_OAUTH_TOKEN/u],
]) {
  test(`boot acceptance CLI scores nothing when the agent ${what}`, async () => {
    const { temp, out, run } = await setUp(agent)
    const result = run()
    assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`)
    assert.match(result.stderr, message)
    assert.deepEqual(summaries(out), [])
    if (agent !== null) assert.equal(readFileSync(path.join(out, ".shared-runtime-cache", "startup-attempts"), "utf8"), "first\n")
    assert.deepEqual(readdirSync(temp).filter((name) => name.startsWith("boot-acceptance-")), [], result.stderr)
  })
}

test("boot acceptance CLI says what to set when Windows has nothing for the agent to sign in with", { skip: !windows }, async () => {
  const { out, run } = await setUp("answer")
  const result = run({ CLAUDE_CODE_OAUTH_TOKEN: "" })
  assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`)
  assert.match(result.stderr, /nothing to sign in with\. Set CLAUDE_CODE_OAUTH_TOKEN/u)
  assert.deepEqual(summaries(out), [])
})

for (const flags of [[], ["--keep-fixtures"]]) {
  test(`boot acceptance CLI ends a program its agent left running ${flags.join(" ")}`, async () => {
    const { out, run } = await setUp("leave")
    const result = run({}, flags)
    assert.equal(result.status, 0, `${result.error ?? ""}\n${result.stdout}\n${result.stderr}`)
    const pid = Number(readFileSync(path.join(out, ".shared-runtime-cache", "left-running"), "utf8"))
    assert.ok(pid > 0)
    assert.equal(alive(pid), false)
  })
}

test("a boot acceptance call ends at its time limit even if a detached child holds the agent's output open", { skip: windows && "the child ends with the agent's job" }, async () => {
  const held = 'const c = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { detached: true, stdio: "inherit" }); console.log(c.pid); c.unref()'
  const started = Date.now()
  const result = await runBinary({ binary: process.execPath, args: ["-e", held], cwd: root, env: process.env, timeoutMs: 10000 })
  const pid = Number.parseInt(result.stdout, 10)
  try {
    assert.equal(result.timedOut, true)
    assert.ok(Date.now() - started < 45000, "the call waited for the child")
  } finally {
    if (pid > 0 && alive(pid)) process.kill(pid, "SIGKILL")
  }
})

test("an agent gets its arguments, folder and environment as they were given, and its exit code comes back", async () => {
  const args = ["", "two words", 'say "hi" & exit', "100%PATH%", "ends in \\", 'a\\"b', "caf\u00e9 ^ | > $x"]
  const show = "console.log(JSON.stringify([process.argv.slice(1), process.cwd(), Object.keys(process.env).filter((name) => /^(?:BOOT_ACCEPTANCE_|PS)/i.test(name)), process.env.MARK])); console.error('to stderr'); process.exit(7)"
  const { BOOT_ACCEPTANCE_LAUNCH_FILE: _file, PSModulePath: _modules, PSMODULEPATH: _upper, PSExecutionPolicyPreference: _policy, ...env } = process.env
  const result = await runBinary({ binary: process.execPath, args: ["-e", show, "--", ...args], cwd: root, env: { ...env, MARK: "caf\u00e9" }, timeoutMs: 60000 })
  assert.equal(result.status, 7, result.stderr)
  const [got, cwd, added, mark] = JSON.parse(result.stdout)
  assert.deepEqual(got, args)
  assert.equal(path.relative(root, cwd), "")
  assert.deepEqual(added.filter((name) => !(name in env)), [])
  assert.equal(mark, "caf\u00e9")
  assert.equal(result.stderr.trim(), "to stderr")
  assert.deepEqual([result.timedOut, result.startError], [false, null])
})

test("an agent that can't be started is reported as such", async () => {
  const temp = await mkTempRoot("boot acceptance ")
  const binary = path.join(temp, windows ? "claude.exe" : "claude")
  writeFileSync(binary, "not a program", { mode: 0o755 })
  const { startError } = await runBinary({ binary: windows ? binary : path.join(temp, "missing"), args: [], cwd: os.tmpdir(), env: process.env, timeoutMs: 60000 })
  assert.equal(typeof startError, "string")
  assert.notEqual(startError, "")
})

test("a boot acceptance call ends at its time limit, with the agent it is still running", async () => {
  // Both end by themselves and say so, so a limit that ends nothing fails the test and leaves nothing running.
  const wait = "setTimeout(() => { console.log('ended by itself') }, 90000)"
  const idle = JSON.stringify(wait)
  const agent = (then, detached) => `const c = require("node:child_process").spawn(process.execPath, ["-e", ${idle}], { detached: ${detached}, windowsHide: true, stdio: "inherit" }); console.log(c.pid); ${then}`
  const call = (then, detached = false) => runBinary({ binary: process.execPath, args: ["-e", agent(then, detached)], cwd: root, env: process.env, timeoutMs: 20000 })
  // On Windows, Node ends an ordinary child when it exits; only a detached one outlives its agent. It ends with the agent's job, so that call needn't wait for the limit.
  const [hung, gone] = await Promise.all([call(wait, windows), call("c.unref()", windows)])
  const [hungChild, goneChild] = [hung, gone].map((result) => {
    assert.equal(result.timedOut, result === hung || !windows)
    assert.doesNotMatch(result.stdout, /ended by itself/u)
    const pid = Number.parseInt(result.stdout, 10)
    assert.ok(pid > 0, `no process number: ${result.stdout}\n${result.stderr}`)
    return pid
  })
  assert.notEqual(hung.status, 0, "the limit ended nothing")
  assert.equal(gone.status, 0, "this agent exits before the limit")
  const deadline = Date.now() + 20000
  while (Date.now() < deadline && (alive(hungChild) || alive(goneChild))) await new Promise((resolve) => setTimeout(resolve, 50))
  assert.deepEqual([alive(hungChild), alive(goneChild)], [false, false])
})

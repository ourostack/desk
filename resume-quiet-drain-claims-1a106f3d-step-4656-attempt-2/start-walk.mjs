import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"

const root = process.cwd()
const plugin = path.join(root, "plugins", "desk")
const { version } = JSON.parse(readFileSync(path.join(plugin, ".claude-plugin", "plugin.json"), "utf8"))
const { hooks: { sessionStart: [hook] } } = JSON.parse(readFileSync(path.join(plugin, "hooks", "copilot-hooks.json"), "utf8"))
assert.equal(version, process.env.RELEASE)
assert.equal(hook.timeoutSec, 20)
const ps = path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
const boot = path.join(plugin, "hooks", "lib", "boot-checks.cjs")
const preloadFixture = path.join(root, "tests", "desk", "mcp", "__tests__", "_boot_fixture_preload.cjs")
const log = record => console.log(JSON.stringify({ version, ...record }))

for (const kind of ["migration", "problem", "tidy", "locked-migration"]) {
  for (let repeat = 1; repeat <= (kind === "locked-migration" ? 1 : 2); repeat++) {
    const dir = path.join(process.env.EVIDENCE, `start-verified-${kind}-${repeat}`)
    mkdirSync(dir)
    const fixture = path.join(dir, "boot.cjs")
    const preload = path.join(dir, "preload.cjs")
    const delay = path.join(dir, "only-write-receipt.cjs")
    const began = path.join(dir, "started.jsonl")
    const ended = path.join(dir, "finished.jsonl")
    const migrate = kind.endsWith("migration")
    const check = kind === "problem" ? `async () => { throw new Error("synthetic problem"); }`
      : `async ({ launch, env }) => { await launch("a-desk", env); return {}; }`
    writeFileSync(fixture, `const migration = require(${JSON.stringify(boot)}).migrationLine;
module.exports = {
  timing: { optionalLinesDeadlineMs: 12000 },
  options: { totalBudgetMs: 10000, checkBudgets: { synthetic: 8000 } },
  checks: ${migrate ? "[]" : `[{ id: "synthetic", budgetMs: 12000, run: ${check} }]`},
  migrationLine: ${migrate ? `opts => migration({ ...opts, pluginRoot: null })` : `async () => ""`},
};`)
    writeFileSync(preload, `
const fs = require("node:fs");
const cp = require("node:child_process");
const original = cp.spawn;
cp.spawn = function(file, args, opts) {
  const index = args?.findIndex(arg => arg === "--repair" || arg.endsWith("file-desk-problem.js"));
  if (!(index >= 0)) return original.call(this, file, args, opts);
  const child = original.call(this, process.execPath, [process.env.OBSERVE_REPAIR, ...args.slice(index + 1)], opts);
  child.once("spawn", () => fs.appendFileSync(process.env.OBSERVE_STARTED, JSON.stringify({ pid: child.pid, at: Date.now() }) + "\\n"));
  return child;
};
`)
    writeFileSync(delay, `
setTimeout(() => {
  require("node:fs").appendFileSync(process.env.OBSERVE_FINISHED, JSON.stringify({ pid: process.pid, at: Date.now(),
    session: process.env.COPILOT_AGENT_SESSION_ID }) + "\\n");
}, 4200);
`)
    const mode = kind === "locked-migration" ? "$ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage'; " : ""
    const cmd = `$PSModuleAutoLoadingPreference = 'None'; ${mode}${hook.powershell.replaceAll("${PLUGIN_ROOT}", plugin)}`
    const lead = Date.now()
    const child = spawn(ps, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(cmd, "utf16le").toString("base64")], {
      cwd: dir, windowsHide: true, timeout: 24000, stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env, HOME: dir, USERPROFILE: dir, TEMP: dir, TMP: dir, XDG_STATE_HOME: path.join(dir, "state"),
        PLUGIN_ROOT: plugin, DESK_AUTO_BOOT: "0", DESK: "",
        NODE_OPTIONS: `--require=${JSON.stringify(preload)} --require=${JSON.stringify(preloadFixture)}`,
        DESK_TEST_BOOT_FIXTURE: fixture, OBSERVE_REPAIR: delay, OBSERVE_STARTED: began, OBSERVE_FINISHED: ended,
      },
    })
    log({ kind, repeat, dir, process: child.pid, deadlineMs: 24000 })
    let output = "", stderr = "", exitMs
    child.stdout.on("data", data => { output += data })
    child.stderr.on("data", data => { stderr += data })
    child.on("exit", () => { exitMs = Date.now() - lead })
    child.stdin.on("error", err => { stderr += String(err) })
    child.stdin.end(JSON.stringify({ sessionId: `observe-${kind}`, cwd: dir, source: "new" }))
    const close = await new Promise((resolve, reject) => {
      child.once("error", reject)
      child.once("close", (code, signal) => resolve({ code, signal, exitMs, closeMs: Date.now() - lead }))
    })
    const deadline = Date.now() + 8000
    while (!existsSync(ended) && Date.now() < deadline) await sleep(100)
    const lines = file => existsSync(file) ? readFileSync(file, "utf8").trim().split(/\r?\n/).map(JSON.parse) : []
    const receipts = { began: lines(began), ended: lines(ended) }
    let answer
    try { answer = JSON.parse(output) } catch { answer = null }
    log({ kind, repeat, limitMs: 20000, ...close, closedBeforeRepair: receipts.ended.length === 1 && lead + close.closeMs < receipts.ended[0].at,
      answerKeys: Object.keys(answer ?? {}), stderr, ...receipts })
  }
}

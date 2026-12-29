// Runs the real Copilot CLI in a throwaway profile against a scripted local model, once per runtime state, and prints what the agent was told.
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import { spawn, execFileSync } from "node:child_process"
const T = fs.realpathSync(process.env.RUNNER_TEMP), HERE = path.resolve("scratch-4307"), SRC = path.join(T, "plugins/desk")
const WIN = process.platform === "win32", SH = WIN ? "powershell" : "bash"
const pkg = path.join(execFileSync("npm", ["root", "-g"], { encoding: "utf8", shell: WIN }).trim(), "@github/copilot")
const loader = path.join(pkg, "npm-loader.js"), entry = fs.existsSync(loader) ? loader : path.join(pkg, "index.js")
// The system folders without any node.
const bare = path.join(T, "bare"); fs.mkdirSync(bare)
for (const d of WIN ? [] : ["/bin", "/usr/bin"]) for (const f of fs.readdirSync(d)) if (!/^(node|nodejs|npm|npx)$/.test(f)) try { fs.symlinkSync(path.join(d, f), path.join(bare, f)) } catch {}
const S = process.env.SystemRoot, base = WIN ? [`${S}\\System32`, S, `${S}\\System32\\WindowsPowerShell\\v1.0`, "C:\\Program Files\\PowerShell\\7", "C:\\Program Files\\Git\\cmd"].join(";") : bare, J = path.delimiter
const P = { none: base, n16: process.env.N16 + J + base, n22: process.env.N22 + J + base }
const OLD = { none: bare, n16: `${process.env.N16}:${bare}`, n22: `${process.env.N22}:${bare}` }
let port = 9100
async function run(name, { node, script, plugins, extra = [], keep = false, prep }) {
  const d = path.join(T, "case", name.split(",")[0]), work = path.join(d, "work"), home = path.join(d, "home")
  if (!keep) { fs.mkdirSync(work, { recursive: true }); fs.mkdirSync(home, { recursive: true }); fs.writeFileSync(path.join(work, "README.md"), "hi\n"); execFileSync("git", ["-C", work, "init", "-q"]) }
  const mine = path.join(d, "desk"); if (!keep) fs.cpSync(SRC, mine, { recursive: true })
  prep?.(d, mine)
  const p = port++, log = path.join(d, `model-${p}.jsonl`)
  const srv = spawn(process.execPath, [path.join(HERE, "server.mjs")], { env: { ...process.env, PORT: p, LOG: log, SCRIPT: JSON.stringify(script(d, work, mine)) }, stdio: "inherit" })
  await new Promise((r) => setTimeout(r, 1000))
  const env = { ...(WIN ? Object.fromEntries(["SystemRoot", "SystemDrive", "OS", "PATHEXT", "ComSpec", "ProgramFiles", "ProgramData", "windir"].map((k) => [k, process.env[k]])) : {}), USERPROFILE: home, LOCALAPPDATA: path.join(home, "AppData/Local"), APPDATA: path.join(home, "AppData/Roaming"), TEMP: d, TMP: d, HOME: home, TMPDIR: d, USER: "probe", TERM: "dumb", SHELL: "/bin/bash", PATH: P[node], COPILOT_HOME: path.join(home, ".copilot"), COPILOT_CACHE_HOME: path.join(T, "copilot-cache"), COPILOT_AUTO_UPDATE: "false", COPILOT_PLUGIN_DIR_ONLY: "true", COPILOT_DISABLE_LOGIN_SHELL_ENV: "1", COPILOT_PROVIDER_BASE_URL: `http://127.0.0.1:${p}/v1`, COPILOT_PROVIDER_TYPE: "openai", COPILOT_PROVIDER_API_KEY: "none", COPILOT_MODEL: "scripted" }
  const dirs = (plugins ? plugins(d, mine) : [mine]).flatMap((x) => ["--plugin-dir", x])
  const started = Date.now()
  const { code, out } = await new Promise((r) => {
    let out = ""
    const c = spawn(process.execPath, [entry, "-p", "Run the script.", "--allow-all", "--autopilot", "--max-autopilot-continues", "2", "--disable-builtin-mcps", "--no-custom-instructions", "--log-dir", path.join(d, "logs"), "--log-level", "all", ...dirs, ...extra], { cwd: work, env, stdio: ["ignore", "pipe", "pipe"] })
    c.stdout.on("data", (x) => out += x); c.stderr.on("data", (x) => out += x)
    const t = setTimeout(() => c.kill("SIGKILL"), 240000)
    c.on("close", (code) => { clearTimeout(t); r({ code, out }) })
  })
  srv.kill()
  console.log(`\n##### ${name}: exit ${code}, ${Math.round((Date.now() - started) / 1000)} s`)
  let last = []
  try { last = JSON.parse(fs.readFileSync(log, "utf8").trim().split("\n").at(-1)).messages } catch { console.log("NO MODEL CALL\n" + out.slice(0, 1500)) }
  const names = {}
  for (const m of last) {
    for (const c of m.tool_calls ?? []) names[c.id] = c.function.name
    const text = typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "")
    if (m.role === "tool") console.log(`  ${names[m.tool_call_id]} -> ${text.trim().slice(0, 900)}`)
    else if (m.role === "user" &&  !/^<(system_reminder|current_datetime)/.test(text)) console.log(`  [told] ${text.slice(0, 420)}`)
  }
  console.log(`  finished with task_complete: ${/^done$/m.test(out)}`)
  const hookLines = new Set()
  for (const f of fs.readdirSync(path.join(d, "logs"))) for (const l of fs.readFileSync(path.join(d, "logs", f), "utf8").split("\n")) if (/\[(ERROR|WARNING)\].*hook/i.test(l) && !/managed hooks/.test(l)) hookLines.add(l.slice(25, 330))
  for (const l of [...hookLines].slice(0, 8)) console.log("  [log]", l)
}
const tools = (first) => (d, work, mine) => [...(first ? [[SH, { command: first(d, work, mine), description: "setup" }]] : []), [SH, { command: WIN ? "Get-Date" : "date", description: "d" }], ["view", { path: path.join(d, "keep.md") }], ["sql", { description: "q", query: "select 1" }], ["create", { path: path.join(d, "new.md"), file_text: "x" }], ["list_agents", {}], ["task_complete", { summary: "done" }]]
const keep = (d) => fs.writeFileSync(path.join(d, "keep.md"), "hi\n")
await run("no-node", { node: "none", script: tools(), prep: keep })
await run("no-node, second wake", { node: "none", script: tools(), keep: true, extra: ["--continue"], prep: (d) => fs.rmSync(path.join(d, "new.md"), { force: true }) })
await run("node-16", { node: "n16", script: tools(), prep: keep })
await run("node-22", { node: "n22", script: tools(), prep: keep })
await run("plugin-copy-removed", { node: "n22", script: tools((d, w, mine) => WIN ? `Remove-Item -Recurse -Force '${mine}'` : `rm -rf '${mine}'`), prep: keep })
await run("working-folder-removed", { node: "n22", script: tools((d, w) => WIN ? `Remove-Item -Recurse -Force '${w}'` : `rm -rf '${w}'`), prep: keep })
await run("hook-too-slow", { node: "n22", script: tools(), prep: (d, mine) => { keep(d); for (const f of ["git-guard.cjs", "copilot-durable-files.cjs"]) fs.writeFileSync(path.join(mine, "hooks", f), "setTimeout(() => console.log('{}'), 30000)\n") } })
await run("hook-crashes", { node: "n22", script: tools(), prep: (d, mine) => { keep(d); for (const f of ["git-guard.cjs", "copilot-durable-files.cjs"]) fs.writeFileSync(path.join(mine, "hooks", f), "throw new Error('broken hook')\n") } })
await run("other-plugin-with-no-matcher", { node: "none", script: tools(), prep: (d) => {
  keep(d); const o = path.join(d, "other"); fs.mkdirSync(path.join(o, ".claude-plugin"), { recursive: true })
  fs.writeFileSync(path.join(o, ".claude-plugin/plugin.json"), JSON.stringify({ name: "other-desk", version: "1.0.0", description: "x", hooks: "./hooks.json" }))
  fs.writeFileSync(path.join(o, "hooks.json"), JSON.stringify({ version: 1, hooks: { preToolUse: [{ type: "command", bash: "node nothing.cjs", powershell: "node nothing.cjs", timeoutSec: 5 }] } }))
}, plugins: (d, mine) => [mine, path.join(d, "other")] })
await run("deliberate-refusal", { node: "n22", prep: keep, script: () => [[SH, { command: "cat ~/.netrc", description: "x" }], ["task_complete", { summary: "done" }]] })

await run("no-node-chat", { node: "none", prep: keep, script: () => Array.from({ length: 3 }, () => [SH, { command: "echo again", description: "x" }]).concat([["task_complete", { summary: "done" }]]) })

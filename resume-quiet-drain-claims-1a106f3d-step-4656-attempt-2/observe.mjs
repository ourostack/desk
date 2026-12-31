import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { pathToFileURL } from "node:url"

const root = process.cwd()
const plugin = path.join(root, "plugins", "desk")
const read = file => JSON.parse(readFileSync(file, "utf8"))
const version = read(path.join(plugin, ".claude-plugin", "plugin.json")).version
const print = row => console.log(JSON.stringify({ version, ...row }))
assert.equal(version, process.env.RELEASE)

function git(cwd, ...args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 10000 })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout.trim()
}

if (process.argv[2] === "identity") {
  print({ sha: process.env.RELEASE_SHA, node: process.version, git: git(root, "--version"), install: root })
}

if (process.argv[2] === "save") {
  const { desk_save } = await import(pathToFileURL(path.join(plugin, "mcp", "src", "tools", "desk-save.js")))
  const cases = path.join(process.env.OBSERVE_SAVE_ROOT ?? process.env.EVIDENCE, "save-cases")
  mkdirSync(cases)
  process.env.GIT_CEILING_DIRECTORIES = cases
  for (const kind of ["broken-config", "broken-HEAD", "not-a-repository", "healthy"]) {
    const cwd = path.join(cases, kind)
    mkdirSync(cwd)
    if (kind !== "not-a-repository") {
      git(cwd, "init", "-q")
      git(cwd, "config", "user.name", "Synthetic observer")
      git(cwd, "config", "user.email", "observer@example.invalid")
    }
    const config = path.join(cwd, ".git", "config")
    const configBytes = kind === "broken-config" ? readFileSync(config) : null
    if (configBytes) appendFileSync(config, "\n[broken\n")
    if (kind === "broken-HEAD") writeFileSync(path.join(cwd, ".git", "HEAD"), "broken\n")
    if (kind === "healthy") assert.equal(path.resolve(git(cwd, "rev-parse", "--show-toplevel")), cwd)
    else assert.notEqual(spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd, timeout: 10000 }).status, 0)
    const text = "synthetic note\n"
    const result = await desk_save({
      deskRoot: cwd,
      input: { files: [{ path: "note.md", content: text }], message: "Observe save" },
      schedulePush: () => {},
    })
    const contents = readFileSync(path.join(cwd, "note.md"), "utf8")
    assert.equal(contents, text)
    print({ kind, contents, result })
    if (configBytes) {
      writeFileSync(config, configBytes)
      const retry = await desk_save({ deskRoot: cwd, input: { paths: ["note.md"], message: "After repair" }, schedulePush: () => {} })
      print({ kind: "repaired-config", result: retry, committedText: git(cwd, "show", "HEAD:note.md") })
    }
  }
}

if (process.argv[2] === "archive") {
  const file = path.join(process.env.EVIDENCE, "archive-trace.jsonl")
  const events = existsSync(file) ? readFileSync(file, "utf8").trim().split(/\r?\n/).filter(Boolean).map(JSON.parse) : []
  const starts = events.filter(row => row.event === "start")
  const commands = Object.create(null)
  for (const row of starts) {
    const key = row.argv.slice(1).find(arg => !arg.startsWith("-")) ?? "(option only)"
    commands[key] = (commands[key] ?? 0) + 1
  }
  print({ gitStarts: starts.length, byCommand: commands })
}

if (process.argv[2] === "hooks") {
  assert.equal(process.platform, "win32")
  const evidence = process.env.EVIDENCE
  const { hooks } = read(path.join(plugin, "hooks", "copilot-hooks.json"))
  assert.equal(hooks.sessionEnd[0].timeoutSec, 3)
  const cwd = path.join(evidence, "end-workspace")
  mkdirSync(cwd)
  git(cwd, "init", "-q")
  const preload = path.join(evidence, "worker-receipt.cjs")
  writeFileSync(preload, `
if (process.argv.includes("--worker") && /[\\\\/]session-end\\.cjs$/u.test(process.argv[1])) {
  const fs = require("node:fs");
  const path = require("node:path");
  const file = process.env.PROBE_RECEIPT;
  const record = (stage, extra = {}) => fs.appendFileSync(file, JSON.stringify({ stage, pid: process.pid, at: Date.now(), ...extra }) + "\\n");
  const target = require(path.join(path.dirname(process.argv[1]), "lib", "sync-end.cjs"));
  const run = target.runHook;
  target.runHook = async args => {
    record("started", { cwdMatches: args.payload?.cwd === process.env.PROBE_CWD, reason: args.payload?.reason });
    await new Promise(resolve => setTimeout(resolve, 4200));
    const result = await run(args);
    record("finished", { result });
    return result;
  };
}
`)
  const command = hooks.sessionEnd[0].powershell.replaceAll("${PLUGIN_ROOT}", plugin)
  const powershell = path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
  const encoded = line => Buffer.from(line, "utf16le").toString("base64")
  const launch = async (label, line, input, env) => {
    const start = Date.now()
    const child = spawn(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded(line)], {
      cwd, env, windowsHide: true, timeout: 75000, stdio: ["pipe", "pipe", "pipe"],
    })
    let output = "", errors = "", exitMs
    print({ label, process: child.pid, deadlineMs: 75000 })
    child.stdout.on("data", data => { output += data })
    child.stderr.on("data", data => { errors += data })
    child.on("exit", () => { exitMs = Date.now() - start })
    child.stdin.on("error", err => { errors += String(err) })
    child.stdin.end(input)
    return await new Promise((resolve, reject) => {
      child.once("error", reject)
      child.once("close", (code, signal) => resolve({ code, signal, start, exitMs, closeMs: Date.now() - start, output, errors }))
    })
  }
  for (const kind of ["indexed", "cold"]) {
    for (let repeat = 1; repeat <= 3; repeat++) {
      const label = `${kind}-${repeat}`
      const cache = path.join(evidence, `${label}-module-cache`)
      const receipt = path.join(evidence, `${label}-receipt.jsonl`)
      const env = {
        ...process.env, PSModuleAnalysisCachePath: cache,
        NODE_OPTIONS: `--require=${JSON.stringify(preload)}`, PROBE_RECEIPT: receipt, PROBE_CWD: cwd,
        DESK: cwd,
      }
      if (kind === "indexed") {
        const seed = await launch(`${label}-seed`, '$ExecutionContext.SessionState.LanguageMode; Get-Module -ListAvailable | Out-Null; Start-Sleep -Seconds 8', "", env)
        print({ label: `${label}-seed`, ...seed })
      }
      const hadIndex = existsSync(cache)
      const run = await launch(label, command, JSON.stringify({ reason: "exit", cwd }), env)
      const deadline = Date.now() + 15000
      let receipts = []
      while (Date.now() < deadline) {
        if (existsSync(receipt)) {
          receipts = readFileSync(receipt, "utf8").trim().split(/\r?\n/).map(JSON.parse)
          if (receipts.some(row => row.stage === "finished")) break
        }
        await sleep(250)
      }
      print({ label, hadIndex, limitMs: 3000, ...run, receipts })
    }
  }
}

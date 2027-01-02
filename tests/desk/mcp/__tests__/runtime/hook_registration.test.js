// The unused-code check lists hook files by name instead of by glob, so a hook that is not listed is reported as unused code. This keeps the list equal to what the hosts register.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { readdirSync, readFileSync, statSync } from "node:fs"
import * as path from "node:path"
import { fileURLToPath } from "node:url"

const repository = path.resolve(fileURLToPath(new URL("../../../../../", import.meta.url)))
const read = (...parts) => readFileSync(path.join(repository, ...parts), "utf8")

// knip.jsonc holds comments, and a comment marker can sit inside a string (a URL), so strip them with a small scanner that knows about strings.
function parseJsonc(text) {
  let out = ""
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (c === '"') {
      let j = i + 1
      while (text[j] !== '"') j += text[j] === "\\" ? 2 : 1
      out += text.slice(i, j + 1)
      i = j
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++
      out += "\n"
    } else {
      out += c
    }
  }
  return JSON.parse(out)
}

const knip = parseJsonc(read("tools", "unused-code", "knip.jsonc"))
const registered = (...files) => new Set(files.flatMap((file) => [...read(...file).matchAll(/hooks[\\/]+([\w-]+\.cjs)/gu)].map((match) => match[1])).concat(["turn-end.cjs", "claude-session-start.cjs", "copilot-session-start.cjs"]))

test("the Desk hooks the unused-code check lists are the ones hooks.json and copilot-hooks.json register, plus boot-checks.cjs and the factory's on-demand hooks", () => {
  const entries = knip.workspaces["plugins/desk/hooks"].entry
  const hooks = registered(["plugins", "desk", "hooks", "hooks.json"], ["plugins", "desk", "hooks", "copilot-hooks.json"])
  assert.ok(hooks.size > 0)
  for (const hook of hooks) assert.ok(entries.includes(hook), `${hook} is registered but not listed in knip.jsonc`)
  // Since Epoch 3 the factory's hooks are registered nowhere and started by no session start: a person starts them, or a host that registers one.
  const onDemand = new Set(["factory-end.cjs", "factory-start.cjs", "loop-start.cjs"])
  for (const name of onDemand) assert.ok(!hooks.has(name), `${name} must not be registered: the factory runs nothing at session start or per turn`)
  const bootChecks = read("plugins", "desk", "hooks", "lib", "boot-checks.cjs")
  for (const entry of entries.filter((name) => !hooks.has(name) && !onDemand.has(name))) {
    assert.ok(bootChecks.includes(`"${entry}"`), `${entry} is listed in knip.jsonc but neither registered nor started by lib/boot-checks.cjs`)
  }
  for (const entry of entries) {
    assert.ok(readdirSync(path.join(repository, "plugins", "desk", "hooks")).includes(entry), `${entry} does not exist`)
  }
})

// A hook's logic is a module with named exports under lib/, which knip checks export by export. A registered file that exported its own members would be loaded as one whole object again, which knip cannot see through.
test("the hook files hosts register or start by path are thin entries over lib/, with no exports of their own", () => {
  for (const name of ["boot-checks.cjs", "factory-end.cjs", "session-end.cjs", "turn-end.cjs"]) {
    const text = read("plugins", "desk", "hooks", name)
    assert.doesNotMatch(text, /module\.exports|exports\./u, `${name} must not export`)
    assert.match(text, new RegExp(`require\\("\\./lib/${name.replace(".", "\\.")}"\\)`, "u"), `${name} must call its module under lib/`)
    assert.ok(text.split("\n").length <= 12, `${name} must stay a thin entry`)
  }
})

// Tests reach the boot registry through a preload that lives under tests/. Nothing shipped may load code a session's environment names.
function shippedFiles(directory) {
  return readdirSync(directory).flatMap((name) => {
    if (name === "node_modules" || name === "changelog.d" || name === "CHANGELOG.md") return []
    const full = path.join(directory, name)
    return statSync(full).isDirectory() ? shippedFiles(full) : [full]
  })
}

test("no shipped Desk file reads a test seam, and no hook requires or imports a path read straight from the environment", () => {
  const hooks = path.join(repository, "plugins", "desk", "hooks")
  for (const file of shippedFiles(path.join(repository, "plugins", "desk"))) {
    const text = readFileSync(file, "utf8")
    assert.doesNotMatch(text, /DESK_BOOT_OVERRIDES|DESK_TEST_BOOT_FIXTURE/u, `${path.relative(repository, file)} must not read a test seam`)
    if (file.startsWith(hooks) && /\.(?:cjs|js)$/u.test(file)) {
      assert.doesNotMatch(text, /\b(?:require|import)\([^)]*\b(?:process\.)?env\b/u, `${path.relative(repository, file)} loads a path taken from the environment`)
    }
  }
})

// On Windows a bare `bash` resolves through PATH, and a standard user can have the WSL relay bash.exe first with no distro installed, where it exits 1. Every registered Desk hook command is Node, so none depends on which shell comes first.
// The session-start commands first check, in the host's own shell, that a `node` is on PATH, and otherwise source hooks/node-missing.sh (or print the PowerShell literal) to say what to install; they still start no other shell.
// The two hooks the agent waits for longest source a step of their own (turn-end.sh, session-start.sh), which starts node.
// A missing file sourced without the check ends dash with 2, which sends Claude back to work.
const TURN_END = /^desk_host=(?:claude|copilot); desk_root="[^"]+"; if \[ -r "[^"]+\/hooks\/turn-end\.sh" \]; then \. "[^"]+\/hooks\/turn-end\.sh"; fi$/u
const NODE_GUARD = /^if command -v node >\/dev\/null 2>&1; then (?:node "[^"]+"(?: "[^"]+")*|desk_host=(?:claude|copilot); desk_root="[^"]+"; if \[ -r "[^"]+\/hooks\/session-start\.sh" \]; then \. "[^"]+\/hooks\/session-start\.sh"; fi); else desk_host=(?:claude|copilot); \. "[^"]+\/hooks\/node-missing\.sh"; fi$/u
const NODE_GUARD_POWERSHELL = /^if \(Get-Command node -CommandType Application -ErrorAction SilentlyContinue\) \{ \$env:DESK_START_REPAIRS = "[^"]+"; node ("[^"]+[\\/]hooks[\\/]copilot-session-start\.cjs"); \$code = \$LASTEXITCODE; try \{ if \(\[IO\.File\]::Exists\(\$env:DESK_START_REPAIRS\)\) \{ .+ --repairs"\); .+\[Diagnostics\.Process\]::Start\(\$deskStart\) \} \} catch \{ node \1 --repairs \}; exit \$code \} else \{ \$nodeDir = .+; if \(\$nodeDir\) \{ .+ \} elseif \(\$env:NVM_HOME\) \{ '\{"additionalContext":"[^']+"\}' \} else \{ '\{"additionalContext":"[^']+"\}' \} \}$/u
// Copilot refuses the tool when a pre-tool command fails, so these say why the check didn't run and let the call through. PowerShell throws when there's no `node`, so its form starts inside a try.
// Copilot runs its `bash` text in bash, and uses a whole core from the start of a hook until the hook reads its input: a Mac with many pipes open gives a
// new one 512 bytes. So the hooks that run on every command or edit take the input in the shell before node starts. `cat` takes what is left of a large one.
const READ_FIRST = `IFS= read -r -d '' -n 16384 hook_call && hook_call="$hook_call$(cat)"; printf %s "$hook_call" | `
const READS_FIRST = /\/hooks\/(?:git-guard|copilot-durable-files)\.cjs"/u
const PRE_TOOL = /^node "[^"]+\/hooks\/([\w-]+\.cjs)"(?: [a-z]+)* \|\| \{ .*desk_hook=\1\b.*\/hooks\/pre-tool-failed\.sh".*; fi; \}$/u
const PRE_TOOL_POWERSHELL = /^\$global:LASTEXITCODE = \$null; try \{ node "[^"]+\/hooks\/([\w-]+\.cjs)"(?: [a-z]+)* \} catch \{ \}; if \(\$LASTEXITCODE -ne 0\) \{ .*\$deskHook = '\1';.*\/hooks\/pre-tool-failed\.ps1".*\}; exit 0$/u
// Windows PowerShell starts the session-end worker itself, so the worker doesn't hold the output pipe Copilot waits for.
const SESSION_END_POWERSHELL = /^try \{ \$deskInput = .+; \$env:DESK_SESSION_END = .+\[Diagnostics\.Process\]::Start\(\$deskStart\) \} catch \{ node "[^"]+\/hooks\/session-end\.cjs" copilot \}$/u
test("a hook that reads first hands node the whole input and keeps node's exit code", { skip: process.platform === "win32" }, () => {
  const count = `node -e 'let n = 0; process.stdin.on("data", (d) => { n += d.length }).on("end", () => { console.log(n); process.exitCode = 3 })'`
  for (const size of [0, 1, 16383, 16384, 16385, 200000]) {
    const input = "é".repeat(size)
    const run = spawnSync("bash", ["--norc", "--noprofile", "-c", READ_FIRST + count], { input, encoding: "utf8", env: { ...process.env, LC_ALL: "C.UTF-8" } })
    assert.deepEqual([run.stdout.trim(), run.status], [String(Buffer.byteLength(input)), 3], `${size} characters`)
  }
})

test("no command in hooks.json or copilot-hooks.json starts with bash or sh, and only session start runs a node check first", () => {
  const claude = JSON.parse(read("plugins", "desk", "hooks", "hooks.json"))
  const copilot = JSON.parse(read("plugins", "desk", "hooks", "copilot-hooks.json"))
  const commands = [
    ...Object.entries(claude.hooks).flatMap(([event, groups]) => groups.flatMap((group) => group.hooks.map((hook) => [event, hook.command, false]))),
    ...Object.entries(copilot.hooks).flatMap(([event, hooks]) => hooks.flatMap((hook) => [[event, hook.bash, false], [event, hook.powershell, true]])),
  ]
  assert.ok(commands.length >= 10)
  for (const [event, text, powershell] of commands) {
    assert.equal(typeof text, "string")
    const readsFirst = /^(?:pre|post)ToolUse$/u.test(event) && !powershell && READS_FIRST.test(text)
    if (readsFirst) assert.ok(text.startsWith(READ_FIRST), `${text} must read its input before it starts node`)
    const command = readsFirst ? text.slice(READ_FIRST.length) : text
    assert.doesNotMatch(command, /^\s*(?:bash|sh|\/bin\/(?:ba)?sh)(?:\s|$|\.exe)/iu, `${command} starts a shell`)
    if (/^sessionstart$/iu.test(event)) assert.match(command, powershell ? NODE_GUARD_POWERSHELL : NODE_GUARD, `${event} must check for node first`)
    else if (/^(?:stop|agentstop)$/iu.test(event) && !powershell) assert.match(command, TURN_END)
    else if (event === "sessionEnd" && powershell) assert.match(command, SESSION_END_POWERSHELL)
    else if (event === "preToolUse") assert.match(command, powershell ? PRE_TOOL_POWERSHELL : PRE_TOOL)
    else assert.match(command, /^node\s/u, `${command} must start with node`)
  }
})

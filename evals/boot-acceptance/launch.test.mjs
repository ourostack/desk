import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { test } from "node:test"

import { findCopilotBinary } from "./copilot.mjs"
import { findClaudeBinary, resolveProgram } from "./launch.mjs"
import { CLAUDE_CREDENTIALS, CLAUDE_PROFILE, claudeCredentialsLink, claudeSignInProblem } from "./lib.mjs"
import { buildContext, notRunProblem, parseTranscript } from "./run.mjs"
import { buildChildEnv } from "./safety.mjs"

const on = (...files) => (file) => files.includes(file)

test("Claude Code and Copilot are found where Windows installs them", () => {
  const claude = (PATH, ...files) => findClaudeBinary({ env: { PATH }, home: "C:\\Users\\sam", platform: "win32", exists: on(...files) })
  const npm = "C:\\Users\\sam\\AppData\\Roaming\\npm"
  const own = "C:\\Users\\sam\\.local\\bin\\claude.exe"
  assert.equal(claude(`C:\\Windows;"${npm}"`, `${npm}\\claude`, `${npm}\\claude.cmd`), `${npm}\\claude.cmd`)
  assert.equal(claude(`C:\\a;${npm}`, "C:\\a\\claude.cmd", "C:\\a\\claude.exe", `${npm}\\claude.cmd`), "C:\\a\\claude.exe")
  assert.equal(claude("C:\\Windows", own), own)
  assert.equal(claude("C:\\Windows"), null)
  const copilot = (PATH, ...files) => findCopilotBinary({ env: { PATH }, home: "C:\\Users\\sam", platform: "win32", exists: on(...files), list: () => [] })
  assert.equal(copilot(npm, `${npm}\\copilot`, `${npm}\\copilot.cmd`), `${npm}\\copilot.cmd`)
  assert.equal(copilot("C:\\winget", "C:\\winget\\copilot.exe"), "C:\\winget\\copilot.exe")
})

test("a .cmd file from npm stands for the program it names", () => {
  const cmd = "C:\\npm\\claude.cmd"
  const resolve = (text, ...files) => resolveProgram(cmd, { read: () => text, exists: on(...files), node: "C:\\node.exe" })
  const script = "C:\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js"
  const current = '@ECHO off\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n)\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*\r\n'
  const older = '@IF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe"  "%~dp0\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*\r\n) ELSE (\r\n  node  "%~dp0\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*\r\n)'
  for (const text of [current, older]) assert.deepEqual(resolve(text), { file: "C:\\node.exe", args: [script] })
  assert.deepEqual(resolve(current, "C:\\npm\\node.exe"), { file: "C:\\npm\\node.exe", args: [script] })
  assert.deepEqual(resolve('@ECHO off\r\n"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*\r\n'), { file: "C:\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe", args: [] })
  assert.throws(() => resolve("@call something-else.bat\r\n"), /no agent was started: .*claude\.cmd isn't a program npm installed/u)
  assert.deepEqual(resolveProgram("C:\\npm\\claude.exe"), { file: "C:\\npm\\claude.exe", args: [] })
})

test("on Windows a run signs in with what it is passed, then the sign-in file, and otherwise says what to set", () => {
  const realHome = mkdtempSync(path.join(os.tmpdir(), "boot-launch-"))
  try {
    const link = (env, platform = "win32") => claudeCredentialsLink({ host: "claude", env, realHome, platform })
    const problem = (env, platform = "win32") => claudeSignInProblem({ env, realHome, platform })
    assert.match(problem({}), /nothing to sign in with\. Set CLAUDE_CODE_OAUTH_TOKEN .* or ANTHROPIC_API_KEY/u)
    assert.equal(problem({}, "darwin"), null)
    mkdirSync(path.join(realHome, CLAUDE_PROFILE))
    writeFileSync(path.join(realHome, CLAUDE_PROFILE, CLAUDE_CREDENTIALS), "{}")
    assert.deepEqual([link({}), problem({})], [true, null])
    for (const name of ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]) assert.deepEqual([link({ [name]: "x" }), problem({ [name]: "x" })], [false, null], name)
    assert.equal(link({ ANTHROPIC_API_KEY: "x" }, "darwin"), true)
    for (const name of ["CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX"]) assert.match(problem({ [name]: "1", ANTHROPIC_API_KEY: "x" }), new RegExp(`${name} is on, and a run isn't given`, "u"))
    assert.equal(problem({ CLAUDE_CODE_USE_BEDROCK: "0", ANTHROPIC_API_KEY: "x" }), null)
  } finally {
    rmSync(realHome, { recursive: true, force: true })
  }
})

test("on Windows an agent gets what it needs to find its shell, and every name for home is the run's", () => {
  const parentEnv = { PATH: "C:\\bin", PATHEXT: ".EXE", "ProgramFiles(x86)": "C:\\x86", HOMEPATH: "\\Users\\sam", APPDATA: "C:\\Users\\sam\\AppData\\Roaming", GH_TOKEN: "x" }
  const build = (platform) => buildChildEnv({ parentEnv, homeDir: "D:\\run\\home", shimDir: "s", gitConfig: "g", ghLog: "l", platform })
  const env = build("win32")
  assert.deepEqual([env.PATHEXT, env["ProgramFiles(x86)"], env.GH_TOKEN], [".EXE", "C:\\x86", undefined])
  assert.deepEqual([env.HOMEDRIVE, env.HOMEPATH, env.APPDATA, env.LOCALAPPDATA], ["D:", "\\run\\home", "D:\\run\\home\\AppData\\Roaming", "D:\\run\\home\\AppData\\Local"])
  for (const name of ["PATHEXT", "HOMEPATH", "APPDATA"]) assert.equal(name in build("linux"), false, name)
})

const lines = (...events) => events.map((event) => JSON.stringify(event)).join("\n")
const notRun = (host, stdout, turn = {}) => notRunProblem({ host, turn: { status: 1, stderr: "", timedOut: false, startError: null, ...turn, stdout }, ctx: buildContext(parseTranscript(stdout, host)) })

test("a Copilot that did nothing is no run, and one that answered is", () => {
  assert.match(notRun("copilot", "", { stderr: "a library is missing" }), /stopped before it did anything \(exit code 1\): a library is missing/u)
  assert.match(notRun("copilot", lines({ type: "session.start", data: {} }, { type: "user.message", data: {} }, { type: "assistant.turn_start", data: {} }, { type: "result", exitCode: 1 })), /stopped before it did anything/u)
  assert.match(notRun("copilot", "", { timedOut: true }), /did nothing before its time limit/u)
  assert.equal(notRun("copilot", lines({ type: "assistant.message", data: { content: "hi" } }, { type: "result", exitCode: 0 })), null)
})

test("each way Claude Code says its sign-in was refused is no run, and other errors are scored", () => {
  const ended = (result, extra = {}) => notRun("claude", lines({ type: "system", subtype: "init", session_id: "s" }, { type: "result", is_error: true, result, ...extra }))
  for (const said of [
    "Not logged in · Please run /login",
    "API Error: 401 Invalid authentication credentials",
    "Failed to authenticate. API Error: 401 OAuth access token has expired",
    "Invalid auth token · Fix external auth token",
    "Your organization has disabled API key authentication",
    "Your account does not have access to Claude. Please login again or contact your administrator.",
    "API Error: Could not load credentials from any providers",
    "Your ANTHROPIC_API_KEY belongs to a disabled organization · Update or unset the environment variable",
    "API Error: 400 This organization has been disabled.",
  ]) assert.match(ended(said) ?? "", /refused its sign-in/u, said)
  assert.match(ended("New words for it", { api_error_status: 401 }), /refused its sign-in: New words for it/u)
  assert.equal(ended("API Error: 529 Overloaded", { api_error_status: 529 }), null)
  assert.equal(notRun("claude", lines({ type: "assistant", message: { content: [{ type: "tool_use", id: "1", name: "Bash", input: {} }] } }, { type: "result", is_error: true, result: "API Error: 401", api_error_status: 401 })), null)
})

import test from "node:test"
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout as pause } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { removeTree } from "../_remove_tree.js"
import sharedComputer from "../../../../../plugins/desk/hooks/lib/shared-computer.cjs"
import toolsLate from "../../../../../plugins/desk/mcp/src/runtime/tools-late.cjs"

const { SHARED_COMPUTER_RULE } = sharedComputer
const { TOOLS_LATE } = toolsLate

const PLUGIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../../plugins/desk")
const { setNote, takeNote } = createRequire(import.meta.url)(path.join(PLUGIN, "hooks/lib/turn-end-note.cjs"))
const SESSION = "11111111-2222-4333-8444-555555555555"
const skip = process.platform === "win32" ? "Windows runs these hooks in the foreground" : false

const registered = (host, event) => {
  const file = path.join(PLUGIN, "hooks", host === "copilot" ? "copilot-hooks.json" : "hooks.json")
  const entry = JSON.parse(readFileSync(file, "utf8")).hooks[event][0]
  return host === "copilot" ? entry.bash : entry.hooks[0].command
}

// A `node` first on PATH that runs `script`, with $REAL_NODE for the real one, stands in for a machine where Node is slow.
function machine(t, script) {
  const home = mkdtempSync(path.join(tmpdir(), "busy-hooks-"))
  t.after(() => removeTree(home))
  const bin = path.join(home, "bin")
  mkdirSync(bin)
  writeFileSync(path.join(bin, "node"), `#!/bin/sh\n${script}\n`)
  chmodSync(path.join(bin, "node"), 0o755)
  const env = { PATH: `${bin}:${process.env.PATH}`, HOME: home, REAL_NODE: process.execPath, PLUGIN_ROOT: PLUGIN, CLAUDE_PLUGIN_ROOT: PLUGIN, DESK_AUTO_BOOT: "0", DESK_HOOKS_CURRENT: "0" }
  const run = (host, event, payload, extra = {}) => {
    const started = Date.now()
    const result = spawnSync(host === "copilot" ? "bash" : "sh", ["-c", registered(host, event)], { env: { ...env, ...extra }, cwd: home, input: JSON.stringify(payload), encoding: "utf8", timeout: 30_000 })
    return { ...result, ms: Date.now() - started }
  }
  return { home, env, runs: path.join(home, ".local/state/ouroboros-skills/desk/hook-runs"), run }
}

async function until(check, what) {
  for (let i = 0; i < 150; i += 1) {
    if (check()) return
    await pause(200)
  }
  assert.fail(`never happened: ${what}`)
}

for (const host of ["copilot", "claude"]) {
  test(`${host}: a turn's end doesn't wait for a slow Node, and is still recorded`, { skip }, async (t) => {
    const { home, runs, run } = machine(t, 'sleep 5; exec "$REAL_NODE" "$@"')
    const log = host === "copilot" ? path.join(home, ".copilot/session-state", SESSION, "events.jsonl") : path.join(home, ".claude/projects/p", `${SESSION}.jsonl`)
    mkdirSync(path.dirname(log), { recursive: true })
    writeFileSync(log, `${JSON.stringify({ type: "other", timestamp: new Date().toISOString() })}\n`)
    const result = host === "copilot"
      ? run(host, "agentStop", { sessionId: SESSION, cwd: home, transcriptPath: log, stopReason: "end_turn", timestamp: Date.now() })
      : run(host, "Stop", { session_id: SESSION, cwd: home, transcript_path: log, hook_event_name: "Stop", last_assistant_message: "Done." })
    const ended = Date.now()
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout, "")
    assert.ok(result.ms < 4000, `answered after ${result.ms} ms`)
    const ledger = path.join(home, ".local/state/ouroboros-skills/desk/turn-ends", `${SESSION}.jsonl`)
    await until(() => existsSync(ledger), "the ending reached the ledger")
    const [entry] = readFileSync(ledger, "utf8").trim().split("\n").map((line) => JSON.parse(line))
    assert.match(JSON.stringify(entry), /foreign_session/u)
    // The hook rounds its time up to a whole millisecond, so it can equal `ended` or pass it by one. The check comes five seconds later.
    assert.ok(Date.parse(entry.at) < ended + 1000, "recorded as of the turn's end, not of the check")
    assert.deepEqual(readdirSync(runs), [])
  })

  const event = host === "copilot" ? "sessionStart" : "SessionStart"
  const contextOf = (result) => {
    assert.equal(result.status, 0, result.stderr)
    const answer = JSON.parse(result.stdout)
    return host === "copilot" ? answer.additionalContext : answer.hookSpecificOutput.additionalContext
  }

  test(`${host}: a session start hands over the last answer as soon as Node ends`, { skip }, (t) => {
    const { home, runs, run } = machine(t, `echo '{"additionalContext":"early"}'; echo '{"additionalContext":"whole"}'`)
    const result = run(host, event, { cwd: home })
    assert.equal(result.stdout, '{"additionalContext":"whole"}\n', result.stderr)
    assert.ok(result.ms < 6000, `answered after ${result.ms} ms`)
    assert.deepEqual(readdirSync(runs), [])
  })

  test(`${host}: the session-start hook ends its answer with a newline, which the shell needs to know it is whole`, (t) => {
    const { home, env } = machine(t, "")
    const { stdout } = spawnSync(process.execPath, [path.join(PLUGIN, "hooks", `${host}-session-start.cjs`)], { env: { ...env, DESK_HOOK_ANSWER: path.join(home, "answer") }, cwd: home, input: JSON.stringify({ cwd: home }), encoding: "utf8" })
    assert.ok(stdout.endsWith("}\n"), stdout.slice(-200))
  })

  test(`${host}: a session start whose Node hasn't answered says what to read, and lets it finish`, { skip }, async (t) => {
    const { home, runs, run } = machine(t, 'sleep 14; if [ -e "$DESK_HOOK_ANSWER.taken" ]; then echo given-up > "$HOME/late"; fi')
    const result = run(host, event, { cwd: home })
    assert.ok(result.ms < 13500, `answered after ${result.ms} ms`)
    assert.match(contextOf(result), /skills\/using-desk\/SKILL\.md before anything else.*Call desk_status/u)
    assert.ok(contextOf(result).includes(SHARED_COMPUTER_RULE), "word for word the rule in lib/shared-computer.cjs")
    assert.ok(contextOf(result).includes(TOOLS_LATE), "word for word the line in tools-late.cjs")
    await until(() => existsSync(path.join(home, "late")), "Node finished knowing its answer isn't read")
    await until(() => readdirSync(runs).length === 0, "the run's files are gone")
  })
}

// The real hook writes its early answers, then stalls: its whole answer is never written in time.
const STALLED = `echo 'process.stdout.write = () => true; setTimeout(() => {}, 15000)' > "$HOME/stall.cjs"; exec "$REAL_NODE" --require "$HOME/stall.cjs" "$@"`

test("a session start gives the foundation when only that is ready", { skip }, (t) => {
  const { home, run } = machine(t, STALLED)
  const context = JSON.parse(run("copilot", "sessionStart", { sessionId: SESSION, cwd: home }).stdout).additionalContext
  assert.match(context, /^Desk's startup was still running/u)
  assert.ok(context.includes(TOOLS_LATE))
  assert.match(context, /worker\.agent\.md/u)
  assert.ok(context.length > 3000, "carries the foundation itself")
  assert.ok(context.includes(SHARED_COMPUTER_RULE))
})

test("a resumed Claude session learns which Desk tools changed when the rest of its start is late", { skip }, (t) => {
  const { home, run } = machine(t, STALLED)
  const context = JSON.parse(run("claude", "SessionStart", { session_id: SESSION, source: "resume", cwd: home }).stdout).hookSpecificOutput.additionalContext
  assert.match(context, /^Before using a Desk tool you loaded earlier.*\n\nDesk's startup was still running/u)
  assert.ok(context.includes(TOOLS_LATE))
  assert.ok(context.length > 3000, "carries the foundation too")
  assert.ok(context.includes(SHARED_COMPUTER_RULE))
})

test("a session start waits for a Node that has already claimed the boot's result", { skip }, (t) => {
  const { home, run } = machine(t, `echo '{"additionalContext":"early"}'; : > "$DESK_HOOK_ANSWER.taken"; sleep 12; echo '{"additionalContext":"with the boot"}'`)
  assert.equal(JSON.parse(run("copilot", "sessionStart", { cwd: home }).stdout).additionalContext, "with the boot")
})

test("a session start whose Node fails still says what to read", { skip }, (t) => {
  const { home, run } = machine(t, "exit 1")
  const context = JSON.parse(run("copilot", "sessionStart", { cwd: home }).stdout).additionalContext
  assert.match(context, /skills\/using-desk\/SKILL\.md.*Call desk_status.*add no AI co-author trailer/u)
})

test("a host that leaves its input open doesn't hold up a turn's end", { skip }, async (t) => {
  const { home, env } = machine(t, 'cat > "$HOME/input"')
  const started = Date.now()
  const child = spawn("sh", ["-c", registered("claude", "Stop")], { env, cwd: home, stdio: ["pipe", "ignore", "ignore"] })
  child.stdin.write('{"session_id":"open"}')
  const code = await new Promise((resolve) => child.on("exit", resolve))
  assert.equal(code, 0)
  assert.ok(Date.now() - started < 9000, `answered after ${Date.now() - started} ms`)
  await until(() => existsSync(path.join(home, "input")) && readFileSync(path.join(home, "input"), "utf8") !== "", "the check got the input")
  child.stdin.end()
})

for (const [host, event] of [["copilot", "agentStop"], ["claude", "Stop"], ["copilot", "sessionStart"], ["claude", "SessionStart"]]) {
  test(`${host}: ${event} ends quietly when the session's plugin folder is gone`, { skip }, (t) => {
    const { home, run } = machine(t, "exit 1")
    const result = run(host, event, {}, { PLUGIN_ROOT: path.join(home, "gone"), CLAUDE_PLUGIN_ROOT: path.join(home, "gone") })
    // Exit 2 from a Stop hook would send Claude back to work.
    assert.equal(result.status, 0, result.stderr)
  })

  test(`${host}: ${event} still runs Node when Desk's state folder can't be written`, { skip }, (t) => {
    const { home, run } = machine(t, "echo ran")
    writeFileSync(path.join(home, "file"), "")
    assert.equal(run(host, event, {}, { XDG_STATE_HOME: path.join(home, "file") }).stdout, "ran\n")
  })
}

test("a headless session start prints nothing", { skip }, (t) => {
  const { home, run } = machine(t, "echo '{\"additionalContext\":\"no\"}'")
  assert.equal(run("copilot", "sessionStart", { cwd: home }, { DESK_FACTORY_HEADLESS: "1" }).stdout, "")
})

test("a check that finishes late leaves no note about a turn before the last prompt or the last turn", (t) => {
  const home = mkdtempSync(path.join(tmpdir(), "late-note-"))
  t.after(() => removeTree(home))
  const env = { HOME: home }
  const now = Date.now()
  setNote(env, SESSION, "newer", { endedAt: now })
  setNote(env, SESSION, "older", { endedAt: now - 1000 })
  assert.equal(takeNote(env, SESSION), "newer")
  setNote(env, SESSION, "answered already", { endedAt: now - 1000 })
  assert.equal(takeNote(env, SESSION), null)
  const later = Date.now() + 1000
  setNote(env, SESSION, null, { endedAt: later })
  setNote(env, SESSION, "the turn before said nothing", { endedAt: later - 500 })
  assert.equal(takeNote(env, SESSION), null)
  setNote(env, SESSION, "next", { endedAt: later + 1000 })
  assert.equal(takeNote(env, SESSION), "next")
})

test("a note told once in a session is left again when the hook that handed it over was cut off", (t) => {
  const home = mkdtempSync(path.join(tmpdir(), "cut-note-"))
  t.after(() => removeTree(home))
  const env = { HOME: home }
  const lib = path.join(PLUGIN, "hooks/lib/turn-end-note.cjs")
  const hand = (how) => spawnSync(process.execPath, ["-e", `process.stdout.write(String(require(${JSON.stringify(lib)}).takeNote(${JSON.stringify(env)}, ${JSON.stringify(SESSION)}, { hold: true }))); ${how}`], { encoding: "utf8" }).stdout
  const at = Date.now() + 60_000
  setNote(env, SESSION, "said once", { once: "cause", endedAt: at })
  assert.equal(hand('process.kill(process.pid, "SIGKILL")'), "said once")
  setNote(env, SESSION, "said once", { once: "cause", endedAt: at + 1 })
  assert.equal(hand(""), "said once")
  setNote(env, SESSION, "said once", { once: "cause", endedAt: at + 2 })
  assert.equal(hand(""), "null")
})

test("a note about a recorded wait comes with the next prompt when the hook that carried it was cut off, and once in all (#4358)", (t) => {
  const home = mkdtempSync(path.join(tmpdir(), "cut-wait-"))
  t.after(() => removeTree(home))
  const env = { HOME: home }
  const lib = path.join(PLUGIN, "hooks/lib/turn-end-note.cjs")
  const hand = (how = "") => spawnSync(process.execPath, ["-e", `process.stdout.write(String(require(${JSON.stringify(lib)}).takeNote(${JSON.stringify(env)}, ${JSON.stringify(SESSION)}, { hold: true }))); ${how}`], { encoding: "utf8" }).stdout
  const cutOff = 'process.kill(process.pid, "SIGKILL")'
  const wait = { key: "release", text: "still waiting" }
  let at = Date.now() + 60_000
  setNote(env, SESSION, "about the first turn", { wait, endedAt: at++ })
  assert.equal(hand(cutOff), "about the first turn still waiting")
  assert.equal(hand(cutOff), "about the first turn still waiting", "with no turn in between, both come back")
  setNote(env, SESSION, null, { endedAt: at++ })
  assert.equal(hand(cutOff), "still waiting", "a turn that wasn't judged takes back its own note, not the wait")
  setNote(env, SESSION, null, { wait, endedAt: at++ })
  assert.equal(hand(), "still waiting")
  assert.equal(hand(), "null")
  for (const later of [{ wait }, {}, { wait }]) {
    setNote(env, SESSION, null, { ...later, endedAt: at++ })
    assert.equal(hand(), "null", "a prompt has carried it")
  }
  setNote(env, SESSION, null, { wait: { key: "review", text: "waiting for the review" }, endedAt: at++ })
  assert.equal(hand(cutOff), "waiting for the review")
  setNote(env, SESSION, null, { wait: null, endedAt: at++ })
  assert.equal(hand(), "null", "a wait that ended is dropped, even after a hook was cut off")
})

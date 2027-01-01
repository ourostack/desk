import test from "node:test"
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout as pause } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { removeTree } from "../_remove_tree.js"

const plugin = fileURLToPath(new URL("../../../../../plugins/desk/", import.meta.url))
const skip = process.platform === "win32" ? "Windows uses foreground hooks" : false
const shells = process.platform === "darwin" ? ["bash", "sh"] : ["bash"]

function fixture(t) {
  const home = mkdtempSync(path.join(tmpdir(), "bash-hook-timers-"))
  t.after(() => removeTree(home))
  const bin = path.join(home, "bin")
  mkdirSync(bin)
  for (const name of ["cat", "sleep"]) {
    const file = path.join(bin, name)
    writeFileSync(file, `#!/bin/sh\nprintf '${name}\\n' >> "$HOME/external"\n${name === "cat" ? 'exec /bin/cat "$@"' : "exit 97"}\n`)
    chmodSync(file, 0o755)
  }
  return {
    home,
    bin,
    env: { PATH: `${bin}:${process.env.PATH}`, HOME: home, XDG_STATE_HOME: path.join(home, "state"), CLAUDE_PLUGIN_ROOT: plugin, REAL_NODE: process.execPath },
    runs: path.join(home, "state/ouroboros-skills/desk/hook-runs"),
    async assertExternal(copies) {
      const log = path.join(home, "external")
      const commands = () => existsSync(log) ? readFileSync(log, "utf8") : ""
      const expected = "cat\n".repeat(copies)
      // A short event can reach the worker before the external reader has started.
      for (let i = 0; i < 50 && commands().length < expected.length; i += 1) await pause(100)
      assert.equal(commands(), expected)
    },
  }
}

for (const shell of shells) {
  test(`${shell}: both hooks receive a small event before the external copier is ready`, { skip }, async (t) => {
    const { home, bin, env, runs } = fixture(t)
    writeFileSync(path.join(bin, "cat"), `#!/bin/sh
for i in 1 2 3 4 5 6; do
  if [ -f "$HOME/$EVENT.ready" ]; then echo ready > "$HOME/$EVENT.done"; exit 0; fi
  /bin/sleep 1
done
exit 97
`)
    writeFileSync(path.join(bin, "node"), `#!/bin/sh
/bin/cat > "$HOME/$EVENT.input"
echo ready > "$HOME/$EVENT.ready"
printf '%s\\n' '{"hookSpecificOutput":{"additionalContext":"ready"}}'
`)
    chmodSync(path.join(bin, "node"), 0o755)
    const { hooks } = JSON.parse(readFileSync(path.join(plugin, "hooks/hooks.json"), "utf8"))
    for (const event of ["SessionStart", "Stop"]) {
      const input = JSON.stringify({ hook_event_name: event, session_id: "short-event", cwd: `/My Project/${"é".repeat(350)}` })
      const hook = hooks[event][0].hooks[0]
      const result = spawnSync(shell, ["-c", `readonly TMOUT=600; readonly LC_ALL=C; ${hook.command}`], { cwd: home, env: { ...env, EVENT: event }, input, encoding: "utf8", timeout: hook.timeout * 1000 })
      assert.equal(result.status, 0, result.stderr)
      assert.equal(result.stdout, event === "SessionStart" ? '{"hookSpecificOutput":{"additionalContext":"ready"}}\n' : "")
      const received = path.join(home, `${event}.input`)
      const done = path.join(home, `${event}.done`)
      for (let i = 0; i < 70 && !existsSync(done); i += 1) await pause(100)
      assert.ok(existsSync(done), `${event} waited for the external copier`)
      assert.equal(readFileSync(received, "utf8"), input, `${event} must receive the event`)
      assert.deepEqual(readdirSync(runs), [])
    }
  })

  test(`${shell}: input saving preserves small and large events without a sleep timer`, { skip }, async (t) => {
    const { home, env, assertExternal } = fixture(t)
    const command = 'readonly TMOUT=600; desk_root="$CLAUDE_PLUGIN_ROOT"; desk_run=bytes; desk_read=1; . "$desk_root/hooks/lib/save-input"; exec "$REAL_NODE" -e \'process.stdout.write(require("node:fs").readFileSync(process.argv[1]))\' "$desk_in"'
    const fixed = '{"cwd":"/work/My Project"}'
    for (const input of ["", '{"a":"back\\\\slash"}', '{\n  "a": "line"\n}\n\n', fixed, `{"text":"${"é".repeat(16384)}"}\n`, JSON.stringify({ last_assistant_message: "x".repeat(512 * 1024) })]) {
      const result = spawnSync(shell, ["-c", input === fixed ? `readonly IFS; ${command}` : command], { cwd: home, env, input, encoding: "utf8", timeout: 5000 })
      assert.equal(result.status, 0, result.stderr)
      assert.equal(result.stdout.length, input.length, "entire event survives the input deadline")
      assert.equal(result.stdout, input)
    }
    await assertExternal(6)
  })

  test(`${shell}: input left open retains the partial event at its built-in deadline`, { skip }, t => capture(t))
  test(`${shell}: input left open survives an inherited read timeout between fragments`, { skip }, t => capture(t, { split: 10 }))
  test(`${shell}: the bulk reader can start before the final fragment arrives`, { skip }, t => capture(t, { split: 1023, bulk: true }))

  async function capture(t, { split, bulk } = {}) {
    const { home, bin, env, assertExternal } = fixture(t)
    const input = bulk ? JSON.stringify({ session_id: "fragmented", text: "x".repeat(1500) }) : '{"session_id":"still-open","source":"startup"}'
    if (bulk) writeFileSync(path.join(bin, "cat"), '#!/bin/sh\nprintf "cat\\n" >> "$HOME/external"\n/bin/sleep 2\nexec /bin/cat "$@"\n')
    const command = 'desk_root="$CLAUDE_PLUGIN_ROOT"; desk_run=open; . "$desk_root/hooks/lib/save-input"; exec "$REAL_NODE" -e \'process.stdout.write(require("node:fs").readFileSync(process.argv[1]))\' "$desk_in"'
    env.desk_read = split ? "3" : "1"
    if (split) env.TMOUT = "1"
    const started = Date.now()
    const child = spawn(shell, ["-c", command], { cwd: home, env, stdio: ["pipe", "pipe", "pipe"] })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", chunk => { stdout += chunk })
    child.stderr.on("data", chunk => { stderr += chunk })
    child.stdin.on("error", error => { assert.equal(error.code, "EPIPE") })
    const closed = new Promise((resolve, reject) => {
      child.once("error", reject)
      child.once("close", resolve)
    })
    const deadline = setTimeout(() => child.kill(), 5000)
    child.stdin.write(input.slice(0, split))
    try {
      if (split) {
        await pause(bulk ? 2000 : 1500)
        if (bulk) child.stdin.end(input.slice(split))
        else child.stdin.write(input.slice(split))
      }
      assert.equal(await closed, 0, stderr)
    } finally {
      clearTimeout(deadline)
      child.stdin.end()
    }
    assert.equal(stdout, input)
    assert.ok(Date.now() - started < 4000, "the host need not close its input")
    await assertExternal(1)
  }

  test(`${shell}: a stale answer name gets a fresh inode even when its old file is still open`, { skip }, async (t) => {
    const { home, bin, env, runs, assertExternal } = fixture(t)
    const node = path.join(bin, "node")
    writeFileSync(node, `#!/bin/sh\nexec "$REAL_NODE" -e 'const fs = require("node:fs"); const fresh = fs.statSync(process.env.DESK_HOOK_ANSWER).ino !== fs.fstatSync(8).ino; console.log(JSON.stringify({ hookSpecificOutput: { additionalContext: fresh ? "fresh" : "reused" } }));'\n`)
    chmodSync(node, 0o755)
    const registration = JSON.parse(readFileSync(path.join(plugin, "hooks/hooks.json"), "utf8")).hooks.SessionStart[0].hooks[0]
    const command = `mkdir -p "$XDG_STATE_HOME/ouroboros-skills/desk/hook-runs"; desk_stale="$XDG_STATE_HOME/ouroboros-skills/desk/hook-runs/session-start-$$"; printf old > "$desk_stale"; exec 8< "$desk_stale"; ${registration.command}`
    const result = spawnSync(shell, ["-c", command], { cwd: home, env, input: "{}", encoding: "utf8", timeout: 5000 })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(JSON.parse(result.stdout).hookSpecificOutput.additionalContext, "fresh")
    assert.deepEqual(readdirSync(runs), [])
    await assertExternal(1)
  })

  test(`${shell}: startup hands over before delayed Node without starting a sleep timer`, { skip }, async (t) => {
    const { home, bin, env, runs, assertExternal } = fixture(t)
    const node = path.join(bin, "node")
    writeFileSync(node, `#!/bin/sh
exec "$REAL_NODE" -e '
const fs = require("node:fs");
const chunks = [];
process.stdin.on("data", chunk => chunks.push(chunk));
process.stdin.on("end", () => {
  fs.writeFileSync(process.env.HOME + "/input", Buffer.concat(chunks));
  setTimeout(() => { fs.writeFileSync(process.env.HOME + "/late", String(fs.existsSync(process.env.DESK_HOOK_ANSWER + ".taken"))); }, 11500);
});
'
`)
    chmodSync(node, 0o755)
    const registration = JSON.parse(readFileSync(path.join(plugin, "hooks/hooks.json"), "utf8")).hooks.SessionStart[0].hooks[0]
    const input = '{"session_id":"startup-timer","source":"startup"}'
    const started = Date.now()
    const result = spawnSync(shell, ["-c", registration.command], { cwd: home, env, input, encoding: "utf8", timeout: registration.timeout * 1000 })
    assert.equal(result.status, 0, result.stderr)
    assert.ok(Date.now() - started < 13500, "startup must hand over at its own deadline")
    assert.match(JSON.parse(result.stdout).hookSpecificOutput.additionalContext, /Call desk_status/u)
    assert.equal(readFileSync(path.join(home, "input"), "utf8"), input)
    await assertExternal(1)
    for (let i = 0; i < 50 && (!existsSync(path.join(home, "late")) || readdirSync(runs).length); i += 1) await pause(100)
    assert.equal(readFileSync(path.join(home, "late"), "utf8"), "true", "late startup cannot claim an answer that was not read")
    assert.deepEqual(readdirSync(runs), [])
  })
}

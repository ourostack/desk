// What a session is told once is told exactly once, whatever stops the hook that tells it.
import "../_isolated_env.mjs"
import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import * as fs from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import * as path from "node:path"
import { fileURLToPath } from "node:url"

import { removeTreeSync } from "../_remove_tree.js"

const plugin = fileURLToPath(new URL("../../../../../plugins/desk/", import.meta.url))
const module = path.join(plugin, "mcp", "src", "runtime", "given-once.cjs")
const require = createRequire(import.meta.url)
const givenOnce = require(module)
const { setNote, takeNote } = require(path.join(plugin, "hooks", "lib", "turn-end-note.cjs"))

function folder(t) {
  const dir = fs.mkdtempSync(path.join(tmpdir(), "given-once-"))
  t.after(() => removeTreeSync(dir))
  return dir
}

// A process id that was in use and no longer is.
const gone = () => spawnSync(process.execPath, ["-e", ""]).pid

// Tells one thing, as a hook does. `fault` acts on the `at`th change it makes to the disk.
const TELL = `const fs = require("node:fs");
const [, module, file, fault, at] = process.argv;
const steps = [];
let full = false;
for (const name of ["mkdirSync", "writeFileSync", "linkSync", "unlinkSync", "truncateSync"]) {
  const real = fs[name];
  fs[name] = (...args) => {
    steps.push(name);
    const step = steps.length;
    if (fault === "stopped" && step === Number(at)) process.kill(process.pid, "SIGKILL");
    if (fault === "full" && step >= Number(at)) full = true;
    if (full && (name === "linkSync" || (name === "writeFileSync" && args[1] !== ""))) {
      if (name === "writeFileSync") real(args[0], "", args[2]);
      throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC", syscall: name === "linkSync" ? "link" : "write" });
    }
    return real(...args);
  };
}
process.stdout.write(require(module).claimTelling(file, { hold: true }) ? "told" : "nothing");
process.on("exit", () => fs.writeSync(1, "," + steps));
`
function tell(file, fault = "", at = 0) {
  const ran = spawnSync(process.execPath, ["-e", TELL, module, file, fault, String(at)], { encoding: "utf8", timeout: 60_000 })
  const [said, ...steps] = ran.stdout.split(",")
  return { said, steps, read: ran.status === 0 }
}

for (const [start, prepare] of [["the first to tell it", () => {}], ["one that takes it over", (file) => fs.writeFileSync(file, `${gone()}-${Date.now()}`)]]) {
  test(`${start}, stopped or out of disk at any step, leaves it to be told exactly once`, (t) => {
    const dir = folder(t)
    const attempt = (fault, at) => {
      const file = path.join(dir, `${fault}-${at}`)
      prepare(file)
      return { file, ...tell(file, fault, at) }
    }
    const { steps } = attempt("", 0)
    const marked = steps.indexOf("truncateSync") + 1
    assert.ok(marked > 1, `never marked told: ${steps}`)
    for (const fault of ["stopped", "full"]) {
      for (let at = 1; at <= steps.length; at += 1) {
        const { file, said, read } = attempt(fault, at)
        assert.equal(read, fault === "full", `${fault} at ${at}`)
        let told = read && said === "told" ? 1 : 0
        for (let next = 0; next < 2; next += 1) told += tell(file).said === "told" ? 1 : 0
        // Marking it told is the hook's last act but for tidying up, long after its answer is out.
        assert.equal(told, fault === "stopped" && at > marked ? 0 : 1, `${fault} at ${at} of ${steps}`)
      }
    }
  })
}

test("one that lost the race to take it over doesn't tell it again", (t) => {
  const file = path.join(folder(t), "claim")
  fs.writeFileSync(file, `${gone()}-${Date.now()}`)
  const link = fs.default.linkSync
  t.after(() => { fs.default.linkSync = link })
  fs.default.linkSync = (...args) => {
    fs.truncateSync(file, 0)
    return link(...args)
  }
  assert.equal(givenOnce.claimTelling(file), false)
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ["claim"])
})

test("each note is handed over once when an older release writes them", (t) => {
  const env = { XDG_STATE_HOME: folder(t) }
  const file = path.join(env.XDG_STATE_HOME, "ouroboros-skills", "desk", "turn-end-notes", "s.json")
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  for (const note of ["first", "second", "third"]) {
    const older = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : { told: [], after: 0 }
    fs.writeFileSync(file, JSON.stringify({ note, after: Math.max(Date.now(), older.after + 1), told: older.told }), { mode: 0o600 })
    assert.equal(takeNote(env, "s"), note)
    assert.equal(takeNote(env, "s"), null)
  }
  assert.equal(fs.readdirSync(path.dirname(file)).filter((name) => name.endsWith(".given")).length, 1, "earlier notes leave nothing behind")
})

test("a turn that ends after its prompt was cut off replaces the note that prompt carried", (t) => {
  const env = { XDG_STATE_HOME: folder(t) }
  const cutOff = () => spawnSync(process.execPath, ["-e", `require(${JSON.stringify(path.join(plugin, "hooks", "lib", "turn-end-note.cjs"))}).takeNote(process.env, "s", { hold: true }); process.kill(process.pid, "SIGKILL")`], { env: { ...process.env, ...env } })
  setNote(env, "s", "about the first turn")
  cutOff()
  setNote(env, "s", null, { endedAt: Date.now() + 1 })
  assert.equal(takeNote(env, "s"), null, "a clean turn leaves none")
  setNote(env, "s", "about the third turn", { endedAt: Date.now() + 2 })
  cutOff()
  assert.equal(takeNote(env, "s"), "about the third turn", "with no turn in between it comes with the next prompt")
})

test("what a newer release's hook told counts only once the older copy that ran it has ended well", (t) => {
  const home = folder(t)
  const plugins = path.join(home, "plugins")
  const loaded = path.join(plugins, "sessions", "agency-plugin-a.p1", "root-0", "desk")
  const newer = path.join(plugins, "cache", "entries", "e0")
  const file = path.join(home, "claim")
  for (const [dir, version] of [[loaded, "1.0.0"], [newer, "1.0.1"]]) {
    fs.mkdirSync(path.join(dir, "hooks", "lib"), { recursive: true })
    fs.mkdirSync(path.join(dir, "mcp", "src", "runtime"), { recursive: true })
    fs.writeFileSync(path.join(dir, "plugin.json"), JSON.stringify({ name: "desk", version }))
    fs.copyFileSync(path.join(plugin, "hooks", "lib", "current-release.cjs"), path.join(dir, "hooks", "lib", "current-release.cjs"))
    fs.copyFileSync(module, path.join(dir, "mcp", "src", "runtime", "given-once.cjs"))
  }
  fs.writeFileSync(path.join(plugins, "cache", "cache_index.json"), JSON.stringify({ entries: { a: { spec: "copilot:github:o/r:plugins/desk@release", dir_name: "e0", fetched_at: 1 } } }))
  fs.writeFileSync(path.join(loaded, "hooks", "hook.cjs"), `if (!require("./lib/current-release.cjs").delegate(__filename)) process.stdout.write("own copy");
if (process.env.CUT) process.kill(process.pid, "SIGKILL");
`)
  // Like the boot, what the hook starts goes on after it, and must not keep the older copy waiting.
  fs.writeFileSync(path.join(newer, "hooks", "hook.cjs"), `require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 45000)"], { detached: true, stdio: "ignore" }).unref();
if (process.env.CUT_FIRST) {
  const older = process.ppid;
  process.kill(older, "SIGKILL");
  for (const end = Date.now() + 20000; Date.now() < end;) try { process.kill(older, 0); } catch { break; }
}
process.stdout.write(require("../mcp/src/runtime/given-once.cjs").claimTelling(${JSON.stringify(file)}, { hold: true }) ? "told" : "nothing");
`)
  const { DESK_HOOK_DELEGATED: _delegated, DESK_HOOKS_CURRENT: _current, ...env } = { ...process.env, HOME: home, USERPROFILE: home, XDG_CACHE_HOME: path.join(home, ".cache") }
  const run = (extra = {}) => spawnSync(process.execPath, [path.join(loaded, "hooks", "hook.cjs")], { env: { ...env, ...extra }, encoding: "utf8", timeout: 40_000 })
  assert.equal(run({ CUT: "1" }).stdout, "told")
  // Node on Windows ends a hook together with the copy that ran it, so there the newer hook rarely gets to answer.
  assert.match(run({ CUT_FIRST: "1" }).stdout, process.platform === "win32" ? /^(told)?$/u : /^told$/u, "the host never read the first answer")
  assert.equal(run().stdout, "told", "nor the second, whose older copy was stopped before the newer hook told anything")
  assert.equal(run().stdout, "nothing")
})

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { renameSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { hashOf } from "../../../../../plugins/desk/mcp/src/runtime/seats.js"
import { card, read, until, world } from "./_work_helpers.js"

const skip = process.platform === "win32" && "the stand-in gh is a script with a shebang, and Windows can't pause a process"
const ID = "home/garden/shed"
const HASH = hashOf(ID).slice(0, 12)
const OPEN = card("shed", { steps: [["build", "pending", "—"]] })
// Appends a tick to its file until it's ended.
const ticking = (file) => ["node", "-e", `setInterval(() => require("fs").appendFileSync(${JSON.stringify(file)}, "."), 50)`]
// The same from a process group of its own, as agents start their commands.
const apart = (file) => ["node", "-e", `const { pid } = require("child_process").spawn(process.execPath, ${JSON.stringify(ticking(file).slice(1))}, { detached: true, stdio: "ignore" }); require("fs").writeFileSync(${JSON.stringify(`${file}.pid`)}, String(pid)); setInterval(() => {}, 1000)`]
const gone = (file) => { try { process.kill(Number(read(file)), 0); return false } catch { return true } }

test("the agent gets its brief in the work's own folder, and the seat is free again when it ends", { skip }, () => {
  const { dir, host, publish, refs } = world()
  publish({ shed: OPEN })
  const notes = path.join(dir, "notes.md")
  writeFileSync(notes, "Speak softly, 'please' {worker}.\n")
  const oak = host("oak", { brief: notes, agent: ["node", "-e", "console.log(process.cwd()); console.log(process.argv[1]); process.exit(3)", "{brief}"] })
  const run = oak.work("run", ID)
  assert.equal(run.status, 1)
  assert.match(run.stdout, new RegExp(`card-${HASH}\\n`, "u"))
  assert.equal(run.stdout.split(ID).length, 2, "the brief names the work once")
  assert.match(run.stdout, /Speak softly, 'please' oak-card-/u)
  assert.match(run.stdout, /exit code 3/u)
  assert.equal(refs(), "")
  const own = oak.work("run", ID, "--", "node", "-e", "console.log(process.argv.slice(1).join('|'))", "a b", "--config", "{brief}")
  assert.equal(own.status, 0, own.stderr)
  assert.match(own.stdout, /^a b\|--config\|\{brief\}$/mu)
})

test("a second machine is refused while the first works, and takes over once the first is gone", { skip }, async () => {
  const { dir, host, publish } = world()
  publish({ shed: OPEN })
  const file = path.join(dir, "ticks")
  const first = host("oak").start("run", ID, "--", ...ticking(file))
  await until(() => read(file), { say: () => first.text })
  const elm = host("elm")
  const refused = elm.work("run", ID, "--", "node", "-e", "console.log('ran')")
  assert.equal(refused.status, 1)
  assert.match(refused.stderr, / oak /u)
  assert.doesNotMatch(refused.stdout, /ran/u)
  assert.match(elm.ready().waiting[0].reason, /oak/u)
  first.child.kill("SIGKILL")
  await until(() => elm.work("run", ID, "--", "node", "-e", "console.log('ran')").status === 0)
})

test("the agent of a killed worker ends with all it started, also while it stands still, and before the next one starts there", { skip }, async () => {
  const { dir, host, publish, desk } = world()
  publish({ shed: OPEN })
  const file = path.join(dir, "ticks")
  const oak = host("oak")
  const still = async () => { const was = read(file).length; await sleep(400); return read(file).length === was }
  const first = oak.start("run", ID, "--", ...apart(file))
  await until(() => read(file), { say: () => first.text })
  first.child.kill("SIGKILL")
  await until(() => oak.work("run", ID, "--", "node", "-e", "0").status === 0)
  assert.equal(gone(`${file}.pid`), true)

  const pid = path.join(dir, "pid")
  const second = oak.start("run", ID, "--", "node", "-e", `require("fs").writeFileSync(${JSON.stringify(pid)}, String(process.pid)); setInterval(() => require("fs").appendFileSync(${JSON.stringify(file)}, "."), 50)`)
  await until(() => read(pid), { say: () => second.text })
  await sleep(300)
  renameSync(desk, `${desk}.away`)
  await until(still)
  second.child.kill("SIGKILL")
  await until(() => gone(pid))
})

test("a card finished while its worker was taking the seat gets no agent", { skip }, () => {
  const { bin, host, publish, refs, desk, git } = world()
  publish({ shed: OPEN })
  const before = git("rev-parse", "main")
  publish({ shed: card("shed", { status: "done" }) })
  const done = git("rev-parse", "main")
  git("update-ref", "refs/heads/main", before)
  const real = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim()
  writeFileSync(path.join(bin, "git"), `#!/bin/sh\ncase "$*" in *" push "*) '${real}' -C '${desk}' update-ref refs/heads/main ${done};; esac\nexec '${real}' "$@"\n`, { mode: 0o755 })
  const run = host("oak").work("run", ID, "--", "node", "-e", "console.log('ran')")
  assert.equal(run.status, 1)
  assert.match(run.stderr, /published card is done/u)
  assert.doesNotMatch(run.stdout, /ran/u)
  assert.equal(refs(), "")
})

test("a worker ends with its agent though something still holds the output, and outlives its own reader", { skip }, async () => {
  const { dir, host, publish } = world()
  publish({ shed: OPEN })
  const oak = host("oak")
  const pid = path.join(dir, "pid")
  const held = oak.start("run", ID, "--", "node", "-e", `const c = require("child_process").spawn("sleep", ["30"], { detached: true, stdio: "inherit" }); require("fs").writeFileSync(${JSON.stringify(pid)}, String(c.pid)); c.unref()`)
  try { assert.equal(await Promise.race([held.ended, sleep(10_000)]), 0, held.text) } finally {
    // Process id 0 would be this test's own group.
    if (read(pid)) process.kill(Number(read(pid)), "SIGKILL")
  }
  const file = path.join(dir, "ticks")
  const talks = oak.start("run", ID, "--", "node", "-e", `setInterval(() => { console.log("."); require("fs").appendFileSync(${JSON.stringify(file)}, ".") }, 50)`)
  await until(() => read(file), { say: () => talks.text })
  talks.child.stdout.destroy()
  await sleep(500)
  assert.equal(talks.child.exitCode, null)
  talks.child.kill("SIGTERM")
  assert.equal(await talks.ended, 1)
})

test("an agent stands still while its machine can't show it's there, goes on after, and is ended once replaced", { skip }, async () => {
  const { dir, host, publish, desk } = world()
  publish({ shed: OPEN })
  const file = path.join(dir, "ticks")
  const oak = host("oak").start("run", ID, "--", ...apart(file))
  await until(() => read(file), { say: () => oak.text })
  const still = async () => { const was = read(file).length; await sleep(400); return read(file).length === was }
  renameSync(desk, `${desk}.away`)
  const away = Date.now()
  await until(still)
  assert.ok(Date.now() - away < 4000 + 400, "before anybody else could start")
  renameSync(`${desk}.away`, desk)
  await until(async () => !(await still()))

  oak.child.kill("SIGSTOP")
  const elm = host("elm")
  let next
  await until(async () => {
    next = elm.start("run", ID, "--", ...ticking(path.join(dir, "other")))
    return Promise.race([next.ended.then(() => false), until(() => read(path.join(dir, "other"))).then(() => true)])
  })
  oak.child.kill("SIGCONT")
  assert.equal(await oak.ended, 1)
  assert.match(oak.text, /another agent has it now/u)
  assert.equal(gone(`${file}.pid`), true)
  assert.equal(next.child.exitCode, null)
})

test("the agent is ended when the card is done or asks for something else, not for its own notes", { skip }, async () => {
  const { dir, host, publish } = world()
  publish({ shed: OPEN })
  const file = path.join(dir, "ticks")
  const oak = host("oak")
  const run = () => oak.start("run", ID, "--", ...ticking(file))
  let seen = run()
  await until(() => read(file), { say: () => seen.text })
  publish({ shed: card("shed", { steps: [["build", "in progress", "Half the wall stands"]], asked: "- [x] A blue door" }) })
  await sleep(1500)
  assert.equal(seen.child.exitCode, null)
  publish({ shed: card("shed", { steps: [["build", "in progress", "—"]], outcome: "> No, a green one!" }) })
  assert.equal(await seen.ended, 1)
  assert.match(seen.text, /asks for changed/u)
  writeFileSync(file, "")
  seen = run()
  await until(() => read(file), { say: () => seen.text })
  publish({ shed: card("shed", { status: "done" }) })
  assert.equal(await seen.ended, 1)
  assert.match(seen.text, /card is done/u)
  assert.match(oak.work("run", ID).stderr, /published card is done/u)
})

test("an issue or pull request is claimed first: a predecessor's claim is taken over, anybody else's means no agent", { skip }, () => {
  const { host, publish, refs } = world()
  publish({ shed: OPEN })
  const claims = (holder) => ({
    claim: ["node", "-e", `console.error("held by ${holder}."); process.exit(1)`],
    takeOver: ["node", "-e", "console.log('took', ...process.argv.slice(1))", "{issue}", "{worker}", "{holder}"],
    agent: ["node", "-e", "console.log('ran')"],
  })
  const mine = `elm-card-${hashOf("o/r#1").slice(0, 12)}-0a1b`
  const over = host("oak", claims(mine)).work("run", "o/r#1")
  assert.equal(over.status, 0, over.stderr)
  assert.match(over.stderr, new RegExp(`took o/r#1 oak-card-\\S+ ${mine}`, "u"))
  const other = host("ash", claims("somebody-else")).work("run", "o/r#1")
  assert.equal(other.status, 1)
  assert.match(other.stderr, /somebody-else/u)
  assert.doesNotMatch(other.stdout, /ran/u)
  assert.equal(refs(), "")
  const box = host("box", { ...claims(mine), desks: [] }).work("run", "o/r#1", "--", "node", "-e", "0")
  assert.equal(box.status, 1, "without a seat nobody can tell that the holder is gone")
})

test("an agent on a card or an issue is told to stop when everything is stopped", { skip }, async () => {
  const { host, publish } = world()
  publish({ a: card("a", { steps: [["build", "pending", "—"]] }) })
  const oak = host("oak")
  const agent = ["--", "node", "-e", "process.on('SIGTERM', () => { console.log('pushed'); process.exit(0) }); console.log('up'); setInterval(() => {}, 1000)"]
  const runs = ["home/garden/a", "o/r#1"].map((id) => oak.start("run", id, ...agent))
  for (const run of runs) await until(() => run.text.includes("up"), { say: () => run.text })
  publish({ "_meta/work-stopped.md": "Robin: stop" })
  for (const run of runs) {
    assert.equal(await run.ended, 1)
    assert.match(run.text, /pushed[^]*Robin: stop/u)
  }
})

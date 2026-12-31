import { test } from "node:test"
import { strict as assert } from "node:assert"
import { appendFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { card, issue, read, until, world } from "./_work_helpers.js"

const skip = process.platform === "win32" && "the stand-in gh is a script with a shebang"
const open = (slug) => card(slug, { steps: [["build", "pending", "—"]] })
const count = (text, what) => text.split(what).length - 1

/** An agent that writes its process id to `<dir>/pids` and stays. */
const staying = (dir) => ["node", "-e", `require("fs").appendFileSync(${JSON.stringify(path.join(dir, "pids"))}, process.pid + "\\n"); setInterval(() => {}, 1000)`]
const pids = (dir) => read(path.join(dir, "pids")).split("\n").filter(Boolean).map(Number)
const lives = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }

test("serve opens one worker per ready card while there's room, and again when one dies or a card is published", { skip }, async (t) => {
  const { dir, host, publish } = world()
  publish({ a: open("a"), b: open("b") })
  const full = path.join(dir, "full")
  const watched = path.join(dir, "watched")
  writeFileSync(watched, "")
  const oak = host("oak", { agent: staying(dir), watch: [watched], room: ["node", "-e", `process.exit(require("fs").existsSync(${JSON.stringify(full)}) ? 1 : 0)`] })
  const serve = oak.start("serve")
  t.after(() => { serve.child.kill("SIGKILL"); for (const pid of pids(dir)) if (lives(pid)) process.kill(-pid, "SIGKILL") })
  const say = () => serve.text
  await until(() => pids(dir).length === 2, { say })
  assert.equal(count(serve.text, "opened home/garden/a:"), 1)

  process.kill(-pids(dir)[0], "SIGKILL")
  await until(() => pids(dir).length === 3, { say })
  assert.match(serve.text, /ended home\/garden\/a/u)

  writeFileSync(full, "")
  publish({ c: open("c") })
  appendFileSync(watched, "x\n")
  await sleep(2000)
  assert.equal(pids(dir).length, 3)
  rmSync(full)
  await until(() => pids(dir).length === 4, { say })
  assert.match(serve.text, /opened home\/garden\/c:/u)

  // Workers outlive serve and are found again by the next one.
  serve.child.kill("SIGKILL")
  await serve.ended
  const next = oak.start("serve")
  t.after(() => next.child.kill("SIGKILL"))
  await sleep(2500)
  assert.equal(pids(dir).length, 4)
  assert.match(oak.work("serve").stderr, /already runs/u)
  publish({ c: card("c", { status: "done" }) })
  await until(() => /stopped home\/garden\/c: the published card is done/u.test(next.text), { say: () => next.text })
  utimesSync(oak.config, new Date(), new Date())
  assert.equal(await next.ended, 0)
})

test("work that gets no further waits longer each time, and says so", { skip }, async (t) => {
  const { host, publish } = world()
  publish({ a: open("a") })
  const oak = host("oak", { agent: ["node", "-e", "process.exit(1)"] })
  const serve = oak.start("serve")
  t.after(() => serve.child.kill("SIGKILL"))
  const at = []
  for (const times of [1, 2, 3]) {
    await until(() => count(serve.text, "opened ") === times, { say: () => serve.text })
    at.push(Date.now())
  }
  assert.ok(at[1] - at[0] >= 1400 && at[2] - at[1] >= 2900, `${at[1] - at[0]} ${at[2] - at[1]}`)
  await until(() => /retry at .*3 tries/u.test(oak.ready().waiting[0]?.reason ?? ""))
})

test("two machines told at the same moment do a card once, each in its own terminal command", { skip }, async (t) => {
  const { dir, host, publish } = world()
  const names = ["a", "b", "c"]
  publish(Object.fromEntries(names.map((name) => [name, open(name)])))
  const shell = ["node", "-e", `require("child_process").spawn("sh", ["-c", process.argv[2] + "; exit"], { detached: true, stdio: "ignore" }).unref()`, "{title}", "{command}"]
  const serves = ["oak", "elm"].map((name) => host(name, { agent: staying(dir), open: shell }).start("serve"))
  t.after(() => { for (const { child } of serves) child.kill("SIGKILL"); for (const pid of pids(dir)) if (lives(pid)) process.kill(-pid, "SIGKILL") })
  await until(() => pids(dir).length === 3, { say: () => serves.map(({ text }) => text).join("\n") })
  await sleep(3000)
  assert.equal(pids(dir).length, 3)
})

test("claimed issues are passed by without a wait each, and GitHub is asked once for all of them, only while there's room", { skip }, async (t) => {
  const { dir, host, publish, github, asked } = world()
  publish({ a: card("a", { status: "drafting", next: "Water it." }) })
  const refs = [1, 2, 3, 4, 5].map((number) => issue(`o/r#${number}`, { createdAt: `2026-12-0${number}T00:00:00Z` }))
  github({ issues: refs, refs: Object.fromEntries(refs.map((one) => [`o/r#${one.number}`, one])) })
  const full = path.join(dir, "full")
  writeFileSync(full, "")
  const serve = host("oak", { issues: "org:o", agent: staying(dir), settleSeconds: 30, githubSeconds: 60, retrySeconds: 60, retryMaxSeconds: 60, room: ["node", "-e", `process.exit(require("fs").existsSync(${JSON.stringify(full)}) ? 1 : 0)`], watch: [full], claim: ["node", "-e", "process.exit(process.argv[1] === 'o/r#1' ? 0 : 1)", "{issue}"] }).start("serve")
  t.after(() => { serve.child.kill("SIGKILL"); for (const pid of pids(dir)) if (lives(pid)) process.kill(-pid, "SIGKILL") })
  await sleep(1500)
  assert.equal(asked(), "")
  rmSync(full)
  await until(() => pids(dir).length === 1, { say: () => serve.text })
  assert.equal(count(serve.text, "refused o/r#"), 4)
  assert.equal(count(asked(), "is:issue"), 1)
})

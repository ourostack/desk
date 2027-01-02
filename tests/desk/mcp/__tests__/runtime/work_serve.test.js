import { test } from "node:test"
import { strict as assert } from "node:assert"
import { appendFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import * as net from "node:net"
import * as path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { hashOf } from "../../../../../plugins/desk/mcp/src/runtime/seats.js"
import { cardName, workHome } from "../../../../../plugins/desk/mcp/src/runtime/work-ready.js"
import { card, issue, pull, read, readBrief, redPull, reportBrief, until, world } from "./_work_helpers.js"
import { lives } from "./_work_lifetime.mjs"

const skip = process.platform === "win32" && "the stand-in gh is a script with a shebang"
const open = (slug) => card(slug, { steps: [["build", "pending", "—"]] })
const count = (text, what) => text.split(what).length - 1

/** An agent that writes its process id to `<dir>/pids` and stays. */
const staying = (dir) => ["node", "-e", `require("fs").appendFileSync(${JSON.stringify(path.join(dir, "pids"))}, process.pid + "\\n"); setInterval(() => {}, 1000)`]
/** One that ends by itself, with 0, once `file` is there. */
const untilThere = (dir, file) => ["node", "-e", `const fs = require("fs"); fs.appendFileSync(${JSON.stringify(path.join(dir, "pids"))}, process.pid + "\\n"); setInterval(() => { if (fs.existsSync(${JSON.stringify(file)})) process.exit(0) }, 50)`]
const pids = (dir) => read(path.join(dir, "pids")).split("\n").filter(Boolean).map(Number)
/** Where `serve` listens on that machine, as `socketPath` in work.js has it. */
const listensAt = ({ env }) => {
  const short = `desk-work-${hashOf(workHome(env)).slice(0, 12)}`
  return [path.join(workHome(env), "serve.sock"), path.join(env.TMPDIR, short), `/tmp/${short}`].find((file) => Buffer.byteLength(file) < 100)
}

test("neither the terminal, work run nor the agent gets card words or the brief in its arguments", { skip }, async (t) => {
  const { dir, bin, host, publish } = world()
  publish({ slughzx: card("titlehqx", { steps: [["stepqzx", "pending", "—"]] }) })
  const notes = path.join(dir, "notes.md")
  writeFileSync(notes, "First line.\nLast line: sentinelzqx")
  const log = path.join(dir, "arguments")
  const trace = path.join(dir, "trace.cjs")
  writeFileSync(trace, `require("node:fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv) + "\\n")`)
  const record = path.join(dir, "received")
  const agent = ["node", "-e", `${readBrief} fs.writeFileSync(process.argv[2], brief)`, "{brief}", record]
  const open = ["node", "-e", `require("child_process").spawn("sh", ["-c", process.argv[3]], { stdio: "ignore" }).unref()`, "{title}", "{id}", "{command}"]
  const oak = host("oak", { agent, open, brief: notes, settleSeconds: 60, watch: [notes], githubSeconds: 0.1 })
  writeFileSync(path.join(bin, "lsof"), "#!/bin/sh\necho n/\n", { mode: 0o755 })
  const serve = oak.start("serve", { NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --require "${trace}"` })
  t.after(async () => { serve.child.kill("SIGTERM"); await serve.ended })
  await until(() => serve.text.includes("ended home/garden/slughzx: exit 0"), { ms: 60_000, say: () => serve.text })
  const lines = read(log)
  assert.match(lines, /"work","run"/u)
  assert.ok(lines.includes(record))
  assert.ok(!/slughzx|titlehqx|stepqzx|sentinelzqx/u.test(lines), "a process got card words or the brief in its arguments")
  assert.match(read(record), /home\/garden\/slughzx[^]*step stepqzx[^]*First line\.\nLast line: sentinelzqx$/u)
  const folder = path.join(workHome(oak.env), cardName("home/garden/slughzx"))
  assert.ok(existsSync(folder))
  publish({ slughzx: card("titlehqx", { status: "done" }) })
  await until(() => { appendFileSync(notes, "\n"); return !existsSync(folder) }, { say: () => serve.text })
})

test("a link in place of the work folder gets no private instructions and doesn't block the next card", { skip }, async (t) => {
  const { dir, host, publish } = world()
  publish({ a: open("a"), b: open("b") })
  const oak = host("oak", { agent: reportBrief, retrySeconds: 60 })
  const home = workHome(oak.env)
  mkdirSync(home, { recursive: true })
  symlinkSync(dir, path.join(home, cardName("home/garden/a")))
  const serve = oak.start("serve")
  t.after(async () => { serve.child.kill("SIGTERM"); await serve.ended })
  await until(() => serve.text.includes("ended home/garden/b: exit 0"), { ms: 60_000, say: () => serve.text })
  assert.match(serve.text, /refused home\/garden\/a: couldn't save its private instructions: .*symlink/su)
  assert.ok(!readdirSync(dir).some((name) => name.startsWith(".start-") || name.startsWith(".brief-")))
})

test("a failed launch-file cleanup is reported and the next card still runs", { skip }, async (t) => {
  const { dir, bin, host, publish } = world()
  publish({ a: open("a"), b: open("b") })
  const fail = path.join(dir, "fail.cjs")
  writeFileSync(fail, `
    const fs = require("node:fs"), remove = fs.rmSync
    fs.rmSync = (file, ...args) => {
      if (String(file).includes(".start-")) throw new Error("file busy")
      return remove(file, ...args)
    }
    require("node:module").syncBuiltinESMExports()
  `)
  const first = path.join(dir, "first")
  const openTerminal = ["node", "-e", `
    const fs = require("node:fs")
    if (!fs.existsSync(process.argv[1])) {
      fs.writeFileSync(process.argv[1], "refused")
      process.exit(1)
    }
    require("child_process").spawn("sh", ["-c", process.argv[2]], { stdio: "ignore" }).unref()
  `, first, "{command}"]
  writeFileSync(path.join(bin, "lsof"), "#!/bin/sh\necho n/\n", { mode: 0o755 })
  const agent = [process.execPath, "-e", `${readBrief} fs.writeFileSync(process.argv[2], brief)`, "{id}", first]
  const oak = host("oak", { agent, open: openTerminal, watch: [first], githubSeconds: 0.1, retrySeconds: 90 })
  const serve = oak.start("serve", { NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --require "${fail}"` })
  t.after(async () => { serve.child.kill("SIGTERM"); await serve.ended })
  await until(() => serve.text.includes("ended home/garden/b: exit 0") || serve.child.exitCode !== null, { ms: 90_000, say: () => serve.text })
  assert.match(serve.text, /couldn't remove .*file busy/u)
  assert.match(read(first), /Your one piece of work is home\/garden\/b\./u)
  const folder = path.join(workHome(oak.env), cardName("home/garden/a"))
  assert.ok(readdirSync(folder).some((name) => name.startsWith(".start-")))
  publish({ a: card("a", { status: "done" }) })
  await until(() => { appendFileSync(first, "\n"); return !existsSync(folder) }, { say: () => serve.text })
})

test("a detached worker outlives serve but ends with its test, along with its guard and agent", { skip }, async (t) => {
  let processes
  await t.test("stop serve while the agent is still running", async () => {
    const { dir, host, publish, git, refs } = world()
    publish({ a: open("a") })
    const file = path.join(dir, "running")
    const agent = ["node", "-e", `require("fs").writeFileSync(process.argv[1], JSON.stringify([process.ppid, process.pid])); setTimeout(() => {}, 60_000)`, file]
    const serve = host("oak", { agent }).start("serve")
    await until(() => read(file), { say: () => serve.text })
    const { pid } = JSON.parse(git("log", "-1", "--format=%B", refs()))
    processes = [pid, ...JSON.parse(read(file))]
    serve.child.kill("SIGTERM")
    await serve.ended
    assert.ok(processes.every(lives))
  })
  await until(() => !processes.some(lives), { say: () => `still running: ${processes.filter(lives)}` })
})

test("serve opens one worker per ready card while there's room, and again when one dies or a card is published", { skip }, async () => {
  const { dir, host, publish } = world()
  publish({ a: open("a"), b: open("b") })
  const full = path.join(dir, "full")
  const watched = path.join(dir, "watched")
  writeFileSync(watched, "")
  const oak = host("oak", { agent: staying(dir), watch: [watched], room: ["node", "-e", `process.exit(require("fs").existsSync(${JSON.stringify(full)}) ? 1 : 0)`] })
  const serve = oak.start("serve")
  const say = () => serve.text
  await until(() => pids(dir).length === 2, { say })
  assert.equal(count(serve.text, "opened home/garden/a:"), 1)

  process.kill(-pids(dir)[0], "SIGKILL")
  await until(() => pids(dir).length === 3, { say })
  assert.match(serve.text, /stopped home\/garden\/a: its agent was killed/u)
  assert.doesNotMatch(serve.text, /before it started/u)

  writeFileSync(full, "")
  publish({ c: open("c") })
  appendFileSync(watched, "x\n")
  await sleep(2000)
  assert.equal(pids(dir).length, 3)
  rmSync(full)
  await until(() => pids(dir).length === 4, { say })
  assert.match(serve.text, /opened home\/garden\/c:/u)

  // Workers outlive serve and are found again by the next one.
  serve.child.kill("SIGTERM")
  await serve.ended
  const next = oak.start("serve")
  await sleep(2500)
  assert.equal(pids(dir).length, 4)
  assert.match(oak.work("serve").stderr, /already runs/u)
  publish({ c: card("c", { status: "done" }) })
  await until(() => /stopped home\/garden\/c: the published card is done/u.test(next.text), { say: () => next.text })
  const script = new URL("../../../../../plugins/desk/mcp/src/runtime/work-brief.md", import.meta.url)
  for (const file of [oak.config, script]) utimesSync(file, new Date(), new Date())
  assert.equal(await next.ended, 0)
  assert.equal(count(next.text, "ended itself"), 1)
})

test("serve notices a released card claim without an issue search or a change to the card", { skip }, async (t) => {
  const { dir, host, publish, github, asked } = world()
  publish({ shed: card("shed", { next: "Fix o/r#1." }) })
  github({ claims: { "o/r#1": { committedDate: new Date().toISOString(), message: "<!-- ouro-claim: robin -->" } } })
  const watched = path.join(dir, "watched")
  writeFileSync(watched, "")
  const serve = host("oak", { claims: "refs/ouro-claims/", watch: [watched], open: ["true"] }).start("serve")
  t.after(async () => { serve.child.kill("SIGTERM"); await serve.ended })
  const say = () => serve.text
  await until(() => asked(), { say })
  assert.doesNotMatch(serve.text, /opened/u)
  github({})
  appendFileSync(watched, "x")
  await until(() => serve.text.includes("opened home/garden/shed:"), { say })
})

test("serve leaves an optional failure alone across polls and after the worker for a required failure ends", { skip }, async (t) => {
  const { dir, host, publish, github, asked } = world()
  publish({ a: card("a", { steps: [["land", "in review", "https://github.com/o/r/pull/1"]] }) })
  const checks = (conclusion) => github({
    refs: { "o/r#1": redPull("o/r#1") },
    checks: { "o/r#1": [{ isRequired: false, conclusion: "FAILURE" }, { isRequired: true, conclusion: "SUCCESS" }, { isRequired: true, conclusion: "SUCCESS" }, { isRequired: true, conclusion }] },
  })
  checks(null)
  const watched = path.join(dir, "watched")
  writeFileSync(watched, "")
  const serve = host("oak", { watch: [watched] }).start("serve")
  const events = setInterval(() => appendFileSync(watched, "x"), 300)
  t.after(async () => { clearInterval(events); serve.child.kill("SIGTERM"); await serve.ended })
  const say = () => serve.text
  const polls = () => count(asked(), "query=query{a0:")
  await until(() => polls() >= 3, { say })
  assert.doesNotMatch(serve.text, /opened/u)
  checks("FAILURE")
  await until(() => serve.text.includes("ended home/garden/a: exit 0"), { say })
  assert.match(serve.text, /opened home\/garden\/a: .*failed a check/u)
  checks("SUCCESS")
  const before = polls()
  await until(() => polls() >= before + 5, { say })
  assert.equal(count(serve.text, "opened "), 1, serve.text)
})

test("work that gets no further waits longer each time, and says so", { skip }, async (t) => {
  const { host, publish } = world()
  publish({ a: open("a") })
  const oak = host("oak", { agent: ["node", "-e", "process.exit(1)"] })
  const serve = oak.start("serve")
  t.after(() => serve.child.kill("SIGTERM"))
  const at = []
  for (const times of [1, 2, 3]) {
    await until(() => count(serve.text, "opened ") === times, { say: () => serve.text })
    at.push(Date.now())
  }
  assert.ok(at[1] - at[0] >= 1400 && at[2] - at[1] >= 2900, `${at[1] - at[0]} ${at[2] - at[1]}`)
  assert.match(serve.text, /The last 2 tries got no further/u)
  await until(() => /retry at .*3 tries/u.test(oak.ready().waiting[0]?.reason ?? ""))
})

test("serve says so when a finished worker's seat couldn't be taken away", { skip }, async (t) => {
  const { desk, host, publish, refs } = world()
  publish({ a: open("a") })
  writeFileSync(path.join(desk, "hooks", "update"), "#!/bin/sh\ncase $3 in *[!0]*) ;; *) exit 1 ;; esac\n", { mode: 0o755 })
  const serve = host("oak").start("serve")
  t.after(() => serve.child.kill("SIGTERM"))
  await until(() => /ended home\/garden\/a: exit 0 .*Its seat couldn't be taken away/u.test(serve.text), { say: () => serve.text })
  assert.notEqual(refs(), "")
})

test("two machines told at the same moment do a card once, each in its own terminal command", { skip }, async () => {
  const { dir, host, publish } = world()
  const names = ["a", "b", "c"]
  publish(Object.fromEntries(names.map((name) => [name, open(name)])))
  const shell = ["node", "-e", `require("child_process").spawn("sh", ["-c", process.argv[2] + "; exit"], { detached: true, stdio: "ignore" }).unref()`, "{title}", "{command}"]
  const serves = ["oak", "elm"].map((name) => host(name, { agent: staying(dir), open: shell }).start("serve"))
  await until(() => pids(dir).length === 3, { say: () => serves.map(({ text }) => text).join("\n") })
  await sleep(3000)
  assert.equal(pids(dir).length, 3)
})

test("claimed issues are passed by without a wait each, and GitHub is asked once for all of them", { skip }, async () => {
  const { dir, host, publish, github, asked } = world()
  publish({ a: card("a", { status: "drafting", next: "Water it." }) })
  const refs = [1, 2, 3, 4, 5].map((number) => issue(`o/r#${number}`, { createdAt: `2026-12-0${number}T00:00:00Z` }))
  github({ issues: refs, refs: Object.fromEntries(refs.map((one) => [`o/r#${one.number}`, one])) })
  const full = path.join(dir, "full")
  writeFileSync(full, "")
  const serve = host("oak", { issues: "org:o", agent: staying(dir), settleSeconds: 30, githubSeconds: 60, retrySeconds: 60, retryMaxSeconds: 60, room: ["node", "-e", `process.exit(require("fs").existsSync(${JSON.stringify(full)}) ? 1 : 0)`], watch: [full], claim: ["node", "-e", "process.exit(process.argv[1] === 'o/r#1' ? 0 : 1)", "{issue}"] }).start("serve")
  await sleep(1500)
  assert.doesNotMatch(serve.text, /opened/u)
  rmSync(full)
  await until(() => pids(dir).length === 1, { say: () => serve.text })
  assert.equal(count(serve.text, "refused o/r#"), 4)
  assert.equal(count(asked(), "is:issue"), 1)
})

test("an issue that was refused isn't opened again before GitHub has been read again", { skip }, async (t) => {
  const { host, publish, github, asked } = world()
  publish({ a: card("a", { status: "done" }) })
  github({ issues: [issue("o/r#1")] })
  const serve = host("oak", { issues: "org:o", githubSeconds: 6, retrySeconds: 0.2, retryMaxSeconds: 0.2, claim: ["node", "-e", "console.error('o/r#1 is closed: nothing to claim'); process.exit(1)"] }).start("serve")
  t.after(() => serve.child.kill("SIGTERM"))
  await until(() => count(serve.text, "refused o/r#1") === 1, { say: () => serve.text })
  github({ issues: [], slow: 2000 })
  await until(() => count(asked(), "is:issue") === 2, { say: () => serve.text })
  await sleep(4000)
  assert.equal(count(serve.text, "opened o/r#1"), 1)
})

test("nothing opens until the agent opened before it has started, so there's no second one a full machine didn't ask for", { skip }, async () => {
  const { dir, host, publish } = world()
  publish(Object.fromEntries(["a", "b", "c"].map((name) => [name, open(name)])))
  const log = path.join(dir, "log")
  const opener = ["node", "-e", `const fs = require("fs"); const lines = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\\n").length - 1 : 0); fs.appendFileSync(${JSON.stringify(log)}, lines(${JSON.stringify(path.join(dir, "pids"))}) + "\\n"); require("child_process").spawn("sh", ["-c", "sleep 1; " + process.argv[1]], { detached: true, stdio: "ignore" }).unref()`, "{command}"]
  const serve = host("oak", { agent: staying(dir), open: opener, settleSeconds: 0.5 }).start("serve")
  await until(() => pids(dir).length === 3, { say: () => serve.text })
  assert.equal(read(log), "0\n1\n2\n")
})

test("serve gives every second agent for what was asked to work that stopped, and one that never started uses up no turn", { skip }, async () => {
  const { dir, host, publish, github } = world()
  const stopped = [1, 2, 3].map((number) => pull(`o/r#${number}`, { mergeable: "CONFLICTING", headRefName: `topic-${number}`, commits: { nodes: [{ commit: { committedDate: `2026-12-0${number}T00:00:00Z`, statusCheckRollup: null } }] } }))
  const ask = (slug, day, step) => [slug, card(slug, { asked: `- [ ] A door, 2026-12-${day}`, steps: [step] })]
  publish(Object.fromEntries([
    ask("left1", "01", ["hang", "in review", "https://github.com/o/r/pull/1"]), ask("left2", "01", ["hang", "in review", "https://github.com/o/r/pull/2"]),
    ask("left3", "01", ["hang", "in review", "https://github.com/o/r/pull/3"]),
    ask("new", "20", ["build", "pending", "—"]),
  ]))
  github({ refs: { "o/r#1": stopped[0], "o/r#2": stopped[1], "o/r#3": stopped[2] } })
  const once = path.join(dir, "once")
  const dies = path.join(dir, "dies.cjs")
  writeFileSync(dies, `const fs = require("fs"); if (process.argv.includes("run") && !fs.existsSync(${JSON.stringify(once)})) { fs.writeFileSync(${JSON.stringify(once)}, ""); process.exit(9) }`)
  const serve = host("oak", { agent: staying(dir), settleSeconds: 0 }).start("serve", { NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --require ${dies}` })
  const opened = () => [...serve.text.matchAll(/opened home\/garden\/(\w+):/gu)].map(([, slug]) => slug)
  await until(() => opened().length >= 3, { say: () => serve.text })
  assert.deepEqual(opened().slice(0, 3), ["left1", "left2", "new"])
})

test("an issue with the turn's label gets one start in so many, counted over a restart, and a refused one uses up no turn and holds nobody up twice", { skip }, async () => {
  const { dir, host, github, publish } = world()
  publish({ kept: card("kept", { status: "done" }) })
  const at = (day) => `2026-12-${day}T00:00:00Z`
  const asks = [21, 22, 23, 24, 25, 26, 27, 28].map((number) => issue(`o/r#${number}`, { labels: ["asked-for"], createdAt: at(number) }))
  const ideas = [1, 2, 3].map((number) => issue(`o/r#${number}`, { labels: ["idea"], createdAt: at(`0${number}`) }))
  const issues = [...asks, ...ideas]
  github({ issues, refs: Object.fromEntries(issues.map((one) => [`o/r#${one.number}`, one])) })
  // "opened" is logged before spawn. Stop serve while the sixth worker is claiming, before its agent starts.
  const claiming = path.join(dir, "claiming")
  const claim = ["node", "-e", `
    if (process.argv[1] === "o/r#1") process.exit(1)
    if (process.argv[1] === "o/r#25") {
      const fs = require("fs")
      fs.writeFileSync(process.argv[2], "")
      setInterval(() => { if (!fs.existsSync(process.argv[2])) process.exit(0) }, 50)
      setTimeout(() => process.exit(1), 60_000)
    }
  `, "{issue}", claiming]
  const oak = host("oak", { issues: "org:o", turn: { label: "idea", every: 3 }, agent: staying(dir), claim, settleSeconds: 0, githubSeconds: 60, retrySeconds: 600, retryMaxSeconds: 600, staleSeconds: 60 })
  const serves = []
  const start = () => { serves.push(oak.start("serve")); return serves.at(-1) }
  const opened = () => serves.flatMap(({ text }) => [...text.matchAll(/opened o\/r#(\d+):/gu)].map(([, number]) => number))
  const say = () => serves.map(({ text }) => text).join("\n--\n")
  const first = start()
  await until(() => existsSync(claiming), { ms: 120_000, say })
  first.child.kill("SIGKILL")
  await first.ended
  rmSync(claiming)
  const before = opened().length
  await until(() => pids(dir).length >= before - 1, { ms: 60_000, say })
  start()
  await until(() => opened().length >= 11, { ms: 120_000, say })
  // The last turn finds no idea that is free, so the next in line gets it.
  assert.deepEqual(opened(), ["28", "27", "1", "26", "2", "25", "24", "3", "23", "22", "21"])
  assert.match(first.text, /refused o\/r#1: it couldn't be claimed/u)
})

test("a worker that dies before it says anything is noticed at once and tried again", { skip }, async () => {
  const { dir, host, publish } = world()
  publish({ a: open("a") })
  const once = path.join(dir, "once")
  const dies = path.join(dir, "dies.cjs")
  writeFileSync(dies, `const fs = require("fs"); if (process.argv.includes("run") && !fs.existsSync(${JSON.stringify(once)})) { fs.writeFileSync(${JSON.stringify(once)}, ""); process.exit(9) }`)
  const serve = host("oak", { agent: staying(dir) }).start("serve", { NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --require ${dies}` })
  await until(() => pids(dir).length === 1, { say: () => serve.text })
  assert.match(serve.text, /ended before it started/u)
})

test("serve goes on opening while GitHub is being read, one at a time, and then takes the new list", { skip }, async (t) => {
  const { dir, host, publish, github, asked } = world()
  publish(Object.fromEntries(["a", "b", "c"].map((name) => [name, open(name)])))
  github()
  const full = path.join(dir, "full")
  const serve = host("oak", { issues: "org:o", agent: staying(dir), githubSeconds: 3, room: ["node", "-e", `process.exit(require("fs").existsSync(${JSON.stringify(full)}) ? 1 : 0)`] }).start("serve")
  t.after(() => { serve.child.kill("SIGTERM"); for (const pid of pids(dir)) if (lives(pid)) process.kill(-pid, "SIGKILL") })
  const say = () => serve.text
  await until(() => pids(dir).length === 1, { say })
  writeFileSync(full, "")
  // It was asked for, so it goes before the cards as soon as serve knows of it.
  const held = path.join(dir, "held")
  writeFileSync(held, "")
  github({ issues: [issue("o/r#1", { labels: ["asked-for"] })], held })
  await sleep(3000)
  rmSync(full)
  const reads = () => asked().split("\n").filter((line) => line.startsWith("held: ") && line.includes("is:issue")).length
  await until(() => reads() === 1, { say })
  await until(() => pids(dir).length === 3, { say })
  assert.equal(reads(), 1, "one read at a time")
  // From here on a full machine: it opens nobody, whatever a read brings.
  writeFileSync(full, "")
  const before = count(serve.text, "opened ")
  // It hears its workers meanwhile.
  process.kill(pids(dir)[0], "SIGKILL")
  await until(() => /(?:ended|stopped) home\/garden\/a/u.test(serve.text), { say })
  assert.doesNotMatch(serve.text, /opened o\/r#1/u)
  rmSync(held)
  await sleep(7000)
  assert.equal(count(serve.text, "opened "), before)
  github({ issues: [issue("o/r#1", { labels: ["asked-for"] })] })
  rmSync(full)
  await until(() => /opened o\/r#1/u.test(serve.text), { say })
})

test("a read of GitHub that fails leaves serve the list it had", { skip }, async (t) => {
  for (const broken of [{ down: true }, { noRefs: true }]) {
    const { dir, host, publish, github } = world()
    const closed = { "o/r#5": issue("o/r#5", { state: "CLOSED" }) }
    const issues = [issue("o/r#1", { labels: ["fixes-main"] })]
    publish({ a: open("a"), b: card("b", { next: "Water it. Waits for o/r#5 to close" }) })
    github({ issues, refs: { ...closed, "o/r#1": issues[0] } })
    const full = path.join(dir, "full")
    const serve = host("oak", { issues: "org:o", agent: staying(dir), githubSeconds: 3, claim: ["node", "-e", "0"], release: ["node", "-e", "0"], room: ["node", "-e", `process.exit(require("fs").existsSync(${JSON.stringify(full)}) ? 1 : 0)`] }).start("serve")
    t.after(() => { serve.child.kill("SIGTERM"); for (const pid of pids(dir)) if (lives(pid)) process.kill(-pid, "SIGKILL") })
    const say = () => serve.text
    await until(() => pids(dir).length === 1, { say })
    writeFileSync(full, "")
    github({ issues, refs: closed, ...broken })
    await sleep(3000)
    rmSync(full)
    await until(() => /couldn't read everything[^]*opened home\/garden\/b/u.test(serve.text), { say })
  }
})

test("the first lists GitHub gives after it was down are used, also when one repository can't be read", { skip }, async (t) => {
  const { host, publish, github, asked } = world({ down: true })
  publish({ a: card("a", { next: "Do o/r#5." }) })
  const serve = host("oak", { issues: "org:o", githubSeconds: 3 }).start("serve")
  t.after(() => serve.child.kill("SIGTERM"))
  const say = () => serve.text
  await until(() => /couldn't read everything/u.test(serve.text), { say })
  const before = count(asked(), "is:issue")
  const one = issue("o/r#1")
  github({ issues: [one], refs: { "o/r#1": one }, unsure: ["o/r#5"] })
  await until(() => /opened o\/r#1/u.test(serve.text), { say })
  assert.ok(count(asked(), "is:issue") <= before + 1, asked())
})

test("room is only asked when somebody could be opened, and settleSeconds after the last agent started", { skip }, async (t) => {
  const { dir, host, publish, github } = world()
  publish({ a: open("a"), b: open("b") })
  github()
  const [watched, asked, started] = ["watched", "asked", "started"].map((name) => path.join(dir, name))
  writeFileSync(watched, "")
  const stamp = (file) => `require("fs").appendFileSync(${JSON.stringify(file)}, Date.now() + "\\n")`
  const times = (file) => read(file).split("\n").filter(Boolean).map(Number)
  const opener = ["node", "-e", `require("child_process").spawn("sh", ["-c", "sleep 2; " + process.argv[1]], { detached: true, stdio: "ignore" }).unref()`, "{command}"]
  const serve = host("oak", { issues: "org:o", settleSeconds: 2, agent: ["node", "-e", stamp(started)], open: opener, watch: [watched], room: ["node", "-e", stamp(asked)] }).start("serve")
  t.after(() => serve.child.kill("SIGTERM"))
  await until(() => /opened/u.test(serve.text))
  const before = times(asked).length
  // Something happens all the time, and GitHub is due again.
  const busy = setInterval(() => appendFileSync(watched, "x\n"), 300)
  t.after(() => clearInterval(busy))
  await until(() => times(asked).length > before, { say: () => serve.text })
  // A busy machine's agent writes its time a while after it was started.
  assert.ok(times(asked)[before] - times(started)[0] > 1000, `asked ${times(asked)[before] - times(started)[0]} ms after the agent started`)
})

test("room isn't asked when nothing is ready", { skip }, async (t) => {
  const { dir, host, publish, github } = world()
  publish({ a: card("a", { status: "drafting", next: "Water it." }) })
  github()
  const asked = path.join(dir, "asked")
  const serve = host("oak", { issues: "org:o", room: ["node", "-e", `require("fs").writeFileSync(${JSON.stringify(asked)}, "x")`] }).start("serve")
  t.after(() => serve.child.kill("SIGTERM"))
  await sleep(2500)
  assert.equal(read(asked), "")
})

test("serve knows its worker while the worker is still claiming", { skip }, async (t) => {
  const { dir, host, publish, github } = world()
  publish({ a: card("a", { status: "drafting", next: "Water it." }) })
  github({ issues: [issue("o/r#1")] })
  const watched = path.join(dir, "watched")
  writeFileSync(watched, "")
  const opener = ["node", "-e", `require("child_process").spawn("sh", ["-c", process.argv[1] + "; exit"], { detached: true, stdio: "ignore" }).unref()`, "{command}"]
  const told = path.join(dir, "told")
  const alarm = ["node", "-e", "require('fs').appendFileSync(process.argv[1], process.argv[2] + '\\n')", told, "{trouble}"]
  const claim = ["node", "-e", "const worker = process.ppid; setTimeout(() => { if (worker > 1 && process.ppid === worker) process.kill(worker, 'SIGKILL') }, 2500)"]
  const serve = host("oak", { issues: "org:o", open: opener, startSeconds: 1, watch: [watched], claim, alarm, alarmSeconds: 1 }).start("serve")
  const busy = setInterval(() => appendFileSync(watched, "x\n"), 300)
  t.after(() => clearInterval(busy))
  t.after(() => serve.child.kill("SIGTERM"))
  await until(() => /ended o\/r#1: its worker is gone/u.test(serve.text), { say: () => serve.text })
  assert.equal(read(told), "")
  await until(() => read(told).includes("o/r#1: the worker disconnected before its agent started"), { ms: 60_000, say: () => serve.text })
})

test("a worker whose agent ends while serve is away tells the next serve how it went, and its work waits as it would have", { skip }, async (t) => {
  const { dir, host, publish } = world()
  publish({ a: open("a") })
  const [go, full] = ["go", "full"].map((name) => path.join(dir, name))
  const oak = host("oak", { agent: untilThere(dir, go), retrySeconds: 60, retryMaxSeconds: 60, room: ["node", "-e", `process.exit(require("fs").existsSync(${JSON.stringify(full)}) ? 1 : 0)`] })
  const serve = oak.start("serve")
  t.after(() => serve.child.kill("SIGTERM"))
  await until(() => pids(dir).length === 1, { say: () => serve.text })
  serve.child.kill("SIGTERM")
  await serve.ended
  // So that the next one opens nobody before it has heard.
  writeFileSync(full, "")
  writeFileSync(go, "")
  await until(() => !lives(pids(dir)[0]))
  const next = oak.start("serve")
  t.after(() => next.child.kill("SIGTERM"))
  await until(() => next.text.includes("ended home/garden/a: exit 0"), { say: () => next.text })
  await until(() => /retry at .*: 1 try/u.test(oak.ready().waiting[0]?.reason ?? ""), { say: () => next.text })
})

test("a worker that is told to stop doesn't stay to wait for the next serve", { skip }, async (t) => {
  const { dir, host, publish } = world()
  publish({ a: open("a") })
  const agent = ["node", "-e", `require("fs").appendFileSync(${JSON.stringify(path.join(dir, "pids"))}, process.ppid + "\\n"); setInterval(() => {}, 1000)`]
  const serve = host("oak", { agent }).start("serve")
  t.after(() => serve.child.kill("SIGTERM"))
  await until(() => pids(dir).length === 1, { say: () => serve.text })
  serve.child.kill("SIGTERM")
  await serve.ended
  const [worker] = pids(dir)
  process.kill(worker, "SIGTERM")
  await until(() => !lives(worker))
})

test("an ending heard late leaves the next worker on that work alone", { skip }, async (t) => {
  const { dir, host, publish, refs } = world()
  publish({ a: open("a") })
  const [go, first, later] = ["go", "first", "later"].map((name) => path.join(dir, name))
  // The second terminal is slow to start its command.
  const opener = ["node", "-e", `const fs = require("fs"); const wait = fs.existsSync(process.argv[1]) ? "while [ ! -e '" + process.argv[2] + "' ]; do sleep 0.1; done; " : ""; fs.writeFileSync(process.argv[1], ""); require("child_process").spawn("sh", ["-c", wait + process.argv[3]], { detached: true, stdio: "ignore" }).unref()`, first, later, "{command}"]
  const agent = ["node", "-e", `const fs = require("fs"); fs.appendFileSync(${JSON.stringify(path.join(dir, "pids"))}, process.pid + " " + process.ppid + "\\n"); setInterval(() => { if (fs.existsSync(${JSON.stringify(go)})) process.exit(0) }, 50)`]
  const agents = () => read(path.join(dir, "pids")).split("\n").filter(Boolean).map((line) => line.split(" ").map(Number))
  const oak = host("oak", { agent, open: opener, startSeconds: 60, retrySeconds: 60, retryMaxSeconds: 60 })
  t.after(() => writeFileSync(later, ""))
  const serve = oak.start("serve")
  t.after(() => serve.child.kill("SIGTERM"))
  await until(() => agents().length === 1, { say: () => serve.text })
  const [, worker] = agents()[0]
  serve.child.kill("SIGTERM")
  await serve.ended
  writeFileSync(go, "")
  await until(() => refs() === "")
  process.kill(worker, "SIGSTOP")
  t.after(() => { if (lives(worker)) process.kill(worker, "SIGKILL") })
  const next = oak.start("serve")
  t.after(() => next.child.kill("SIGTERM"))
  await until(() => next.text.includes("opened home/garden/a"), { say: () => next.text })
  process.kill(worker, "SIGCONT")
  await until(() => next.text.includes("ended home/garden/a: exit 0"), { say: () => next.text })
  writeFileSync(later, "")
  await until(() => agents().length === 2, { say: () => next.text })
  // Neither got any further.
  await until(() => /retry at .*: (1 try|2 tries) got/u.test(oak.ready().waiting[0]?.reason ?? ""), { say: () => next.text + JSON.stringify(oak.ready()) })
  assert.equal(count(next.text, "opened home/garden/a"), 1)
})

test("a worker that got somewhere before serve restarted isn't counted as one that didn't", { skip }, async (t) => {
  const { dir, host, publish } = world()
  publish({ a: open("a") })
  const [go, full] = ["go", "full"].map((name) => path.join(dir, name))
  const agent = ["node", "-e", `const fs = require("fs"); fs.appendFileSync(${JSON.stringify(path.join(dir, "pids"))}, process.ppid + "\\n"); setInterval(() => { if (fs.existsSync(${JSON.stringify(go)})) process.exit(0) }, 50)`]
  const oak = host("oak", { agent, staleSeconds: 60, retrySeconds: 60, retryMaxSeconds: 60, room: ["node", "-e", `process.exit(require("fs").existsSync(${JSON.stringify(full)}) ? 1 : 0)`] })
  const serve = oak.start("serve")
  t.after(() => { serve.child.kill("SIGTERM"); writeFileSync(go, "") })
  await until(() => pids(dir).length === 1, { say: () => serve.text })
  serve.child.kill("SIGTERM")
  await serve.ended
  const [worker] = pids(dir)
  process.kill(worker, "SIGSTOP")
  t.after(() => { if (lives(worker)) process.kill(worker, "SIGCONT") })
  publish({ a: card("a", { steps: [["build", "in progress", "half of it"]] }), b: open("b") })
  const next = oak.start("serve")
  t.after(() => next.child.kill("SIGTERM"))
  // It has read the card as it is now, and only then hears from the worker.
  await until(() => pids(dir).length === 2, { say: () => next.text })
  writeFileSync(full, "")
  process.kill(worker, "SIGCONT")
  await sleep(1500)
  writeFileSync(go, "")
  await until(() => next.text.includes("ended home/garden/a: exit 0"), { say: () => next.text })
  await until(() => oak.ready().ready.some(({ id }) => id === "home/garden/a"), { say: () => next.text + JSON.stringify(oak.ready()) })
})

test("a worker started by hand on the work being opened doesn't keep serve from opening other work", { skip }, async (t) => {
  const { dir, host, publish } = world()
  publish({ a: open("a"), b: open("b") })
  // Its terminal never runs the command.
  const oak = host("oak", { agent: staying(dir), open: ["node", "-e", "0", "{command}"], startSeconds: 6 })
  const serve = oak.start("serve")
  t.after(() => serve.child.kill("SIGTERM"))
  const first = await until(() => /opened (home\/garden\/[ab]):/u.exec(serve.text)?.[1], { say: () => serve.text })
  const hand = oak.start("run", first)
  t.after(async () => { hand.child.kill("SIGTERM"); await hand.ended })
  await until(() => pids(dir).length === 1, { say: () => hand.text })
  await until(() => serve.text.includes(`opened home/garden/${first.endsWith("a") ? "b" : "a"}:`), { say: () => serve.text })
  assert.ok(lives(pids(dir)[0]))
})

test("an ending heard late doesn't change what is remembered of the worker that has the work now", { skip }, async (t) => {
  const { dir, host, publish } = world()
  publish({ a: open("a") })
  const go = path.join(dir, "go")
  const oak = host("oak", { agent: untilThere(dir, go), retrySeconds: 60, retryMaxSeconds: 60 })
  const serve = oak.start("serve")
  t.after(() => serve.child.kill("SIGTERM"))
  await until(() => pids(dir).length === 1, { say: () => serve.text })
  const late = net.connect(listensAt(oak)).on("error", () => {})
  t.after(() => late.destroy())
  late.write(`${JSON.stringify({ id: "home/garden/a", run: "one before", end: { why: null, cut: false, code: 0, ms: 1 } })}\n`)
  await until(() => serve.text.includes("ended home/garden/a: exit 0"), { say: () => serve.text })
  // It looks at the card again meanwhile.
  await sleep(1500)
  writeFileSync(go, "")
  await until(() => count(serve.text, "ended home/garden/a: exit 0") === 2, { say: () => serve.text })
  await until(() => /retry at .*: 1 try got/u.test(oak.ready().waiting[0]?.reason ?? ""), { say: () => serve.text + JSON.stringify(oak.ready()) })
  assert.equal(count(serve.text, "opened home/garden/a"), 1)
})

test("a failed worker counts though another is being opened on its work", { skip }, async (t) => {
  const { dir, host, publish } = world()
  publish({ a: open("a") })
  // Its terminal never runs the command.
  const oak = host("oak", { agent: ["node", "-e", "process.exit(1)"], open: ["node", "-e", "0", "{command}"], startSeconds: 60, retrySeconds: 60, retryMaxSeconds: 60 })
  const serve = oak.start("serve")
  t.after(() => serve.child.kill("SIGTERM"))
  await until(() => serve.text.includes("opened home/garden/a"), { say: () => serve.text })
  const hand = oak.start("run", "home/garden/a")
  await hand.ended
  await until(() => serve.text.includes("ended home/garden/a: exit 1"), { say: () => serve.text + hand.text })
  assert.match(oak.ready().waiting[0]?.reason ?? "", /retry at .*: 1 try got/u)
})

test("workers from before they had names don't take away the start of the one being opened", { skip }, async (t) => {
  const { dir, host, publish } = world()
  publish({ a: open("a") })
  const later = path.join(dir, "later")
  const opener = ["node", "-e", `require("child_process").spawn("sh", ["-c", "while [ ! -e '" + process.argv[1] + "' ]; do sleep 0.1; done; " + process.argv[2]], { detached: true, stdio: "ignore" }).unref()`, later, "{command}"]
  const oak = host("oak", { agent: staying(dir), open: opener, startSeconds: 60 })
  const serve = oak.start("serve")
  t.after(() => { writeFileSync(later, ""); serve.child.kill("SIGTERM"); for (const pid of pids(dir)) if (lives(pid)) process.kill(-pid, "SIGKILL") })
  await until(() => serve.text.includes("opened home/garden/a"), { say: () => serve.text })
  // Two of them on that work, as after a restart.
  const old = []
  for (let n = 0; n < 2; n += 1) {
    const socket = net.connect(listensAt(oak)).on("error", () => {})
    t.after(() => socket.destroy())
    await new Promise((told) => socket.write('{"id":"home/garden/a"}\n', told))
    old.push(socket)
  }
  await sleep(500)
  for (const [n, socket] of old.reverse().entries()) {
    socket.destroy()
    await until(() => count(serve.text, "ended home/garden/a: its worker is gone") === n + 1, { say: () => serve.text })
  }
  writeFileSync(later, "")
  await until(() => pids(dir).length === 1, { say: () => serve.text })
  assert.equal(count(serve.text, "opened home/garden/a"), 1)
})

test("a serve from before workers waited for an answer is told an ending once", { skip }, async (t) => {
  const { dir, host, publish } = world()
  publish({ a: open("a") })
  const oak = host("oak")
  mkdirSync(workHome(oak.env), { recursive: true })
  const at = listensAt(oak)
  let said = ""
  const old = net.createServer((socket) => socket.on("error", () => {}).on("data", (data) => { said += data }))
  await new Promise((resolve) => old.listen(at, resolve))
  // Its minute takes three seconds.
  const quick = path.join(dir, "quick.cjs")
  writeFileSync(quick, "const later = setTimeout; globalThis.setTimeout = Object.assign((what, ms, ...args) => later(what, ms > 50_000 && ms <= 60_000 ? 3000 : ms, ...args), later)")
  const run = oak.start("run", "home/garden/a", { NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --require "${quick}"` })
  t.after(() => { run.child.kill("SIGKILL"); old.close() })
  await until(() => said.includes('"end"'), { say: () => run.text })
  assert.equal(await run.ended, 0)
  assert.equal(count(said, '"end"'), 1)
})

test("an ending that a busy serve never got to read is told to the next one, once", { skip }, async (t) => {
  const { dir, host, publish } = world()
  publish({ a: open("a") })
  const go = path.join(dir, "go")
  const oak = host("oak", { agent: untilThere(dir, go) })
  const serve = oak.start("serve")
  t.after(() => serve.child.kill("SIGKILL"))
  await until(() => pids(dir).length === 1, { say: () => serve.text })
  // It still takes what its workers write, but reads none of it.
  serve.child.kill("SIGSTOP")
  writeFileSync(go, "")
  await until(() => !lives(pids(dir)[0]))
  await sleep(2500)
  serve.child.kill("SIGKILL")
  await serve.ended
  publish({ a: card("a", { status: "done" }) })
  const next = oak.start("serve")
  t.after(() => next.child.kill("SIGTERM"))
  await until(() => next.text.includes("ended home/garden/a: exit 0"), { say: () => next.text })
  await sleep(1000)
  assert.equal(count(next.text, "ended home/garden/a:"), 1)
})

test("a machine that was full reads GitHub once it has room again, with nothing else happening", { skip }, async (t) => {
  const { dir, host, publish, github } = world()
  publish({ a: card("a", { status: "drafting", next: "Water it." }) })
  github({ issues: [issue("o/r#1")] })
  const [full, asked] = ["full", "asked"].map((name) => path.join(dir, name))
  writeFileSync(full, "")
  const serve = host("oak", { issues: "org:o", room: ["node", "-e", `const fs = require("fs"); fs.appendFileSync(${JSON.stringify(asked)}, "x"); process.exit(fs.existsSync(${JSON.stringify(full)}) ? 1 : 0)`] }).start("serve")
  t.after(() => serve.child.kill("SIGTERM"))
  await until(() => read(asked).length > 2, { say: () => serve.text })
  assert.doesNotMatch(serve.text, /opened/u)
  rmSync(full)
  await until(() => /opened o\/r#1/u.test(serve.text), { say: () => serve.text })
})

test("work ready shows at once that an agent has just ended, and the wait after a failed try", { skip }, async (t) => {
  for (const [exit, reason] of [[3, /retry at .*: 1 try/u], [0, /its agent has just ended/u]]) {
    const { host, publish } = world()
    publish({ a: open("a") })
    const oak = host("oak", { agent: ["node", "-e", `process.exit(${exit})`], debounceSeconds: 30, retrySeconds: 40, retryMaxSeconds: 40 })
    const serve = oak.start("serve")
    t.after(() => serve.child.kill("SIGTERM"))
    await until(() => /ended home\/garden\/a/u.test(serve.text), { say: () => serve.text })
    assert.match(oak.ready().waiting[0].reason, reason)
  }
})

test("a desk that can't be reached is tried again after a wait, also with work queued", { skip }, async () => {
  const { dir, desk, host, publish, github } = world()
  publish({ a: open("a"), b: open("b"), c: open("c") })
  github()
  const serve = host("oak", { issues: "org:o", agent: staying(dir), settleSeconds: 2, retrySeconds: 3 }).start("serve")
  await until(() => pids(dir).length === 1, { say: () => serve.text })
  renameSync(desk, `${desk}.away`)
  await until(() => /couldn't look/u.test(serve.text), { say: () => serve.text })
  await sleep(2000)
  assert.equal(count(serve.text, "couldn't look"), 1)
  renameSync(`${desk}.away`, desk)
  await until(() => pids(dir).length === 2, { say: () => serve.text })
})

test("serve that fails every look tells somebody once, and reads GitHub again though events keep coming", { skip }, async (t) => {
  const { dir, host, github, asked } = world()
  const [watched, told] = ["watched", "told"].map((name) => path.join(dir, name))
  writeFileSync(watched, "")
  const alarm = ["node", "-e", "require('fs').appendFileSync(process.argv[1], process.argv[2] + '\\n')", told, "{trouble}"]
  github({ issues: [issue("o/r#1", { assignees: null })] })
  // Saving a look takes longer than the retry interval and then fails, even for cached looks.
  const busy = path.join(dir, "busy")
  const slow = path.join(dir, "slow.cjs")
  writeFileSync(slow, `
    const fs = require("fs"), rename = fs.renameSync
    fs.renameSync = (from, to) => {
      if (String(to).endsWith("/serve.json") && fs.existsSync(${JSON.stringify(busy)})) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1800)
        throw new Error("disk busy")
      }
      return rename(from, to)
    }
    require("node:module").syncBuiltinESMExports()
  `)
  const oak = host("oak", { desks: [], issues: "org:o", agent: staying(dir), claim: ["node", "-e", "0"], release: ["node", "-e", "0"], watch: [watched], retrySeconds: 1.5, githubSeconds: 5, alarmSeconds: 2, alarm })
  const serve = oak.start("serve", { NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --require "${slow}"` })
  const events = setInterval(() => appendFileSync(watched, "."), 300)
  t.after(() => { clearInterval(events); serve.child.kill("SIGTERM") })
  const say = () => serve.text
  // Somebody already knows about a single issue. That every look fails is told all the same.
  await until(() => read(told).includes("o/r#1: Desk left this item waiting"), { ms: 60_000, say })
  writeFileSync(busy, "")
  await until(() => read(told).includes("couldn't look: disk busy"), { ms: 60_000, say })
  const searches = count(asked(), "is:issue")
  const fixed = issue("o/r#1")
  github({ issues: [fixed], refs: { "o/r#1": fixed } })
  await until(() => count(asked(), "is:issue") > searches, { ms: 60_000, say })
  rmSync(busy)
  await until(() => pids(dir).length === 1, { ms: 60_000, say })
  assert.match(read(told), /^o\/r#1: Desk left this item waiting.*\ncouldn't look: disk busy\n$/u)
})

test("a failed search that leaves no work to check raises one alarm until it recovers", { skip }, async () => {
  const { dir, host, github } = world({ down: true })
  const told = path.join(dir, "told")
  const alarm = ["node", "-e", "require('fs').appendFileSync(process.argv[1], process.argv[2] + '\\n')", told, "{trouble}"]
  const serve = host("oak", { desks: [], issues: "org:o", watch: [path.join(dir, "github.json")], agent: staying(dir), alarmSeconds: 1, alarm }).start("serve")
  const say = () => serve.text
  await until(() => read(told).includes("no network"), { say })
  const good = issue("o/r#1")
  github({ issues: [good], refs: { "o/r#1": good } })
  await until(() => pids(dir).length === 1, { say })
  assert.equal(count(read(told), "no network"), 1)
  github({ issues: [], missing: 6 })
  await until(() => read(told).includes("GitHub gave 0 of 6"), { say })
  assert.equal(count(read(told), "no network"), 1)
})

test("serve tells somebody when every start fails, and not for one that failed once", { skip }, async (t) => {
  const { dir, host, github } = world()
  const told = path.join(dir, "told")
  github({ issues: [issue("o/r#1")] })
  const alarm = ["node", "-e", "require('fs').appendFileSync(process.argv[1], process.argv[2] + '\\n')", told, "{trouble}"]
  const serve = host("oak", { desks: [], issues: "org:o", open: ["node", "-e", "process.exit(1)"], agent: staying(dir), claim: ["node", "-e", "0"], release: ["node", "-e", "0"], retrySeconds: 3, githubSeconds: 1, alarmSeconds: 2, alarm }).start("serve")
  t.after(() => serve.child.kill("SIGTERM"))
  const say = () => serve.text
  await until(() => serve.text.includes("refused o/r#1"), { ms: 60_000, say })
  assert.equal(read(told), "")
  await until(() => serve.text.includes("raised the alarm"), { ms: 60_000, say })
  assert.match(read(told), /^couldn't start o\/r#1: its terminal didn't open: exit 1\n$/u)
})

test("serve opens the rest and tells somebody about one it can't judge, again after an alarm that failed", { skip }, async (t) => {
  const { dir, host, github } = world()
  const told = path.join(dir, "told")
  const good = issue("o/r#2")
  const broken = { ...issue("o/r#3"), labels: null }
  github({ issues: [issue("o/r#1", { assignees: null }), good, broken], refs: { "o/r#2": good } })
  // The first delivery for #3 fails. The other command takes longer than the retry interval.
  const alarm = ["node", "-e", `
    const fs = require("fs"), [, file, text] = process.argv
    const again = fs.existsSync(file) && fs.readFileSync(file, "utf8").includes("o/r#3:")
    fs.appendFileSync(file, text + "\\n")
    if (!again && text.includes("o/r#3:")) process.exit(1)
    if (text.includes("o/r#1:")) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500)
  `, told, "{trouble}"]
  const oak = host("oak", { desks: [], issues: "org:o", watch: [path.join(dir, "github.json")], agent: staying(dir), claim: ["node", "-e", "0"], release: ["node", "-e", "0"], alarmSeconds: 1, alarm })
  const serve = oak.start("serve")
  t.after(() => serve.child.kill("SIGTERM"))
  const say = () => serve.text
  await until(() => pids(dir).length === 1 && count(serve.text, "raised the alarm") === 2, { ms: 60_000, say })
  assert.match(serve.text, /couldn't raise the alarm: exit 1/u)
  await sleep(2000)
  const { reason } = oak.ready().waiting.find(({ id }) => id === "o/r#1")
  const message = `o/r#1: ${reason}`
  assert.match(reason, /readiness check failed: Cannot read .*work ready --config <file>/u)
  assert.deepEqual(read(told).split("\n").filter((line) => line.startsWith("o/r#1:")), [message])
  assert.equal(count(read(told), "o/r#3:"), 2)
  assert.equal(count(serve.text, message), 2, "once when it began, and once in the alarm")
  // A partial search still shows that #3 recovered. Its next failure is a new incident.
  github({ issues: [good, issue("o/r#3", { labels: ["blocked"] })], missing: 6 })
  await until(() => serve.text.includes("GitHub gave 2 of 8"), { say })
  github({ issues: [good, broken] })
  await until(() => count(read(told), "o/r#3:") === 3, { say })
})

test("a desk that can't be reached when serve starts doesn't put off reading GitHub", { skip }, async (t) => {
  const { desk, host, publish, github } = world()
  publish({ a: card("a", { status: "done" }) })
  const one = issue("o/r#1")
  github({ issues: [one], refs: { "o/r#1": one } })
  renameSync(desk, `${desk}.away`)
  const serve = host("oak", { issues: "org:o", githubSeconds: 600 }).start("serve")
  t.after(() => serve.child.kill("SIGTERM"))
  await until(() => /couldn't look/u.test(serve.text), { say: () => serve.text })
  renameSync(`${desk}.away`, desk)
  await until(() => /opened o\/r#1/u.test(serve.text), { say: () => serve.text })
})

test("work whose agent was killed goes first in its group on every machine, and counts as no failure", { skip }, async (t) => {
  const { dir, host, publish } = world()
  publish({ a: open("a"), b: open("b"), c: open("c") })
  const [oak, elm] = ["oak", "elm"].map((name) => host(name, { staleSeconds: 60, retrySeconds: 30, retryMaxSeconds: 30, agent: staying(dir) }))
  const first = (one) => one.ready().ready[0].id
  const run = async (id, end) => {
    const had = pids(dir).length
    const worker = oak.start("run", id)
    await until(() => pids(dir).length > had, { say: () => worker.text })
    end(worker.child, pids(dir).at(-1))
    await worker.ended
  }
  await run("home/garden/c", (_, agent) => process.kill(-agent, "SIGKILL"))
  assert.deepEqual([first(oak), first(elm)], ["home/garden/c", "home/garden/c"])
  assert.equal(oak.work("run", "home/garden/c", "--", "node", "-e", "0").status, 0)
  assert.equal(first(oak), "home/garden/a")
  await run("home/garden/b", (worker) => worker.kill("SIGTERM"))
  assert.deepEqual([first(oak), first(elm)], ["home/garden/b", "home/garden/b"])
  assert.match(oak.work("run", "home/garden/b", "--", "/no/such/agent").stderr, /couldn't be started/u)
  assert.equal(first(elm), "home/garden/b", "half-done work keeps its place when the next agent can't be started")
  const blocked = host("ash", { agent: reportBrief })
  symlinkSync(path.join(dir, "seed", "garden"), path.join(blocked.home, "state"))
  assert.match(blocked.work("run", "home/garden/b").stderr, /inside a Git checkout/u)
  assert.equal(first(elm), "home/garden/b", "a failed private write also preserves half-done work")
  assert.equal(oak.work("run", "home/garden/b", "--", "node", "-e", "0").status, 0)
  await run("home/garden/c", (worker) => worker.kill("SIGKILL"))
  assert.equal(first(oak), "home/garden/c")

  publish({ a: null, b: null })
  const had = pids(dir).length
  const serve = oak.start("serve")
  t.after(() => serve.child.kill("SIGTERM"))
  await until(() => pids(dir).length === had + 1, { say: () => serve.text })
  process.kill(-pids(dir).at(-1), "SIGKILL")
  for (const one of [oak, elm]) await until(() => /^retry at .*: its agent was cut off 2 times in a row$/u.test(one.ready().waiting[0]?.reason ?? ""), { say: () => serve.text })
  assert.equal(pids(dir).length, had + 1)
})

test("agents that are killed right after their start slow down what opens next", { skip }, async (t) => {
  const { host, publish } = world()
  publish(Object.fromEntries(["a", "b", "c", "d", "e"].map((slug) => [slug, open(slug)])))
  const oak = host("oak", { agent: ["sh", "-c", "kill -9 $$"], retrySeconds: 60, retryMaxSeconds: 60 })
  const serve = oak.start("serve")
  t.after(() => serve.child.kill("SIGTERM"))
  await until(() => count(serve.text, "agent was killed") >= 3, { say: () => serve.text })
  await sleep(4000)
  // The fourth may have been on its way already.
  assert.ok(count(serve.text, " opened ") <= 4, serve.text)
  assert.equal(oak.work("run", "home/garden/e", "--", "node", "-e", "0").status, 0)
  await until(() => /ended home\/garden\/e: exit 0/u.test(serve.text), { say: () => serve.text })
})

test("work that was cut off goes first only while nothing new is asked for", { skip }, () => {
  const { host, publish } = world()
  const asks = (slug, asked) => card(slug, { steps: [["build", "pending", "—"]], asked })
  publish({ a: asks("a", "- [ ] A door"), b: asks("b", "- [ ] A roof\n- [ ] A fence") })
  const oak = host("oak")
  const first = () => oak.ready().ready[0].id
  assert.equal(first(), "home/garden/a")
  oak.work("run", "home/garden/b", "--", "sh", "-c", "kill -9 $$")
  assert.equal(first(), "home/garden/b")
  publish({ b: asks("b", "- [x] A roof\n- [ ] A fence") })
  assert.equal(first(), "home/garden/b")
  publish({ b: asks("b", "- [x] A roof\n- [x] A fence\n- [ ] A gate") })
  assert.equal(first(), "home/garden/a")
})

test("work another machine took since the last look isn't tried, and an issue among it waits for GitHub", { skip }, async (t) => {
  const { dir, host, publish, github, asked, sit } = world()
  publish({ a: open("a") })
  const red = issue("o/r#1", { labels: ["fixes-main"] })
  github({ issues: [red], refs: { "o/r#1": red } })
  const full = path.join(dir, "full")
  writeFileSync(full, "")
  const fits = path.join(dir, "fits")
  const watched = path.join(dir, "watched")
  writeFileSync(watched, "")
  const serve = host("oak", { issues: "org:o", githubSeconds: 15, settleSeconds: 0.1, staleSeconds: 60, watch: [watched], room: ["node", "-e", `const fs = require("fs"); if (fs.existsSync(${JSON.stringify(full)})) process.exit(1); fs.writeFileSync(${JSON.stringify(fits)}, "")`] }).start("serve")
  t.after(async () => { serve.child.kill("SIGTERM"); await serve.ended })
  const say = () => serve.text
  await until(() => count(asked(), "is:issue") === 1, { say })
  await sleep(1500)
  const leave = ["o/r#1", "home/garden/a"].map((id) => sit(id, "elm"))
  rmSync(full)
  // There's room now, but all it knew of is taken.
  await until(() => existsSync(fits), { say })
  publish({ b: open("b") })
  appendFileSync(watched, "x\n")
  await until(() => serve.text.includes("ended home/garden/b: exit 0"), { say })
  for (const gone of leave) gone()
  await until(() => serve.text.includes("ended o/r#1"), { ms: 60_000, say })
  assert.equal(count(asked(), "is:issue"), 2)
  assert.doesNotMatch(serve.text, /refused/u)
})

test("an issue's agent is judged once GitHub has been read again, also after GitHub was down and when its list leaves something out", { skip }, async (t) => {
  const { dir, host, publish, github } = world()
  publish({ a: card("a", { status: "done" }) })
  const issues = [issue("o/r#1")]
  github({ issues, refs: { "o/r#1": issues[0] } })
  const oak = host("oak", { issues: "org:o", githubSeconds: 2, retrySeconds: 30, retryMaxSeconds: 30, agent: ["node", "-e", `require("fs").appendFileSync(${JSON.stringify(path.join(dir, "pids"))}, "1\\n"); setTimeout(() => {}, 1000)`] })
  const serve = oak.start("serve")
  t.after(() => serve.child.kill("SIGTERM"))
  await until(() => pids(dir).length === 1, { say: () => serve.text })
  github({ down: true })
  await until(() => /couldn't read everything: .*no network/u.test(serve.text), { say: () => serve.text })
  assert.match(oak.ready().waiting.map(({ reason }) => reason).join(), /^$/u)
  github({ issues, refs: { "o/r#1": issues[0] }, missing: 10 })
  await until(() => /retry at .*: 1 try/u.test(oak.ready().waiting[0]?.reason ?? ""), { say: () => serve.text })
  assert.equal(pids(dir).length, 1)
})

test("a worker that can't be opened or never comes is tried again later, and the log says what was wrong", { skip }, async (t) => {
  for (const [opener, said] of [[["sh", "-c", "echo no screen >&2; exit 3"], /refused home\/garden\/a: its terminal didn't open: no screen/u], [["/no/such/terminal"], /didn't open: .*ENOENT/u], [["sh", "-c", "exit 3"], /didn't open: exit 3/u], [["true"], /refused home\/garden\/a: its worker never started/u]]) {
    const { host, publish } = world()
    publish({ a: open("a") })
    const oak = host("oak", { open: opener, startSeconds: 1, retrySeconds: 30, retryMaxSeconds: 30 })
    const serve = oak.start("serve")
    t.after(() => serve.child.kill("SIGTERM"))
    await until(() => said.test(serve.text), { say: () => serve.text })
    assert.match(oak.ready().waiting[0].reason, /retry at/u)
  }
})

test("a card finished while it stood in line isn't opened, and a worker started by hand is no business of the one being opened", { skip }, async () => {
  const { dir, host, publish, github } = world()
  publish({ a: open("a"), b: open("b"), hand: card("hand", { status: "validating", next: "Water it. Waits for 2099-01-05" }) })
  github()
  const started = path.join(dir, "started")
  const opener = ["node", "-e", `require("child_process").spawn("sh", ["-c", 'while [ ! -e "$1" ]; do [ -d "$DESK_TEST_WORK_PROCESSES" ] || exit 1; sleep 0.1; done; ' + process.argv[1], "sh", process.argv[2]], { detached: true, stdio: "ignore" }).unref()`, "{command}", started]
  const oak = host("oak", { issues: "org:o", settleSeconds: 3, open: opener, agent: staying(dir) })
  const serve = oak.start("serve")
  await until(() => /opened home\/garden\/a/u.test(serve.text), { say: () => serve.text })
  oak.start("run", "home/garden/hand", "--", ...staying(dir))
  await until(() => pids(dir).length === 1)
  await sleep(3500)
  assert.equal(count(serve.text, "opened "), 1, "the first hasn't started yet")
  writeFileSync(started, "")
  await until(() => pids(dir).length === 2, { say: () => serve.text })
  publish({ b: card("b", { status: "done" }) })
  await sleep(5000)
  assert.equal(count(serve.text, "opened "), 1, serve.text)
})

test("an issue with nothing to do isn't opened again before GitHub has been read again", { skip }, async (t) => {
  const { host, publish, github } = world()
  publish({ a: card("a", { status: "done" }) })
  // The search still gives it, and the worker sees that it's closed.
  github({ issues: [issue("o/r#1")], refs: { "o/r#1": issue("o/r#1", { state: "CLOSED" }) } })
  const oak = host("oak", { issues: "org:o", githubSeconds: 600, retrySeconds: 0.2, retryMaxSeconds: 0.2, claim: ["node", "-e", "0"], release: ["node", "-e", "0"] })
  const serve = oak.start("serve")
  t.after(() => serve.child.kill("SIGTERM"))
  await until(() => /refused o\/r#1: there is nothing to do now/u.test(serve.text), { ms: 60_000, say: () => serve.text })
  const retry = /retry at (\S+): a moment ago there was nothing to do/u.exec(oak.ready().waiting.find(({ id }) => id === "o/r#1")?.reason)
  assert.ok(Date.parse(retry?.[1]) > Date.now() + 300_000, serve.text)
})

test("work that turns out to be finished with is tried later and counts as no failure", { skip }, async (t) => {
  const { dir, host, publish, github } = world()
  // What serve read from GitHub says it's over. By the time the worker asks, it isn't.
  github({ refs: { "o/r#1": issue("o/r#1", { state: "CLOSED" }) } })
  publish({ a: card("a", { next: "Water it. Waits for o/r#1 to close" }) })
  const opener = ["node", "-e", "require('fs').renameSync(process.argv[1], process.argv[2]); require('child_process').spawn('sh', ['-c', process.argv[3]], { detached: true, stdio: 'ignore' }).unref()", path.join(dir, "next.json"), path.join(dir, "github.json"), "{command}"]
  writeFileSync(path.join(dir, "next.json"), JSON.stringify({ issues: [], pulls: [], refs: { "o/r#1": issue("o/r#1") } }))
  const watched = path.join(dir, "watched")
  const oak = host("oak", { open: opener, retrySeconds: 0.2, retryMaxSeconds: 0.2, githubSeconds: 60, watch: [watched] })
  const serve = oak.start("serve")
  t.after(() => serve.child.kill("SIGTERM"))
  await until(() => /refused home\/garden\/a: there is nothing to do now: the next step waits for o\/r#1/u.test(serve.text), { say: () => serve.text })
  github({ refs: { "o/r#1": issue("o/r#1", { state: "CLOSED" }) } })
  await sleep(1000)
  assert.match(oak.ready().waiting[0].reason, /retry at .*: a moment ago there was nothing to do/u)
  assert.equal(count(serve.text, "opened home/garden/a"), 1, "GitHub hasn't been read again")
  // What the card itself says now doesn't have to wait for GitHub.
  publish({ a: card("a", { next: "Water the roses." }) })
  writeFileSync(path.join(dir, "next.json"), read(path.join(dir, "github.json")))
  writeFileSync(watched, "")
  await until(() => count(serve.text, "opened home/garden/a") === 2, { say: () => serve.text })
})

test("starts where no agent ran aren't told to the next agent as tries, and the work keeps its place", { skip }, async (t) => {
  for (const broken of [{ open: ["node", "-e", "process.exit(1)"] }, { agent: ["/no/such/agent"] }]) {
    const { host, publish } = world()
    publish({ a: open("a"), b: open("b") })
    const oak = host("oak", { ...broken, retrySeconds: 0.3, retryMaxSeconds: 0.3 })
    const serve = oak.start("serve")
    t.after(() => serve.child.kill("SIGTERM"))
    await until(() => count(serve.text, "refused ") >= 4, { say: () => serve.text })
    assert.doesNotMatch(serve.text, /The last/u)
    serve.child.kill("SIGTERM")
    await serve.ended
    await sleep(400)
    assert.deepEqual(oak.ready().ready.map(({ id }) => id), ["home/garden/a", "home/garden/b"])
  }
})

test("a full machine reads GitHub again only once there is room", { skip }, async (t) => {
  const { dir, host, publish, github, asked } = world()
  publish({ a: open("a") })
  github({ issues: [issue("o/r#1")] })
  const space = path.join(dir, "space")
  const oak = host("oak", { issues: "org:o", roomRetrySeconds: 1.5, room: ["node", "-e", "require('fs').appendFileSync(process.argv[1], 'r'); process.exit(require('fs').existsSync(process.argv[2]) ? 0 : 1)", path.join(dir, "rooms"), space] })
  const serve = oak.start("serve")
  t.after(() => serve.child.kill("SIGTERM"))
  const asks = () => read(path.join(dir, "rooms")).length
  await until(asks, { say: () => serve.text })
  // Something happens on this machine, so the next look is due.
  assert.equal(oak.work("run", "home/garden/a", "--", "node", "-e", "0").status, 0)
  const before = asks()
  await until(() => asks() >= before + 3, { say: () => serve.text })
  assert.equal(count(asked(), "is:issue"), 1)
  writeFileSync(space, "")
  await until(() => /opened o\/r#1/u.test(serve.text), { say: () => serve.text })
  // It opens from the list it has, so the read may only just have begun.
  await until(() => count(asked(), "is:issue") >= 2, { say: () => serve.text })
})

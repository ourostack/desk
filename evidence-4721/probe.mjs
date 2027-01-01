import { createHash } from "node:crypto"
import * as fs from "node:fs"
import * as path from "node:path"
import { pathToFileURL } from "node:url"
import * as net from "node:net"
import dns from "node:dns"
import childProcess from "node:child_process"
import { syncBuiltinESMExports } from "node:module"

// All external access is forbidden: the poller receives an in-memory GitHub API.
net.Socket.prototype.connect = function () { throw new Error("network disabled by probe") }
dns.lookup = () => { throw new Error("DNS disabled by probe") }
globalThis.fetch = async () => { throw new Error("fetch disabled by probe") }
for (const name of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) {
  childProcess[name] = () => { throw new Error("subprocess disabled by probe") }
}
syncBuiltinESMExports()

const [install, scratch] = process.argv.slice(2)
if (!install || !scratch || !path.isAbsolute(install) || !path.isAbsolute(scratch)) throw new Error("usage: node probe.mjs ABSOLUTE_INSTALL ABSOLUTE_SCRATCH")
const { pollDrains, ackWake, readDrainStates, drainStatusLines, DRAIN_STATUS_MARKER } =
  await import(pathToFileURL(path.join(install, "plugins/desk/mcp/src/runtime/drains.js")))
const plugin = path.join(install, "plugins/desk/.claude-plugin/plugin.json")
const sha = filename => createHash("sha256").update(fs.readFileSync(filename)).digest("hex")
const version = JSON.parse(fs.readFileSync(plugin, "utf8")).version
const now = Date.parse("2026-11-13T06:00:00Z")
const time = minute => `2026-11-13T01:${String(minute).padStart(2, "0")}:00Z`
const drainBase = { repo: "fixture/widgets", session: "00000000-0000-4000-8000-000000000001", account: "maintainer" }
const note = (id, body, at, login = "maintainer") => ({ id, body, user: { login }, created_at: time(at), updated_at: time(at) })
const marked = (id, text, at) => note(id, `${text}\n<!-- ouro-drain-status: fixture-drain -->\n${DRAIN_STATUS_MARKER}`, at)
const claim = (id, at) => note(id, "Claimed by fixture-drain: building this now.\n\n<!-- ouro-claim: fixture-drain -->", at)
const release = (id, at) => note(id, "Released by fixture-drain.\n\n<!-- ouro-claim-release: fixture-drain -->", at)
const row = (number, body = "Synthetic issue") => ({ number, title: `Issue ${number}`, body, updated_at: time(3), state: "open", labels: [], assignees: [], comments: 0 })

async function world(name, rows, notes, claimAs = "fixture-drain") {
  const dir = path.join(scratch, name)
  fs.mkdirSync(dir, { recursive: false })
  const paths = { config: path.join(dir, "config.json"), state: path.join(dir, "state.json") }
  const drain = { ...drainBase, claimAs }
  fs.writeFileSync(paths.config, JSON.stringify({ drains: [drain] }))
  const w = { rows, notes }
  const api = {
    login: "maintainer",
    openIssues: async () => w.rows,
    comments: async (_repo, number) => w.notes.get(number) ?? [],
    issueEvents: async () => [],
    timeline: async () => [],
    pull: async () => ({}),
    claimRefs: async () => ({ refs: {} }),
    claimChecks: async () => new Map(),
    get: async route => ({ body: w.rows.find(item => route.endsWith(`/issues/${item.number}`)) }),
  }
  w.api = api
  const state = () => readDrainStates(paths.state)[drain.repo]
  w.poll = async (at, acknowledge = true) => {
    const result = await pollDrains({ paths, connect: async () => api, now: at, ackCommand: ["node", "drains.js"] })
    const wakes = result.wakes.map(({ events, message }) => ({
      events: events.map(({ number, why, released, lookAgain }) => ({ number, why, ...(released && { released }), ...(lookAgain && { lookAgain }) })),
      message,
    }))
    if (acknowledge) for (const wake of result.wakes) ackWake({ paths, repo: wake.repo, wake: wake.id, now: at })
    return { wakes, errors: result.errors, status: drainStatusLines([drain], { [drain.repo]: state() }, at) }
  }
  return w
}

async function timestamp(run) {
  const forms = ["2026-11-14 06:00Z", "2026-11-14 06:00 UTC", "2026-11-14T06:00Z", "2026-02-30 06:00Z", "2026-11-14 06:00"]
  const rows = forms.map((form, i) => ({ ...row(i + 1, `Look again by: ${form}`), labels: [{ name: "waiting" }] }))
  const w = await world(`timestamp-${run}`, rows, new Map())
  const seed = await w.poll(now)
  const before = await w.poll(Date.parse("2026-11-14T05:59:00Z"))
  const due = await w.poll(Date.parse("2026-11-14T06:00:00Z"))
  const after = await w.poll(Date.parse("2026-11-14T06:01:00Z"))
  return { forms, seed, before, due, after }
}

async function handoff(run, observer) {
  const timer = "Look again by: 2026-11-14T06:00Z"
  const cases = [
    { number: 7, custody: "active", prefix: "Waiting for" },
    { number: 8, custody: "released", prefix: "Blocked:" },
    { number: 9, custody: "none", prefix: "Waiting on" },
    { number: 10, custody: "none", prefix: "Blocked:", human: "Waiting for my approval. Do not start." },
    { number: 11, custody: "released", prefix: "Waiting for", human: "Stop: I am putting this work on hold." },
    { number: 12, custody: "none", prefix: "Waiting for", label: "blocked" },
    { number: 13, custody: "held", prefix: "Waiting for" },
    { number: 14, custody: "timer", prefix: "Waiting for" },
  ]
  const rows = cases.map(({ number }) => ({ ...row(number), labels: [{ name: "waiting" }] }))
  const notes = new Map(cases.map(({ number, custody, prefix, human }) => [number, [
    ...(["active", "released", "held"].includes(custody) ? [claim(number * 10, 0)] : []),
    ...(human ? [note(number * 10 + 1, human, 1)] : []),
    marked(number * 10 + 2, `${prefix} the optional check.\n${timer}`, 2),
    ...(custody === "released" ? [release(number * 10 + 3, 3)] : []),
  ]]))
  for (const item of rows) item.comments = notes.get(item.number).length
  const w = await world(`handoff-${run}-${observer}`, rows, notes, observer)
  const initial = await w.poll(now)
  for (const item of cases) {
    const issue = rows.find(candidate => candidate.number === item.number)
    const replies = notes.get(item.number)
    const original = replies.find(reply => reply.body.includes(timer))
    if (item.custody !== "timer") Object.assign(original, { body: original.body.replace(`\n${timer}`, ""), updated_at: time(4) })
    if (item.custody === "active") replies.push(release(item.number * 10 + 3, 5))
    replies.push(marked(item.number * 10 + 4, "Waiting on an optional check.\nThe ready part can start on another machine.", 5))
    Object.assign(issue, { comments: replies.length, updated_at: time(5), labels: item.label ? [{ name: item.label }] : [] })
  }
  const handoff = await w.poll(now + 60_000)
  const next = await w.poll(now + 120_000)
  const again = await w.poll(now + 180_000)
  return { cases, initial, handoff, next, again }
}

async function lateStop(run) {
  const item = { ...row(20), comments: 1 }
  const comment = marked(201, "Waiting for an optional check.\nThe ready part can start.", 2)
  const w = await world(`late-stop-${run}`, [item], new Map([[20, [comment]]]))
  const first = await w.poll(now, false)
  w.api.changedIssues = async () => ({ notModified: true })
  Object.assign(item, { updated_at: time(4), labels: [{ name: "on-hold" }] })
  const stopped = await w.poll(now + 60_000)
  return { first, stopped }
}

async function overlappingEdits(run) {
  const first = note(301, "Original report.", 1)
  first.created_at = time(0)
  const issue = { ...row(30), updated_at: time(1), comments: 1 }
  const w = await world(`overlapping-edits-${run}`, [issue], new Map([[30, [first]]]))
  const calls = []
  const initial = await w.poll(now)
  Object.assign(issue, { comments: 2, updated_at: time(3) })
  const corrected = { ...first, updated_at: time(2), body: "Corrected report." }
  const stop = marked(302, "Waiting for optional hardware.\nStop: I am putting this work on hold.", 3)
  w.api.comments = async (_repo, _number, since) => {
    calls.push(since)
    return since === time(1) ? [corrected] : [corrected, stop]
  }
  const changed = await w.poll(now + 60_000)
  return { initial, changed, commentReadSince: calls }
}

console.log(JSON.stringify({ kind: "identity", version, node: process.version, plugin_sha256: sha(plugin), lock_sha256: sha(path.join(install, "plugins/desk/mcp/package-lock.json")), network: "disabled", repeats: 3 }))
for (let run = 1; run <= 3; run++) {
  console.log(JSON.stringify({ kind: "timestamp", run, result: await timestamp(run) }))
  for (const observer of ["fixture-drain", "other-observer"]) {
    console.log(JSON.stringify({ kind: "handoff", run, observer, result: await handoff(run, observer) }))
  }
  console.log(JSON.stringify({ kind: "late-stop", run, result: await lateStop(run) }))
  console.log(JSON.stringify({ kind: "overlap", run, result: await overlappingEdits(run) }))
}

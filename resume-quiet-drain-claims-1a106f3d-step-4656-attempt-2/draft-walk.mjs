import assert from "node:assert/strict"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"

const root = process.cwd()
const plugin = path.join(root, "plugins", "desk")
const { version } = JSON.parse(readFileSync(path.join(plugin, ".claude-plugin", "plugin.json"), "utf8"))
assert.equal(version, process.env.RELEASE)
const { pollDrains, ackWake } = await import(pathToFileURL(path.join(plugin, "mcp", "src", "runtime", "drains.js")))
const repo = "example/observation-only"
const author = "38b6ba2c-1896-44ce-955c-3439e24680c3"
const drain = { repo, session: "dcf41298-36ff-468b-8b3c-af3eb3c0d61a", account: "observer" }
const date = minute => new Date(Date.UTC(2026, 11, 27, 1, minute))
const hold = key => `Look again by: 2026-12-27T18:00Z\nHold: ${key}`
const observer = { login: "observer", type: "User" }

async function world(name, body, primary = 7) {
  const dir = path.join(process.env.EVIDENCE, `draft-${name}-walk3`)
  mkdirSync(dir)
  console.log(JSON.stringify({ version, scenario: name, state: dir }))
  const paths = { config: path.join(dir, "config.json"), state: path.join(dir, "state.json") }
  const draft = { number: 12, title: "Synthetic draft", state: "open", draft: true, body,
    created_at: date(-10).toISOString(), updated_at: date(0).toISOString(), user: observer, labels: [] }
  const issue = { number: primary, title: "Synthetic issue", state: "open", body: "Synthetic issue body.",
    created_at: date(-20).toISOString(), updated_at: date(0).toISOString(), user: observer, labels: [], assignees: [], comments: 0 }
  const reads = new Set()
  let claims = {}, delta = { notModified: true }
  const api = {
    login: "observer",
    openIssues: async () => [issue],
    changedIssues: async () => delta,
    openPulls: async () => [draft],
    pull: async () => draft,
    comments: async () => [],
    issueEvents: async () => [],
    timeline: async () => [],
    get: async route => {
      assert.equal(route, `/repos/${repo}/issues/${primary}`)
      return { body: issue }
    },
    pullCommits: async () => [{ sha: "1".repeat(40), commit: { message: `Synthetic change\n\nSession: ${author}`,
      author: { date: date(-9).toISOString() }, committer: { date: date(-8).toISOString() } } }],
    issue: async (_repo, number) => {
      reads.add(number)
      return number === primary ? issue : { number, state: "closed" }
    },
    claimRefs: async () => ({ refs: Object.fromEntries(Object.keys(claims).map(number => [number, claims[number][0].id.slice(0, 12)])) }),
    keptClaims: async (_repo, numbers) => new Map(numbers.map(number => [number,
      { claims: claims[number] ?? [], ids: (claims[number] ?? []).map(claim => claim.id) }])),
    send: async () => assert.fail("synthetic API is read-only"),
  }
  const emit = (stage, data) => console.log(JSON.stringify({ version, scenario: name, stage, ...data }))
  const config = (...endedHolds) => writeFileSync(paths.config, JSON.stringify({ drains: [drain], endedHolds }))
  const poll = async minute => {
    reads.clear()
    const result = await pollDrains({ paths, connect: async () => api, now: +date(minute), ackCommand: ["node", "synthetic-ack"] })
    emit(`poll-${minute}`, { issueReads: [...reads], wakes: result.wakes.map(({ id, session, message }) => ({ id, session, message })), status: result.status, errors: result.errors })
    return result.wakes.filter(wake => wake.id.startsWith("draft-"))
  }
  const ack = (offer, minute, error) => {
    const result = ackWake({ paths, repo, session: offer.session, wake: offer.id, error, now: +date(minute) })
    emit(`ack-${minute}`, { id: offer.id, error, ...result })
  }
  config()
  await poll(1)
  return {
    config, poll, ack, issue, draft, api,
    setClaims(number, note) {
      claims = { [number]: [{ id: "c".repeat(40), order: 0, body: `Claimed by worker-1\n${note}\n<!-- ouro-claim: worker-1 -->`,
        created_at: date(-12).toISOString(), updated_at: date(-12).toISOString(), user: observer, author_association: "OWNER" }] }
    },
    issueChanged(minute, body, labels) {
      Object.assign(issue, { body, labels, updated_at: date(minute).toISOString() })
      delta = { issues: [issue] }
    },
  }
}

for (const number of [7, 12]) {
  const w = await world(`git-only-${number}`, "Fixes #7")
  w.setClaims(number, hold("h7:synthetic"))
  await w.poll(8)
  w.config("h7:synthetic")
  const [offer] = await w.poll(15)
  if (offer) w.ack(offer, 16)
  await w.poll(80)
}

for (const [name, body] of [
  ["aside", "Fixes:\n- #1 (see #7)"],
  ["passing", "Fixes the bug\n- seen in #7"],
  ["genuine", "Fixes:\n- #1\n- #7"],
]) {
  const w = await world(name, `${body}\n\n${hold("h12:build")}`)
  w.issueChanged(8, hold("h7:separate"), [])
  w.config("h12:build")
  const [offer] = await w.poll(15)
  if (offer) w.ack(offer, 16)
  await w.poll(80)
}

{
  const w = await world("uncertain", `Fixes #7\n\n${hold("h12:build")}`)
  w.config("h12:build")
  const [first] = await w.poll(15)
  if (first) {
    w.ack(first, 16, "held: this issue batch was already claimed")
    await w.poll(32)
    w.ack(first, 33, "not delivered")
    const [retry] = await w.poll(45)
    w.ack(first, 46, "not delivered")
    if (retry) w.ack(retry, 47)
    await w.poll(80)
  }
}

for (const reapply of [false, true]) {
  const w = await world(reapply ? "label-reapplied" : "label-continuous", `Fixes #7\n\n${hold("h12:build")}`)
  const label = [{ name: "waiting" }]
  w.issueChanged(8, hold("h7:explains-label"), label)
  w.config("h7:explains-label")
  await w.poll(10)
  w.issueChanged(20, "Hold note removed.", reapply ? [] : label)
  await w.poll(21)
  if (reapply) {
    w.issueChanged(25, "Hold note removed.", label)
    await w.poll(26)
  }
  w.config("h7:explains-label", "h12:build")
  const [offer] = await w.poll(35)
  if (offer) w.ack(offer, 36)
  await w.poll(100)
}

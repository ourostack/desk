// A draft pull request whose last hold ended: who is offered the saved branch, and what stops the offer. GitHub is a fake that
// can only be read, and every state and config file lives under a temporary root.
import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { mkTempRoot } from "../_temp_roots.js"
import { ackWake, connectGithub, pollDrains, readDrainStates } from "../../../../../plugins/desk/mcp/src/runtime/drains.js"

const REPO = "acme/widgets"
const DRAIN = { repo: REPO, session: "58fbd57e-e371-4169-b013-2f413ab4a046", account: "maintainer" }
const AUTHOR = "0a1b2c3d-1111-4222-8333-444455556666"
const at = time => Date.parse(`2026-12-27T${time}:00Z`)
const iso = time => `2026-12-27T${time}:00Z`
const wait = (key, hour = "17") => `Look again by: 2026-12-27T${hour}:00Z\nHold: ${key}`
const by = (login, body, time, id = 1) => ({ id, body, created_at: iso(time), updated_at: iso(time), user: { login }, author_association: "OWNER" })
const claim = (name, time, id) => by("maintainer", `Claimed by \`${name}\`.\n<!-- ouro-claim: ${name} -->`, time, id)
const commit = (session, time) => ({ sha: "a".repeat(40), commit: { message: `Work\n\n${session ? `Session: ${session}` : "No trailer"}`, committer: { date: iso(time) } } })

// One drain and one draft under two independent holds, on a repository whose listing says nothing changed unless a test says so.
async function heldDraft({ drain = DRAIN, draft = {}, comments } = {}) {
  const dir = await mkTempRoot("desk-held-drafts-")
  const paths = { config: path.join(dir, "config.json"), state: path.join(dir, "state.json") }
  const w = {
    paths, delta: null, reads: 0,
    draft: { number: 12, title: "Widget", state: "open", draft: true, created_at: iso("00:30"), updated_at: iso("01:00"), user: { login: "maintainer", type: "User" }, body: `Fixes #7\n\n${wait("h7:build")}`, ...draft },
    comments: { 12: comments ?? [by("maintainer", wait("h8:review", "18"), "01:00")], 7: [] },
    issue: { number: 7, state: "open", body: "The widget sticks." },
    commits: [commit(AUTHOR, "00:20"), commit(null, "00:25")],
  }
  w.api = {
    login: "maintainer",
    openIssues: async () => [],
    changedIssues: async () => w.delta ?? { notModified: true },
    openPulls: async () => w.draft.state === "open" ? [w.draft] : [],
    pull: async () => { w.reads += 1; return w.draft },
    comments: async (_repo, n) => { w.reads += 1; if (w.fail) throw new Error("GitHub answered HTTP 502"); return w.comments[n] },
    pullCommits: async () => w.commits,
    issue: async () => w.issue,
    send: async () => assert.fail("the poll wrote to GitHub"),
  }
  w.config = (endedHolds, change = {}) => writeFileSync(paths.config, JSON.stringify({ drains: [{ ...drain, ...change }], ...(endedHolds && { endedHolds }) }))
  w.end = (...holds) => w.config(holds)
  w.poll = async (time, connect = async () => w.api) => pollDrains({ paths, connect, now: at(time), ackCommand: ["node", "drains.js"] })
  w.offers = async time => (await w.poll(time)).wakes.map(({ session }) => session)
  w.ack = (wake, time, error) => ackWake({ paths, repo: REPO, wake: wake.id, session: wake.session, error, now: at(time) })
  w.changed = time => { w.draft = { ...w.draft, updated_at: iso(time) }; w.delta = { issues: [{ ...w.draft, pull_request: {} }] } }
  w.say = (time, ...added) => { w.comments[12] = [...w.comments[12], ...added]; w.changed(time) }
  w.state = () => readDrainStates(paths.state)[REPO]
  w.config()
  await w.poll("02:00")
  return w
}

test("offers a draft to its author once, only when its last hold has ended, on a listing that says nothing changed", async () => {
  const w = await heldDraft()
  w.end("h7:build")
  assert.deepEqual(await w.offers("02:05"), [], "one hold still stands")
  w.end("h7:build", "h8:review")
  const { wakes, errors } = await w.poll("02:10")
  assert.deepEqual([errors, wakes.length], [[], 1])
  const [wake] = wakes
  assert.equal(wake.session, AUTHOR)
  assert.equal(wake.fallback, undefined)
  assert.match(wake.id, /^draft-[0-9a-f]{16}$/u)
  assert.equal(wake.occurrence, wake.id)
  assert.ok(wake.message.startsWith(wake.replaces))
  assert.match(wake.message, /https:\/\/github\.com\/acme\/widgets\/pull\/12.*h7:build, h8:review.*don't mark the draft ready or merge it/su)
  assert.equal(w.ack(wake, "02:11").changed, true)
  for (const time of ["02:15", "02:40", "04:00"]) assert.deepEqual(await w.offers(time), [])
})

test("reads no pull requests while no hold has ended, or for a shared pickup", async () => {
  const w = await heldDraft()
  w.api.openPulls = async () => assert.fail("listed pull requests")
  assert.deepEqual((await w.poll("02:05")).errors, [])
  assert.equal(w.reads, 0)
})

test("two observers and a restart make one offer, and a replayed receipt changes nothing", async () => {
  const w = await heldDraft()
  w.end("h7:build", "h8:review")
  let release
  const gate = new Promise(resolve => { release = resolve })
  const slow = w.poll("02:10", async () => { await gate; return w.api })
  const first = await w.poll("02:10")
  release()
  const wakes = [...first.wakes, ...(await slow).wakes]
  assert.equal(wakes.length, 1)
  assert.deepEqual(await w.offers("02:12"), [], "a printed offer waits for its receipt")
  const again = await w.poll("02:21")
  assert.deepEqual(again.wakes, wakes, "a lost receipt repeats the very same offer")
  assert.equal(w.ack(wakes[0], "02:22").changed, true)
  assert.equal(w.ack(wakes[0], "02:23").changed, false)
  assert.deepEqual(await w.offers("02:40"), [])
})

test("an author who is gone passes the draft to one successor, whose own refusal starts the drain's recovery", async () => {
  const w = await heldDraft()
  w.end("h7:build", "h8:review")
  const [offer] = (await w.poll("02:10")).wakes
  w.ack(offer, "02:11", "session archived")
  assert.equal(w.state().targetGone, undefined, "the author isn't the drain")
  const [next] = (await w.poll("02:15")).wakes
  assert.equal(next.session, DRAIN.session)
  assert.notEqual(next.id, offer.id)
  assert.match(next.message, /author can't be reached or can't continue/u)
  w.ack(next, "02:16", "session archived")
  assert.equal(w.state().targetGone.session, DRAIN.session)
  const states = readDrainStates(w.paths.state)
  delete states[REPO].targetGone
  writeFileSync(w.paths.state, JSON.stringify(states))
  const [last] = (await w.poll("02:20")).wakes
  assert.equal(last.id, next.id)
  w.ack(last, "02:21")
  assert.deepEqual(await w.offers("02:30"), [])
})

test("an author the app won't resume keeps the offer until it has refused three times over a quarter of an hour", async () => {
  const w = await heldDraft()
  w.end("h7:build", "h8:review")
  for (const [poll, ack] of [["02:10", "02:11"], ["02:15", "02:16"], ["02:29", "02:30"]]) {
    const [wake] = (await w.poll(poll)).wakes
    assert.equal(wake.session, AUTHOR)
    w.ack(wake, ack, "delivery unknown (history_preserved)")
  }
  assert.deepEqual(await w.offers("02:35"), [DRAIN.session])
})

test("a send that failed for another reason goes back to the author at the next poll", async () => {
  const w = await heldDraft()
  w.end("h7:build", "h8:review")
  const [wake] = (await w.poll("02:10")).wakes
  w.ack(wake, "02:11", "the app is busy")
  const again = await w.poll("02:12")
  assert.deepEqual(again.wakes, [wake])
  assert.match(again.status.join("\n"), /draft offers waiting: #12 to its author \(not delivered: the app is busy\)/u)
})

test("an author who says they can't continue passes the draft on once", async () => {
  const w = await heldDraft()
  w.end("h7:build", "h8:review")
  const [wake] = (await w.poll("02:10")).wakes
  w.ack(wake, "02:11")
  w.say("02:20", by("someone", "Can't continue: not mine", "02:20", 5), by("maintainer", "> Can't continue: quoted", "02:20", 6))
  assert.deepEqual(await w.offers("02:21"), [])
  // The author did what the offer asked and took the ended pairs off.
  w.draft.body = "Fixes #7"
  w.comments[12] = []
  w.say("02:30", by("maintainer", "Pushed what I have.\nCan't continue: no Windows machine", "02:30", 7))
  const [next] = (await w.poll("02:31")).wakes
  assert.equal(next.session, DRAIN.session)
  w.ack(next, "02:32")
  w.say("02:40", by("maintainer", "Can't continue: nor can I", "02:40", 8))
  assert.deepEqual(await w.offers("02:41"), [])
})

test("the successor waits while somebody else holds a live claim, and not once it lapses", async () => {
  const w = await heldDraft()
  w.commits = [commit(null, "00:20")]
  w.comments[7] = [claim("worker-9", "00:10", 3), claim("worker-9", "01:30", 4)]
  w.end("h7:build", "h8:review")
  assert.deepEqual(await w.offers("02:10"), [])
  const reads = w.reads
  assert.deepEqual(await w.offers("02:12"), [])
  assert.equal(w.reads, reads, "a blocked draft isn't read again at every poll")
  assert.deepEqual(await w.offers("03:31"), [DRAIN.session])
})

test("the author's own claim doesn't stop the offer; one made since the draft opened does, unless it is the drain's", async () => {
  const own = await heldDraft()
  own.comments[7] = [claim("worker-1", "00:10", 3), claim("worker-1", "01:50", 4)]
  own.end("h7:build", "h8:review")
  assert.deepEqual(await own.offers("02:10"), [AUTHOR])
  const taken = await heldDraft()
  taken.comments[7] = [claim("worker-9", "01:50", 3)]
  taken.end("h7:build", "h8:review")
  assert.deepEqual(await taken.offers("02:10"), [])
  const drains = await heldDraft({ drain: { ...DRAIN, claimAs: "widget-drain" } })
  drains.comments[7] = [claim("widget-drain", "01:50", 3)]
  drains.end("h7:build", "h8:review")
  assert.deepEqual(await drains.offers("02:10"), [AUTHOR])
})

for (const [name, change] of [
  ["a new hold", w => w.say("02:12", by("maintainer", wait("h9:sign", "19"), "02:12", 9))],
  ["a hold on the issue it fixes", w => { w.issue.body = wait("h9:sign", "19") }],
  ["a claim by someone else", w => { w.comments[7] = [claim("worker-9", "02:12", 9)] }],
  ["closing", w => { w.draft.state = "closed"; w.changed("02:12") }],
  ["being marked ready", w => { w.draft.draft = false; w.changed("02:12") }],
  ["a wait with no hold part", w => w.say("02:12", by("maintainer", "Look again by: 2026-12-27T20:00Z\nWaiting on an answer.", "02:12", 9))],
  ["a hold line Desk can't read", w => w.say("02:12", by("maintainer", wait("somebody's hold"), "02:12", 9))],
]) {
  test(`${name} before delivery withdraws the offer, even one the listing hasn't shown yet`, async () => {
    for (const listed of [true, false]) {
      const w = await heldDraft()
      w.end("h7:build", "h8:review")
      const [wake] = (await w.poll("02:10")).wakes
      w.ack(wake, "02:11", "the app is busy")
      change(w)
      if (!listed) w.delta = null
      const { wakes, status } = await w.poll("02:13")
      assert.deepEqual(wakes, [])
      assert.doesNotMatch(status.join("\n"), /draft offers waiting/u)
    }
  })
}

test("a receipt that arrives after the offer was withdrawn still counts, so the same hold is never offered twice", async () => {
  const w = await heldDraft()
  w.end("h7:build", "h8:review")
  const [wake] = (await w.poll("02:10")).wakes
  w.say("02:12", by("maintainer", wait("h9:sign", "19"), "02:12", 9))
  assert.deepEqual(await w.offers("02:21"), [])
  assert.equal(w.ack(wake, "02:22").changed, true)
  w.end("h7:build", "h8:review", "h9:sign")
  const [next] = (await w.poll("02:35")).wakes
  assert.match(next.message, /\(h9:sign\)/u)
})

test("a config that changes while the poll runs stops the offer", async () => {
  const w = await heldDraft()
  w.end("h7:build", "h8:review")
  const issue = w.api.issue
  w.api.issue = async () => { w.end("h7:build"); return issue() }
  assert.deepEqual(await w.offers("02:10"), [])
})

test("a config that can't be read at the end of the poll leaves the offer to the next one", async () => {
  const w = await heldDraft()
  w.end("h7:build", "h8:review")
  const issue = w.api.issue
  w.api.issue = async () => { writeFileSync(w.paths.config, "{"); return issue() }
  const { state } = w
  await w.poll("02:10").catch(() => {})
  w.api.issue = issue
  w.end("h7:build", "h8:review")
  assert.equal(state().lastError, undefined)
  assert.deepEqual(await w.offers("02:15"), [AUTHOR])
})

test("leaves a teammate's draft and an ended pull request alone, and offers a bot's draft with no author session to the drain", async () => {
  for (const [draft, expected] of [
    [{ user: { login: "teammate", type: "User" } }, []],
    [{ draft: false }, []],
    [{ user: { login: "helper[bot]", type: "Bot" } }, [DRAIN.session]],
  ]) {
    const w = await heldDraft({ draft })
    w.commits = [commit(null, "00:20")]
    w.end("h7:build", "h8:review")
    assert.deepEqual(await w.offers("02:10"), expected)
  }
})

test("a draft that couldn't be read is retried, and the failure shows without stopping the rest of the poll", async () => {
  const w = await heldDraft()
  w.end("h7:build", "h8:review")
  w.fail = true
  const failed = await w.poll("02:10")
  assert.deepEqual([failed.wakes, failed.errors.map(({ error }) => error)], [[], ["Read draft #12 at the next poll: GitHub answered HTTP 502"]])
  w.fail = false
  assert.deepEqual(await w.offers("02:12"), [AUTHOR])
})

test("a failed list of pull requests is read again rather than waiting an hour", async () => {
  const w = await heldDraft()
  const list = w.api.openPulls
  w.end("h7:build", "h8:review")
  w.api.openPulls = async () => { throw Object.assign(new Error("GitHub answered HTTP 502"), { code: "drains_github_server_error" }) }
  assert.deepEqual((await w.poll("02:10")).errors, [{ repo: REPO, error: "GitHub answered HTTP 502", code: "drains_github_server_error" }])
  w.api.openPulls = list
  assert.deepEqual(await w.offers("02:12"), [AUTHOR])
})

test("the client reads open pull requests, a pull request's newest commits and one issue", async () => {
  const urls = []
  const fetchImpl = async url => {
    urls.push(url.replace("https://api.github.com/repos/o/r", ""))
    const paged = url.includes("/commits") && url.endsWith("page=1")
    return new Response(JSON.stringify(url.includes("/issues/") ? { number: 7 } : [commit(url.endsWith("page=2") ? AUTHOR : null, "00:20")]),
      { headers: paged ? { link: '<https://api.github.com/x?page=2>; rel="next", <https://api.github.com/x?page=3>; rel="last"' } : {} })
  }
  const api = await connectGithub("maintainer", { spawn: () => ({ status: 0, stdout: "token\n" }), fetchImpl, env: {}, login: "maintainer" })
  await api.openPulls("o/r")
  const commits = await api.pullCommits("o/r", 12)
  assert.match(commits[0].commit.message, new RegExp(AUTHOR, "u"))
  assert.deepEqual(await api.issue("o/r", 7), { number: 7 })
  assert.deepEqual(urls, [
    "/pulls?state=open&sort=updated&direction=desc&per_page=100&page=1",
    "/pulls/12/commits?per_page=100&page=1", "/pulls/12/commits?per_page=100&page=3", "/pulls/12/commits?per_page=100&page=2",
    "/issues/7",
  ])
})

// A draft pull request whose last hold ended: who is offered the saved branch, and what stops the offer. GitHub is a fake that
// can only be read, and every state and config file lives under a temporary root.
import assert from "node:assert/strict"
import { mkdirSync, utimesSync, writeFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { mkTempRoot } from "../_temp_roots.js"
import { ackWake, connectGithub, drainsHome, pollDrain, pollDrains, readDrainStates, recoverDrainTarget } from "../../../../../plugins/desk/mcp/src/runtime/drains.js"

const REPO = "acme/widgets"
const DRAIN = { repo: REPO, session: "58fbd57e-e371-4169-b013-2f413ab4a046", account: "maintainer" }
const AUTHOR = "0a1b2c3d-1111-4222-8333-444455556666"
const HELPER = "77777777-1111-4222-8333-444455556666"
const at = time => Date.parse(`2026-12-27T${time}:00Z`)
const iso = time => `2026-12-27T${time}:00Z`
const wait = (key, hour = "17") => `Look again by: 2026-12-27T${hour}:00Z\nHold: ${key}`
const by = (login, body, time, id = 1) => ({ id, body, created_at: iso(time), updated_at: iso(time), user: { login }, author_association: "OWNER" })
const claim = (name, time, id) => by("maintainer", `Claimed by \`${name}\`.\n<!-- ouro-claim: ${name} -->`, time, id)
// `pushed` is later than `time` after a rebase, which keeps the time a commit was first written.
const commit = (session, time, pushed = time) => ({ sha: "a".repeat(40), commit: { message: `Work\n\n${session ? `Session: ${session}` : "No trailer"}`, author: { date: iso(time) }, committer: { date: iso(pushed) } } })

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
    claimRefs: async () => ({ refs: {} }),
    keptClaims: async (_repo, numbers) => new Map(numbers.map(number => {
      const claims = w.kept?.[number] ?? []
      return [number, { claims, ids: w.withdrawn?.[number] ?? claims.map(claim => claim.id) }]
    })),
    issue: async () => w.issue,
    send: async () => assert.fail("the poll wrote to GitHub"),
  }
  // A withdrawal removes the note, not its commit. An empty history can't prove a withdrawal.
  w.withdraw = number => {
    w.withdrawn = { [number]: [...w.kept[number].map(claim => claim.id), "f".repeat(40)] }
    w.kept[number] = []
  }
  w.config = (endedHolds, change = {}) => writeFileSync(paths.config, JSON.stringify({ drains: [{ ...drain, ...change }], ...(endedHolds && { endedHolds }) }))
  w.end = (...holds) => w.config(holds)
  w.poll = async (time, connect = async () => w.api) => pollDrains({ paths, connect, now: at(time), ackCommand: ["node", "drains.js"] })
  w.offers = async time => (await w.poll(time)).wakes.map(({ session }) => session)
  w.ack = (wake, time, error) => ackWake({ paths, repo: REPO, wake: wake.id, session: wake.session, error, now: at(time) })
  w.changed = time => { w.draft = { ...w.draft, updated_at: iso(time) }; w.delta = { issues: [{ ...w.draft, pull_request: {} }] } }
  // The issue as the listing shows it, so the drain gets its own review when the issue's hold ends.
  w.heldIssue = async (body, time = "02:05", labels = []) => {
    w.issue = { number: 7, title: "Sticky widget", state: "open", body, created_at: iso("00:01"), updated_at: iso(time), user: { login: "maintainer" }, comments: 0, labels, assignees: [] }
    w.delta = { issues: [w.issue] }
    const { wakes } = await w.poll(time)
    w.delta = null
    for (const wake of wakes) w.ack(wake, time)
  }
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
  assert.match(next.message, /author's session can't be reached/u)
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

test("the merge keeper's merge into the branch doesn't keep somebody else's claim", async () => {
  const keeper = "ouro-merge-keeper[bot]"
  for (const [author, name, committer, offered] of [
    [undefined, keeper, "GitHub", [DRAIN.session]],
    [{ login: keeper }, "Merge keeper", "GitHub", [DRAIN.session]],
    [undefined, keeper, "A worker", []],
  ]) {
    const w = await heldDraft()
    const merge = { ...commit(null, "03:20"), author }
    merge.commit.author.name = name
    merge.commit.committer.name = committer
    w.commits = [commit(null, "00:20"), merge]
    w.comments[7] = [claim("worker-9", "00:10", 3), claim("worker-9", "01:30", 4)]
    w.end("h7:build", "h8:review")
    assert.deepEqual(await w.offers("03:31"), offered, `${name}, committed by ${committer}`)
  }
})

test("a claim that stood when the author began doesn't stop the offer, and any other does", async () => {
  const own = await heldDraft()
  own.comments[7] = [claim("worker-1", "00:10", 3), claim("worker-1", "01:50", 4)]
  own.end("h7:build", "h8:review")
  assert.deepEqual(await own.offers("02:10"), [AUTHOR])
  const taken = await heldDraft()
  taken.comments[7] = [claim("worker-9", "00:25", 3), claim("worker-9", "01:50", 4)]
  taken.end("h7:build", "h8:review")
  assert.deepEqual(await taken.offers("02:10"), [])
  const drains = await heldDraft({ drain: { ...DRAIN, claimAs: "widget-drain" } })
  drains.comments[7] = [claim("widget-drain", "01:50", 3)]
  drains.end("h7:build", "h8:review")
  assert.deepEqual(await drains.offers("02:10"), [], "the drain may have given the work to another worker")
  drains.commits = [commit(AUTHOR, "01:55")]
  assert.deepEqual(await drains.offers("02:21"), [AUTHOR])
})

for (const [name, change] of [
  ["a new hold", w => w.say("02:12", by("maintainer", wait("h9:sign", "19"), "02:12", 9))],
  ["a hold on the issue it fixes", w => { w.issue.body = wait("h9:sign", "19") }],
  ["a claim by someone else", w => { w.comments[7] = [claim("worker-9", "02:12", 9)] }],
  ["closing", w => { w.draft.state = "closed"; w.changed("02:12") }],
  ["being marked ready", w => { w.draft.draft = false; w.changed("02:12") }],
  ["a wait with no hold part", w => w.say("02:12", by("maintainer", "Look again by: 2026-12-27T20:00Z\nWaiting on an answer.", "02:12", 9))],
  ["a claim on the draft itself", w => w.say("02:12", claim("worker-9", "02:12", 9))],
  ["a wait whose time has passed", w => w.say("02:12", by("maintainer", "Look again by: 2026-12-27T01:00Z\nWaiting on an answer.", "02:12", 9))],
  ["a hold line with no time", w => w.say("02:12", by("maintainer", "Look again by: 2026-12-27T01:00Z\n\nHold: h9:sign", "02:12", 9))],
  ["a needs-a-person label", w => { w.draft.labels = [{ name: "drain: needs ari" }]; w.changed("02:12") }],
  ["a blocked label on its issue", w => { w.issue.labels = [{ name: "drain: blocked" }] }],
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
  for (const left of [["h7:build"], undefined]) {
    const w = await heldDraft()
    w.end("h7:build", "h8:review")
    const issue = w.api.issue
    w.api.issue = async () => { w.config(left); return issue() }
    assert.deepEqual(await w.offers("02:10"), [])
  }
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
  assert.match(commits[1].commit.message, new RegExp(AUTHOR, "u"))
  assert.deepEqual(await api.issue("o/r", 7), { number: 7 })
  assert.deepEqual(urls, [
    "/pulls?state=open&sort=updated&direction=desc&per_page=100&page=1",
    "/pulls/12/commits?per_page=100&page=1", "/pulls/12/commits?per_page=100&page=2",
    "/issues/7",
  ])
})

test("a wait that isn't a hold part stops the offer without using it up", async () => {
  const w = await heldDraft()
  w.issue.labels = [{ name: "on-hold" }]
  w.end("h7:build", "h8:review")
  assert.deepEqual(await w.offers("02:10"), [])
  w.issue.labels = []
  assert.deepEqual(await w.offers("02:21"), [AUTHOR])
})

test("an author who can't continue before the receipt arrives still passes the draft on, once", async () => {
  for (const receipt of ["none", "late", "after the successor's offer"]) {
    const w = await heldDraft()
    w.end("h7:build", "h8:review")
    const [wake] = (await w.poll("02:10")).wakes
    w.say("02:12", by("maintainer", "Can't continue: no Windows machine", "02:12", 7))
    if (receipt === "late") w.ack(wake, "02:13")
    const [next] = (await w.poll("02:14")).wakes
    assert.equal(next?.session, DRAIN.session, receipt)
    assert.match(next.message, /author says they can't continue/u)
    if (receipt.startsWith("after")) w.ack(wake, "02:15")
    assert.deepEqual(await w.offers("02:16"), [], receipt)
    w.ack(next, "02:17")
    for (const time of ["02:30", "03:30"]) assert.deepEqual(await w.offers(time), [], receipt)
  }
})

test("while the author goes first, the issue's own hold review doesn't offer the drain the same work", async () => {
  const w = await heldDraft()
  await w.heldIssue(wait("h7:build"))
  w.end("h7:build", "h8:review")
  const { wakes } = await w.poll("02:10")
  const review = wakes.find(wake => wake.session === DRAIN.session)
  assert.ok(wakes.some(wake => wake.session === AUTHOR))
  assert.match(review.message, /Draft #12 already has the work for #7\..*don't continue that work or start a worker/u)
})

test("finds every issue the draft says it is for, however it is written, and no passing mention", async () => {
  for (const body of ["Addresses #7", "**Issue:** #7", "Part of #1 and #7", "Fixes [#7](https://github.com/acme/widgets/issues/7)", "Fixes #1, #2, #3 & #7", "For https://github.com/acme/widgets/issues/7",
    "Fixes:\n- #7", "## Fixes\r\n\r\n* [ ] #1\r\n* the widget, #7", "Fixes [the sticky widget](https://github.com/acme/widgets/issues/7)", "Fixes <https://github.com/acme/widgets/issues/7>", "Implements #7", "Fixes GH-7", "This is for #7",
    "Fixes issue #7", "Closes the bug #7.", "Contributes to #7", "Tracking issue: #7", "Fixes #1 (part) and #7",
    "Fixes issues:\n- #7", "Fixes the following issues:\n- #7", "Fixes #1, issue #7", "Fixes #1 (see #2) and #7", "Fixes:\n- #1 (see #2) and #7",
    "Fixes:\n- #1; #7", "Fixes:\n- #1 #7"]) {
    const w = await heldDraft({ draft: { body: `${body}\n\n${wait("h7:build")}` } })
    w.issue.body = wait("h9:sign")
    const { issue } = w
    w.api.issue = async (_repo, number) => number === 7 ? issue : { number, state: "closed" }
    w.end("h7:build", "h8:review")
    assert.deepEqual(await w.offers("02:10"), [], body)
  }
  for (const body of ["See #7 and fixes other/place#7.", "Unlike issue #7, this is small.", "Waiting for #7 to land first.", "Fixes a race (seen in #7).", "Fixes #2 (see #7) and #3", "Thanks to Sam for #7.", "Fixes [the docs](https://example.com/7).",
    "Fixes:\n- #1 (see #7)", "Fixes the bug\n- seen in #7", "Fixes:\n- #1\n- seen in #7\n- issue #2"]) {
    const w = await heldDraft({ draft: { body: `${body}\n\n${wait("h7:build")}` } })
    w.api.issue = async (_repo, number) => number === 7 ? assert.fail("read an issue the draft isn't for") : { number, state: "closed" }
    w.end("h7:build", "h8:review")
    assert.deepEqual(await w.offers("02:10"), [AUTHOR], body)
  }
})

test("an upgrade rechecks unchanged drafts with old issue lists and label decisions", async () => {
  for (const [body, issues, other, expected] of [
    [`Fixes:\n- #1 (see #7)\n${wait("h7:build")}`, [1, 7], false, [AUTHOR]],
    [`Fixes the bug\n- seen in #7\n${wait("h7:build")}`, [7], false, [AUTHOR]],
    ["", [], true, [AUTHOR]],
    ["Fixes #1", [1], true, []],
  ]) {
    const w = await heldDraft({ draft: { body, labels: other ? [{ name: "waiting" }] : [] }, comments: [] })
    const states = readDrainStates(w.paths.state)
    states[REPO].drafts = { syncedAt: at("02:05"), seen: { 12: {
      updatedAt: w.draft.updated_at, offered: [], unread: false, labels: { 12: [] },
      issues, waits: { holds: other ? [] : ["h7:build"], other }, ...(other && body && { owed: ["h7:build"] }),
    } } }
    writeFileSync(w.paths.state, JSON.stringify(states))
    w.api.issue = async (_repo, n) => n === 7 ? { ...w.issue, body: wait("h9:sign") } : { state: "closed" }
    if (!body) {
      const id = "a".repeat(40)
      w.api.claimRefs = async () => ({ refs: { 12: id.slice(0, 12) } })
      w.kept = { 12: [by("maintainer", wait("h7:build"), "00:10", id)] }
    }
    w.end("h7:build")
    assert.deepEqual(await w.offers("03:10"), expected, body)
  }
})

test("an offer the runner says it already had isn't sent again, and status says who to ask", async () => {
  const w = await heldDraft()
  w.end("h7:build", "h8:review")
  const [wake] = (await w.poll("02:10")).wakes
  w.ack(wake, "02:11", "held: this issue batch was already claimed")
  const later = await w.poll("02:30")
  assert.deepEqual(later.wakes, [])
  assert.match(later.status.join("\n"), /draft offers unconfirmed: #12 to its author \(ask session 0a1b2c3d/u)
  assert.equal(w.ack(wake, "02:31").changed, true)
  assert.doesNotMatch((await w.poll("02:32")).status.join("\n"), /unconfirmed/u)
})

test("only confirmed non-delivery to the exact session reopens an uncertain draft offer, after fresh checks", async () => {
  for (const session of [AUTHOR, DRAIN.session]) {
    const w = await heldDraft()
    if (session === DRAIN.session) w.commits = [commit(null, "00:20")]
    w.end("h7:build", "h8:review")
    const [wake] = (await w.poll("02:10")).wakes
    assert.equal(wake.session, session)
    w.ack(wake, "02:11", "held: this issue batch was already claimed")
    for (const other of [undefined, HELPER]) {
      assert.equal(w.ack({ ...wake, session: other }, "02:12", "not delivered").changed, false)
      assert.equal(w.ack({ ...wake, session: other }, "02:13").changed, false)
    }
    assert.equal(w.ack(wake, "02:14", "session archived").changed, false)
    const later = await w.poll("02:30")
    assert.deepEqual(later.wakes, [])
    assert.ok(later.status.join("\n").includes(wake.id))
    assert.match(later.status.join("\n"), /--error "not delivered"/u)
    w.draft.body = "Fixes #7"
    w.comments[12] = []
    w.changed("02:31")
    w.comments[7] = [claim("worker-9", "02:31", 6)]
    assert.equal(w.ack(wake, "02:32", "not delivered").changed, true)
    assert.equal(w.ack(wake, "02:32", "not delivered").changed, false)
    assert.equal(w.ack(wake, "02:32", "session archived").changed, false)
    assert.deepEqual(await w.offers("02:33"), [], "another worker has it")
    w.comments[7] = []
    const { wakes: [retry, ...others] } = await w.poll("02:45")
    assert.deepEqual([retry.session, others], [session, []])
    assert.notEqual(retry.id, wake.id)
    assert.ok(retry.message.includes(retry.id) && retry.done.includes(retry.id))
    w.ack(retry, "02:46", "held: this issue batch was already claimed")
    w.commits.push(commit(HELPER, "02:47"))
    assert.equal(w.ack(wake, "02:47").changed, false)
    assert.equal(w.ack(wake, "02:47", "not delivered").changed, false)
    assert.deepEqual(await w.offers("03:00"), [])
    assert.equal(w.ack(retry, "03:01").changed, true)
    assert.deepEqual(await w.offers("03:03"), [])
  }
})

test("only a decline that still stands on the final read settles the author's uncertain offer", async () => {
  for (const withdrawn of [true, false]) {
    const w = await heldDraft()
    await w.heldIssue(wait("h7:build"))
    w.end("h7:build", "h8:review")
    const [wake] = (await w.poll("02:10")).wakes.filter(wake => wake.session === AUTHOR)
    w.ack(wake, "02:11", "held: this issue batch was already claimed")
    const before = w.comments[12]
    w.say("02:20", by("maintainer", "Can't continue: no build machine", "02:20", 8))
    if (withdrawn) {
      const { comments } = w.api
      w.api.comments = async (repo, number) => {
        const read = await comments(repo, number)
        if (number === 12) {
          w.comments[12] = [...before, by("maintainer", wait("h9:sign"), "02:20", 9)]
          w.commits = [commit(HELPER, "02:20")]
        }
        return read
      }
      w.end("h7:build", "h8:review", "h9:sign")
    }
    const { wakes, status } = await w.poll("02:22")
    const offers = wakes.filter(wake => wake.id.startsWith("draft-"))
    const review = wakes.find(wake => wake.events)
    if (withdrawn) {
      assert.deepEqual(offers, [])
      assert.match(status.join("\n"), /draft offers unconfirmed/u)
      assert.match(review.message, /Don't start the work/u)
    } else {
      assert.deepEqual(offers.map(wake => wake.session), [DRAIN.session])
      assert.doesNotMatch(status.join("\n"), /draft offers unconfirmed/u)
      assert.match(review.message, /continue from the draft's branch/u)
      w.ack(offers[0], "02:23")
    }
    assert.ok(!(await w.poll("02:40")).wakes.some(wake => wake.id.startsWith("draft-")))
  }
})

test("a late delivery receipt cancels recovery before the next poll", async () => {
  const w = await heldDraft()
  w.end("h7:build", "h8:review")
  const [wake] = (await w.poll("02:10")).wakes
  w.ack(wake, "02:11", "held: this issue batch was already claimed")
  assert.equal(w.ack(wake, "02:12", "not delivered").changed, true)
  assert.equal(w.ack(wake, "02:13").changed, true)
  assert.deepEqual(await w.offers("02:30"), [])
})

test("a new hold ending and an author change cannot send an uncertain offer to another session", async () => {
  const w = await heldDraft()
  w.end("h7:build", "h8:review")
  const [wake] = (await w.poll("02:10")).wakes
  w.ack(wake, "02:11", "held: this issue batch was already claimed")
  w.commits.push(commit(HELPER, "02:20"))
  w.say("02:20", by("maintainer", wait("h9:sign"), "02:20", 7))
  w.end("h7:build", "h8:review", "h9:sign")
  assert.deepEqual(await w.offers("02:21"), [])
  w.ack(wake, "02:22")
  const [next] = (await w.poll("02:23")).wakes
  assert.equal(next.session, HELPER)
  assert.match(next.message, /\(h9:sign\)/u)
})

test("a draft that names an issue GitHub can't find, or too many, says what to fix", async () => {
  const w = await heldDraft()
  w.end("h7:build", "h8:review")
  const { issue } = w.api
  w.api.issue = async () => { throw Object.assign(new Error("HTTP 410"), { status: 410 }) }
  const gone = await w.poll("02:10")
  assert.deepEqual([gone.wakes, gone.errors], [[], []])
  assert.match(gone.status.join("\n"), /drafts not offered: #12 names #7, which GitHub can't find, so correct its description/u)
  w.api.issue = issue
  w.draft.body = `Fixes ${Array.from({ length: 11 }, (_, n) => `#${n + 20}`).join(", ")}`
  w.comments[12] = [by("maintainer", wait("h8:review"), "02:12")]
  w.changed("02:12")
  assert.match((await w.poll("02:14")).status.join("\n"), /#12 names 11 issues and Desk checks 10/u)
})

test("tells the successor why it was chosen", async () => {
  for (const [session, why] of [[null, /don't say which session/u], [DRAIN.session, /You worked on it last/u]]) {
    const w = await heldDraft()
    w.commits = [commit(session, "00:20")]
    w.end("h7:build", "h8:review")
    const [wake] = (await w.poll("02:10")).wakes
    assert.equal(wake.session, DRAIN.session)
    assert.match(wake.message, why)
  }
})

test("an offer leaves status when the runner stops listing ended holds, and its receipt still counts", async () => {
  const w = await heldDraft()
  w.end("h7:build", "h8:review")
  const [wake] = (await w.poll("02:10")).wakes
  w.config()
  assert.doesNotMatch((await w.poll("02:12")).status.join("\n"), /draft offers/u)
  assert.equal(w.ack(wake, "02:13").changed, true)
})

test("draft reads that never answer don't hold up the poll's issues", async () => {
  for (const name of ["openPulls", "pull", "pullCommits", "issue"]) {
    const w = await heldDraft()
    const states = readDrainStates(w.paths.state)
    const drain = { ...DRAIN, endedHolds: ["h7:build", "h8:review"] }
    const issue = { number: 9, title: "New", state: "open", body: "", created_at: iso("02:05"), updated_at: iso("02:05"), user: { login: "someone" }, comments: 0, labels: [], assignees: [] }
    w.delta = { issues: [issue] }
    const read = w.api[name]
    w.api[name] = () => new Promise(() => {})
    // Leaves the draft reads 2 seconds after the poll's own reserve.
    await pollDrain(drain, states, { connect: async () => w.api, now: at("02:10"), remaining: () => 12_000 })
    assert.deepEqual(states[REPO].pending.map(({ number }) => number), [9], name)
    assert.equal(states[REPO].lastErrorCode, "drains_drafts_timeout")
    w.api[name] = read
    w.delta = null
    writeFileSync(w.paths.state, JSON.stringify(states))
    w.end("h7:build", "h8:review")
    assert.ok((await w.offers("02:21")).includes(AUTHOR), name)
  }
})

const takeover = (name, from, time, id) => by("maintainer", `Taken over by ${name} from ${from}: it went quiet\n\n<!-- ouro-claim: ${name} -->`, time, id)

test("a claim somebody else took is never the author's, whatever is pushed after it, and status names it", async () => {
  for (const [name, claims, commits] of [
    ["the author pushes after a takeover", [claim("worker-1", "00:10", 3), takeover("worker-9", "worker-1", "01:30", 4)], [commit(AUTHOR, "00:20"), commit(AUTHOR, "01:35")]],
    ["a takeover the author never claimed before", [claim("worker-1", "00:22", 3), takeover("worker-9", "worker-1", "01:30", 4)], [commit(AUTHOR, "00:20"), commit(AUTHOR, "01:35")]],
    ["the new owner rebases the author's commits", [claim("worker-1", "00:10", 3), takeover("worker-9", "worker-1", "01:30", 4)], [commit(AUTHOR, "00:20", "01:35")]],
  ]) {
    const w = await heldDraft()
    w.comments[7] = claims
    w.commits = commits
    w.end("h7:build", "h8:review")
    const { wakes, status } = await w.poll("02:10")
    assert.deepEqual(wakes, [], name)
    assert.match(status.join("\n"), /drafts not offered: #12 waits for worker-9 to release its claim on #7/u)
    w.comments[7].push(by("maintainer", "Released by worker-9.\n\n<!-- ouro-claim-release: worker-9 -->", "02:15", 5))
    const next = await w.poll("02:21")
    assert.deepEqual(next.wakes.map(({ session }) => session), [AUTHOR], name)
    assert.doesNotMatch(next.status.join("\n"), /not offered/u)
  }
})

test("the author's claim stays theirs on every item, through renewals and after they take the work back", async () => {
  for (const claims of [
    [claim("worker-1", "00:10", 3), claim("worker-1", "01:00", 4), claim("worker-1", "01:50", 5)],
    [claim("worker-1", "00:10", 3), takeover("worker-9", "worker-1", "01:00", 4), takeover("worker-1", "worker-9", "01:50", 5)],
  ]) {
    const w = await heldDraft()
    w.comments[7] = claims
    w.comments[12].push(claim("worker-1", "01:55", 6))
    w.end("h7:build", "h8:review")
    assert.deepEqual(await w.offers("02:10"), [AUTHOR])
  }
})

test("when nothing shows whose a claim is, the draft waits for it, and the drain isn't told that somebody else is asked first", async () => {
  for (const [session, claimAs, expected] of [[AUTHOR, undefined, null], [DRAIN.session, undefined, null], [DRAIN.session, "other-name", null], [DRAIN.session, "widget-drain", DRAIN.session]]) {
    const w = await heldDraft({ drain: { ...DRAIN, ...(claimAs && { claimAs }) } })
    w.commits = [commit(session, "00:20")]
    w.comments[7] = [claim("widget-drain", "01:00", 3), claim("widget-drain", "02:00", 4)]
    await w.heldIssue(wait("h7:build"))
    w.end("h7:build", "h8:review")
    const { wakes, status } = await w.poll("02:10")
    const offers = wakes.filter(({ id }) => id.startsWith("draft-"))
    assert.deepEqual(offers.map(offer => offer.session), expected ? [expected] : [])
    if (expected) continue
    assert.match(status.join("\n"), /#12 waits for widget-drain to release its claim on #7/u)
    const review = wakes.find(({ message }) => message.includes("Draft #12"))
    if (review) assert.match(review.message, /widget-drain has claimed it\. If that claim is yours, continue/u)
    assert.deepEqual((await w.offers("04:15")).includes(session), true, "offered once the claim lapses")
  }
})

test("a waiting label left behind after the ended lines are removed doesn't lose the draft", async () => {
  for (const place of ["draft", "issue"]) {
    const w = await heldDraft()
    w[place].labels = [{ name: "waiting" }]
    if (place === "issue") w.issue.body = wait("h7:build")
    w.end("h7:build", "h8:review")
    const [wake] = (await w.poll("02:10")).wakes
    assert.match(wake.message, /any waiting label that was only for them/u)
    w.ack(wake, "02:11")
    w.draft.body = "Fixes #7"
    w.issue.body = ""
    w.comments[12] = []
    w.say("02:20", by("maintainer", "Can't continue: no Windows machine", "02:20", 7))
    const [next] = (await w.poll("02:22")).wakes
    assert.equal(next?.session, DRAIN.session, place)
    w.ack(next, "02:23")
    assert.deepEqual(await w.offers("02:40"), [])
  }
})

test("a missed read when the hold ends excuses only the label that was on the draft with it", async () => {
  const w = await heldDraft({ draft: { labels: [{ name: "waiting" }] } })
  w.end("h7:build")
  await w.poll("02:05")
  w.end("h7:build", "h8:review")
  w.fail = true
  assert.match((await w.poll("02:10")).errors[0].error, /502/u)
  w.fail = false
  w.draft.body = "Fixes #7"
  w.comments[12] = []
  w.draft.labels.push({ name: "blocked" })
  w.changed("02:12")
  assert.deepEqual(await w.offers("02:13"), [], "the new label has no explanation")
  w.draft.labels.pop()
  w.changed("02:14")
  assert.deepEqual(await w.offers("02:15"), [AUTHOR])
})

test("the issue inventory remembers a label's hold when the draft check fails and the issue is tidied first", async () => {
  const w = await heldDraft({ draft: { body: "Fixes #7" }, comments: [] })
  const labels = ["waiting"]
  w.end("h1:other")
  await w.heldIssue(wait("h7:build"), "02:05", labels)
  w.end("h1:other", "h7:build")
  w.fail = true
  const poll = await w.poll("02:10")
  assert.match(poll.errors[0].error, /502/u)
  w.fail = false
  w.issue = { ...w.issue, body: "The widget sticks.", updated_at: iso("02:12") }
  w.delta = { issues: [w.issue] }
  assert.ok((await w.offers("02:13")).includes(AUTHOR))
})

test("an issue label removed with its hold and then applied again blocks the draft", async () => {
  const w = await heldDraft()
  const labels = [{ name: "waiting" }]
  w.end("h7:build")
  await w.heldIssue(wait("h7:build"), "02:05", labels)
  await w.heldIssue("The widget sticks.", "02:10")
  await w.heldIssue("The widget sticks.", "02:15", labels)
  w.end("h7:build", "h8:review")
  const { wakes, status } = await w.poll("02:20")
  assert.deepEqual(wakes, [])
  assert.match(status.join("\n"), /waiting label on #7/u)
})

test("an upgrade preserves an explained issue label until the label is removed", async () => {
  for (const reapplied of [false, true]) {
    const w = await heldDraft({ draft: { body: "Fixes #7" }, comments: [] })
    const labels = [{ name: "waiting" }]
    await w.heldIssue(wait("h7:build"), "02:05", labels)
    w.end("h7:build")
    const { wakes } = await w.poll("02:10")
    for (const wake of wakes) w.ack(wake, "02:11")
    assert.ok(wakes.some(wake => wake.session === AUTHOR))
    // The previous version kept the names of explained labels on the draft, but none on the issue inventory.
    const states = readDrainStates(w.paths.state)
    const entry = states[REPO].drafts.seen[12]
    entry.labels = { 12: [], 7: ["waiting"] }
    delete entry.waits.labels
    delete states[REPO].seen[7].lookAgain.labels
    writeFileSync(w.paths.state, JSON.stringify(states))
    await w.heldIssue("Tidied", "02:15", reapplied ? [] : labels)
    if (reapplied) await w.heldIssue("Tidied", "02:20", labels)
    w.say("02:25", by("maintainer", "Can't continue: no build machine", "02:25", 7))
    const next = await w.poll("02:26")
    assert.deepEqual(next.wakes.map(wake => wake.session), reapplied ? [] : [DRAIN.session])
    for (const wake of next.wakes) w.ack(wake, "02:27")
    w.delta = null
    w.api.openIssues = async () => [w.issue]
    assert.deepEqual(await w.offers("03:35"), [])
  }
})

test("a decline answers only the offer it followed, however late the receipts are", async () => {
  const w = await heldDraft()
  w.end("h7:build", "h8:review")
  const [lost] = (await w.poll("02:10")).wakes
  w.say("02:20", by("maintainer", wait("h9:sign", "19"), "02:20", 9))
  await w.poll("02:21")
  w.say("02:59", by("maintainer", "Can't continue: no Windows machine", "02:59", 10))
  const held = await w.poll("02:59")
  assert.deepEqual(held.wakes, [])
  assert.match(held.status.join("\n"), /drafts not offered: #12 waits for h9:sign/u)
  w.end("h7:build", "h8:review", "h9:sign")
  const [again] = (await w.poll("03:00")).wakes
  assert.equal(again.session, AUTHOR)
  w.ack(again, "03:01")
  assert.equal(w.ack(lost, "03:01").changed, false)
  for (const time of ["03:02", "03:20"]) assert.deepEqual(await w.offers(time), [])
  w.say("03:30", by("maintainer", "Can't continue: still none", "03:30", 11))
  const [next] = (await w.poll("03:32")).wakes
  assert.equal(next.session, DRAIN.session)
  w.ack(next, "03:33")
  assert.deepEqual(await w.offers("03:50"), [])
})

test("a later hold stays with the successor until the author works on the draft again", async () => {
  for (const back of [false, true]) {
    const w = await heldDraft()
    w.end("h7:build", "h8:review")
    w.ack((await w.poll("02:10")).wakes[0], "02:11", "session archived")
    w.ack((await w.poll("02:15")).wakes[0], "02:16")
    if (back) w.commits.push(commit(AUTHOR, "02:30"))
    w.say("02:40", by("maintainer", wait("h9:sign", "19"), "02:40", 9))
    w.end("h7:build", "h8:review", "h9:sign")
    assert.deepEqual(await w.offers("02:42"), [back ? AUTHOR : DRAIN.session])
  }
})

test("a later hold on a draft its author turned down goes to the successor, with the same reason", async () => {
  const w = await heldDraft()
  w.end("h7:build", "h8:review")
  w.ack((await w.poll("02:10")).wakes[0], "02:11")
  w.say("02:20", by("maintainer", "Can't continue: no Windows machine", "02:20", 7))
  w.ack((await w.poll("02:21")).wakes[0], "02:22")
  w.say("02:30", by("maintainer", wait("h9:sign", "19"), "02:30", 9))
  w.end("h7:build", "h8:review", "h9:sign")
  const wakes = (await w.poll("02:32")).wakes
  assert.deepEqual(wakes.map(({ session }) => session), [DRAIN.session])
  assert.match(wakes[0].message, /\(h9:sign\)\. Its author says they can't continue/u)
})

test("a later hold on the issue, alone or with one on the draft, is offered to the author, and the drain is told so", async () => {
  for (const both of [false, true]) {
    const w = await heldDraft()
    w.end("h7:build", "h8:review")
    w.ack((await w.poll("02:10")).wakes[0], "02:11")
    w.draft.body = "Fixes #7"
    w.comments[12] = both ? [by("maintainer", wait("h9:sign", "19"), "02:20", 9)] : []
    w.changed("02:20")
    await w.poll("02:20")
    await w.heldIssue(wait("h9:sign"), "02:25")
    w.end("h7:build", "h8:review", "h9:sign")
    const { wakes } = await w.poll("02:40")
    const [offer] = wakes.filter(({ session }) => session === AUTHOR)
    assert.match(offer.message, /\(h9:sign\)/u)
    const [review] = wakes.filter(({ session }) => session === DRAIN.session)
    assert.match(review.message, /Draft #12 already has the work for #7\. .*author first/u)
  }
})

test("a drain that is itself offered the draft is told to go on with it", async () => {
  const w = await heldDraft()
  w.commits = [commit(null, "00:20")]
  await w.heldIssue(wait("h7:build"))
  w.end("h7:build", "h8:review")
  const review = (await w.poll("02:10")).wakes.find(({ id }) => !id.startsWith("draft-"))
  assert.match(review.message, /Draft #12 already has the work for #7\. It is offered to you/u)
  // The draft offer's receipt arrived and the issue wake's didn't, so only the issue wake comes again.
  const offer = Object.entries(w.state().drafts.seen[12].offers)[0]
  w.ack({ id: offer[0], session: DRAIN.session }, "02:11")
  const again = (await w.poll("02:40")).wakes
  assert.equal(again.length, 1)
  assert.match(again[0].message, /Draft #12 already has the work for #7\. It is offered to you/u)
})

for (const received of [true, false]) test(`repeated issue guidance tracks current draft limits after the offer is ${received ? "received" : "printed"}`, async () => {
  const w = await heldDraft()
  w.commits = [commit(null, "00:20")]
  await w.heldIssue(wait("h7:build"))
  w.end("h7:build", "h8:review")
  const first = await w.poll("02:10")
  const offer = first.wakes.find(wake => !wake.events)
  assert.equal(offer.session, DRAIN.session)
  if (received) w.ack(offer, "02:11")
  const again = async (time, expected) => {
    w.changed(time)
    const { wakes, errors } = await w.poll(time)
    assert.deepEqual(errors, [])
    assert.equal(wakes.length, 1)
    assert.ok(wakes[0].events)
    assert.ok(wakes[0].message.includes(`Draft #12 already has the work for #7. ${expected}It is offered to you`))
  }
  w.comments[12].push(by("maintainer", "Do not publish.", "02:12", 3))
  await again("02:12", "Do not publish. ")
  w.comments[12].push(by("maintainer", "Local review only. Do not publish.", "02:13", 4))
  await again("02:13", "Local review only. Do not publish. ")
  w.comments[12].pop()
  await again("02:14", "Do not publish. ")
  w.comments[12].pop()
  await again("02:15", "")
})

for (const received of [true, false]) {
  for (const source of ["comment", "git claim"]) {
    test(`repeated guidance follows a linked issue's ${source} after the offer is ${received ? "received" : "printed"}`, async () => {
      const w = await heldDraft()
      w.commits = [commit(null, "00:20")]
      await w.heldIssue(wait("h7:build"))
      w.end("h7:build", "h8:review")
      const offer = (await w.poll("02:10")).wakes.find(wake => !wake.events)
      assert.equal(offer.session, DRAIN.session)
      if (received) w.ack(offer, "02:11")
      const restricted = "Do not publish."
      const review = "Local review only. Do not publish."
      const again = async (time, line, expected = line) => {
        const note = by("maintainer", line, time, source === "comment" ? 3 : "c".repeat(40))
        if (source === "comment") w.comments[7] = [note]
        else w.kept = { 7: [note] }
        const { wakes, errors } = await w.poll(time)
        assert.deepEqual(errors, [])
        assert.equal(wakes.length, 1)
        assert.ok(wakes[0].events)
        const limit = expected ? ` ${expected}` : ""
        assert.ok(wakes[0].message.includes(`Draft #12 already has the work for #7.${limit} It is offered to you`), time)
      }
      await again("02:12", restricted)
      await again("02:13", review)
      w.say("02:14", by("maintainer", restricted, "02:14", 6))
      await again("02:14", review)
      await again("02:15", "", restricted)
      w.comments[12].pop()
      w.changed("02:16")
      await again("02:16", "")
      await again("02:17", review)
      await again("02:18", "")
    })
  }
}

test("when Desk couldn't read the drafts, the issue's wake says to look for one", async () => {
  for (const [name, result] of [["openPulls", "fails"], ["openPulls", "never answers"], ["comments", "fails"]]) {
    const w = await heldDraft()
    await w.heldIssue(wait("h7:build"))
    w.end("h7:build", "h8:review")
    const read = w.api[name]
    w.api[name] = (repo, number) => name === "comments" && number !== 12 ? read(repo, number)
      : result === "fails" ? Promise.reject(new Error("GitHub answered HTTP 502")) : new Promise(() => {})
    const { wakes, errors } = await w.poll("02:10")
    assert.equal(errors.length, 1)
    assert.match(wakes.find(({ session }) => session === DRAIN.session).message, /Before you start on #7, look for an open draft that already has the work/u, `${name} ${result}`)
  }
})

test("status forgets why a draft wasn't offered once the runner stops listing ended holds", async () => {
  const w = await heldDraft()
  w.issue.labels = [{ name: "on-hold" }]
  w.end("h7:build", "h8:review")
  assert.match((await w.poll("02:10")).status.join("\n"), /drafts not offered: #12 has another wait or a waiting label on #7/u)
  w.config()
  assert.doesNotMatch((await w.poll("02:12")).status.join("\n"), /not offered/u)
})

test("a draft with no description, or a deleted account's comment, is still offered", async () => {
  const w = await heldDraft({ draft: { body: null } })
  w.say("02:05", { ...by("ghost", "Can't continue: gone", "02:05", 5), user: null })
  w.end("h8:review")
  assert.deepEqual(await w.offers("02:10"), [AUTHOR])
})

test("a poll that runs out of time leaves the draft to the next one", async () => {
  for (const name of ["changedIssues", "openPulls", "comments"]) {
    const w = await heldDraft()
    const states = readDrainStates(w.paths.state)
    let left = 40_000
    const read = w.api[name]
    w.api[name] = (...args) => { left = 4_000; return read(...args) }
    await pollDrain({ ...DRAIN, endedHolds: ["h7:build", "h8:review"] }, states, { connect: async () => w.api, now: at("02:10"), remaining: () => left })
    assert.equal(states[REPO].lastErrorCode, undefined, name)
    assert.equal(states[REPO].drafts.seen[12]?.waiting, undefined, name)
    w.api[name] = read
    writeFileSync(w.paths.state, JSON.stringify(states))
    w.end("h7:build", "h8:review")
    assert.deepEqual(await w.offers("02:12"), [AUTHOR], name)
  }
})

for (const claimAs of [undefined, "widget-drain"]) test(`a used-up GitHub limit stops draft reads and an unread issue is reported first (${claimAs ?? "unnamed"})`, async () => {
  const w = await heldDraft({ drain: { ...DRAIN, claimAs } })
  w.end("h7:build", "h8:review")
  const { pull, openPulls } = w.api
  w.api.pull = async () => { throw Object.assign(new Error("Wait for GitHub's quota to reset"), { rateLimited: true }) }
  assert.deepEqual((await w.poll("02:10")).errors.map(({ error }) => error), ["Wait for GitHub's quota to reset"])
  w.api.pull = pull
  w.fail = true
  w.delta = { issues: [{ number: 9, title: "New", state: "open", body: "", created_at: iso("02:05"), updated_at: iso("02:05"), user: { login: "someone" }, comments: 1, labels: [], assignees: [] }] }
  // A named drain retries with a full inventory. The unread issue must still compete with the draft error.
  w.api.openIssues = async () => w.delta.issues
  assert.match((await w.poll("02:12")).errors[0].error, /1 issue\(s\) were left for it: #9/u)
  w.api.openPulls = async () => { throw Object.assign(new Error("GH_TOKEN was refused"), { code: "drains_gh_token_refused" }) }
  const states = readDrainStates(w.paths.state)
  delete states[REPO].drafts.syncedAt
  writeFileSync(w.paths.state, JSON.stringify(states))
  assert.deepEqual((await w.poll("02:14")).errors[0].code, "drains_gh_token_refused")
  w.api.openPulls = openPulls
})

test("one draft that can't be read doesn't stop another, and an issue that can't be read is tried again", async () => {
  const w = await heldDraft()
  const other = { ...w.draft, number: 13, body: wait("h7:build") }
  w.api.openPulls = async () => [w.draft, other]
  w.api.pull = async (_repo, number) => number === 13 ? other : w.draft
  w.comments[13] = []
  const { issue } = w.api
  w.api.issue = async () => { throw Object.assign(new Error("GitHub answered HTTP 502"), { status: 502 }) }
  w.end("h7:build", "h8:review")
  const first = await w.poll("02:10")
  assert.deepEqual([first.wakes.length, first.errors[0].error], [1, "Read draft #12 at the next poll: GitHub answered HTTP 502"])
  assert.match(first.wakes[0].message, /pull\/13/u)
  w.api.issue = issue
  assert.match((await w.poll("02:12")).wakes[0].message, /pull\/12/u)
})

test("a draft that closed before it was read, or left the list, isn't offered, and is forgotten after a month", async () => {
  const w = await heldDraft()
  w.end("h7:build", "h8:review")
  w.api.openPulls = async () => [{ ...w.draft }]
  w.api.pull = async () => ({ ...w.draft, state: "closed" })
  assert.deepEqual(await w.offers("02:10"), [])
  const later = await heldDraft()
  later.end("h7:build")
  await later.poll("02:10")
  later.api.openPulls = async () => []
  later.end("h7:build", "h8:review")
  assert.deepEqual(await later.offers("03:20"), [])
  assert.ok(later.state().drafts.seen[12])
  await pollDrains({ paths: later.paths, connect: async () => later.api, now: at("03:20") + 31 * 24 * 3_600_000, ackCommand: ["node", "drains.js"] })
  assert.equal(later.state().drafts.seen[12], undefined)
})

test("hold lines that somebody removes just as the last hold ends don't lose the offer", async () => {
  const w = await heldDraft()
  w.end("h7:build")
  await w.poll("02:05")
  w.draft = { ...w.draft, body: "Fixes #7" }
  w.comments[12] = []
  w.end("h7:build", "h8:review")
  assert.deepEqual(await w.offers("02:10"), [AUTHOR])
})

test("a decline taken back just before the successor's offer leaves nothing to offer", async () => {
  const w = await heldDraft()
  w.end("h7:build", "h8:review")
  w.ack((await w.poll("02:10")).wakes[0], "02:11")
  const before = w.comments[12]
  w.say("02:20", by("maintainer", "Can't continue: no Windows machine", "02:20", 7))
  const { comments } = w.api
  w.api.comments = async (repo, number) => {
    const read = await comments(repo, number)
    if (number === 12) w.comments[12] = before
    return read
  }
  assert.deepEqual(await w.offers("02:31"), [])
  assert.deepEqual(await w.offers("02:50"), [])
})

test("the offer outlives the ended lines, which the drain is told to take off its issue before the author has it", async () => {
  const onIssue = async () => {
    const w = await heldDraft({ draft: { body: "Fixes #7" }, comments: [] })
    await w.heldIssue(wait("h7:build"))
    // Another draft's hold ended earlier, so Desk has already read this one.
    w.end("h1:other")
    await w.poll("02:06")
    return w
  }
  const drafts = async (w, time) => (await w.poll(time)).wakes.filter(({ id }) => id.startsWith("draft-"))
  const tidy = w => {
    w.issue = { ...w.issue, body: "The widget sticks.", updated_at: iso("02:12") }
    w.delta = { issues: [w.issue] }
    return drafts(w, "02:12")
  }
  for (const [error, next] of [["session archived", DRAIN.session], ["the app is busy", AUTHOR]]) {
    const w = await onIssue()
    w.end("h1:other", "h7:build")
    const offer = (await w.poll("02:10")).wakes.find(({ session }) => session === AUTHOR)
    w.ack(offer, "02:11", error)
    const wakes = await tidy(w)
    assert.deepEqual(wakes.map(({ session }) => session), [next], error)
    w.ack(wakes[0], "02:13")
    w.delta = null
    for (const time of ["02:30", "04:00"]) assert.deepEqual(await drafts(w, time), [])
  }
  for (const blocked of ["claim", "label", "failed read", "failed list"]) {
    const w = await onIssue()
    const { comments } = w.api
    if (blocked === "claim") w.comments[7] = [claim("worker-9", "01:30", 3)]
    if (blocked === "label") w.issue.labels = [{ name: "drain: needs person" }]
    if (blocked === "failed read") w.api.comments = async () => { throw new Error("GitHub answered HTTP 502") }
    if (blocked === "failed list") {
      const states = readDrainStates(w.paths.state)
      delete states[REPO].drafts.syncedAt
      writeFileSync(w.paths.state, JSON.stringify(states))
      w.api.openPulls = async () => { throw new Error("GitHub answered HTTP 502") }
    }
    w.end("h1:other", "h7:build")
    assert.deepEqual(await drafts(w, "02:10"), [], blocked)
    assert.deepEqual(await tidy(w), [], blocked)
    w.api.comments = comments
    w.api.openPulls = async () => [w.draft]
    if (blocked === "claim") assert.match((await w.poll("02:13")).status.join("\n"), /drafts not offered: #12 waits for worker-9/u)
    w.issue.labels = []
    const offers = await drafts(w, "03:40")
    assert.deepEqual(offers.map(({ session }) => session), [AUTHOR], blocked)
  }
})

test("a hold that is listed as standing again takes back an offer whose lines are gone", async () => {
  const w = await heldDraft({ draft: { body: "Fixes #7" }, comments: [] })
  await w.heldIssue(wait("h7:build"))
  w.end("h7:build")
  w.ack((await w.poll("02:10")).wakes.find(({ session }) => session === AUTHOR), "02:11", "the app is busy")
  await w.heldIssue("The widget sticks.", "02:11")
  w.end("h8:review")
  assert.ok(!(await w.poll("02:12")).wakes.some(({ id }) => id.startsWith("draft-")))
})

test("a claim that stood when two sessions began could be either's, so nobody is offered the draft until it ends", async () => {
  for (const [name, commits, expected] of [
    ["a helper commits last", [commit(AUTHOR, "00:20"), commit(HELPER, "01:30")], HELPER],
    ["a helper commits after the first author claimed late", [commit(AUTHOR, "00:05"), commit(HELPER, "01:30")], HELPER],
    ["a helper commits in between", [commit(AUTHOR, "00:20"), commit(HELPER, "01:30"), commit(AUTHOR, "01:40")], AUTHOR],
    ["somebody without a session began first", [commit(null, "00:15"), commit(AUTHOR, "00:20")], AUTHOR],
  ]) {
    const w = await heldDraft()
    w.comments[7] = [claim("worker-1", "00:10", 3), claim("worker-1", "01:50", 4)]
    w.commits = commits
    w.end("h7:build", "h8:review")
    const { wakes, status } = await w.poll("02:10")
    assert.deepEqual(wakes, [], name)
    assert.match(status.join("\n"), /drafts not offered: #12 waits for worker-1 to release its claim on #7/u)
    w.comments[7].push(by("maintainer", "Released by worker-1.\n\n<!-- ouro-claim-release: worker-1 -->", "02:15", 5))
    assert.deepEqual(await w.offers("02:21"), [expected], name)
  }
})

test("a claim kept in git stops the offer as one in a comment does, and so does one that can't be read", async () => {
  const w = await heldDraft()
  w.kept = { 7: [{ ...claim("worker-9", "01:30", "b".repeat(40)), order: 0 }] }
  w.end("h7:build", "h8:review")
  const taken = await w.poll("02:10")
  assert.deepEqual(taken.wakes, [])
  assert.match(taken.status.join("\n"), /#12 waits for worker-9 to release its claim on #7/u)
  const { keptClaims } = w.api
  for (const [time, unread, on] of [["02:21", 7, "on #7"], ["02:32", 12, "on it"]]) {
    w.api.keptClaims = async (...asked) => { const found = await keptClaims(...asked); found.delete(unread); return found }
    const { wakes, status } = await w.poll(time)
    assert.deepEqual(wakes, [])
    assert.ok(status.join("\n").includes(`#12 can have an owner Desk doesn't see, because the claims kept in git ${on} can't be read`), status.join("\n"))
  }
  w.api.keptClaims = async () => Object.assign(new Map(), { refused: Object.assign(new Error("GitHub's limit is used up"), { code: "drains_rate_limited", rateLimited: true }) })
  assert.deepEqual((await w.poll("02:43")).wakes, [])
  w.api.keptClaims = keptClaims
  assert.deepEqual(await w.offers("03:55"), [AUTHOR], "the claim has lapsed")
})

test("a wait written on a claim kept in git holds the draft, on the draft or its issue, until it ends", async () => {
  const noted = text => [{ ...by("maintainer", `Claimed by worker-1\n${text}\n\n<!-- ouro-claim: worker-1 -->`, "00:10", "c".repeat(40)), order: 0 }]
  const loose = "Look again by: 2026-12-27T18:00Z"
  for (const [number, text, why] of [[7, wait("h9:sign"), "waits for h9:sign on #7"], [12, wait("h9:sign"), "waits for h9:sign"], [7, loose, "has another wait or a waiting label on #7"], [12, loose, "has another wait or a waiting label"]]) {
    for (const change of [{}, { claimAs: "drain-1" }]) {
      const w = await heldDraft({ drain: { ...DRAIN, ...change } })
      w.kept = { [number]: noted(text) }
      w.end("h7:build", "h8:review")
      const { wakes, status } = await w.poll("02:10")
      assert.deepEqual(wakes, [], why)
      assert.ok(status.join("\n").includes(`#12 ${why}`), status.join("\n"))
      if (text === loose) w.withdraw(number)
      else w.end("h7:build", "h8:review", "h9:sign")
      const [wake, ...more] = (await w.poll("02:21")).wakes
      assert.deepEqual([wake?.session, more], [AUTHOR, []], why)
      if (text !== loose) assert.match(wake.message, /h9:sign/u)
    }
  }
})

test("a line that restricts publication doesn't keep a draft from being offered", async () => {
  for (const line of ["Do not publish.", "Local review only. Do not publish."]) {
    for (const number of [7, 12]) {
      const w = await heldDraft()
      w.comments[number] = [...(w.comments[number] ?? []), by("maintainer", line, "00:05", 99)]
      w.end("h7:build", "h8:review")
      assert.deepEqual(await w.offers("02:10"), [AUTHOR], `${line} on #${number}`)
    }
  }
})

for (const line of ["Do not publish.", "Local review only. Do not publish."]) {
  for (const number of [7, 12]) {
    for (const source of ["comment", "git claim"]) {
      test(`${line} on #${number} in a ${source} follows the draft to its author, retry and successor`, async () => {
        const w = await heldDraft()
        await w.heldIssue(wait("h7:build"))
        if (source === "comment") w.comments[number].push(by("maintainer", line, "00:05", 99))
        else {
          const note = claim("worker-1", "00:05", "e".repeat(40))
          w.kept = { [number]: [{ ...note, body: `${note.body}\n${line}` }] }
        }
        w.end("h7:build")
        assert.ok(!(await w.poll("02:09")).wakes.some(wake => wake.id.startsWith("draft-")), "a work hold still stands")
        w.end("h7:build", "h8:review")
        const offer = async (time, session) => {
          const { wakes, errors } = await w.poll(time)
          assert.deepEqual(errors, [])
          const drafts = wakes.filter(wake => wake.id.startsWith("draft-"))
          assert.deepEqual(drafts.map(wake => wake.session), [session])
          const [draft] = drafts
          assert.ok(draft.message.includes(line) && draft.message.includes(draft.id))
          assert.match(draft.message, /local/iu)
          assert.doesNotMatch(draft.message, /push what you have|Then claim|release your claim and comment|remove only/u)
          assert.ok(wakes.find(wake => wake.events)?.message.includes(line))
          return draft
        }
        const first = await offer("02:10", AUTHOR)
        w.ack(first, "02:11", "the app is busy")
        const retry = await offer("02:12", AUTHOR)
        assert.equal(retry.id, first.id)
        w.ack(retry, "02:13", "session archived")
        const next = await offer("02:36", DRAIN.session)
        assert.notEqual(next.id, first.id)
        w.ack(next, "02:37")
        assert.ok(!(await w.poll("02:50")).wakes.some(wake => wake.id.startsWith("draft-")))
      })
    }
  }
}

test("a retry checks the current publication limits without creating a second offer", async () => {
  const w = await heldDraft()
  w.end("h7:build", "h8:review")
  const [first] = (await w.poll("02:10")).wakes
  assert.match(first.message, /push what you have/u)
  w.ack(first, "02:11", "the app is busy")
  w.comments[12].push(by("maintainer", "Local review only. Do not publish.", "02:11", 2))
  w.comments[7].push(by("maintainer", "Do not publish.", "02:11", 3))
  const [limited] = (await w.poll("02:12")).wakes
  assert.equal(limited.id, first.id)
  assert.match(limited.message, /Local review only\. Do not publish\./u)
  w.ack(limited, "02:13", "the app is busy")
  w.comments[12].pop()
  w.comments[7].pop()
  assert.deepEqual((await w.poll("02:14")).wakes, [first])
})

for (const number of [12, 7]) {
  test(`a hold only in git on #${number} starts one offer even when neither the draft nor the issue changed`, async () => {
    const w = await heldDraft({ draft: { body: "Fixes #7" }, comments: [] })
    w.end("h1:other")
    assert.deepEqual(await w.offers("02:05"), [])
    const id = "c".repeat(40)
    w.api.claimRefs = async () => ({ refs: { [number]: id.slice(0, 12) } })
    const note = claim("worker-1", "00:10", id)
    w.kept = { [number]: [{ ...note, order: 0, body: `${note.body}\n${wait("h9:sign")}` }] }
    assert.deepEqual(await w.offers("02:10"), [])
    w.end("h1:other", "h9:sign")
    const { wakes, errors } = await w.poll("02:15")
    assert.deepEqual([errors, wakes.map(wake => wake.session)], [[], [AUTHOR]])
    assert.match(wakes[0].message, /\(h9:sign\)/u)
    w.ack(wakes[0], "02:16")
    assert.deepEqual(await w.offers("03:30"), [])
  })
}

test("only a hold on the draft's own git claim explains its waiting label", async () => {
  for (const number of [12, 7]) {
    const w = await heldDraft({ draft: { body: "Fixes #7", labels: [{ name: "waiting" }] }, comments: [] })
    const id = "d".repeat(40)
    w.api.claimRefs = async () => ({ refs: { [number]: id.slice(0, 12) } })
    w.kept = { [number]: [by("maintainer", wait("h9:sign"), "00:10", id)] }
    w.end("h9:sign")
    assert.deepEqual(await w.offers("02:10"), number === 12 ? [AUTHOR] : [])
  }
})

test("a stale git read cannot clear the claims check just before the offer", async () => {
  const w = await heldDraft({ draft: { body: "" }, comments: [] })
  const id = "f".repeat(40)
  w.api.claimRefs = async () => ({ refs: { 12: id.slice(0, 12) } })
  w.kept = { 12: [by("maintainer", wait("h9:sign"), "00:10", id)] }
  w.end("h1:other")
  await w.poll("02:05")
  w.end("h1:other", "h9:sign")
  const { keptClaims } = w.api
  w.api.keptClaims = async () => new Map([[12, { claims: [], ids: [] }]])
  const stale = await w.poll("02:10")
  assert.deepEqual(stale.wakes, [])
  assert.match(stale.status.join("\n"), /claims kept in git on it can't be read/u)
  w.api.keptClaims = keptClaims
  assert.deepEqual(await w.offers("02:21"), [AUTHOR])
})

test("the final check needs the newest claim commit discovery saw, even when the listing is older or unavailable", async () => {
  for (const number of [7, 12]) {
    for (const unlisted of [true, false]) {
      const w = await heldDraft({ drain: { ...DRAIN, claimAs: "widget-drain" }, draft: { body: "Fixes #7" }, comments: [] })
      const old = "a".repeat(40)
      const head = "b".repeat(40)
      const worker = claim("worker-9", "01:30", head)
      worker.body += `\n${wait("h9:sign")}`
      w.api.claimRefs = async () => {
        if (unlisted) throw Object.assign(new Error("forbidden"), { status: 403 })
        return { refs: { [number]: old.slice(0, 12) } }
      }
      let reads = 0
      w.api.keptClaims = async (_repo, numbers) => {
        const result = new Map(numbers.map(n => [n, { ids: [], claims: [] }]))
        result.set(number, ++reads === 2 ? { ids: [old], claims: [] } : { ids: [old, head], claims: [worker] })
        return result
      }
      w.end("h9:sign")
      const stale = await w.poll("02:10")
      assert.deepEqual(stale.wakes, [])
      assert.match(stale.status.join("\n"), /claims kept in git .*can't be read/u)
      const live = await w.poll("02:21")
      assert.deepEqual(live.wakes, [])
      assert.match(live.status.join("\n"), /worker-9 to release/u)
      const { wakes } = await w.poll("03:35")
      assert.deepEqual(wakes.map(wake => wake.session), [AUTHOR])
      w.ack(wakes[0], "03:36")
      assert.deepEqual(await w.offers("03:50"), [])
    }
  }
})

test("a later poll cannot forget a live claim first seen in the final check", async () => {
  for (const number of [7, 12]) {
    const w = await heldDraft({ draft: { body: "Fixes #7" }, comments: [] })
    const first = by("maintainer", wait("h9:sign"), "00:05", "a".repeat(40))
    const worker = claim("worker-9", "01:30", "b".repeat(40))
    w.api.claimRefs = async () => ({ refs: { [number]: first.id.slice(0, 12) } })
    const { keptClaims } = w.api
    let reads = 0
    w.api.keptClaims = async (...args) => {
      w.kept = { [number]: ++reads === 2 || reads > 3 ? [first, worker] : [first] }
      return keptClaims(...args)
    }
    w.end("h9:sign")
    const live = await w.poll("02:10")
    assert.deepEqual(live.wakes, [])
    assert.match(live.status.join("\n"), /worker-9 to release/u)
    const stale = await w.poll("02:22")
    assert.deepEqual(stale.wakes, [])
    assert.match(stale.status.join("\n"), /claims kept in git .*can't be read/u)
    const { wakes } = await w.poll("03:35")
    assert.deepEqual(wakes.map(wake => wake.session), [AUTHOR])
    w.ack(wakes[0], "03:36")
    assert.deepEqual(await w.offers("03:50"), [])
  }
})

for (const blocked of [7, 12]) {
  for (const blocker of ["claim", "hold"]) {
    for (const missing of ["initially missing", "later missing"]) {
      test(`a ${blocker} on #${blocked} survives a stale history with its reference ${missing}`, async () => {
        const w = await heldDraft({ draft: { body: "Fixes #7" }, comments: [] })
        const trigger = blocked === 7 ? 12 : 7
        const ended = by("maintainer", wait("h7:build"), "00:01", "a".repeat(40))
        const earlier = by("maintainer", "Earlier note", "00:02", "b".repeat(40))
        const active = blocker === "claim" ? claim("worker-9", "01:30", "c".repeat(40))
          : by("maintainer", wait("h8:review"), "01:30", "c".repeat(40))
        const refs = { [trigger]: ended.id.slice(0, 12) }
        if (missing === "later missing") refs[blocked] = earlier.id.slice(0, 12)
        w.api.claimRefs = async () => ({ refs: { ...refs } })
        const { keptClaims } = w.api
        let phase = "discovery"
        w.api.keptClaims = async (repo, numbers) => {
          const seen = phase === "discovery" || phase === "stale" ? [earlier] : [earlier, active]
          if (phase === "released" && blocker === "claim") seen.push(by("maintainer", "<!-- ouro-claim-release: worker-9 -->", "02:25", "d".repeat(40)))
          w.kept = { [trigger]: [ended], [blocked]: seen }
          if (phase === "discovery") phase = "final check"
          return keptClaims(repo, numbers)
        }
        w.end("h7:build")
        const first = await w.poll("02:10")
        assert.deepEqual(first.wakes, [])
        assert.match(first.status.join("\n"), blocker === "claim" ? /worker-9 to release/u : /waits for h8:review/u)
        delete refs[blocked]
        phase = "stale"
        assert.deepEqual(await w.offers("02:22"), [])
        phase = "released"
        w.end("h7:build", "h8:review")
        const { wakes } = await w.poll("02:34")
        assert.deepEqual(wakes.map(wake => wake.session), [AUTHOR])
        w.ack(wakes[0], "02:35")
        assert.deepEqual(await w.offers("02:50"), [])
      })
    }
  }
}

test("an unnamed drain judges the draft after refreshing a newly listed issue claim and still delivers unrelated news", async () => {
  for (const change of ["claim", "hold", "unchanged"]) {
    const w = await heldDraft()
    await w.heldIssue("The widget sticks.")
    const first = by("maintainer", "Earlier note", "00:10", "a".repeat(40))
    const second = change === "claim" ? claim("worker-9", "01:30", "b".repeat(40))
      : by("maintainer", wait("h9:sign"), "01:30", "b".repeat(40))
    w.kept = { 7: [first] }
    w.api.claimRefs = async () => ({ refs: { 7: first.id.slice(0, 12) } })
    w.api.get = async route => {
      assert.match(route, /issues\/7$/u)
      if (change !== "unchanged") w.kept = { 7: [first, second] }
      return { body: w.issue }
    }
    w.delta = { issues: [{ ...w.issue, number: 9, title: "Other work", user: { login: "other" }, created_at: iso("02:09"), updated_at: iso("02:09") }] }
    w.end("h7:build", "h8:review")
    const { wakes, errors } = await w.poll("02:10")
    assert.deepEqual(errors, [])
    assert.ok(wakes.some(wake => wake.events?.some(event => event.number === 9)), change)
    assert.deepEqual(wakes.filter(wake => wake.id.startsWith("draft-")).map(wake => wake.session), change === "unchanged" ? [AUTHOR] : [], change)
    for (const wake of wakes) w.ack(wake, "02:11")
    w.delta = null
    assert.deepEqual(await w.offers("02:22"), [], change)
  }
})

test("incomplete claim discovery reports the failure and leaves the git-only hold for the next poll", async () => {
  for (const limited of [true, false]) {
    const w = await heldDraft({ drain: { ...DRAIN, claimAs: "widget-drain" }, draft: { body: "" }, comments: [] })
    const id = "e".repeat(40)
    w.api.claimRefs = async () => ({ refs: { 12: id.slice(0, 12) } })
    const { keptClaims } = w.api
    w.api.keptClaims = async () => limited
      ? Object.assign(new Map(), { refused: Object.assign(new Error("GitHub's limit is used up"), { rateLimited: true }) })
      : new Map()
    w.end("h9:sign")
    const failed = await w.poll("02:05")
    assert.deepEqual(failed.wakes, [])
    assert.match(failed.errors[0].error, limited ? /limit is used up/u : /listed claims on #12/u)
    w.api.keptClaims = keptClaims
    w.kept = { 12: [by("maintainer", wait("h9:sign"), "00:10", id)] }
    assert.deepEqual(await w.offers("02:10"), [AUTHOR])
  }
})

test("a closed issue stops contributing its git-only hold, including when it closed since discovery", async () => {
  for (const before of [true, false]) {
    const w = await heldDraft({ draft: { body: "Fixes #7" }, comments: [] })
    const id = "e".repeat(40)
    w.api.claimRefs = async () => ({ refs: { 7: id.slice(0, 12) } })
    w.kept = { 7: [by("maintainer", wait("h9:sign"), "00:10", id)] }
    w.end("h1:other")
    if (before) w.issue.state = "closed"
    assert.deepEqual(await w.offers("02:05"), [])
    if (!before) {
      await w.heldIssue("The widget sticks.", "02:10")
      w.issue = { ...w.issue, updated_at: iso("02:15"), state: "closed" }
      w.delta = { issues: [w.issue] }
    }
    w.end("h1:other", "h9:sign")
    assert.ok(!(await w.poll("02:16")).wakes.some(wake => wake.id.startsWith("draft-")))
  }
})

test("claim discovery keeps the draft due when the budget ends before reading a claim or its issue", async () => {
  for (const stop of ["comments", "keptClaims", "quota"]) {
    const w = await heldDraft({ draft: { body: "Fixes #7" }, comments: [] })
    const states = readDrainStates(w.paths.state)
    const id = "e".repeat(40)
    w.api.claimRefs = async () => ({ refs: { 7: id.slice(0, 12) } })
    w.kept = { 7: [by("maintainer", wait("h9:sign"), "00:10", id)] }
    let left = 40_000
    const api = { ...w.api, issue: async () => assert.fail("read the issue") }
    if (stop === "quota") api.graphqlQuota = () => ({ remaining: 0, reset: at("02:30") / 1000 })
    else api[stop] = (...args) => { left = 4_000; return w.api[stop](...args) }
    if (stop !== "keptClaims") api.keptClaims = async () => assert.fail("read the claims")
    await pollDrain({ ...DRAIN, endedHolds: ["h9:sign"] }, states, { connect: async () => api, now: at("02:10"), remaining: () => left })
    assert.equal(states[REPO].lastErrorCode, undefined, stop)
    assert.equal(states[REPO].drafts.seen[12].waiting, undefined, stop)
    writeFileSync(w.paths.state, JSON.stringify(states))
    w.end("h9:sign")
    assert.deepEqual(await w.offers("02:31"), [AUTHOR], stop)
  }
})

test("a draft label outlives a git-only hold that was cleared before the final read", async () => {
  const w = await heldDraft({ draft: { body: "", labels: [{ name: "waiting" }] }, comments: [] })
  const id = "e".repeat(40)
  w.api.claimRefs = async () => ({ refs: { 12: id.slice(0, 12) } })
  w.kept = { 12: [by("maintainer", wait("h9:sign"), "00:10", id)] }
  w.end("h1:other")
  assert.deepEqual(await w.offers("02:05"), [])
  w.api.claimRefs = async () => ({ refs: {} })
  w.withdraw(12)
  w.end("h1:other", "h9:sign")
  assert.deepEqual(await w.offers("02:10"), [AUTHOR])
})

test("a drain that names no account checks claims with the login that polls", async () => {
  const { account: _, ...drain } = DRAIN
  const w = await heldDraft({ drain })
  w.comments[7] = [by("someone", "It sticks for me too.", "00:05", 3)]
  w.end("h7:build", "h8:review")
  const { wakes, errors } = await w.poll("02:10")
  assert.deepEqual([errors, wakes.map(({ session }) => session)], [[], [AUTHOR]])
  const other = await heldDraft({ drain })
  other.comments[7] = [{ ...claim("worker-9", "01:30", 3), author_association: "NONE" }]
  other.end("h7:build", "h8:review")
  const taken = await other.poll("02:10")
  assert.deepEqual(taken.wakes, [])
  assert.match(taken.status.join("\n"), /#12 waits for worker-9/u)
})

test("claims aren't read when time or GitHub's allowance is short, and the draft stays due", async () => {
  const w = await heldDraft()
  const states = readDrainStates(w.paths.state)
  const drain = { ...DRAIN, endedHolds: ["h7:build", "h8:review"] }
  const { keptClaims, comments } = w.api
  w.api.keptClaims = async () => assert.fail("read the claims")
  let left = 40_000
  w.api.comments = (...args) => { left = 4_000; return comments(...args) }
  // Already read, so only the check before the offer reads its comments.
  states[REPO].drafts = { syncedAt: at("02:09"), seen: { 12: { offered: [], updatedAt: iso("01:00"), issues: [7], waits: { holds: ["h7:build", "h8:review"], labels: [], other: false } } } }
  await pollDrain(drain, states, { connect: async () => w.api, now: at("02:10"), remaining: () => left })
  assert.equal(states[REPO].lastErrorCode, undefined)
  assert.equal(states[REPO].drafts.seen[12].checkAt, undefined)
  w.api.comments = comments
  w.api.graphqlQuota = () => ({ remaining: 0, reset: at("02:30") / 1000 })
  writeFileSync(w.paths.state, JSON.stringify(states))
  w.end("h7:build", "h8:review")
  const short = await w.poll("02:12")
  assert.deepEqual([short.wakes, short.errors], [[], []])
  assert.match(short.status.join("\n"), /#12 waits for GitHub's allowance to refill/u)
  w.api.keptClaims = keptClaims
  assert.deepEqual(await w.offers("02:31"), [AUTHOR])
})

test("a claim taken over before a helper's first commit isn't the helper's", async () => {
  const w = await heldDraft()
  w.comments[7] = [claim("worker-1", "00:10", 3), takeover("worker-9", "worker-1", "01:00", 4)]
  w.commits = [commit(AUTHOR, "00:20"), commit(HELPER, "01:30")]
  w.end("h7:build", "h8:review")
  const { wakes, status } = await w.poll("02:10")
  assert.deepEqual(wakes, [])
  assert.match(status.join("\n"), /#12 waits for worker-9 to release its claim on #7/u)
  w.comments[7].push(by("maintainer", "Released by worker-9.\n\n<!-- ouro-claim-release: worker-9 -->", "02:15", 5))
  assert.deepEqual(await w.offers("02:21"), [HELPER])
})

test("a successor's receipt counts after the drain moves to another session, and a failure there is offered to the new one", async () => {
  const moved = "99999999-1111-4222-8333-444455556666"
  for (const [error, expected] of [[undefined, []], ["session archived", [moved]]]) {
    const w = await heldDraft()
    w.commits = [commit(null, "00:20")]
    w.end("h7:build", "h8:review")
    const [offer] = (await w.poll("02:10")).wakes
    w.config(["h7:build", "h8:review"], { session: moved })
    assert.equal(w.ack(offer, "02:11", error).changed, true)
    assert.equal(w.state().targetGone, undefined, "the new session isn't gone")
    assert.deepEqual(await w.offers("02:21"), expected)
  }
})

test("a successor's lost receipt repeats the same offer to the same session", async () => {
  const w = await heldDraft()
  w.end("h7:build", "h8:review")
  w.ack((await w.poll("02:10")).wakes[0], "02:11", "session archived")
  const { wakes } = await w.poll("02:15")
  assert.deepEqual((await w.poll("02:26")).wakes, wakes)
  assert.equal(wakes[0].session, DRAIN.session)
})

test("the drain's wake says what keeps a draft back when its issue's hold ends first", async () => {
  const w = await heldDraft()
  await w.heldIssue(wait("h7:build"))
  w.end("h7:build")
  const [review] = (await w.poll("02:10")).wakes
  assert.match(review.message, /Draft #12 already has the work for #7\. Desk hasn't offered it to anybody, because it waits for h8:review/u)
})

test("an issue with a hold line and no time stops the offer, and isn't a wait the drain is asked to review", async () => {
  const w = await heldDraft()
  await w.heldIssue("Hold: h9:sign")
  w.end("h7:build", "h8:review")
  assert.deepEqual(await w.offers("02:10"), [])
  assert.match((await w.poll("02:11")).status.join("\n"), /#12 has another wait or a waiting label on #7/u)
})

test("no successor is offered a draft while the drain's own session is being replaced", async () => {
  const w = await heldDraft()
  w.commits = [commit(null, "00:20")]
  w.end("h7:build", "h8:review")
  const states = readDrainStates(w.paths.state)
  states[REPO].targetGone = { session: DRAIN.session, reason: "session archived", at: iso("02:05"), candidate: { startedAt: iso("02:06") } }
  writeFileSync(w.paths.state, JSON.stringify(states))
  assert.ok(!(await w.poll("02:10")).wakes.some(({ id }) => id.startsWith("draft-")))
})

test("a candidate who also wrote the draft waits for verification before taking work", async () => {
  const w = await heldDraft()
  w.config(["h7:build", "h8:review"], { alertSession: HELPER })
  const states = readDrainStates(w.paths.state)
  states[REPO].targetGone = { session: DRAIN.session, candidate: { session: AUTHOR.toUpperCase() }, error: "waiting for reply" }
  writeFileSync(w.paths.state, JSON.stringify(states))
  const poll = time => pollDrains({ paths: w.paths, connect: async () => w.api, now: at(time), ackCommand: [], recover: () => {} })
  assert.deepEqual((await poll("02:10")).wakes, [])
  const { wakes } = await poll("02:40")
  assert.deepEqual(wakes.map(wake => wake.session), [HELPER])
  assert.match(wakes[0].message, /A draft has waited since .*verify the first reply/u)
})

test("closing a draft or restoring its hold ends its wait for a candidate who wrote it", async () => {
  for (const closed of [true, false]) {
    const w = await heldDraft()
    const ready = () => w.config(["h7:build", "h8:review"], { alertSession: HELPER })
    ready()
    const states = readDrainStates(w.paths.state)
    states[REPO].targetGone = { session: DRAIN.session, candidate: { session: AUTHOR }, error: "waiting for reply" }
    writeFileSync(w.paths.state, JSON.stringify(states))
    const poll = time => pollDrains({ paths: w.paths, connect: async () => w.api, now: at(time), ackCommand: [], recover: () => {} })
    assert.deepEqual((await poll("02:10")).wakes, [])
    if (closed) {
      w.draft.state = "closed"
      w.changed("02:15")
    } else w.config(["h7:build"], { alertSession: HELPER })
    await poll("02:16")
    assert.equal(w.state().owed, undefined)
    ready()
    assert.deepEqual((await poll("02:42")).wakes, [])
    const { wakes } = await poll("03:12")
    assert.deepEqual(wakes.map(wake => wake.session), closed ? [] : [HELPER])
  }
})

test("a late draft confirmation ends the initial wait only for delivery to the successor", async () => {
  for (const [author, error] of [[null, undefined], [null, "not delivered"], [AUTHOR, undefined]]) {
    const w = await heldDraft()
    w.commits = [commit(author, "00:20")]
    w.end("h7:build", "h8:review")
    const states = readDrainStates(w.paths.state)
    states[REPO].successor = { from: DRAIN.session, to: HELPER, predecessor: DRAIN.session, unmet: true, handovers: [{ session: DRAIN.session, owed: true }] }
    writeFileSync(w.paths.state, JSON.stringify(states))
    const [wake] = (await w.poll("02:10")).wakes
    w.ack(wake, "02:11", "held: this issue batch was already claimed")
    assert.equal(w.state().successor.unmet, true)
    assert.equal(w.ack(wake, "02:12", error).changed, true)
    assert.equal(w.state().successor.unmet, author || error ? true : undefined)
  }
})

test("a draft cannot start a successor before handover, even if the author is a previous drain; other authors keep working", async () => {
  for (const author of [null, DRAIN.session, HELPER, AUTHOR]) {
    const w = await heldDraft()
    w.commits = [commit(author, "00:20")]
    w.end("h7:build", "h8:review")
    const states = readDrainStates(w.paths.state)
    states[REPO].successor = { from: DRAIN.session, to: HELPER, predecessor: DRAIN.session, unmet: true, handovers: [{ session: DRAIN.session, owed: true }] }
    const env = { COPILOT_HOME: path.dirname(w.paths.state), XDG_STATE_HOME: path.dirname(w.paths.state) }
    const dir = path.join(env.COPILOT_HOME, "session-state", DRAIN.session)
    mkdirSync(dir, { recursive: true })
    writeFileSync(path.join(dir, `inuse.${process.pid}.lock`), "")
    const events = path.join(dir, "events.jsonl")
    writeFileSync(events, "")
    utimesSync(events, at("02:09") / 1000, at("02:09") / 1000)
    const poll = time => pollDrains({ paths: w.paths, env, connect: async () => w.api, now: at(time), ackCommand: [], recover: () => {} })
    if (author === HELPER) {
      // This draft was already waiting for the same candidate before its first reply was verified.
      w.config(["h7:build", "h8:review"], { alertSession: AUTHOR, everySeconds: 600 })
      const waiting = w.state()
      waiting.targetGone = { session: DRAIN.session, candidate: { session: HELPER }, error: "waiting for reply" }
      writeFileSync(w.paths.state, JSON.stringify({ [REPO]: waiting }))
      assert.deepEqual((await poll("02:10")).wakes, [])
      const verified = w.state()
      delete verified.targetGone
      verified.successor = states[REPO].successor
      writeFileSync(w.paths.state, JSON.stringify({ [REPO]: verified }))
      assert.deepEqual((await poll("02:11")).wakes, [], "verification between inventories")
      utimesSync(events, at("02:40") / 1000, at("02:40") / 1000)
      const [alert] = (await poll("02:40")).wakes
      assert.equal(alert.session, AUTHOR)
      assert.match(alert.message, /A draft has waited since 2026-12-27T02:10:00\.000Z.*still working/u)
      continue
    }
    writeFileSync(w.paths.state, JSON.stringify(states))
    const { wakes } = await poll("02:10")
    if (author === AUTHOR) {
      assert.deepEqual(wakes.map(wake => wake.session), [AUTHOR])
      w.ack(wakes[0], "02:10")
      assert.ok(w.state().successor.unmet)
      continue
    }
    assert.deepEqual(wakes, [])
    const folder = path.join(drainsHome({ env }), "replaced", DRAIN.session)
    mkdirSync(folder, { recursive: true })
    const checkpoint = path.join(folder, "acme--widgets.md")
    writeFileSync(checkpoint, "Review #12")
    const [offer] = (await poll("02:11")).wakes.filter(wake => wake.id.startsWith("draft-"))
    assert.equal(offer.session, HELPER)
    assert.ok(offer.message.includes(checkpoint))
    w.ack(offer, "02:12")
    assert.equal(w.state().successor.unmet, undefined)
    assert.ok(!(await poll("02:13")).wakes.some(wake => wake.id.startsWith("draft-")))
  }
})

test("a failed start alerts the owner even if only a draft is waiting", async () => {
  const w = await heldDraft()
  w.commits = [commit(null, "00:20")]
  w.config(["h7:build", "h8:review"], { alertSession: HELPER })
  const [offer] = (await w.poll("02:10")).wakes
  w.ack(offer, "02:11", "session archived")
  const poll = time => pollDrains({ paths: w.paths, connect: async () => w.api, now: at(time), ackCommand: [], recover: () => {} })
  const { wakes } = await poll("02:42")
  assert.deepEqual(wakes.map(wake => wake.session), [HELPER])
  assert.match(wakes[0].message, /A draft has waited since 2026-12-27T02:11:00\.000Z/u)
  w.ack(wakes[0], "02:43")
  assert.deepEqual((await poll("02:44")).wakes, [])
})

test("mixed draft and issue refusals keep the surviving work's wait in either receipt order", async () => {
  for (const draftFirst of [true, false]) {
    const w = await heldDraft()
    w.commits = [commit(null, "00:20")]
    w.config(["h7:build", "h8:review"], { alertSession: HELPER })
    const issue = { number: 2, title: "Fix a widget", state: "open", body: "", created_at: iso("02:06"), updated_at: iso("02:06"), comments: 0 }
    w.delta = { issues: [issue] }
    const { wakes } = await w.poll("02:10")
    assert.equal(wakes.length, 2)
    const env = { COPILOT_HOME: path.dirname(w.paths.state), XDG_STATE_HOME: path.dirname(w.paths.state) }
    const dir = path.join(env.COPILOT_HOME, "session-state", DRAIN.session)
    mkdirSync(dir, { recursive: true })
    writeFileSync(path.join(dir, `inuse.${process.pid}.lock`), "")
    const events = path.join(dir, "events.jsonl")
    writeFileSync(events, "")
    utimesSync(events, at("02:10") / 1000, at("02:10") / 1000)
    const recover = input => recoverDrainTarget({ ...input, readSetup: () => ({}), start: () => assert.fail("started before handover") })
    for (const wake of draftFirst ? wakes.reverse() : wakes) {
      w.ack(wake, "02:11", "session archived")
      recover({ paths: w.paths, env, repo: REPO, now: at("02:11") })
    }
    w.delta = { issues: [{ ...issue, title: "Edited", state: draftFirst ? "open" : "closed", updated_at: iso("02:20") }] }
    if (draftFirst) w.delta.issues.push({ ...w.draft, state: "closed", pull_request: {}, updated_at: iso("02:20") })
    utimesSync(events, at("02:42") / 1000, at("02:42") / 1000)
    const out = await pollDrains({ paths: w.paths, env, connect: async () => w.api, now: at("02:42"), ackCommand: [], recover })
    assert.deepEqual(out.wakes.map(wake => wake.session), [HELPER])
    const survivor = draftFirst ? "1 issue" : "A draft"
    assert.ok(out.wakes[0].message.includes(`${survivor} has waited since 2026-12-27T02:11:00.000Z`), out.wakes[0].message)
  }
})

test("a receipt for a draft nobody knows changes nothing", async () => {
  const w = await heldDraft()
  assert.equal(w.ack({ id: `draft-${"0".repeat(16)}`, session: AUTHOR }, "02:10").changed, false)
  writeFileSync(w.paths.state, "{}")
  assert.equal(w.ack({ id: `draft-${"0".repeat(16)}`, session: AUTHOR }, "02:10").changed, false)
})

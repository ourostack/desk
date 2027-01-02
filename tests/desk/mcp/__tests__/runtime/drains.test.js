// Issue drains: what the poll records, what it ignores and what it hands a runner to deliver. The GitHub side is a fake; every
// state and config file lives under a temporary root.
import assert from "node:assert/strict"
import { createHash, randomUUID } from "node:crypto"
import childProcess, { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import * as os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { mkTempRoot } from "../_temp_roots.js"
import { removeTreeSync } from "../_remove_tree.js"
import {
  ackWake, connectGithub, ghCliEnv, DRAIN_STATUS_MARKER, drainPaths, drainsHome, drainReport, deskInUse, drainStatusLines, installLauncher, parseDrainConfig, pollDrain, pollDrains, quotaHold, quotaLines, recoverDrainTarget, startSuccessor as launchSuccessor, successorKickoff,
  openPull, readDrainConfig, readDrainStates, wakeId, wakeMessage, whyOf,
} from "../../../../../plugins/desk/mcp/src/runtime/drains.js"
import { runDrainsCli } from "../../../../../plugins/desk/mcp/src/runtime/drains-cli.js"
import { launch } from "../../../../../plugins/desk/mcp/scripts/drains-launcher.mjs"
import { causeObservation } from "../../../../../plugins/desk/mcp/src/runtime/drain-causes.js"
import { claimText, includeClaims, readClaim } from "../../../../../plugins/desk/mcp/src/runtime/issue-claims.js"
import { issueWaits, priorReviewEdit } from "../../../../../plugins/desk/mcp/src/runtime/issue-waits.js"
import { sessionSetup } from "../../../../../plugins/desk/mcp/src/runtime/successor-setup.cjs"

const SCRIPT = fileURLToPath(new URL("../../../../../plugins/desk/mcp/scripts/drains.js", import.meta.url))
const DRAIN = { repo: "acme/widgets", session: "58fbd57e-e371-4169-b013-2f413ab4a046", account: "maintainer" }
const NOW = Date.parse("2026-11-13T06:00:00Z")
const HOUR = 3_600_000

const issue = (number, updated_at, title = `Issue ${number}`, body = "body") => ({ number, title, updated_at, body })
const ordinaryWake = issues => `New or changed issues in ${DRAIN.repo}: ${issues}. Drain them. Open the \`draining-issues\` skill and follow it before you answer. An issue or comment written by a bot can still be work. If this machine can't do it, say on the issue what it needs. "No action" in this chat reaches nobody. ${openPull(DRAIN.repo)}`
const T = (minute) => `2026-11-13T01:${String(minute).padStart(2, "0")}:00Z`
const seenAt = (updatedAt) => ({ updatedAt, digest: /^[0-9a-f]{16}$/u })
const statusComment = (id, updated_at, login = "maintainer") => ({ id, body: `Triaged.\n${DRAIN_STATUS_MARKER}`, updated_at, user: { login } })
const labelEvent = (created_at, label, event = "labeled") => ({ id: 1, event, created_at, label: { name: label } })

function matches(actual, expected) {
  for (const [key, want] of Object.entries(expected)) {
    if (want instanceof RegExp) assert.match(actual[key], want)
    else if (want !== null && typeof want === "object") matches(actual[key], want)
    else assert.equal(actual[key], want, key)
  }
}

const noClaims = async () => ({ refs: {} })

// One drain, a fake GitHub and a runner that delivers every wake the poll prints and reports back with its `done` command.
async function world(issues, { comments = {}, events = {}, drain = DRAIN } = {}) {
  const dir = await mkTempRoot("desk-drains-")
  const paths = { config: path.join(dir, "config.json"), state: path.join(dir, "state.json") }
  const w = { issues, paths, sent: [], refuse: null, calls: { comments: [] } }
  w.comments = async (_repo, n) => comments[n] ?? []
  w.events = async (_repo, n) => events[n] ?? []
  w.timeline = async () => []
  w.pull = async () => ({})
  w.api = {
    login: "maintainer",
    openIssues: async () => w.issues,
    openPulls: async () => [],
    comments: async (...args) => { w.calls.comments.push(args); return w.comments(...args) },
    issueEvents: (...args) => w.events(...args),
    timeline: (...args) => w.timeline(...args),
    pull: (...args) => w.pull(...args),
    claimRefs: noClaims,
    get: async route => {
      if (route.includes("/pulls?state=closed")) return { body: [] }
      const row = w.issues.find(item => item.number === Number(route.split("/").at(-1)))
      if (!row) throw Object.assign(new Error("GitHub answered HTTP 404"), { status: 404 })
      return { body: { state: "open", labels: [], assignees: [], comments: 0, ...row } }
    },
  }
  w.connect = async () => w.api
  writeFileSync(paths.config, JSON.stringify({ drains: [drain] }))
  w.state = () => readDrainStates(paths.state)[drain.repo]
  w.poll = async (at = NOW) => {
    const out = await pollDrains({ paths, connect: (...args) => w.connect(...args), now: at, ackCommand: ["node", "drains.js"] })
    for (const wake of out.wakes) {
      w.sent.push([wake.session, wake.message])
      const refused = w.refuse
      w.refuse = null
      ackWake({ paths, repo: wake.repo, wake: wake.id, error: refused ?? undefined, now: at })
    }
    return out
  }
  return w
}

test("records what is already open on the first poll without waking anyone", async () => {
  const w = await world([issue(1, "2026-11-13T01:00:00Z"), issue(2, "2026-11-13T02:00:00Z")])
  const out = await w.poll()
  assert.deepEqual(out.wakes, [])
  matches(w.state(), { seeded: true, openCount: 2, pending: [], seen: { 1: seenAt("2026-11-13T01:00:00Z"), 2: seenAt("2026-11-13T02:00:00Z") } })
})

test("wakes once per new or changed issue revision and never again for the same one", async () => {
  const w = await world([issue(1, "2026-11-13T01:00:00Z")])
  await w.poll()
  w.issues.push(issue(2, "2026-11-13T03:00:00Z", "New thing"))
  await w.poll()
  assert.deepEqual(w.sent, [[DRAIN.session, ordinaryWake("#2 New thing (new issue)")]])
  await w.poll()
  assert.equal(w.sent.length, 1)
  w.issues[0] = issue(1, "2026-11-13T04:00:00Z", "Issue 1", "edited")
  await w.poll()
  assert.equal(w.sent.length, 2)
  matches(w.state(), { lastWakeCount: 1, lastWakeAt: new Date(NOW).toISOString() })
  assert.deepEqual(w.state().pending, [])
})

test("batches every change from one poll into a single message, and keeps a closed issue's marker, flagged gone", async () => {
  const w = await world([issue(1, "2026-11-13T01:00:00Z"), issue(9, "2026-11-13T01:00:00Z")])
  await w.poll()
  w.issues.splice(0, 2, issue(1, "2026-11-13T05:00:00Z", "One\nwith\nlines"), issue(3, "2026-11-13T05:01:00Z"), issue(4, "2026-11-13T05:02:00Z"))
  await w.poll()
  assert.deepEqual(w.sent, [[DRAIN.session, ordinaryWake("#1 One with lines (title or body edited), #3 Issue 3 (new issue), #4 Issue 4 (new issue)")]])
  assert.deepEqual(Object.keys(w.state().seen), ["1", "3", "4", "9"])
  matches(w.state().seen["9"], { updatedAt: "2026-11-13T01:00:00Z", goneAt: NOW })
})

test("does not wake for the drain's own status comment, matched by marker, author and revision", async () => {
  const w = await world([issue(1, T(0))])
  await w.poll()
  w.issues[0] = issue(1, T(5))
  w.comments = async () => [statusComment(10, T(5), "MaintAiner")]
  await w.poll()
  assert.deepEqual(w.sent, [])
  assert.deepEqual(w.calls.comments.at(-1), [DRAIN.repo, 1, T(0)])
  matches(w.state().seen["1"], seenAt(T(5)))
})

test("a poll reads its changed issues' comments, events and cross-references in one GraphQL read, and over REST only what that read can't answer whole", async () => {
  const w = await world([1, 2, 3, 4, 5, 6, 7].map((n) => issue(n, T(0))))
  await w.poll()
  const rest = []
  const bot = { id: 61, user: { login: "ci[bot]", type: "Bot" }, body: "Build passed in run 2.", created_at: T(5), updated_at: T(5) }
  w.comments = async (_repo, n) => { rest.push(`comments ${n}`); return n === 6 ? [bot] : [] }
  w.events = async (_repo, n) => { rest.push(`events ${n}`); return [] }
  w.timeline = async (_repo, n) => { rest.push(`timeline ${n}`); return n === 3 ? [reference(77, { pull_request: {} })] : [] }
  w.pull = async (_repo, n) => { rest.push(`pull ${n}`); return {} }
  const asked = []
  const reference = (number, extra = {}) => ({ event: "cross-referenced", created_at: T(5), source: { type: "issue", issue: { number, body: "", repository_url: `https://api.github.com/repos/${DRAIN.repo}`, labels: [], ...extra } } })
  const whole = { since: "", commentsWhole: true, commentsFloor: null, eventsWhole: true, events: [], references: [], heads: [] }
  w.api.newsOf = async (repo, items) => {
    asked.push([repo, items])
    return new Map([
      [1, { ...whole, since: items[0].since, comments: [{ id: 9, user: { login: "someone", type: "User" }, body: "Still broken.", created_at: T(5), updated_at: T(5) }] }],
      [2, { ...whole, since: items[1].since, comments: [], events: [labelEvent(T(5), "bug")] }],
      [3, { ...whole, since: items[2].since, comments: [], commentsWhole: false, commentsFloor: null, eventsWhole: false }],
      [4, { ...whole, since: items[3].since, comments: [], references: [reference(12, { pull_request: {} })], heads: [[`${DRAIN.repo}#12`, "drain/4"]] }],
      [5, { ...whole, since: items[4].since, comments: [], references: [reference(40)] }],
      // More comments than one page: UPDATED_AT DESC reaches before T(0) (`commentsFloor: "2026-11-13T00:55:00Z"`), so both the new bot comment and its contiguous earlier comment (from before T(0)) are answered without REST.
      [6, { ...whole, since: items[5].since, commentsWhole: false, commentsFloor: "2026-11-13T00:55:00Z", comments: [{ ...bot, id: 60, body: "Build passed in run 1.", created_at: "2026-11-13T00:58:00Z", updated_at: "2026-11-13T00:58:00Z" }, bot] }],
      [7, { ...whole, since: items[6].since, comments: [], references: [reference(41, { repository_url: "https://api.github.com/repos/other/repo" })] }],
    ])
  }
  w.issues = [1, 2, 3, 4, 5, 6, 7].map((n) => issue(n, T(5)))
  await w.poll()
  assert.deepEqual(asked, [[DRAIN.repo, [1, 2, 3, 4, 5, 6, 7].map((number) => ({ number, since: "2026-11-13T00:58:59Z" }))]], "one read for every changed issue, from a minute (and a second: GraphQL's since leaves its own second out) before it was last seen")
  assert.deepEqual(w.sent, [[DRAIN.session, ordinaryWake("#1 Issue 1 (comment 9 by someone), #2 Issue 2 (labeled bug), #3 Issue 3 (cross-reference from acme/widgets#77), #5 Issue 5 (cross-reference from acme/widgets#40), #7 Issue 7 (cross-reference from other/repo#41)")]])
  assert.deepEqual(rest, ["comments 3", "events 3", "timeline 3", "pull 77", "comments 3", "comments 77", "comments 40", "comments 41"], "over REST only what the read can't answer whole (#3's page-limited comments and events, a pull request it didn't name) and other issues' comments; #6's >100-comment page, a drain pull request's branch, and a bot's previous comment within the contiguous tail all come from GraphQL")
  rest.length = 0
  w.api.graphqlQuota = () => ({ remaining: 10, limit: 5000, reset: NOW / 1000 + 600 })
  w.issues = [issue(1, T(9)), ...[2, 3, 4, 5, 6, 7].map((n) => issue(n, T(5)))]
  asked.length = 0
  await w.poll()
  assert.deepEqual([asked, rest], [[], ["comments 1", "events 1", "timeline 1"]], "a GraphQL quota at its reserve reads nothing over GraphQL")
  w.api.graphqlQuota = () => ({ remaining: 5000, limit: 5000, reset: NOW / 1000 + 600 })
  let failed = 0
  w.api.newsOf = async () => { failed += 1; throw new Error("refused") }
  w.issues = [issue(1, T(12)), ...[2, 3, 4, 5, 6, 7].map((n) => issue(n, T(5)))]
  rest.length = 0
  await w.poll()
  assert.deepEqual([failed, rest], [1, ["comments 1", "events 1", "timeline 1"]], "a GraphQL read that fails leaves REST to answer, as before")
})

test("does not wake when the drain's label changes land after its status comment, nor when it edits that comment again", async () => {
  const w = await world([issue(1, T(0))])
  await w.poll()
  w.issues[0] = issue(1, T(7))
  w.comments = async () => [statusComment(10, T(5))]
  w.events = async () => [labelEvent(T(6), "drain: in progress"), labelEvent(T(7), "drain: triaged", "unlabeled")]
  await w.poll()
  w.issues[0] = issue(1, T(9))
  w.comments = async () => [statusComment(10, T(9))]
  w.events = async () => []
  await w.poll()
  w.issues[0] = issue(1, T(12))
  w.comments = async () => []
  w.events = async () => [labelEvent(T(12), "drain: triaged")]
  await w.poll()
  assert.deepEqual(w.sent, [])
  matches(w.state().seen["1"], seenAt(T(12)))
})

test("wakes once for someone else's comment next to the drain's own, and not again on the next poll", async () => {
  const w = await world([issue(1, T(0))])
  await w.poll()
  w.issues[0] = issue(1, T(8))
  w.comments = async () => [statusComment(10, T(8)), { id: 11, body: "me too", updated_at: T(8), user: { login: "someone" } }]
  await w.poll()
  assert.equal(w.sent.length, 1)
  await w.poll()
  await w.poll()
  assert.equal(w.sent.length, 1)
})

for (const [name, comments] of [
  ["a comment by the same account without the marker", [{ id: 1, body: "Ari says hi", updated_at: T(5), user: { login: "maintainer" } }]],
  ["a marked comment by someone else", [{ id: 1, body: DRAIN_STATUS_MARKER, updated_at: T(5), user: { login: "someone" } }]],
  ["a comment with no author", [{ id: 1, body: DRAIN_STATUS_MARKER, updated_at: T(5) }]],
  ["an external comment beside the status comment", [{ id: 1, body: "me too", updated_at: T(3), user: { login: "someone" } }, statusComment(2, T(5))]],
]) {
  test(`still wakes for ${name}`, async () => {
    const w = await world([issue(1, T(0))])
    await w.poll()
    w.issues[0] = issue(1, T(5))
    w.comments = async () => comments
    await w.poll()
    assert.equal(w.sent.length, 1)
  })
}

for (const [name, changed, events] of [
  ["a title edit", issue(1, T(5), "Renamed"), []],
  ["a body edit", issue(1, T(5), "Issue 1", "new body"), []],
  ["a reopen", issue(1, T(5)), [{ id: 1, event: "reopened", created_at: T(5) }]],
  ["a label outside the drain's own", issue(1, T(5)), [labelEvent(T(5), "bug")]],
  ["a label removed outside the drain's own", issue(1, T(5)), [labelEvent(T(5), "wontfix", "unlabeled")]],
]) {
  test(`still wakes for ${name}, once`, async () => {
    const w = await world([issue(1, T(0))], { events: { 1: events } })
    await w.poll()
    w.issues[0] = changed
    await w.poll()
    assert.equal(w.sent.length, 1)
    await w.poll()
    assert.equal(w.sent.length, 1)
  })
}

for (const [name, comments, events] of [
  ["a status comment older than the issue's last change", [statusComment(10, T(3))], []],
  ["a comment from before the recorded revision", [statusComment(10, T(0))], []],
  ["a close and the drain's labels", [], [{ id: 1, event: "closed", created_at: T(5) }, labelEvent(T(5), "drain: triaged")]],
  ["events from before the recorded revision", [], [{ id: 1, event: "reopened", created_at: T(0) }, labelEvent(T(0), "bug")]],
  ["a change with no comment and no event", [], []],
]) {
  test(`does not wake for ${name}`, async () => {
    const w = await world([issue(1, T(0))], { comments: { 1: comments }, events: { 1: events } })
    await w.poll()
    w.issues[0] = issue(1, T(5))
    await w.poll()
    assert.deepEqual(w.sent, [])
  })
}

for (const [name, label, minutes, woken] of [
  ["a label applied seconds after the issue was opened", "site-alert", 0.5, 0],
  ["a label applied minutes after the issue was opened", "site-alert", 5, 1],
]) {
  test(`${name} ${woken ? "still wakes" : "folds into the new-issue wake"}`, async () => {
    const opened = Date.parse(T(0))
    const filed = { ...issue(1, T(0)), created_at: T(0) }
    const w = await world([], { events: { 1: [labelEvent(new Date(opened + minutes * 60_000).toISOString(), label)] } })
    await w.poll()
    w.issues.push(filed)
    await w.poll(NOW)
    assert.equal(w.sent.length, 1)
    assert.match(w.sent[0][1], /new issue/u)
    w.issues[0] = { ...filed, updated_at: T(5) }
    await w.poll(NOW + 1000)
    assert.equal(w.sent.length, 1 + woken)
  })
}

test("never wakes for a closed issue the drain handled, and drops its waiting event", async () => {
  const w = await world([issue(1, T(0)), issue(2, T(0))])
  await w.poll()
  w.issues.splice(0, 2, issue(1, T(5), "Issue 1", "edited"), issue(2, T(5), "Issue 2", "edited"))
  w.refuse = "queued behind the app"
  await w.poll()
  assert.deepEqual(w.state().pending.map((event) => event.number), [1, 2])
  w.issues.splice(0, 1)
  await w.poll()
  assert.deepEqual(w.sent.at(-1), [DRAIN.session, ordinaryWake("#2 Issue 2 (title or body edited)")])
  w.issues.length = 0
  await w.poll()
  await w.poll()
  assert.equal(w.sent.length, 2)
})

// Cross-references live in the issue timeline, not the events feed. The poll reads the timeline only when an issue's `updated_at` moved
// and nothing else was news, and only a cross-reference that is not the drain's own work wakes the drain.
const sourceIssue = (number, extra = {}) => ({ number, repository_url: "https://api.github.com/repos/acme/widgets", ...extra })
const crossReference = (created_at, issueSource, id = 1) => ({ id, event: "cross-referenced", created_at, actor: { login: "maintainer" }, source: { type: "issue", issue: issueSource } })

async function quiet(extra = {}) {
  const w = await world([issue(1, T(0)), issue(2, T(0))])
  await w.poll()
  w.issues[0] = issue(1, T(5))
  w.comments = async (repo, n) => (n === 1 || !extra.comments ? [] : extra.comments(repo, n))
  w.timeline = extra.timeline ?? (async () => [])
  w.pull = extra.pull ?? (async () => ({ head: { ref: "feature/x" } }))
  return w
}

test("the drain's marked status comment followed two seconds later by its own drain: label wakes nobody, however the polls fall around them, and the marker advances", async () => {
  const created = "2026-11-13T20:51:13Z"
  const commentAt = "2026-11-14T01:11:27Z"
  const labelAt = "2026-11-14T01:11:29Z"
  const marked = statusComment(6869126791, commentAt, "maintainer")
  const label = labelEvent(labelAt, "drain: triaged")
  const cases = [
    ["one poll after both", [], created, [marked], [label]],
    ["a poll between the comment and the label", [commentAt], commentAt, [marked], [label]],
    ["a poll that saw the comment but not yet the label event", [], labelAt, [marked], []],
    ["a poll that saw the new updated_at before either record could be listed", [], labelAt, [], []],
  ]
  for (const [name, between, updatedAt, comments, events] of cases) {
    const w = await world([issue(890, created)])
    await w.poll()
    for (const at of between) {
      w.issues[0] = issue(890, at)
      w.comments = async () => [marked]
      w.events = async () => []
      await w.poll()
      matches(w.state().seen["890"], seenAt(at))
    }
    w.issues[0] = issue(890, updatedAt)
    w.comments = async (_repo, _n, since) => comments.filter((comment) => comment.updated_at > since)
    w.events = async () => events
    const out = await w.poll()
    assert.deepEqual(out.wakes, [], name)
    assert.deepEqual(w.state().pending, [], name)
    matches(w.state().seen["890"], seenAt(updatedAt))
    // The next poll, with the label listed too and nothing newer, is quiet as well.
    w.issues[0] = issue(890, labelAt)
    w.comments = async () => [marked]
    w.events = async () => [label]
    assert.deepEqual((await w.poll()).wakes, [], name)
    matches(w.state().seen["890"], seenAt(labelAt))
  }
})

test("an issue the drain filed or already triaged is seen on arrival: a drain: label or the status marker in its body, then only the drain's own marked activity, wakes nobody", async () => {
  const filed = [
    ["a drain: label already applied", { labels: [{ name: "Drain: triaged" }, { name: "bug" }] }],
    ["the status marker in the body", { body: `Filed by the drain.\n${DRAIN_STATUS_MARKER}` }],
  ]
  for (const [name, extra] of filed) {
    const w = await world([issue(1, T(0))])
    await w.poll()
    w.issues.push({ ...issue(2, T(5)), ...extra })
    w.comments = async (_repo, n) => (n === 2 ? [statusComment(7, T(5))] : [])
    w.events = async (_repo, n) => (n === 2 ? [labelEvent(T(5), "drain: triaged")] : [])
    assert.deepEqual((await w.poll()).wakes, [], name)
    matches(w.state().seen["2"], seenAt(T(5)))
    // The drain's own status comment afterwards is quiet too; someone else's comment is news.
    w.issues[1] = { ...w.issues[1], updated_at: T(7) }
    w.comments = async (_repo, n) => (n === 2 ? [statusComment(7, T(5)), statusComment(8, T(7))] : [])
    assert.deepEqual((await w.poll()).wakes, [], name)
    w.issues[1] = { ...w.issues[1], updated_at: T(9) }
    w.comments = async (_repo, n) => (n === 2 ? [{ id: 9, body: "me too", updated_at: T(9), user: { login: "someone" } }] : [])
    const out = await w.poll()
    assert.equal(out.wakes[0].events[0].why, "comment 9 by someone", name)
  }
  // Any other new issue still wakes: no labels, a label outside the namespace, a label with no name.
  for (const extra of [{}, { labels: [{ name: "bug" }] }, { labels: [{}] }, { labels: [null] }, { body: undefined }]) {
    const w = await world([issue(1, T(0))])
    await w.poll()
    w.issues.push({ ...issue(2, T(5)), ...extra })
    assert.equal((await w.poll()).wakes[0].events[0].why, "new issue", JSON.stringify(extra))
  }
})

const S = (second, minute = 5) => `2026-11-13T01:${String(minute).padStart(2, "0")}:${String(second).padStart(2, "0")}Z`
const lifecycle = (event, created_at, actor = "maintainer", extra = {}) => ({ id: 1, event, created_at, ...(actor ? { actor: { login: actor } } : {}), ...extra })
const claimLabel = (created_at, actor = "maintainer") => lifecycle("labeled", created_at, actor, { label: { name: "drain: in progress" } })

test("a reopen that is the drain claiming the issue (its own drain: label change within a minute) wakes nobody; any other reopen does", async () => {
  const cases = [
    ["the claim label, then the reopen two seconds later", [claimLabel(S(22)), lifecycle("reopened", S(24))], false],
    ["the reopen, then the claim label", [lifecycle("reopened", S(22)), claimLabel(S(24))], false],
    ["a drain: label removal beside the reopen", [lifecycle("unlabeled", S(22), "maintainer", { label: { name: "drain: triaged" } }), lifecycle("reopened", S(24))], false],
    ["a reopen by someone else beside the drain's label", [claimLabel(S(22)), lifecycle("reopened", S(24), "someone")], true],
    ["a reopen by the drain beside someone else's drain: label", [claimLabel(S(22), "someone"), lifecycle("reopened", S(24))], true],
    ["a drain: label from two minutes earlier", [claimLabel(S(22, 3)), lifecycle("reopened", S(24))], true],
    ["a reopen with no actor", [claimLabel(S(22)), lifecycle("reopened", S(24), null)], true],
    ["a claim label with no actor", [claimLabel(S(22), null), lifecycle("reopened", S(24))], true],
    ["a reopen with no claim at all", [lifecycle("reopened", S(24))], true],
  ]
  for (const [name, events, wakes] of cases) {
    const w = await world([issue(1, T(0))])
    await w.poll()
    w.issues[0] = issue(1, S(24))
    w.events = async () => events
    const out = await w.poll()
    assert.equal(out.wakes.length, wakes ? 1 : 0, name)
    if (wakes) assert.equal(out.wakes[0].events[0].why, "reopened", name)
    matches(w.state().seen["1"], seenAt(S(24)))
  }
  // A poll that fell between the claim label and the reopen still sees the label.
  const w = await world([issue(1, T(0))])
  await w.poll()
  w.issues[0] = issue(1, S(23))
  w.events = async () => [claimLabel(S(22))]
  assert.deepEqual((await w.poll()).wakes, [])
  w.issues[0] = issue(1, S(24))
  w.events = async () => [claimLabel(S(22)), lifecycle("reopened", S(24))]
  assert.deepEqual((await w.poll()).wakes, [])
})

test("a commit that references the issue from a drain branch (a referenced event) wakes nobody, and the marker advances", async () => {
  const w = await world([issue(1, T(3))])
  await w.poll()
  w.issues[0] = issue(1, T(5))
  w.events = async () => [lifecycle("referenced", T(4), "maintainer", { commit_id: "6a0688fd", commit_url: "https://api.github.com/repos/acme/widgets/commits/6a0688fd" })]
  const out = await w.poll()
  assert.deepEqual(out.wakes, [])
  assert.deepEqual(w.state().pending, [])
  matches(w.state().seen["1"], seenAt(T(5)))
  // Another commit reference, later, wakes nobody either.
  w.issues[0] = issue(1, T(8))
  w.events = async () => [lifecycle("referenced", T(7), "maintainer", { commit_id: "b8d47b8e" })]
  assert.deepEqual((await w.poll()).wakes, [])
  matches(w.state().seen["1"], seenAt(T(8)))
})

test("an edit to the drain's own marked comment, whose created_at did not change, wakes nobody, and the marker advances", async () => {
  const w = await world([issue(1, T(3))])
  await w.poll()
  w.issues[0] = issue(1, T(5))
  const edited = { id: 6869127858, body: `Status.\n${DRAIN_STATUS_MARKER}`, created_at: T(1), updated_at: T(5), user: { login: "maintainer" } }
  w.comments = async (_repo, _n, since) => [edited].filter((comment) => comment.updated_at > since)
  const out = await w.poll()
  assert.deepEqual(out.wakes, [])
  assert.deepEqual(w.state().pending, [])
  matches(w.state().seen["1"], seenAt(T(5)))
  // Edited again later: still the drain's own.
  w.issues[0] = issue(1, T(9))
  edited.updated_at = T(9)
  assert.deepEqual((await w.poll()).wakes, [])
  matches(w.state().seen["1"], seenAt(T(9)))
})

test("state written by an earlier release is read as it is: a closed issue the drain unlabeled, and an open one it only commented on, stay quiet after the release", async () => {
  const w = await world([issue(1, T(0)), issue(2, T(0))])
  await w.poll()
  w.issues.splice(1, 1)
  await w.poll(NOW + 1000)
  // Rewrite the state the way an earlier release left it: no lastOkAt, no history, no seenAt on events.
  const states = JSON.parse(readFileSync(w.paths.state, "utf8"))
  delete states[DRAIN.repo].lastOkAt
  delete states[DRAIN.repo].history
  writeFileSync(w.paths.state, JSON.stringify(states))
  assert.equal(typeof states[DRAIN.repo].seen["2"].goneAt, "number")
  // After the release: the drain removed its label from the closed issue 2 and edited its marked comment; on the open issue 1 it commented and removed its label.
  w.issues[0] = issue(1, T(9))
  w.comments = async () => [statusComment(10, T(9))]
  w.events = async (_repo, n) => [{ id: 1, event: "closed", created_at: T(6) }, labelEvent(T(9), "drain: in progress", "unlabeled")].filter(() => n === 1 || n === 2)
  for (const step of [2, 3, 4]) assert.deepEqual((await w.poll(NOW + step * 1000)).wakes, [])
  assert.deepEqual(w.state().pending, [])
  assert.equal(typeof w.state().seen["2"].goneAt, "number", "the closed issue is still tracked as gone")
  matches(w.state().seen["1"], seenAt(T(9)))
  assert.equal(w.state().lastOkAt, new Date(NOW + 4000).toISOString())
})

test("the wake message says why each issue is news, and `why` reads the recorded reasons back, newest first, capped per drain", async () => {
  const w = await world([issue(1, T(0))])
  await w.poll()
  w.issues[0] = issue(1, T(5), "Issue 1", "edited")
  w.issues.push(issue(2, T(5)))
  await w.poll()
  assert.equal(w.sent[0][1], ordinaryWake("#1 Issue 1 (title or body edited), #2 Issue 2 (new issue)"))
  w.issues[0] = issue(1, T(9), "Issue 1", "edited again")
  await w.poll()
  const reasons = whyOf(readDrainStates(w.paths.state), DRAIN.repo, 1)
  assert.deepEqual(reasons.wakes.map((event) => event.why), ["title or body edited", "title or body edited"])
  assert.equal(reasons.waiting, false)
  matches(reasons.seen, seenAt(T(9)))
  assert.equal(reasons.note, undefined)
  // Nothing recorded for an issue that never woke, nor for a drain that does not exist.
  assert.match(whyOf(readDrainStates(w.paths.state), DRAIN.repo, 99).note, /no wake is recorded for acme\/widgets#99; each drain keeps its last 200 events/u)
  assert.deepEqual(whyOf({}, "x/y", 1), { repo: "x/y", number: 1, wakes: [], waiting: false, seen: null, note: "no wake is recorded for x/y#1; each drain keeps its last 200 events" })
  // The history keeps the newest 200 events, and an unacknowledged one shows as waiting.
  const many = await world([issue(1, T(0))])
  await many.poll()
  many.issues.push(...Array.from({ length: 205 }, (_unused, index) => issue(1000 + index, T(5))))
  many.refuse = "no answer"
  await many.poll()
  const states = readDrainStates(many.paths.state)
  assert.equal(states[DRAIN.repo].history.length, 200)
  assert.equal(whyOf(states, DRAIN.repo, 1000).wakes.length, 0)
  const last = whyOf(states, DRAIN.repo, 1204)
  assert.equal(last.waiting, true)
  assert.equal(last.wakes[0].why, "new issue")
})

test("`drains why owner/name#n` prints the recorded reasons", async () => {
  const dir = await mkTempRoot("desk-drains-")
  const config = path.join(dir, "config.json")
  const state = path.join(dir, "state.json")
  writeFileSync(config, JSON.stringify({ drains: [DRAIN] }))
  let updated = "2026-11-13T01:00:00Z"
  const connect = async () => ({ login: "x", claimRefs: noClaims, openIssues: async () => [issue(1, updated, "T", updated)], comments: async () => [], issueEvents: async () => [] })
  await cli(["poll", "--config", config, "--state", state], { connect, now: () => NOW })
  updated = "2026-11-13T02:00:00Z"
  await cli(["poll", "--config", config, "--state", state], { connect, now: () => NOW })
  updated = "2026-11-13T03:00:00Z"
  await cli(["poll", "--config", config, "--state", state], { connect, now: () => NOW, env: { ...process.env, DESK_DRAINS_RELEASE: "0123456789abcdef0123456789abcdef01234567" } })
  const asked = await cli(["why", "acme/widgets#1", "--state", state])
  assert.equal(asked.code, 0, asked.err)
  const printed = JSON.parse(asked.out)
  assert.equal(printed.wakes[0].why, "title or body edited")
  assert.match(printed.wakes[0].desk, /^\d+\.\d+\.\d+ 01234567$/u, "the launcher's own copy is named by its release commit")
  assert.match(printed.wakes[1].desk, /^\d+\.\d+\.\d+$/u, "the history says which Desk polled")
  assert.equal(printed.waiting, true)
  assert.equal(JSON.parse((await cli(["why", "acme/widgets#7", "--state", state])).out).wakes.length, 0)
  const bad = await cli(["why", "nonsense"])
  assert.equal(bad.code, 2)
  assert.match(bad.err, /owner\/name#123/u)
})

test("poll refuses an incomplete resume target before reading a drain", async () => {
  const bad = await cli(["poll", "--resume", "acme/widgets"])
  assert.equal(bad.code, 2)
  assert.equal(bad.out, "")
  assert.match(bad.err, /--resume owner\/name#123/u)
})

test("a named marker missing its timestamp defers that issue without losing a sibling wake", async () => {
  const w = await world([issue(1, T(0))])
  await w.poll()
  const state = w.state()
  delete state.seen[1].updatedAt
  writeFileSync(w.paths.state, JSON.stringify({ [DRAIN.repo]: state }))
  w.issues = [issue(1, T(1)), issue(2, T(1))]
  const poll = await w.poll()
  assert.match(poll.errors[0].error, /#1 /u)
  assert.deepEqual(poll.wakes[0].events.map(event => event.number), [2])
  assert.equal(w.state().seen[1].updatedAt, undefined)
})

test("self is resolved per repository from the account that polls it: a personal and a work drain in one poll", async () => {
  const dir = await mkTempRoot("desk-drains-")
  const paths = { config: path.join(dir, "config.json"), state: path.join(dir, "state.json") }
  const drains = [
    { repo: "acme/widgets", session: "58fbd57e-e371-4169-b013-2f413ab4a046", account: "personal" },
    { repo: "corp/tools", session: "48a0f0ab-56ad-406d-8831-5352815be337", account: "work-account" },
  ]
  writeFileSync(paths.config, JSON.stringify({ drains }))
  const logins = { personal: "ari", "work-account": "ari_corp" }
  const issues = { "acme/widgets": [issue(1, T(0))], "corp/tools": [issue(1, T(0))] }
  const comments = { "acme/widgets": [], "corp/tools": [] }
  const events = { "acme/widgets": [], "corp/tools": [] }
  const connect = async (account) => ({
    login: logins[account],
    claimRefs: noClaims, openIssues: async (repo) => issues[repo],
    comments: async (repo) => comments[repo],
    issueEvents: async (repo) => events[repo],
    timeline: async () => [],
    pull: async () => ({}),
  })
  const poll = (at = NOW) => pollDrains({ paths, connect, now: at, ackCommand: ["node", "drains.js"] })
  await poll()
  // Each repo's drain writes its own marked comment and label, as its own account: neither wakes.
  const own = (id, login, at = T(5)) => ({ id, body: `Triaged.\n${DRAIN_STATUS_MARKER}`, created_at: at, updated_at: at, user: { login } })
  issues["acme/widgets"] = [issue(1, T(5))]
  issues["corp/tools"] = [issue(1, T(5))]
  comments["acme/widgets"] = [own(10, "ari")]
  comments["corp/tools"] = [own(11, "ari_corp")]
  for (const repo of Object.keys(events)) events[repo] = [labelEvent(T(5), "drain: triaged")]
  const quietRound = await poll(NOW + 1)
  assert.deepEqual(quietRound.wakes, [])
  assert.deepEqual(quietRound.errors, [])
  // The same comments under the other repository's account are someone else's: each wakes.
  issues["acme/widgets"] = [issue(1, T(9))]
  issues["corp/tools"] = [issue(1, T(9))]
  comments["acme/widgets"] = [own(12, "ari_corp", T(9))]
  comments["corp/tools"] = [own(13, "ari", T(9))]
  const loudRound = await poll(NOW + 2)
  assert.deepEqual(loudRound.wakes.map((wake) => [wake.repo, wake.events[0].why]), [["acme/widgets", "comment 12 by ari_corp"], ["corp/tools", "comment 13 by ari"]])
})

test("a cross-reference from the drain's own marked comment, marked body or drain branch wakes nobody, and the marker still advances", async () => {
  const marked = (id, created_at, body = `Filed #1 as a follow-up.\n${DRAIN_STATUS_MARKER}`) => ({ id, body, created_at, updated_at: created_at, user: { login: "maintainer" } })
  const cases = [
    ["its marked comment on another issue, which names this one", crossReference(T(5), sourceIssue(9)), { comments: async (_repo, n) => (n === 9 ? [marked(50, T(5))] : []) }],
    ["its marked comment, edited to name this one a minute later", crossReference(T(6), sourceIssue(9)), { comments: async (_repo, n) => (n === 9 ? [{ ...marked(50, T(1)), updated_at: T(6) }] : []) }],
    ["a pull request on a drain- branch", crossReference(T(5), sourceIssue(39, { pull_request: {} })), { pull: async () => ({ head: { ref: "drain-1-default-command" } }) }],
    ["a pull request on a drain/ branch", crossReference(T(5), sourceIssue(39, { pull_request: {} })), { pull: async () => ({ head: { ref: "drain/876-ask-for-go" } }) }],
    ["an issue or pull request whose body carries the marker", crossReference(T(5), sourceIssue(9, { body: `Tracking.\n${DRAIN_STATUS_MARKER}` })), {}],
    ["an issue the drain filed with a drain: label, whose body mentions this one", crossReference(T(5), sourceIssue(958, { labels: [{ name: "Drain: In Progress" }], body: "Follow-up to #1" })), {}],
  ]
  for (const [name, event, extra] of cases) {
    const w = await quiet({ ...extra, timeline: async () => [event] })
    const out = await w.poll()
    assert.deepEqual(out.wakes, [], name)
    matches(w.state().seen["1"], seenAt(T(5)))
    assert.deepEqual(w.state().pending, [], name)
  }
})

test("a real cross-reference still wakes the drain, from another issue, a pull request, another repository, or a marked comment that names a different issue or is not from then", async () => {
  const comment = (body, created_at = T(5), login = "maintainer") => ({ id: 50, body, created_at, updated_at: created_at, user: { login } })
  const cases = [
    ["an issue by someone else", crossReference(T(5), sourceIssue(7)), {}, "acme/widgets#7"],
    ["a pull request that is not a drain branch", crossReference(T(5), sourceIssue(40, { pull_request: {} })), {}, "acme/widgets#40"],
    ["a pull request on a branch that only resembles a drain's", crossReference(T(5), sourceIssue(40, { pull_request: {} })), { pull: async () => ({ head: { ref: "drainage/x" } }) }, "acme/widgets#40"],
    ["a pull request that cannot be read", crossReference(T(5), sourceIssue(40, { pull_request: {} })), { pull: async () => { throw new Error("HTTP 404") } }, "acme/widgets#40"],
    ["a pull request with no head", crossReference(T(5), sourceIssue(40, { pull_request: {} })), { pull: async () => ({}) }, "acme/widgets#40"],
    ["another repository", crossReference(T(5), { number: 3, repository_url: "https://api.github.com/repos/other/thing" }), {}, "other/thing#3"],
    ["a source with no repository", crossReference(T(5), { number: 4 }), {}, "acme/widgets#4"],
    ["a marked comment that names another issue", crossReference(T(5), sourceIssue(9)), { comments: async () => [comment(`See #2.\n${DRAIN_STATUS_MARKER}`)] }, "acme/widgets#9"],
    ["a marked comment from another time", crossReference(T(5), sourceIssue(9)), { comments: async () => [comment(`See #1.\n${DRAIN_STATUS_MARKER}`, T(40))] }, "acme/widgets#9"],
    ["an unmarked comment by the drain's account", crossReference(T(5), sourceIssue(9)), { comments: async () => [comment("See #1.")] }, "acme/widgets#9"],
    ["a marked comment by someone else", crossReference(T(5), sourceIssue(9)), { comments: async () => [comment(`See #1.\n${DRAIN_STATUS_MARKER}`, T(5), "someone")] }, "acme/widgets#9"],
    ["a cross-reference with no source", { id: 1, event: "cross-referenced", created_at: T(5) }, {}, "acme/widgets#unknown"],
    ["an issue with other labels and no marker", crossReference(T(5), sourceIssue(9, { labels: [{ name: "bug" }, {}], body: "Follow-up to #1" })), {}, "acme/widgets#9"],
    ["a source comment list that cannot be read", crossReference(T(5), sourceIssue(9)), { comments: async () => { throw new Error("HTTP 404") } }, "acme/widgets#9"],
    ["a comment with no body", crossReference(T(5), sourceIssue(9)), { comments: async () => [{ id: 50, created_at: T(5), updated_at: T(5), user: { login: "maintainer" } }] }, "acme/widgets#9"],
  ]
  for (const [name, event, extra, from] of cases) {
    const w = await quiet({ ...extra, timeline: async () => [event] })
    const out = await w.poll()
    assert.equal(out.wakes.length, 1, name)
    assert.equal(out.wakes[0].events[0].why, `cross-reference from ${from}`, name)
  }
})

test("the timeline is read only when updated_at moved with nothing else news, and only for cross-references after the last marker", async () => {
  const w = await quiet({ timeline: async () => [{ id: 2, event: "labeled", created_at: T(5) }, crossReference(T(0), sourceIssue(7)), crossReference(T(5), sourceIssue(9, { body: DRAIN_STATUS_MARKER }))] })
  const calls = []
  const timeline = w.timeline
  w.timeline = async (...args) => { calls.push(args); return timeline(...args) }
  const out = await w.poll()
  assert.deepEqual(out.wakes, [])
  assert.deepEqual(calls, [["acme/widgets", 1, T(0)]], "only what is newer than the last marker is asked for")
  // A real change is found without it.
  w.issues[0] = issue(1, T(9), "Issue 1", "edited")
  await w.poll()
  assert.equal(w.sent.length, 1)
  assert.equal(calls.length, 1)
})

test("a closed issue is not polled: a cross-reference after its close wakes nobody and nothing is left waiting", async () => {
  const w = await quiet({ timeline: async () => [crossReference(T(8), sourceIssue(7))] })
  w.issues.splice(0, 1)
  const out = await w.poll()
  assert.deepEqual(out.wakes, [])
  assert.deepEqual(w.state().pending, [])
})

test("a closed issue whose only later changes are the drain's own label edits never wakes the drain, even when a wake for it was waiting", async () => {
  const w = await world([issue(1, T(0)), issue(2, T(0))])
  await w.poll()
  w.issues[0] = issue(1, T(5), "Issue 1", "edited")
  w.issues[1] = issue(2, T(5), "Issue 2", "edited")
  w.refuse = "queued behind the app"
  await w.poll()
  assert.deepEqual(w.state().pending.map((event) => event.number), [1, 2])
  // Issue 2 closes; the drain later unlabels it. Neither a close nor a label edit on a closed issue is news.
  w.issues.splice(1, 1)
  w.events = async () => [{ id: 1, event: "closed", created_at: T(6) }, labelEvent(T(40), "drain: in progress", "unlabeled")]
  await w.poll(NOW + 1000)
  assert.deepEqual(w.sent.at(-1), [DRAIN.session, ordinaryWake("#1 Issue 1 (title or body edited)")])
  await w.poll(NOW + 2000)
  await w.poll(NOW + 3000)
  assert.equal(w.sent.length, 2)
  assert.deepEqual(w.state().pending, [])
})

test("treats a closed issue that returns unchanged as seen, and one that is reopened as news", async () => {
  const w = await world([issue(1, T(0)), issue(2, T(0))], { events: { 2: [{ id: 1, event: "closed", created_at: T(5) }, { id: 2, event: "reopened", created_at: T(9) }] } })
  await w.poll()
  const [one, two] = w.issues
  w.issues.length = 0
  await w.poll()
  w.issues.push(one)
  await w.poll()
  assert.deepEqual(w.sent, [])
  assert.equal("goneAt" in w.state().seen["1"], false)
  w.issues.push(issue(2, T(10), two.title))
  await w.poll()
  assert.deepEqual(w.sent, [[DRAIN.session, ordinaryWake("#2 Issue 2 (reopened)")]])
})

test("forgets a closed issue's marker after a month", async () => {
  const w = await world([issue(1, T(0))])
  await w.poll()
  w.issues.length = 0
  await w.poll()
  assert.ok(w.state().seen["1"])
  await w.poll(NOW + 31 * 24 * HOUR)
  assert.deepEqual(w.state().seen, {})
})

const budget = (id, updated_at, body = "CI's critical path took 14 min", login = "automation[bot]") => ({ id, body, updated_at, user: { login } })

const daily = (id, created_at, body, login = "automation[bot]", extra = {}) => ({ id, body, created_at, updated_at: created_at, user: { login, type: "Bot" }, ...extra })
const identity = (day, run) => `Identity checks for prod failed on 2026-11-${day}T06:0${run % 10}:12Z (see https://github.com/acme/widgets/actions/runs/98765${run}/job/1). Run ID: ${run}. Took ${run + 2} min 4.5s at ${day}:30 PM.`

test("a bot comment that repeats the same bot's previous comment on the issue, apart from dates, times, durations and run links, wakes nobody; a changed text, a first comment, another author or a person still wakes", async () => {
  const w = await world([issue(1, T(0))])
  await w.poll()
  const before = [daily(1, T(1), identity("10", 1)), daily(2, T(2), "Heads up: unrelated"), daily(3, T(3), "someone's note", "alice", { user: { login: "alice", type: "User" } })]
  const wake = async (at, fresh, expected, name) => {
    w.issues[0] = issue(1, at)
    w.comments = async () => [...before, ...fresh]
    const count = w.sent.length
    await w.poll()
    assert.equal(w.sent.length - count, expected, name)
    before.push(...fresh)
  }
  // The first comment of a bot has nothing before it.
  w.issues[0] = issue(1, T(1))
  w.comments = async () => before.slice(0, 1)
  await w.poll()
  assert.equal(w.sent.length, 1, "a first comment is news")
  before.splice(1)
  await wake(T(10), [daily(4, T(10), identity("11", 2))], 0, "the next day's run says the same")
  await wake(T(11), [daily(5, T(11), identity("12", 3).replace("prod failed", "staging failed"))], 1, "a changed text")
  await wake(T(12), [daily(6, T(12), identity("13", 4).replace("prod failed", "staging failed"), "other[bot]")], 1, "another bot has no previous comment of its own")
  await wake(T(13), [daily(7, T(13), "Identity checks for prod failed", "alice", { user: { login: "alice", type: "User" } })], 1, "a person's comment")
  await wake(T(14), [daily(8, T(14), identity("14", 5).replace("prod failed", "staging failed"))], 0, "the repeat is against that bot's latest comment")
  // An edit of a bot comment is compared with the comment before it.
  w.issues[0] = issue(1, T(15))
  w.comments = async () => [...before, { ...daily(8, T(14), identity("14", 5).replace("prod failed", "staging failed")), updated_at: T(15) }]
  const count = w.sent.length
  await w.poll()
  assert.equal(w.sent.length, count, "an edit that still repeats")
  matches(w.state().seen["1"], seenAt(T(15)))
  // A bot known only by its login, and bodies or authors that are missing, compare as what they are.
  const bare = (id, created_at, body) => ({ id, created_at, updated_at: created_at, user: { login: "plain[bot]" }, ...(body === undefined ? {} : { body }) })
  const listed = [bare(20, T(16)), { id: 21, created_at: T(16), updated_at: T(16) }]
  w.issues[0] = issue(1, T(16))
  w.comments = async () => listed
  const quiet = w.sent.length
  await w.poll()
  assert.equal(w.sent.length, quiet + 1, "a bot's first comment, and a comment with no author, are news")
  listed.push(bare(22, T(17)))
  w.issues[0] = issue(1, T(17))
  await w.poll()
  assert.equal(w.sent.length, quiet + 1, "two comments with no text repeat each other")
})

test("a comment by an ignored author that matches the rule's pattern wakes nobody, new or edited, while any other comment by that author still does", async () => {
  const quiet = { ...DRAIN, ignoreComments: [{ author: "Automation[bot]", match: "^CI's critical path took" }] }
  const w = await world([issue(1, T(0))], { drain: quiet })
  await w.poll()
  w.issues[0] = issue(1, T(5))
  w.comments = async () => [budget(10, T(5))]
  await w.poll()
  w.issues[0] = issue(1, T(10))
  w.comments = async () => [budget(10, T(10), "CI's critical path took 31 min"), budget(11, T(9))]
  await w.poll()
  assert.deepEqual(w.sent, [])
  matches(w.state().seen["1"], seenAt(T(10)))
  w.issues[0] = issue(1, T(15))
  w.comments = async () => [budget(12, T(15), "Heads up: the release job is red")]
  await w.poll()
  assert.equal(w.sent.length, 1)
})

test("an ignore rule skips only its author and its pattern: the same text from someone else, and a body or author that does not fit, still wake", async () => {
  const quiet = { ...DRAIN, ignoreComments: [{ author: "automation[bot]", match: "^CI's critical path took" }, { author: "chatty[bot]" }] }
  for (const [name, comment] of [
    ["the pattern's text from a person", budget(1, T(5), "CI's critical path took 14 min", "someone")],
    ["the pattern's text from a comment with no author", { id: 1, body: "CI's critical path took 14 min", updated_at: T(5) }],
    ["a body that merely contains the pattern's text", budget(1, T(5), "Re: CI's critical path took 14 min")],
    ["a comment with no body from the pattern's author", { id: 1, updated_at: T(5), user: { login: "automation[bot]" } }],
  ]) {
    const w = await world([issue(1, T(0))], { drain: quiet })
    await w.poll()
    w.issues[0] = issue(1, T(5))
    w.comments = async () => [comment]
    await w.poll()
    assert.equal(w.sent.length, 1, name)
  }
  const w = await world([issue(1, T(0))], { drain: quiet })
  await w.poll()
  w.issues[0] = issue(1, T(5))
  w.comments = async () => [budget(1, T(5), "anything at all", "Chatty[bot]"), { id: 2, updated_at: T(5), user: { login: "chatty[bot]" } }]
  await w.poll()
  assert.deepEqual(w.sent, [], "a rule with no pattern skips every comment by its author")
})

test("a pull request the drain's marked status comment on the issue names is the drain's own, on any branch, and one it does not name still wakes", async () => {
  const status = (body) => ({ id: 70, body: `${body}\n${DRAIN_STATUS_MARKER}`, created_at: T(1), updated_at: T(1), user: { login: "maintainer" } })
  const cases = [
    ["a bare number", crossReference(T(5), sourceIssue(50, { pull_request: {} })), "PR #50 carries the fix", false],
    ["a pull request link", crossReference(T(5), sourceIssue(50, { pull_request: {} })), "PR https://github.com/acme/widgets/pull/50", false],
    ["another repository's pull request by its full name", crossReference(T(5), { number: 3, pull_request: {}, repository_url: "https://api.github.com/repos/other/thing" }), "PR other/thing#3", false],
    ["a pull request body with the marker", crossReference(T(5), sourceIssue(50, { pull_request: {}, body: `Fix.\n${DRAIN_STATUS_MARKER}` })), "nothing yet", false],
    ["a pull request the comment does not name", crossReference(T(5), sourceIssue(50, { pull_request: {} })), "PR #5 and #500 and acme/widgets#150", true],
    ["a bare number when the pull request is in another repository", crossReference(T(5), { number: 3, pull_request: {}, repository_url: "https://api.github.com/repos/other/thing" }), "PR #3", true],
  ]
  for (const [name, event, text, wakes] of cases) {
    const w = await quiet({ timeline: async () => [event] })
    const own = status(text)
    w.comments = async (_repo, n) => (n === 1 ? [own] : [])
    w.pull = async () => ({ head: { ref: "window/typing-key-cheaper" } })
    const out = await w.poll()
    assert.equal(out.wakes.length, wakes ? 1 : 0, name)
    matches(w.state().seen["1"], seenAt(T(5)))
  }
  const w = await quiet({ timeline: async () => [crossReference(T(5), sourceIssue(50, { pull_request: {} }))] })
  w.comments = async (_repo, n) => (n === 1 ? [{ ...statusComment(70, T(1), "someone"), body: `PR #50\n${DRAIN_STATUS_MARKER}` }] : [])
  assert.equal((await w.poll()).wakes.length, 1, "a marked comment by someone else is not the drain's")
  const unread = await quiet({ timeline: async () => [crossReference(T(5), sourceIssue(50, { pull_request: {} }))] })
  unread.comments = async (_repo, n, since) => {
    if (n === 1 && since.startsWith("1970")) throw new Error("HTTP 502")
    return []
  }
  assert.equal((await unread.poll()).wakes.length, 1, "comments that cannot be read link nothing")
})

const turnAt = (iso) => Date.parse(iso)
const byDrain = (event) => ({ ...event, actor: { login: "maintainer" } })

test("a label or state change by the polling account during the drain's turn is the drain's own work, whatever the label; before the wake, after the turn or by someone else it still wakes", async () => {
  const delivered = "2026-11-13T02:00:00.000Z"
  const start = async () => {
    const w = await world([issue(1, "2026-11-13T01:00:00Z")])
    await w.poll(turnAt("2026-11-13T01:00:00Z"))
    w.issues[0] = issue(1, "2026-11-13T01:59:00Z")
    w.comments = async () => [{ id: 9, body: "please look", updated_at: "2026-11-13T01:59:00Z", user: { login: "someone" } }]
    await w.poll(turnAt(delivered))
    assert.equal(w.sent.length, 1)
    assert.deepEqual(w.state().turns, [delivered])
    w.comments = async () => []
    return w
  }
  const cases = [
    ["a label the drain's scripts apply", [byDrain(labelEvent("2026-11-13T02:04:00Z", "waiting:external")), byDrain(labelEvent("2026-11-13T02:04:00Z", "lane:window")), byDrain(labelEvent("2026-11-13T02:04:00Z", "agent:drain"))], "2026-11-13T02:04:00Z", false],
    ["a label it removes", [byDrain(labelEvent("2026-11-13T02:10:00Z", "waiting:external", "unlabeled"))], "2026-11-13T02:10:00Z", false],
    ["a reopen it does", [byDrain(lifecycle("reopened", "2026-11-13T02:20:00Z"))], "2026-11-13T02:20:00Z", false],
    ["an assignment it makes", [byDrain(lifecycle("assigned", "2026-11-13T02:04:00Z", "maintainer", { assignee: { login: "maintainer" } }))], "2026-11-13T02:04:00Z", false],
    ["a label just before the wake was acknowledged", [byDrain(labelEvent("2026-11-13T01:59:30Z", "lane:window"))], "2026-11-13T02:00:30Z", false],
    ["a label by someone else in the turn", [labelEvent("2026-11-13T02:04:00Z", "lane:window"), { ...labelEvent("2026-11-13T02:04:00Z", "lane:window"), actor: { login: "someone" } }], "2026-11-13T02:04:00Z", true],
    ["a reopen by someone else in the turn", [{ ...lifecycle("reopened", "2026-11-13T02:20:00Z"), actor: { login: "someone" } }], "2026-11-13T02:20:00Z", true],
    ["a label by the account after the turn ran out", [byDrain(labelEvent("2026-11-13T03:31:00Z", "lane:window"))], "2026-11-13T03:31:00Z", true],
  ]
  for (const [name, events, at, wakes] of cases) {
    const w = await start()
    w.issues[0] = issue(1, at)
    w.events = async () => events
    const before = w.sent.length
    await w.poll(turnAt(at) + 5000)
    assert.equal(w.sent.length - before, wakes ? 1 : 0, name)
  }
})

test("the turns are kept per drain, only the recent ones, and a wake that is refused opens none", async () => {
  const w = await world([issue(1, T(0))])
  await w.poll(turnAt("2026-11-13T00:00:00Z"))
  for (const hour of [1, 2, 3, 4, 5, 6]) {
    w.issues[0] = issue(1, `2026-11-13T0${hour}:00:00Z`)
    w.comments = async () => [{ id: hour, body: "x", updated_at: `2026-11-13T0${hour}:00:00Z`, user: { login: "someone" } }]
    if (hour === 6) w.refuse = "app busy"
    await w.poll(turnAt(`2026-11-13T0${hour}:01:00Z`))
  }
  assert.deepEqual(w.state().turns, ["02:01", "03:01", "04:01", "05:01"].map((time) => `2026-11-13T${time}:00.000Z`), "turns older than twice the turn length are dropped, and the refused wake opened none")
  for (let i = 0; i < 60; i += 1) {
    w.issues[0] = issue(1, `2026-11-13T07:${String(i).padStart(2, "0")}:30Z`)
    w.comments = async () => [{ id: 100 + i, body: "x", updated_at: w.issues[0].updated_at, user: { login: "someone" } }]
    await w.poll(turnAt(`2026-11-13T07:${String(i).padStart(2, "0")}:40Z`))
  }
  assert.equal(w.state().turns.length, 50)
})

test("an ignoreLabels pattern skips every label whose name matches it, case-insensitively, and only those", async () => {
  const lanes = { ...DRAIN, ignoreLabels: ["^waiting:", "^lane:"] }
  const w = await world([issue(1, T(0))], { drain: lanes })
  await w.poll()
  w.issues[0] = issue(1, T(5))
  w.events = async () => [labelEvent(T(5), "Waiting:External"), labelEvent(T(5), "lane:window", "unlabeled")]
  await w.poll()
  assert.deepEqual(w.sent, [])
  w.issues[0] = issue(1, T(10))
  w.events = async () => [labelEvent(T(10), "bug"), labelEvent(T(10), "not-waiting:x")]
  await w.poll()
  assert.equal(w.sent.length, 1)
  assert.match(w.sent[0][1], /labeled bug/u)
})

test("an ignored label, and the drain: prefix beside it, wake nobody; any other label still does", async () => {
  const lanes = { ...DRAIN, ignoredLabels: ["agent:drain"] }
  const w = await world([issue(1, T(0))], { drain: lanes })
  await w.poll()
  w.issues[0] = issue(1, T(5))
  w.events = async () => [labelEvent(T(5), "agent:drain"), labelEvent(T(5), "drain: in progress")]
  await w.poll()
  w.issues[0] = issue(1, T(10))
  w.events = async () => [labelEvent(T(10), "Agent:Drain", "unlabeled"), labelEvent(T(10), "drain: triaged", "unlabeled")]
  await w.poll()
  assert.deepEqual(w.sent, [])
  for (const other of ["bug", "agent:drain-extra"]) {
    const next = await world([issue(1, T(0))], { drain: lanes })
    await next.poll()
    next.issues[0] = issue(1, T(5))
    next.events = async () => [labelEvent(T(5), "agent:drain"), labelEvent(T(5), other)]
    await next.poll()
    assert.equal(next.sent.length, 1, other)
  }
})

test("a label event that names no label is news, and so is a configured label in a repository that does not configure it", async () => {
  const lanes = await world([issue(1, T(0))], { drain: { ...DRAIN, ignoredLabels: ["agent:drain"] } })
  await lanes.poll()
  lanes.issues[0] = issue(1, T(5))
  lanes.events = async () => [{ id: 1, event: "labeled", created_at: T(5) }]
  await lanes.poll()
  assert.equal(lanes.sent.length, 1)
  const plain = await world([issue(1, T(0))])
  await plain.poll()
  plain.issues[0] = issue(1, T(5))
  plain.events = async () => [labelEvent(T(5), "agent:drain")]
  await plain.poll()
  assert.equal(plain.sent.length, 1)
})

const plan = { ...DRAIN, ignoredBodyTrailers: ["Active-at", "Waiting-for", "Waiting-until"] }
const spec = "Fix the thing.\n\n- step one\n- step two"
const beat = (at, extra = "") => `${spec}${extra}\n\nActive-at: ${at}`

test("an edit that changed only ignored trailer lines wakes nobody, however they came or went", async () => {
  const w = await world([issue(1, T(0), "Issue 1", spec)], { drain: plan })
  await w.poll()
  const bodies = [
    beat(T(5)),
    beat(T(10)),
    `${beat(T(15))}\nWaiting-for: review of #3\nWaiting-until: 2026-11-14`,
    `${spec}\nwaiting-for:   a different reason\n\n  ACTIVE-AT: ${T(20)}\r\n`,
    spec,
  ]
  for (const [i, body] of bodies.entries()) {
    w.issues[0] = issue(1, T(5 + i * 5), "Issue 1", body)
    await w.poll()
  }
  assert.deepEqual(w.sent, [])
  matches(w.state().seen["1"], { updatedAt: T(25), ignored: "Active-at,Waiting-for,Waiting-until" })
})

test("a real edit made alongside a trailer edit wakes once, and only lines that start with a listed key are dropped", async () => {
  const w = await world([issue(1, T(0), "Issue 1", beat(T(0)))], { drain: plan })
  await w.poll()
  w.issues[0] = issue(1, T(5), "Issue 1", beat(T(5), "\n- step three"))
  await w.poll()
  assert.equal(w.sent.length, 1)
  w.issues[0] = issue(1, T(10), "Issue 1", beat(T(10), "\n- step three"))
  await w.poll()
  assert.equal(w.sent.length, 1)
  const prose = await world([issue(1, T(0), "Issue 1", "We set Active-at: now in prose.")], { drain: plan })
  await prose.poll()
  prose.issues[0] = issue(1, T(5), "Issue 1", "We set Active-at: later in prose.")
  await prose.poll()
  assert.equal(prose.sent.length, 1)
})

test("the same trailer edit wakes a repository with no such config; adding the keys later is honoured without a false wake", async () => {
  const w = await world([issue(1, T(0), "Issue 1", beat(T(0)))])
  await w.poll()
  w.issues[0] = issue(1, T(5), "Issue 1", beat(T(5)))
  await w.poll()
  assert.equal(w.sent.length, 1)
  assert.equal("ignored" in w.state().seen["1"], false)
  writeFileSync(w.paths.config, JSON.stringify({ drains: [plan] }))
  w.issues[0] = issue(1, T(10), "Issue 1", beat(T(10)))
  await w.poll()
  w.issues[0] = issue(1, T(15), "Issue 1", beat(T(15)))
  await w.poll()
  assert.equal(w.sent.length, 1)
  w.issues[0] = issue(1, T(20), "Issue 1", beat(T(20), "\n- step three"))
  await w.poll()
  assert.equal(w.sent.length, 2)
})

test("reads the plain updated_at an older version stored, and records the full revision from then on, for an issue with no body", async () => {
  const w = await world([{ number: 1, title: "Issue 1", updated_at: T(0), body: null }])
  writeFileSync(w.paths.state, JSON.stringify({ [DRAIN.repo]: { seeded: true, seen: { 1: T(0) }, pending: [] } }))
  await w.poll()
  assert.deepEqual(w.sent, [])
  matches(w.state().seen["1"], seenAt(T(0)))
})

test("a failure that carries a stable code keeps it beside its text, and the next good poll clears it", async () => {
  const w = await world([issue(1, "2026-11-13T01:00:00Z")])
  const real = w.connect
  w.connect = async () => { throw Object.assign(new Error("Sign in the GitHub CLI"), { code: "drains_sign_in_the_github_cli" }) }
  const out = await w.poll(NOW + 1000)
  assert.deepEqual(out.errors, [{ repo: DRAIN.repo, error: "Sign in the GitHub CLI", code: "drains_sign_in_the_github_cli" }])
  w.connect = async () => { throw new Error("plain") }
  await w.poll(NOW + 2000)
  assert.equal(w.state().lastErrorCode, undefined)
  w.connect = real
  await w.poll(NOW + 3000)
  assert.equal(w.state().lastError, undefined)
})

test("an authentication or network failure wakes no one, leaves every marker and pending event alone and shows in the poll's errors", async () => {
  const w = await world([issue(1, "2026-11-13T01:00:00Z")])
  await w.poll()
  w.issues[0] = issue(1, "2026-11-13T02:00:00Z", "Issue 1", "edited")
  const before = structuredClone(w.state())
  const real = w.connect
  w.connect = async () => { throw new Error("the GitHub CLI has no token for maintainer") }
  const out = await w.poll(NOW + 1000)
  assert.deepEqual(out.wakes, [])
  assert.deepEqual(out.errors, [{ repo: DRAIN.repo, error: "the GitHub CLI has no token for maintainer" }])
  assert.deepEqual(w.state(), { ...before, lastPollAt: new Date(NOW + 1000).toISOString(), lastError: "the GitHub CLI has no token for maintainer" })
  w.connect = real
  const api = w.api.openIssues
  w.api.openIssues = async () => { throw new Error("GitHub answered HTTP 502") }
  await w.poll(NOW + 2000)
  assert.deepEqual(w.sent, [])
  matches(w.state(), { lastError: "GitHub answered HTTP 502" })
  assert.deepEqual(w.state().seen, before.seen)
  w.api.openIssues = api
  await w.poll(NOW + 3000)
  assert.equal(w.sent.length, 1)
  assert.equal(w.state().lastError, undefined)
})

test("a failure on the very first poll leaves the drain unseeded, so the next good poll still records without waking", async () => {
  const w = await world([issue(1, "2026-11-13T01:00:00Z")])
  const real = w.connect
  w.connect = async () => { throw new Error("GitHub answered HTTP 401 for /user") }
  await w.poll()
  matches(w.state(), { seeded: false, lastError: "GitHub answered HTTP 401 for /user" })
  assert.deepEqual(w.state().seen, {})
  assert.equal(w.state().openCount, undefined)
  w.connect = real
  await w.poll()
  assert.deepEqual(w.sent, [])
  matches(w.state(), { seeded: true, openCount: 1 })
})

for (const useGhToken of [false, true]) test(`a comment failure preserves that marker and wakes the other issue (${useGhToken ? "GH_TOKEN" : "saved login"})`, async () => {
  const w = await world([issue(1, "2026-11-13T01:00:00Z"), issue(2, "2026-11-13T01:00:00Z")], { drain: { ...DRAIN, useGhToken } })
  await w.poll()
  w.issues.splice(0, 2, issue(1, "2026-11-13T02:00:00Z"), issue(2, "2026-11-13T02:00:00Z"))
  let calls = 0
  w.comments = async () => {
    if (calls++ === 0) throw new Error("GitHub answered HTTP 403")
    return [{ id: 1, body: "me too", updated_at: "2026-11-13T02:00:00Z", user: { login: "someone" } }]
  }
  let out = await w.poll()
  assert.equal(w.sent.length, 1, "the other issue was judged and woken in the same poll")
  assert.match(w.sent[0][1], /#2 Issue 2 \(comment 1 by someone\)/u)
  assert.deepEqual(out.errors, [{ repo: DRAIN.repo, code: "drains_issues_deferred", error: "Wait for the next poll: 1 issue(s) were left for it: #1 (GitHub answered HTTP 403)" }])
  assert.equal(w.state().seen["1"].updatedAt, "2026-11-13T01:00:00Z")
  assert.equal(w.state().seen["2"].updatedAt, "2026-11-13T02:00:00Z")
  out = await w.poll()
  assert.equal(w.sent.length, 2)
  assert.match(w.sent[1][1], /#1 Issue 1/u)
  assert.deepEqual(out.errors, [])
})

test("GH_TOKEN: a refused batched read cannot fall back to REST and offer a wake", async () => {
  const w = await world([issue(1, T(0))], { drain: { ...DRAIN, useGhToken: true } })
  await w.poll()
  w.issues[0] = { ...issue(1, T(5)), comments: 1 }
  w.api.newsOf = async () => { throw Object.assign(new Error("GitHub refused the token"), { code: "drains_gh_token_refused" }) }
  w.comments = async () => [{ id: 1, body: "me too", created_at: T(5), updated_at: T(5), user: { login: "someone" } }]
  const refused = await w.poll()
  assert.deepEqual(refused.wakes, [])
  assert.equal(refused.errors[0].code, "drains_gh_token_refused")
  delete w.api.newsOf
  assert.equal((await w.poll()).wakes[0].events[0].number, 1)
})

test("GH_TOKEN: newsOf propagates a refused GraphQL request", async () => {
  const api = await connectGithub("maintainer", {
    env: { GH_TOKEN: "synthetic-only" }, useGhToken: true,
    fetchImpl: async url => new URL(url).pathname === "/user" ? Response.json({ login: "maintainer" }) : Response.json({}, { status: 401 }),
  })
  await assert.rejects(api.newsOf(DRAIN.repo, [{ number: 1, since: T(0) }]), { code: "drains_gh_token_refused" })
})

for (const part of ["pull", "issue comments", "source comments"]) test(`GH_TOKEN: a refusal reading ${part} cannot offer a cross-reference`, async () => {
  const w = await world([issue(1, T(0))], { drain: { ...DRAIN, useGhToken: true } })
  await w.poll()
  w.issues[0] = issue(1, T(5))
  w.timeline = async () => [crossReference(T(5), sourceIssue(2, part === "pull" ? { pull_request: {} } : {}))]
  const refused = () => { throw Object.assign(new Error("GitHub refused the token"), { code: "drains_gh_token_refused" }) }
  if (part === "pull") w.pull = async () => refused()
  else w.comments = async (_repo, number, _since, stop) => {
    if (part === "issue comments" ? number === 1 && stop : number === 2) refused()
    return []
  }
  const out = await w.poll()
  assert.deepEqual(out.wakes, [])
  assert.equal(out.errors[0].code, "drains_gh_token_refused")
})

for (const order of ["incomplete first", "refusal first", "refusal after three incomplete reads", "incomplete only"]) test(`GH_TOKEN: ${order} keeps refused wakes back without holding verified siblings unnecessarily`, async () => {
  const many = order === "refusal after three incomplete reads"
  const w = await world((many ? [1, 2, 3, 5, 6] : [1, 2, 3]).map(n => issue(n, T(0))), { drain: { ...DRAIN, useGhToken: true } })
  await w.poll()
  w.issues.push(issue(4, T(1)))
  const queued = await pollDrains({ paths: w.paths, connect: w.connect, now: NOW, ackCommand: ["node", "drains.js"] })
  assert.deepEqual(queued.wakes[0].events.map(event => event.number), [4])

  const numbers = many ? [1, 5, 6, 2, 3, 4] : order === "refusal first" ? [2, 1, 3, 4] : [1, 2, 3, 4]
  w.issues = numbers.map(n => n === 4 ? issue(4, T(1)) : { ...issue(n, T(5)), comments: 1 })
  const reads = []
  w.comments = async (_repo, n) => {
    reads.push(n)
    if (n === 1 || n === 5 || n === 6) return []
    if (n === 2 && order !== "incomplete only") throw Object.assign(new Error("GitHub refused the token"), { code: "drains_gh_token_refused" })
    return [{ id: n, body: "me too", created_at: T(5), updated_at: T(5), user: { login: "someone" } }]
  }
  const out = await w.poll(NOW + 1000)
  assert.deepEqual(reads, numbers.filter(n => n !== 4))
  if (order === "incomplete only") {
    assert.deepEqual(out.wakes[0].events.map(event => event.number).sort(), [2, 3, 4])
  } else {
    assert.deepEqual(out.wakes, [])
    assert.deepEqual(w.state().pending.map(event => event.number).sort(), [3, 4])
    assert.match(out.errors[0].error, /GitHub refused the token/u)
    w.comments = async (_repo, n) => [{ id: n, body: "me too", created_at: T(5), updated_at: T(5), user: { login: "someone" } }]
    const retry = await w.poll(NOW + 2000)
    assert.deepEqual(retry.wakes[0].events.map(event => event.number).sort(), numbers.toSorted((a, b) => a - b))
  }
  assert.equal(out.errors[0].code, order === "incomplete only" ? "drains_comments_incomplete" : "drains_gh_token_refused")
})

test("keeps recorded events when the wake is refused, then sends them with the next poll's changes in one message", async () => {
  const w = await world([issue(1, "2026-11-13T01:00:00Z")])
  await w.poll()
  w.issues[0] = issue(1, "2026-11-13T02:00:00Z", "Issue 1", "v2")
  w.refuse = "the app did not answer in time"
  await w.poll()
  matches(w.state(), { lastError: "the wake was not delivered: the app did not answer in time" })
  assert.deepEqual(w.state().pending, [{ number: 1, title: "Issue 1", updatedAt: "2026-11-13T02:00:00Z", seenAt: new Date(NOW).toISOString(), why: "title or body edited" }])
  w.issues[0] = issue(1, "2026-11-13T03:00:00Z", "Issue 1", "v3")
  w.issues.push(issue(2, "2026-11-13T03:00:00Z"))
  await w.poll()
  assert.deepEqual(w.sent.at(-1), [DRAIN.session, ordinaryWake("#1 Issue 1 (title or body edited), #2 Issue 2 (new issue)")])
  matches(w.state(), { lastWakeCount: 2 })
  assert.deepEqual(w.state().pending, [])
})

test("a wake that is never acknowledged comes back with every poll until it is, and a restart loses nothing", async () => {
  const w = await world([issue(1, "2026-11-13T01:00:00Z")])
  await w.poll()
  w.issues[0] = issue(1, "2026-11-13T02:00:00Z", "Issue 1", "v2")
  const first = await pollDrains({ paths: w.paths, connect: w.connect, now: NOW, ackCommand: ["node", "drains.js"] })
  const second = await pollDrains({ paths: w.paths, connect: w.connect, now: NOW + 1000, ackCommand: ["node", "drains.js"] })
  assert.equal(first.wakes.length, 1)
  assert.deepEqual(second.wakes, first.wakes)
  assert.equal(first.wakes[0].id, wakeId(DRAIN.repo, first.wakes[0].events))
  assert.deepEqual(first.wakes[0].done, ["node", "drains.js", "ack", "--repo", DRAIN.repo, "--wake", first.wakes[0].id, `--session=${DRAIN.session}`, "--config", w.paths.config, "--state", w.paths.state])
})

const claimed = "held: this issue batch was already claimed; delivery may be unknown"
const alertSession = "7be1d898-3a26-45d2-b463-f061e0054734"

test("repeatedly refused reviews reach the owner once across restarts, without replay or delivery credit", async () => {
  const numbers = [11, 12, 13, 14, 15, 16]
  const replies = numbers.map(n => ({ ...statusComment(n, T(0)), body: `Look again by: 2026-11-13T06:00Z\n${DRAIN_STATUS_MARKER}` }))
  const w = await causeWorld(numbers.map(n => ({ ...issue(n, T(0), "private title"), comments: 1 })), tracked)
  w.comments = async (_, n) => [replies[n - 11]]
  writeFileSync(path.join(path.dirname(w.paths.config), "keepers.json"), JSON.stringify({ session: alertSession }))
  const notices = []
  let original
  for (const minute of [0, 5, 20, 180]) {
    const poll = await w.run("poll", minute * 60)
    const [{ causeState, ...wake }, ...reports] = poll.wakes
    original ??= wake
    assert.deepEqual(wake, original)
    assert.equal(causeState.freshness, "fresh")
    assert.deepEqual(wake.events.map(event => event.number), numbers)
    assert.deepEqual(poll.errors, [])
    assert.equal(poll.causeState[DRAIN.repo].causes.length, 6)
    if (minute < 20) assert.deepEqual(reports, [])
    notices.push(...reports)
    const error = minute === 0 ? claimed : "held: issue-delivery-unknown: this issue batch was already claimed 5m ago. Leave it pending while Shepherd checks for a receipt"
    const [node, ...args] = wake.done
    const result = spawnSync(node, [...args, "--error", error], { encoding: "utf8", timeout: 10_000 })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(JSON.parse(result.stdout).recovery.changed, false)
    assert.deepEqual(w.state().pending, original.events)
    assert.equal(w.state().lastWakeAt, undefined)
    assert.equal(w.state().targetGone, undefined)
  }
  assert.equal(notices.length, 1)
  const [notice] = notices
  assert.equal(notice.session, alertSession)
  assert.deepEqual(notice.fallback, { session: alertSession })
  assert.notEqual(notice.id, original.id)
  assert.equal(notice.events, undefined)
  assert.ok(notice.message.startsWith(notice.replaces))
  assert.ok(notice.replaces.includes(original.id), "another queued wake for this owner must not block or be withdrawn by the notice")
  assert.ok(!notice.message.startsWith(original.replaces))
  assert.match(notice.message, /acme\/widgets.*#11.*#12.*#13.*#14.*#15.*#16/u)
  assert.match(notice.message, /20m/u)
  assert.match(notice.message, /shepherd wakes status --json/u)
  assert.match(notice.message, /existing owner.*review/iu)
  assert.match(notice.message, /do not (?:replay|resend)/iu)
  assert.doesNotMatch(notice.message, /private title|not delivered/iu)
  const status = async () => (await w.run("status", 180 * 60)).status.join(" ")
  assert.match(await status(), /owner alert unconfirmed/iu)
  const report = (...args) => cli([...notice.done.slice(2), ...args], { now: () => NOW + 3 * HOUR })
  const uncertain = JSON.parse((await report("--error", "the app did not answer in time")).out)
  assert.equal(uncertain.recovery, undefined)
  assert.match(uncertain.reason, /unconfirmed/iu)
  w.configure({ ...tracked, alertSession: "another-owner" })
  await report("--error", "session archived")
  assert.equal(w.state().targetGone, undefined)
  assert.deepEqual((await w.run("poll", 181 * 60)).wakes.map(wake => wake.id), [original.id])
  assert.equal(JSON.parse((await report()).out).changed, true)
  assert.equal(JSON.parse((await report()).out).changed, false)
  assert.match(await status(), /owner notified/iu)
  assert.deepEqual(w.state().pending, original.events)
  assert.equal(w.state().turns, undefined)

  // The existing owner answered the reviews on GitHub. No transport receipt is available.
  for (const reply of replies) reply.body = `Still waiting on the maintainer.\nLook again by: 2026-11-14T06:00Z\n${DRAIN_STATUS_MARKER}`
  for (const item of w.issues) item.updated_at = T(3)
  const settled = await w.run("poll", 182 * 60)
  assert.deepEqual(settled.wakes, [])
  assert.deepEqual(w.state().pending, [])
  assert.equal(w.state().lastWakeAt, undefined)
  assert.doesNotMatch(settled.status.join(" "), /owner notified|delivery unconfirmed/iu)
})

async function heldIssue(drain = {}) {
  const w = await causeWorld([issue(4, T(0), "Wait", "Look again by: 2026-11-13T06:00Z")], { ...DRAIN, alertSession, ...drain })
  const [wake] = (await w.run("poll", 0)).wakes
  const refuse = () => cli([...wake.done.slice(2), "--error", claimed])
  assert.equal((await refuse()).code, 0)
  assert.deepEqual((await w.run("poll", 60)).wakes, [wake])
  assert.equal((await refuse()).code, 0)
  return { w, wake }
}

test("a throttled repository counts refused offers even when GitHub was read only once", async () => {
  const { w, wake } = await heldIssue({ everySeconds: 3600 })
  const { wakes } = await w.run("poll", 120)
  assert.equal(w.state().lastPollAt, new Date(NOW).toISOString())
  assert.deepEqual(wakes[0], wake)
  assert.equal(wakes[1]?.session, alertSession)
  assert.match(wakes[1].message, /2m.*already claimed/u)
  assert.deepEqual((await w.run("poll", 180)).wakes, [wake])
})

test("changing the spelling of a drain session preserves one alert without widening receipt authority", async () => {
  const prefix = DRAIN.session.slice(0, 8).toUpperCase()
  for (const [from, to] of [[DRAIN.session, prefix], [prefix, DRAIN.session], ["abcdef12", "ABCDEF12"], ["ABCDEF12-3A", "abcdef12-3a"]]) {
    const { w, wake } = await heldIssue({ session: from })
    const [, notice] = (await w.run("poll", 120)).wakes
    w.configure({ ...DRAIN, session: to, alertSession })
    const status = await w.run("status", 180)
    assert.match(status.status.join(" "), /delivery unconfirmed for 3m; owner alert unconfirmed/iu)
    const [current, ...extra] = (await w.run("poll", 180)).wakes
    assert.deepEqual(extra, [])
    assert.equal(current.session, to)
    assert.equal(current.id, wake.id)
    assert.deepEqual(current.events, wake.events)
    assert.equal(current.message, wake.message)
    assert.equal((await cli(wake.done.slice(2))).code, 1, "an old callback still needs the exact configured target")
    assert.equal((await cli([...current.done.slice(2), "--error", claimed])).code, 0)
    assert.deepEqual((await w.run("poll", 6000)).wakes, [current])
    assert.equal(JSON.parse((await cli(notice.done.slice(2))).out).changed, true)
    assert.match((await w.run("status", 6060)).status.join(" "), /owner notified/iu)
    assert.deepEqual(w.state().pending, wake.events)
  }
})

test("a refusal on each spelling counts toward one alert, but a different full ID starts its own wait", async () => {
  const w = await causeWorld([issue(4, T(0), "Wait", "Look again by: 2026-11-13T06:00Z")], { ...DRAIN, alertSession })
  const [first] = (await w.run("poll", 0)).wakes
  await cli([...first.done.slice(2), "--error", claimed])
  const prefix = DRAIN.session.slice(0, 8)
  w.configure({ ...DRAIN, alertSession, session: prefix })
  const [short] = (await w.run("poll", 60)).wakes
  await cli([...short.done.slice(2), "--error", claimed])
  const [, alert] = (await w.run("poll", 120)).wakes
  assert.match(alert.message, /2m.*already claimed/u)
  const different = `${prefix}-0123-4567-89ab-0123456789ab`
  w.configure({ ...DRAIN, alertSession, session: different })
  const next = await w.run("poll", 180)
  assert.doesNotMatch(next.status.join(" "), /owner alert unconfirmed/iu)
  assert.equal(next.wakes[0].id, first.id)
  const [, second] = (await w.run("poll", 5580)).wakes
  assert.notEqual(second.id, alert.id)
  w.configure({ ...DRAIN, alertSession, session: prefix })
  assert.doesNotMatch((await w.run("status", 5640)).status.join(" "), /owner alert unconfirmed/iu)
})

test("an ambiguous prefix, two distinct full IDs and similar session names cannot inherit a notice", async () => {
  const other = `${DRAIN.session.slice(0, 8)}-0123-4567-89ab-0123456789ab`
  for (const [from, to, peers] of [
    [DRAIN.session, DRAIN.session.slice(0, 8), [{ repo: "acme/other", session: other }]],
    [DRAIN.session, other, []],
    [DRAIN.session, DRAIN.session.slice(0, 7), []],
    ["abcdef12", "ABCDEF13", []],
    ["abcdef12", "ABCDEF12-3A", []],
    ["abcdef1", "ABCDEF1", []],
    ["widget-drain", "WIDGET-DRAIN", []],
    [DRAIN.session.slice(0, 8), DRAIN.session.slice(0, 8).toUpperCase(), [{ repo: "acme/one", session: DRAIN.session }, { repo: "acme/two", session: other }]],
    ["widget-drain", "widget-drain-test", []],
  ]) {
    const { w } = await heldIssue({ session: from })
    const [, alert] = (await w.run("poll", 120)).wakes
    assert.equal(JSON.parse((await cli(alert.done.slice(2))).out).changed, true)
    w.configure({ ...DRAIN, session: to, alertSession }, ...peers)
    const status = await w.run("status", 180)
    assert.doesNotMatch(status.status.join(" "), /owner notified/iu, to)
    const next = await w.run("poll", 180)
    assert.doesNotMatch(next.status.join(" "), /owner notified/iu, to)
  }
})

test("blank --error never acknowledges an owner alert or the pending issue batch", async () => {
  const { w, wake } = await heldIssue()
  const [, notice] = (await w.run("poll", 120)).wakes
  const before = w.state()
  for (const item of [notice, wake]) {
    for (const args of [["--error", ""], ["--error="], ["--error", "  "]]) {
      const result = await cli([...item.done.slice(2), ...args])
      assert.notEqual(result.code, 0)
      assert.match(result.err, /--error/u)
      assert.deepEqual(w.state(), before)
    }
  }
  const next = await w.run("poll", 180)
  assert.deepEqual(next.wakes, [wake])
  assert.match(next.status.join(" "), /owner alert unconfirmed/iu)
})

test("only a proven refusal lets a corrected owner receive a held batch alert", async () => {
  for (const [error, unsent] of [
    ["session archived", true],
    [`session "Alerts" (${alertSession.slice(0, 8)}) is archived; fallback unavailable (session is archived)`, true],
    ["not delivered", true],
    [`session ${alertSession} was deleted; fallback failed: delivery is unknown`, false],
    ["session someone-else is archived", false],
    ["session archived or missing", false],
    ["delivery may have started", false],
  ]) {
    const { w, wake } = await heldIssue()
    const [, notice] = (await w.run("poll", 120)).wakes
    const report = (...extra) => cli([...notice.done.slice(2), ...extra])
    const refusal = JSON.parse((await report("--error", error)).out)
    assert.equal(refusal.recovery, undefined)
    assert.equal(w.state().targetGone, undefined)
    const blocked = await w.run("poll", 180)
    assert.deepEqual(blocked.wakes, [wake])
    assert.match(blocked.status.join(" "), unsent ? /alertSession/u : /owner alert unconfirmed/iu, error)
    w.configure({ ...DRAIN, alertSession: "new-owner" })
    const { wakes } = await w.run("poll", 240)
    assert.deepEqual(wakes[0], wake)
    assert.equal(wakes.length, unsent ? 2 : 1, error)
    if (unsent) {
      const retry = wakes[1]
      assert.equal(retry.session, "new-owner")
      assert.notEqual(retry.occurrence, notice.occurrence)
      assert.equal(JSON.parse((await report()).out).changed, false)
      assert.equal(JSON.parse((await cli(retry.done.slice(2))).out).changed, true)
    }
    assert.deepEqual((await w.run("poll", 300)).wakes, [wake])
    assert.deepEqual(w.state().pending, wake.events)
    assert.equal(w.state().lastWakeAt, undefined)
  }
})

test("the launcher can restore an owner alert only when it withheld the entire issue poll", async () => {
  const { w, wake } = await heldIssue()
  const home = path.dirname(w.paths.state)
  const env = { ...process.env, XDG_STATE_HOME: home }
  const dir = drainsHome({ env })
  const sha = "1".repeat(40)
  const root = path.join(dir, "releases", sha)
  const script = path.join(root, "plugins", "desk", "mcp", "scripts", "drains.js")
  const history = path.join(root, ".drains-callbacks")
  mkdirSync(path.dirname(script), { recursive: true })
  writeFileSync(path.join(dir, "last-fetch"), sha)
  writeFileSync(history, "not a directory")
  writeFileSync(script, `import { runDrainsCli } from ${JSON.stringify(new URL("../../../../../plugins/desk/mcp/src/runtime/drains-cli.js", import.meta.url).href)}
    const connect = async () => ({ login: "maintainer", claimRefs: async () => ({ refs: {} }), openIssues: async repo => repo === "${DRAIN.repo}" ? ${JSON.stringify(w.issues)} : [], comments: async () => [] })
    process.exitCode = await runDrainsCli({ argv: process.argv.slice(2), script: process.argv[1], connect, now: () => Number(process.env.TEST_TIME) })`)
  const original = { ...wake, done: [process.execPath, script, ...wake.done.slice(2)] }
  const run = (seconds, discard) => {
    const printed = [], errors = []
    const status = launch({
      argv: ["poll", "--config", w.paths.config, "--state", w.paths.state], env, home,
      git: () => ({ status: 0, stdout: sha }),
      spawn(node, argv, options) {
        const result = spawnSync(node, argv, {
          ...options, env: { ...options.env, XDG_STATE_HOME: home, TEST_TIME: String(NOW + seconds * 1000) }, timeout: 15_000,
        })
        assert.equal(result.status, 0)
        if (discard) assert.equal(JSON.parse(result.stdout).wakes.length, 2)
        return discard === "poll-output" ? { ...result, stdout: '{"wakes":[' } : result
      },
      stdout: { write: text => printed.push(JSON.parse(text)) }, stderr: { write: text => errors.push(text) },
    })
    if (discard) {
      assert.equal(status, 1)
      assert.ok(errors.join("").includes(discard), errors.join(""))
      assert.deepEqual(printed, [])
      return
    }
    assert.equal(status, 0, errors.join(" "))
    return printed[0].wakes
  }
  run(120, "callback-unrecorded")
  renameSync(history, `${history}.broken`)
  mkdirSync(history)
  run(150, "poll-output")
  w.configure({ ...DRAIN, alertSession: "corrected" }, { repo: "acme/other", session: "other-drain" })
  const restored = run(180)
  assert.deepEqual(restored[0], original)
  assert.equal(restored[1]?.session, "corrected")
  assert.match(restored[1].message, /#4.*3m/u)
  w.configure({ ...DRAIN, alertSession: "different" })
  assert.deepEqual(run(240), [original], "printed with a lost receipt must stay reserved")
  assert.deepEqual(w.state().pending, wake.events)
  assert.deepEqual(readdirSync(dir).filter(file => file.includes("withheld")), [])
})

test("a silent reservation warns only on a repeat offer after a turn and accepts a late receipt for the original wake", async () => {
  const w = await causeWorld([issue(4, T(0), "Wait", "Look again by: 2026-11-13T06:00Z")], { ...DRAIN, alertSession })
  const [wake] = (await w.run("poll", 0)).wakes
  assert.deepEqual((await w.run("poll", 5399)).wakes, [wake])
  const { wakes } = await w.run("poll", 5400)
  assert.equal(wakes.length, 2)
  assert.deepEqual(wakes[0], wake)
  assert.equal(wakes[1].session, alertSession)
  assert.match(wakes[1].message, /unconfirmed/iu)
  assert.match(wakes[1].message, /90m/u)
  assert.doesNotMatch(wakes[1].message, /refused|already claimed/iu)
  assert.deepEqual((await w.run("poll", 10800)).wakes, [wake])
  assert.equal(JSON.parse((await cli(wake.done.slice(2), { now: () => NOW + 3 * HOUR })).out).changed, true)
  assert.equal(w.state().lastWakeCount, 1)
  assert.deepEqual((await w.run("poll", 10801)).wakes, [])
  assert.equal(JSON.parse((await cli(wakes[1].done.slice(2))).out).changed, true)
  assert.deepEqual(w.state().pending, [])
})

test("an old pending event and its refusal cannot backdate an unobserved offer", async () => {
  const w = await causeWorld([issue(4, T(0))], { ...DRAIN, alertSession })
  await w.run("poll", 0)
  const pending = [{ number: 4, title: "Issue 4", updatedAt: T(0), seenAt: T(0), why: "new issue" }]
  writeFileSync(w.paths.state, JSON.stringify({ [DRAIN.repo]: { ...w.state(), pending } }))
  const id = wakeId(DRAIN.repo, pending)
  const receipt = { paths: w.paths, repo: DRAIN.repo, session: DRAIN.session, wake: id, now: NOW }
  ackWake({ ...receipt, error: claimed })
  const first = await w.run("poll", 60)
  assert.deepEqual(first.wakes.map(wake => wake.id), [id])
  ackWake({ ...receipt, error: claimed, now: NOW + 60_000 })
  assert.deepEqual((await w.run("poll", 120)).wakes, first.wakes)
  ackWake({ ...receipt, error: claimed, now: NOW + 120_000 })
  assert.equal(ackWake({ ...receipt, now: NOW + 121_000 }).changed, true)
  assert.doesNotMatch((await w.run("status", 122)).status.join(" "), /delivery unconfirmed/iu)
  assert.deepEqual((await w.run("poll", 180)).wakes, [])
})

test("a held batch waits for a distinct owner, and overlapping polls reserve only one notice", async () => {
  const w = await causeWorld([], DRAIN)
  await w.run("poll", 0)
  w.issues.push(issue(7, T(1)))
  const [wake] = (await w.run("poll", 60)).wakes
  const refuse = seconds => ackWake({ paths: w.paths, repo: wake.repo, wake: wake.id, error: claimed, now: NOW + seconds * 1000 })
  refuse(60)
  refuse(61)
  const duplicate = await w.run("poll", 120)
  assert.deepEqual(duplicate.wakes, [wake])
  assert.doesNotMatch(duplicate.status.join(" "), /alertSession/u)
  refuse(120)
  const missing = await w.run("poll", 180)
  assert.deepEqual(missing.wakes, [wake])
  assert.match(missing.status.join(" "), /#7.*alertSession/u)
  w.configure({ ...DRAIN, alertSession: DRAIN.session.slice(0, 8).toUpperCase() })
  assert.deepEqual((await w.run("poll", 240)).wakes, [wake])
  const read = w.api.openIssues
  w.api.openIssues = async () => {
    w.configure({ ...DRAIN, alertSession })
    return w.issues
  }
  assert.deepEqual((await w.run("poll", 270)).wakes, [wake])
  w.api.openIssues = read
  const [a, b] = await Promise.all([w.run("poll", 300), w.run("poll", 301)])
  const notices = [...a.wakes, ...b.wakes].filter(item => item.session === alertSession)
  assert.equal(notices.length, 1)
  assert.doesNotMatch(notices[0].message, /still-due waits/u)
  const wrong = ackWake({ paths: w.paths, repo: wake.repo, session: DRAIN.session, wake: notices[0].id, now: NOW })
  assert.equal(wrong.changed, false)
  assert.deepEqual(w.state().pending, wake.events)
  assert.throws(() => parseDrainConfig(JSON.stringify({ drains: [{ ...DRAIN, alertSession: " " }] }), "config"), /alertSession/u)
})

test("a changed batch or destination cannot inherit refusals, and a racing receipt wins over a due alert", async () => {
  const w = await causeWorld([], { ...DRAIN, alertSession })
  await w.run("poll", 0)
  w.issues.push(issue(7, T(1)))
  const refuse = async seconds => {
    const { wakes } = await w.run("poll", seconds)
    assert.equal(wakes.length, 1)
    const wake = wakes[0]
    assert.equal((await cli([...wake.done.slice(2), "--error", claimed])).code, 0)
    return wake
  }
  const first = await refuse(60)
  await refuse(120)
  assert.doesNotMatch(w.state().lastError, /not delivered/iu)
  w.issues.push(issue(8, T(2)))
  const next = await refuse(180)
  assert.notEqual(first.id, next.id)
  assert.equal(JSON.parse((await cli([...first.done.slice(2), "--error", claimed])).out).changed, false)
  await refuse(240)
  w.configure({ ...DRAIN, session: "new-drain", alertSession })
  const current = await refuse(300)
  assert.equal(current.id, next.id)
  assert.equal(current.session, "new-drain")
  await refuse(360)
  w.api.openIssues = async () => {
    assert.equal(JSON.parse((await cli(current.done.slice(2))).out).changed, true)
    return w.issues
  }
  const result = await w.run("poll", 420)
  assert.deepEqual(result.wakes, [])
  assert.doesNotMatch(result.status.join(" "), /delivery unconfirmed/iu)
})

test("saves the seen revision and the event before it hands out the wake", async () => {
  const w = await world([issue(1, "2026-11-13T01:00:00Z")])
  await w.poll()
  w.issues[0] = issue(1, "2026-11-13T02:00:00Z", "Issue 1", "v2")
  const out = await pollDrains({ paths: w.paths, connect: w.connect, now: NOW, ackCommand: ["node", "drains.js"] })
  const onDisk = readDrainStates(w.paths.state)[DRAIN.repo]
  matches(onDisk.seen["1"], seenAt("2026-11-13T02:00:00Z"))
  assert.deepEqual(onDisk.pending, out.wakes[0].events)
})

test("a repository that never answers still lets the runner wake both neighbours before its two-minute cutoff", async t => {
  const { paths } = await world([])
  const drains = ["first", "stuck", "last"].map(name => ({ repo: `example/${name}`, session: name }))
  writeFileSync(paths.config, JSON.stringify({ drains }))
  await pollDrains({ paths, now: NOW, connect: async () => ({ login: "reader", claimRefs: noClaims, openIssues: async () => [] }) })
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: NOW + 60_000 })
  let checkpoint, request
  const connect = async (_, options) => ({
    login: "reader",
    claimRefs: noClaims, openIssues: async repo => {
      if (repo !== "example/stuck") return [issue(7, T(1), "Fix the handle")]
      checkpoint = readDrainStates(paths.state)
      request = options.signal
      return new Promise(() => {})
    },
  })
  let printed
  const run = cli(["poll", "--config", paths.config, "--state", paths.state], {
    connect, now: Date.now, env: { XDG_STATE_HOME: path.dirname(paths.state) },
  }).then(value => { printed = value })
  await new Promise(setImmediate)
  t.mock.timers.tick(45_000)
  await new Promise(setImmediate)
  assert.equal(printed?.code, 0, "the runner needs a complete poll result before it stops the command")
  await run
  const result = JSON.parse(printed.out)
  assert.deepEqual(result.wakes.map(wake => [wake.session, wake.events[0].number]), [["first", 7], ["last", 7]])
  assert.equal(request.aborted, true)
  assert.equal(result.errors[0].repo, "example/stuck")
  const [first] = result.wakes
  assert.deepEqual(checkpoint["example/first"].pending, first.events)
  assert.equal(checkpoint["example/first"].seen[7].updatedAt, T(1))
  assert.equal(checkpoint["example/first"].lastWakeAt, undefined)
  // Restart from the exact file a killed runner would have left behind, without its stdout.
  writeFileSync(paths.state, JSON.stringify(checkpoint))
  const restarted = await pollDrains({ paths, now: Date.now() + 60_000, ackCommand: [process.execPath, SCRIPT], connect: async () => ({
    login: "reader", claimRefs: noClaims, openIssues: async repo => repo === "example/stuck" ? [] : [issue(7, T(1), "Fix the handle")],
  }) })
  assert.deepEqual(restarted.wakes[0], first)
  assert.equal(readDrainStates(paths.state)["example/first"].history.length, 1)
  t.diagnostic(`${result.wakes.map(wake => wake.message).join(" ")} ${result.errors[0].error}`)
})

test("the hourly inventory finishes across hard page deadlines, including issues that moved ahead of the saved page", async t => {
  const rows = Array.from({ length: 201 }, (_, i) => ({ ...issue(i + 1, T(1)), comments: 0, labels: [], state: "open" }))
  const w = await world(rows)
  await w.poll()
  const before = w.state()
  const pages = []
  const start = NOW + HOUR
  const during = "2026-11-13T07:01:00Z"
  const moved = { ...rows[100], updated_at: during, title: "Edited during the listing" }
  const closed = { ...rows[101], updated_at: during, state: "closed" }
  const arrival = { ...issue(202, during), state: "open", comments: 0 }
  const late = Promise.withResolvers()
  const connect = (account, options) => connectGithub(account, {
    ...options, env: {}, spawn: () => ({ status: 0, stdout: "fixture" }),
    fetchImpl: async url => {
      const { pathname, searchParams } = new URL(url)
      if (pathname.endsWith("/git/matching-refs/ouro-claims/")) return response([])
      if (pathname.endsWith("/101")) return response(moved)
      if (pathname.endsWith("/102")) return response(closed)
      if (searchParams.get("state") === "all") {
        assert.ok(Date.parse(searchParams.get("since")) < Date.parse(during))
        return response([arrival, moved, closed])
      }
      const page = Number(searchParams.get("page"))
      pages.push(page)
      if (pages.length === 2 || pages.length === 4) return response(late.promise)
      const current = [arrival, moved, ...rows.slice(0, 100), ...rows.slice(102)]
      current[100] = { ...current[100], updated_at: T(0), title: "Stale duplicate" }
      const list = page === 1 ? rows : current
      return response([...list.slice((page - 1) * 100, page * 100), ...(page === 3 ? [{ number: 999, pull_request: {} }] : [])],
        { link: page < 3 ? '<next>; rel="next"' : null })
    },
  })
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: start })
  const run = () => pollDrains({ paths: w.paths, connect, now: Date.now(), clock: Date.now, ackCommand: [] })
  for (const page of [1, 2]) {
    const attempt = run()
    await new Promise(setImmediate)
    t.mock.timers.tick(40_000)
    const partial = await attempt
    assert.equal(partial.errors[0]?.code, "drains_poll_timeout")
    assert.deepEqual(partial.wakes, [])
    const saved = w.state()
    assert.equal(saved.lastOkAt, before.lastOkAt)
    assert.equal(saved.syncedAt, before.syncedAt)
    assert.equal(saved.cursor, before.cursor)
    assert.equal(saved.seen[201].goneAt, undefined)
    assert.equal(saved.seen[101].goneAt, undefined)
    assert.equal(saved.seen[99].updatedAt, T(1))
    const status = drainReport(w.paths, [DRAIN], readDrainStates(w.paths.state), Date.now()).status.join(" ")
    assert.match(status, /stale.*ran out of time/iu)
    assert.match(status, new RegExp(`page ${page + 1}\\b`, "u"))
    assert.doesNotMatch(JSON.stringify(saved), /"body"|fixture/u)
  }
  const final = await run()
  assert.deepEqual(pages, [1, 2, 2, 3, 3])
  assert.deepEqual(final.errors, [])
  assert.equal(w.state().syncedAt, final.at)
  assert.equal(w.state().lastOkAt, final.at)
  assert.equal(w.state().seen[101].updatedAt, during)
  assert.ok(w.state().seen[102].goneAt)
  assert.equal(w.state().seen[999], undefined)
  assert.doesNotMatch(final.status.join(" "), /stale|next page/iu)
  assert.deepEqual(final.wakes[0].events.map(event => event.number), [101])
  ackWake({ paths: w.paths, repo: DRAIN.repo, wake: final.wakes[0].id, now: Date.now() })
  const next = await run()
  assert.deepEqual(next.wakes[0].events.map(event => event.number), [202])
  assert.equal(w.state().openCount, 201)
  const current = w.state()
  late.resolve([issue(999, T(2))])
  await new Promise(setImmediate)
  assert.deepEqual(w.state(), current)
})

test("a page-one retry verifies the still-open pending issue that slid between pages", async t => {
  const rows = Array.from({ length: 201 }, (_, i) => ({ ...issue(i + 1, T(1)), state: "open", comments: 0 }))
  const w = await world(rows.filter(row => row.number !== 101))
  await w.poll()
  w.issues = rows
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: NOW })
  const run = () => pollDrains({ paths: w.paths, connect: w.connect, now: Date.now(), clock: Date.now, ackCommand: [] })
  const [pending] = (await run()).wakes
  assert.equal(pending.events[0].number, 101)
  rows[99].comments = 1
  w.api.openIssuePage = async (_, page) => page === 1
    ? { body: rows.slice(0, 100), next: true }
    : { body: rows.slice(101), next: false }
  w.comments = async () => new Promise(() => {})
  const first = run()
  await new Promise(setImmediate)
  t.mock.timers.tick(40_000)
  assert.equal((await first).errors[0].code, "drains_poll_timeout")
  w.comments = async () => [statusComment(1, T(1))]
  w.api.get = async route => {
    assert.ok(route.endsWith("/101"))
    return { body: rows[100] }
  }
  const retry = await run()
  assert.deepEqual(retry.wakes, [pending])
  assert.equal(w.state().seen[101].goneAt, undefined)
  assert.equal(ackWake({ paths: w.paths, repo: DRAIN.repo, wake: pending.id, now: Date.now() }).changed, true)
  assert.deepEqual((await run()).wakes, [], "a fresh paginated listing checks the same gap")
  assert.equal(w.state().seen[101].goneAt, undefined)
})

for (const claimAs of [undefined, "widget-drain"]) test(`a busy repository's leftovers clear in a few polls without another full listing (${claimAs ?? "unnamed"})`, async () => {
  const wait = time => `Look again by: 2026-11-${time}Z`
  const mark = claimAs ? `<!-- ouro-drain-status: ${claimAs} -->\n${DRAIN_STATUS_MARKER}` : DRAIN_STATUS_MARKER
  const waits = new Map(Array.from({ length: 200 }, (_, i) => [i + 1, wait("14T06:00")]))
  // Both times pass during the burst. Only #6 still asks for its review once it's read.
  waits.set(5, wait("13T06:01")).set(6, wait("13T06:01"))
  const rows = Array.from({ length: 400 }, (_, i) => ({ ...issue(i + 1, T(0)), state: "open", labels: [], assignees: [], comments: 1 }))
  const w = await world(rows, { drain: { ...DRAIN, claimAs } })
  const notes = new Map()
  let elapsed = 0
  w.comments = async (_, n) => {
    elapsed += 500
    if (n === 400 && !notes.has("fixed")) throw new Error("GitHub answered HTTP 502")
    return notes.get(n) ?? [{ ...statusComment(n, T(0)), body: `${waits.get(n) ?? "Triaged."}\n${mark}` }]
  }
  w.api.claimChecks = async () => new Map()
  const pages = []
  w.api.openIssuePage = async (_, page) => {
    pages.push(page)
    return { body: w.issues.toSorted((a, b) => b.updated_at.localeCompare(a.updated_at)).slice((page - 1) * 100, page * 100), next: page * 100 < w.issues.length }
  }
  const windows = []
  w.api.changedIssues = async (_, since) => {
    windows.push(since)
    return { issues: w.issues.filter(row => row.updated_at >= since).toSorted((a, b) => b.updated_at.localeCompare(a.updated_at)) }
  }
  const get = w.api.get
  w.api.get = async route => { elapsed += 50; return get(route) }
  notes.set("fixed")
  await w.poll(NOW)
  notes.delete("fixed")
  // More changes than one poll can read. The oldest one can't be read at all yet.
  const at = minute => new Date(NOW + minute * 60_000).toISOString().replace(".000Z", "Z")
  const change = (row, minute, body) => {
    row.updated_at = at(minute)
    notes.set(row.number, [{ ...statusComment(row.number, at(minute)), body: `${body}\n${mark}` }])
  }
  rows[399].updated_at = at(-60)
  change(rows[4], -30, "No longer waiting.")
  change(rows[5], -30, waits.get(6))
  w.issues.push({ ...rows[0], ...issue(401, at(-30)) })
  notes.set(401, [claimPost(4010, "peer", at(-30))])
  for (const row of rows.slice(6, 130)) change(row, 0, waits.get(row.number))
  const offered = []
  const left = []
  for (let turn = 1; turn <= 5; turn++) {
    if (turn === 2) w.issues.push({ ...rows[0], ...issue(402, at(1.5)), comments: 0 })
    if (turn === 4) notes.set("fixed").set(400, [{ id: 4000, updated_at: at(-60), created_at: at(-60), body: "Still broken.", user: { login: "reader" } }])
    elapsed = 0
    const result = await pollDrains({ paths: w.paths, connect: w.connect, now: NOW + turn * 60_000, ackCommand: [], clock: () => elapsed })
    assert.deepEqual(pages, [], `poll ${turn} lists only what changed`)
    assert.ok(elapsed < 40_000, `poll ${turn} saves its progress in time (${elapsed} ms)`)
    const state = w.state()
    assert.ok(state.syncedAt)
    left.push(state.leftovers?.length ?? 0)
    for (const wake of result.wakes) {
      offered.push(...wake.events.map(event => [turn, event.number]))
      ackWake({ paths: w.paths, repo: DRAIN.repo, wake: wake.id, now: NOW + turn * 60_000 })
    }
  }
  assert.ok(left[0] > 40, "the burst outlasts a poll")
  assert.deepEqual(left.slice(2), [1, 0, 0], "only the issue GitHub wouldn't return is still left, until it does")
  assert.ok(windows.slice(1).every(since => since >= at(-3)), `an old issue left over doesn't replay the changes since it (${windows})`)
  assert.deepEqual(offered.find(([, number]) => number === 402), [2, 402], "a new issue is offered on the next poll")
  assert.deepEqual(offered.map(([, number]) => number).toSorted((a, b) => a - b), claimAs ? [6, 400, 402] : [6, 400, 401, 402], "nothing is offered before its wait and its claim are read")
  assert.ok(offered.find(([, number]) => number === 6)[0] > 1)
})

// Every read takes `ms`, on a clock only the reads move.
function slowReads(w, ms) {
  let elapsed = 0
  for (const name of ["comments", "get", "editPage", "issueEvents", "timeline", "newsOf"]) {
    const read = w.api[name]
    if (read) w.api[name] = async (...args) => { elapsed += ms; return read(...args) }
  }
  return async at => {
    elapsed = 0
    const result = await pollDrains({ paths: w.paths, connect: w.connect, now: at, ackCommand: [], clock: () => elapsed })
    for (const wake of result.wakes) ackWake({ paths: w.paths, repo: DRAIN.repo, wake: wake.id, now: at })
    return result
  }
}

test("a burst of bot body edits is settled and recorded a part at a time, never lost to the time limit", async () => {
  const rows = Array.from({ length: 120 }, (_, i) => issue(i + 1, T(0), `Issue ${i + 1}`, "health: 0"))
  const w = await editsWorld(rows)
  w.api.newsOf = async (_, items) => new Map(items.map(({ number, since }) => [number, { since, comments: number === 1 ? [statusComment(1, iso(NOW + 60_000))] : [], commentsWhole: true, commentsFloor: null, eventsWhole: true, events: [], references: [], heads: [] }]))
  await w.poll()
  const at = NOW + 60_000
  w.issues[0] = { ...w.issues[0], updated_at: iso(at), comments: 1 }
  for (let n = 2; n <= 120; n++) {
    w.hist[n] = history(1)
    w.change(n, at, botEdit(`n${n}`, iso(at)))
  }
  w.delta = async (_, since) => ({ issues: w.issues.filter(row => row.updated_at >= since) })
  const run = slowReads(w, 400)
  const left = []
  for (let turn = 1; turn <= 4; turn++) {
    const result = await run(at + turn * 180_000)
    assert.ok(result.errors.every(error => error.code === "drains_issues_deferred"), JSON.stringify(result.errors))
    assert.deepEqual(result.wakes, [])
    left.push(Object.values(w.state().seen).filter(marker => marker.updatedAt !== iso(at)).length)
  }
  assert.ok(left[0] < 60, `the first poll records what it settled (${left})`)
  assert.equal(left.at(-1), 0)
})

test("an edit history left part-read goes on from there after its issue has dropped out of the changes", async t => {
  const w = await editsWorld([issue(1, T(0), "Health", "health: 0"), issue(2, T(0))])
  await w.poll()
  w.hist[1] = history(400)
  w.change(1, NOW + 60_000, personEdit("human", iso(NOW + 60_000)))
  w.delta = async (_, since) => ({ issues: w.issues.filter(row => row.updated_at >= since) })
  const run = slowReads(w, 16_000)
  await run(NOW + 60_000)
  assert.deepEqual(w.state().leftovers, [1])
  w.issues[1] = issue(2, iso(NOW + 900_000), "Renamed")
  const offered = []
  for (let turn = 1; turn <= 6; turn++) offered.push(...(await run(NOW + 900_000 + turn * 180_000)).wakes.flatMap(wake => wake.events.map(event => event.number)))
  const cursors = w.reads.map(page => page.cursor)
  assert.equal(new Set(cursors).size, cursors.length, `no page is read twice (${cursors})`)
  assert.deepEqual(offered.toSorted(), [1, 2])
  t.diagnostic(`${cursors.length} pages`)
})

test("unchanged issues the overlap lists again can't keep released work from its check", async () => {
  const busy = Array.from({ length: 130 }, (_, i) => i + 100)
  const w = await releasedWorld(undefined, [7])
  const at = iso(NOW + 60_000)
  w.issues.push(...busy.map(number => ({ ...issue(number, at), state: "open", labels: [], assignees: [], comments: 1 })))
  for (const number of busy) w.notes[number] = [statusComment(number, at)]
  w.api.changedIssues = async (_, since) => ({ issues: w.issues.filter(row => row.updated_at >= since) })
  const run = slowReads(w, 500)
  const offered = []
  for (let turn = 1; turn <= 6; turn++) offered.push(...(await run(NOW + 60_000 + turn * 60_000)).wakes.flatMap(wake => wake.events.filter(event => event.released).map(event => event.number)))
  assert.ok(offered.includes(7))
})

for (const claimAs of [undefined, "widget-drain"]) test(`one slow leftover can't keep released work from being offered (${claimAs ?? "unnamed"})`, async () => {
  const w = await releasedWorld(claimAs, [7])
  const slow = { ...issue(50, iso(NOW + 60_000)), state: "open", labels: [], assignees: [], comments: 1 }
  w.issues.push(slow)
  let elapsed = 0
  w.comments = async (_, number) => {
    if (number === 50) { elapsed += 15_000; throw new Error("GitHub answered HTTP 502") }
    elapsed += 300
    return w.notes[number] ?? []
  }
  const offered = []
  for (let turn = 1; turn <= 5; turn++) {
    w.api.changedIssues = async () => ({ issues: turn === 1 ? [slow] : [] })
    elapsed = 0
    const result = await pollDrains({ paths: w.paths, connect: w.connect, now: NOW + turn * 600_000, ackCommand: [], clock: () => elapsed })
    assert.deepEqual(w.state().leftovers, [50])
    assert.match(result.errors[0].error, /^Wait for the next poll: 1 issue\(s\) were left for it: #50 /u)
    for (const wake of result.wakes) {
      if (wake.events.some(event => event.number === 7 && event.released)) offered.push(turn)
      ackWake({ paths: w.paths, repo: DRAIN.repo, wake: wake.id, now: NOW + turn * 600_000 })
    }
  }
  assert.deepEqual(offered, [1, 2, 3, 4, 5])
})

test("released work's long edit history goes on from where it stopped while other issues change", async () => {
  const w = await releasedWorld(undefined, [7])
  const edited = await editsWorld([])
  edited.issues = w.issues
  edited.hist[7] = history(2_500)
  for (const name of ["editPage", "graphqlQuota", "graphqlCost"]) w.api[name] = edited.api[name]
  Object.assign(w.issues[0], { updated_at: iso(NOW + 60_000), body: "health: 1" })
  edited.hist[7].extra.push(botEdit("n", iso(NOW + 60_000)))
  let elapsed = 0
  const read = w.api.editPage
  w.api.editPage = async (...args) => { elapsed += 2_000; return read(...args) }
  let offered
  for (let turn = 1; turn <= 5 && !offered; turn++) {
    w.api.changedIssues = async () => ({ issues: turn === 1 ? [w.issues[0]] : [{ ...issue(100 + turn, iso(NOW + turn * 600_000)), comments: 0 }] })
    elapsed = 0
    const result = await pollDrains({ paths: w.paths, connect: w.connect, now: NOW + turn * 600_000, ackCommand: [], clock: () => elapsed })
    offered = result.wakes.some(wake => wake.events.some(event => event.number === 7 && event.released)) && turn > 1
  }
  const pages = edited.reads.map(page => `${page.backward} ${page.cursor}`)
  assert.equal(new Set(pages).size, pages.length, "no page is read twice")
  assert.ok(offered)
})

test("a claim is read again before a look-again time found in the overlap carries it into a wake", async () => {
  const at = iso(NOW - 60_000)
  const rows = [{ ...issue(5, T(0)), comments: 1, state: "open", labels: [], assignees: [] }, { ...issue(9, at), comments: 1, state: "open", labels: [], assignees: [] }]
  const w = await causeWorld(rows, owner)
  const notes = { 5: claim(50, "Working."), 9: { ...statusComment(90, at), body: `Triaged.\n<!-- ouro-drain-status: ${owner.claimAs} -->\n${DRAIN_STATUS_MARKER}` } }
  w.comments = async (_, number) => [notes[number]]
  w.api.claimChecks = async (_, candidates) => new Map(candidates.map(item => [item.number, false]))
  w.api.changedIssues = async () => ({ issues: [rows[1]] })
  for (const wake of (await w.run("poll", 0)).wakes) ackWake({ paths: w.paths, repo: owner.repo, wake: wake.id, now: NOW })
  notes[5] = claim(50, "Blocked by another team.\nLook again by: 2026-11-15T06:00Z")
  notes[9] = { ...notes[9], body: notes[9].body.replace("Triaged.", "Look again by: 2026-11-13T05:59Z") }
  const [wake] = (await w.run("poll", 60)).wakes
  assert.deepEqual(wake.events.map(event => event.number), [9])
})

test("a refused token while reading what was left over stops the poll and keeps what was left", async () => {
  const w = await deltaWorld([issue(1, T(0))])
  await w.poll()
  w.comments = async () => { throw new Error("offline") }
  w.delta = async () => ({ issues: [{ ...issue(1, T(5)), comments: 1 }] })
  await w.poll(NOW + 60_000)
  w.delta = async () => ({ notModified: true })
  w.api.get = async () => { throw Object.assign(new Error("Set GH_TOKEN."), { code: "drains_gh_token_refused" }) }
  const refused = await w.poll(NOW + 120_000)
  assert.equal(refused.errors[0].code, "drains_gh_token_refused")
  assert.deepEqual(w.state().leftovers, [1])
})

test("a part-read edit history is dropped once its issue no longer needs it", async () => {
  const w = await editsWorld([issue(1, T(0), "Health", "health: 0"), issue(2, T(0))])
  await w.poll()
  w.hist[1] = history(400)
  w.change(1, NOW + 60_000, personEdit("human", iso(NOW + 60_000)))
  w.delta = async (_, since) => ({ issues: w.issues.filter(row => row.updated_at >= since) })
  const run = slowReads(w, 16_000)
  await run(NOW + 60_000)
  assert.ok(w.state().scans["1"])
  w.issues[0] = { ...w.issues[0], title: "Health is failing", updated_at: iso(NOW + 900_000) }
  const offered = (await run(NOW + 960_000)).wakes.flatMap(wake => wake.events.map(event => event.number))
  w.issues[1] = issue(2, iso(NOW + 1_800_000), "Renamed")
  await run(NOW + 1_860_000)
  assert.deepEqual(offered, [1], "a new title is news without its history")
  assert.equal(w.state().scans?.["1"], undefined)
  assert.equal(w.state().leftovers, undefined)
})

test("a release found before a listing paused is read again before it's offered", async () => {
  const row = number => ({ ...issue(number, T(0)), comments: 0, state: "open", labels: [], assignees: [] })
  const w = await deltaWorld([row(7), row(8)])
  await w.poll()
  Object.assign(w.issues[0], { comments: 2, updated_at: T(2) })
  let reads = 0
  w.comments = async (_, number) => {
    if (number !== 7) return []
    reads++
    return [claimPost(70, "peer", T(1)), releasePost(71, "peer", T(2))]
  }
  w.api.claimChecks = async () => new Map()
  let paused = true
  w.api.openIssuePage = async (_, page) => {
    if (page === 2 && paused) throw new Error("GitHub answered HTTP 502")
    return { body: [w.issues[page - 1]], next: page === 1 }
  }
  for (const wake of (await w.poll(NOW + HOUR)).wakes) {
    assert.ok(wake.events.every(event => !event.released), "nothing is offered as free from half a listing")
    ackWake({ paths: w.paths, repo: DRAIN.repo, wake: wake.id, now: NOW + HOUR })
  }
  assert.equal(w.state().seen[7].released.id, 71)
  const before = reads
  paused = false
  w.delta = async () => ({ notModified: true })
  const offered = []
  for (let turn = 1; turn <= 2 && !offered.length; turn++) {
    offered.push(...(await w.poll(NOW + HOUR + turn * 60_000)).wakes.flatMap(wake => wake.events).filter(event => event.released))
  }
  assert.deepEqual(offered.map(event => event.released.id), [71])
  assert.ok(reads > before, "the release is read again first")
})

test("a change made while a listing is paused doesn't move the next delta past the listing's start", async () => {
  const w = await deltaWorld([issue(1, T(0)), issue(2, T(0))])
  await w.poll()
  let paused = true
  w.api.openIssuePage = async (_, page) => {
    if (page === 2 && paused) throw new Error("GitHub answered HTTP 502")
    return { body: [w.issues[page - 1]], next: page === 1 }
  }
  await w.poll(NOW + HOUR)
  paused = false
  w.issues[1] = issue(2, iso(NOW + HOUR + 30_000), "Renamed")
  await w.poll(NOW + HOUR + 60_000)
  assert.equal(w.state().cursor, iso(NOW + HOUR), "what changed on page one meanwhile is still to be read")
})

test("an issue moved to another repository while it was left over stops being left", async () => {
  const w = await deltaWorld([issue(1, T(0))])
  await w.poll()
  w.comments = async () => { throw new Error("offline") }
  w.delta = async () => ({ issues: [{ ...issue(2, T(5)), comments: 1 }] })
  await w.poll(NOW + 60_000)
  assert.deepEqual(w.state().leftovers, [2])
  w.delta = async () => ({ notModified: true })
  w.api.get = async () => ({ body: { ...issue(61, T(6)), state: "open", labels: [], comments: 1, repository_url: "https://api.github.com/repos/acme/gadgets" } })
  const moved = await w.poll(NOW + 120_000)
  assert.deepEqual([moved.errors, moved.wakes], [[], []])
  assert.equal(w.state().leftovers, undefined)
  assert.equal(w.state().seen[61], undefined)
})

for (const claimAs of [undefined, "widget-drain"]) test(`one very slow released issue doesn't starve those read beside it (${claimAs ?? "unnamed"})`, async () => {
  const w = await releasedWorld(claimAs, [1, 2, 3, 4, 5])
  let elapsed = 0
  w.comments = async (_, number) => {
    elapsed += number === 2 ? 33_500 : 100
    return w.notes[number] ?? []
  }
  const offered = new Set()
  for (let turn = 1; turn <= 3; turn++) {
    elapsed = 0
    const result = await pollDrains({ paths: w.paths, connect: w.connect, now: NOW + turn * 60_000, ackCommand: [], clock: () => elapsed })
    for (const wake of result.wakes) {
      for (const event of wake.events) if (event.released) offered.add(event.number)
      ackWake({ paths: w.paths, repo: DRAIN.repo, wake: wake.id, now: NOW + turn * 60_000 })
    }
  }
  assert.deepEqual([...offered].toSorted(), [1, 2, 3, 4, 5])
})

for (const claimAs of [undefined, "widget-drain"]) test(`a released issue that takes too long to read doesn't keep its batch waiting for good (${claimAs ?? "unnamed"})`, async () => {
  const numbers = Array.from({ length: 12 }, (_, i) => i + 1)
  const w = await releasedWorld(claimAs, numbers)
  const get = w.api.get
  let elapsed = 0
  w.api.get = async path => {
    if (!path.endsWith("/2")) return get(path)
    elapsed += 30_000
    throw new Error("GitHub took too long")
  }
  w.api.changedIssues = async () => { elapsed += 5_500; return { notModified: true } }
  const offered = new Set()
  for (let turn = 1; turn <= 4; turn++) {
    elapsed = 0
    const result = await pollDrains({ paths: w.paths, connect: w.connect, now: NOW + turn * 60_000, ackCommand: [], clock: () => elapsed })
    for (const wake of result.wakes) {
      for (const event of wake.events) if (event.released) offered.add(event.number)
      ackWake({ paths: w.paths, repo: DRAIN.repo, wake: wake.id, now: NOW + turn * 60_000 })
    }
  }
  assert.deepEqual(numbers.filter(number => !offered.has(number)), [2])
})

for (const kind of ["released", "reviews", "leftovers"]) test(`reads GitHub is slow to answer never cost a poll its time limit (${kind})`, async t => {
  const numbers = Array.from({ length: 12 }, (_, i) => i + 1)
  const w = kind === "released" ? await releasedWorld("widget-drain", numbers) : await deltaWorld(numbers.map(n => ({ ...issue(n, T(0)), comments: 1 })))
  if (kind !== "released") {
    w.comments = async (_, n) => [{ ...statusComment(n, T(0)), body: `Look again by: 2026-11-13T06:00Z\n${DRAIN_STATUS_MARKER}` }]
    await w.poll()
    const state = w.state()
    state[kind === "reviews" ? "reviewChecks" : "leftovers"] = numbers
    state.pending = []
    writeFileSync(w.paths.state, JSON.stringify({ [DRAIN.repo]: state }))
  }
  w.issues.push({ ...issue(50, iso(NOW + 60_000)), state: "open", labels: [], assignees: [], comments: 0 })
  w.api.changedIssues = async () => ({ issues: [w.issues.at(-1)] })
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: NOW + 60_000 })
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  w.api.get = async path => {
    const number = Number(path.split("/").at(-1))
    await wait([2, 9].includes(number) ? 20_000 : 300)
    return { body: { state: "open", labels: [], assignees: [], ...w.issues.find(row => row.number === number) } }
  }
  const offered = new Set()
  for (let turn = 1; turn <= 3; turn++) {
    let done = false
    const poll = pollDrains({ paths: w.paths, connect: w.connect, now: Date.now(), clock: Date.now, ackCommand: [] }).finally(() => { done = true })
    while (!done) {
      for (let i = 0; i < 20; i++) await new Promise(setImmediate)
      if (!done) t.mock.timers.tick(100)
    }
    const result = await poll
    assert.ok(result.errors.every(error => error.code !== "drains_poll_timeout"), JSON.stringify(result.errors))
    for (const wake of result.wakes) {
      for (const event of wake.events) offered.add(event.number)
      ackWake({ paths: w.paths, repo: DRAIN.repo, wake: wake.id, now: Date.now() })
    }
    t.mock.timers.tick(60_000)
  }
  assert.ok(offered.has(50), "news goes out")
  if (kind === "released") assert.deepEqual(numbers.filter(n => ![2, 9].includes(n) && !offered.has(n)), [])
  else assert.deepEqual((w.state().leftovers ?? []).filter(n => ![2, 9].includes(n)), [])
})

test("an issue both left over and due for review is reported once when one read fails and the next can't be judged", async () => {
  const w = await world([1, 2].map(n => ({ ...issue(n, T(0)), comments: 1, state: "open", labels: [], assignees: [] })), { drain: owner })
  w.comments = async (_, n) => [statusComment(n, T(0))]
  w.api.claimChecks = async () => new Map()
  w.api.changedIssues = async () => ({ notModified: true })
  await w.poll()
  const state = w.state()
  Object.assign(state, { leftovers: [1], reviewChecks: [1, 2], pending: [] })
  writeFileSync(w.paths.state, JSON.stringify({ [owner.repo]: state }))
  const { get, claimRefs } = w.api
  w.api.get = async () => {
    w.api.get = get
    w.api.claimRefs = async () => { w.api.claimRefs = claimRefs; throw new Error("GitHub answered HTTP 502") }
    throw new Error("offline")
  }
  const { errors } = await w.poll(NOW + 60_000)
  assert.equal(errors[0].error, "Wait for the next poll: 2 issue(s) were left for it: #1 (offline), #2 (GitHub answered HTTP 502)")
  assert.deepEqual(w.state().leftovers, [1, 2])
})

test("a refused list of claims leaves the released issues it was read for to the next poll, and the news still goes out", async () => {
  const w = await releasedWorld("widget-drain", [7, 8])
  w.issues.push({ ...issue(50, iso(NOW + 60_000)), state: "open", labels: [], assignees: [], comments: 0 })
  w.api.changedIssues = async () => ({ issues: [w.issues.at(-1)] })
  const get = w.api.get
  const refs = w.api.claimRefs
  w.api.get = async path => {
    w.api.claimRefs = async () => { w.api.claimRefs = refs; throw new Error("GitHub answered HTTP 502") }
    return get(path)
  }
  const result = await w.run(60)
  assert.ok(result.wakes.some(wake => wake.events.some(event => event.number === 50)))
  assert.match(result.errors[0].error, /#7 \(GitHub answered HTTP 502\)/u)
})

for (const ms of [12_000, 60_000]) test(`a leftover GitHub is slow to answer holds up only itself, and its request is dropped (${ms} ms)`, async t => {
  const w = await releasedWorld("widget-drain", [7, 8])
  w.issues.push({ ...issue(2, T(0)), state: "open", labels: [], assignees: [], comments: 0 })
  const state = w.state()
  state.leftovers = [2]
  writeFileSync(w.paths.state, JSON.stringify({ [DRAIN.repo]: state }))
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: NOW + 60_000 })
  const get = w.api.get
  let dropped = 0
  w.api.get = async (path, options) => {
    if (!path.endsWith("/2")) return get(path)
    options.stop?.addEventListener("abort", () => dropped++)
    await new Promise(resolve => setTimeout(resolve, ms))
    return get(path)
  }
  let done = false
  const poll = pollDrains({ paths: w.paths, connect: w.connect, now: Date.now(), clock: Date.now, ackCommand: [] }).finally(() => { done = true })
  while (!done) {
    for (let i = 0; i < 20; i++) await new Promise(setImmediate)
    if (!done) t.mock.timers.tick(100)
  }
  assert.deepEqual((await poll).wakes.flatMap(wake => wake.events.filter(event => event.released).map(event => event.number)), [7, 8])
  assert.equal(dropped, 1)
  assert.deepEqual(w.state().leftovers, [2])
})

test("an issue deleted while it was left over stops being left", async () => {
  const w = await deltaWorld([issue(1, T(0)), issue(2, T(0))])
  await w.poll()
  w.comments = async () => { throw new Error("offline") }
  w.delta = async () => ({ issues: [{ ...issue(1, T(5)), comments: 1 }] })
  await w.poll(NOW + 60_000)
  assert.deepEqual(w.state().leftovers, [1])
  w.issues.shift()
  w.delta = async () => ({ notModified: true })
  assert.deepEqual((await w.poll(NOW + 120_000)).errors, [])
  assert.equal(w.state().leftovers, undefined)
  assert.ok(w.state().seen[1].goneAt)
  assert.equal(w.state().openCount, 1)
})

test("overdue reviews cannot restart the inventory or keep arrivals out of the next delta", async t => {
  const rows = Array.from({ length: 38 }, (_, i) => ({ ...issue(i + 1, T(1)), state: "open", comments: 0 }))
  const w = await deltaWorld(rows)
  await w.poll()
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: NOW + HOUR })
  const run = () => pollDrains({ paths: w.paths, connect: w.connect, now: Date.now(), clock: Date.now, ackCommand: [] })
  for (const row of rows.slice(0, 37)) row.comments = 1
  let pause = true
  const pages = []
  w.api.openIssuePage = async (_, page) => {
    pages.push(page)
    if (page === 2 && pause) return new Promise(() => {})
    return { body: page === 1 ? rows.slice(0, 37) : [rows[37]], next: page === 1 }
  }
  w.api.get = async route => {
    t.mock.timers.tick(100)
    return { body: rows[Number(route.split("/").at(-1)) - 1] }
  }
  w.comments = async (_, number) => {
    if (!pause) t.mock.timers.tick(1_000)
    return [{ ...statusComment(number, T(1)), body: !pause && number === 37 ? "Withdrawn" : "Look again by: 2026-11-13T06:59Z" }]
  }
  const first = run()
  await new Promise(setImmediate)
  t.mock.timers.tick(40_000)
  assert.deepEqual((await first).wakes, [])
  pause = false
  const reviews = []
  const arrivals = []
  w.delta = async () => {
    w.delta = async () => ({ notModified: true })
    return { issues: [issue(39, "2026-11-13T07:00:30Z")] }
  }
  for (let i = 0; i < 4; i++) {
    const result = await run()
    assert.deepEqual(result.errors, [])
    if (i === 0) assert.match(result.status.join(" "), /reviews left to verify: 17/u)
    for (const wake of result.wakes) {
      for (const event of wake.events) (event.lookAgain ? reviews : arrivals).push(event.number)
      ackWake({ paths: w.paths, repo: DRAIN.repo, wake: wake.id, now: Date.now() })
    }
  }
  assert.deepEqual(pages, [1, 2, 2])
  assert.deepEqual(arrivals, [39])
  assert.deepEqual(reviews, Array.from({ length: 36 }, (_, i) => i + 1))
  assert.equal(w.state().seen[37].lookAgain.times, undefined)
})

for (const claimAs of [undefined, "widget-drain"]) test(`a page-one restart rechecks a rejected review before offering it again (${claimAs ?? "ordinary"})`, async t => {
  const w = await world([{ ...issue(1, T(1)), comments: 1 }, issue(2, T(1))], { drain: { ...DRAIN, claimAs } })
  const reply = { ...statusComment(1, T(1)), body: "Look again by: 2026-11-13T06:00Z" }
  w.comments = async () => [reply]
  w.refuse = "offline"
  assert.equal((await w.poll()).wakes[0].events[0].number, 1)
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: NOW + 60_000 })
  w.issues[1].comments = 1
  w.comments = async (_, n) => n === 1 ? [reply] : new Promise(() => {})
  const attempt = w.poll(Date.now())
  await new Promise(setImmediate)
  t.mock.timers.tick(40_000)
  assert.deepEqual((await attempt).wakes, [])
  w.comments = async (_, n) => [statusComment(n, T(1))]
  assert.deepEqual((await w.poll(Date.now())).wakes, [])
  assert.deepEqual(w.state().pending, [])
  assert.equal(w.state().seen[1].lookAgain.times, undefined)
})

test("a saved review waits for room and a fresh read, including on a 304 after the inventory", async t => {
  const row = { ...issue(1, T(1)), comments: 1, state: "open" }
  const w = await deltaWorld([row, issue(2, T(1))])
  w.comments = async () => [statusComment(1, T(1))]
  await w.poll()
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: NOW + HOUR })
  const run = () => pollDrains({ paths: w.paths, connect: w.connect, now: Date.now(), clock: Date.now, ackCommand: [] })
  const wait = { ...statusComment(1, T(1)), body: "Look again by: 2026-11-13T06:59Z" }
  w.issues[1].comments = 1
  w.comments = async (_, n) => n === 1 ? [wait] : new Promise(() => {})
  const first = run()
  await new Promise(setImmediate)
  t.mock.timers.tick(40_000)
  assert.deepEqual((await first).wakes, [])
  w.comments = async (_, n) => {
    if (n === 2) t.mock.timers.tick(36_000)
    return n === 1 ? [wait] : [statusComment(n, T(1))]
  }
  assert.deepEqual((await run()).wakes, [])
  w.api.get = async () => { throw new Error("review unavailable") }
  const unavailable = await run()
  assert.deepEqual(unavailable.wakes, [])
  assert.match(unavailable.errors[0].error, /review unavailable/u)
  w.api.get = async () => ({ body: { ...row, labels: [] } })
  w.comments = async (_, n) => n === 1 ? [wait] : [statusComment(n, T(1))]
  assert.deepEqual((await run()).wakes[0].events.map(event => event.number), [1])
})

test("a resumed page checks missing issues at the REST reserve and never accepts a stale replacement", async () => {
  const w = await world([issue(1, T(1)), issue(2, T(2)), issue(3, T(3))])
  await w.poll()
  const before = w.state()
  const pages = []
  let remaining = 26
  w.api.quota = () => ({ remaining, reset: (NOW + 120_000) / 1000, limit: 5000, at: new Date(NOW).toISOString() })
  w.api.openIssuePage = async (_, page) => {
    pages.push(page)
    if (page === 1) remaining--
    return { body: page === 1 ? [w.issues[0]] : [], next: page === 1 }
  }
  const first = await w.poll()
  assert.equal(first.errors[0].code, "drains_rate_limited")
  assert.deepEqual(pages, [1])
  assert.equal(w.state().lastOkAt, before.lastOkAt)
  remaining = 5000
  const checked = []
  w.api.get = async route => {
    checked.push(route)
    if (route.endsWith("/2")) return { body: { ...w.issues[1], state: "closed" } }
    return { body: { ...issue(3, T(1)), state: "open" } }
  }
  const stale = await w.poll(NOW + 120_000)
  assert.equal(stale.errors[0].code, "drains_issues_deferred")
  assert.equal(w.state().seen[3].updatedAt, T(3))
  assert.equal(w.state().seen[3].goneAt, undefined)
  assert.equal(w.state().cursor, before.cursor)
  assert.ok(w.state().seen[2].goneAt)
  w.api.get = async route => {
    checked.push(route)
    return { body: { ...w.issues[2], state: "open" } }
  }
  assert.deepEqual((await w.poll(NOW + 180_000)).errors, [])
  assert.deepEqual(checked.map(route => route.split("/").at(-1)), ["2", "3", "3"])
  assert.equal(w.state().openCount, 2)
})

test("an earlier page's incomplete changes are kept by number, so the cursor moves on and later pages still contribute news", async () => {
  const w = await world([issue(1, T(1))])
  await w.poll()
  w.api.openIssuePage = async (_, page) => page === 1
    ? { body: [{ ...issue(1, T(2)), comments: 1 }, { ...issue(2, T(3)), comments: 1 }], next: true }
    : { body: [issue(3, T(5))], next: false }
  const out = await w.poll()
  assert.equal(out.errors[0].code, "drains_comments_incomplete")
  assert.deepEqual(out.wakes[0].events.map(event => event.number), [3])
  assert.equal(w.state().cursor, T(5))
  assert.deepEqual(w.state().leftovers, [1, 2])
  assert.equal(w.state().seen[1].updatedAt, T(1))
  assert.equal(w.state().seen[2], undefined)
})

test("a saved page cannot offer a withdrawn wait or stand in for a different polling account", async () => {
  const w = await world([issue(1, T(1))])
  await w.poll()
  const held = { ...w.issues[0], state: "open", comments: 1 }
  const pages = []
  let wait = true
  let fail = true
  w.api.openIssuePage = async (_, page) => {
    pages.push(page)
    if (fail && page === 2) throw new Error("offline")
    return { body: page === 1 ? [held] : [], next: page === 1 }
  }
  w.api.get = async () => ({ body: held })
  w.comments = async () => [{ ...statusComment(1, T(1)), body: wait ? "Look again by: 2026-11-13T05:00Z" : "Cleared" }]
  assert.deepEqual((await w.poll()).wakes, [])
  assert.deepEqual(w.state().seen[1].lookAgain.times, ["2026-11-13T05:00Z"])
  fail = false
  wait = false
  assert.deepEqual((await w.poll(NOW + 60_000)).wakes, [])
  assert.deepEqual(w.state().seen[1].lookAgain, { count: 1 })
  fail = true
  wait = true
  await w.poll(NOW + 120_000)
  w.api.login = "replacement"
  fail = false
  assert.deepEqual((await w.poll(NOW + 180_000)).wakes, [])
  assert.deepEqual(w.state().seen[1].lookAgain, { count: 1 })
  assert.deepEqual(pages, [1, 2, 2, 1, 2, 1, 2])
})

test("a delivery recorded between repository checkpoints cannot be undone by a later save", async () => {
  const { paths } = await world([])
  const other = { repo: "example/other", session: "other" }
  writeFileSync(paths.config, JSON.stringify({ drains: [DRAIN, other] }))
  const connect = async () => ({ login: "reader", claimRefs: noClaims, openIssues: async () => [] })
  await pollDrains({ paths, now: NOW, connect })
  const { wakes } = await pollDrains({ paths, now: NOW + 60_000, ackCommand: [], connect: async () => ({
    login: "reader", claimRefs: noClaims, openIssues: async repo => {
      if (repo === other.repo) {
        const { pending } = readDrainStates(paths.state)[DRAIN.repo]
        ackWake({ paths, repo: DRAIN.repo, wake: wakeId(DRAIN.repo, pending), now: NOW + 61_000 })
      }
      return [issue(7, T(1))]
    },
  }) })
  assert.deepEqual(wakes.map(wake => wake.session), ["other"])
  assert.equal(readDrainStates(paths.state)[DRAIN.repo].lastWakeCount, 1)
})

test("a crash on the next read keeps the first inventory without counting its wake as offered", async () => {
  const w = await world([], { drain: tracked })
  const other = { repo: "example/other", session: "other", account: "other" }
  const drains = [tracked, other]
  writeFileSync(w.paths.config, JSON.stringify({ drains }))
  const args = { paths: w.paths, now: NOW, ackCommand: [] }
  await pollDrains({ ...args, connect: w.connect })
  w.issues.push(issue(9, T(1)))
  const crashed = () => { throw new Error("runner stopped") }
  await assert.rejects(pollDrains({ ...args, now: NOW + 60_000,
    connect: async account => account === "other" ? { ...w.api, calls: crashed } : w.api,
  }), /runner stopped/u)
  const saved = readDrainStates(w.paths.state)
  const report = drainReport(w.paths, drains, saved, NOW + 62_000)
  assert.equal(saved[DRAIN.repo].pending[0].number, 9)
  assert.equal(report.causeState[DRAIN.repo].causes[0]?.firstOfferDeadline, null)
  const retry = await pollDrains({ ...args, now: NOW + 120_000, connect: w.connect })
  assert.equal(retry.wakes[0].events[0].number, 9)
  assert.equal(retry.causeState[DRAIN.repo].causes[0].firstOfferDeadline, new Date(NOW + 240_000).toISOString())
})

test("a late checkpoint cannot restore a drain another poll removed", async () => {
  const w = await world([])
  await w.poll()
  w.api.openIssues = async () => {
    writeFileSync(w.paths.config, JSON.stringify({ drains: [] }))
    await pollDrains({ paths: w.paths, now: NOW + 61_000, connect: w.connect })
    return [issue(2, T(1))]
  }
  const late = await pollDrains({ paths: w.paths, now: NOW + 60_000, connect: w.connect, ackCommand: [] })
  assert.deepEqual(late.wakes, [])
  assert.deepEqual(readDrainStates(w.paths.state), {})
})

test("partial polls start with the longest wait, counting failed and timed-out attempts but not skipped repositories", async t => {
  const { paths } = await world([])
  const drains = ["fails", "stuck", "older", "oldest", "tail"].map(name => ({ repo: `example/${name}`, session: name }))
  writeFileSync(paths.config, JSON.stringify({ drains }))
  const before = Object.fromEntries(drains.map(({ repo }, i) => [repo, {
    seeded: true, seen: {}, pending: [], lastPollAt: new Date(NOW - [5, 4, 2, 3, 1][i] * 60_000).toISOString(),
    calls: { total: 5, notModified: 3 },
  }]))
  writeFileSync(paths.state, JSON.stringify(before))
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: NOW })
  const order = []
  const connect = async () => ({ login: "reader", calls: () => ({ total: 1, notModified: 0 }),
    quota: () => ({ remaining: 900, limit: 5000, reset: (NOW + HOUR) / 1000, at: new Date(NOW).toISOString() }),
    claimRefs: noClaims, openIssues: async repo => {
      order.push(repo)
      if (repo === "example/fails") throw new Error("offline")
      if (repo === "example/stuck") return new Promise(() => {})
      return [issue(1, T(1))]
    },
  })
  const run = async () => {
    order.length = 0
    let result
    const started = Date.now()
    const poll = pollDrains({ paths, connect, now: started, clock: Date.now, ackCommand: [],
      env: { DESK_DRAINS_POLL_STARTED_AT: String(started - 60_000) } }).then(value => { result = value })
    await new Promise(setImmediate)
    t.mock.timers.tick(30_000)
    await new Promise(setImmediate)
    assert.ok(result, "return before the runner times out, including time the launcher already used")
    await poll
    return result
  }
  const first = await run()
  assert.deepEqual(order, ["example/fails", "example/stuck"])
  assert.deepEqual(first.errors.map(entry => entry.repo), ["example/fails", "example/stuck"])
  const checkpoint = readDrainStates(paths.state)
  assert.equal(first.calls, 2)
  assert.match(first.status[0], /used 2 calls, 0 of them not modified/u)
  assert.match(quotaLines(drains, checkpoint, Date.now())[0], /used 2 calls, 0 of them not modified/u)
  assert.deepEqual(checkpoint["example/oldest"], before["example/oldest"])
  assert.equal(checkpoint["example/stuck"].lastOkAt, undefined)
  const second = await run()
  assert.deepEqual(order.slice(0, 3), ["example/oldest", "example/older", "example/tail"])
  assert.deepEqual(second.wakes.map(wake => wake.session), ["older", "oldest", "tail"])
  assert.ok(second.errors.some(entry => entry.repo === "example/stuck"))
  await run()
  await run()
  assert.ok(order.includes("example/tail"), "repeated hangs do not keep a healthy drain out")
})

test("a short tail cannot keep giving the last repository too little time to finish", async t => {
  const { paths } = await world([])
  const drains = ["slow-a", "slow-b", "fresh"].map(name => ({ repo: `example/${name}`, session: name, causeOfferSeconds: 120 }))
  writeFileSync(paths.config, JSON.stringify({ drains }))
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: NOW })
  const order = []
  const connect = async () => ({ login: "reader", claimRefs: noClaims, openIssues: async repo => {
    order.push(repo)
    if (repo !== "example/fresh") return new Promise(() => {})
    return []
  } })
  const run = () => pollDrains({ paths, now: Date.now(), clock: Date.now, connect, ackCommand: [] })
  const first = run()
  await new Promise(setImmediate)
  t.mock.timers.tick(40_000)
  await new Promise(setImmediate)
  t.mock.timers.tick(40_000)
  const partial = await first
  assert.deepEqual(order, ["example/slow-a", "example/slow-b"])
  assert.equal(partial.causeState["example/fresh"].freshness, "unknown")
  assert.equal(readDrainStates(paths.state)["example/fresh"], undefined)
  order.length = 0
  const next = run()
  await new Promise(setImmediate)
  assert.equal(order[0], "example/fresh")
  t.mock.timers.tick(40_000)
  await new Promise(setImmediate)
  t.mock.timers.tick(40_000)
  assert.equal((await next).causeState["example/fresh"].freshness, "fresh")
})

test("a slow session recovery uses its repository’s turn, leaving the next drain time to wake", async t => {
  const { paths } = await world([])
  const other = { repo: "example/other", session: "other" }
  const empty = { seeded: true, seen: {}, pending: [] }
  writeFileSync(paths.config, JSON.stringify({ drains: [DRAIN, other] }))
  writeFileSync(paths.state, JSON.stringify({
    [DRAIN.repo]: { ...empty, targetGone: { session: DRAIN.session } }, [other.repo]: empty,
  }))
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: NOW })
  const read = []
  const out = await pollDrains({ paths, now: NOW, clock: Date.now, ackCommand: [],
    recover: ({ timeout }) => t.mock.timers.tick(timeout),
    connect: async () => ({ login: "reader", claimRefs: noClaims, openIssues: async repo => { read.push(repo); return [issue(4, T(2))] } }),
  })
  assert.deepEqual(read, [other.repo])
  assert.equal(out.errors[0].repo, DRAIN.repo)
  assert.equal(out.wakes[0].session, other.session)
})

test("a timeout cancels the GitHub read, keeps its quota and cannot replay an unverified assignment", async t => {
  const w = await world([], { drain: owner })
  await w.poll()
  w.issues.push(issue(12, T(1)))
  const args = { paths: w.paths, now: NOW + 60_000, ackCommand: [] }
  const [first] = (await pollDrains({ ...args, connect: w.connect })).wakes
  assert.equal(first.events[0].why, "new issue")
  const before = w.state()
  const late = Promise.withResolvers()
  let request
  const connect = (account, options) => connectGithub(account, {
    ...options, env: {}, spawn: () => ({ status: 0, stdout: "fixture" }),
    fetchImpl: async (url, { signal }) => {
      if (url.endsWith("/user")) return response({ login: account })
      request = signal
      return response(late.promise, { headers: {
        "x-ratelimit-remaining": "15", "x-ratelimit-limit": "5000", "x-ratelimit-reset": String((NOW + HOUR) / 1000),
      } })
    },
  })
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const pending = pollDrains({ ...args, connect, now: NOW + 120_000 })
  await new Promise(setImmediate)
  t.mock.timers.tick(45_000)
  const result = await pending
  assert.equal(request?.aborted, true)
  assert.deepEqual(result.wakes, [])
  const after = w.state()
  assert.equal(after.quota.remaining, 15)
  assert.equal(after.pending[0].waitForRead, true)
  assert.deepEqual(after.seen, before.seen)
  assert.equal(after.lastOkAt, before.lastOkAt)
  late.resolve([])
  await new Promise(setImmediate)
  assert.deepEqual(w.state(), after)
  assert.deepEqual((await pollDrains({ ...args, connect: w.connect, now: NOW + 180_000 })).wakes, [])
})

test("an ack for an older batch does not clear a newer one, and an ack with nothing waiting changes nothing", async () => {
  const w = await world([issue(1, "2026-11-13T01:00:00Z")])
  await w.poll()
  w.issues[0] = issue(1, "2026-11-13T02:00:00Z", "Issue 1", "v2")
  const first = await pollDrains({ paths: w.paths, connect: w.connect, now: NOW, ackCommand: [] })
  w.issues[0] = issue(1, "2026-11-13T03:00:00Z", "Issue 1", "v3")
  await pollDrains({ paths: w.paths, connect: w.connect, now: NOW, ackCommand: [] })
  const stale = ackWake({ paths: w.paths, repo: DRAIN.repo, wake: first.wakes[0].id, now: NOW })
  assert.equal(stale.changed, false)
  assert.match(stale.reason, /changed after this wake was made/u)
  assert.equal(w.state().pending.length, 1)
  const current = ackWake({ paths: w.paths, repo: DRAIN.repo, wake: wakeId(DRAIN.repo, w.state().pending), now: NOW })
  assert.equal(current.changed, true)
  assert.deepEqual(ackWake({ paths: w.paths, repo: DRAIN.repo, wake: "x", now: NOW }), { ok: true, changed: false, over: true, reason: "nothing is waiting" })
  assert.deepEqual(ackWake({ paths: w.paths, repo: "other/repo", wake: "x", now: NOW }), { ok: true, changed: false, reason: "nothing is waiting" })
})

test("a refusal with no reason is still recorded as a failed wake", async () => {
  const w = await world([issue(1, "2026-11-13T01:00:00Z")])
  await w.poll()
  w.issues[0] = issue(1, "2026-11-13T02:00:00Z", "Issue 1", "v2")
  w.refuse = "the app refused the message"
  await w.poll()
  assert.equal(w.state().lastError, "the wake was not delivered: the app refused the message")
  assert.equal(w.state().pending.length, 1)
})

test("an ack that lands while a poll reads GitHub is kept, and the poll's wake is not sent again", async () => {
  const w = await world([])
  await w.poll()
  w.issues = [issue(1, T(1))]
  const poll = () => pollDrains({ paths: w.paths, connect: w.connect, now: NOW, ackCommand: [] })
  const { wakes: [first] } = await poll()
  const read = w.api.openIssues
  w.api.openIssues = async (...args) => {
    ackWake({ paths: w.paths, repo: DRAIN.repo, wake: first.id, now: NOW })
    return read(...args)
  }
  assert.deepEqual((await poll()).wakes, [])
  matches(w.state(), { lastWakeCount: 1 })
  w.api.openIssues = read
  assert.deepEqual((await poll()).wakes, [])
})

test("polls every drain once, one wake per repository, and forgets repositories no longer configured", async () => {
  const dir = await mkTempRoot("desk-drains-")
  const paths = { config: path.join(dir, "config.json"), state: path.join(dir, "state.json") }
  const other = { repo: "acme/gadgets", session: "9fd90fff-2ae7-4f49-8356-bd8c0b66d6db" }
  writeFileSync(paths.config, JSON.stringify({ drains: [DRAIN, other] }))
  let updated = "2026-11-13T01:00:00Z"
  let title = "before"
  const connect = async () => ({ login: "x", claimRefs: noClaims, openIssues: async (repo) => [issue(repo === DRAIN.repo ? 1 : 7, updated, title)], comments: async () => [], issueEvents: async () => [] })
  const run = (at) => pollDrains({ paths, connect, now: at, ackCommand: [] })
  assert.deepEqual((await run(NOW)).wakes, [])
  updated = "2026-11-13T02:00:00Z"
  title = "after"
  const out = await run(NOW)
  assert.deepEqual(out.wakes.map((wake) => wake.session), [DRAIN.session, other.session])
  writeFileSync(paths.config, JSON.stringify({ drains: [DRAIN] }))
  await run(NOW)
  assert.deepEqual(Object.keys(readDrainStates(paths.state)), [DRAIN.repo])
  assert.deepEqual(readDrainStates(path.join(dir, "missing.json")), {})
})

test("the issue-drain-intake eval wakes its agent with the text a drain really gets", () => {
  const suite = JSON.parse(readFileSync(new URL("../../../../../evals/issue-drain-intake.json", import.meta.url), "utf8"))
  const events = [{ number: 7, title: "See Diary's released fixes working", why: "comment 41 by github-actions[bot]" }]
  assert.equal(suite.cases.find(({ id }) => id === "wake-bot-list").prompt, wakeMessage("example/diary", events))
})

test("wakeMessage shortens long titles and long lists", () => {
  const events = Array.from({ length: 22 }, (_, i) => ({ number: i + 1, title: i === 0 ? "x".repeat(200) : "t", updatedAt: "u" }))
  const text = wakeMessage("a/b", events)
  assert.ok(text.includes(`#1 ${"x".repeat(119)}…, #2 t`))
  assert.match(text, /#20 t, and 2 more\. Drain them\. Open the `draining-issues` skill/u)
})

test("status lines show the last successful poll and its lag, the last attempt, open count, events waiting and for how long, last wake and last error per drain", () => {
  const drains = [DRAIN, { repo: "acme/gadgets", session: "48a0f0ab-56ad-406d-8831-5352815be337" }, { repo: "a/b", session: "12345678-0000" }, { repo: "c/d", session: "abcdefgh-1" }, { repo: "e/f", session: "fedcba98-2" }]
  const iso = (ago) => new Date(NOW - ago).toISOString()
  const states = {
    [DRAIN.repo]: { seeded: true, seen: {}, pending: [{ number: 1, title: "t", updatedAt: "u", seenAt: iso(2 * HOUR) }, { number: 2, title: "t", updatedAt: "u" }], lastPollAt: iso(20_000), lastOkAt: iso(25 * 60_000), openCount: 7, lastWakeAt: iso(12 * 60_000), lastWakeCount: 1, lastError: "GitHub answered HTTP 502" },
    "acme/gadgets": { seeded: true, seen: {}, pending: [], lastPollAt: iso(4 * HOUR), lastWakeAt: iso(3 * HOUR), lastWakeCount: 3 },
    "c/d": { seeded: true, seen: {}, pending: [], lastPollAt: iso(0), lastOkAt: iso(0), openCount: 0 },
    "e/f": { seeded: true, seen: {}, pending: [], lastPollAt: iso(0), lastError: "no token", openCount: 3 },
  }
  assert.deepEqual(drainStatusLines(drains, states, NOW), [
    `issue drain acme/widgets -> 58fbd57e: last ok poll ${iso(25 * 60_000)} (lag 25m), polled just now, 7 open, 2 waiting (oldest 2h), last wake 12m ago (1 issue), last error: GitHub answered HTTP 502`,
    `issue drain acme/gadgets -> 48a0f0ab: stale: last ok poll ${iso(4 * HOUR)} (lag 4h), no recent poll, polled 4h ago, ? open, 0 waiting, last wake 3h ago (3 issues)`,
    "issue drain a/b -> 12345678: not polled yet",
    `issue drain c/d -> abcdefgh: last ok poll ${iso(0)} (lag under 1m), polled just now, 0 open, 0 waiting, last wake never`,
    "issue drain e/f -> fedcba98: no ok poll recorded, polled just now, 3 open, 0 waiting, last wake never, last error: no token",
  ])
})

test("the config is validated, never silently trimmed to fewer drains", () => {
  const ok = parseDrainConfig(JSON.stringify({ drains: [{ repo: "a/b", session: " s ", account: " me ", ignoredBodyTrailers: [" Active-at "], ignoredLabels: [" agent:drain "], ignoreLabels: [" ^waiting: "], ignoreComments: [{ author: " ci[bot] ", match: "^took" }, { author: "other[bot]" }] }, { repo: "c/d", session: "t" }] }), "config.json")
  assert.deepEqual(ok, [{ repo: "a/b", session: "s", account: "me", ignoredBodyTrailers: ["Active-at"], ignoredLabels: ["agent:drain"], ignoreLabels: ["^waiting:"], ignoreComments: [{ author: "ci[bot]", match: "^took" }, { author: "other[bot]" }] }, { repo: "c/d", session: "t" }])
  for (const [entry, message] of [
    [null, "drains[0] is not an object"],
    [{ repo: "no-slash", session: "s" }, "drains[0].repo"],
    [{ repo: "a/b", session: " " }, "drains[0].session"],
    [{ repo: "a/b", session: "s", account: 3 }, "drains[0].account"],
    [{ repo: "a/b", session: "s", claimAs: "widgets" }, "drains[0].claimAs"],
    [{ repo: "a/b", session: "s", account: "me", claimAs: "remote\nagent" }, "drains[0].claimAs"],
    [{ repo: "a/b", session: "s", ignoredBodyTrailers: "Active-at" }, "drains[0].ignoredBodyTrailers"],
    [{ repo: "a/b", session: "s", ignoredBodyTrailers: ["Active-at:"] }, "drains[0].ignoredBodyTrailers"],
    [{ repo: "a/b", session: "s", ignoredBodyTrailers: [3] }, "drains[0].ignoredBodyTrailers"],
    [{ repo: "a/b", session: "s", ignoredLabels: "agent:drain" }, "drains[0].ignoredLabels"],
    [{ repo: "a/b", session: "s", ignoredLabels: [" "] }, "drains[0].ignoredLabels"],
    [{ repo: "a/b", session: "s", ignoreLabels: "^waiting:" }, "drains[0].ignoreLabels is not a list"],
    [{ repo: "a/b", session: "s", ignoreLabels: [" "] }, "drains[0].ignoreLabels is not a list"],
    [{ repo: "a/b", session: "s", ignoreLabels: ["("] }, "drains[0].ignoreLabels[0] is not a valid regular expression"],
    [{ repo: "a/b", session: "s", ignoreComments: "ci[bot]" }, "drains[0].ignoreComments is not a list"],
    [{ repo: "a/b", session: "s", ignoreComments: [null] }, "drains[0].ignoreComments[0].author"],
    [{ repo: "a/b", session: "s", ignoreComments: [{ author: " " }] }, "drains[0].ignoreComments[0].author"],
    [{ repo: "a/b", session: "s", ignoreComments: [{ author: "ci[bot]", match: 3 }] }, "drains[0].ignoreComments[0].match is not a regular expression"],
    [{ repo: "a/b", session: "s", ignoreComments: [{ author: "ci[bot]", match: "(" }] }, "drains[0].ignoreComments[0].match is not a valid regular expression"],
  ]) assert.throws(() => parseDrainConfig(JSON.stringify({ drains: [entry] }), "config.json"), (error) => error.message.includes(message), message)
  assert.throws(() => parseDrainConfig(JSON.stringify({ drains: [{ repo: "a/b", session: "s" }, { repo: "a/b", session: "t" }] }), "config.json"), /listed twice/u)
  assert.throws(() => parseDrainConfig("{", "config.json"), /not valid JSON/u)
  assert.throws(() => parseDrainConfig("[]", "config.json"), /no "drains" array/u)
  assert.throws(() => parseDrainConfig('{"drains":{}}', "config.json"), /no "drains" array/u)
})

test("a missing config is no drains; an unreadable one is a failure that says why", async () => {
  const dir = await mkTempRoot("desk-drains-")
  assert.deepEqual(readDrainConfig(path.join(dir, "none.json")), [])
  assert.throws(() => readDrainConfig(dir), /cannot be read \(EISDIR\)/u)
})

test("state and config live in Desk's state folder, from XDG_STATE_HOME or the home folder", () => {
  assert.equal(drainsHome({ env: { XDG_STATE_HOME: "/x/state" }, homeDir: "/h" }), path.join("/x/state", "ouroboros-skills", "desk", "drains"))
  assert.equal(drainsHome({ env: { XDG_STATE_HOME: "relative" }, homeDir: "/h" }), path.join("/h", ".local", "state", "ouroboros-skills", "desk", "drains"))
  assert.equal(drainsHome({ env: {}, homeDir: "/h" }), path.join("/h", ".local", "state", "ouroboros-skills", "desk", "drains"))
  assert.ok(drainsHome().endsWith(path.join("ouroboros-skills", "desk", "drains")))
  assert.equal(drainPaths().config, path.join(drainsHome(), "config.json"))
  assert.deepEqual(drainPaths({ env: { XDG_STATE_HOME: "/x" } }), { config: path.join("/x", "ouroboros-skills", "desk", "drains", "config.json"), state: path.join("/x", "ouroboros-skills", "desk", "drains", "state.json") })
})

const response = (body, { status = 200, link = null, headers = {} } = {}) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body), headers: { get: (name) => (name === "link" ? link : headers[name] ?? null), has: (name) => name in headers } })

test("lists open issues without pull requests across pages and reads comments since a time, with the account's token", async () => {
  const spawned = []
  const spawn = (...args) => { spawned.push(args); return { status: 0, stdout: "tok\n" } }
  const answers = [
    response({ login: "Maintainer-Real" }),
    response([issue(1, "u1"), { ...issue(2, "u2"), pull_request: {} }], { link: '<next>; rel="next"' }),
    response([issue(3, "u3")]),
    response([{ body: "c", updated_at: "u" }]),
    response([{ id: 1, event: "reopened", created_at: "u" }]),
    response([{ id: 2, event: "cross-referenced", created_at: "u" }]),
    response({ head: { ref: "drain-5-x" } }),
  ]
  const urls = []
  const headers = []
  const fetchImpl = async (url, init) => { urls.push(url); headers.push(init.headers); return answers.shift() }
  const api = await connectGithub("maintainer", { spawn, fetchImpl, env: { PATH: "/bin", GH_TOKEN: "ambient", GITHUB_TOKEN: "ambient", GH_HOST: "x" } })
  assert.deepEqual(spawned[0].slice(0, 2), ["gh", ["auth", "token", "--hostname", "github.com", "--user", "maintainer"]])
  assert.deepEqual(Object.keys(spawned[0][2].env).filter((name) => /TOKEN|HOST/u.test(name)), [])
  assert.equal(api.login, "Maintainer-Real", "the token decides who the drain is, not the configured name")
  assert.deepEqual((await api.openIssues("o/r")).map((item) => item.number), [1, 3])
  assert.equal(urls[0], "https://api.github.com/user")
  assert.equal(urls[1], "https://api.github.com/repos/o/r/issues?state=open&sort=updated&direction=desc&per_page=100&page=1")
  assert.ok(urls[2].endsWith("&page=2"))
  assert.equal(headers[1].Authorization, "Bearer tok")
  assert.deepEqual(await api.comments("o/r", 5, "2026-11-13T01:00:00Z"), [{ body: "c", updated_at: "u" }])
  assert.equal(urls[3], "https://api.github.com/repos/o/r/issues/5/comments?since=2026-11-13T01%3A00%3A00Z&per_page=100&page=1")
  assert.deepEqual(await api.issueEvents("o/r", 5), [{ id: 1, event: "reopened", created_at: "u" }])
  assert.equal(urls[4], "https://api.github.com/repos/o/r/issues/5/events?per_page=100&page=1")
  assert.deepEqual(await api.timeline("o/r", 5), [{ id: 2, event: "cross-referenced", created_at: "u" }])
  assert.equal(urls[5], "https://api.github.com/repos/o/r/issues/5/timeline?per_page=100&page=1")
  assert.deepEqual(await api.pull("o/r", 7), { head: { ref: "drain-5-x" } })
  assert.equal(urls[6], "https://api.github.com/repos/o/r/pulls/7")
})

// A drain whose GitHub can list only what changed: the open list is read in full once an hour, and a poll in between reads the delta.
async function deltaWorld(issues) {
  const w = await world(issues)
  w.opened = 0
  w.deltaCalls = []
  w.delta = async () => ({ notModified: true })
  w.api.openIssues = async () => { w.opened += 1; return w.issues.filter((item) => item.state !== "closed") }
  w.api.changedIssues = async (...args) => { w.deltaCalls.push(args); return w.delta(...args) }
  return w
}

const owner = { ...DRAIN, claimAs: "widget-drain" }
const revision = "a".repeat(40)
const work = `https://github.com/acme/widgets/commit/${revision}`
const claim = (id, text, when = T(0), name = owner.claimAs) => ({
  ...statusComment(id, when), created_at: T(0),
  body: `${text}\n<!-- ouro-claim: ${name} -->\n${DRAIN_STATUS_MARKER}`,
})

for (const [name, body, wakes] of [
  ["a worker's marker-only answer", `From another worker: here is the answer.\n${DRAIN_STATUS_MARKER}`, true],
  ["another drain's named status", `Working.\n<!-- ouro-drain-status: peer -->\n${DRAIN_STATUS_MARKER}`, true],
  ["the drain's named status", `Working.\n<!-- ouro-drain-status: widget-drain -->\n${DRAIN_STATUS_MARKER}`, false],
  ["the drain's named status with CRLF", `Working.\r\n<!-- ouro-drain-status: widget-drain -->\r\n${DRAIN_STATUS_MARKER}`, false],
  ["the drain's legacy claim status", `Working.\n<!-- ouro-claim: widget-drain -->\n${DRAIN_STATUS_MARKER}`, false],
  ["another worker's legacy claim status", `Working.\n<!-- ouro-claim: peer -->\n${DRAIN_STATUS_MARKER}`, true],
  ["a quoted claim", `Example:\n\`\`\`\n<!-- ouro-claim: widget-drain -->\n\`\`\`\n${DRAIN_STATUS_MARKER}`, true],
  ["the drain's request to somebody", "Two cases still fail.\n<!-- ouro-drain-status: widget-drain -->", false],
  ["another drain's request", "Two cases still fail.\n<!-- ouro-drain-status: peer -->", true],
  ["a claim without the status marker", "Working.\n<!-- ouro-claim: widget-drain -->", true],
  ["a quoted request", "They wrote:\n```\n<!-- ouro-drain-status: widget-drain -->\n```", true],
  ["the drain's request with CRLF", "Two cases still fail.\r\n<!-- ouro-drain-status: widget-drain -->\r\n", false],
  ["an answer below an indented quote of the request", "    Two cases still fail.\n    <!-- ouro-drain-status: widget-drain -->\n\nHere is my answer.", true],
  ["an answer above an indented quote of the request", "Here is my answer to:\n\n    Two cases still fail.\n    <!-- ouro-drain-status: widget-drain -->", true],
  ["an answer around a preformatted quote of the request", "Here is my answer to:\n<pre>\n<!-- ouro-drain-status: widget-drain -->\n</pre>", true],
  ["a request signed by two drains", "Two cases still fail.\n<!-- ouro-drain-status: peer -->\n<!-- ouro-drain-status: widget-drain -->", true],
  ["conflicting names", `<!-- ouro-claim: widget-drain -->\n<!-- ouro-drain-status: peer -->\n${DRAIN_STATUS_MARKER}`, true],
]) {
  test(`named drain: ${name}`, async () => {
    const w = await world([{ ...issue(1, T(0)), comments: 0 }], { drain: owner })
    w.api.claimChecks = async () => new Map([[1, false]])
    await w.poll()
    w.issues[0] = { ...issue(1, T(5)), comments: 1 }
    w.comments = async () => [{ id: 11, body, created_at: T(5), updated_at: T(5), user: { login: "maintainer" } }]
    assert.equal((await w.poll()).wakes.length, wakes ? 1 : 0)
    assert.equal((await w.poll()).wakes.length, 0)
  })
}

test("a named drain ignores edits to its status, but wakes for a later worker answer", async () => {
  const w = await world([{ ...issue(1, T(0)), comments: 0 }], { drain: owner })
  w.api.claimChecks = async () => new Map([[1, false]])
  await w.poll()
  const note = { id: 11, body: `Working.\n<!-- ouro-drain-status: widget-drain -->\n${DRAIN_STATUS_MARKER}`, created_at: T(1), updated_at: T(5), user: { login: "maintainer" } }
  w.issues[0] = { ...issue(1, T(5)), comments: 1 }
  w.comments = async () => [note]
  assert.deepEqual((await w.poll()).wakes, [])
  note.updated_at = T(7)
  w.issues[0].updated_at = T(7)
  assert.deepEqual((await w.poll()).wakes, [])
  w.issues[0] = { ...issue(1, T(9)), comments: 2 }
  w.comments = async () => [note, { id: 12, body: `From a worker: the answer.\n${DRAIN_STATUS_MARKER}`, created_at: T(9), updated_at: T(9), user: { login: "maintainer" } }]
  assert.equal((await w.poll()).wakes[0].events[0].why, "comment 12 by maintainer")
})

test("a named drain's question about somebody's pull request doesn't make that pull request its own", async () => {
  const own = "<!-- ouro-drain-status: widget-drain -->"
  for (const [body, wakes] of [[`Does #50 cover this?\n${own}`, 1], [`Fixed in #50.\n${own}\n${DRAIN_STATUS_MARKER}`, 0]]) {
    const w = await world([{ ...issue(1, T(0)), comments: 0 }], { drain: owner })
    w.api.claimChecks = async () => new Map([[1, false]])
    await w.poll()
    const note = { id: 11, body, created_at: T(5), updated_at: T(5), user: { login: "maintainer" } }
    w.issues[0] = { ...issue(1, T(5)), comments: 1 }
    w.comments = async (repo, number) => number === 1 ? [note] : []
    assert.deepEqual((await w.poll()).wakes, [])
    w.issues[0].updated_at = T(9)
    w.timeline = async () => [crossReference(T(8), { number: 50, body: "See #1", repository_url: `https://api.github.com/repos/${DRAIN.repo}`, labels: [], pull_request: {} })]
    w.pull = async () => ({ head: { ref: "somebody/work" } })
    assert.equal((await w.poll()).wakes.length, wakes, body)
  }
})

test("a named drain distinguishes its own and a peer's cross-reference comments", async () => {
  for (const [name, wakes, plain] of [["widget-drain", false, `\n${DRAIN_STATUS_MARKER}`], ["widget-drain", false, ""], ["peer", true, `\n${DRAIN_STATUS_MARKER}`], ["peer", true, ""]]) {
    const w = await world([{ ...issue(1, T(0)), comments: 0 }], { drain: owner })
    w.api.claimChecks = async () => new Map([[1, false]])
    await w.poll()
    w.issues[0].updated_at = T(5)
    w.timeline = async () => [crossReference(T(5), sourceIssue(50, { pull_request: {} }))]
    w.comments = async (_repo, n) => n === 50
      ? [{ id: 69, body: null, created_at: T(5), updated_at: T(5), user: { login: "maintainer" } },
        { id: 70, body: `Fixes #1.\n<!-- ouro-drain-status: ${name} -->${plain}`, created_at: T(5), updated_at: T(5), user: { login: "maintainer" } }]
      : []
    assert.equal((await w.poll()).wakes.length, wakes ? 1 : 0, name)
  }
})

test("a peer's named status cannot replace a legacy claim's progress", async () => {
  const bare = { ...claim(71, ""), body: `Working.\n<!-- ouro-claim: ${owner.claimAs} -->` }
  const w = await acceptedWorld({ 7: bare })
  w.notes[7] = [bare, { ...statusComment(72, T(1)), body: `Review accepted\n<!-- ouro-drain-status: peer -->\n${DRAIN_STATUS_MARKER}` }]
  Object.assign(w.issues[0], { comments: 2, updated_at: T(1) })
  await w.poll()
  assert.notEqual(w.state().seen[7].claim?.id, 72)
})

test("a named claim drain checkpoints quiet rows but rechecks ownership before offering new work", async t => {
  const w = await world(Array.from({ length: 100 }, (_, i) => issue(i + 1, T(1))), { drain: owner })
  await w.poll()
  const state = w.state()
  for (const marker of Object.values(state.seen)) delete marker.lookAgain
  writeFileSync(w.paths.state, JSON.stringify({ [owner.repo]: state }))
  for (const row of w.issues) row.comments = 1
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: NOW + HOUR })
  let turn = 0
  w.comments = async (_, number) => {
    if (number === 101) return [turn < 3 ? statusComment(101, T(1)) : claim(101, "Working.", T(1), "peer")]
    if (number === 1) return [claim(1, turn < 3 ? "Working." : "Claim released.", T(1))]
    if ((turn === 1 && number === 41) || (turn === 2 && number === 80)) return new Promise(() => {})
    t.mock.timers.tick(1_000)
    if (number === 2 && turn === 1) return [{ ...statusComment(2, T(1)), body: "Look again by: 2026-11-13T07:01Z" }]
    return [statusComment(number, T(1))]
  }
  w.api.claimChecks = async () => new Map([[1, false]])
  const run = async () => {
    turn++
    const attempt = pollDrains({ paths: w.paths, connect: w.connect, now: Date.now(), clock: Date.now, ackCommand: [] })
    await new Promise(setImmediate)
    if (turn <= 2) t.mock.timers.tick(1_000)
    return attempt
  }
  const first = await run()
  assert.equal(first.errors[0]?.code, "drains_poll_timeout")
  assert.deepEqual(first.wakes, [])
  assert.deepEqual(w.state().seen[40].lookAgain, { count: 1 })
  assert.deepEqual(w.state().seen[41], state.seen[41])
  w.issues.unshift({ ...issue(101, T(1)), comments: 1 }, { ...issue(102, T(1)), comments: 0 })
  const second = await run()
  assert.equal(second.errors[0]?.code, "drains_poll_timeout")
  assert.deepEqual(second.wakes, [])
  assert.deepEqual(w.state().seen[79].lookAgain, { count: 1 })
  const third = await run()
  assert.deepEqual(third.errors, [])
  assert.deepEqual(third.wakes[0].events.map(event => [event.number, event.why]), [[102, "new issue"]])
  assert.equal(w.state().seen[101].claimed, true)
  assert.equal(w.state().seen[1].claim, undefined)
  assert.equal(w.state().history.length, 1)
})

test("a claim drain checks overdue reviews in turns without starving arrivals or replaying a withdrawn claim", async t => {
  const row = number => ({ ...issue(number, T(1)), state: "open", labels: [], comments: 0 })
  const w = await world(Array.from({ length: 100 }, (_, i) => row(i + 1)), { drain: owner })
  await w.poll()
  const state = w.state()
  for (const marker of Object.values(state.seen)) delete marker.lookAgain
  writeFileSync(w.paths.state, JSON.stringify({ [owner.repo]: state }))
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: NOW + HOUR })
  let turn = 0
  const reads = []
  const current = number => ({ ...row(number), comments: number <= 99 || (number === 101 && turn >= 3) ? 1 : 0,
    assignees: number === 101 && turn >= 3 ? [{ login: "other-worker" }] : [] })
  const text = number => {
    if (number === 101) return claim(101, "Working.", T(1), "peer").body
    if (number === 58) return claim(58, turn < 3 ? "Working." : "Claim released.", T(1)).body
    if (turn >= 3 && (number === 1 || number === 57)) return "Withdrawn"
    return `Look again by: ${number <= 57 ? "2026-11-13T06:59Z" : "2026-11-15T06:59Z"}`
  }
  const connect = (account, options) => connectGithub(account, {
    ...options, env: {}, spawn: () => ({ status: 0, stdout: "fixture" }),
    fetchImpl: async (url, init) => {
      const { pathname, searchParams } = new URL(url)
      if (pathname === "/graphql") {
        t.mock.timers.tick(1_000)
        const { query } = JSON.parse(init.body)
        const numbers = [...query.matchAll(/i(\d+): issue/gu)].map(match => Number(match[1]))
        const repository = Object.fromEntries(numbers.map(n => [`i${n}`, query.includes("closedByPullRequestsReferences")
          ? { number: n, state: "OPEN", updatedAt: T(1), closedByPullRequestsReferences: { totalCount: 0 } }
          : {
              comments: { totalCount: 1, pageInfo: { hasNextPage: false }, nodes: [{
                databaseId: n, body: text(n), createdAt: T(1), updatedAt: T(1), author: { __typename: "User", login: account },
              }] },
              timelineItems: { pageInfo: { hasNextPage: false }, nodes: [] },
            }]))
        return response({ data: { viewer: { login: account }, repository } })
      }
      if (pathname.endsWith("/git/matching-refs/ouro-claims/")) return response([])
      t.mock.timers.tick(100)
      if (pathname.endsWith("/issues")) {
        if (searchParams.get("state") === "all") return turn === 3 ? response([current(102)]) : response(null, { status: 304 })
        if (searchParams.get("page") === "1") return response([current(101), ...w.issues.slice(0, 99).map(item => current(item.number))], { link: '<next>; rel="next"' })
        return turn === 1 ? new Promise(() => {}) : response([current(100)])
      }
      const number = Number(pathname.split("/").at(-1))
      if (number <= 57) reads.push(number)
      return response(current(number))
    },
  })
  const run = () => {
    turn++
    reads.length = 0
    return pollDrains({ paths: w.paths, connect, now: Date.now(), clock: Date.now, ackCommand: [] })
  }
  const partial = run()
  await new Promise(setImmediate)
  t.mock.timers.tick(40_000)
  assert.deepEqual((await partial).wakes, [])
  const resumed = await run()
  assert.deepEqual(resumed.errors, [])
  assert.deepEqual(resumed.wakes[0].events.filter(event => !event.lookAgain).map(event => event.number), [58, 101])
  // Leave the first offer unacknowledged. A peer takes 101 and two waits disappear at the same timestamp.
  const delivered = []
  for (let i = 0; i < 4; i++) {
    const result = await run()
    assert.deepEqual(result.errors, [])
    assert.ok(reads.length <= 20, "the claim refresh must not fetch the remaining reviews a second time")
    for (const wake of result.wakes) {
      delivered.push(...wake.events.map(event => event.number))
      ackWake({ paths: w.paths, repo: owner.repo, wake: wake.id, now: Date.now() })
    }
    if (!i) assert.ok(delivered.includes(102), "the next delta can offer an arrival before all reviews finish")
  }
  assert.deepEqual(delivered.sort((a, b) => a - b), [...Array.from({ length: 55 }, (_, i) => i + 2), 102])
  assert.deepEqual(w.state().pending, [])
})

test("a claim read alongside an incomplete review is verified again before accompanying an arrival", async () => {
  const w = await world([issue(1, T(1)), issue(2, T(1))], { drain: owner })
  await w.poll()
  const list = w.api.openIssues
  w.api.openIssues = async () => { throw new Error("offline") }
  await w.poll()
  w.api.openIssues = list
  for (const row of w.issues) row.comments = 1
  w.comments = async (_, n) => n === 1 ? [claim(1, "Working.", T(1))] : []
  w.api.claimChecks = async () => new Map([[1, false]])
  assert.equal((await w.poll()).errors[0].code, "drains_comments_incomplete")
  assert.ok(w.state().seen[1].claim)
  w.issues.push(issue(3, T(1)))
  w.comments = async (_, n) => n === 1 ? [claim(1, "Claim released.", T(1))] : [statusComment(2, T(1))]
  assert.deepEqual((await w.poll()).wakes[0].events.map(event => event.number), [3])
  assert.equal(w.state().seen[1].claim, undefined)
})

test("an interrupted claim listing requires a complete current issue before assigning a missing arrival", async () => {
  const w = await world([], { drain: owner })
  await w.poll()
  const row = { ...issue(7, T(1)), state: "open", labels: [], comments: 0 }
  let interrupted = true
  w.api.openIssuePage = async (_, page) => {
    if (page === 1) return { body: [row], next: true }
    if (interrupted) throw new Error("offline")
    return { body: [], next: false }
  }
  assert.deepEqual((await w.poll()).wakes, [])
  interrupted = false
  w.api.get = async () => ({ body: { ...row, labels: undefined } })
  const held = await w.poll()
  assert.deepEqual(held.wakes, [])
  assert.equal(held.errors[0].code, "drains_issues_deferred")
  w.api.get = async () => ({ body: row })
  assert.deepEqual((await w.poll()).wakes[0].events.map(event => event.number), [7])
})

test("generic same-login updates cannot replace a named handoff, its age or its blocker", async () => {
  const w = await world([1, 2].map(number => ({ ...issue(number, T(4)), comments: 2 })), { drain: owner })
  w.comments = async (_, n) => [claim(n, n === 1 ? `Ready for review: ${work}` : "Blocked: owner must confirm."), statusComment(10 + n, T(4))]
  w.api.claimChecks = async (_, candidates) => new Map(candidates.map(item => [item.number, false]))
  const result = await w.poll()
  assert.deepEqual(result.wakes[0]?.events.map(event => [event.number, event.carryOn.id, event.carryOn.at]), [[1, 1, T(0)]])
  assert.ok(result.wakes[0].message.includes(work))
  w.issues.push(issue(3, T(5)))
  assert.deepEqual((await w.poll()).wakes[0].events.map(event => event.number), [1, 3])
})

// What `gh ouro-pr` posts.
const ouroPrPost = (id, text, marker, when, login = "maintainer") => ({ id, body: `${text}\n\n<!-- ouro-${marker} -->`, created_at: when, updated_at: when, user: { login } })
const claimPost = (id, name, when, login) => ouroPrPost(id, `Claimed by ${name}: building this now.`, `claim: ${name}`, when, login)
const releasePost = (id, name, when) => ouroPrPost(id, `Released by ${name}.`, `claim-release: ${name}`, when)
const by = (author_association, post) => ({ ...post, author_association, user: { login: "somebody" } })
const savedClaim = (id, when) => ({ ...claim(id, `Ready for review: ${work}`, when), created_at: when })
const isoAt = minutes => new Date(NOW + minutes * 60_000).toISOString()
const hoursOn = hours => new Date(Date.parse(T(0)) + hours * HOUR).toISOString().replace(".000Z", "Z")

for (const claimAs of [undefined, owner.claimAs]) {
  for (const batched of [false, true]) {
    test(`unchanged released work returns on an ordinary poll (${claimAs ?? "unnamed"}, ${batched ? "with news" : "alone"})`, async () => {
      const released = { ...issue(7, T(2)), state: "open", labels: [], assignees: [], comments: 2 }
      const comments = [claimPost(71, owner.claimAs, T(0)), releasePost(72, owner.claimAs, T(2))]
      const w = await world([released], { drain: { ...DRAIN, claimAs } })
      w.comments = async (_repo, number) => number === 7 ? comments : []
      w.api.get = async () => ({ body: released })
      w.api.claimChecks = async () => new Map()
      assert.deepEqual((await w.poll()).wakes, [], "seed the release without treating its own comment as news")
      assert.equal(w.state().seen[7].releaseHeld, undefined)
      const news = { ...issue(8, T(3)), state: "open", labels: [], assignees: [], comments: 0 }
      w.api.changedIssues = async () => batched ? { issues: [news] } : { notModified: true }
      const out = await w.poll(NOW + 60_000)
      assert.deepEqual(out.errors, [])
      assert.equal(out.wakes.length, 1, "an unchanged release is work without a new GitHub revision")
      assert.deepEqual(out.wakes[0].events.map(event => [event.number, event.why]), batched ? [[8, "new issue"], [7, "released"]] : [[7, "released"]])
      assert.match(out.wakes[0].message, /#7 Issue 7 \(released\)/u)
      assert.equal(out.wakes[0].events.filter(event => event.number === 7).length, 1)
      w.api.changedIssues = async () => ({ notModified: true })
      w.refuse = "synthetic delivery refused"
      const failed = await w.poll(NOW + 120_000)
      assert.deepEqual(failed.wakes[0].events.map(event => event.number), [7])
      assert.equal(w.state().pending.length, 1, "failed delivery retains the offer")
      const retry = await w.poll(NOW + 180_000)
      assert.equal(retry.wakes[0].id, failed.wakes[0].id, "rechecking does not replace an undelivered offer")
      assert.deepEqual(w.state().pending, [])
      assert.deepEqual((await w.poll(NOW + 240_000)).wakes[0].events.map(event => event.number), [7], "delivery is not a claim")
      released.title = "Work still left"
      released.updated_at = T(4)
      w.api.changedIssues = async () => ({ issues: [released] })
      const overlap = (await w.poll(NOW + 300_000)).wakes[0]
      assert.equal(overlap.events.length, 1, "ordinary news and released work share one entry")
      assert.equal(overlap.events[0].why, "title or body edited")
      assert.match(overlap.message, /#7 Work still left \(title or body edited; released\)/u)
      assert.deepEqual(released.assignees, [], "an offer never assigns the issue")
      assert.equal(comments.length, 2, "an offer never posts a claim")
    })
  }
}

for (const claimAs of [undefined, owner.claimAs]) {
  for (const ending of ["claim", "closed", "wait", "person's stop", "assigned", "unread", "incomplete comments"]) {
    test(`a queued release is rechecked before delivery: ${ending} (${claimAs ?? "unnamed"})`, async () => {
      const released = { ...issue(7, T(2)), state: "open", labels: [], assignees: [], comments: 2 }
      const comments = [claimPost(71, owner.claimAs, T(0)), releasePost(72, owner.claimAs, T(2))]
      const w = await world([released], { drain: { ...DRAIN, claimAs } })
      w.comments = async (_repo, number) => number === 7 ? comments : []
      w.api.get = async () => ({ body: released })
      w.api.claimChecks = async () => new Map()
      await w.poll()
      w.api.changedIssues = async () => ({ notModified: true })
      const queued = await pollDrains({ paths: w.paths, connect: w.connect, now: NOW + 60_000, ackCommand: ["node", "drains.js"] })
      assert.deepEqual(queued.wakes[0]?.events.map(event => [event.number, event.why]), [[7, "released"]])
      ackWake({ paths: w.paths, repo: DRAIN.repo, wake: queued.wakes[0].id, error: "synthetic delivery refused", now: NOW + 60_000 })
      if (ending === "claim") comments.push(by("MEMBER", claimPost(73, "next-worker", T(3))))
      if (ending === "closed") released.state = "closed"
      if (ending === "wait") released.body = "Waiting for Casey's test result.\nLook again by: 2026-11-14T06:00Z"
      if (ending === "person's stop") released.body = "Stop: Casey asked that no work continue until they lift this stop."
      if (ending === "assigned") released.assignees = [{ login: "next-worker" }]
      released.comments = comments.length
      if (ending === "claim") released.updated_at = T(3)
      if (ending === "unread") w.api.get = async () => { throw new Error("synthetic read refused") }
      if (ending === "incomplete comments") w.comments = async () => comments.slice(0, 1)
      const news = { ...issue(8, T(3)), state: "open", labels: [], assignees: [], comments: 0 }
      w.api.changedIssues = async () => ({ issues: [news] })
      const checked = await w.poll(NOW + 120_000)
      assert.deepEqual(checked.wakes.flatMap(wake => wake.events.map(event => event.number)), ending === "claim" ? [7, 8] : [8],
        "the release ends, but a peer's claim comment and unrelated news remain news")
      assert.ok(checked.wakes.every(wake => wake.events.every(event => !event.released)))
      assert.equal(ackWake({ paths: w.paths, repo: DRAIN.repo, wake: queued.wakes[0].id, now: NOW + 180_000 }).changed, false, "an old receipt cannot clear the new state")
      if (ending === "unread" || ending === "incomplete comments") {
        assert.ok(checked.errors.length, "an unverifiable release is reported, not silently lost")
        w.api.get = async () => ({ body: released })
        w.comments = async (_repo, number) => number === 7 ? comments : []
        assert.deepEqual((await w.poll(NOW + 240_000)).wakes[0].events.map(event => event.number), [7])
      }
    })
  }
}

for (const claimAs of [undefined, owner.claimAs]) for (const line of ["Do not publish.", "Local review only. Do not publish."]) {
  test(`released work whose notes still say "${line}" is listed once a day for what the hold leaves open (${claimAs ?? "unnamed"})`, async () => {
    const row = { ...issue(7, T(2)), state: "open", labels: [], assignees: [], comments: 2 }
    const note = claimPost(71, owner.claimAs, T(0))
    const plain = note.body
    note.body = plain.replace("\n\n<!--", `\n${line}\n<!--`)
    const w = await world([row], { drain: { ...DRAIN, claimAs } })
    w.comments = async () => [note, releasePost(72, owner.claimAs, T(2))]
    w.api.get = async () => ({ body: row })
    w.api.claimChecks = async () => new Map()
    await w.poll()
    w.api.changedIssues = async () => ({ notModified: true })
    const [offer] = (await w.poll(NOW + 60_000)).wakes
    assert.deepEqual(offer.events.map(event => [event.number, event.why, event.localOnly]), [[7, "released", true]])
    assert.match(offer.message, /Local waits: #7 Issue 7 \(released\)\. For these issues, do not publish\./u)
    assert.match(offer.message, /If nobody has the issue and it asks for something the hold does not cover, start a worker on that part/u)
    assert.doesNotMatch(offer.message, /Drain them|Released issues are offers/u)
    assert.deepEqual((await w.poll(NOW + 120_000)).wakes, [], "held work doesn't come back on every poll")
    assert.deepEqual((await w.poll(NOW + 26 * HOUR)).wakes[0]?.events.map(event => event.number), [7], "and isn't lost either")
    Object.assign(note, { body: plain, updated_at: T(5) })
    row.updated_at = T(5)
    w.api.changedIssues = async () => ({ issues: [row] })
    const [free] = (await w.poll(NOW + 26 * HOUR + 60_000)).wakes
    assert.equal(free.events[0].localOnly, undefined)
    assert.match(free.message, /Released issues are offers/u, "an ordinary offer once the line is gone")
  })
}

test("quiet handoffs recover only work that can start, on both polling machines", async (t) => {
  const timer = "Look again by: 2026-11-14T06:00Z"
  const note = (id, body, when, login = DRAIN.account) => ({ id, body, user: { login }, created_at: when, updated_at: when })
  const status = (id, body, when) => note(id, `${body}\n<!-- ouro-drain-status: ${owner.claimAs} -->\n${DRAIN_STATUS_MARKER}`, when)
  const signatures = [
    { number: 7, custody: "active", prefix: "Waiting for" },
    { number: 8, custody: "released", prefix: "Blocked:" },
    { number: 9, custody: "none", prefix: "Waiting on" },
    { number: 10, custody: "none", prefix: "Blocked:", human: "Waiting for my approval. Do not start." },
    { number: 11, custody: "released", prefix: "Waiting for", human: "Stop: I am putting this work on hold." },
    { number: 12, custody: "none", prefix: "Waiting for", humanLabel: "blocked" },
  ]
  for (const claimAs of [owner.claimAs, "another-machine"]) {
    const rows = signatures.map(({ number }) => ({ ...issue(number, T(3)), state: "open", assignees: [], labels: [{ name: "waiting" }] }))
    const notes = new Map(signatures.map(({ number, custody, prefix, human }) => {
      const start = number * 10
      return [number, [
        ...(custody === "none" ? [] : [claimPost(start, owner.claimAs, T(0))]),
        ...(human ? [note(start + 1, human, T(1))] : []),
        status(start + 2, `${prefix} the optional check.\n${timer}`, T(2)),
        ...(custody === "released" ? [releasePost(start + 3, owner.claimAs, T(3))] : []),
      ]]
    }))
    for (const row of rows) row.comments = notes.get(row.number).length
    const drain = { ...DRAIN, claimAs }
    const w = await world(rows, { drain })
    w.comments = async (_, number) => notes.get(number)
    w.api.get = async route => ({ body: rows.find(row => route.endsWith(`/issues/${row.number}`)) })
    w.api.claimChecks = async () => new Map()
    const offered = result => result.wakes.flatMap(wake => wake.events.filter(event => event.released || event.why === "ready for pickup").map(event => event.number))
    assert.deepEqual(offered(await w.poll()), [])

    for (const [index, { number, custody, humanLabel }] of signatures.entries()) {
      const row = rows[index]
      const replies = notes.get(number)
      const old = replies.find(reply => reply.body.includes(timer))
      Object.assign(old, { body: old.body.replace(`\n${timer}`, ""), updated_at: T(4) })
      if (custody === "active") replies.push(releasePost(number * 10 + 3, owner.claimAs, T(5)))
      replies.push(status(number * 10 + 4, "Waiting on an optional check.\nA worker on another machine can check the ready part.", T(5)))
      Object.assign(row, { comments: replies.length, updated_at: T(5), labels: humanLabel ? [{ name: humanLabel }] : [] })
    }
    const handoff = await w.poll(NOW + 60_000)
    assert.ok(offered(handoff).includes(9), "an edited status and removed timer offer never-claimed work")
    const flags = ["--config", w.paths.config, "--state", w.paths.state]
    const cliAt = now => ({ env: { XDG_STATE_HOME: path.dirname(w.paths.state) }, connect: w.connect, now: () => now })
    const printed = await cli(["status", ...flags], cliAt(NOW + 60_000))
    assert.equal(printed.code, 0, printed.err)
    const line = JSON.parse(printed.out).status.find(text => text.startsWith(`issue drain ${drain.repo}`))
    assert.match(line, /not offered:.*#10 \(on hold\).*#11 \(released, not on offer: held, waiting, assigned, closed or unverified\).*#12 \(on hold\)/u)
    assert.doesNotMatch(line, /my approval|optional check/u)
    t.diagnostic(line.slice(line.indexOf("not offered:")))

    // Neither a fresh soft note nor the disappearance of a listing change is permission.
    // Apply the stop after handoff, in the same listing second, and force a queued offer to be checked.
    w.api.changedIssues = async () => ({ notModified: true })
    const poll = await cli(["poll", ...flags], cliAt(NOW + 120_000))
    assert.equal(poll.code, 0, poll.err)
    const result = JSON.parse(poll.out)
    assert.deepEqual(offered(result).sort(), [7, 8])
    assert.match(result.wakes[0].message, /Released issues are offers, not assignments/u)
    t.diagnostic(result.wakes[0].message.split(". ")[0])
    rows[0].labels = [{ name: "on-hold" }]
    notes.get(8).at(-1).body = "Blocked: I am putting this work on hold."
    const retry = await w.poll(NOW + 180_000)
    assert.deepEqual(offered(retry), [])
    assert.match(drainStatusLines([drain], { [drain.repo]: w.state() }, NOW + 180_000)[0], /not offered:.*#7.*#8/u)
  }
})

test("a cold poll sees a timer-free drain handoff without interpreting a peer or same-login human stop as progress", async () => {
  const row = { ...issue(7, T(3)), state: "open", labels: [], assignees: [], comments: 2 }
  const old = { ...statusComment(70, T(1)), created_at: T(1), body: `Blocked: optional proof.\n${DRAIN_STATUS_MARKER}` }
  const current = { ...statusComment(71, T(2)), created_at: T(2), body: `Waiting for the optional proof.\nThe ready part can start.\n${DRAIN_STATUS_MARKER}` }
  const other = { ...current, id: 72, body: "Waiting for my approval before anyone starts." }
  for (const stop of [false, true]) {
    const rowHere = { ...row, comments: stop ? 3 : 2 }
    const w = await world([rowHere], { comments: { 7: [old, current, ...(stop ? [other] : [])] } })
    w.api.get = async () => ({ body: rowHere })
    const result = await w.poll()
    assert.deepEqual(result.wakes.flatMap(wake => wake.events.map(event => event.why)), stop ? [] : ["ready for pickup"])
    assert.deepEqual((await w.poll(NOW + 60_000)).wakes, [])
  }
})

test("a due quiet handoff reviews the wait without granting pickup and still explains partial handoff", async () => {
  const reply = { ...statusComment(70, T(1)), created_at: T(1), body: `Waiting for optional hardware.\nLook again by: 2026-11-13T04:00Z\n${DRAIN_STATUS_MARKER}` }
  for (const priorRelease of [false, true]) {
    const comments = priorRelease ? [claimPost(68, owner.claimAs, T(0)), reply, releasePost(71, owner.claimAs, T(2))] : [reply]
    const row = { ...issue(7, T(3)), state: "open", labels: [{ name: "waiting" }], assignees: [], comments: comments.length }
    const w = await world([row], { comments: { 7: comments } })
    const [wake] = (await w.poll()).wakes
    assert.equal(wake.events[0].why, "look-again time passed")
    assert.match(wake.message, /Not offered: #7 \((?:released, not on offer: held, waiting, assigned, closed or unverified|on hold)\)\. Do not start these issues from this wake/u)
    assert.doesNotMatch(wake.message, /Publication is held on/u)
    assert.match(wake.message, /A hold needs a source outside you:.*Waiting only for your own review has no source: do it now\./u)
    assert.match(wake.message, /A stop that a note says a person made.*counts even without a quote or a link.*keep it if you can't tell.*Drop such a condition wherever an agent wrote it/u)
    // Desk doesn't read every way of holding publication, so the wake says to look before a push.
    assert.match(wake.message, /Before any push, read the issue, all its comments and the pull request\. If any of them holds publication, or you can't read them all, push nothing and keep the source private\./u)
    assert.match(wake.message, /only if your own records show you set it just to await your review or go-ahead;.*If it passes on a person's words, a rule or a risk, or you can't tell, keep it\./u)
    assert.match(wake.message, /Older Desk wakes said 'Keep the source private' about every held issue that came up for review, whatever held it, so a note of yours that your own records trace only to that line is no stop: take it back too\. The same words from anyone else, or from a source you can't trace, still count\./u)
    assert.match(wake.message, /what can start now.*remove the passed times and the `waiting` label/u)
  }
})

test("a review of held work frees the part nothing holds, and only there", () => {
  const held = { number: 7, title: "Index", updatedAt: T(1), why: "look-again time passed", pickupHeld: "waiting", lookAgain: [T(1)] }
  const message = wakeMessage(DRAIN.repo, [held])
  assert.match(message, /The rest is free\..*remove each time, passed or still to come, and each line that starts with `Waiting for`, `Waiting on`, `Blocked` or `Blocker` and says nothing else,.*set no new time\. Leave a line that a person wrote or may have written, or that passes on a person's words.*\. Remove the `waiting` label and any other hold label put on only for that step.*This goes before any step below that keeps a label or sets a new time.*when somebody live has it, or when you can't tell: then start nobody.*Leave live work to its owner/u)
  assert.match(message, /A stop on pushing to the draft covers its conflicts too/u)
  assert.match(message, /Then, on the issue only and for waits.*Never do this to a wait on the pull request, in a `gh ouro-pr wait` comment or its description/u)
  assert.match(message, /If the wait is in a claim, also add a line there beside the new time: `Checked: /u)
  const { pickupHeld, ...ordinary } = held
  assert.match(wakeMessage(DRAIN.repo, [ordinary]), /The rest is free\..*Leave live work to its owner/u, "a wait Desk doesn't read as a hold is reviewed the same way")
  const { lookAgain, ...news } = { ...held, why: "issue changed" }
  for (const event of [news, { ...held, localOnly: true }]) assert.doesNotMatch(wakeMessage(DRAIN.repo, [event]), /The rest is free|part of one is free/u, "no review says who has it, so nothing is offered")
})

test("a wake about claimed or reviewed work says to check who has it before writing that somebody does, and when not to renew", () => {
  for (const event of [{ why: "new issue" }, { why: "look-again time passed", pickupHeld: "on hold", lookAgain: [T(1)] }, { why: "claim lapsed", lapsed: { id: 71, name: "peer", at: T(0) } }]) {
    const message = wakeMessage(DRAIN.repo, [{ number: 7, title: "Index", updatedAt: T(1), ...event }], owner.claimAs)
    assert.equal(message.match(/Before you write that an author, an owner or a worker has, keeps or retains work/gu)?.length, 1)
    assert.match(message, /don't write that they have it\..*anyone may take it over after checking for a newer sign.*never as proof that they have it.*take the old question out of your note.*only once its own claim says so, and if its launch failed.*Another agent's worker is no reason to renew it/u)
  }
})

test("every review of a wait says once what a hold's source is", () => {
  const due = { number: 7, title: "Index", updatedAt: T(1), why: "look-again time passed", lookAgain: [T(1)] }
  const ended = { number: 8, title: "Index", updatedAt: T(1), why: "hold ended", endedHolds: ["h8:build"] }
  const stopped = { ...due, number: 9, pickupHeld: "waiting" }
  const local = { ...due, number: 10, localOnly: true }
  const unpublished = { number: 11, title: "Index", updatedAt: T(1), why: "new issue", localOnly: true }
  const lapsed = { number: 12, title: "Index", updatedAt: T(1), why: "claim lapsed", lapsed: { id: 71, name: "peer", at: T(0) } }
  const reviewed = { number: 13, title: "Index", updatedAt: T(1), why: "carry on", carryOn: { id: 72, localReview: true } }
  const ownLapsed = { number: 14, title: "Index", updatedAt: T(1), why: "carry on", carryOn: { id: 73, lapsed: T(0) } }
  for (const events of [[due], [ended], [stopped], [local], [unpublished], [lapsed], [reviewed], [ownLapsed], [due, stopped], [due, ended, stopped, local, unpublished]]) {
    const message = wakeMessage(DRAIN.repo, events)
    assert.equal(message.match(/A hold needs a source outside you/gu)?.length, 1, JSON.stringify(events))
    assert.match(message, /an order to others.*doesn't say a person asked for it.*never an order.*it ends when that issue or pull request closes, merged or not.*"the parked owner" is out of date.*a person's condition, a rule or a risk in the same note still stands/u)
  }
  assert.match(wakeMessage(DRAIN.repo, [local]), /keep the source private/iu)
  assert.doesNotMatch(wakeMessage(DRAIN.repo, [{ number: 7, title: "Index", updatedAt: T(1), why: "new issue" }]), /A hold needs a source/u)
})

test("a cold observer recovers an in-place quiet handoff from the drain's waiting label removal", async () => {
  const reply = { ...statusComment(70, T(4)), created_at: T(1), body: `The ready part can start on another machine.\nThe optional test still needs hardware.\n${DRAIN_STATUS_MARKER}` }
  const later = { ...reply, id: 71, updated_at: T(6) }
  const row = { ...issue(7, T(6)), state: "open", labels: [], assignees: [], comments: 2 }
  const removal = { ...labelEvent(T(5), "waiting", "unlabeled"), actor: reply.user }
  for (const events of [[removal], [{ ...removal, actor: { login: "someone-else" } }]]) {
    const w = await world([row], { comments: { 7: [later, reply] } })
    w.events = async (_repo, _number, since) => events.filter(event => event.created_at >= since)
    const result = await w.poll()
    assert.deepEqual(result.wakes.flatMap(wake => wake.events.map(event => event.why)), events[0] === removal ? ["ready for pickup"] : [])
  }
})

test("a growing discussion with only an old edit in its delta must be read in full before offering", async () => {
  const before = { ...statusComment(70, T(1)), body: "Original report.", created_at: T(0) }
  const row = { ...issue(7, T(1)), state: "open", labels: [], assignees: [], comments: 1 }
  const w = await world([row], { comments: { 7: [before] } })
  await w.poll()
  Object.assign(row, { comments: 2, updated_at: T(3) })
  const edited = { ...before, updated_at: T(2), body: "Corrected report." }
  const stop = { ...statusComment(71, T(3)), created_at: T(3), body: `Waiting for optional hardware.\nStop: I am putting this work on hold.\n${DRAIN_STATUS_MARKER}` }
  w.comments = async (_repo, _number, since) => since === T(1) ? [edited] : [edited, stop]
  assert.ok(!(await w.poll(NOW + 60_000)).wakes.some(wake => wake.events.some(event => event.why === "ready for pickup")))
  assert.deepEqual(w.calls.comments.slice(-2).map(args => args[2]), [T(1), "1970-01-01T00:00:00Z"])
  assert.match(drainStatusLines([DRAIN], { [DRAIN.repo]: w.state() }, NOW)[0], /not offered: #7 \(on hold\)/u)
  stop.body = undefined
  row.updated_at = T(4)
  const incomplete = await w.poll(NOW + 120_000)
  assert.deepEqual(incomplete.wakes, [])
  assert.match(drainStatusLines([DRAIN], { [DRAIN.repo]: w.state() }, NOW)[0], /not offered: #7 \(claim or discussion not verified\)/u)
})

test("only the author of the issue body can lift its stop, not marked progress", async () => {
  const row = { ...issue(7, T(3), "Issue 7", "Stop: hardware safety review."), created_at: T(0),
    user: { login: "reporter" }, state: "open", labels: [], assignees: [], comments: 2 }
  for (const [login, marked, offered] of [["reporter", true, false], [DRAIN.account, false, false], ["reporter", false, true]]) {
    const progress = { ...statusComment(70, T(1)), created_at: T(1), body: `Waiting for optional proof.\n${DRAIN_STATUS_MARKER}` }
    const lift = { ...statusComment(71, T(2), login), created_at: T(2), author_association: "MEMBER",
      body: `The stop is lifted.${marked ? `\n${DRAIN_STATUS_MARKER}` : ""}` }
    const w = await world([row], { comments: { 7: [progress, lift] } })
    w.api.editPage = async () => ({ updatedAt: row.updated_at, body: row.body, edits: [], total: 0, hasMore: false })
    const events = (await w.poll()).wakes.flatMap(wake => wake.events)
    assert.equal(events.some(event => event.why === "ready for pickup"), offered)
    if (!offered) assert.match(drainStatusLines([DRAIN], { [DRAIN.repo]: w.state() }, NOW)[0], /not offered: #7 \(on hold\)/u)
  }
})

test("a release with an inconsistent revision leaves a quiet handoff visible but unoffered", async () => {
  const notes = [claimPost(68, owner.claimAs, T(0)),
    { ...statusComment(70, T(1)), created_at: T(1), body: `Waiting for optional hardware.\n${DRAIN_STATUS_MARKER}` },
    { ...releasePost(71, owner.claimAs, T(3)), updated_at: T(2) }]
  const row = { ...issue(7, T(3)), state: "open", labels: [], assignees: [], comments: notes.length }
  const w = await world([row], { comments: { 7: notes } })
  assert.deepEqual((await w.poll()).wakes, [])
  assert.match(drainStatusLines([DRAIN], { [DRAIN.repo]: w.state() }, NOW)[0], /not offered: #7 \(claim not verified\)/u)
})

test("a queued quiet handoff is retried while still ready, but preserves only a due review when stopped", async () => {
  const deadline = "2026-11-13T06:00Z"
  for (const review of [false, true]) {
    const notes = [{ ...statusComment(70, T(1)), created_at: T(1), body: `Waiting for optional hardware.\n${DRAIN_STATUS_MARKER}` }]
    const row = { ...issue(7, T(2)), state: "open", labels: [], assignees: [], comments: 1 }
    if (review) {
      notes.push({ ...statusComment(71, T(2)), created_at: T(2),
        body: `Look again by: ${deadline}\nRetry the other issue. This issue is free for pickup.\n${DRAIN_STATUS_MARKER}` })
      row.comments++
    }
    const w = await world([row], { comments: { 7: notes } })
    let current = row
    w.api.get = async () => ({ body: current })
    const poll = now => pollDrains({ paths: w.paths, connect: w.connect, now, ackCommand: ["node", "drains.js"] })
    const first = await poll(NOW)
    assert.equal(first.wakes[0]?.events[0]?.why, "ready for pickup")
    if (review) {
      assert.deepEqual(first.wakes[0].events[0].lookAgain, [deadline])
      assert.deepEqual(w.state().reviewed[7], [deadline])
    }
    w.api.changedIssues = async () => ({ notModified: true })
    current = { ...row, updated_at: T(3) }
    const retry = await poll(NOW + 60_000)
    assert.equal(retry.wakes[0]?.events[0]?.why, "ready for pickup")
    assert.equal(retry.wakes[0].events[0].updatedAt, T(3))
    ackWake({ paths: w.paths, repo: DRAIN.repo, wake: first.wakes[0].id, now: NOW + 60_000 })
    assert.equal(w.state().pending[0].updatedAt, T(3))
    current = { ...current, labels: [{ name: "on-hold" }] }
    const stopped = await poll(NOW + 120_000)
    const events = stopped.wakes.flatMap(wake => wake.events)
    assert.deepEqual(events.map(event => event.why), review ? ["look-again time passed"] : [])
    if (review) assert.deepEqual(events[0].lookAgain, [deadline])
  }
})

test("a different polling account sees a teammate's legacy quiet handoff but respects its remaining timer", async () => {
  for (const placement of ["marked", "separate", "none"]) {
    const time = "Look again by: 2026-11-14T06:00Z"
    const reply = { ...statusComment(70, T(1), "peer"), author_association: "MEMBER", created_at: T(1),
      body: `Blocked: optional hardware.\n${placement === "marked" ? `${time}\n` : ""}${DRAIN_STATUS_MARKER}` }
    const notes = placement === "separate" ? [reply, { ...reply, id: 71, body: time }] : [reply]
    const row = { ...issue(7, T(3)), state: "open", labels: [], assignees: [], comments: notes.length }
    const w = await world([row], { drain: { ...DRAIN, account: "observer" }, comments: { 7: notes } })
    w.api.login = "observer"
    const result = await w.poll()
    assert.deepEqual(result.wakes.flatMap(wake => wake.events.map(event => event.why)), placement === "none" ? ["ready for pickup"] : [])
    if (placement !== "none") assert.match(drainStatusLines([{ ...DRAIN, account: "observer" }], { [DRAIN.repo]: w.state() }, NOW)[0], /not offered: #7 \(waiting\)/u)
  }
})

test("a cold quiet handoff recognizes removal of a timer without a label change", async () => {
  const reply = { ...statusComment(70, T(4)), node_id: "fixture-comment", created_at: T(1),
    body: `The ready part can start on another machine.\n${DRAIN_STATUS_MARKER}` }
  const later = { ...reply, id: 71, node_id: "later-comment", updated_at: T(5), body: `A corrected link.\n${DRAIN_STATUS_MARKER}` }
  const timer = "Look again by: 2026-11-14T06:00Z"
  const diff = `@@ -1,2 +1 @@\n-Waiting for hardware.\n-${timer}\n+The ready part can start on another machine.`
  const spelling = "@@ -1 +1 @@\n-An incorrect link.\n+A corrected link."
  const fenced = { ...reply, body: `\`\`\`\nexample before\nexample after\n\`\`\`\n${DRAIN_STATUS_MARKER}` }
  const htmlExample = { ...reply, body: `\`\`\`\n<!--\n\`\`\`\n${reply.body}` }
  for (const [note, source, removed, changed] of [
    [reply, diff, true, false],
    [later, spelling, false, false],
    [fenced, `@@ -3 +2,0 @@\n-${timer}`, false, false],
    [htmlExample, `@@ -4,2 +4 @@\n-Waiting for hardware.\n-${timer}\n+The ready part can start on another machine.`, true, false],
    [reply, diff, false, true],
    [reply, diff, false, "missing"],
    [reply, diff, false, "missing ID"],
    [reply, diff, false, "no nodes"],
    [reply, diff, false, "deleted"],
    [reply, "@@ -1 +1 @@\n-Old text\n+Not the current text", false, false],
  ]) {
    const notes = removed || changed ? [note, changed === "missing ID" ? { ...later, node_id: undefined } : later] : [note]
    const row = { ...issue(7, T(5)), state: "open", labels: [], assignees: [], comments: notes.length }
    const w = await world([row], { comments: { 7: notes } })
    let calls = 0
    const connection = await connectGithub(DRAIN.account, { login: DRAIN.account, spawn: () => ({ status: 0, stdout: "tok" }),
      fetchImpl: async (url, init) => {
        calls++
        assert.equal(new URL(url).pathname, "/graphql")
        const request = JSON.parse(init.body)
        assert.deepEqual(request.variables.ids, notes.map(note => note.node_id))
        assert.match(request.query, /userContentEdits\([^)]*\) \{ nodes \{[^}]*\bdeletedAt\b/u)
        if (changed === "no nodes") return Response.json({ data: {} })
        return Response.json({ data: { nodes: notes.map((snapshot, index) => changed === "missing" && index === 1 ? null : ({ id: snapshot.node_id,
          body: changed === true && index === 1 ? "Stop: I am putting this work on hold." : snapshot.body, updatedAt: snapshot.updated_at,
          userContentEdits: { nodes: [{ diff: index === 0 ? source : spelling, editedAt: snapshot.updated_at, editor: snapshot.user,
            deletedAt: changed === "deleted" ? T(5) : null },
          ...(changed === "deleted" || source.includes("+Not the current text") ? [{ diff, editedAt: T(3), editor: snapshot.user }] : [])] },
        })) } })
      } })
    w.api.commentsRemovedWait = connection.commentsRemovedWait
    if (removed) {
      assert.equal(await connection.commentsRemovedWait(notes, () => false), undefined)
      assert.equal(calls, 0)
    }
    const result = await w.poll()
    assert.deepEqual(result.wakes.flatMap(wake => wake.events.map(event => event.why)), removed ? ["ready for pickup"] : [])
    if (changed === "missing ID") assert.equal(calls, 0)
    if (!removed) assert.match(drainStatusLines([DRAIN], { [DRAIN.repo]: w.state() }, NOW)[0], /not offered: #7 \(handoff not verified\)/u)
  }
})

test("a timer edit can span multiple hunks, but inconsistent or truncated revisions cannot prove removal", () => {
  const current = "A\nReady\nB\nFixed\nD"
  const timer = "Look again by: 2026-11-14T06:00Z"
  const first = `@@ -1,3 +1,3 @@\n A\n-${timer}\n+Ready\n B`
  const last = "@@ -4 +4 @@\n-Original\n+Fixed\n\\ No newline at end of file"
  assert.deepEqual(priorReviewEdit(`${first}\n${last}`, current), { body: `A\n${timer}\nB\nOriginal\nD`, removedTime: true })
  for (const diff of [
    `${first}\n@@ -3 +3 @@\n-B\n+B`,
    `${first}\n@@ -4 +9 @@\n-Original\n+Fixed`,
    `${first}\n@@ -8,0 +3,0 @@`,
    `${first}\n${last}\nunknown record`,
    `${first}\n@@ -4,2 +4 @@\n-Original\n+Fixed`,
    `${first}\n@@ -4 +4,2 @@\n-Original\n+Fixed`,
    `@@ -1,3 +1,3 @@\n A\n-${timer}\n+Ready\n${last}`,
  ]) assert.equal(priorReviewEdit(diff, current), null)
})

test("an edited note's history is read once, and again only after the issue or note changes or GitHub didn't answer", async () => {
  const at = minute => iso(NOW + minute * 60_000)
  const note = { ...statusComment(70, T(2)), node_id: "fixture-comment", created_at: T(1), body: `Typo corrected.\n${DRAIN_STATUS_MARKER}` }
  const row = { ...issue(7, T(2)), state: "open", labels: [], assignees: [], comments: 1 }
  const w = await world([row])
  w.comments = async () => [note]
  let answer
  const reads = { history: 0, events: 0 }
  w.api.issueEvents = async () => { reads.events++; return [] }
  w.api.commentsRemovedWait = async () => { reads.history++; return answer }
  w.api.changedIssues = async () => ({ issues: [row] })
  const poll = async minute => {
    Object.assign(reads, { history: 0, events: 0 })
    const result = await w.poll(NOW + minute * 60_000)
    assert.equal(/not offered: #7 \(handoff not verified\)/u.test(drainStatusLines([DRAIN], { [DRAIN.repo]: w.state() }, NOW)[0]), !answer)
    return { ...reads, offered: result.wakes.flatMap(wake => wake.events.map(event => event.why)) }
  }
  const once = { history: 1, events: 1, offered: [] }
  const none = { history: 0, events: 0, offered: [] }
  assert.deepEqual(await poll(0), once)
  assert.deepEqual(await poll(1), once, "no answer is asked for again")
  answer = false
  assert.deepEqual(await poll(2), once)
  assert.deepEqual(await poll(3), none, "nothing has changed since the answer")
  assert.deepEqual(await poll(70), none, "the hourly listing keeps it too")
  // An edit doesn't always move the issue's own time.
  note.updated_at = at(70)
  assert.deepEqual(await poll(71), once)
  assert.deepEqual(await poll(72), none)
  // A label can go without any comment changing.
  row.updated_at = at(73)
  assert.equal((await poll(73)).history, 1)
  assert.equal((await poll(74)).history, 1, "an answer from the same second as a change can't be relied on")
  assert.deepEqual(await poll(75), none)
  answer = true
  note.updated_at = at(75)
  assert.deepEqual((await poll(76)).offered, ["ready for pickup"])
})

test("a part answer about an edited note's history is asked for again", async () => {
  const note = { ...statusComment(70, T(2)), node_id: "fixture-comment", created_at: T(1), body: `Ready.\n${DRAIN_STATUS_MARKER}` }
  const diff = "@@ -1,2 +1 @@\n-Waiting.\n-Look again by: 2026-11-14T06:00Z\n+Ready."
  const edit = { diff, editedAt: T(2), deletedAt: null, editor: note.user }
  for (const part of [null, { nodes: [{ ...edit, diff: null }] }]) {
    const row = { ...issue(7, T(2)), state: "open", labels: [], assignees: [], comments: 1 }
    const w = await world([row], { comments: { 7: [note] } })
    w.api.changedIssues = async () => ({ issues: [row] })
    let edits = part
    const connection = await connectGithub(DRAIN.account, { login: DRAIN.account, spawn: () => ({ status: 0, stdout: "tok" }),
      fetchImpl: async () => Response.json({ data: { nodes: [{ id: note.node_id, body: note.body, updatedAt: note.updated_at, userContentEdits: edits }] } }) })
    w.api.commentsRemovedWait = connection.commentsRemovedWait
    assert.deepEqual((await w.poll()).wakes, [])
    edits = { nodes: [edit] }
    assert.deepEqual((await w.poll(NOW + 60_000)).wakes.flatMap(wake => wake.events.map(event => event.why)), ["ready for pickup"])
  }
})

test("refused quiet handoff history does not swallow news from the current discussion", async () => {
  for (const code of ["drains_graphql_failed", "drains_github_refused"]) {
    const status = { ...statusComment(70, T(2)), created_at: T(1), body: `Typo corrected.\n${DRAIN_STATUS_MARKER}` }
    const row = { ...issue(7, T(2)), state: "open", labels: [], assignees: [], comments: 1 }
    const w = await world([row])
    const notes = [status]
    w.comments = async () => notes
    w.api.commentsRemovedWait = async () => { throw Object.assign(new Error("Resource not accessible"), { code, status: 404 }) }
    assert.deepEqual((await w.poll()).wakes, [])
    notes.push({ id: 71, body: "The importer crashes again.", user: { login: "reporter" }, created_at: T(3), updated_at: T(3) })
    Object.assign(row, { comments: 2, updated_at: T(3) })
    const result = await w.poll(NOW + 60_000)
    assert.deepEqual(result.wakes.flatMap(wake => wake.events.map(event => event.why)), ["comment 71 by reporter"])
    assert.match(drainStatusLines([DRAIN], { [DRAIN.repo]: w.state() }, NOW)[0], /not offered: #7 \(handoff not verified\)/u)
  }
})

test("a retry reminder on an issue that is free for pickup leaves its offer standing, and any other time is a wait", () => {
  const row = { ...issue(7, T(4)), state: "open", labels: [], assignees: [] }
  const held = (...lines) => {
    const comments = [claimPost(70, "peer", T(0)), releasePost(71, "peer", T(1)), { id: 72, user: { login: DRAIN.account }, created_at: T(2), updated_at: T(2), body: lines.join("\n") }]
    return Boolean(readClaim(DRAIN, row, comments, issueWaits(row, comments, DRAIN.account)).releaseHeld)
  }
  const time = "Look again by: 2026-11-14T06:00Z"
  const retry = "Finch will retry reading the earlier stop on issue 19."
  assert.equal(held(time, `${retry} This issue is free for pickup.`), false)
  assert.equal(held(time, retry), true)
  assert.equal(held(time, "Hold: h7:build", `${retry} This issue is free for pickup.`), true)
  assert.equal(held(time, `${retry} This issue is free for pickup.`, "Look again by: 2026-11-15T06:00Z", "Casey will answer."), true, "another wait still holds it")
})

for (const [name, comments] of [
  ["a stranger's release", [claimPost(71, owner.claimAs, T(0)), by("NONE", releasePost(72, owner.claimAs, T(2)))]],
  ["a release without a prior claim", [releasePost(72, owner.claimAs, T(2))]],
  ["a release by a losing peer", [claimPost(71, owner.claimAs, T(0)), releasePost(72, "peer", T(2))]],
  ["a quoted release", [claimPost(71, owner.claimAs, T(0)), { ...releasePost(72, owner.claimAs, T(2)), body: `\`\`\`\n${releasePost(72, owner.claimAs, T(2)).body}\n\`\`\`` }]],
]) test(`${name} is not released work`, async () => {
  const row = { ...issue(7, T(2)), state: "open", labels: [], assignees: [], comments: comments.length }
  const w = await world([row])
  w.comments = async () => comments
  await w.poll()
  w.api.changedIssues = async () => ({ notModified: true })
  assert.deepEqual((await w.poll(NOW + 60_000)).wakes, [])
})

test("a teammate's legitimate release is discoverable without a named drain", async () => {
  const row = { ...issue(7, T(2)), state: "open", labels: [], assignees: [], comments: 2 }
  const w = await world([row])
  w.comments = async () => [by("MEMBER", claimPost(71, "peer", T(0))), by("MEMBER", releasePost(72, "peer", T(2)))]
  w.api.get = async () => ({ body: row })
  await w.poll()
  w.api.changedIssues = async () => ({ notModified: true })
  assert.deepEqual((await w.poll(NOW + 60_000)).wakes[0].events.map(event => [event.number, event.why]), [[7, "released"]])
})

test("a named drain observes its own release quietly, then offers the work on the next unchanged poll", async () => {
  const row = { ...issue(7, T(0)), state: "open", labels: [], assignees: [], comments: 0 }
  const comments = []
  const w = await world([row], { drain: owner })
  w.comments = async () => comments
  w.api.get = async () => ({ body: row })
  w.api.claimChecks = async (_, candidates) => new Map(candidates.map(item => [item.number, false]))
  await w.poll()
  comments.push(claimPost(71, owner.claimAs, T(1)))
  Object.assign(row, { comments: 1, updated_at: T(1) })
  assert.deepEqual((await w.poll(NOW + 60_000)).wakes, [])
  comments.push(releasePost(72, owner.claimAs, T(2)))
  Object.assign(row, { comments: 2, updated_at: T(2) })
  assert.deepEqual((await w.poll(NOW + 120_000)).wakes, [])
  w.api.changedIssues = async () => ({ notModified: true })
  assert.deepEqual((await w.poll(NOW + 180_000)).wakes[0].events.map(event => [event.number, event.why]), [[7, "released"]])
})

async function releasedWorld(claimAs, numbers = [7], options = {}) {
  const rows = numbers.map(number => ({ ...issue(number, T(2)), state: "open", labels: [], assignees: [], comments: 2 }))
  const notes = Object.fromEntries(numbers.map(number =>
    [number, [claimPost(number * 10, "previous-worker", T(0)), releasePost(number * 10 + 1, "previous-worker", T(2))]]))
  const w = await world(rows, { drain: { ...DRAIN, claimAs, ...options } })
  w.notes = notes
  w.comments = async (_, number) => notes[number] ?? []
  w.api.get = async endpoint => ({ body: endpoint.includes("/pulls?state=closed") ? [] : w.issues.find(row => row.number === Number(endpoint.split("/").at(-1))) })
  w.api.claimChecks = async (_, candidates) => new Map(candidates.map(item => [item.number, false]))
  w.run = at => pollDrains({ paths: w.paths, connect: w.connect, now: NOW + at * 1000, ackCommand: ["node", "drains.js"] })
  assert.deepEqual((await w.run(0)).errors, [])
  w.api.changedIssues = async () => ({ notModified: true })
  return w
}

for (const claimAs of [undefined, owner.claimAs]) {
  test(`a newly observed release verifies the whole claim history (${claimAs ?? "unnamed"})`, async () => {
    const row = { ...issue(7, T(0)), comments: 1, state: "open", labels: [], assignees: [] }
    const w = await world([row], { drain: { ...DRAIN, claimAs } })
    const notes = [statusComment(69, T(0))]
    w.comments = async (_, _number, since) => notes.filter(note => note.updated_at >= since)
    w.api.get = async () => ({ body: row })
    w.api.claimChecks = async () => new Map()
    await w.poll()
    notes.push(claimPost(70, "peer", T(1)), releasePost(71, "peer", T(2)))
    Object.assign(row, { comments: 3, updated_at: T(2) })
    await w.poll(NOW + 60_000)
    assert.equal(w.state().seen[7].released.id, 71)
    assert.ok(w.calls.comments.some(([, , since]) => since < T(0)), "a delta release needs the earlier owner too")
    const offered = await w.poll(NOW + 120_000)
    assert.ok(offered.wakes[0].events.some(event => event.released?.id === 71))
  })

  test(`a queued mixed reason keeps its news when a later claim ends the release (${claimAs ?? "unnamed"})`, async () => {
    const w = await releasedWorld(claimAs)
    Object.assign(w.issues[0], { title: "Work changed", updated_at: T(3) })
    w.api.changedIssues = async () => ({ issues: w.issues })
    const [queued] = (await w.run(60)).wakes
    assert.equal(queued.events[0].why, "title or body edited")
    assert.ok(queued.events[0].released)
    w.notes[7].push(claimPost(72, "next-worker", T(4)))
    Object.assign(w.issues[0], { comments: 3, updated_at: T(4) })
    w.api.changedIssues = async () => ({ notModified: true })
    const result = await w.run(120)
    assert.deepEqual(result.errors, [])
    assert.equal(result.wakes[0].events.length, 1)
    assert.equal(result.wakes[0].events[0].number, 7)
    assert.equal(result.wakes[0].events[0].released, undefined)
  })

  for (const fault of ["missing snapshot", "invalid snapshot", "changed revision", "changed body"]) test(`a body lift waits for a matching provenance snapshot: ${fault} (${claimAs ?? "unnamed"})`, async () => {
    const w = await releasedWorld(claimAs)
    Object.assign(w.issues[0], { body: "Do not work on this issue.", user: { login: "casey" }, created_at: T(0), updated_at: T(4), comments: 3 })
    w.notes[7].push({ id: 80, body: "I lift my hold.", user: { login: "casey" }, created_at: T(3), updated_at: T(3) })
    const page = { body: w.issues[0].body, updatedAt: T(4), total: 0, edits: [], hasMore: false }
    w.api.editPage = async () => fault === "missing snapshot" ? null : {
      ...page, ...(fault === "invalid snapshot" ? { edits: null } : fault === "changed revision" ? { updatedAt: T(3) } : { body: "another revision" }),
    }
    const news = { ...issue(8, T(4)), state: "open", labels: [], assignees: [], comments: 0 }
    w.issues.push(news)
    w.api.changedIssues = async () => ({ issues: w.issues })
    const result = await w.poll(NOW + 60_000)
    assert.equal(result.errors[0].code, "drains_issues_deferred")
    assert.deepEqual(result.wakes[0].events.map(event => event.number), [8])
    w.api.editPage = async () => page
    const retried = await w.poll(NOW + 120_000)
    assert.deepEqual(retried.errors, [])
    assert.ok(retried.wakes[0].events.some(event => event.released?.id === 71))
  })

  for (const missing of ["creation time", "author"]) test(`a body lift without its original ${missing} stays held (${claimAs ?? "unnamed"})`, async () => {
    const w = await releasedWorld(claimAs)
    Object.assign(w.issues[0], { body: "Do not work on this issue.", user: { login: "casey" }, created_at: T(0), updated_at: T(4), comments: 3 })
    if (missing === "creation time") delete w.issues[0].created_at
    else delete w.issues[0].user
    w.notes[7].push({ id: 80, body: "I lift my hold.", user: { login: "casey" }, created_at: T(3), updated_at: T(3) })
    w.api.editPage = async () => ({ body: w.issues[0].body, updatedAt: T(4), total: 0, edits: [], hasMore: false })
    const result = await w.run(60)
    assert.deepEqual(result.errors, [])
    assert.ok(result.wakes.flatMap(wake => wake.events).every(event => !event.released))
    assert.equal(w.state().seen[7].releaseHeld, true)
  })

  for (const releasedFirst of [false, true]) test(`a refused release and unrelated news keep their receipt (${claimAs ?? "unnamed"}, ${releasedFirst})`, async () => {
    const w = await releasedWorld(claimAs)
    const news = { ...issue(8, T(3)), state: "open", labels: [], assignees: [], comments: 0 }
    if (releasedFirst) Object.assign(w.issues[0], { title: "Work left", updated_at: T(3) })
    w.api.changedIssues = async () => ({ issues: releasedFirst ? [w.issues[0], news] : [news] })
    const [first] = (await w.run(60)).wakes
    assert.deepEqual(first.events.map(event => event.number), releasedFirst ? [7, 8] : [8, 7])
    ackWake({ paths: w.paths, repo: DRAIN.repo, wake: first.id, error: "synthetic refusal", now: NOW + 60_000 })
    w.issues.push(news)
    w.api.changedIssues = async () => ({ notModified: true })
    const retry = await w.run(120)
    assert.deepEqual(retry.errors, [])
    assert.equal(retry.wakes[0].id, first.id)
    assert.equal(ackWake({ paths: w.paths, repo: DRAIN.repo, wake: first.id, now: NOW + 120_000 }).changed, true)
  })

  test(`released siblings preserve reminder and hold-ending reads (${claimAs ?? "unnamed"})`, async () => {
    for (const sibling of [false, true]) {
      const release = { ...issue(7, T(2)), state: "open", labels: [], assignees: [], comments: 2 }
      const reminder = { ...issue(8, T(2), "Wait", "Look again by: 2026-11-13T06:02Z\nHold: h7:build"), state: "open", labels: [], assignees: [], comments: 0 }
      const w = await world(sibling ? [release, reminder] : [reminder], { drain: { ...DRAIN, claimAs } })
      writeFileSync(w.paths.config, JSON.stringify({ drains: [{ ...DRAIN, claimAs }], endedHolds: ["h7:build"] }))
      w.comments = async (_, number) => number === 7 ? [claimPost(70, "previous-worker", T(0)), releasePost(71, "previous-worker", T(2))] : []
      w.api.claimChecks = async () => new Map()
      const reads = []
      w.api.get = async endpoint => {
        const number = Number(endpoint.split("/").at(-1))
        reads.push(number)
        return { body: number === 7 ? release : reminder }
      }
      const seed = await w.poll()
      assert.equal(seed.wakes[0].events[0].endedHolds[0], "h7:build")
      w.api.changedIssues = async () => ({ notModified: true })
      const due = await w.poll(NOW + 120_000)
      assert.deepEqual(due.errors, [])
      assert.deepEqual(reads, [...(sibling ? [7] : []), ...(claimAs ? [8] : [])])
      assert.deepEqual(due.wakes[0].events.find(event => event.number === 8).lookAgain, ["2026-11-13T06:02Z"])
      assert.equal(due.wakes[0].events.filter(event => event.number === 7).length, sibling ? 1 : 0)
    }
  })

  for (const reversed of [false, true]) test(`released batch receipts survive ordering and restart (${claimAs ?? "unnamed"}, ${reversed})`, async () => {
    const w = await releasedWorld(claimAs, [7, 8])
    const rows = reversed ? [w.issues[1], w.issues[0]] : w.issues
    // Both releases also have ordinary news, in either listing order.
    for (const row of rows) { row.title += " changed"; row.updated_at = T(3) }
    w.api.changedIssues = async () => ({ issues: rows })
    const [first] = (await w.run(60)).wakes
    assert.deepEqual(first.events.map(event => event.number), reversed ? [8, 7] : [7, 8])
    assert.ok(first.events.every(event => event.released && event.why === "title or body edited"))
    ackWake({ paths: w.paths, repo: DRAIN.repo, wake: first.id, error: "synthetic refusal", now: NOW + 60_000 })
    w.api.changedIssues = async () => ({ notModified: true })
    for (const at of [120, 180]) {
      const restarted = await w.run(at)
      assert.deepEqual(restarted.errors, [])
      assert.equal(restarted.wakes[0].id, first.id)
      assert.deepEqual(restarted.wakes[0].events, first.events)
    }
    assert.equal(ackWake({ paths: w.paths, repo: DRAIN.repo, wake: first.id, now: NOW + 180_000 }).changed, true)
    const [offeredAgain] = (await w.run(240)).wakes
    assert.notEqual(offeredAgain.id, first.id, "a delivered offer can be offered again, not assigned")
    assert.equal(ackWake({ paths: w.paths, repo: DRAIN.repo, wake: first.id, now: NOW + 240_000 }).changed, false)
  })

  for (const resumed of [false, true]) for (const news of [false, true]) test(`the first upgraded poll discovers an already-seen release (${claimAs ?? "unnamed"}, news ${news}, resumed ${resumed})`, async () => {
    const w = await releasedWorld(claimAs)
    const state = w.state()
    delete state.releaseInventory
    delete state.seen[7].released
    const pages = []
    if (resumed) {
      const drain = readDrainConfig(w.paths.config)[0]
      const owner = createHash("sha256").update(JSON.stringify([{ ...drain, alertSession: undefined, endedHolds: undefined }, w.api.login, w.api.credentialEpoch])).digest("hex")
      state.refresh = { owner, page: 2, started: NOW, done: { 7: true } }
      w.api.openIssuePage = async (_, page) => {
        pages.push(page)
        return { body: page === 1 ? [w.issues[0]] : w.issues.slice(1), next: page === 1 }
      }
    }
    writeFileSync(w.paths.state, JSON.stringify({ [DRAIN.repo]: state }))
    if (news) w.issues.push({ ...issue(8, T(3)), state: "open", labels: [], assignees: [], comments: 0 })
    const result = await w.run(60)
    assert.deepEqual(result.errors, [])
    assert.deepEqual(result.wakes[0].events.map(event => event.number).sort(), news ? [7, 8] : [7])
    assert.ok(result.wakes[0].events.find(event => event.number === 7).released)
    assert.equal(w.state().releaseInventory, true)
    if (resumed) assert.deepEqual(pages, [1, 2], "old completed pages are not release-aware observations")
  })

  test(`a new claim and release supersede a queued release receipt (${claimAs ?? "unnamed"})`, async () => {
    const w = await releasedWorld(claimAs)
    const [old] = (await w.run(60)).wakes
    w.notes[7].push(claimPost(72, "previous-worker", T(3)), releasePost(73, "previous-worker", T(4)))
    Object.assign(w.issues[0], { comments: 4, updated_at: T(4) })
    assert.ok((await w.run(120)).wakes.every(wake => wake.events.every(event => !event.released)))
    assert.equal(ackWake({ paths: w.paths, repo: DRAIN.repo, wake: old.id, now: NOW + 120_000 }).changed, false)
    const [fresh] = (await w.run(180)).wakes
    assert.equal(fresh.events[0].released.id, 73)
    assert.notEqual(fresh.id, old.id)
  })

  for (const order of ["before", "after", "unread"]) test(`same-second assignment order ${order} the release (${claimAs ?? "unnamed"})`, async () => {
    const w = await releasedWorld(claimAs)
    const assigned = lifecycle("assigned", T(2), "reader", { assignee: { login: "previous-worker" } })
    const unassigned = lifecycle("unassigned", T(2), "reader", { assignee: { login: "previous-worker" } })
    const released = { ...w.notes[7][1], event: "commented" }
    w.events = async () => [assigned, unassigned]
    w.timeline = async () => order === "before" ? [assigned, unassigned, released] : order === "after" ? [released, assigned, unassigned] : []
    const result = await w.run(60)
    assert.equal(result.wakes.length, order === "before" ? 1 : 0)
    assert.equal(result.errors.length, order === "unread" ? 1 : 0)
    if (order === "unread") {
      w.timeline = async () => [assigned, unassigned, released]
      assert.equal((await w.run(120)).wakes[0].events[0].released.id, released.id)
    }
  })

  test(`a release read before its own unassignment is offered once that lands (${claimAs ?? "unnamed"})`, async () => {
    const w = await releasedWorld(claimAs)
    const row = w.issues[0]
    // `gh ouro-pr release` comments first and unassigns after it, and a poll can come between the two.
    row.assignees = [{ login: "previous-worker" }]
    w.events = async () => [lifecycle("assigned", T(0), "reader", { assignee: { login: "previous-worker" } })]
    assert.deepEqual((await w.run(60)).wakes, [], "still assigned, so not offered yet")
    row.assignees = []
    row.updated_at = T(4)
    w.events = async () => [lifecycle("assigned", T(0), "reader", { assignee: { login: "previous-worker" } }), lifecycle("unassigned", T(4), "reader", { assignee: { login: "previous-worker" } })]
    w.api.changedIssues = async () => ({ issues: [row] })
    const { wakes } = await w.run(180)
    assert.equal(wakes[0]?.events[0].released?.id, w.notes[7][1].id)
  })

  test(`an issue an older Desk hid after that race is offered once it is read again (${claimAs ?? "unnamed"})`, async () => {
    const w = await releasedWorld(claimAs)
    const state = w.state()
    Object.assign(state.seen[7], { releaseAssigned: true, releaseHeld: true })
    writeFileSync(w.paths.state, JSON.stringify({ [DRAIN.repo]: state }))
    const row = w.issues[0]
    row.updated_at = T(4)
    w.events = async () => [lifecycle("unassigned", T(4), "reader", { assignee: { login: "previous-worker" } })]
    w.api.changedIssues = async () => ({ issues: [row] })
    const { wakes } = await w.run(180)
    assert.equal(wakes[0]?.events[0].released?.id, w.notes[7][1].id)
  })

  test(`assignment and ordinary unassignment cannot revive an old release (${claimAs ?? "unnamed"})`, async () => {
    const w = await releasedWorld(claimAs)
    const [offer] = (await w.run(60)).wakes
    const row = w.issues[0]
    row.assignees = [{ login: "next-worker" }]
    w.events = async () => [lifecycle("assigned", T(3), "reader", { assignee: { login: "next-worker" } })]
    assert.deepEqual((await w.run(120)).wakes, [])
    assert.equal(ackWake({ paths: w.paths, repo: DRAIN.repo, wake: offer.id, now: NOW + 120_000 }).changed, false)
    row.assignees = []
    row.updated_at = T(4)
    w.events = async () => [lifecycle("unassigned", T(4), "reader", { assignee: { login: "next-worker" } })]
    w.api.changedIssues = async () => ({ issues: [row] })
    const [unassigned] = (await w.run(180)).wakes
    assert.equal(unassigned.events[0].why, "unassigned next-worker")
    assert.equal(unassigned.events[0].released, undefined)
    ackWake({ paths: w.paths, repo: DRAIN.repo, wake: unassigned.id, now: NOW + 180_000 })
    w.api.changedIssues = async () => ({ notModified: true })
    assert.deepEqual((await w.run(240)).wakes, [])
    w.notes[7].push(claimPost(73, "next-worker", T(5)), releasePost(74, "next-worker", T(6)))
    row.updated_at = T(6)
    row.comments = 4
    w.api.changedIssues = async () => ({ issues: [row] })
    await w.poll(NOW + 300_000)
    w.api.changedIssues = async () => ({ notModified: true })
    assert.equal((await w.run(360)).wakes[0].events[0].released.id, 74)
  })

  test(`an assignment round trip between reads ends the release (${claimAs ?? "unnamed"})`, async () => {
    const w = await releasedWorld(claimAs)
    const [first] = (await w.run(60)).wakes
    w.events = async () => [
      lifecycle("assigned", T(3), "reader", { assignee: { login: "next-worker" } }),
      lifecycle("unassigned", T(4), "reader", { assignee: { login: "next-worker" } }),
    ]
    assert.deepEqual((await w.run(120)).wakes, [])
    assert.equal(ackWake({ paths: w.paths, repo: DRAIN.repo, wake: first.id, now: NOW + 120_000 }).changed, false)
  })

  test(`every release beyond the title cap stays identifiable (${claimAs ?? "unnamed"})`, async () => {
    const numbers = Array.from({ length: 21 }, (_, index) => index + 1)
    const w = await releasedWorld(claimAs, numbers)
    w.api.changedIssues = async () => ({ issues: [{ ...issue(99, T(3)), state: "open", labels: [], assignees: [], comments: 0 }] })
    const [wake] = (await w.run(60)).wakes
    assert.equal(wake.events.length, 22)
    for (const number of numbers) assert.match(wake.message, new RegExp(`#${number}(?: Issue ${number})? \\(released\\)`, "u"))
    assert.match(wake.message, /#99 Issue 99 \(new issue\)/u)
    assert.match(wake.message, /offers, not assignments.*Check current claims, waits and stops/u)
  })

  for (const listing of ["304", "delta", "partial delta", "full", "closed cursor delta", "closed cursor full"]) test(`slow release checks make durable progress without starving news (${claimAs ?? "unnamed"}, ${listing})`, async () => {
    const numbers = Array.from({ length: 100 }, (_, index) => index + 1)
    const w = await releasedWorld(claimAs, numbers)
    let elapsed = 0
    const checked = new Set()
    const get = w.api.get
    w.api.get = async endpoint => { elapsed += 500; return get(endpoint) }
    const comments = w.comments
    w.comments = async (...args) => { elapsed += 500; checked.add(args[1]); return comments(...args) }
    w.events = async () => { elapsed += 500; return [] }
    const arrival = { ...issue(1000, T(3)), state: "open", labels: [], assignees: [], comments: 0 }
    w.issues.push(arrival)
    w.api.openIssues = async () => w.issues.filter(row => row.state !== "closed")
    if (listing === "partial delta") for (const row of w.issues.slice(0, 80)) row.updated_at = T(6)
    w.api.changedIssues = async () => ({ issues: listing === "304" ? [arrival] : listing === "partial delta" ? [...w.issues.slice(0, 80), arrival] : w.issues })
    const offered = new Set()
    let closed
    for (let turn = 1; turn <= 8 && offered.size < (closed ? 99 : 100); turn++) {
      if (listing.endsWith("full")) {
        const state = w.state()
        delete state.syncedAt
        writeFileSync(w.paths.state, JSON.stringify({ [DRAIN.repo]: state }))
      }
      elapsed = 0
      checked.clear()
      const result = await pollDrains({ paths: w.paths, connect: w.connect, now: NOW + turn * 60_000, ackCommand: ["node", "drains.js"], clock: () => elapsed })
      assert.ok(elapsed < 40_000, `the poll checkpoints inside its turn (${elapsed} ms)`)
      const events = result.wakes.flatMap(wake => wake.events)
      if (turn === 1) assert.ok(events.some(event => event.number === 1000), "release reads cannot starve unrelated news")
      if (closed) {
        assert.ok(events.every(event => event.number !== closed), "the closed cursor target is never offered")
        if (turn === 2) assert.ok(events.some(event => event.number === 1001))
      }
      for (const event of events.filter(event => event.released)) {
        assert.ok(checked.has(event.number), "every offer was verified this turn")
        offered.add(event.number)
      }
      for (const wake of result.wakes) ackWake({ paths: w.paths, repo: DRAIN.repo, wake: wake.id, now: NOW + turn * 60_000 })
      if (turn === 1 && listing.startsWith("closed cursor")) {
        closed = w.state().nextRelease
        assert.ok(closed, "the slow turn naturally checkpoints a release")
        Object.assign(w.issues.find(row => row.number === closed), { state: "closed", updated_at: T(7) })
        w.issues.push({ ...issue(1001, T(7)), state: "open", labels: [], assignees: [], comments: 0 })
      }
      if (listing === "304") w.api.changedIssues = async () => ({ notModified: true })
    }
    assert.equal(offered.size, closed ? 99 : 100, "rotation eventually offers every remaining release")
  })

  test(`an interrupted paginated inventory advances after its release cursor closes (${claimAs ?? "unnamed"})`, async () => {
    const w = await releasedWorld(claimAs, Array.from({ length: 100 }, (_, index) => index + 1))
    const ordinary = { ...issue(101, T(0)), state: "open", labels: [], assignees: [], comments: 0 }
    w.issues.push(ordinary)
    w.api.changedIssues = async () => ({ issues: [ordinary] })
    await w.poll(NOW + 1000)
    let elapsed = 0
    let interrupted = false
    const get = w.api.get
    w.api.get = async endpoint => { elapsed += 500; return get(endpoint) }
    const comments = w.comments
    w.comments = async (...args) => { elapsed += 500; return comments(...args) }
    w.events = async () => { elapsed += 500; return [] }
    w.api.openIssuePage = async (_, page) => {
      elapsed += 500
      if (page === 2 && !interrupted) {
        interrupted = true
        elapsed = 40_000
        throw Object.assign(new Error("synthetic inventory deadline"), { code: "drains_poll_timeout" })
      }
      const sorted = w.issues.filter(row => row.state === "open").toSorted((a, b) => b.updated_at.localeCompare(a.updated_at) || a.number - b.number)
      return { body: sorted.slice((page - 1) * 50, page * 50), next: page * 50 < sorted.length }
    }
    const state = w.state()
    delete state.syncedAt
    writeFileSync(w.paths.state, JSON.stringify({ [DRAIN.repo]: state }))
    const run = at => pollDrains({ paths: w.paths, connect: w.connect, now: NOW + at * 1000, ackCommand: ["node", "drains.js"], clock: () => elapsed })
    assert.deepEqual((await run(60)).wakes, [])
    const closed = w.state().nextRelease
    assert.ok(closed, "the interrupted page naturally checkpointed a release cursor")
    Object.assign(w.issues.find(row => row.number === closed), { state: "closed", updated_at: T(7) })
    const arrival = { ...issue(1000, T(8)), state: "open", labels: [], assignees: [], comments: 0 }
    w.issues.push(arrival)
    w.api.changedIssues = async () => ({ issues: [arrival] })
    const offered = new Set()
    let news = false
    for (let turn = 2; turn <= 10 && (offered.size < 99 || !news); turn++) {
      elapsed = 0
      const result = await run(turn * 60)
      assert.ok(elapsed < 40_000, "missing-row reconciliation checkpoints before its deadline")
      assert.ok(result.errors.every(error => error.code !== "drains_poll_timeout"))
      for (const event of result.wakes.flatMap(wake => wake.events)) {
        assert.notEqual(event.number, closed)
        if (event.released) offered.add(event.number)
        if (event.number === 1000) news = true
      }
      for (const wake of result.wakes) ackWake({ paths: w.paths, repo: DRAIN.repo, wake: wake.id, now: NOW + turn * 60_000 })
    }
    assert.equal(offered.size, 99)
    assert.equal(news, true, "an arrival that moved to an earlier page cannot disappear behind recovery")
    assert.ok(w.state().seen[closed].goneAt)
  })

  test(`finishing a resumed inventory preserves the start-time delta overlap (${claimAs ?? "unnamed"})`, async () => {
    const iso = at => new Date(at).toISOString()
    const rows = Array.from({ length: 101 }, (_, index) => ({ ...issue(index + 1, iso(NOW - HOUR)), state: "open", labels: [], assignees: [], comments: 0 }))
    const w = await world(rows, { drain: { ...DRAIN, claimAs } })
    w.api.claimChecks = async () => new Map()
    await w.poll(NOW - 60_000)
    let interrupted = false
    w.api.openIssuePage = async (_, page) => {
      if (page === 2 && !interrupted) { interrupted = true; throw new Error("synthetic interrupted page") }
      const sorted = rows.toSorted((a, b) => b.updated_at.localeCompare(a.updated_at) || a.number - b.number)
      return { body: sorted.slice((page - 1) * 50, page * 50), next: page * 50 < sorted.length }
    }
    w.api.get = async endpoint => ({ body: rows.find(row => row.number === Number(endpoint.split("/").at(-1))) })
    const state = w.state()
    delete state.syncedAt
    writeFileSync(w.paths.state, JSON.stringify({ [DRAIN.repo]: state }))
    await w.poll(NOW)
    const arrival = { ...issue(1000, iso(NOW + 60_000)), state: "open", labels: [], assignees: [], comments: 0 }
    rows.push(arrival)
    rows.find(row => row.number === 100).updated_at = iso(NOW + 300_000)
    await w.poll(NOW + 360_000)
    w.api.changedIssues = async (_, since) => ({ issues: rows.filter(row => row.updated_at >= since) })
    const result = await w.poll(NOW + 420_000)
    assert.deepEqual(result.errors, [])
    assert.ok(result.wakes.flatMap(wake => wake.events).some(event => event.number === 1000),
      "a newer known revision cannot hide an arrival on an already-read page")
  })

  test(`unread new discoveries survive a missing-row suffix checkpoint (${claimAs ?? "unnamed"})`, async () => {
    const row = { ...issue(1, T(0)), state: "open", labels: [], assignees: [], comments: 0 }
    const w = await world([row], { drain: { ...DRAIN, claimAs } })
    w.api.claimChecks = async () => new Map()
    await w.poll()
    const arrivals = [1000, 1001].map(number => ({ ...issue(number, T(2)), state: "open", labels: [], assignees: [], comments: 2 }))
    w.issues.push(...arrivals)
    let interrupted = false
    let complete = false
    let elapsed = 0
    w.comments = async (_, number) => [claimPost(number * 10, "peer", T(1)), ...(complete ? [releasePost(number * 10 + 1, "peer", T(2))] : [])]
    w.api.openIssuePage = async (_, page) => {
      if (page === 1) return { body: arrivals, next: true }
      if (!interrupted) { interrupted = true; throw new Error("synthetic interrupted page") }
      return { body: [], next: false }
    }
    w.api.get = async endpoint => {
      const number = Number(endpoint.split("/").at(-1))
      if (number === 1000 && !complete) elapsed = 32_000
      return { body: w.issues.find(row => row.number === number) }
    }
    const state = w.state()
    delete state.syncedAt
    writeFileSync(w.paths.state, JSON.stringify({ [DRAIN.repo]: state }))
    const run = at => pollDrains({ paths: w.paths, connect: w.connect, now: NOW + at * 1000, ackCommand: ["node", "drains.js"], clock: () => elapsed })
    await run(60)
    elapsed = 0
    await run(120)
    assert.deepEqual(w.state().leftovers, [1000, 1001])
    assert.equal(w.state().seen[1000], undefined)
    complete = true
    const offered = new Set()
    for (const at of [180, 240, 300]) {
      elapsed = 0
      const result = await run(at)
      assert.ok(result.errors.every(error => !/undefined|Cannot read/u.test(error.error)))
      for (const event of result.wakes.flatMap(wake => wake.events)) offered.add(event.number)
      for (const wake of result.wakes) ackWake({ paths: w.paths, repo: DRAIN.repo, wake: wake.id, now: NOW + at * 1000 })
    }
    assert.ok(offered.has(1000) && offered.has(1001), "both discoveries remain recoverable")
  })
}

for (const reason of ["interval", "quota", "competing save", "recovery"]) test(`an unnamed queued release requires a current check after ${reason}`, async () => {
  const w = await releasedWorld(undefined, [7], reason === "interval" ? { everySeconds: 120 } : {})
  const [first] = (await w.run(120)).wakes
  w.notes[7].push(claimPost(73, "next-worker", T(3)))
  Object.assign(w.issues[0], { comments: 3, updated_at: T(3) })
  if (reason === "quota") {
    const state = w.state()
    state.quota = { remaining: 0, limit: 5000, reset: (NOW + HOUR) / 1000, at: new Date(NOW).toISOString() }
    writeFileSync(w.paths.state, JSON.stringify({ [DRAIN.repo]: state }))
  }
  if (reason === "competing save") w.api.changedIssues = async () => {
    const states = readDrainStates(w.paths.state)
    states[DRAIN.repo].otherWriter = true
    writeFileSync(w.paths.state, JSON.stringify(states))
    return { notModified: true }
  }
  if (reason === "recovery") {
    ackWake({ paths: w.paths, repo: DRAIN.repo, session: DRAIN.session, wake: first.id, error: "session archived", now: NOW + 120_000 })
    w.api.get = async () => { throw new Error("synthetic read refused after recovery") }
  }
  const result = reason === "recovery"
    ? await pollDrains({ paths: w.paths, connect: w.connect, now: NOW + 180_000, ackCommand: ["node", "drains.js"],
      recover: () => { const states = readDrainStates(w.paths.state); delete states[DRAIN.repo].targetGone; writeFileSync(w.paths.state, JSON.stringify(states)) } })
    : await w.run(180)
  assert.deepEqual(result.wakes, [])
  if (reason === "interval" || reason === "quota") assert.equal(w.state().pending[0].released.id, 71, "held offers stay saved but cannot be sent")
})

test("an unverifiable release is never permission, and release labels retain their hold", () => {
  const row = { ...issue(7, T(4)), state: "open", labels: [], assignees: [] }
  const prior = claimPost(70, "peer", T(0))
  for (const change of [{ id: 0 }, { created_at: T(3) }, { updated_at: T(5) }]) {
    assert.deepEqual(readClaim(DRAIN, row, [prior, { ...releasePost(71, "peer", T(2)), ...change }], {}), { claimed: true })
  }
  for (const [label, held] of [["drain: needs owner", true], [{ name: "drain: needs owner" }, true], [{}, false]]) {
    const result = readClaim(DRAIN, { ...row, labels: [label] }, [prior, releasePost(71, "peer", T(2))], {})
    assert.equal(Boolean(result.releaseHeld), held)
    assert.equal(result.released.id, 71)
  }
  for (const body of [null, "I lift my hold.", "<blockquote>\n</code>\nDo not work on this issue.\n</blockquote>"]) {
    const result = readClaim(DRAIN, { ...row, body }, [prior, releasePost(71, "peer", T(2)), { id: 80 }], {})
    assert.equal(result.releaseHeld, undefined, "empty sources, unmatched lifts and quoted instructions impose no stop")
    assert.equal(result.released.id, 71)
  }
})

test("a released issue's due review cannot use a snapshot missing current assignees", async () => {
  const w = await releasedWorld(owner.claimAs)
  Object.assign(w.issues[0], { body: "Look again by: 2026-11-13T06:02Z", updated_at: T(3) })
  await w.poll(NOW + 60_000)
  delete w.issues[0].assignees
  const unread = await w.run(120)
  assert.equal(unread.errors[0].code, "drains_pickup_stale")
  assert.deepEqual(unread.wakes, [])
  w.issues[0].assignees = []
  const retried = await w.run(180)
  assert.deepEqual(retried.errors, [])
  assert.deepEqual(retried.wakes[0].events[0].lookAgain, ["2026-11-13T06:02Z"])
  assert.equal(retried.wakes[0].events[0].released, undefined)
  const repeated = await w.run(240)
  assert.deepEqual(repeated.errors, [])
  assert.equal(repeated.wakes[0].id, retried.wakes[0].id)
})

for (const reason of ["interval", "quota", "competing save"]) test(`unrelated news can be acknowledged while a release is withheld by ${reason}`, async () => {
  const w = await releasedWorld(undefined, [7], reason === "interval" ? { everySeconds: 120 } : {})
  const news = { ...issue(8, T(3)), state: "open", labels: [], assignees: [], comments: 0 }
  w.issues.push(news)
  w.api.changedIssues = async () => ({ issues: [news] })
  const [first] = (await w.run(120)).wakes
  assert.deepEqual(first.events.map(event => event.number), [8, 7])
  ackWake({ paths: w.paths, repo: DRAIN.repo, wake: first.id, error: "synthetic refusal", now: NOW + 120_000 })
  w.api.changedIssues = async () => {
    if (reason === "competing save") {
      const states = readDrainStates(w.paths.state)
      states[DRAIN.repo].otherWriter = true
      writeFileSync(w.paths.state, JSON.stringify(states))
    }
    return { notModified: true }
  }
  if (reason === "quota") {
    const state = w.state()
    state.quota = { remaining: 0, limit: 5000, reset: (NOW + HOUR) / 1000, at: new Date(NOW).toISOString() }
    writeFileSync(w.paths.state, JSON.stringify({ [DRAIN.repo]: state }))
  }
  const [subset] = (await w.run(180)).wakes
  assert.deepEqual(subset.events.map(event => event.number), [8])
  assert.equal(ackWake({ paths: w.paths, repo: DRAIN.repo, wake: subset.id, now: NOW + 180_000 }).changed, true)
  assert.deepEqual(w.state().pending.map(event => event.number), [7])
  assert.ok(w.state().pending[0].released)
})

for (const ending of ["blocked", "unread"]) test(`a release-only wake rechecks its accompanying named claim: ${ending}`, async () => {
  const w = await releasedWorld(owner.claimAs)
  const row = { ...issue(8, T(2)), state: "open", labels: [], comments: 1 }
  w.issues.push(row)
  w.notes[8] = [claim(81, "Working.", T(2))]
  w.api.changedIssues = async () => ({ issues: [row] })
  await w.poll(NOW + 60_000)
  w.api.changedIssues = async () => ({ notModified: true })
  w.notes[8] = [claim(81, "Blocked: Casey must answer.", T(2))]
  const get = w.api.get
  if (ending === "unread") w.api.get = async endpoint => {
    if (endpoint.endsWith("/8")) throw new Error("synthetic claim read refused")
    return get(endpoint)
  }
  const result = await w.run(120)
  assert.deepEqual(result.wakes[0].events.map(event => event.number), [7])
  assert.equal(result.errors.length, ending === "unread" ? 1 : 0)
})

for (const claimAs of [undefined, owner.claimAs]) {
  for (const queued of [false, true]) {
    for (const [name, bodies, held] of [
      ["actual stop", [["casey", "Do not work on this issue until I lift the hold."]], true],
      ["explicit pause", [["casey", "Please stop. I am pausing this issue until tomorrow."]], true],
      ["lifted stop", [["casey", "Do not work on this issue until I lift the hold."], ["casey", "I lift my hold."]], false],
      ["independent stop", [["casey", "Do not work on this issue."], ["robin", "Stop: leave this work alone."], ["casey", "My hold is lifted."]], true],
      ["incidental instruction", [["casey", "Stop the spinner when loading finishes."]], false],
      ["incidental start instruction", [["casey", "Do not start the spinner until loading finishes."]], false],
      ["Markdown quote", [["casey", "> Do not work on this issue."]], false],
      ["HTML quote", [["casey", "<blockquote>\nDo not work on this issue.\n</blockquote>"]], false],
      ["code example", [["casey", "```\nStop: example only.\n```"]], false],
    ]) test(`${name} ${queued ? "after queuing" : "before offering"} released work (${claimAs ?? "unnamed"})`, async () => {
      const w = await releasedWorld(claimAs)
      const first = queued ? (await w.run(60)).wakes[0] : undefined
      w.notes[7].push(...bodies.map(([login, body], index) => ({
        id: 80 + index, body, user: { login }, author_association: "NONE", created_at: T(3 + index), updated_at: T(3 + index),
      })))
      Object.assign(w.issues[0], { comments: w.notes[7].length, updated_at: T(6) })
      const result = await w.run(120)
      assert.deepEqual(result.errors, [])
      assert.equal(result.wakes.flatMap(wake => wake.events).some(event => event.released), !held)
      if (held && first) assert.equal(ackWake({ paths: w.paths, repo: DRAIN.repo, wake: first.id, now: NOW + 120_000 }).changed, false)
    })
    for (const independent of [false, true]) test(`the issue author lifts a body stop ${queued ? "after queuing" : "before offering"} (${claimAs ?? "unnamed"}, independent ${independent})`, async () => {
      const w = await releasedWorld(claimAs)
      if (queued) await w.run(60)
      Object.assign(w.issues[0], { body: "Do not work on this issue until I lift the hold.", user: { login: "casey" }, created_at: T(0) })
      w.api.editPage = async () => ({ body: w.issues[0].body, updatedAt: w.issues[0].updated_at, total: 0, edits: [], hasMore: false })
      assert.deepEqual((await w.run(120)).wakes, [])
      if (independent) w.notes[7].push({ id: 80, body: "Stop: I am holding this work.", user: { login: "robin" }, created_at: T(3), updated_at: T(3) })
      w.notes[7].push({ id: 81, body: "I lift my hold.", user: { login: "casey" }, created_at: T(4), updated_at: T(4) })
      Object.assign(w.issues[0], { comments: w.notes[7].length, updated_at: T(4) })
      w.api.changedIssues = async () => ({ issues: [w.issues[0]] })
      const result = await w.run(180)
      assert.deepEqual(result.errors, [])
      assert.equal(result.wakes.flatMap(wake => wake.events).some(event => event.released), !independent)
    })
    for (const source of ["body", "edited comment", "same-second edited comment", "different comment editor", "different body editor"]) test(`an old lift cannot cancel a new ${source} stop (${claimAs ?? "unnamed"}, queued ${queued})`, async () => {
      const w = await releasedWorld(claimAs)
      if (queued) await w.run(60)
      w.notes[7].push({ id: 81, body: "I lift my hold.", user: { login: "casey" }, created_at: T(3), updated_at: T(3) })
      const stop = "Do not work on this issue until I lift the hold."
      if (source.includes("comment")) {
        w.notes[7].push({ id: 80, body: stop, user: { login: "casey" }, created_at: T(1), updated_at: source === "same-second edited comment" ? T(3) : T(5) })
        if (source === "different comment editor") w.notes[7][2].created_at = w.notes[7][2].updated_at = T(6)
      }
      else {
        Object.assign(w.issues[0], { body: stop, user: { login: "casey" }, created_at: T(0) })
        w.api.editPage = async () => ({ body: stop, updatedAt: T(6), total: 1, hasMore: false,
          edits: [{ id: "edit-stop", editedAt: T(5), editor: { login: source === "body" ? "casey" : "robin" }, deletedAt: null }] })
        if (source === "different body editor") w.notes[7][2].created_at = w.notes[7][2].updated_at = T(6)
      }
      Object.assign(w.issues[0], { comments: w.notes[7].length, updated_at: T(6) })
      w.api.changedIssues = async () => ({ issues: [w.issues[0], { ...issue(8, T(6)), state: "open", labels: [], assignees: [], comments: 0 }] })
      const result = await w.run(120)
      assert.deepEqual(result.errors, [])
      assert.ok(result.wakes.flatMap(wake => wake.events).every(event => !event.released))
      assert.ok(result.wakes.flatMap(wake => wake.events).some(event => event.number === 8))
    })
  }
}

for (const [name, comments, id] of [
  ["its renewed claim keeps the record of its finished work", [savedClaim(1, hoursOn(0)), claimPost(2, owner.claimAs, hoursOn(3))], 1],
  ["a claim made after a peer let go is its own", [claimPost(1, "peer", hoursOn(0)), releasePost(2, "peer", hoursOn(0.1)), claimPost(3, owner.claimAs, hoursOn(0.2))], 3],
  ["a claim made after a peer's lapsed is its own", [claimPost(1, "peer", hoursOn(0)), claimPost(2, owner.claimAs, hoursOn(2.1))], 2],
  ["a takeover is its own", [claimPost(1, "peer", hoursOn(0)), ouroPrPost(2, `Taken over by ${owner.claimAs} from peer: it stopped.`, `claim: ${owner.claimAs}`, hoursOn(0.1))], 2],
  ["a peer that claimed at the same time but second doesn't hide it", [claimPost(1, owner.claimAs, hoursOn(0)), claimPost(2, "peer", hoursOn(0))], 1],
  // #3810: the drain edited its old claim after the release, to ask for another worker.
  ["a claim edited after its release stays released", [{ ...claim(1, `The saved fix needs another worker.\n\nReady for review: ${work}`, hoursOn(1)), created_at: hoursOn(0) }, releasePost(2, owner.claimAs, hoursOn(0.5))]],
  ["a new claim after its release is its own, and keeps the finished work", [savedClaim(1, hoursOn(0)), releasePost(2, owner.claimAs, hoursOn(0.5)), { ...claimPost(3, owner.claimAs, hoursOn(1)), body: `Claimed by ${owner.claimAs}: building this now. It's already built: ${work}\n\n<!-- ouro-claim: ${owner.claimAs} -->` }], 3],
  ["a release by a peer that doesn't have the issue changes nothing", [claimPost(1, owner.claimAs, hoursOn(0)), releasePost(2, "peer", hoursOn(0.1))], 1],
  ["claims whose order can't be told give it to nobody", [{ ...claimPost(1, owner.claimAs, hoursOn(0)), created_at: undefined }, claimPost(2, "peer", hoursOn(0.1))]],
  ["a losing peer's report doesn't stand in for its own", [claimPost(1, owner.claimAs, hoursOn(0)), { ...claim(2, "Pull request: #19", hoursOn(0.1), "peer"), created_at: hoursOn(0.1) }], 1],
  ["a peer that claimed after its release has the issue, though it edited its old comment", [{ ...savedClaim(1, hoursOn(0.6)), created_at: hoursOn(0) }, releasePost(2, owner.claimAs, hoursOn(0.5)), claimPost(3, "peer", hoursOn(0.7))]],
  ["notes below its marker don't lose its claim", [{ ...claimPost(1, owner.claimAs, hoursOn(0)), body: `${claimPost(1, owner.claimAs, hoursOn(0)).body}\nReady for review: ${work}` }], 1],
  ["notes below a peer's marker don't lose the peer's claim", [{ ...claimPost(1, "peer", hoursOn(0)), body: `${claimPost(1, "peer", hoursOn(0)).body}\nTests pass.` }, claimPost(2, owner.claimAs, hoursOn(0.1))]],
  ["a peer that claimed first keeps the issue", [claimPost(1, "peer", hoursOn(0)), claimPost(2, owner.claimAs, hoursOn(0.1))]],
  ["a peer that claimed after its lapse has the issue", [savedClaim(1, hoursOn(0)), claimPost(2, "peer", hoursOn(3))]],
  ["a claim it released is over", [savedClaim(1, hoursOn(0)), releasePost(2, owner.claimAs, hoursOn(1))]],
  ["a stranger's release changes nothing", [claimPost(1, owner.claimAs, hoursOn(0)), by("NONE", releasePost(2, owner.claimAs, hoursOn(0.1)))], 1],
  ["a stranger's claim doesn't keep it from the drain", [by("CONTRIBUTOR", claimPost(1, "peer", hoursOn(0))), claimPost(2, owner.claimAs, hoursOn(0.1))], 2],
  ["a teammate's claim from another account does", [by("MEMBER", claimPost(1, "peer", hoursOn(0))), claimPost(2, owner.claimAs, hoursOn(0.1))]],
  ["the drain's own account counts, whatever GitHub calls it", [{ ...claimPost(1, owner.claimAs, hoursOn(0)), author_association: "NONE" }], 1],
  ["another account can't claim in its name", [claimPost(1, "peer", hoursOn(0)), releasePost(2, "peer", hoursOn(0.1)), claimPost(3, owner.claimAs, hoursOn(0.2), "stranger")]],
]) test(`of several claims on an issue, ${name}`, async () => {
  const w = await world([{ ...issue(7, hoursOn(4)), comments: comments.length }, issue(8, hoursOn(4))], { drain: owner })
  w.comments = async () => comments
  w.api.claimChecks = async (_, candidates) => new Map(candidates.map(item => [item.number, false]))
  await w.poll()
  w.issues.push(issue(9, hoursOn(4)))
  const { wakes } = await w.poll()
  assert.deepEqual(wakes[0].events.filter(event => event.carryOn).map(event => [event.number, event.carryOn.id]), id ? [[7, id]] : [])
  if (comments[0].body.includes(work) && id) assert.ok(wakes[0].message.includes(work))
})

// `gh ouro-pr` can keep a claim as a commit, because GitHub can refuse new comments. Answers are newest first, as GitHub gives them.
const shaOf = n => String(n).repeat(40).slice(0, 40)
const asGraphql = commits => ({
  pageInfo: { hasNextPage: commits.length > 100 },
  nodes: commits.toReversed().slice(0, 100).map(({ id, body, created_at, user }) => ({ oid: shaOf(id), message: body, committedDate: created_at, author: { name: "Somebody", user } })),
})
const asRest = commits => commits.toReversed().map(({ id, body, created_at, user }) => ({ sha: shaOf(id), commit: { message: body, committer: { date: created_at }, author: { name: "Somebody" } }, author: user }))
const about = (id, does, on, when, text = "") => ({ id, body: `ouro-claim ${does} ${shaOf(on)}${text && `\n${text}`}`, created_at: when, user: { login: "maintainer" } })
const gitApi = answer => connectGithub("maintainer", { login: "maintainer", spawn: () => ({ status: 0, stdout: "tok" }), fetchImpl: async (url, init) => answer(url, init) })
const isGraphql = url => url.endsWith("/graphql")
// A world whose claim commits come through the real reader. `commits` can change between polls.
async function gitWorld(issues, commits, comments = {}, drain = owner) {
  const w = await world(issues, { drain, comments })
  const api = await gitApi(url => isGraphql(url)
    ? Response.json({ data: { repository: Object.fromEntries(w.issues.map(({ number }) => [`i${number}`, commits[number] ? { history: asGraphql(commits[number]) } : null])) } })
    : url.includes("/git/matching-refs/ouro-claims/")
      ? w.unlisted ? Response.json({ message: "no" }, { status: w.unlisted, headers: w.unlistedHeaders }) : Response.json(Object.entries(commits).map(([number, list]) => ({ ref: `refs/ouro-claims/${number}`, object: { sha: shaOf((w.newest?.[number] ?? list.at(-1)).id) } })))
      : Response.json({}, { status: 500 }))
  w.api.keptClaims = api.keptClaims
  w.api.claimRefs = api.claimRefs
  // As GitHub does once a drain is running: only what changed is listed, and an issue can be read by itself.
  w.listChanges = () => {
    w.api.changedIssues = async (_, since) => ({ issues: w.issues.filter(item => item.updated_at >= since) })
    w.api.get = async route => route.includes("/pulls?state=closed") ? { body: [] } : ({ body: { state: "open", labels: [], ...w.issues.find(item => route.endsWith(`/${item.number}`)) } })
  }
  w.api.claimChecks = async (_, candidates) => new Map(candidates.map(item => [item.number, false]))
  return w
}
const claimedIssue = (when, extra = {}) => ({ ...issue(7, when), comments: 0, assignees: [{ login: "maintainer" }], ...extra })

const handingOut = (id, when) => ouroPrPost(id, "Claimed by peer: being handed to a worker, which has yet to say it has started.", "claim: peer", when)

async function peerWorld(notes, commits = {}, drain = owner) {
  const rows = Object.entries(notes).map(([number, comments]) => ({
    ...issue(Number(number), isoAt(0)), assignees: [{ login: "maintainer" }], state: "open", labels: [], comments: comments.length,
  }))
  const w = await gitWorld(rows, commits, notes, drain)
  w.listChanges()
  w.api.changedIssues = async () => ({ notModified: true })
  w.pulls = []
  w.pushes = new Map()
  w.reads = []
  const api = await gitApi((url, init) => {
    if (isGraphql(url)) {
      const { query, variables } = JSON.parse(init.body)
      if (query.includes("textEdits")) return Response.json({ data: { nodes: variables.ids.map(id => w.texts?.[id] ?? null) } })
      if (query.includes("userContentEdits(first: 100)")) {
        return Response.json({ data: { nodes: variables.ids.map(id => {
          const nodes = w.edits?.[id]
          return nodes ? { id, userContentEdits: { totalCount: nodes.length, nodes: nodes.toReversed() } } : null
        }) } })
      }
      const repository = {}
      for (const [, key] of query.matchAll(/ i(\d+): issue\(/gu)) {
        const row = rows.find(row => row.number === Number(key))
        const nodes = w.links?.[key] ?? []
        repository[`i${key}`] = { number: row.number, updatedAt: row.updated_at, state: "OPEN", closedByPullRequestsReferences: { totalCount: nodes.length, nodes } }
      }
      const data = { viewer: { login: owner.account }, repository }
      for (const [, alias, n] of query.matchAll(/ (q\d+): repository\([^)]+\) \{ issueOrPullRequest\(number: (\d+)/gu)) {
        data[alias] = { issueOrPullRequest: rows.some(row => row.number === Number(n)) ? { __typename: "Issue" } : { __typename: "PullRequest", state: "OPEN" } }
      }
      return Response.json({ data })
    }
    const { pathname, searchParams } = new URL(url)
    if (pathname === "/repos/acme/widgets") return Response.json({ default_branch: "main" })
    w.reads.push(pathname)
    if (pathname.endsWith("/pulls")) return Response.json(searchParams.get("state") === "closed" ? w.closed ?? [] : w.pulls)
    if (pathname.endsWith("/activity")) {
      const at = w.pushes.get(searchParams.get("ref"))
      return at ? Response.json(Array.isArray(at) ? at : [{ timestamp: at }]) : Response.json({}, { status: 503 })
    }
    return Response.json(rows.find(row => pathname.endsWith(`/issues/${row.number}`)))
  })
  Object.assign(w.api, { get: api.get, openPulls: api.openPulls, claimChecks: api.claimChecks, earlierTexts: api.earlierTexts, pullTexts: api.pullTexts })
  w.at = async minute => (await w.poll(NOW + minute * 60_000)).wakes.flatMap(wake => wake.events.map(event => [event.number, event.why]))
  return w
}

test("an unchanged peer handout returns at half an hour, once across a restart and a full listing", async t => {
  const w = await peerWorld({ 7: [handingOut(71, isoAt(0))] })
  w.issues[0].labels = ["drain: triaged"]
  assert.deepEqual(await w.at(0), [])
  assert.deepEqual(await w.at(29), [])
  assert.deepEqual(w.reads, [])
  w.refuse = "delivery refused"
  const [first] = (await w.poll(NOW + HOUR / 2)).wakes
  assert.equal(first?.events[0].why, "claim lapsed")
  assert.match(first.message, /#7 Issue 7 \(claim lapsed\)/u)
  assert.match(first.message, /gh ouro-pr claim <issue link> --as widget-drain/u)
  assert.doesNotMatch(first.message, /Carry on first|--renew/u)
  t.diagnostic(first.message)
  assert.equal((await w.poll(NOW + HOUR / 2 + 60_000)).wakes[0].id, first.id)
  assert.equal(w.calls.comments.length, 5, "each attempt checks the discussion again after reading activity")
  assert.deepEqual(await w.at(32), [])
  assert.deepEqual(await w.at(70), [])
  assert.deepEqual(await w.at(360), [])
  assert.deepEqual(w.state().history.map(event => event.why), ["claim lapsed"])
})

test("only a confirmed lapse offers a peer's saved notes, including on retry", async () => {
  const post = (id, when, extra = "") => ({
    ...claim(id, `${extra}Add the test.\nSaved copy: ${work}`, when, "peer"), created_at: when,
  })
  const first = claimPost(1, "peer", isoAt(-1))
  const git = about(2, "says", 1, isoAt(0), `${first.body}\nAdd the test.\nSaved copy: ${work}\n${DRAIN_STATUS_MARKER}`)
  const w = await peerWorld({
    7: [claim(70, `Ready for review: https://github.com/acme/widgets/commit/${shaOf(9)}`, isoAt(-1), "peer"), post(71, isoAt(0))],
    8: [],
    9: [post(91, isoAt(0), "Do not publish.\n")],
    10: [post(101, isoAt(0)), claimPost(102, "peer", isoAt(90))],
  }, { 8: [first, git] })
  w.issues[3].updated_at = isoAt(90)
  assert.deepEqual(await w.at(90), [])
  w.refuse = "retry"
  for (const minute of [121, 122]) {
    const [wake] = (await w.poll(NOW + minute * MINUTE)).wakes
    assert.deepEqual(wake.events.map(event => event.number).sort(), [7, 8])
    assert.ok(wake.message.includes("/issues/7#issuecomment-71"))
    assert.ok(wake.message.includes(`/commit/${shaOf(2)}`))
    assert.doesNotMatch(wake.message, /review the handoff|9999999999/u)
  }
  assert.deepEqual(await w.at(123), [])
})

test("a named drain finds a stranded peer in an old inventory and waits for a whole read before retrying", async () => {
  const w = await peerWorld({ 7: [handingOut(71, isoAt(0))] })
  await w.at(0)
  const saved = readDrainStates(w.paths.state)
  delete saved[owner.repo].seen[7].peer
  writeFileSync(w.paths.state, JSON.stringify(saved))
  w.refuse = "not delivered"
  const [first] = (await w.poll(NOW + HOUR / 2)).wakes
  const get = w.api.get
  w.api.get = async () => { throw new Error("not readable") }
  assert.deepEqual(await w.at(31), [])
  assert.equal(w.state().pending[0].waitForRead, true)
  w.api.get = get
  w.links = { 7: [null] }
  assert.deepEqual(await w.at(32), [])
  assert.equal(w.state().lastErrorCode, "drains_claim_unverified")
  w.links = {}
  assert.equal((await w.poll(NOW + 33 * 60_000)).wakes[0].id, first.id)
  assert.deepEqual(await w.at(34), [])
})

test("a peer's new handout after a previous worker lapsed uses its own clock; reassigning the issue protects the new holder", async () => {
  const w = await peerWorld({
    7: [claimPost(70, "peer", isoAt(-140)), handingOut(71, isoAt(0))],
    8: [handingOut(81, isoAt(0))],
    9: [handingOut(91, isoAt(0))],
    10: [handingOut(101, isoAt(-31)), handingOut(102, isoAt(0))],
  })
  w.issues[2].labels = ["hold"]
  w.events = async (_, n) => [{ event: "assigned", created_at: isoAt(n === 8 ? 20 : 0) }]
  assert.deepEqual(await w.at(29), [])
  assert.deepEqual(await w.at(30), [[7, "claim lapsed"], [10, "claim lapsed"]])
  assert.deepEqual(await w.at(180), [])
})

test("a replacement peer handout recognizes both claim assignments but not a person's reassignment", async () => {
  const notes = Object.fromEntries([7, 8, 9, 10, 11, 12].map(n => [n, [handingOut(n, isoAt(-31)), handingOut(n + 10, isoAt(0))]]))
  notes[11].push(claimPost(31, "peer", isoAt(14)))
  notes[12][1].body += "\nBranch: fix-12"
  const w = await peerWorld(notes)
  w.issues[4].updated_at = isoAt(14)
  w.pushes.set("refs/heads/fix-12", isoAt(14))
  w.events = async (_, n) => [{ event: "labeled" }, {
    event: "assigned", created_at: isoAt(({ 7: -31, 9: -11, 10: 0.5 })[n] ?? 0),
    assigner: { login: n === 10 ? "someone-else" : "maintainer" },
  }]
  assert.deepEqual(await w.at(15), [])
  assert.deepEqual(await w.at(30), [[7, "claim lapsed"], [8, "claim lapsed"]])
  assert.deepEqual(await w.at(134), [])
  assert.deepEqual(await w.at(135), [[11, "claim lapsed"], [12, "claim lapsed"]])
})

test("an assignment from before a peer's claim keeps the issue only while it stands and no earlier claim made it", async () => {
  const notes = Object.fromEntries([7, 8, 9, 10, 11, 12, 13, 14].map(n => [n, [claimPost(n * 10, "before", isoAt(-400)), handingOut(n * 10 + 1, isoAt(0))]]))
  Object.assign(notes[14][0], { user: { login: "another-member" }, author_association: "MEMBER" })
  const w = await peerWorld(notes)
  const me = { login: "maintainer" }
  const gave = (minute, assigner = me) => ({ event: "assigned", created_at: isoAt(minute), assigner, assignee: me })
  const took = (minute, assignee = me) => ({ event: "unassigned", created_at: isoAt(minute), assignee })
  w.events = async (_, n) => [...({
    7: [gave(-300), took(-200)],
    8: [gave(-400)],
    9: [gave(-300)],
    10: [gave(-400, { login: "someone-else" })],
    11: [gave(-300), took(-200, { login: "someone-else" })],
    12: [took(-350), gave(-300)],
    13: [took(-300), gave(-300)],
    14: [gave(-400)],
  })[n], gave(0)]
  assert.deepEqual(await w.at(30), [[7, "claim lapsed"], [8, "claim lapsed"]])
})

test("the merge keeper's push doesn't keep another worker's claim", async () => {
  const post = claimPost(71, "worker", isoAt(0))
  const note = { ...post, body: `Branch: \`worker/fix\`\n\n${post.body}` }
  for (const [pushes, offered] of [
    [[keeperPush(isoAt(110)), workerPush(isoAt(-10))], [[7, "claim lapsed"]]],
    [[keeperPush(isoAt(110)), workerPush(isoAt(60))], []],
    [[keeperPush(isoAt(110))], [[7, "claim lapsed"]]],
    [Array(100).fill(keeperPush(isoAt(110))), []],
    [[{ ...workerPush(isoAt(110)), activity_type: "branch_deletion" }, workerPush(isoAt(-10))], [[7, "claim lapsed"]]],
  ]) {
    const w = await peerWorld({ 7: [note] })
    w.pushes.set("refs/heads/worker/fix", pushes)
    w.pushes.set("refs/heads/worker", []) // no such branch
    assert.deepEqual(await w.at(121), offered)
  }
})

// Waits are judged by what they name from 18:00 on 3 January 2027. `hour` counts from midnight after that.
const waitHour = hour => new Date(Date.parse("2027-01-04T00:00:00Z") + hour * HOUR).toISOString().replace(".000", "")
const waitFor = (first, until, more = "") => `\n\n${first}\nLook again by: ${waitHour(until).slice(0, 16)}Z${more && `\n${more}`}`
async function waitWorld(texts, { things = {}, notes = [], renewals = [], when = waitHour } = {}) {
  const first = claimPost(1, "peer", when(0))
  const commits = [first, ...texts.map(([hour, text], i) => about(i + 2, "says", 1, when(hour), `${first.body}${text}`)),
    ...renewals.map((hour, i) => ({ ...claimPost(8 - i, "peer", when(hour)) }))].sort((a, b) => a.created_at < b.created_at ? -1 : 1)
  const w = await peerWorld({ 7: notes }, { 7: commits })
  w.issues[0].assignees = []
  // GitHub dates an issue no earlier than its newest comment, and Desk waits for the rest until it does.
  w.issues[0].updated_at = when(0)
  const { get } = w.api
  w.things = things
  w.api.get = async (route, ...rest) => {
    const key = Object.keys(w.things).find(key => route === `/repos/acme/widgets/${key}`)
    if (key) w.reads.push(route)
    return key ? { body: w.things[key] } : get(route, ...rest)
  }
  await w.poll(Date.parse(when(Math.max(0, ...texts.map(([hour]) => hour)) + 0.01)))
  w.offered = async hour => (await w.poll(Date.parse(when(hour)))).wakes.flatMap(wake => wake.events.filter(event => event.why === "claim lapsed" || event.lapsed).map(event => event.number))
  return w
}

test("a peer's real wait keeps its claim until its time, and a later time needs something new beside it", async () => {
  for (const real of ["a release: the first one with #12 in it", "a person: the owner, see the question", "a date: the week of ordinary use ends", "something outside GitHub: access to the host"]) {
    const line = `Waiting for ${real}`
    const until = await waitWorld([[1, waitFor(line, 10)]])
    assert.deepEqual(await until.offered(9), [], real)
    assert.deepEqual(await until.offered(9.99), [], `${real}, just before its time`)
    assert.deepEqual(await until.offered(10.02), [7], `${real}, a minute after it`)
    const moved = await waitWorld([[1, waitFor(line, 4)], [3, waitFor(line, 20)]])
    assert.deepEqual(await moved.offered(3.9), [], `${real}, moved: the earlier time stands`)
    assert.deepEqual(await moved.offered(4.02), [7], `${real}, moved with nothing new`)
    const looked = await waitWorld([[1, waitFor(line, 4)], [3, waitFor(line, 20, "Checked: it still isn't there.")]])
    assert.deepEqual(await looked.offered(19), [], `${real}, moved with what was checked`)
    const again = await waitWorld([[1, waitFor(line, 4, "Checked: no.")], [3, waitFor(line, 20, "Checked: no.")]])
    assert.deepEqual(await again.offered(4.02), [7], `${real}, moved with the same words`)
  }
})

test("a peer's wait for an issue, pull request or run counts only while that is open", async () => {
  for (const [line, key, open, over] of [
    ["Waiting for #12", "issues/12", { state: "open" }, { state: "closed", closed_at: waitHour(5) }],
    ["Waiting for [#12](https://github.com/acme/widgets/pull/12) to merge", "issues/12", { state: "open" }, { state: "closed", closed_at: waitHour(5) }],
    ["Waiting for https://github.com/acme/widgets/actions/runs/77/job/5", "actions/runs/77", { status: "in_progress" }, { status: "completed", updated_at: waitHour(5) }],
    ["Waiting for https://github.com/acme/widgets/actions/runs/77", "actions/runs/77", { status: "in_progress" }, { status: "completed", updated_at: waitHour(5) }],
  ]) {
    const w = await waitWorld([[1, waitFor(line, 20)]], { things: { [key]: open } })
    assert.deepEqual(await w.offered(4), [], line)
    w.things = { [key]: over }
    assert.deepEqual(await w.offered(6.9), [], `${line}, ended less than two hours ago`)
    assert.deepEqual(await w.offered(7.1), [7], `${line}, ended two hours ago`)
    for (const unread of [{}, { state: "closed", status: "completed" }]) {
      const dark = await waitWorld([[1, waitFor(line, 20)]], { things: { [key]: unread } })
      assert.deepEqual(await dark.offered(10), [], `${line}, can't be read`)
      assert.equal(dark.state().lastErrorCode, "drains_claim_unverified")
      dark.reads.length = 0
      assert.deepEqual(await dark.offered(10.1), [])
      assert.deepEqual(dark.reads, [], "it isn't asked for again on every poll")
      assert.deepEqual(await dark.offered(20.02), [], `${line}, can't be read, so it may have ended just before its time`)
      assert.deepEqual(await dark.offered(22.02), [7], `${line}, can't be read, and that is over too`)
    }
  }
})

test("a peer's wait for its own worker, for nothing named or for its own issue keeps nothing", async () => {
  for (const line of ["Waiting for the original author's integrated revision.", "Blocked: the queue replays the old commit.", "Waiting for a release", "Waiting for #7",
    "Waiting for https://github.com/acme/widgets/issues/12#issuecomment-5"]) {
    const w = await waitWorld([[1, waitFor(line, 20)]], { things: { "issues/12": { state: "open" } } })
    assert.deepEqual(await w.offered(1.9), [], line)
    assert.deepEqual(await w.offered(2.1), [7], line)
  }
  const told = await waitWorld([[1, waitFor("Waiting for the author.", 20)]])
  const [wake] = (await told.poll(Date.parse(waitHour(2.1)))).wakes
  assert.match(wake.message, /#7 Issue 7 \(claim lapsed\)/u)
  assert.doesNotMatch(wake.message, /Not offered/u)
  const bare = await waitWorld([[1, "\n\nWaiting for the author."]])
  assert.deepEqual(await bare.offered(2.1), [7], "with no time")
  const renewed = await waitWorld([[1, waitFor("Waiting for the author.", 20)]], { renewals: [1.5] })
  assert.deepEqual(await renewed.offered(3.4), [], "a renewal keeps the claim whatever its wait says")
  assert.deepEqual(await renewed.offered(3.6), [7])
})

test("a peer's wait made earlier counts only that long, and one that never counted holds nothing against a real one", async () => {
  const line = "Waiting for a date: x"
  const back = await waitWorld([[0.5, waitFor(line, 20)], [1, waitFor(line, 4)], [1.5, waitFor(line, 20)]])
  assert.deepEqual(await back.offered(3.9), [])
  assert.deepEqual(await back.offered(4.02), [7])
  for (const on of ["Waiting on a date: x", "Waiting on #12", "Waiting for #12 to merge, because this needs its change", "Waiting for a person: a reader, because nobody else has read it"]) {
    const w = await waitWorld([[1, waitFor(on, 20)]], { things: { "issues/12": { state: "open" } } })
    assert.deepEqual(await w.offered(19), [], on)
  }
  const worker = await waitWorld([[1, waitFor("Waiting on the author.", 20)]])
  assert.deepEqual(await worker.offered(2.1), [7])
  const own = await waitWorld([[0.5, waitFor("Waiting for #7", 4)], [1, waitFor(line, 20)]])
  assert.deepEqual(await own.offered(19), [])
})

test("a refused read of what a peer waits for keeps its claim, and isn't tried again on every poll", async () => {
  for (const status of [404, 502]) {
    const w = await waitWorld([[1, waitFor("Waiting for #12", 20)]], { things: { "issues/12": {} } })
    const { get } = w.api
    let asked = 0
    w.api.get = async (route, ...rest) => {
      if (!route.endsWith("/issues/12")) return get(route, ...rest)
      asked++
      throw Object.assign(new Error("refused"), { code: "drains_github_refused", status })
    }
    assert.deepEqual(await w.offered(10), [])
    assert.deepEqual(await w.offered(10.2), [])
    assert.equal(asked, 1, `HTTP ${status}`)
    assert.deepEqual(await w.offered(11.1), [])
    assert.equal(asked, 2)
  }
})

test("a wait or a hold in a claim still holds the issue once the claim is released", async () => {
  for (const more of ["", "Hold: h7:build", "Paused by the owner.", "Local review only. Do not publish."]) for (const line of ["Waiting for a person: the owner has to choose", "Waiting for a date: x"]) {
    const first = claimPost(1, "peer", waitHour(0))
    const w = await peerWorld({ 7: [] }, { 7: [first, about(2, "says", 1, waitHour(1), `${first.body}${waitFor(line, 20, more)}`), releasePost(3, "peer", waitHour(2))] })
    Object.assign(w.issues[0], { assignees: [], updated_at: waitHour(2) })
    await w.poll(Date.parse(waitHour(3)))
    assert.equal(Boolean(w.state().seen[7].released), true)
    assert.equal(w.state().seen[7].releaseHeld, true, `${line} ${more}`)
  }
})

test("a claim's text says when its wait ends, for `work` too", async () => {
  const { waitEnds } = await import("../../../../../plugins/desk/mcp/src/runtime/issue-claims.js")
  const ends = (line, at = waitHour(0)) => waitEnds(waitFor(line, 20), at)
  assert.equal(ends("Waiting for a date: x"), Date.parse(waitHour(20)))
  assert.equal(ends("Waiting on #12"), Date.parse(waitHour(20)))
  assert.equal(ends("Waiting for the author."), 0)
  assert.equal(ends("Waiting for the author.", "2027-01-01T00:00:00Z"), Date.parse(waitHour(22)))
  assert.equal(waitEnds("Building this now.", "2027-01-01T00:00:00Z"), 0)
})

// Another worker's claim in a comment, made at midnight and then given these texts, with GitHub's record of them.
async function editedWorld(texts, { things = {}, pushes, edits = list => list } = {}) {
  const first = claimPost(71, "peer", waitHour(0))
  const list = [[0, ""], ...texts].map(([hour, text]) => ({ diff: `${first.body}${text}`, editedAt: waitHour(hour) }))
  const w = await peerWorld({ 7: [{ ...first, node_id: "C_71", body: list.at(-1).diff, updated_at: list.at(-1).editedAt }] })
  Object.assign(w.issues[0], { assignees: [], updated_at: list.at(-1).editedAt })
  w.edits = { C_71: edits(list) }
  if (pushes) {
    w.pulls = [{ number: 43, state: "open", body: "Fixes #7", head: { ref: "one", repo: { full_name: "acme/widgets" } } }]
    w.pushes.set("refs/heads/one", pushes)
  }
  const { get } = w.api
  w.api.get = async (route, ...rest) => {
    const key = Object.keys(things).find(key => route === `/repos/acme/widgets/${key}`)
    return key ? { body: things[key] } : get(route, ...rest)
  }
  await w.poll(Date.parse(list.at(-1).editedAt) + 60_000)
  w.lapsed = async hour => {
    await w.poll(Date.parse(waitHour(hour)))
    return w.sent.some(([, message]) => message.includes("claim lapsed"))
  }
  return w
}

test("a claim that has run out stays so, whatever its thing, its words or GitHub's record say later", async () => {
  const closed = { "issues/12": { state: "closed", closed_at: waitHour(3) } }
  const later = [10, waitFor("Waiting for a date: x", 50, "Checked: not yet.")]
  assert.equal(await (await editedWorld([[1, waitFor("Waiting for #12", 30)], later], { things: closed })).lapsed(11), true, "what it named ended long before the next wait")
  const git = await waitWorld([[1, waitFor("Waiting for #12", 30)], later], { things: closed })
  await git.offered(11)
  assert.ok(git.sent.some(([, message]) => message.includes("claim lapsed")), "the same in git")
  const push = [workerPush(waitHour(19))]
  assert.equal(await (await editedWorld([[1, waitFor("Waiting for #12", 20)]], { things: closed, pushes: push })).lapsed(20.5), true, "a push after that, once its time is over too")
  assert.equal(await (await editedWorld([[1, waitFor("Waiting for #12", 20)]], { things: { "issues/12": { state: "open" } }, pushes: push })).lapsed(20.5), false, "but it counts when the thing was still open")
  assert.equal(await (await editedWorld([[0.5, waitFor("Waiting for a date: x", 4)], [1.5, waitFor("Waiting for a date: x", 20)]])).lapsed(5), true, "a time moved within two hours needs something new too")
  assert.equal(await (await editedWorld([[7, "\n\nI'm working on this."]])).lapsed(7.5), true, "its worker's words")
  assert.equal(await (await editedWorld([[1.5, "\n\nI'm working on this."]])).lapsed(3), false, "but they count while it stands")
})

test("what a worker said, and pushes to a pull request that has closed since, count as they came", async () => {
  const words = "\n\nI'm building this."
  assert.equal(await (await editedWorld([[1.5, words], [3, `${words}\nHalf of it is done.`]])).lapsed(3.1), false, "said at 1.5, and again while that counted")
  assert.equal(await (await editedWorld([[1.5, words], [3, `${words}\nHalf of it is done.`]])).lapsed(5.1), true)
  const pull = (number, ref, more = {}) => ({ number, state: "open", body: "Part of #7", head: { ref, repo: { full_name: "acme/widgets" } }, ...more })
  for (const [closed, late] of [[[pull(41, "a", { closed_at: waitHour(3), updated_at: waitHour(3) })], false], [[], true], [[pull(41, "a", { body: "Part of #8", closed_at: waitHour(3), updated_at: waitHour(3) })], true]]) {
    const w = await editedWorld([])
    w.pulls = [pull(42, "b")]
    w.closed = closed
    w.pushes.set("refs/heads/a", [workerPush(waitHour(1.5))])
    w.pushes.set("refs/heads/b", [workerPush(waitHour(3.2))])
    assert.equal(await w.lapsed(3.3), late)
  }
  const many = await editedWorld([])
  many.pulls = [pull(42, "b")]
  many.closed = Array(100).fill(pull(9, "x", { body: "", closed_at: waitHour(1.8), updated_at: waitHour(1.8) }))
  many.pushes.set("refs/heads/b", [workerPush(waitHour(3.2))])
  assert.equal(await many.lapsed(3.3), false, "a full page of closed ones may leave out the one that kept it")
  assert.equal(await many.lapsed(5.3), true)
})

test("nothing that kept a claim is missed because it has closed, moved or been reworded since", async () => {
  const pull = (number, ref, more = {}) => ({ number, state: "open", body: "Part of #7", head: { ref, repo: { full_name: "acme/widgets" } }, ...more })
  const shut = (at, more = {}) => pull(41, "a", { state: "closed", closed_at: waitHour(at), updated_at: waitHour(at), ...more })
  const at = (w, ref, ...hours) => w.pushes.set(`refs/heads/${ref}`, hours.map(hour => workerPush(waitHour(hour))))
  const alone = await editedWorld([])
  alone.closed = [shut(1.9)]
  at(alone, "a", 1.8)
  assert.equal(await alone.lapsed(2.1), false, "the only push was to one that has closed")
  assert.equal(await alone.lapsed(3.9), true)
  const after = await editedWorld([])
  after.closed = [shut(1.9)]
  at(after, "a", 3.8, 1.8)
  assert.equal(await after.lapsed(3.9), true, "a push to its branch after it closed is somebody else's")
  const fork = await editedWorld([])
  fork.closed = [shut(1.9, { head: { ref: "a", repo: null } })]
  assert.equal(await fork.lapsed(3), false, "nobody can read a deleted fork's pushes, which may have come until it closed")
  assert.equal(await fork.lapsed(4), true)
  const moved = await editedWorld([[1, "\n\nBranch: `one`"], [2.5, "\n\nBranch: `two`"]])
  at(moved, "one", 1.5)
  at(moved, "two", 3.2)
  assert.equal(await moved.lapsed(3.6), false, "its first branch kept it until its second")
  const first = claimPost(71, "peer", waitHour(0))
  const note = { ...first, id: 72, node_id: "C_72", body: "Halfway.", created_at: waitHour(1.5), updated_at: waitHour(1.8) }
  const reworded = await peerWorld({ 7: [first, note] })
  Object.assign(reworded.issues[0], { assignees: [], updated_at: waitHour(1.8) })
  reworded.edits = { C_72: [{ diff: "I'm building this.", editedAt: waitHour(1.5) }, { diff: "Halfway.", editedAt: waitHour(1.8) }] }
  await reworded.poll(Date.parse(waitHour(1.9)))
  await reworded.poll(Date.parse(waitHour(3)))
  assert.ok(!reworded.sent.some(([, message]) => message.includes("claim lapsed")), "words that were edited away counted when they were said")
  await reworded.poll(Date.parse(waitHour(3.6)))
  assert.ok(reworded.sent.some(([, message]) => message.includes("claim lapsed")))
})

test("a branch linked in any trusted comment since the claim counts, but the default branch doesn't", async () => {
  const linked = async (link, { role = "MEMBER", ref = "lane/a", when = 1 } = {}) => {
    const note = { ...statusComment(72, waitHour(when)), created_at: waitHour(when), author_association: role, user: { login: role === "MEMBER" ? "maintainer" : "stranger" }, body: `Its branch: https://github.com/${link}` }
    const w = await peerWorld({ 7: [claimPost(71, "peer", waitHour(0)), note] })
    Object.assign(w.issues[0], { assignees: [], updated_at: waitHour(when) })
    const { get } = w.api
    w.api.get = async (route, ...rest) => route === "/repos/acme/widgets" ? { body: { default_branch: "main" } } : route.includes("/activity") ? { body: route.includes(encodeURIComponent(`refs/heads/${ref}`) + "&") ? [workerPush(waitHour(1.5))] : [] } : get(route, ...rest)
    await w.poll(Date.parse(waitHour(1.6)))
    await w.poll(Date.parse(waitHour(3)))
    return w.sent.some(([, message]) => message.includes("claim lapsed"))
  }
  assert.equal(await linked("acme/widgets/tree/lane/a"), false)
  assert.equal(await linked("acme/widgets/tree/lane/a/docs"), false, "a folder on it")
  for (const after of [".", ",", "**", "), which is ready"]) assert.equal(await linked(`acme/widgets/tree/lane/a${after}`), false, `with ${after} after it`)
  assert.equal(await linked("acme/widgets/tree/main", { ref: "main" }), true)
  assert.equal(await linked("acme/other/tree/lane/a"), true, "another repository's")
  assert.equal(await linked("acme/widgets/tree/lane/a", { role: "NONE" }), true, "a stranger's comment")
})

test("a pull request counts until its description stopped naming the issue, or the claim named another", async () => {
  const pushed = [workerPush(waitHour(1.5))]
  const rewritten = async (was, stopped, updated = 3) => {
    const w = await editedWorld([])
    w.timeline = async () => [{ event: "labeled" }, { event: "cross-referenced", source: { issue: { node_id: "PR_9", pull_request: {}, updated_at: waitHour(updated), repository: { full_name: "acme/widgets" } } } }]
    w.texts = { PR_9: { id: "PR_9", number: 9, body: "Something else", closedAt: null, headRefName: "nine", headRepository: { nameWithOwner: "acme/widgets" }, textEdits: { totalCount: 2, nodes: [{ diff: "Something else", editedAt: waitHour(stopped) }, { diff: was, editedAt: waitHour(0) }] } } }
    w.pushes.set("refs/heads/nine", pushed)
    return w
  }
  const named = await rewritten("Part of #7", 1.6)
  assert.equal(await named.lapsed(3.4), false)
  assert.equal(await named.lapsed(3.6), true)
  assert.equal(await (await rewritten("Part of #7", 1.4)).lapsed(3.4), true, "pushed to only after it stopped")
  const unread = await rewritten("Part of #8", 1.6)
  unread.texts = {}
  assert.equal(await unread.lapsed(3.4), false, "its texts can't be read, so it may have named the issue until it last changed")
  assert.equal(await unread.lapsed(5.1), true)
  const fork = await rewritten("Part of #7", 1.6)
  fork.texts.PR_9.headRepository = null
  assert.equal(await fork.lapsed(3.4), false, "a deleted fork's pushes may have come until it stopped naming the issue")
  assert.equal(await fork.lapsed(3.7), true)
  const many = await rewritten("Part of #8", 1.6)
  many.texts.PR_9.textEdits.totalCount = 120
  assert.equal(await many.lapsed(3.4), false, "one of the texts left out may have named it")
  for (const [what, change] of [["without the edits", pull => { delete pull.textEdits }], ["without the words of one", pull => { pull.textEdits.nodes[1].diff = null }]]) {
    const short = await rewritten("Part of #8", 1.6)
    change(short.texts.PR_9)
    assert.equal(await short.lapsed(3.4), false, what)
    assert.equal(await short.lapsed(5.1), true, what)
  }
  assert.equal(await (await rewritten("Part of #8", 1.6)).lapsed(3.4), true, "never named it")
  assert.equal(await (await rewritten("Part of #7", 1.6, -1)).lapsed(3.4), true, "not touched since the claim")
  for (const [pull, lapsed] of [[{ state: "open" }, false], [{ state: "closed", closed_at: waitHour(1.6) }, false], [{ state: "closed", closed_at: waitHour(1.4) }, true], [{ state: "closed", closed_at: waitHour(-1) }, true]]) {
    const w = await editedWorld([[0.1, "\n\nPull request: #43"], [1.7, "\n\nHalfway."]])
    w.pull = async (_, number) => number === 43 ? { number, head: { ref: "one", repo: { full_name: "acme/widgets" } }, ...pull } : {}
    w.pushes.set("refs/heads/one", pushed)
    assert.equal(await w.lapsed(3.4), lapsed, JSON.stringify(pull))
    const git = await waitWorld([[0.1, "\n\nPull request: #43"], [1.7, "\n\nHalfway."]])
    git.pull = w.pull
    git.pushes = w.pushes
    await git.offered(3.4)
    assert.equal(git.sent.some(([, message]) => message.includes("claim lapsed")), lapsed, `in git: ${JSON.stringify(pull)}`)
  }
})

test("a wait from before the rule keeps its terms when something else in the claim changes", async () => {
  const start = hour => new Date(Date.parse("2027-01-03T09:00:00Z") + hour * HOUR).toISOString().replace(".000", "")
  const old = "\n\nWaiting for the author.\nLook again by: 2027-01-04T12:00Z"
  const due = async (texts, hour) => {
    const w = await waitWorld(texts, { when: start })
    await w.offered(hour)
    return w.sent.some(([, message]) => message.includes("claim lapsed"))
  }
  assert.equal(await due([[1, old], [10, `${old}\nCI is green.`]], 28.9), false, "until two hours after its time")
  assert.equal(await due([[1, old], [10, `${old}\nCI is green.`]], 29.1), true)
  assert.equal(await due([[1, old], [10, old.replace("04T12", "05T12")]], 27.5), false, "a new time leaves the old one its two hours")
  assert.equal(await due([[1, old], [10, old.replace("04T12", "05T12")]], 29.1), true)
  assert.equal(await due([[1, old], [10, old.replace("the author", "the owner")]], 28.9), false, "so do new words")
  assert.equal(await due([[1, old], [10, old.replace("04T12", "04T01")]], 18.1), true, "a sooner one ends sooner")
  assert.equal(await due([[1, old], [10, old.replace("04T12", "05T12")], [11, "\n\nCI is green."]], 13.1), true, "until it's taken out")
  assert.equal(await due([[1, `${old}\nLook again by: tomorrow`]], 60), false, "a second time nobody can read holds as it did")
  assert.equal(await due([[1, "\n\nWaiting for the owner."], [10, "\n\nWaiting for the owner.\nCI is green."]], 60), false, "one that gave no time holds as it did")
  assert.equal(await due([[1, "\n\nWaiting for the owner."], [10, "\n\nCI is green."]], 13), true, "until it's taken away")
  assert.equal(await due([[1, "\n\nLook again by: tomorrow"], [10, "\n\nLook again by: tomorrow\nCI is green."]], 60), false, "so does a time nobody can read")
  assert.equal(await due([[1, "\n\nLook again by: tomorrow"], [10, "\n\nCI is green."]], 13), true)
  assert.equal(await due([[5, old]], 28.9), false, "also when the claim had run out by then")
  assert.equal(await due([[5, old]], 29.1), true)
})

test("a time written with a space keeps a claim as one with a T does", async () => {
  for (const [time, lapsed] of [["T20:00Z", false], [" 20:00Z", false], [" 20:00 UTC", false], [" at eight", true]]) {
    const w = await waitWorld([[1, `\n\nWaiting for a date: x\nLook again by: ${waitHour(20).slice(0, 10)}${time === " at eight" ? time : time.replace("20:00", waitHour(20).slice(11, 16))}`]])
    await w.offered(12)
    assert.equal(w.sent.some(([, message]) => message.includes("claim lapsed")), lapsed, time)
  }
})

test("what a worker said before an edit nobody can read may have kept its claim for two hours", async () => {
  const w = await editedWorld([[1.8, "\n\nHalfway."]], { edits: () => undefined })
  assert.equal(await w.lapsed(3.7), false)
  assert.equal(await w.lapsed(3.9), true)
})

test("a later Checked line doesn't make an earlier time count, which would lift the claim up by itself", async () => {
  const line = "Waiting for a date: x"
  const post = (id, hours) => {
    const first = claimPost(id, "peer", waitHour(hours[0][0]))
    const edits = hours.map(([hour, text]) => ({ diff: `${first.body}${text}`, editedAt: waitHour(hour) }))
    return { edits, note: { ...first, node_id: `C_${id}`, body: edits.at(-1).diff, updated_at: edits.at(-1).editedAt } }
  }
  const claim = post(71, [[0, ""], [1, waitFor(line, 3)], [1.9, waitFor(line, 7)]])
  const renewal = post(72, [[2, ""], [6, waitFor(line, 10, "Checked: not yet.")]])
  const w = await peerWorld({ 7: [claim.note, renewal.note] })
  Object.assign(w.issues[0], { assignees: [], updated_at: waitHour(6) })
  w.edits = { C_71: claim.edits, C_72: renewal.edits }
  await w.poll(Date.parse(waitHour(6.1)))
  await w.poll(Date.parse(waitHour(7.5)))
  assert.ok(w.sent.some(([, message]) => message.includes("claim lapsed")))
})

test("a branch linked in an ordinary comment still counts once the link is edited away", async () => {
  for (const [ref, lapsed] of [["old", false], ["else", true]]) {
    const first = claimPost(71, "peer", waitHour(0))
    const note = { ...first, id: 72, node_id: "C_72", body: "Halfway.", created_at: waitHour(0.5), updated_at: waitHour(2) }
    const w = await peerWorld({ 7: [first, note] })
    Object.assign(w.issues[0], { assignees: [], updated_at: waitHour(2) })
    w.edits = { C_72: [{ diff: `Its branch: https://github.com/acme/widgets/tree/${ref}`, editedAt: waitHour(0.5) }, { diff: "Halfway.", editedAt: waitHour(2) }] }
    const { get } = w.api
    w.api.get = async (route, ...rest) => route === "/repos/acme/widgets" ? { body: { default_branch: "main" } } : route.includes("/activity") ? { body: route.includes("heads%2Fold&") ? [workerPush(waitHour(110 / 60))] : [] } : get(route, ...rest)
    await w.poll(Date.parse(waitHour(2.01)))
    await w.poll(Date.parse(waitHour(140 / 60)))
    assert.equal(w.sent.some(([, message]) => message.includes("claim lapsed")), lapsed, ref)
    await w.poll(Date.parse(waitHour(231 / 60)))
    assert.ok(w.sent.some(([, message]) => message.includes("claim lapsed")))
  }
})

test("an issue a claim names, and a branch nobody can read any more, keep nothing for good", async () => {
  const named = await editedWorld([[1, "\n\nPull request: #43 for #7"]])
  named.pulls = [{ number: 43, state: "open", body: "", head: { ref: "one", repo: { full_name: "acme/widgets" } } }]
  named.pushes.set("refs/heads/one", [workerPush(waitHour(-1))])
  assert.equal(await named.lapsed(2.1), true, "#7 is the issue itself")
  const gone = await editedWorld([[1, "\n\nBranch: https://github.com/acme/gone/tree/fix"], [1.5, "\n\nBranch: `two`"]])
  gone.pushes.set("refs/heads/two", [workerPush(waitHour(1.6))])
  const { get } = gone.api
  gone.api.get = async (route, ...rest) => {
    if (route.includes("/acme/gone/")) throw Object.assign(new Error("GitHub answered HTTP 404"), { status: 404 })
    return get(route, ...rest)
  }
  assert.equal(await gone.lapsed(3.5), false)
  assert.equal(await gone.lapsed(3.7), true)
})

test("a branch the claim still names in a repository nobody here can read leaves it unknown, and a default branch elsewhere keeps nothing", async () => {
  const world = async (where, answer) => {
    const w = await editedWorld([[1, `\n\nBranch: https://github.com/acme/${where}`]])
    const { get } = w.api
    w.api.get = async (route, ...rest) => route.includes("/repos/acme/other") || route.includes("/repos/acme/private") ? answer(route) : get(route, ...rest)
    return w
  }
  const shut = await world("private/tree/fix", () => { throw Object.assign(new Error("GitHub answered HTTP 404"), { status: 404 }) })
  assert.equal(await shut.lapsed(3.1), false)
  assert.equal(await shut.lapsed(6), false)
  for (const [name, lapsed] of [["main", true], ["trunk", false]]) {
    const w = await world("other/tree/main/tools", route => ({ body: route.includes("/activity") ? route.includes("heads%2Fmain&") ? [workerPush(waitHour(1.9))] : [] : { default_branch: name } }))
    assert.equal(await w.lapsed(3.5), lapsed, name)
  }
})

test("a wait that names one thing counts in the other words people use", async () => {
  for (const line of ["Blocked by #12", "Blocked: #12", "Waiting for PR #12", "Waiting for issue #12", "Waiting for: #12", "- Waiting for #12", "Waiting for #12's merge", "Waiting for <https://github.com/acme/widgets/issues/12>",
    "Waiting for https://github.com/acme/widgets/pull/12/files", "Waiting for https://github.com/acme/widgets/pull/12/changes", "Waiting for [acme/widgets#12](https://github.com/acme/widgets/pull/12/checks)", "Blocked: see below.\nWaiting for #12"]) {
    const w = await waitWorld([[1, waitFor(line, 20)]], { things: { "issues/12": { state: "open" } } })
    assert.deepEqual(await w.offered(6), [], line)
  }
})

test("what a claim waits for can end early, and its worker then has two hours", async () => {
  for (const [ended, hour, free] of [[5, 6.9, []], [5, 7.1, [7]], [0.5, 2.6, [7]], [7.9, 9.8, []], [8.5, 8.1, [7]]]) {
    const w = await waitWorld([[1, waitFor("Waiting for #12", 8)]], { things: { "issues/12": { state: "closed", closed_at: waitHour(ended) } } })
    assert.deepEqual(await w.offered(hour), free, `ended at ${ended}, asked at ${hour}`)
  }
})

test("a later wait for something else needs a new Checked line too", async () => {
  const things = { "issues/12": { state: "open" }, "issues/13": { state: "open" } }
  const plain = await waitWorld([[1, waitFor("Waiting for #12", 3)], [2, waitFor("Waiting for #13", 9)]], { things })
  assert.deepEqual(await plain.offered(3.1), [7])
  const checked = await waitWorld([[1, waitFor("Waiting for #12", 3)], [2, waitFor("Waiting for #13", 9, "Checked: #12 is in, and #13 is open.")]], { things })
  assert.deepEqual(await checked.offered(8.9), [])
  assert.deepEqual(await checked.offered(9.1), [7])
})

test("a link to a part of a run names the run", async () => {
  for (const [part, at] of [["actions/runs/77?pr=5", "actions/runs/77"], ["actions/runs/77/job/5?pr=5", "actions/runs/77"], ["actions/runs/77#summary", "actions/runs/77"]]) {
    const w = await waitWorld([[1, waitFor(`Waiting for https://github.com/acme/widgets/${part}`, 20)]])
    const { get } = w.api
    const asked = []
    w.api.get = async (route, ...rest) => {
      if (!route.endsWith(at)) return get(route, ...rest)
      asked.push(route)
      return { body: { status: "in_progress" } }
    }
    await w.offered(6)
    assert.ok(!w.sent.some(([, message]) => message.includes("claim lapsed")), part)
    assert.ok(asked.length, part)
  }
})

test("an old wait that gave no time held until it got one", async () => {
  const before = hour => new Date(Date.parse("2027-01-02T09:00:00Z") + hour * HOUR).toISOString().replace(".000", "")
  const w = await waitWorld([[1, "\n\nWaiting for the owner."], [20, "\n\nWaiting for the owner.\nLook again by: 2027-01-04T10:00Z"]], { when: before })
  await w.offered(30)
  assert.ok(!w.sent.some(([, message]) => message.includes("claim lapsed")))
  await w.offered(51.1)
  assert.ok(w.sent.some(([, message]) => message.includes("claim lapsed")))
})

test("a wait written after a claim ran out counts once the same worker claims again", async () => {
  const w = await waitWorld([[5, waitFor("Waiting for a date: x", 20)]], { renewals: [6] })
  await w.offered(12)
  assert.ok(!w.sent.some(([, message]) => message.includes("claim lapsed")))
})

test("a claim whose earlier texts may be missing is never offered while they could matter, and is offered after", async () => {
  const full = list => [...list.slice(0, 1), ...Array.from({ length: 98 }, () => list[1]), list.at(-1)]
  for (const edits of [full, () => undefined, list => list.map(edit => ({ ...edit, diff: null }))]) {
    const w = await editedWorld([[1, waitFor("Waiting for a date: x", 9)], [7, waitFor("Waiting for a date: x", 9)]], { edits })
    assert.equal(await w.lapsed(8.1), false)
    assert.equal(w.state().lastErrorCode, "drains_claim_unverified")
    w.reads.length = 0
    assert.equal(await w.lapsed(8.2), false)
    assert.deepEqual(w.reads, [], "it isn't asked for again on every poll")
    assert.equal(await w.lapsed(9.1), true)
  }
})

test("a full page of the merge keeper's pushes hides older ones only while those could matter", async () => {
  const w = await editedWorld([[1, "\n\nBranch: `one`"]], { pushes: Array(100).fill(keeperPush(waitHour(3))) })
  assert.equal(await w.lapsed(4), false)
  assert.equal(await w.lapsed(5.1), true)
})

test("no edit brings a peer's claim back once it has run out, in git or in a comment", async () => {
  const line = "Waiting for a date: x"
  const checked = until => waitFor(line, until, "Checked: not yet.")
  for (const [texts, offered, why] of [
    [[[1, waitFor(line, 4)], [7, waitFor(line, 20)]], [7], "a new time"],
    [[[1, waitFor(line, 4)], [7, checked(20)]], [7], "a new time and something new beside it"],
    [[[7, waitFor(line, 20)]], [7], "a first wait"],
    [[[1, waitFor(line, 8)], [7, checked(20)]], [], "moved while it still stood"],
  ]) {
    const git = await waitWorld(texts)
    await git.offered(9)
    assert.equal(git.sent.some(([, message]) => message.includes("claim lapsed")), offered.length > 0, `${why}, in git`)
    const first = claimPost(71, "peer", waitHour(0))
    const edits = [[0, ""], ...texts].map(([hour, text]) => ({ diff: `${first.body}${text}`, editedAt: waitHour(hour) }))
    const note = { ...first, node_id: "C_71", body: edits.at(-1).diff, updated_at: edits.at(-1).editedAt }
    for (const known of [true, false]) {
      const w = await peerWorld({ 7: [note] })
      w.issues[0].assignees = []
      w.issues[0].updated_at = note.updated_at
      w.edits = known ? { C_71: edits } : {}
      await w.poll(Date.parse(waitHour(7.1)))
      await w.poll(Date.parse(waitHour(9)))
      assert.equal(w.sent.some(([, message]) => message.includes("claim lapsed")), known && offered.length > 0, `${why}, in a comment${known ? "" : " whose earlier texts GitHub doesn't give"}`)
    }
  }
})

test("a peer's wait that is taken out stops counting at once", async () => {
  const commits = [claimPost(1, "peer", waitHour(0)), about(2, "says", 1, waitHour(1), `${claimPost(1, "peer", waitHour(0)).body}${waitFor("Waiting for a date: x", 20)}`)]
  const w = await peerWorld({ 7: [] }, { 7: commits })
  w.issues[0].assignees = []
  const offered = async hour => (await w.poll(Date.parse(waitHour(hour)))).wakes.flatMap(wake => wake.events.map(event => event.number))
  await offered(1.1)
  assert.deepEqual(await offered(3), [])
  commits.push(about(3, "says", 1, waitHour(4), claimPost(1, "peer", waitHour(0)).body))
  await offered(4.1)
  assert.deepEqual([...await offered(4.2), ...w.state().history.filter(event => event.lapsed || event.why === "claim lapsed").map(event => event.number)].includes(7), true)
})

test("a hold, a stop or a time that isn't in the peer's claim still keeps the issue, and so does a wait from before the rule", async () => {
  const line = "Waiting for the author."
  const note = (id, body) => ({ id, body, created_at: waitHour(0), updated_at: waitHour(0), user: { login: "maintainer" }, author_association: "MEMBER" })
  for (const [why, texts, options] of [
    ["a hold", [[1, waitFor(line, 20, "Hold: h7:build")]]],
    ["a local review", [[1, waitFor(line, 20, "Local review only. Do not publish.")]]],
    ["a stop in the claim", [[1, waitFor(line, 20, "Stop work on this.")]]],
    ["a hold further down", [[1, waitFor(line, 20, "Checked: no.\nHold: h7:build")]]],
    ["a stop", [[1, waitFor(line, 20)]], { notes: [note(91, "Stop work on this.")] }],
    ["another person's time", [[1, waitFor(line, 20)]], { notes: [{ ...note(91, `Ask the owner.\nLook again by: ${waitHour(20).slice(0, 16)}Z`), user: { login: "somebody" } }] }],
    ["another note's time", [[1, waitFor(line, 20)]], { notes: [note(91, `Ask the owner.\nLook again by: ${waitHour(20).slice(0, 16)}Z`)] }],
    ["another note's wait", [[1, waitFor(line, 20)]], { notes: [note(91, "Waiting for the owner.")] }],
  ]) {
    const w = await waitWorld(texts, options)
    assert.deepEqual(await w.offered(10), [], why)
    assert.equal(w.state().lastErrorCode, undefined, `${why}: the issue was read`)
    assert.equal(w.state().seen[7].claimed, true, `${why}: and so was its claim`)
  }
  const before = hour => new Date(Date.parse("2027-01-03T00:00:00Z") + hour * HOUR).toISOString().replace(".000", "")
  const lost = { ...claimPost(91, "earlier", waitHour(-5)), author_association: "MEMBER" }
  lost.body = `Waiting for #12\nLook again by: ${waitHour(20).slice(0, 16)}Z\n\n${lost.body}`
  const after = await waitWorld([], { notes: [lost], things: { "issues/12": { state: "open" } } })
  assert.deepEqual(await after.offered(1.9), [])
  assert.deepEqual(await after.offered(2.1), [7], "a wait of somebody who lost the issue keeps nothing")
  const old = await waitWorld([[1, `\n\n${line}\nLook again by: 2027-01-03T20:00Z`]], { when: before })
  assert.deepEqual(await old.offered(19), [])
  const passed = await waitWorld([[1, `\n\n${line}\nLook again by: 2027-01-03T10:00Z`]], { when: before })
  assert.deepEqual(await passed.offered(11.9), [], "its time and two hours more, as it had")
  assert.deepEqual(await passed.offered(12.1), [7], "but not for good")
  const bare = await waitWorld([[1, "\n\nLook again by: 2027-01-03T10:00Z"]], { when: before })
  assert.deepEqual(await bare.offered(11.9), [], "a time with no wait line")
  assert.deepEqual(await bare.offered(12.1), [7], "ends like any other")
  const timeless = await waitWorld([[1, `\n\n${line}`]], { when: before })
  assert.deepEqual(await timeless.offered(15), [], "one that gave no time holds as it did")
})

test("an issue kept out for an assignment is judged again at the next inventory", async () => {
  const w = await peerWorld({ 7: [claimPost(70, "before", isoAt(-400)), handingOut(71, isoAt(0))] })
  w.events = async () => [{ event: "assigned", created_at: isoAt(5), assigner: { login: "maintainer" } }]
  assert.deepEqual(await w.at(30), [])
  assert.equal(w.state().seen[7].peer, null)
  w.events = async () => [{ event: "assigned", created_at: isoAt(-400), assigner: { login: "maintainer" }, assignee: { login: "maintainer" } }, { event: "assigned", created_at: isoAt(0), assigner: { login: "maintainer" } }]
  assert.deepEqual(await w.at(31), [], "nothing is read again before the inventory")
  assert.deepEqual(await w.at(95), [[7, "claim lapsed"]])
})

test("a peer's cleared wait and a free-pickup reminder both leave the lapse actionable, not just acknowledged", async () => {
  const notes = Object.fromEntries([7, 8, 9, 10].map(n => [n, [handingOut(n, isoAt(0))]]))
  const reminder = "Look again by: 2026-11-14T06:00Z"
  notes[7][0].body += `\nWaiting for the answer.\n${reminder}`
  notes[8][0].body += `\n${reminder}\nThis issue is free for pickup.`
  notes[9][0].body += `\n${reminder}\nThis issue is free for pickup.\nLook again by: 2026-11-15T06:00Z`
  notes[10][0].body += `\n${reminder}\nHold: abc:publish\nThis issue is free for pickup.`
  const w = await peerWorld(notes)
  await w.at(0)
  notes[7][0] = handingOut(7, isoAt(0))
  w.api.changedIssues = async () => ({ issues: [w.issues[0]] })
  assert.deepEqual(await w.at(5), [])
  w.api.changedIssues = async () => ({ notModified: true })
  const [wake] = (await w.poll(NOW + HOUR / 2)).wakes
  assert.match(wake.message, /#7 Issue 7 \(claim lapsed\), #8 Issue 8 \(claim lapsed\)/u)
  assert.doesNotMatch(wake.message, /Not offered/u)
  assert.deepEqual(await w.at(31), [])
})

test("explicit work and a person's pause keep a peer handout quiet; reviewing or quoting work does not", async () => {
  const notes = {}
  for (const [n, body] of [[7, "I have started implementing the fix for this issue."], [8, "Please pause work on this issue until I say otherwise."],
    [9, "I am reviewing this issue."], [10, "> I am working on it now."], [11, "Please pause until I say otherwise."],
    [12, "I've started implementing the fix for this issue."]]) {
    notes[n] = [handingOut(n, isoAt(0)), by("MEMBER", { id: n + 10, created_at: isoAt(20), updated_at: isoAt(20), body })]
  }
  const w = await peerWorld(notes)
  for (const row of w.issues) row.updated_at = isoAt(20)
  assert.deepEqual(await w.at(20), [])
  assert.deepEqual(await w.at(30), [[9, "claim lapsed"], [10, "claim lapsed"]])
  assert.deepEqual(await w.at(141), [[7, "claim lapsed"], [12, "claim lapsed"]])
})

test("a peer starting in a comment during a push check cancels both initial delivery and retry", async () => {
  for (const retry of [false, true]) for (const edit of [false, true]) {
    const review = by("MEMBER", { id: 9, created_at: isoAt(20), updated_at: isoAt(20), body: "I am reviewing this issue." })
    const notes = { 7: [handingOut(7, isoAt(0)), review] }
    notes[7][0].body += "\nBranch: fix/7"
    const w = await peerWorld(notes)
    w.pushes.set("refs/heads/fix/7", isoAt(-5))
    w.issues[0].updated_at = isoAt(20)
    await w.at(20)
    if (retry) {
      w.refuse = "delivery refused"
      assert.deepEqual(await w.at(30), [[7, "claim lapsed"]])
    }
    const get = w.api.get
    w.api.get = async path => {
      if (path.includes("/activity")) {
        if (edit) review.body = "I am working on it now."
        else {
          notes[7].push(claimPost(8, "peer", isoAt(31)))
          Object.assign(w.issues[0], { updated_at: isoAt(31), comments: 3 })
        }
      }
      return get(path)
    }
    assert.deepEqual(await w.at(31), [])
    assert.equal(w.state().lastErrorCode, "drains_claim_unverified")
    assert.deepEqual(await w.at(32), edit ? [] : [[7, "comment 8 by maintainer"]])
  }
})

test("many lapsed claims are checked a few each poll, side by side, until every one has had its turn", async () => {
  const numbers = Array.from({ length: 60 }, (_, i) => i + 1)
  const w = await peerWorld(Object.fromEntries(numbers.map(n => [n, [handingOut(n, isoAt(0))]])))
  await w.at(0)
  const get = w.api.get
  let open = 0
  let together = 0
  const read = new Set()
  w.api.get = async path => {
    read.add(path)
    together = Math.max(together, ++open)
    await new Promise(setImmediate)
    open--
    return get(path)
  }
  const offered = []
  for (let turn = 0; turn < 3; turn++) {
    read.clear()
    const events = await w.at(30 + turn)
    assert.ok(new Set([...read].filter(path => /\/issues\/\d+$/u.test(path))).size <= 40, "a poll leaves most of them for later")
    offered.push(...events.map(([number]) => number))
    assert.equal(w.state().leftovers, undefined, "waiting for a turn isn't being left over")
  }
  assert.ok(together > 1)
  assert.deepEqual(offered.toSorted((a, b) => a - b), numbers)
})

test("lapsed claims that can't be read don't keep the others waiting for their turn", async () => {
  const numbers = Array.from({ length: 60 }, (_, i) => i + 1)
  for (const broken of ["comments", "push"]) {
    const notes = Object.fromEntries(numbers.map(n => [n, [handingOut(n, isoAt(0))]]))
    if (broken === "push") for (const n of numbers.slice(1, 25)) notes[n][0].body += `\nBranch: fix-${n}`
    const w = await peerWorld(notes)
    await w.at(0)
    const comments = w.comments
    w.comments = async (repo, number, ...rest) => number === 1 || (broken === "comments" && number <= 20) ? [] : comments(repo, number, ...rest)
    const offered = new Set()
    for (let turn = 0; turn < 5; turn++) for (const [number] of await w.at(30 + turn)) offered.add(number)
    assert.deepEqual(numbers.filter(n => n > 25 && !offered.has(n)), [], broken)
    assert.ok(!offered.has(1))
  }
})

test("judging many lapsed claims together doesn't leave too little time to check any", async () => {
  const numbers = Array.from({ length: 20 }, (_, i) => i + 1)
  const w = await peerWorld(Object.fromEntries(numbers.map(n => [n, [handingOut(n, isoAt(0))]])))
  await w.at(0)
  let elapsed = 0
  const { comments } = w
  w.comments = async (...args) => { elapsed += 1000; return comments(...args) }
  const result = await pollDrains({ paths: w.paths, connect: w.connect, now: NOW + 30 * 60_000, clock: () => elapsed, ackCommand: [] })
  assert.ok(result.wakes.flatMap(wake => wake.events).some(event => event.why === "claim lapsed"))
  assert.ok(elapsed < 40_000)
})

for (const readable of [false, true]) test(`a slow peer branch is reported as deferred without starving the next one (readable: ${readable})`, async () => {
  const notes = { 7: [handingOut(7, isoAt(0))], 8: [handingOut(8, isoAt(0))] }
  for (const n of [7, 8]) notes[n][0].body += `\nBranch: fix-${n}`
  const w = await peerWorld(notes)
  await w.at(0)
  const get = w.api.get
  let left, slow = true
  w.api.get = async path => {
    if (path.includes("fix-7") && slow) left -= 20_000
    return get(path)
  }
  if (readable) w.pushes.set("refs/heads/fix-7", isoAt(-1))
  w.pushes.set("refs/heads/fix-8", isoAt(-1))
  let states = readDrainStates(w.paths.state)
  const run = async minute => {
    left = 40_000
    const progress = {}
    states = structuredClone(states)
    const result = await pollDrain({ ...owner, causeOfferSeconds: 300 }, states, { connect: w.connect, now: NOW + minute * 60_000, remaining: () => left, progress })
    assert.deepEqual(progress.unread, result.deferred)
    return result.deferred
  }
  assert.deepEqual(await run(30), [7, 8])
  assert.deepEqual(await run(60), [7])
  assert.deepEqual(states[owner.repo].pending.map(event => event.number), [8])
  slow = false
  w.pushes.set("refs/heads/fix-7", isoAt(59))
  assert.deepEqual(await run(61), [])
})

test("a peer handout cannot use incomplete assignees, and retries when their list returns", async () => {
  const w = await peerWorld({ 7: [handingOut(7, isoAt(0))] })
  await w.at(0)
  delete w.issues[0].assignees
  assert.deepEqual(await w.at(30), [])
  assert.match(w.state().lastError, /#7/u)
  w.issues[0].assignees = [{}]
  assert.deepEqual(await w.at(31), [])
  assert.equal(w.state().lastErrorCode, "drains_claim_unverified")
  w.issues[0].assignees = []
  assert.deepEqual(await w.at(32), [[7, "claim lapsed"]])
})

test("a peer claim whose Git list is refused at either read is unresolved, never an offer", async () => {
  for (const atEnd of [false, true]) {
    const w = await peerWorld({ 7: [handingOut(7, isoAt(0))] })
    await w.at(0)
    const states = readDrainStates(w.paths.state)
    const progress = {}
    if (atEnd) w.api.openPulls = async () => { w.unlisted = 403; return [] }
    else w.unlisted = 403
    const observation = await pollDrain({ ...owner, causeOfferSeconds: 300 }, states, { connect: w.connect, now: NOW + HOUR / 2, progress })
    assert.deepEqual(observation.deferred, [7])
    assert.deepEqual(progress.unread, [7])
    assert.deepEqual(states[owner.repo].pending, [])
  }
})

test("a due peer recheck sees a renewal arriving while it reads PRs and retains unrelated news", async () => {
  const commits = {}
  const w = await peerWorld({ 7: [handingOut(71, isoAt(0))] }, commits)
  await w.at(0)
  w.api.openPulls = async () => {
    commits[7] = [claimPost(72, "peer", isoAt(29))]
    return []
  }
  assert.deepEqual(await w.at(30), [])
  assert.deepEqual(await w.at(31), [[7, `comment ${shaOf(72)} by maintainer`]])
  w.api.changedIssues = async () => ({ issues: w.issues })
  Object.assign(w.issues[0], { updated_at: isoAt(150), title: "Edited" })
  w.refuse = "not delivered"
  const [mixed] = (await w.poll(NOW + 150 * 60_000)).wakes
  assert.match(mixed.message, /title or body edited; claim lapsed/u)
  w.issues[0].labels = ["paused"]
  const [retry] = (await w.poll(NOW + 151 * 60_000)).wakes
  assert.equal(retry.events[0].why, "title or body edited")
  assert.doesNotMatch(retry.message, /claim lapsed/u)
})

test("a peer's worker starting in git cancels the handout; the next lapse follows the renewal, not an issue edit", async () => {
  const commits = { 7: [handingOut(1, isoAt(0))] }
  const w = await peerWorld({ 7: [] }, commits)
  assert.deepEqual(await w.at(0), [])
  commits[7].push(claimPost(2, "peer", isoAt(29)))
  assert.deepEqual(await w.at(30), [[7, `comment ${shaOf(2)} by maintainer`]], "independent news survives")
  assert.deepEqual(await w.at(149), [])
  commits[7].push(ouroPrPost(3, "Claim renewed by peer: still working on this.", "claim: peer", isoAt(149)))
  assert.deepEqual(await w.at(150), [[7, `comment ${shaOf(3)} by maintainer`]])
  assert.deepEqual(await w.at(269), [])
  assert.deepEqual(await w.at(270), [[7, "claim lapsed"]])
  assert.deepEqual(await w.at(271), [])
})

test("a due peer claim needs fresh claims and discussion, even when retrying a failed wake", async () => {
  const notes = { 7: [handingOut(71, isoAt(0))] }
  const w = await peerWorld(notes)
  await w.at(0)
  w.unlisted = 403
  assert.deepEqual(await w.at(30), [])
  w.unlisted = null
  const [post] = notes[7].splice(0)
  assert.deepEqual(await w.at(31), [])
  notes[7].push(post)
  w.refuse = "delivery refused"
  assert.deepEqual(await w.at(32), [[7, "claim lapsed"]])
  notes[7][0] = claimPost(71, "peer", isoAt(0))
  assert.deepEqual(await w.at(33), [], "same-second replacement withdrew the half-hour offer")
  assert.deepEqual(await w.at(121), [[7, "claim lapsed"]])
})

test("a peer's moving saved branch, referenced PR and linked PR extend the clock; an unreadable push is not quiet", async () => {
  const notes = { 7: [handingOut(71, isoAt(0))], 8: [handingOut(81, isoAt(0))], 9: [claimPost(91, "peer", isoAt(0))] }
  notes[7][0].body += "\nBranch: fix/dock"
  const w = await peerWorld(notes)
  w.pulls = ["Relates to #8", "Other"].map((body, index) => ({
    number: 42 + index, state: "open", body, head: { ref: `fix-${index}`, repo: { full_name: "acme/widgets" } },
  }))
  w.links = { 9: [link(43, "OPEN")] }
  await w.at(0)
  w.pushes.set("refs/heads/fix/dock", isoAt(27))
  w.pushes.set("refs/heads/fix-0", isoAt(28))
  assert.deepEqual(await w.at(30), [])
  assert.equal(w.reads.filter(path => path.endsWith("/pulls")).length, 1)
  assert.deepEqual(await w.at(121), [])
  assert.match(w.state().lastError, /#9/u)
  w.pushes.set("refs/heads/fix-1", isoAt(119))
  assert.deepEqual(await w.at(122), [])
  assert.deepEqual(await w.at(147), [])
  assert.deepEqual(await w.at(148), [[7, "claim lapsed"]])
  assert.deepEqual(await w.at(149), [[8, "claim lapsed"]])
  assert.deepEqual(await w.at(240), [[9, "claim lapsed"]])
})

test("every PR carrying a peer's issue must be readable, including a named PR in another repository", async () => {
  const handout = handingOut(71, isoAt(0))
  handout.body += "\nPR: https://github.com/acme/other/pull/99, fixes #7"
  const w = await peerWorld({ 7: [handout] })
  w.pulls = [42, 43].map(number => ({
    number, state: "open", body: number === 42 ? "Relates  to\nacme/widgets#7" : "Refs:\t#7", head: { ref: `fix-${number}`, repo: { full_name: "acme/widgets" } },
  }))
  w.pushes.set("refs/heads/fix-42", isoAt(-10))
  w.pushes.set("refs/heads/fix-43", "unknown")
  await w.at(0)
  w.pull = async (where, id) => {
    assert.deepEqual([where, id], ["acme/other", 99])
    return { state: "open", head: null }
  }
  assert.deepEqual(await w.at(30), [])
  assert.match(w.state().lastError, /pull request's branch/u)
  w.pull = async () => ({ state: "closed", closed_at: isoAt(-60), head: null })
  assert.deepEqual(await w.at(31), [], "what nobody here can read is asked for again within the hour, not on every poll")
  assert.match(w.state().lastError ?? "", /^$/u)
  assert.deepEqual(await w.at(91), [])
  assert.match(w.state().lastError, /last push/u)
  const get = w.api.get
  w.api.get = async path => path.includes("fix-43") ? { body: [] } : get(path)
  assert.deepEqual(await w.at(92), [[7, "claim lapsed"]])
})

test("a late peer renewal still protects the original branch and named pull request", async () => {
  const notes = {}
  for (const n of [7, 8]) {
    const original = claimPost(n, "peer", isoAt(n === 7 ? -110 : -130))
    original.body += `\nBranch: https://github.com/acme/widgets/tree/fix-${n}\nPull request:\t #${n + 40}, fixes #${n}`
    notes[n] = [original, ouroPrPost(n + 10, "Claim renewed by peer: still working on this.", "claim: peer", isoAt(0))]
  }
  const w = await peerWorld(notes)
  w.pulls = [47, 48].map(number => ({ number, state: "open", body: "", head: { repo: { full_name: owner.repo }, ref: `pr-${number}` } }))
  for (const ref of ["fix-7", "pr-48"]) w.pushes.set(`refs/heads/${ref}`, isoAt(116))
  for (const ref of ["fix-8", "pr-47"]) w.pushes.set(`refs/heads/${ref}`, isoAt(-140))
  assert.deepEqual(await w.at(121), [])
  assert.equal(w.state().lastError, undefined)
  assert.deepEqual(await w.at(237), [[7, "claim lapsed"], [8, "claim lapsed"]])
})

test("an unaffordable, failed or wrong-account peer check cannot issue an offer", async () => {
  const w = await peerWorld({ 7: [handingOut(71, isoAt(0))] })
  await w.at(0)
  const states = readDrainStates(w.paths.state)
  await pollDrain(owner, states, { connect: w.connect, now: NOW + HOUR / 2, remaining: () => 1000 })
  assert.equal(states[owner.repo].lastErrorCode, "drains_issues_deferred")
  assert.deepEqual(states[owner.repo].pending, [])
  const pulls = w.api.openPulls
  w.api.openPulls = async () => { throw new Error("GitHub did not list the open pull requests.") }
  assert.deepEqual(await w.at(30), [])
  assert.match(w.state().lastError, /GitHub did not list the open pull requests/u)
  w.api.openPulls = async () => { throw Object.assign(new Error("wrong account"), { status: 401 }) }
  assert.deepEqual(await w.at(31), [])
  assert.match(w.state().lastError, /wrong account/u)
  w.api.openPulls = pulls
  w.events = async () => { throw Object.assign(new Error("token refused"), { code: "drains_gh_token_refused" }) }
  assert.deepEqual(await w.at(32), [])
  assert.equal(w.state().lastErrorCode, "drains_gh_token_refused")
  w.events = async () => { throw new Error("GitHub did not return assignment history.") }
  assert.deepEqual(await w.at(33), [])
  assert.equal(w.state().lastErrorCode, "drains_claim_unverified")
  assert.match(w.state().lastError, /Check #7 before taking it\. GitHub did not return assignment history\./u)
  w.events = async () => { throw new DOMException("Request timed out", "TimeoutError") }
  assert.deepEqual(await w.at(34), [])
  assert.equal(w.state().lastErrorCode, "drains_claim_unverified")
  assert.match(w.state().lastError, /Check #7 before taking it\. Request timed out/u)
  w.events = async () => []
  assert.deepEqual(await w.at(35), [[7, "claim lapsed"]])
  assert.deepEqual(await w.at(36), [])
})

test("a lapsed peer claim respects holds, pauses, standing waits, other assignees and the drain's own work", async () => {
  const notes = Object.fromEntries([7, 8, 9, 10, 11, 12, 13, 14, 15].map(n => [n, [handingOut(n, isoAt(0))]]))
  notes[7][0].body += "\nWaiting for the maintainer."
  notes[8][0].body += "\nLook again by: 2026-11-14T06:00Z"
  notes[9][0].body += "\nLocal review only. Do not publish."
  notes[10].push({ ...statusComment(101, isoAt(0), "someone"), created_at: isoAt(0), body: "Stop work on this." })
  notes[14][0] = claimPost(14, owner.claimAs, isoAt(0))
  notes[15][0] = by("MEMBER", notes[15][0])
  const w = await peerWorld(notes)
  w.issues[4].labels = [{ name: "drain: needs mac" }]
  w.issues[5].assignees.push({ login: "other" })
  w.issues[6].labels = [{ name: "paused" }]
  w.issues[8].assignees = [{ login: "somebody" }]
  await w.at(0)
  const events = (await w.poll(NOW + 3 * HOUR)).wakes.flatMap(wake => wake.events)
  assert.deepEqual(events.filter(event => !event.carryOn).map(event => event.number), [15])
  assert.deepEqual(events.filter(event => event.carryOn).map(event => event.number), [14])
  const unnamed = await peerWorld({ 7: notes[15] }, {}, DRAIN)
  assert.deepEqual(await unnamed.at(0), [])
  assert.deepEqual(await unnamed.at(180), [])
  assert.deepEqual(unnamed.reads, [])
})

for (const [name, commits, id, comments = []] of [
  ["counts, though the issue has no comments", [claimPost(1, owner.claimAs, hoursOn(0))], 1],
  ["counts when it's newer than the issue's own time", [claimPost(1, owner.claimAs, hoursOn(5))], 1],
  ["loses to a peer's commit before it in the same second", [claimPost(1, "peer", hoursOn(0)), claimPost(2, owner.claimAs, hoursOn(0))]],
  ["follows a peer's release in the same second", [claimPost(1, "peer", hoursOn(0)), releasePost(2, "peer", hoursOn(0.1)), claimPost(3, owner.claimAs, hoursOn(0.1))], 3],
  ["loses to a peer's comment before it", [claimPost(2, owner.claimAs, hoursOn(0.1))], undefined, [claimPost(1, "peer", hoursOn(0))]],
  ["loses to a peer's comment in the same second", [claimPost(2, owner.claimAs, hoursOn(0))], undefined, [claimPost(1, "peer", hoursOn(0))]],
  ["follows a peer's release made in the same second as its claim", [claimPost(3, owner.claimAs, hoursOn(0.1))], 3, [claimPost(1, "peer", hoursOn(0)), releasePost(2, "peer", hoursOn(0))]],
  ["keeps the issue from a peer's later comment", [claimPost(1, owner.claimAs, hoursOn(0))], 1, [claimPost(2, "peer", hoursOn(0.1))]],
  ["is over once its release is a comment", [claimPost(1, owner.claimAs, hoursOn(0))], undefined, [releasePost(2, owner.claimAs, hoursOn(0.1))]],
  ["never was, once withdrawn", [claimPost(1, owner.claimAs, hoursOn(0)), about(2, "withdraws", 1, hoursOn(0.1))]],
  ["is free of a peer's that was withdrawn", [claimPost(1, "peer", hoursOn(0)), claimPost(2, owner.claimAs, hoursOn(0.1)), about(3, "withdraws", 1, hoursOn(0.2))], 2],
]) test(`a claim kept in git ${name}`, async () => {
  const w = await gitWorld([claimedIssue(hoursOn(4), { comments: comments.length }), issue(8, hoursOn(4))], { 7: commits }, { 7: comments })
  await w.poll()
  w.issues.push(issue(9, hoursOn(4)))
  const [wake] = (await w.poll()).wakes
  assert.deepEqual(wake.events.filter(event => event.carryOn).map(event => event.carryOn.id), id ? [shaOf(id)] : [])
  if (id) assert.ok(wake.message.includes(`https://github.com/acme/widgets/commit/${shaOf(id)}`))
})

test("a claim kept in git hands finished work on with what --says put on it, and waits while it says so", async () => {
  const commit = `https://github.com/acme/widgets/commit/${"c".repeat(40)}`
  const claim = claimPost(1, owner.claimAs, hoursOn(0))
  const says = (id, text) => about(id, "says", 1, hoursOn(0.1 * id), `${claim.body}\n\n${text}\n${DRAIN_STATUS_MARKER}`)
  const commits = { 7: [claim, says(2, `Ready for review: ${commit}`)] }
  const w = await gitWorld([claimedIssue(hoursOn(4)), issue(8, hoursOn(4))], commits)
  await w.poll()
  w.issues.push(issue(9, hoursOn(4)))
  const [wake] = (await w.poll()).wakes
  assert.ok(wake.message.includes(commit) && wake.message.includes("review the handoff"), wake.message)
  commits[7].push(about(4, "says", 1, hoursOn(0.3), `Claimed by ${owner.claimAs}.\nReady for review: ${commit}\n<!-- ouro-claim: ${owner.claimAs} -->\n${DRAIN_STATUS_MARKER}`))
  await w.poll()
  assert.ok(w.state().seen["7"].claim.handoff, "notes above the claim's marker, as on a comment")
  commits[7].push(says(5, "Waiting for: the release.\nLook again by: 2027-01-04T09:00Z"))
  w.issues[0].updated_at = hoursOn(4.1)
  await w.poll()
  assert.deepEqual([w.state().seen["7"].claim, w.state().seen["7"].lookAgain.times], [undefined, ["2027-01-04T09:00Z"]])
})

test("a claim kept in git carries a saved unfinished transfer without making it a handoff", async () => {
  const first = claimPost(1, owner.claimAs, hoursOn(0))
  const saved = about(2, "says", 1, hoursOn(0.2), `${first.body}\n\nAdd the test.\nSaved copy: coordinator verified transfer ${"b".repeat(64)}\n${DRAIN_STATUS_MARKER}`)
  const w = await gitWorld([claimedIssue(hoursOn(4)), issue(8, hoursOn(4))], { 7: [first, saved] })
  await w.poll()
  w.issues.push(issue(9, hoursOn(4)))
  const [wake] = (await w.poll()).wakes
  assert.match(wake.message, /#7 \(finish the work left on the claim;/u)
  assert.ok(wake.message.includes(`https://github.com/acme/widgets/commit/${shaOf(2)}`), wake.message)
  assert.equal(wake.events.find(event => event.number === 7).carryOn.savedAt, shaOf(2))
  assert.equal(wake.events.find(event => event.number === 7).carryOn.handoff, undefined)
})

test("a claim kept in git links to its notes rather than its saved work commit", async () => {
  const first = claimPost(1, owner.claimAs, hoursOn(0))
  const saved = about(2, "says", 1, hoursOn(0.2), `${first.body}\n\nAdd the test.\nSaved copy: ${work}\n${DRAIN_STATUS_MARKER}`)
  const w = await gitWorld([claimedIssue(hoursOn(4)), issue(8, hoursOn(4))], { 7: [first, saved] })
  await w.poll()
  w.issues.push(issue(9, hoursOn(4)))
  const [wake] = (await w.poll()).wakes
  assert.ok(wake.message.includes(`https://github.com/acme/widgets/commit/${shaOf(2)}`), wake.message)
  assert.equal(wake.events.find(event => event.number === 7).carryOn.commit, revision)
})

test("a git correction between polls wakes for the same finished transfer and links to its new evidence", async () => {
  const first = claimPost(1, owner.claimAs, T(0))
  const note = (id, kind) => about(id, "says", 1, T(id), `${first.body}\n\n${kind}: coordinator verified transfer ${"c".repeat(64)}\n${DRAIN_STATUS_MARKER}`)
  const list = [first, note(2, "Ready for review")]
  const w = await gitWorld([claimedIssue(T(6))], { 7: list })
  const check = async id => {
    const [wake] = (await w.poll()).wakes
    assert.match(wake.message, /review the handoff/u)
    assert.ok(wake.message.includes(`/commit/${shaOf(id)}`))
  }
  await check(2)
  list.push(note(3, "Saved copy"), note(4, "Ready for review"))
  await check(4)
  list.push(note(5, "Ready for review"))
  assert.deepEqual((await w.poll()).wakes, [])
})

test("a saved claim's latest git notes replace an older pending offer", async () => {
  const at = T(0)
  const claim = { id: shaOf(1), at, commit: "a".repeat(40), savedAt: shaOf(3) }
  const old = { number: 7, seenAt: at, why: "carry on", carryOn: { ...claim, savedAt: shaOf(2) } }
  const state = { seen: { 7: { claim, updatedAt: at, title: "Issue 7" } }, pending: [old], history: [] }
  await includeClaims({ claimChecks: async () => new Map([[7, false]]) }, owner, state, new Map([[7, old]]), [], Date.parse(at), undefined, () => true)
  assert.equal(state.pending[0].carryOn.savedAt, shaOf(3))
  assert.match(claimText(owner.repo, state.pending[0], () => "0s"), new RegExp(`/commit/${shaOf(3)}$`, "u"))
})

test("a saved copy points to current git notes through local review, a publication hold and a timed retry", async () => {
  const first = claimPost(1, owner.claimAs, T(0))
  const notes = (id, limit) => about(id, "says", 1, T(id), `${first.body}\n\n${limit}\nSaved copy: ${work}\n${DRAIN_STATUS_MARKER}`)
  const list = [first, notes(2, "Local review only. Do not publish.")]
  const w = await gitWorld([claimedIssue(T(8))], { 7: list })
  await w.poll()
  w.issues.push(issue(8, T(8)))
  const [local] = (await w.poll()).wakes
  assert.match(local.message, new RegExp(`local review only; do not publish;[^)]*\\) https://github.com/acme/widgets/commit/${shaOf(2)}`, "u"))
  list.push(notes(3, "Waiting for a tag.\nDo not publish."))
  w.issues.push(issue(9, T(9)))
  const [held] = (await w.poll(NOW + 24 * HOUR)).wakes
  assert.match(held.message, new RegExp(`Local waits: #7 [^)]*\\) https://github.com/acme/widgets/commit/${shaOf(3)}`, "u"))
  const timed = "Waiting for a tag.\nDo not publish.\nLook again by: 2026-11-15T06:00Z"
  list.push(notes(4, timed))
  assert.deepEqual((await w.poll(NOW + 25 * HOUR)).wakes, [])
  w.refuse = "retry"
  const [due] = (await w.poll(NOW + 48 * HOUR)).wakes
  assert.ok(due.message.includes(`/commit/${shaOf(4)}`), due.message)
  list.push(notes(5, timed))
  const [retry] = (await w.poll(NOW + 48 * HOUR + MINUTE)).wakes
  assert.ok(retry.message.includes(`/commit/${shaOf(5)}`), retry.message)
  assert.ok(!retry.message.includes(`/commit/${shaOf(4)}`))
  for (const wake of [local, held, due, retry]) assert.ok(!wake.message.includes(work))
})

test("an external reply and a released hold reminder point to the unfinished claim without offering it", async () => {
  const first = claimPost(1, owner.claimAs, T(0))
  const text = `${first.body}\nWaiting for the tag.\nDo not publish.\nLook again by: 2026-11-15T06:00Z\nSaved copy: ${work}\n${DRAIN_STATUS_MARKER}`
  const posts = [first, about(2, "says", 1, T(2), text)]
  const comments = []
  const row = unassigned(7, T(2))
  const w = await gitWorld([row], { 7: posts }, { 7: comments })
  await w.poll()
  comments.push({ id: 22, user: { login: "reader" }, body: "How far along?", created_at: T(3), updated_at: T(3) })
  Object.assign(row, { updated_at: T(3), comments: 1 })
  const [reply] = (await w.poll(NOW + MINUTE)).wakes
  posts.push(releasePost(3, owner.claimAs, T(4)))
  await w.poll(NOW + 2 * MINUTE)
  w.refuse = "retry"
  const [due] = (await w.poll(NOW + 48 * HOUR)).wakes
  const [retry] = (await w.poll(NOW + 48 * HOUR + MINUTE)).wakes
  for (const wake of [reply, due, retry]) {
    assert.ok(wake.message.includes(`/commit/${shaOf(2)}`))
    assert.match(wake.message, /do not publish/iu)
    assert.doesNotMatch(wake.message, /review the handoff|finish the work left|aaaaaaaaaa/u)
  }
})

for (const git of [true, false]) test(`a fresh successor finds unfinished work after release in ${git ? "git" : "comments"}`, async () => {
  const first = claimPost(1, "peer", T(0))
  const line = `Add the test.\nSaved copy: ${work}`
  const saved = git ? about(2, "says", 1, T(2), `${first.body}\n${line}\n${DRAIN_STATUS_MARKER}`) : claim(2, line, T(2), "peer")
  const older = claim(1, `Ready for review: https://github.com/acme/widgets/commit/${shaOf(9)}`, T(0), "peer")
  const posts = [older, saved]
  const row = unassigned(7, T(2), { comments: git ? 0 : posts.length })
  const observer = () => gitWorld([row], git ? { 7: posts } : {}, git ? {} : { 7: posts })
  const w = await observer()
  await w.poll()
  posts.push(releasePost(3, "peer", T(3)))
  if (!git) Object.assign(row, { comments: posts.length, updated_at: T(3) })
  const check = (wake, id) => {
    assert.ok(wake.message.includes(git ? `/commit/${shaOf(id)}` : "/issues/7#issuecomment-2"), wake.message)
    assert.doesNotMatch(wake.message, /review the handoff|9999999999/u)
  }
  check((await w.poll(NOW + MINUTE)).wakes[0], 2)
  if (git) posts.push(about(4, "says", 1, T(4), `${first.body}\nNext step changed.\n${line}\n${DRAIN_STATUS_MARKER}`))
  else {
    posts[1] = claim(2, `Next step changed.\n${line}`, T(4), "peer")
    row.updated_at = T(4)
  }
  const fresh = await observer()
  await fresh.poll()
  for (const reader of [w, fresh]) {
    const [wake] = (await reader.poll(NOW + 2 * MINUTE)).wakes
    assert.match(wake.message, /#7 .*released/u)
    check(wake, 4)
  }
  posts.push(claimPost(5, "other", T(5)))
  if (!git) Object.assign(row, { comments: posts.length, updated_at: T(5) })
  assert.ok(!(await w.poll(NOW + 3 * MINUTE)).wakes.some(wake => wake.message.includes("Unfinished work:")))
})

test("the drain's own claim in git doesn't wake it, and a peer's does, once, whenever its assignment follows", async () => {
  const commits = {}
  const w = await gitWorld([claimedIssue(T(0), { assignees: [] })], commits)
  const assigned = { event: "assigned", created_at: T(1), actor: { login: "maintainer" }, assigner: { login: "maintainer" }, assignee: { login: "maintainer" } }
  w.events = async () => [assigned]
  await w.poll()
  commits[7] = [claimPost(1, owner.claimAs, T(1))]
  w.issues[0] = claimedIssue(T(2))
  assert.deepEqual((await w.poll()).wakes, [])
  assert.equal(w.state().seen["7"].claim.id, shaOf(1))
  commits[7].push(ouroPrPost(2, `Taken over by peer from ${owner.claimAs}: it stopped.`, "claim: peer", T(3)))
  assert.equal((await w.poll()).wakes[0].events[0].why, `comment ${shaOf(2)} by maintainer`)
  w.issues[0] = claimedIssue(T(4))
  assert.deepEqual((await w.poll()).wakes, [])
})

const badGateway = () => Response.json({}, { status: 502 })
const dropped = () => { throw new TypeError("fetch failed") }
const refusedToken = () => { throw Object.assign(new Error("Set GH_TOKEN."), { code: "drains_gh_token_refused" }) }
for (const [drain, how, answer, readings] of [[owner, "a 502", badGateway, [2, 3]], [owner, "a dropped connection", dropped, [2, 3]], [{ ...DRAIN, account: owner.account, useGhToken: true }, "a refused token", refusedToken, [1]]])
  for (const failing of readings) test(`news isn't lost when read ${failing} of the claims list in a poll fails with ${how} (${drain.claimAs ?? "unnamed"})`, async () => {
    const own = claimPost(1, owner.claimAs, hoursOn(-5))
    const w = await gitWorld([claimedIssue(hoursOn(-5), { number: 4, comments: 1 }), ...[6, 7, 8].map(number => ({ ...issue(number, T(0)), comments: 0 }))], {}, { 4: [own] }, drain)
    w.listChanges()
    await w.poll()
    const { comments, events } = w
    const said = { 5: [], 7: [] }
    w.comments = async (repo, number) => said[number] ?? comments(repo, number)
    w.events = async (repo, number) => number === 8 ? [labelEvent(T(1), "bug")] : events(repo, number)
    const say = (number, id, when) => {
      said[number].push({ id, body: "Still broken.", created_at: when, updated_at: when, user: { login: "person" } })
      Object.assign(w.issues.find(item => item.number === number), { comments: said[number].length, updated_at: when })
    }
    say(7, 20, T(1))
    Object.assign(w.issues.find(item => item.number === 6), { title: "Edited", updated_at: T(1) })
    w.issues.find(item => item.number === 8).updated_at = T(1)
    w.issues.push({ ...issue(9, T(1)), comments: 0 }, { ...issue(5, T(1)), comments: 0, labels: [{ name: "drain: triaged" }] })
    const works = w.api.claimRefs
    const { claimRefs: fails } = await gitApi(answer)
    let reads = 0
    w.api.claimRefs = (...args) => ++reads === failing ? fails(...args) : works(...args)
    const out = [await w.poll(NOW + 60_000)]
    assert.equal(reads, failing)
    assert.equal(out[0].errors.length, 1)
    assert.deepEqual(out[0].wakes, [])
    w.api.claimRefs = works
    say(5, 21, T(2))
    for (const minutes of [2, 3, 240]) out.push(await w.poll(NOW + minutes * 60_000))
    const told = out.flatMap(({ wakes }) => wakes.flatMap(wake => wake.events)).filter(event => event.number !== 4)
    assert.deepEqual(told.map(event => `#${event.number} ${event.why}`).sort(), ["#5 comment 21 by person", "#6 title or body edited", "#7 comment 20 by person", "#8 labeled bug", "#9 new issue"])
  })

test("a drain without a name gets its news on the first poll, whatever the claims list answers", async () => {
  for (const [how, answer] of Object.entries({ badGateway, dropped, "rate limited": () => Response.json({ message: "API rate limit exceeded" }, { status: 403, headers: { "x-ratelimit-remaining": "0" } }) })) {
    const w = await gitWorld([unassigned(7, T(0)), unassigned(8, T(0))], {}, {}, DRAIN)
    const { claimRefs } = await gitApi(answer)
    let reads = 0
    w.api.claimRefs = (...args) => (reads++, claimRefs(...args))
    assert.deepEqual((await w.poll()).errors, [], how)
    w.listChanges()
    w.comments = async (_, number) => number === 7 ? [personSays(20, T(1))] : []
    Object.assign(w.issues[0], { comments: 1, updated_at: T(1) })
    w.issues.push(unassigned(9, T(1)))
    const out = await w.poll(NOW + 60_000)
    assert.deepEqual([out.errors, out.wakes[0].events.map(event => event.why)], [[], ["comment 20 by person", "new issue"]], how)
    assert.equal(reads, 2, `${how}: once a poll, as a hung read can take most of its time`)
    assert.deepEqual(await toldBy(w), [], how)
  }
})

for (const [repos, fresh] of [[1, 5], [6, 1]]) test(`a claims list that hangs delays no news of ${repos} drain(s) without a name`, async t => {
  for (const claimIn of [undefined, "git"]) for (const hangs of claimIn ? [true] : [false, true]) {
    const drains = Array.from({ length: repos }, (_, n) => ({ ...DRAIN, repo: `acme/widgets-${n}` }))
    const w = await gitWorld([unassigned(7, T(0), { comments: 2 })], claimIn ? { 7: [claimPost(3, "peer", T(0))] } : {}, {}, DRAIN)
    writeFileSync(w.paths.config, JSON.stringify({ drains }))
    const said = Array.from({ length: fresh }, (_, n) => [n + 20, [personSays(n + 200, T(1))]])
    const notes = { 7: [claimPost(1, "peer", T(0)), releasePost(2, "peer", T(0))], ...Object.fromEntries(said) }
    w.comments = async (_, number) => notes[number]
    const run = (minutes, clock) => pollDrains({ paths: w.paths, connect: w.connect, now: NOW + minutes * 60_000, ackCommand: [], ...(clock ? { clock } : {}) })
    w.issues[0].updated_at = T(0)
    await run(0)
    w.listChanges()
    w.issues.push(...said.map(([number]) => unassigned(number, T(1), { comments: 1 })))
    let elapsed = 0
    const pass = ms => { elapsed += ms; t.mock.timers.tick(ms) }
    w.comments = async (_, number) => (pass(2_500), notes[number])
    if (hangs) w.api.claimRefs = async () => { pass(30_000); throw new Error("The operation was aborted due to timeout") }
    if (claimIn) w.api.keptClaims = async () => new Map()
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const { wakes } = await run(1, () => elapsed)
    t.mock.timers.reset()
    const told = [...(claimIn ? [] : ["7 released"]), ...said.map(([number]) => `${number} new issue`)]
    assert.deepEqual(wakes.map(wake => [wake.repo, wake.events.map(event => `${event.number} ${event.why}`).sort()]).sort(), drains.map(({ repo }) => [repo, told.toSorted()]), `${claimIn ?? "no claim"}, hangs ${hangs}`)
    if (!claimIn) assert.equal(wakes.every(wake => /can't be read/u.test(wake.message)), hangs)
  }
})

test("a claim Desk didn't know of leaves what it tracks as due unchanged", async () => {
  const reports = []
  for (const claimed of [false, true]) {
    const drain = { ...DRAIN, causeOfferSeconds: 600 }
    const commits = {}
    const w = await gitWorld([unassigned(7, T(0))], commits, {}, drain)
    const report = async minutes => (await w.poll(NOW + minutes * 60_000)).causeState[drain.repo]
    await report(0)
    w.listChanges()
    if (claimed) commits[7] = [claimPost(1, "peer", T(2))]
    w.issues.push(unassigned(9, T(2)))
    reports.push([await report(2), await report(3)])
  }
  assert.deepEqual(reports[1], reports[0])
  assert.deepEqual(reports[1][0].causes.map(cause => [cause.number, cause.firstObservedAt]), [[7, isoAt(0)], [9, isoAt(2)]])
  assert.equal(reports[1][0].causes[1].firstOfferDeadline, isoAt(12))
})

test("a claim Desk didn't know of holds back only its own issue, and only that issue is read again", async t => {
  const token = { ...DRAIN, useGhToken: true }
  for (const [second, drain] of [["works", DRAIN], ["works", token], ["fails", DRAIN], ["can't connect", DRAIN], ["can't connect", token], ["hangs", DRAIN]]) {
    const commits = {}
    const comments = { 6: [claimPost(3, "peer", T(0)), releasePost(4, "peer", T(0))], 7: [claimPost(1, "peer", T(0)), releasePost(2, "peer", T(0))], 8: [] }
    const w = await gitWorld([unassigned(6, T(0), { comments: 2 }), unassigned(7, T(0), { comments: 2 }), unassigned(8, T(0))], commits, comments, drain)
    await w.poll()
    w.listChanges()
    commits[7] = [claimPost(5, "other", T(1))]
    commits[10] = [claimPost(6, "peer", T(1)), releasePost(7, "peer", T(1))]
    comments[8].push(personSays(20, T(1)))
    Object.assign(w.issues[2], { comments: 1, updated_at: T(1) })
    w.issues.push(unassigned(9, T(1)), unassigned(10, T(1), { body: "Do not work on this issue." }))
    const asked = []
    const { changedIssues, get, claimRefs, comments: readComments } = w.api
    let elapsed = 0
    let listed = false
    w.api.changedIssues = async (...args) => (asked.push("list"), changedIssues(...args))
    w.api.comments = async (repo, number, ...rest) => (asked.push(`comments ${number}`), readComments(repo, number, ...rest))
    w.api.claimRefs = async (...args) => { asked.length = listed ? asked.length : 0; const answer = await claimRefs(...args); listed = true; return answer }
    w.api.get = async route => {
      if (listed) {
        asked.push(route.split("/").at(-1))
        if (second === "fails") throw Object.assign(new Error("Wait for the next poll."), { status: 502 })
        if (second === "hangs") { elapsed += 45_000; t.mock.timers.tick(45_000) }
      }
      return get(route)
    }
    const connect = async (...args) => {
      const calls = () => listed ? { total: 3, notModified: 1 } : { total: 100, notModified: 40 }
      // A connection that checks a token can fail after it has called GitHub.
      if (listed && second === "can't connect") throw Object.assign(new Error("Wait for the next poll."), drain.useGhToken && { usage: { calls } })
      const counted = calls()
      return { ...await w.connect(...args), calls: () => counted }
    }
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const out = await pollDrains({ paths: w.paths, connect, now: NOW + 60_000, ackCommand: [], clock: () => elapsed })
    t.mock.timers.reset()
    assert.deepEqual(out.wakes.flatMap(wake => wake.events.map(event => `${event.number} ${event.why}`)).sort(), ["6 released", "8 comment 20 by person", "9 new issue"], second)
    assert.equal(out.errors.length, second === "works" ? 0 : 1, second)
    if (second === "works") assert.deepEqual(asked, ["7", "10", "comments 7"])
    assert.deepEqual(w.state().calls, second === "can't connect" && !drain.useGhToken ? { total: 100, notModified: 40 } : { total: 103, notModified: 41 }, second)
    Object.assign(w.api, { changedIssues, get })
    for (const wake of out.wakes) ackWake({ paths: w.paths, repo: wake.repo, wake: wake.id, now: NOW + 60_000 })
    assert.deepEqual((await toldBy(w)).filter(([number]) => number !== 6), [], second)
    assert.equal(w.state().history.some(event => event.number === 10), false, second)
  }
})

test("an ended hold dropped for a claim found in the same poll is told once the claim is released", async () => {
  const commits = {}
  const w = await gitWorld([unassigned(8, T(0))], commits, {}, DRAIN)
  await w.poll()
  w.listChanges()
  writeFileSync(w.paths.config, JSON.stringify({ drains: [DRAIN], endedHolds: ["h7:publish"] }))
  w.issues.push(unassigned(9, T(1), { body: "Look again by: 2026-11-14T06:00Z\nHold: h7:publish\nLook again by: 2026-11-15T06:00Z\nHold: h8:build" }), unassigned(10, T(1)))
  commits[9] = [claimPost(1, "peer", T(1))]
  const { keptClaims } = w.api
  w.api.keptClaims = async () => new Map()
  const first = await w.poll(NOW + 60_000)
  assert.deepEqual(first.wakes.flatMap(wake => wake.events.map(event => event.number)), [10])
  assert.deepEqual(w.state().seen["9"].lookAgain.holds.map(part => [part.key, part.offered]), [["h7:publish", false], ["h8:build", undefined]])
  assert.equal(w.state().history.some(event => event.number === 9), false)
  w.api.keptClaims = keptClaims
  commits[9].push(releasePost(2, "peer", T(2)))
  const released = await w.poll(NOW + 120_000)
  assert.deepEqual(released.wakes.flatMap(wake => wake.events.map(event => [event.number, event.endedHolds])), [[9, ["h7:publish"]]])
  for (const minute of [3, 4]) assert.deepEqual((await w.poll(NOW + minute * 60_000)).wakes, [])
})

test("an issue Desk couldn't read gives no reminder until it's read, whether or not another has a claim Desk didn't know of", async () => {
  for (const claimed of [false, true]) for (const moved of [false, true]) {
    const commits = {}
    const wait = { ...statusComment(1, T(0)), body: `Look again by: 2026-11-13T06:02Z\n${DRAIN_STATUS_MARKER}` }
    const w = await gitWorld([unassigned(7, T(0), { comments: 1 }), unassigned(8, T(0))], commits, { 7: [wait] }, DRAIN)
    await w.poll()
    w.listChanges()
    if (moved) Object.assign(wait, { body: `Look again by: 2026-11-20T06:02Z\n${DRAIN_STATUS_MARKER}`, updated_at: T(1) })
    w.issues[0].updated_at = T(1)
    if (claimed) commits[8] = [claimPost(5, "peer", T(1))]
    const { comments } = w.api
    w.api.comments = async (repo, number, ...rest) => {
      if (number === 7) throw Object.assign(new Error("Wait for the next poll."), { status: 502 })
      return comments(repo, number, ...rest)
    }
    const polls = []
    for (const minutes of [3, 4, 5]) {
      polls.push((await w.poll(NOW + minutes * 60_000)).wakes.flatMap(wake => wake.events.map(event => [event.number, event.why])))
      w.api.comments = comments
    }
    assert.deepEqual(polls, [[], moved ? [] : [[7, "look-again time passed"]], []], `${claimed}, ${moved}`)
  }
})

test("a new issue whose claim Desk didn't know of still gives its reminder once", async () => {
  for (const fails of [false, true]) {
    const commits = {}
    const w = await gitWorld([unassigned(8, T(0))], commits, {}, DRAIN)
    await w.poll()
    w.listChanges()
    commits[10] = [claimPost(6, "peer", T(1)), releasePost(7, "peer", T(1))]
    w.issues.push(unassigned(10, T(1), { body: "Look again by: 2026-11-13T05:00Z" }))
    const { get } = w.api
    if (fails) w.api.get = async () => { throw Object.assign(new Error("Wait for the next poll."), { status: 502 }) }
    const polls = [await toldBy(w)]
    w.api.get = get
    polls.push(await toldBy(w), await toldBy(w))
    const told = [[10, "look-again time passed"]]
    assert.deepEqual(polls, fails ? [[], told, []] : [told, [], []])
  }
})

test("a takeover of the drain's claim that Desk first sees with the claim is told only when git has a part in it", async () => {
  const taken = ouroPrPost(2, `Taken over by peer from ${owner.claimAs}: it stopped.`, "claim: peer", isoAt(-1))
  for (const labels of [[], [{ name: "drain: triaged" }]]) for (const claimIn of ["comments", "git"]) for (const takenIn of ["comments", "git"]) {
    const kept = { comments: [], git: [] }
    kept[claimIn].push(claimPost(1, owner.claimAs, isoAt(-2)))
    kept[takenIn].push(taken)
    const w = await gitWorld([unassigned(8, T(0))], kept.git.length ? { 9: kept.git } : {}, { 9: kept.comments })
    await w.poll()
    w.listChanges()
    w.issues.push(unassigned(9, isoAt(-1), { labels, comments: kept.comments.length }))
    const id = takenIn === "git" ? shaOf(2) : 2
    const told = claimIn === "comments" && takenIn === "comments" ? [] : [[9, `comment ${id} by maintainer`]]
    assert.deepEqual([...await toldBy(w), ...await toldBy(w), ...await toldBy(w)], told, `${labels.length} labels, claimed in ${claimIn}, taken in ${takenIn}`)
  }
})

test("the drain's own claim first seen in a failed poll is offered once by the next, unless it filed the issue", async () => {
  for (const labels of [[], [{ name: "drain: triaged" }]]) for (const fails of [false, true]) {
    const w = await gitWorld([{ ...issue(8, T(0)), comments: 0 }], { 5: [claimPost(1, owner.claimAs, T(1))] })
    w.listChanges()
    await w.poll()
    w.issues.push({ ...issue(5, T(1)), state: "open", labels, comments: 0 })
    const works = w.api.claimRefs
    let reads = 0
    w.api.claimRefs = async (...args) => {
      if (fails && ++reads === 2) throw Object.assign(new Error("Wait for the next poll."), { status: 502 })
      return works(...args)
    }
    const polls = []
    for (const minutes of [1, 2, 3, 240]) polls.push((await w.poll(NOW + minutes * 60_000)).wakes.flatMap(wake => wake.events.map(event => [event.why, event.carryOn?.id])))
    const offer = labels.length ? [] : [["carry on", shaOf(1)]]
    assert.deepEqual(polls, fails ? [[], offer, [], []] : [offer, [], [], []], `${labels.length} labels, ${fails}`)
  }
})

test("a takeover of the drain's claim first seen in a failed poll is told by the next, or gives way to what a person says since", async () => {
  for (const labels of [[], [{ name: "drain: triaged" }]]) for (const answered of [false, true]) {
    const said = []
    const taken = ouroPrPost(2, `Taken over by peer from ${owner.claimAs}: it stopped.`, "claim: peer", T(1))
    const w = await gitWorld([unassigned(8, T(0))], { 9: [claimPost(1, owner.claimAs, T(1)), taken] }, { 9: said })
    w.listChanges()
    await w.poll()
    const opened = unassigned(9, T(1), { labels })
    w.issues.push(opened)
    const works = w.api.claimRefs
    let reads = 0
    w.api.claimRefs = async (...args) => {
      if (++reads === 2) throw Object.assign(new Error("Wait for the next poll."), { status: 502 })
      return works(...args)
    }
    const polls = [await w.poll(NOW + 60_000)]
    if (answered) {
      said.push(personSays(20, T(2)))
      Object.assign(opened, { comments: 1, updated_at: T(2) })
    }
    for (const minutes of [2, 3, 240]) polls.push(await w.poll(NOW + minutes * 60_000))
    const why = answered ? "comment 20 by person" : `comment ${shaOf(2)} by maintainer`
    assert.deepEqual(polls.map(({ wakes }) => wakes.flatMap(wake => wake.events.map(event => event.why))), [[], [why], [], []], `${labels.length} labels, ${answered}`)
  }
})

// Opened, claimed and perhaps released between two polls, so the drain first sees it in the poll that fails.
for (const [state, claims, { assigned, news = [] }] of [
  ["claimed by a peer", [claimPost(1, "peer", T(1))], {}],
  ["claimed by the drain", [claimPost(1, owner.claimAs, T(1))], {}],
  ["released and free", [claimPost(1, "peer", T(1)), releasePost(2, "peer", T(1))], { news: ["released"] }],
  ["released and assigned", [claimPost(1, "peer", T(1)), releasePost(2, "peer", T(1))], { assigned: true }],
]) for (const place of ["git", "comments"]) test(`what a person does to an issue first seen ${state} in a failed poll is told once (${place})`, async () => {
  for (const labels of [[], [{ name: "drain: triaged" }]]) for (const [change, why] of Object.entries({ comment: "comment 20 by person", title: "title or body edited", body: "title or body edited" })) {
    const name = `${labels.length} labels, ${change}`
    const said = place === "git" ? [] : [...claims]
    const w = await gitWorld([{ ...issue(8, T(0)), comments: 0 }], place === "git" ? { 5: claims } : {}, { 5: said })
    w.listChanges()
    await w.poll()
    const opened = { ...issue(5, T(1)), state: "open", labels, comments: said.length, assignees: assigned ? [{ login: "sam" }] : [] }
    w.issues.push(opened)
    const works = w.api.claimRefs
    let reads = 0
    w.api.claimRefs = async (...args) => {
      if (++reads === 2) throw Object.assign(new Error("Wait for the next poll."), { status: 502 })
      return works(...args)
    }
    const out = [await w.poll(NOW + 60_000)]
    assert.equal(out[0].errors.length, 1, name)
    if (change === "comment") {
      said.push({ id: 20, body: "Still broken.", created_at: T(2), updated_at: T(2), user: { login: "person" } })
      opened.comments = said.length
    } else opened[change] = "Edited"
    opened.updated_at = T(2)
    for (const minutes of [2, 3, 4, 240]) out.push(await w.poll(NOW + minutes * 60_000))
    const events = out.flatMap(({ wakes }) => wakes.flatMap(wake => wake.events)).filter(event => event.number === 5)
    assert.equal(events.filter(event => event.why === why).length, 1, `${name}: ${JSON.stringify(events)}`)
    assert.equal(events.some(event => event.released), news.includes("released"), name)
    assert.deepEqual(events.map(event => event.why).filter(reason => ![why, "released"].includes(reason)), [], name)
  }
})

for (const [name, { assigned, then, offered }] of Object.entries({
  "is offered on the next poll, though the issue hasn't changed": { offered: true },
  "isn't once somebody was assigned after it": { assigned: T(3) },
  "is offered when an assignment in the same second has ended": { assigned: T(2), offered: true },
  "isn't once a claim in git follows": { then: commits => commits.push(claimPost(3, "peer", T(3))) },
  "is offered while GitHub refuses the list": { then: (_, w) => { w.unlisted = 403 }, offered: true },
  "isn't while GitHub refuses the list and a claim follows": { then: (commits, w) => { w.unlisted = 403; commits.push(claimPost(3, "peer", T(3))) } },
  "isn't while a commit after it can't be read": { then: async (commits, w) => {
    commits.push(claimPost(3, "peer", T(3)))
    w.api.keptClaims = async () => new Map()
    await w.poll()
    w.unlisted = 403
    w.issues[0].updated_at = T(4)
  } },
})) test(`work released in git ${name}`, async () => {
  const commits = { 7: [claimPost(1, owner.claimAs, T(0))] }
  const w = await gitWorld([{ ...issue(7, T(0)), state: "open", labels: [], assignees: [], comments: 0 }], commits)
  w.listChanges()
  await w.poll()
  commits[7].push(releasePost(2, owner.claimAs, T(2)))
  w.events = async () => assigned ? [{ event: "assigned", created_at: assigned }] : []
  const offers = async () => (await w.poll()).wakes.flatMap(wake => wake.events.filter(event => event.released).map(event => event.number))
  assert.deepEqual(await offers(), [])
  await then?.(commits[7], w)
  assert.deepEqual(await offers(), offered ? [7] : [])
})

test("a claim in git counts on an issue GitHub doesn't list as changed, and so do its release and its later text", async () => {
  const commits = {}
  const w = await gitWorld([{ ...issue(7, T(0)), comments: 0 }], commits)
  await w.poll()
  w.listChanges()
  w.issues.push({ ...issue(9, T(1)), comments: 0 })
  w.refuse = "no answer"
  await w.poll()
  assert.deepEqual(w.state().pending.map(event => event.why), ["new issue"])
  commits[9] = [claimPost(1, "peer", T(2))]
  w.refuse = "no answer"
  await w.poll()
  assert.deepEqual([w.state().seen["9"].claimed, w.state().pending.filter(event => event.why === "new issue")], [true, []])
  commits[9].push(releasePost(2, "peer", T(3)))
  w.refuse = null
  await w.poll()
  assert.equal(w.state().history.at(-1).why, `comment ${shaOf(2)} by maintainer`)
  commits[7] = [claimPost(3, owner.claimAs, T(4))]
  await w.poll()
  assert.equal(w.state().seen["7"].claim.id, shaOf(3))
  // A full read of an issue nothing else happened to keeps it.
  delete w.api.changedIssues
  await w.poll()
  assert.equal(w.state().seen["7"].claim.id, shaOf(3))
})

test("a pull request the drain's claim in git names doesn't wake it when its mention comes on a later poll", async () => {
  const commits = {}
  const w = await gitWorld([{ ...issue(7, T(0)), comments: 0 }], commits)
  await w.poll()
  commits[7] = [claimPost(1, owner.claimAs, T(1))]
  commits[7].push(about(2, "says", 1, T(1), `${commits[7][0].body}\n\nPull request: https://github.com/acme/widgets/pull/43\n${DRAIN_STATUS_MARKER}`))
  await w.poll()
  let source = 43
  w.timeline = async () => [{ event: "cross-referenced", created_at: w.issues[0].updated_at, source: { issue: { number: source, pull_request: {} } } }]
  w.pull = async () => ({ head: { ref: "fix-it" } })
  w.issues[0].updated_at = T(3)
  assert.deepEqual((await w.poll()).wakes, [])
  source = 44
  w.issues[0].updated_at = T(4)
  assert.equal((await w.poll()).wakes[0].events[0].why, "cross-reference from acme/widgets#44")
})

test("an issue with comments whose claims in git can't be read is told as new once they can", async () => {
  const w = await gitWorld([issue(8, T(0))], { 9: [releasePost(1, "peer", T(0))] }, { 9: [{ id: 5, body: "It also fails on Linux.", created_at: T(1), updated_at: T(1), user: { login: "reporter" } }] })
  await w.poll()
  const read = w.api.keptClaims
  w.api.keptClaims = async () => new Map()
  w.issues.push({ ...issue(9, T(1)), comments: 1 })
  assert.deepEqual((await w.poll()).wakes, [])
  w.api.keptClaims = read
  assert.deepEqual((await w.poll()).wakes[0].events.map(event => [event.number, event.why]), [[9, "new issue"]])
})

test("an issue whose claims in git can't be read waits for the next poll, and the others go on", async () => {
  const w = await gitWorld([claimedIssue(T(0)), issue(8, T(0))], { 9: [releasePost(1, "peer", T(0))] })
  await w.poll()
  const read = w.api.keptClaims
  w.api.keptClaims = async (...args) => { const kept = await read(...args); kept.delete(9); return kept }
  w.issues.push(issue(9, T(1)), issue(10, T(1)))
  const held = await w.poll()
  assert.deepEqual(held.wakes[0].events.map(event => event.number), [10])
  assert.deepEqual(held.errors.map(error => error.code), ["drains_claims_unread"])
  w.api.keptClaims = read
  assert.deepEqual((await w.poll()).wakes[0].events.map(event => event.number), [9])
})

test("an answer about an issue's claims that lacks the newest one waits for the next poll, and a newer one counts", async () => {
  const commits = { 7: [claimPost(1, owner.claimAs, hoursOn(0))] }
  const w = await gitWorld([claimedIssue(hoursOn(4)), issue(8, hoursOn(4))], commits)
  await w.poll()
  const takeover = ouroPrPost(2, `Taken over by peer from ${owner.claimAs}: it stopped.`, "claim: peer", hoursOn(1))
  w.newest = { 7: takeover }
  w.issues.push(issue(9, hoursOn(4)))
  const old = await w.poll()
  assert.deepEqual([old.errors.map(error => error.code), old.wakes[0].events.map(event => event.number)], [["drains_claims_unread"], [9]])
  assert.ok(w.state().seen["7"].claimRef === shaOf(1), "not marked read")
  commits[7].push(takeover)
  w.newest = { 7: commits[7][0] }
  delete w.state().seen["7"]
  w.issues[0].updated_at = hoursOn(4.1)
  assert.deepEqual((await w.poll()).errors, [])
  assert.deepEqual([w.state().seen["7"].claim, w.state().seen["7"].claimed], [undefined, true])
})

test("a repository without commits has no claims in git, and one that won't list them says so on each wake", async () => {
  const w = await gitWorld([issue(7, T(0))], {})
  w.unlisted = 409
  await w.poll()
  w.issues.push(issue(8, T(1)))
  const empty = await w.poll()
  assert.deepEqual([empty.errors, empty.wakes[0].events.map(event => event.number)], [[], [8]])
  assert.doesNotMatch(empty.wakes[0].message + empty.status.join(), /can't be read/u)
  for (w.unlisted of [403, 404]) {
    const number = w.unlisted
    w.issues.push(issue(number, T(2)))
    const refused = await w.poll()
    assert.deepEqual([refused.errors, refused.wakes[0].events.map(event => event.number)], [[], [number]])
    assert.match(refused.wakes[0].message, new RegExp(`gh ouro-pr status <issue link>.*kept in git in acme/widgets can't be read \\(.*${number}`, "u"))
    assert.match(refused.status.join(), /kept in git in acme\/widgets can't be read/u)
  }
  w.unlisted = null
  w.issues.push(issue(9, T(3)))
  assert.doesNotMatch((await w.poll()).wakes[0].message, /can't be read/u)
  w.unlisted = 403
  w.unlistedHeaders = { "x-ratelimit-remaining": "0" }
  w.issues.push(issue(10, T(4)))
  assert.deepEqual((await w.poll()).wakes, [], "a used-up limit pauses the drain, as for its other reads")
})

test("claims already found in git stay when the list is refused", async () => {
  const w = await gitWorld([claimedIssue(hoursOn(4)), issue(8, hoursOn(4))], { 7: [claimPost(1, owner.claimAs, hoursOn(0))] })
  await w.poll()
  w.unlisted = 403
  w.issues.push(issue(9, hoursOn(4)))
  const [wake] = (await w.poll()).wakes
  assert.deepEqual(wake.events.filter(event => event.carryOn).map(event => event.number), [7])
})

test("while GitHub refuses claims in git, news on a claimed issue still wakes the drain once, and the claim it last read stands", async () => {
  for (const code of [403, 404]) {
    const commits = { 7: [claimPost(1, "peer", T(0))], 8: [claimPost(3, owner.claimAs, T(0))] }
    const comments = { 7: [], 8: [] }
    const w = await gitWorld([claimedIssue(T(0)), { ...claimedIssue(T(0)), number: 8 }], commits, comments)
    await w.poll()
    const read = w.api.keptClaims
    let reads = 0
    w.api.keptClaims = async (repo, numbers, affordable, once) => {
      reads++
      assert.equal(once, true, "one question for a batch, never one an issue")
      return new Map()
    }
    w.listChanges()
    w.unlisted = code
    comments[7] = [{ ...claimPost(20, "x", T(1)), body: "Please look at this, it is urgent.", user: { login: "person" } }]
    w.issues[0] = claimedIssue(T(1), { comments: 1 })
    // Each poll looks back a little before the newest change, so that has to be another issue's.
    w.issues.push({ ...issue(6, T(40)), comments: 0 })
    const told = await w.poll()
    assert.deepEqual([told.errors, told.wakes[0].events.filter(event => !event.carryOn).map(event => event.number)], [[], [7, 6]])
    assert.match(told.wakes[0].message, /can't be read/u)
    const after = reads
    for (let i = 0; i < 4; i++) {
      const quiet = await w.poll()
      assert.deepEqual([quiet.errors, quiet.wakes], [[], []])
    }
    assert.equal(reads, after, "quiet polls don't ask again")
    assert.deepEqual([w.state().seen["7"].claimed, w.state().seen["7"].claim, w.state().seen["8"].claim.id], [true, undefined, shaOf(3)])
    commits[7].push(releasePost(2, "peer", T(2)))
    w.api.keptClaims = read
    w.unlisted = null
    assert.deepEqual((await w.poll()).wakes[0].events.filter(event => !event.carryOn).map(event => [event.number, event.why]), [[7, `comment ${shaOf(2)} by maintainer`]])
    assert.deepEqual((await w.poll()).wakes, [])
  }
})

test("an issue whose claim in git was listed and never read isn't offered while GitHub refuses claims, and is judged afterwards", async () => {
  const commits = { 9: [claimPost(1, "peer", T(1))] }
  const w = await gitWorld([issue(8, T(0))], commits)
  await w.poll()
  const read = w.api.keptClaims
  w.api.keptClaims = async () => new Map()
  w.issues.push({ ...issue(9, T(1)), comments: 0 })
  assert.deepEqual((await w.poll()).errors.map(error => error.code), ["drains_claims_unread"])
  w.unlisted = 403
  const refused = await w.poll()
  assert.deepEqual([refused.errors, refused.wakes], [[], []])
  assert.equal(w.state().seen["9"].claimed, true)
  assert.deepEqual((await w.poll()).wakes, [])
  commits[9].push(releasePost(2, "peer", T(2)))
  w.api.keptClaims = read
  w.unlisted = null
  assert.deepEqual((await w.poll()).wakes[0].events.map(event => event.number), [9])
})

for (const comments of [0, 1]) test(`an issue first seen with a claim in git while GitHub refuses claims is told once it's free (${comments} comments)`, async () => {
  const commits = { 9: [claimPost(1, "peer", T(0))] }
  const w = await gitWorld([issue(8, T(0))], commits, { 9: comments ? [{ id: 5, body: "It also fails on Linux.", created_at: T(1), updated_at: T(1), user: { login: "reporter" } }] : [] })
  await w.poll()
  const read = w.api.keptClaims
  w.api.keptClaims = async () => new Map()
  w.unlisted = 403
  w.issues.push({ ...issue(9, T(1)), comments })
  assert.deepEqual((await w.poll()).wakes, [])
  assert.equal(w.state().seen["9"].claimed, true)
  commits[9].push(releasePost(2, "peer", T(2)))
  w.api.keptClaims = read
  w.unlisted = null
  assert.deepEqual((await w.poll()).wakes[0].events.map(event => [event.number, event.why]), [[9, "new issue"]])
  assert.deepEqual((await w.poll()).wakes, [])
})

test("while GitHub refuses claims in git, the drain's own work stays in its wakes though its newest claim was never read", async () => {
  const taken = ouroPrPost(2, `Taken over by peer from ${owner.claimAs}: it stopped.`, "claim: peer", T(1))
  for (const where of ["git", "comment"]) for (const newest of [claimPost(2, owner.claimAs, T(1)), taken]) {
    const first = claimPost(1, owner.claimAs, T(0))
    const inGit = where === "git"
    const commits = { 7: inGit ? [first] : [] }
    if (!inGit) delete commits[7]
    const w = await gitWorld([claimedIssue(T(0), { comments: inGit ? 0 : 1 })], commits, inGit ? {} : { 7: [first] })
    await w.poll()
    w.listChanges()
    const read = w.api.keptClaims
    w.api.keptClaims = async () => new Map()
    commits[7] = [...(commits[7] ?? []), newest]
    assert.deepEqual((await w.poll()).errors.map(error => error.code), ["drains_claims_unread"])
    w.unlisted = 403
    w.issues.push({ ...issue(9, T(40)), comments: 0 })
    const [wake] = (await w.poll()).wakes
    assert.deepEqual(wake.events.map(event => [event.number, Boolean(event.carryOn)]), [[7, true], [9, false]], where)
    assert.match(wake.message, /#7 \(its newest claim can't be read, so check who has it/u)
    assert.deepEqual((await w.poll()).wakes, [])
    w.api.keptClaims = read
    w.unlisted = null
    const later = (await w.poll()).wakes.flatMap(({ events }) => events.map(event => [event.number, event.why]))
    assert.deepEqual(later, newest === taken ? [[7, `comment ${shaOf(2)} by maintainer`]] : [], where)
    assert.deepEqual((await w.poll()).wakes, [])
    w.issues.push({ ...issue(10, T(41)), comments: 0 })
    const [last] = (await w.poll()).wakes
    assert.deepEqual(last.events.map(event => event.number), newest === taken ? [10] : [7, 10])
    assert.doesNotMatch(last.message, /can't be read/u)
  }
})

test("a new issue held back because its claims couldn't be read is judged as new once they can be", async () => {
  const peer = claimPost(1, "peer", T(1))
  const withdrawn = about(2, "withdraws", 1, T(2))
  for (const [name, now, offered] of [
    ["withdrawn", [peer, withdrawn], ["new issue"]],
    ["gone", null, ["new issue"]],
    ["released", [peer, releasePost(2, "peer", T(2))], ["new issue"]],
    ["the peer's", [peer], []],
    ["the drain's", [peer, withdrawn, claimPost(3, owner.claimAs, T(3))], ["your claim"]],
  ]) for (const pending of [false, true]) {
    const commits = pending ? {} : { 9: [peer, withdrawn] }
    const w = await gitWorld([issue(8, T(0))], commits)
    await w.poll()
    w.listChanges()
    const read = w.api.keptClaims
    w.api.keptClaims = async () => new Map()
    w.issues.push({ ...issue(9, T(1)), comments: 0 })
    if (pending) {
      // Offered, and claimed by somebody before the wake was delivered.
      w.refuse = "busy"
      assert.deepEqual((await w.poll()).wakes[0].events.map(event => event.number), [9])
      commits[9] = [peer]
    }
    await w.poll()
    w.unlisted = 403
    for (let i = 0; i < 2; i++) assert.deepEqual((await w.poll()).wakes, [], name)
    w.api.keptClaims = read
    w.unlisted = null
    if (now) commits[9] = now
    else delete commits[9]
    const told = (await w.poll()).wakes.flatMap(({ events }) => events)
    assert.deepEqual(told.map(event => event.number), offered.map(() => 9), `${name}, ${pending}`)
    assert.equal(Boolean(told[0]?.carryOn), name === "the drain's")
    if (offered[0] === "new issue") assert.equal(told[0].why, "new issue")
    for (let i = 0; i < 2; i++) assert.deepEqual((await w.poll()).wakes, [], name)
  }
})

test("what a person says on a held-back new issue wakes the drain once, whoever has the issue", async () => {
  const waiting = claimPost(1, owner.claimAs, T(1))
  waiting.body = waiting.body.replace("\n", "\nBlocked: the sign-in, ask Sam.\n")
  for (const claim of [claimPost(1, "peer", T(1)), waiting]) for (const when of ["before", "during", "as access returns"]) for (const what of ["comment", "title"]) {
    const name = `${claim === waiting ? "own" : "peer"}, ${when}, ${what}`
    const comments = { 9: [] }
    const w = await gitWorld([issue(8, T(0))], { 9: [claim] }, comments)
    await w.poll()
    w.listChanges()
    const read = w.api.keptClaims
    w.api.keptClaims = async () => new Map()
    w.issues.push({ ...issue(9, T(1)), comments: 0 })
    const speak = () => {
      if (what === "comment") comments[9].push({ ...claimPost(20, "x", T(3)), body: "This now loses data, please look.", user: { login: "person" } })
      w.issues[1] = { ...w.issues[1], updated_at: T(3), comments: comments[9].length, ...(what === "title" ? { title: "It loses data" } : {}) }
    }
    const told = []
    const poll = async () => told.push(...(await w.poll()).wakes.flatMap(({ events }) => events.map(event => [event.number, event.why])))
    await poll()
    if (when === "before") speak()
    w.unlisted = 403
    await poll()
    if (when === "during") speak()
    await poll()
    if (when === "as access returns") speak()
    w.api.keptClaims = read
    w.unlisted = null
    for (let i = 0; i < 4; i++) await poll()
    assert.deepEqual(told, [[9, what === "comment" ? `comment 20 by person` : "title or body edited"]], name)
  }
})

const personSays = (id, when, body = "This now loses data, please look.") => ({ id, body, created_at: when, updated_at: when, user: { login: "person" } })
const blockedOwn = (id, when) => ({ ...claimPost(id, owner.claimAs, when), body: claimPost(id, owner.claimAs, when).body.replace("\n", "\nBlocked: the sign-in, ask Sam.\n") })
const selfAssigned = when => ({ id: 1, event: "assigned", created_at: when, actor: { login: "maintainer" }, assignee: { login: "maintainer" }, assigner: { login: "maintainer" } })

// What wakes the drain about #9, first seen at T(1) when its claims can't be read. `happens` comes after that at T(3), and access returns later.
async function toldOfHeldBack({ first, happens = () => {}, how, when = "before", extra = {}, said = [] }) {
  const commits = { 9: [...first] }
  const comments = { 9: [...said] }
  const w = await gitWorld([issue(8, T(0))], commits, comments)
  await w.poll()
  w.listChanges()
  const read = w.api.keptClaims
  w.api.keptClaims = async () => new Map()
  w.issues.push({ ...issue(9, T(1)), created_at: "2026-11-13T00:00:00Z", ...extra, comments: said.length })
  const told = []
  const poll = async () => told.push(...(await w.poll()).wakes.flatMap(({ events }) => events.map(event => [event.number, event.why])))
  const change = () => {
    const fields = happens({ w, commits: commits[9], comments: comments[9] })
    if (fields) w.issues[1] = { ...w.issues[1], updated_at: T(3), ...fields, comments: comments[9].length }
  }
  await poll()
  if (when === "before") change()
  if (how === 403) {
    w.unlisted = 403
    await poll()
    if (when === "during") change()
    await poll()
  }
  w.api.keptClaims = read
  w.unlisted = null
  for (let i = 0; i < 4; i++) await poll()
  return { told, w }
}
const waysBack = [["one failed read", undefined, "before"], ["a refusal after it", 403, "before"], ["a change during the refusal", 403, "during"]]

test("an issue the released Desk held back is told after the upgrade as it would have been before", async () => {
  for (const [name, first, happens, labels, told] of [
    ["a live peer's claim", [claimPost(1, "peer", isoAt(-1))], undefined, [], []],
    ["a lapsed peer's claim", [claimPost(1, "peer", T(1))], undefined, [], ["claim lapsed"]],
    ["a comment", [claimPost(1, "peer", T(1))], personSays(20, T(3)), [], ["comment 20 by person"]],
    ["a comment on an issue the drain filed", [claimPost(1, "peer", T(1))], personSays(20, T(3)), [{ name: "drain: triaged" }], ["comment 20 by person"]],
    ["the drain's own claim", [claimPost(1, owner.claimAs, T(1))], undefined, [], ["carry on"]],
    ["nobody's claim", [claimPost(1, "peer", T(1)), about(2, "withdraws", 1, T(1))], undefined, [], ["new issue"]],
  ]) for (const unread of [false, true]) {
    const comments = { 9: [] }
    const w = await gitWorld([issue(8, T(0))], { 9: first }, comments)
    await w.poll()
    w.listChanges()
    const readAgain = failReads(w)
    w.issues.push(unassigned(9, T(1), { labels }))
    await w.poll()
    const states = readDrainStates(w.paths.state)
    states[owner.repo].seen[9].unjudged = true
    writeFileSync(w.paths.state, JSON.stringify(states))
    if (unread) assert.deepEqual(await toldBy(w), [], name)
    if (happens) {
      comments[9].push(happens)
      Object.assign(w.issues[1], { comments: 1, updated_at: T(3) })
    }
    readAgain()
    assert.deepEqual([await toldBy(w), await toldBy(w)], [told.map(why => [9, why]), []], `${name}, ${unread}`)
  }
})

for (const [way, how, when] of waysBack) {
  test(`what a person says on a held-back issue the drain filed wakes it once, never as new, whoever has the issue (${way})`, async () => {
    const label = { labels: [{ name: "drain: triaged" }] }
    for (const [holder, first, after = []] of [["peer", [claimPost(1, "peer", T(1))]], ["own", [blockedOwn(1, T(1))]], ["nobody", [claimPost(1, "peer", T(1)), about(2, "withdraws", 1, T(1))]], ["nobody since", [claimPost(1, "peer", T(1))], [about(2, "withdraws", 1, T(2))]]]) {
      for (const [filed, extra] of [["label", label], ["marker", { body: `body\n${DRAIN_STATUS_MARKER}` }], ["label removed since", label]]) {
        for (const [what, happens, why] of [
          ["comment", ({ comments }) => { comments.push(personSays(20, T(3))); return {} }, "comment 20 by person"],
          ["title", () => ({ title: "It loses data" }), "title or body edited"],
          ["description", () => ({ body: `${extra.body ?? "body"}\nIt loses data.` }), "title or body edited"],
          ["nothing", () => {}],
        ]) {
          const { told } = await toldOfHeldBack({ first, how, when, extra, happens: world => { world.commits.push(...after); const fields = happens(world); return fields && { ...fields, ...(filed === "label removed since" ? { labels: [] } : {}) } } })
          assert.deepEqual(told, why ? [[9, why]] : [], `${holder}, ${filed}, ${what}`)
        }
      }
    }
  })

  test(`what happens to a held-back issue somebody has wakes the drain once (${way})`, async () => {
    const event = (fields, name) => ({ w }) => { w.events = async (_, number) => number === 9 ? [{ id: 1, created_at: T(3), actor: { login: "person" }, ...fields }] : []; return name ? { labels: [{ name }] } : {} }
    for (const first of [[claimPost(1, "peer", T(1))], [blockedOwn(1, T(1))]]) for (const [happens, why] of [
      [event({ event: "labeled", label: { name: "bug" } }, "bug"), "labeled bug"],
      [event({ event: "assigned", assignee: { login: "sam" }, assigner: { login: "person" } }), "assigned sam"],
      [event({ ...selfAssigned(T(3)), id: 2 }), "assigned maintainer"],
      [event({ event: "reopened" }), "reopened"],
      [({ w }) => { w.timeline = async (_, number) => number === 9 ? [crossReference(T(3), sourceIssue(43, { pull_request: {} }))] : []; return {} }, "cross-reference from acme/widgets#43"],
      [({ comments }) => { comments.push(personSays(20, T(3), `Is this one stale?\n<!-- ouro-claim: ${owner.claimAs} -->`)); return {} }, "comment 20 by person"],
    ]) assert.deepEqual((await toldOfHeldBack({ first, how, when, happens })).told, [[9, why]], `${first[0].body}, ${why}`)
  })

  test(`the drain's own changes to a held-back issue never wake it (${way})`, async () => {
    const mine = claimPost(1, owner.claimAs, T(3))
    const says = { ...blockedOwn(1, T(3)), body: `Blocked: the sign-in, ask Sam.\nPull request: #43\n<!-- ouro-claim: ${owner.claimAs} -->\n${DRAIN_STATUS_MARKER}` }
    for (const [name, happens, first = [blockedOwn(1, T(1))]] of [
      ["its assignment with an unread claim", ({ w, commits }) => { commits.push({ ...blockedOwn(2, T(3)) }); w.events = async () => [selfAssigned(T(3)), labelEvent(T(3), "drain: triaged")]; return {} }],
      ["its status and claim comments", ({ comments }) => { comments.push({ ...statusComment(20, T(3)), body: says.body, created_at: T(3) }, { ...mine, id: 21, body: blockedOwn(1, T(3)).body }); return {} }],
      ["a pull request only its unread claim names", ({ w, commits }) => { commits.push({ ...says, id: 2 }); w.timeline = async () => [crossReference(T(3), sourceIssue(43, { pull_request: {} }))]; return {} }],
    ]) assert.deepEqual((await toldOfHeldBack({ first, how, when, happens })).told, [], name)
  })

  test(`a takeover of the drain's claim is told once when both are first read together (${way})`, async () => {
    const mine = claimPost(1, owner.claimAs, T(0))
    const taken = ouroPrPost(2, `Taken over by peer from ${owner.claimAs}: it stopped.`, "claim: peer", T(1))
    const again = ouroPrPost(3, "Taken over by other from peer: it stopped.", "claim: other", T(1))
    for (const labels of [[], [{ name: "drain: triaged" }]]) {
      const tell = async options => (await toldOfHeldBack({ how, when, extra: { labels }, ...options })).told
      const by = id => [[9, `comment ${id} by maintainer`]]
      assert.deepEqual(await tell({ first: [mine], happens: ({ commits }) => { commits.push(taken) } }), by(shaOf(2)), "after first sight")
      assert.deepEqual(await tell({ first: [mine, taken] }), by(shaOf(2)), "before it")
      assert.deepEqual(await tell({ first: [mine, taken, again] }), by(shaOf(2)), "and taken over again")
      assert.deepEqual(await tell({ first: [claimPost(3, "peer", T(1))], said: [mine, taken] }), [], "both in comments")
      assert.deepEqual(await tell({ first: [claimPost(3, "peer", T(1))], said: [blockedOwn(1, T(0))], happens: ({ comments }) => { comments.push({ ...taken, created_at: T(3), updated_at: T(3) }); return {} } }), by(2), "in a later comment")
      const back = ouroPrPost(3, `Taken over by ${owner.claimAs} from peer: back.`, `claim: ${owner.claimAs}`, T(1))
      back.body = back.body.replace("\n", "\nBlocked: the sign-in, ask Sam.\n")
      assert.deepEqual(await tell({ first: [mine, taken, back] }), [], "and taken back")
    }
  })
}

test("a held-back issue whose claim in a comment is the drain's is offered as its claim once, and later news still wakes it", async () => {
  for (const how of [undefined, 403]) {
    const { told, w } = await toldOfHeldBack({ how, first: [claimPost(3, owner.claimAs, T(1))], said: [claimPost(1, owner.claimAs, T(1))],
      happens: ({ w }) => { w.timeline = async (_, number) => number === 9 ? [crossReference(T(3), sourceIssue(43))] : []; return {} } })
    assert.deepEqual(told, how ? [[9, "carry on"], [9, "cross-reference from acme/widgets#43"]] : [[9, "cross-reference from acme/widgets#43"]])
    assert.equal(w.state().seen["9"].unjudged, undefined)
  }
})

test("claims that can be read while the list is still refused are judged then, and told once", async () => {
  const taken = ouroPrPost(2, `Taken over by peer from ${owner.claimAs}: it stopped.`, "claim: peer", isoAt(-1))
  for (const listed of [true, false]) for (const full of [true, false]) {
    const commits = { 7: [claimPost(1, owner.claimAs, T(0))] }
    const w = await gitWorld([claimedIssue(T(0))], commits)
    await w.poll()
    if (!full) w.listChanges()
    const read = w.api.keptClaims
    if (listed) {
      w.api.keptClaims = async () => new Map()
      commits[7].push(taken)
      await w.poll()
    }
    w.unlisted = 403
    await w.poll()
    if (!listed) commits[7].push(taken)
    w.api.keptClaims = read
    w.issues.push({ ...issue(9, T(40)), comments: 0 })
    const told = []
    for (let i = 0; i < 5; i++) {
      if (i === 3) w.unlisted = null
      told.push(...(await w.poll()).wakes.flatMap(({ events }) => events.map(event => [event.number, event.why])))
    }
    assert.deepEqual(told.sort(), [[7, `comment ${shaOf(2)} by maintainer`], [9, "new issue"]], `listed ${listed}, full ${full}`)
  }
  const w = await gitWorld([issue(8, T(0))], { 9: [claimPost(1, "peer", T(1)), about(2, "withdraws", 1, T(2))] })
  await w.poll()
  const read = w.api.keptClaims
  w.api.keptClaims = async () => new Map()
  w.issues.push({ ...issue(9, T(1)), comments: 0 })
  await w.poll()
  w.unlisted = 403
  assert.deepEqual((await w.poll()).wakes, [])
  w.api.keptClaims = read
  const told = []
  for (let i = 0; i < 4; i++) {
    if (i === 2) w.unlisted = null
    told.push(...(await w.poll()).wakes.flatMap(({ events }) => events.map(event => [event.number, event.why])))
  }
  assert.deepEqual(told, [[9, "new issue"]])
})

test("a claim judged while the list is refused is read once, and a later one is noticed when the list is back", async () => {
  const commits = { 7: [claimPost(1, owner.claimAs, T(0))] }
  const w = await gitWorld([claimedIssue(T(0))], commits)
  await w.poll()
  w.listChanges()
  w.unlisted = 403
  commits[7].push(ouroPrPost(2, `Taken over by peer from ${owner.claimAs}: it stopped.`, "claim: peer", T(1)))
  w.issues[0] = claimedIssue(T(2))
  w.issues.push({ ...issue(6, T(40)), comments: 0 })
  const read = w.api.keptClaims
  let reads = 0
  w.api.keptClaims = (...args) => { reads++; return read(...args) }
  assert.equal((await w.poll()).wakes[0].events[0].why, `comment ${shaOf(2)} by maintainer`)
  for (let i = 0; i < 5; i++) assert.deepEqual((await w.poll()).wakes, [])
  assert.equal(reads, 1)
  w.unlisted = null
  assert.deepEqual([(await w.poll()).wakes, reads], [[], 1])
  commits[7].push(releasePost(3, "peer", T(4)))
  assert.equal((await w.poll()).wakes[0].events[0].why, `comment ${shaOf(3)} by maintainer`)
})

const unassigned = (number, when, extra = {}) => ({ ...issue(number, when), created_at: "2026-11-13T00:00:00Z", state: "open", labels: [], assignees: [], comments: 0, ...extra })
const failReads = w => {
  const read = w.api.keptClaims
  w.api.keptClaims = async () => new Map()
  return () => { w.api.keptClaims = read }
}
const toldBy = async w => (await w.poll()).wakes.flatMap(({ events }) => events.map(event => [event.number, event.why]))

for (const drain of [DRAIN, owner]) {
  const who = drain.claimAs ?? "unnamed"

  test(`released work is offered until somebody claims it, wherever each claim and release is kept (${who})`, async () => {
    for (const claimIn of ["comments", "git"]) for (const releaseIn of ["comments", "git"]) for (const nextIn of ["comments", "git"]) for (const known of [true, false]) {
      const commits = {}
      const comments = { 7: [] }
      const w = await gitWorld([unassigned(7, T(0)), unassigned(8, T(0))], commits, comments, drain)
      const put = (where, entry) => {
        if (where === "git") return (commits[7] ??= []).push(entry)
        comments[7].push(entry)
        w.issues[0] = { ...w.issues[0], updated_at: entry.created_at, comments: comments[7].length }
      }
      const name = `claimed in ${claimIn}, released in ${releaseIn}, claimed again in ${nextIn}, ${known ? "seen claimed" : "seen released"}`
      const offers = async () => (await toldBy(w)).filter(([, why]) => why === "released")
      put(claimIn, claimPost(1, "peer", T(0)))
      if (known) await w.poll()
      w.api.get = async route => ({ body: w.issues.find(item => route.endsWith(`/${item.number}`)) })
      put(releaseIn, releasePost(2, "peer", T(2)))
      assert.deepEqual(await offers(), [], name)
      w.listChanges()
      for (let i = 0; i < 2; i++) assert.deepEqual(await offers(), [[7, "released"]], name)
      put(nextIn, claimPost(3, "other", T(4)))
      const readAgain = failReads(w)
      if (commits[7]) assert.deepEqual(await offers(), [], `${name}, unread`)
      readAgain()
      for (let i = 0; i < 3; i++) assert.deepEqual(await offers(), [], name)
    }
  })

  test(`a wake that offers released work says when claims in git can't be read (${who})`, async () => {
    for (const status of drain.claimAs ? [403] : [403, 502]) {
      const w = await gitWorld([unassigned(7, T(2), { comments: 2 })], {}, { 7: [claimPost(1, "peer", T(0)), releasePost(2, "peer", T(2))] }, drain)
      w.unlisted = status
      await w.poll()
      w.listChanges()
      const { wakes: [wake], status: lines } = await w.poll()
      assert.deepEqual(wake.events.map(event => event.why), ["released"])
      for (const text of [wake.message, lines.join()]) assert.match(text, /kept in git in acme\/widgets can't be read/u)
    }
  })

  test(`a failed read of a new issue's claims changes nothing the drain is told about released work on hold (${who})`, async () => {
    for (const [hold, extra, end] of [
      ["assigned", { assignees: [{ login: "sam" }] }, { assignees: [] }],
      ["a person's stop", { body: "Do not work on this issue." }, { body: "Go on." }],
      ["blocked", { body: "Blocked: the vendor." }, { body: "The vendor answered." }],
    ]) {
      const told = {}
      for (const way of ["read", "one failed read", "a refusal after it"]) {
        const w = await gitWorld([unassigned(8, T(0))], { 9: [claimPost(1, "peer", T(0)), releasePost(2, "peer", T(1))] }, {}, drain)
        await w.poll()
        w.listChanges()
        w.issues.push(unassigned(9, T(2), extra))
        if (hold === "assigned") w.events = async (_, number) => number === 9 ? [{ id: 2, event: "assigned", created_at: T(2), actor: { login: "person" }, assignee: { login: "sam" }, assigner: { login: "person" } }] : []
        const readAgain = failReads(w)
        if (way !== "read") assert.deepEqual(await toldBy(w), [], `${hold}, ${way}`)
        if (way === "a refusal after it") {
          w.unlisted = 403
          assert.deepEqual(await toldBy(w), [], `${hold}, ${way}`)
        }
        readAgain()
        w.unlisted = null
        for (let i = 0; i < 3; i++) assert.deepEqual(await toldBy(w), [], `${hold}, ${way}`)
        w.issues[1] = { ...w.issues[1], ...end, updated_at: T(5) }
        w.events = async (_, number) => number === 9 && hold === "assigned" ? [{ id: 1, event: "unassigned", created_at: T(5), actor: { login: "person" }, assignee: { login: "sam" }, assigner: { login: "person" } }] : []
        told[way] = [await toldBy(w), await toldBy(w)]
      }
      // An issue somebody was assigned to since its release isn't released work again when they leave it.
      const after = hold === "assigned" ? [[[9, "unassigned sam"]], []] : [[[9, "title or body edited"]], [[9, "released"]]]
      for (const [way, news] of Object.entries(told)) assert.deepEqual(news, after, `${hold}, ${way}`)
    }
  })

  test(`somebody assigned in the same second as a release kept in git keeps it from being offered (${who})`, async () => {
    const w = await gitWorld([unassigned(8, T(0))], { 9: [claimPost(1, "peer", T(0)), releasePost(2, "peer", T(1))] }, {}, drain)
    await w.poll()
    w.listChanges()
    const event = (id, name, at) => ({ id, event: name, created_at: at, actor: { login: "person" }, assignee: { login: "sam" }, assigner: { login: "person" } })
    w.issues.push(unassigned(9, T(1), { assignees: [{ login: "sam" }] }))
    w.events = async (_, number) => number === 9 ? [event(1, "assigned", T(1))] : []
    assert.deepEqual(await toldBy(w), [])
    w.issues[1] = { ...w.issues[1], assignees: [], updated_at: T(5) }
    w.events = async (_, number) => number === 9 ? [event(1, "assigned", T(1)), event(2, "unassigned", T(5))] : []
    const told = [await toldBy(w), await toldBy(w)].flat()
    assert.ok(told.every(([, why]) => why !== "released"), JSON.stringify(told))
  })

  test(`released work isn't offered while its claims can't be read, and is again once it's known to be free (${who})`, async () => {
    for (const status of drain.claimAs ? [403] : [403, 502]) for (const taken of [true, false]) for (const back of ["commits", "list and commits"]) {
      const name = `${status}, ${taken ? "taken" : "free"}, ${back} back`
      const commits = { 7: [claimPost(1, "peer", T(0)), releasePost(2, "peer", T(0))] }
      const w = await gitWorld([unassigned(7, T(0))], commits, {}, drain)
      await w.poll()
      w.listChanges()
      assert.deepEqual(await toldBy(w), [[7, "released"]])
      w.unlisted = status
      const readAgain = failReads(w)
      if (taken) commits[7].push(claimPost(3, "other", T(3)))
      w.issues.push(unassigned(8, T(40)))
      assert.deepEqual(await toldBy(w), [[8, "new issue"]], name)
      for (let i = 0; i < 2; i++) assert.deepEqual(await toldBy(w), [], name)
      readAgain()
      if (back !== "commits") w.unlisted = null
      const offers = [await toldBy(w), await toldBy(w)].flat().filter(([, why]) => why === "released")
      assert.deepEqual(offers, taken ? [] : [[7, "released"], [7, "released"]], name)
    }
  })
}

test("a drain without a name is told once of a new issue somebody claimed in git, though its claims couldn't be read at first", async () => {
  for (const how of [undefined, 403]) for (const gone of [false, true]) {
    const commits = { 9: [claimPost(1, "peer", T(1))] }
    const w = await gitWorld([unassigned(8, T(0))], commits, {}, DRAIN)
    await w.poll()
    w.listChanges()
    const readAgain = failReads(w)
    w.issues.push(unassigned(9, T(1)))
    assert.deepEqual(await toldBy(w), [])
    if (how) {
      w.unlisted = how
      assert.deepEqual(await toldBy(w), [])
    }
    readAgain()
    w.unlisted = null
    if (gone) delete commits[9]
    assert.deepEqual([await toldBy(w), await toldBy(w)], [[[9, "new issue"]], []], `${how}, ${gone}`)
    commits[9] = [claimPost(1, "peer", T(1)), claimPost(2, "peer", T(3))]
    assert.deepEqual(await toldBy(w), [], "a claim is no news to it")
  }
})

test("claims in git come from one GraphQL read, over REST where that has no whole answer, and are left out when neither says", async () => {
  const rest = []
  const claim = claimPost(1, "peer", T(0), "somebody")
  const answers = { 2: () => Response.json(asRest([claim])), 3: () => Response.json({}, { status: 404 }), 4: () => Response.json({}, { status: 403 }) }
  let data = { data: { repository: { i1: { history: asGraphql([claim]) }, i2: null, i3: null, i4: null, i5: null } }, errors: [2, 3, 4].map(n => ({ path: ["repository", `i${n}`] })) }
  const api = await gitApi(url => {
    if (isGraphql(url)) return data ? Response.json(data) : Response.json({}, { status: 403 })
    const number = /ouro-claims\/(\d+)&/u.exec(url)[1]
    rest.push(Number(number))
    return answers[number]()
  })
  const kept = await api.keptClaims(DRAIN.repo, [1, 2, 3, 4, 5])
  assert.deepEqual([...kept].map(([number, { claims }]) => [number, claims.map(({ id, user }) => [id, user.login])]).sort(), [[1, [[shaOf(1), "somebody"]]], [2, [[shaOf(1), "somebody"]]], [3, []], [5, []]])
  assert.deepEqual(rest, [2, 3, 4])
  data = null
  assert.deepEqual([...(await api.keptClaims(DRAIN.repo, [2, 4])).keys()], [2])
  assert.deepEqual([...(await api.keptClaims(DRAIN.repo, [3], () => false)).keys()], [3])
  data = { data: { repository: { i4: { history: { pageInfo: { hasNextPage: false }, nodes: [null] } }, i5: null } } }
  assert.deepEqual([...(await api.keptClaims(DRAIN.repo, [4, 5])).keys()], [5], "a malformed answer is unread, and the others count")
})

test("claims in git are unread when a commit lacks its id, author, date or text, and count under its author's name when no account is known", async () => {
  const claims = [claimPost(1, "peer", T(0)), claimPost(2, "other", T(1)), about(3, "says", 2, T(2), "newer")]
  for (const graphql of [true, false]) {
    let commits
    const api = await gitApi(url => isGraphql(url) ? Response.json({ data: { repository: { i1: { history: { ...asGraphql([]), nodes: commits } } } } }) : Response.json(commits))
    const read = async edit => {
      commits = graphql ? asGraphql(claims).nodes : asRest(claims)
      edit(commits[0])
      return (await api.keptClaims(DRAIN.repo, [1], () => graphql, graphql)).get(1)?.claims.map(({ user, body }) => [user.login, body])
    }
    const [first, second] = [["maintainer", claims[0].body], ["maintainer", "newer"]]
    assert.deepEqual(await read(() => {}), [first, second], "a newer text replaces its own claim's only")
    const broken = graphql
      ? [{ oid: "short" }, { author: null }, { committedDate: null }, { message: null }]
      : [{ sha: "short" }, { author: null, commit: { message: "x", committer: { date: T(2) } } }, { commit: null }, { commit: { message: "x" } }, { commit: { committer: { date: T(2) } } }]
    for (const change of broken) assert.equal(await read(commit => Object.assign(commit, change)), undefined, JSON.stringify(change))
    commits = null
    const unknown = graphql ? { message: "a claim", author: { name: "Somebody", user: null } } : { commit: { message: "a claim", committer: { date: T(2) }, author: { name: "Somebody" } }, author: null }
    assert.deepEqual((await read(commit => Object.assign(commit, unknown))).at(-1), ["Somebody", "a claim"])
  }
})

test("reading claims in git over REST stops once GitHub's limit is used up, and says so", async () => {
  for (const [status, headers] of [[429, {}], [403, { "x-ratelimit-remaining": "0" }]]) {
    let calls = 0
    const api = await gitApi(() => { calls++; return Response.json({}, { status, headers }) })
    const kept = await api.keptClaims(DRAIN.repo, [1, 2, 3, 4, 5, 6], () => false)
    assert.deepEqual([calls, kept.size, kept.refused.code], [1, 0, "drains_rate_limited"])
  }
  let calls = 0
  const api = await gitApi(() => { calls++; return Response.json([], { headers: { "x-ratelimit-remaining": "3", "x-ratelimit-limit": "5000", "x-ratelimit-reset": String(Date.now() / 1000 + 600) } }) })
  await api.keptClaims(DRAIN.repo, [1, 2, 3, 4, 5, 6], () => false)
  assert.equal(calls, 1, "the reserve is kept for the other drains")
})

test("a claim in git is found however many commits came after it, and a later page that fails is never no claims", async () => {
  const claim = claimPost(1, "peer", T(0))
  const says = text => about(2, "says", 1, T(1), text)
  for (const count of [100, 101, 250]) {
    const commits = [claim, ...Array.from({ length: count - 1 }, (_, i) => says(i === count - 2 ? "the newest" : "an old one"))]
    let failing = null
    const api = await gitApi(url => {
      if (isGraphql(url)) return Response.json({ data: { repository: { i1: { history: asGraphql(commits) } } } })
      const page = Number(new URL(url).searchParams.get("page"))
      if (page === 2 && failing) return Response.json({}, { status: failing })
      const rows = asRest(commits)
      return Response.json(rows.slice((page - 1) * 100, page * 100), { headers: rows.length > page * 100 ? { link: '<next>; rel="next"' } : {} })
    })
    const kept = async () => (await api.keptClaims(DRAIN.repo, [1])).get(1)?.claims
    assert.deepEqual((await kept()).map(({ id, body, created_at }) => [id, body, created_at]), [[shaOf(1), "the newest", T(0)]], String(count))
    for (failing of count > 100 ? [404, 409, 502] : []) assert.equal(await kept(), undefined, `${count}, ${failing}`)
    failing = null
    commits.push(about(3, "withdraws", 1, T(2)))
    assert.deepEqual(await kept(), [], `${count}, then withdrawn`)
  }
})

test("the drain's own gh ouro-pr comments don't wake it, and a peer's under the same login do", async () => {
  const w = await world([{ ...issue(7, T(0)), comments: 0 }], { drain: owner })
  await w.poll()
  w.api.claimChecks = async (_, candidates) => new Map(candidates.map(item => [item.number, false]))
  const comments = [claimPost(1, owner.claimAs, T(1))]
  w.comments = async () => comments
  const self = { assigner: { login: "maintainer" }, assignee: { login: "maintainer" } }
  const events = [lifecycle("assigned", T(1), "maintainer", self)]
  w.events = async () => events
  w.issues[0] = { ...issue(7, T(1)), comments: 1 }
  assert.deepEqual((await w.poll()).wakes, [])
  comments.push(ouroPrPost(2, `Claim renewed by ${owner.claimAs}: still working on this.`, `claim: ${owner.claimAs}`, T(2)))
  w.issues[0] = { ...issue(7, T(2)), comments: 2 }
  assert.deepEqual((await w.poll()).wakes, [])
  comments.push(releasePost(3, owner.claimAs, T(3)))
  events.push(lifecycle("unassigned", T(3), "maintainer", self))
  w.issues[0] = { ...issue(7, T(3)), comments: 3 }
  assert.deepEqual((await w.poll()).wakes, [])
  comments.push(claimPost(4, "peer", T(4)))
  w.issues[0] = { ...issue(7, T(4)), comments: 4 }
  assert.deepEqual((await w.poll()).wakes[0].events.map(event => event.why), ["comment 4 by maintainer"])
})

test("an unassignment the drain's release didn't make still wakes it", async () => {
  const w = await world([{ ...issue(7, T(0)), comments: 0 }], { drain: owner })
  await w.poll()
  w.api.claimChecks = async (_, candidates) => new Map(candidates.map(item => [item.number, false]))
  w.comments = async () => [claimPost(1, owner.claimAs, T(1))]
  w.events = async () => [lifecycle("unassigned", T(1), "maintainer", { assigner: { login: "maintainer" }, assignee: { login: "maintainer" } })]
  w.issues[0] = { ...issue(7, T(1)), comments: 1 }
  assert.deepEqual((await w.poll()).wakes[0].events.map(event => event.why), ["unassigned maintainer"])
})

test("an assignment to somebody else right after the drain's claim still wakes it", async () => {
  const w = await world([{ ...issue(7, T(0)), comments: 0 }], { drain: owner })
  await w.poll()
  w.api.claimChecks = async (_, candidates) => new Map(candidates.map(item => [item.number, false]))
  w.comments = async () => [claimPost(1, owner.claimAs, T(1))]
  w.events = async () => [lifecycle("assigned", T(1), "teammate", { assigner: { login: "maintainer" }, assignee: { login: "teammate" } })]
  w.issues[0] = { ...issue(7, T(1)), comments: 1 }
  assert.deepEqual((await w.poll()).wakes[0].events.map(event => event.why), ["assigned teammate"])
})

test("every wake that can lead to work makes opening a reviewed change's pull request the drain's own step", () => {
  const event = { number: 7, title: "Index", updatedAt: T(1) }
  const due = { lookAgain: [T(1)], why: "look-again time passed" }
  const offers = {
    fresh: { ...event, why: "new issue" },
    comment: { ...event, why: "comment 41 by reader" },
    released: { ...event, why: "released", released: { id: 72, at: T(1) } },
    lapsed: { ...event, why: "claim lapsed", lapsed: "c1" },
    endedHold: { ...event, endedHolds: ["h7:publish"] },
    due: { ...event, ...due },
    releasedWithAWait: { ...event, ...due, pickupHeld: "released, not on offer: held, waiting, assigned, closed or unverified" },
    newsOnAWait: { ...event, why: "comment 41 by reader", pickupHeld: "waiting" },
    carried: { ...event, seenAt: T(2), why: "carry on", carryOn: { id: 71, at: T(0), commit: "a".repeat(40) } },
  }
  const local = { ...event, number: 8, ...due, localOnly: true }
  for (const [name, offer] of Object.entries(offers)) for (const claimAs of [undefined, owner.claimAs]) for (const events of [[offer], [offer, local], [{ ...event, number: 3, why: "new issue" }, offer]]) {
    const message = wakeMessage(DRAIN.repo, events, claimAs)
    for (const said of [
      "has read the whole of it, up to its newest commit, with nothing left to fix, opening its pull request is your step, whoever wrote it.",
      "if nobody else has the issue, no open or merged pull request from any branch already supplies the fix, and no person's stop, rule, risk or hold covers opening it.",
      "First read the issue and every comment on it, and open nothing if you can't.",
      "claim it first, and leave it if somebody else has it. If its claim says it belongs in another pull request, take it there.",
      `\`gh pr create --repo ${DRAIN.repo} --head <its branch> --title "<title>" --body-file <file>\``,
      'has refused nothing, even if its error says "permission denied"',
      "the host's policy or GitHub says this pull request may not be opened, that is a refusal and it stands.",
      '"An authorized publisher" with no name is nobody',
      "keep auto-merge off while anything holds the merge.",
      "Put these rules in the brief of each worker you start",
      "This covers every issue this message names, even one it does not offer, except those it says not to publish or to keep to local review.",
    ]) assert.equal(message.split(said).length, 2, `${name}: ${said}`)
    if (events.includes(local)) assert.match(message, /Local waits: #8[^]*For these issues, do not publish\./u, name)
    if (offer.pickupHeld) assert.match(message, /Do not start these issues from this wake[^.]*\. Opening a reviewed change's pull request, as said above, isn't starting its issue\./u, name)
    // The literal error from a tool that couldn't sign in must not also read as a refusal that stands.
    assert.doesNotMatch(message, /check still stands: do not work around it\. (?!The app's pull request tool failing as described below is not a refusal\.)/u, name)
  }
  const quiet = {
    unpublished: local,
    heldReview: { ...local, pickupHeld: "waiting" },
    heldClaim: { ...event, seenAt: T(2), why: "carry on", carryOn: { id: 71, at: T(0), waiting: true, publicationHeld: true } },
    localReview: { ...event, seenAt: T(2), why: "carry on", carryOn: { id: 71, at: T(0), localReview: true } },
  }
  for (const [name, offer] of Object.entries(quiet)) assert.doesNotMatch(wakeMessage(DRAIN.repo, [offer], owner.claimAs), /opening its pull request is your step|Opening a reviewed change's pull request/u, name)
})

test("a wake with new issues says how to claim them and what to do with finished work", async () => {
  const w = await world([], { drain: owner })
  await w.poll()
  w.issues.push(issue(9, T(1)))
  const { message } = (await w.poll()).wakes[0]
  assert.match(message, /Claim each issue and start its worker in one command: gh ouro-pr claim <issue link> --as widget-drain-<issue>-<UTC time as MMDDHHMM> --handing-out -- <the command that starts the worker>\. It lets go at once if no worker starts.*new name for each start/u)
  assert.match(message, /already built, have the worker open the pull request from that commit/u)
  assert.match(message, /Saved copy: coordinator verified transfer <SHA-256>/u)
  assert.match(message, /Only for finished work.*Ready for review:/u)
  assert.match(message, /If nobody goes on, push only if authorized, verify a successor can retrieve the work, write the step that is left there too, then run gh ouro-pr release <issue link> --as <that claim's name>, unless it waits for something you follow up yourself: then keep the claim\./u)
})

test("a carried-on claim says who opens the pull request and that a role is nobody; a wake with only new issues does not", async () => {
  const w = await world([{ ...issue(7, T(0)), comments: 1 }], { drain: owner })
  w.comments = async () => [claim(71, `Ready for review: ${work}`)]
  w.api.claimChecks = async () => new Map([[7, false]])
  const [wake] = (await w.poll()).wakes
  assert.match(wake.message, /Carry on first: #7/u)
  for (const said of [
    "If a newer claim on the issue is under another drain's or agent's name, link your saved work there for its owner, then release yours.",
    "If the only copy of the work is with its worker, save it somewhere else before anything else.",
    "For unfinished work, write the next step on the claim and end the notes with `Saved copy: <commit URL>` or `Saved copy: coordinator verified transfer <SHA-256>` on its own line. Only for finished work, use `Ready for review:` instead.",
    "If it already has a pull request, write `Pull request: <URL>` on its own line in the claim and do not open another.",
    "Once a review accepts the whole current change with nothing left to fix, you or your worker open the pull request the repository's usual way, without waiting for anyone else to.",
    "If the claim says it belongs in another pull request, take it there. Publish only a clean copy without private history.",
    "If a test needs the merge or release, or only decides when to close the issue, record it on the open issue. Use `Relates to #n` instead of `Fixes #n` and merge when everything else is clear.",
    "For an evaluation required before merging, look for its run or result first. If there is none and nothing on the issue says to wait, start it yourself the way the repository's docs say, or join the group that runs it. Those docs are enough: do not wait for anyone to authorize it unless they name who must.",
    "If you cannot run it, say why. Open the pull request with auto-merge off from the start, report the pending evaluation there and do not merge until it passes.",
    "write `Waiting for <one thing>` on its own line in the claim: `#12` or a link,",
    "A role or an approval with no name behind it, such as \"the release owner\", \"the sandbox operator\" or \"needs approval\", is nobody.",
    "If nobody and no rule asks for the approval, it is not a reason to wait. A refusal from a tool, sandbox or permission check still stands: do not work around it. The app's pull request tool failing as described below is not a refusal.",
    "Correcting the brief never overrides a hold, an explicit stop or a refusal from a tool, host or permission check. An app's pull request tool that couldn't sign in hasn't refused.",
    "If you give the work up, hand it on the same way.",
  ]) assert.ok(wake.message.includes(said), said)
  assert.doesNotMatch(wake.message, /if accepted and authorized|name the blocker|another worker has it/u)

  const fresh = [{ number: 8, title: "New", updatedAt: T(1), why: "new issue" }]
  assert.equal(wakeMessage(DRAIN.repo, fresh), ordinaryWake("#8 New (new issue)"))
  const named = wakeMessage(DRAIN.repo, fresh, owner.claimAs)
  assert.ok(named.startsWith(`${ordinaryWake("#8 New (new issue)")} Claim each issue`))
  assert.doesNotMatch(named, /you or your worker open the pull request|release owner|your brief/u)
})

test("a wake with only quiet claims has the drain check each one, and release what nobody is on", async () => {
  const w = await world([7, 8, 9].map(n => ({ ...issue(n, T(0)), comments: 1 })), { drain: owner })
  const notes = { 7: "", 8: `Ready for review: ${work}`, 9: "Blocked: Sam has to renew the certificate, asked in chat." }
  w.comments = async (_repo, n) => [claim(n * 10 + 1, notes[n]),
    ...(w.released === n ? [{ ...claim(n * 10 + 2, ""), body: "Released by widget-drain.\n\n<!-- ouro-claim-release: widget-drain -->" }] : [])]
  w.api.claimChecks = async () => new Map([[7, false], [8, false], [9, false]])
  const { message } = (await w.poll()).wakes[0]
  assert.match(message, /Carry on first: .*#8/u)
  assert.doesNotMatch(message, /Claim each issue and start/u)
  for (const said of [
    "Check that a worker or reviewer is on each claim now. This wake does not mean one is, and is no reason on its own to claim again.",
    "If a model provider refused a request on content grounds, that is not a finding that the work breaks a rule. Carry on with the rest by another route and keep the claim while someone is working. Do not resend or reword the refused request to get it past the check, or hand it to another agent or model to do that. On the issue, say what is done, what is left, which part a refusal stopped (without its private details), its category and what happens next. Keep the request ID, the raw request and the reply off it. Tell the agent that coordinates the work too.",
    "If somebody is on it, do not start another writer. Run `gh ouro-pr claim <issue link> --as <the claim's name> --renew`. In the claim's last hour, or once it has lapsed, that gives it a fresh two hours. Before then it posts nothing and says when it can: check on the worker again a minute after that time, and renew if it is still going. Never renew on a timer alone. If it refuses, read why: someone else has the issue, or it was released. If someone else has it, leave it to them. Run it without `--renew` only if nobody has the issue and the work should go on. Editing the claim does not renew it.",
    "If nobody is, start one for the step that is left: see https://github.com/ourostack/desk/blob/main/plugins/desk/docs/issue-drains.md#start-a-worker. Unless you may not push the work, save it where others can fetch it and release the claim with that step first, because the new worker gets a claim of its own in the same command. If that says someone else has the issue, leave it to them.",
    "If you will not start one now, hand it on: push only if authorized, verify that a successor can retrieve the work, write the step that is left and its commit URL on the claim, then run `gh ouro-pr release <issue link> --as <the claim's name>`. If the change is ready, put the commit on its own line as `Ready for review: <commit URL>`, in place of any transfer line, so the next claim finds it.",
    "Others cannot fetch a transfer only you hold, so do not release that claim until its commit is pushed.",
    "If a person put the work on hold or asked to wait, or a rule stops everyone, push only if authorized, verify that a successor can retrieve the work, note the hold and its `Look again by:` time on the issue, then release the claim. Offer the held work to nobody.",
    "If only another machine can do what is left, ask on the issue for a worker that can, and hand it on the same way.",
    "Keep a claim that waits for something you follow up yourself, such as an answer a person or a live worker owes you.",
  ]) assert.ok(message.includes(said), said)

  w.released = 8
  Object.assign(w.issues[1], { comments: 2, updated_at: T(1) })
  w.issues.push(issue(10, T(1)))
  const later = (await w.poll()).wakes[0]
  assert.match(later.message, /Carry on first: .*#7/u)
  assert.doesNotMatch(later.message, /Carry on first:[^.]*#8/u)
})

// Each `wake` files a new issue, so the poll always has other news to deliver.
async function acceptedWorld(notes, drain = owner) {
  const w = await world(Object.keys(notes).map(n => ({ ...issue(Number(n), T(0)), comments: 1 })), { drain })
  w.notes = notes
  w.comments = async (_, n) => [w.notes[n]].flat()
  w.api.claimChecks = async (_, candidates) => new Map(candidates.map(item => [item.number, false]))
  w.edit = (n, text, minute) => {
    w.notes[n] = claim(w.notes[n].id, text, T(minute))
    w.issues.find(item => item.number === n).updated_at = T(minute)
  }
  let next = 100
  w.wake = async at => {
    w.issues.push(issue(next++, T(0)))
    const out = await w.poll(at)
    assert.deepEqual(out.errors, [])
    return out.wakes[0]
  }
  w.carried = async at => (await w.wake(at)).events.filter(event => event.carryOn).map(event => event.number)
  assert.deepEqual((await w.poll()).wakes, [])
  return w
}
const ACCEPTED = "Review accepted at 01:00 UTC."

test("a carry wake tells the drain to correct its own narrow brief without overriding a real refusal", async () => {
  const brief = `${ACCEPTED}\nWorker: My brief doesn't cover pushing.`
  const w = await acceptedWorld({ 7: claim(71, brief) })
  const accepted = await w.wake(NOW)
  assert.match(accepted.message, /#7 \(accepted, needs a pull request;/u)
  assert.match(accepted.message, /running worker says your brief omits pushing or opening a pull request, check the recorded authority/u)
  assert.match(accepted.message, /If it covers that step, correct your brief privately with that worker: cite the authority, its source and limits/u)
  assert.match(accepted.message, /Seek approval only for a step it doesn't cover, and name that step/u)

  w.edit(7, `${brief}\nBlocked: The host also refused the push.`, 1)
  const blocked = await w.wake(NOW + 24 * HOUR)
  assert.match(blocked.message, /#7 \(blocked or waiting,/u)
  assert.doesNotMatch(blocked.message, /accepted, needs/u)
  assert.match(blocked.message, /Correcting the brief never overrides a hold, an explicit stop or a refusal from a tool, host or permission check/u)
})

test("an accepted claim with no pull request is offered once, then after an edit or a day; other claims come with every wake", async () => {
  const w = await acceptedWorld({ 7: claim(71, ACCEPTED), 8: claim(81, "Working on it.") })
  const first = await w.wake(NOW)
  assert.deepEqual(first.events.map(event => event.number), [7, 8, 100])
  assert.match(first.message, /#7 \(accepted, needs a pull request; quiet 5h\) https:\/\/github\.com\/acme\/widgets\/issues\/7#issuecomment-71, #8 \(check the handoff;/u)
  assert.deepEqual(await w.carried(NOW + 8 * 60_000), [8])
  assert.deepEqual(await w.carried(NOW + 24 * HOUR - 1), [8])
  assert.deepEqual(await w.carried(NOW + 24 * HOUR), [7, 8])
  assert.deepEqual(await w.carried(NOW + 25 * HOUR), [8])
  w.edit(7, `${ACCEPTED}\nThe clean copy is ready.`, 2)
  assert.deepEqual(await w.carried(NOW + 26 * HOUR), [8, 7])
  assert.deepEqual(await w.carried(NOW + 27 * HOUR), [8])
})

test("an accepted claim that still ends with a ready line wakes the drain once, labelled as accepted, then rests", async () => {
  const w = await world([{ ...issue(7, T(0)), comments: 1 }], { drain: owner })
  w.comments = async (_, n) => n === 7 ? [claim(71, `${ACCEPTED}\nReady for review: ${work}`)] : []
  w.api.claimChecks = async (_, candidates) => new Map(candidates.map(item => [item.number, false]))
  assert.match((await w.poll()).wakes[0].message, /#7 \(accepted, needs a pull request;/u)
  w.issues.push(issue(8, T(1)))
  assert.deepEqual((await w.poll()).wakes[0].events.map(event => event.number), [8])
})

test("an accepted claim whose delivery failed is offered again until one arrives", async () => {
  const w = await acceptedWorld({ 7: claim(71, ACCEPTED) })
  w.refuse = "not delivered"
  const lost = await w.wake(NOW)
  assert.deepEqual(lost.events.map(event => event.number), [7, 100])
  assert.equal(w.state().seen[7].dailyOffer, undefined)
  const [retry] = (await w.poll(NOW + 60_000)).wakes
  assert.equal(retry.id, lost.id)
  assert.deepEqual(await w.carried(NOW + 120_000), [])
})

test("a claim accepted while its wake is undelivered is retried as accepted", async () => {
  const w = await acceptedWorld({ 7: claim(71, "Working on it.") })
  w.refuse = "not delivered"
  assert.match((await w.wake(NOW)).message, /#7 \(check the handoff;/u)
  w.edit(7, ACCEPTED, 1)
  assert.match((await w.poll(NOW + 60_000)).wakes[0].message, /#7 \(accepted, needs a pull request;/u)
  assert.deepEqual(await w.carried(NOW + 120_000), [])
})

test("a claim that says Blocked: or Waiting for with no time comes back a day after its edit, then daily, never as accepted", async () => {
  const w = await acceptedWorld({ 7: claim(71, ACCEPTED), 8: claim(81, "Waiting for the evaluation result") })
  const due = Date.parse(T(0)) + 24 * HOUR
  assert.deepEqual(await w.carried(NOW), [7])
  w.edit(7, `${ACCEPTED}\nBlocked: the evaluation has not run, and its runner can start it.\nReady for review: ${work}`, 1)
  assert.deepEqual(await w.carried(due - 1), [])
  assert.equal(w.state().seen[7].claim.handoff, undefined)
  const back = await w.wake(due)
  assert.deepEqual(back.events.filter(event => event.carryOn).map(event => event.number), [8])
  assert.match(back.message, /#8 \(blocked or waiting, with no time to look again; quiet 24h\) https:\/\/github\.com\/acme\/widgets\/issues\/8#issuecomment-81/u)
  const next = await w.wake(due + 60_000)
  assert.match(next.message, /#7 \(blocked or waiting, with no time to look again;/u)
  assert.doesNotMatch(next.message, /accepted, needs|review the handoff/u)
  assert.deepEqual(await w.carried(due + 23 * HOUR), [])
  assert.deepEqual(await w.carried(due + 24 * HOUR), [8])
  w.edit(7, `${ACCEPTED}\nThe text names the blocker, but not on a line of its own: blocked by the evaluation.`, 3)
  assert.deepEqual(await w.carried(due + 24 * HOUR + 1), [7])
})

test("a valid look-again time keeps a waiting claim quiet until then; a waiting label or an invalid time does not", async () => {
  const w = await acceptedWorld({ 7: claim(71, "Blocked: the runner is off.\nLook again by: 2026-11-15T06:00Z"), 8: claim(81, "Blocked: the runner is off."), 9: claim(91, "Blocked: the runner is off.\nLook again by: tomorrow") })
  w.issues[1].labels = [{ name: "blocked" }]
  w.issues[1].updated_at = T(1)
  assert.deepEqual(await w.carried(NOW + 24 * HOUR), [8, 9])
  const [first, ...rest] = (await w.wake(Date.parse("2026-11-15T06:00Z"))).events.filter(event => event.number < 100)
  assert.deepEqual([first.number, first.why, rest.map(event => event.number)], [8, "carry on", [9, 7]])
  assert.equal(rest[1].why, "look-again time passed")
})

test("withdrawing a review stop carries the local review without lifting the publication hold", async () => {
  const time = "2026-11-13T06:02Z"
  const wait = `Look again by: ${time}\nHold: h7:publish`
  const reason = "The operator paused publication until licensing clears."
  const w = await acceptedWorld({
    7: claim(71, `Blocked: Check the sample titles.\n${reason}\n${wait}`),
    8: claim(81, "Reviewing the index."),
    9: claim(91, "Blocked: Licensing prevents review.\nLook again by: 2026-11-14T06:00Z\nHold: h8:review"),
    10: claim(101, "Reviewing the index."),
  })
  assert.deepEqual(await w.carried(NOW), [8, 10])
  w.edit(7, `The titles are generated.\n${reason}\nLocal review only. Do not publish.\n${wait}`, 1)
  w.notes[10] = [w.notes[10], releasePost(102, owner.claimAs, T(1))]
  Object.assign(w.issues[3], { comments: 2, updated_at: T(1) })
  const next = await w.wake(NOW + MINUTE)
  assert.deepEqual(next.events.filter(e => e.carryOn).map(e => e.number), [8, 7])
  assert.match(next.message, /#7 \(local review only; do not publish/u)
  assert.deepEqual(w.state().seen[7].lookAgain.holds, [{ key: "h7:publish", time }])
  assert.equal(w.state().seen[9].claimed, true)
  assert.equal(w.state().seen[10].claim, undefined)

  w.edit(8, "Claim released.", 2)
  const [due] = (await w.poll(NOW + 2 * MINUTE)).wakes
  assert.deepEqual(due.events.map(e => [e.number, e.lookAgain]), [[7, [time]]])
  assert.match(due.message, /#7 \(local review only; do not publish/u)
  assert.match(due.message, /reminder to check/iu)
  assert.doesNotMatch(due.message, /open the pull request|release <issue link>/u)
  assert.deepEqual(await w.carried(NOW + 3 * MINUTE), [7])
  w.edit(7, `Local review finished.\n${reason}\n${wait}`, 4)
  assert.deepEqual(await w.carried(NOW + 4 * MINUTE), [])
})

test("a local review cannot override another wait, a stopped claim or another writer", async () => {
  const time = "Look again by: 2026-11-14T06:00Z"
  const local = `Local review only. Do not publish.\n${time}\nHold: h7:publish`
  const w = await acceptedWorld({
    1: claim(11, `${local}\n${time}\nHold: h8:review`),
    2: claim(21, `Claim released: no\n${local}`),
    3: claim(31, `Blocked: Licensing prevents review.\n${local}`),
    4: claim(41, `PR: #27\n${local}`),
    5: claim(51, local, T(0), "peer"),
    6: claim(61, `${ACCEPTED}\n${local}`),
    7: claim(71, "Reviewing the index."),
    8: claim(81, local),
    9: claim(91, `Ready for review: ${work}\n${local}`),
    10: claim(101, "Local review only. Do not publish.\nLook again by: tomorrow"),
  })
  w.notes[7] = [w.notes[7], { ...statusComment(72, T(1)), body: `${local}\n${DRAIN_STATUS_MARKER}` }]
  Object.assign(w.issues[6], { comments: 2, updated_at: T(1) })
  assert.deepEqual(await w.carried(NOW), [8])
})

test("a publication hold replaces an undelivered general offer and keeps its early review", async () => {
  const w = await acceptedWorld({ 7: claim(71, "Reviewing the index.") })
  w.refuse = "not delivered"
  const ordinary = await w.wake(NOW)
  assert.match(ordinary.message, /#7 \(check the handoff/u)
  w.edit(7, "Local review only. Do not publish.\nLook again by: 2026-11-14T06:00Z\nHold: h7:publish", 1)
  const [retry] = (await w.poll(NOW + MINUTE)).wakes
  assert.notEqual(retry.id, ordinary.id)
  assert.match(retry.message, /#7 \(local review only; do not publish/u)
  writeFileSync(w.paths.config, JSON.stringify({ drains: [owner], endedHolds: ["h7:publish"] }))
  w.refuse = "not delivered"
  const [early] = (await w.poll(NOW + 2 * MINUTE)).wakes
  assert.deepEqual(early.events[0].endedHolds, ["h7:publish"])
  assert.match(early.message, /#7 \(local review only; do not publish; .*hold ended: h7:publish/u)
  assert.doesNotMatch(early.message, /look-again time passed|open the pull request/u)
  assert.deepEqual((await w.poll(NOW + 3 * MINUTE)).wakes, [early])
  assert.deepEqual((await w.poll(NOW + 4 * MINUTE)).wakes, [])
})

const localOnly = "Local review only. Do not publish."
const publicationTime = "2026-11-13T06:01Z"
const publicationWait = `Look again by: ${publicationTime}\nHold: h7:publish`
const endPublicationHold = w => writeFileSync(w.paths.config, JSON.stringify({ drains: [owner], endedHolds: ["h7:publish"] }))

for (const where of ["issue body", "claim", "separate comment"]) {
  test(`an independent reminder in the ${where} cannot lift an untimed local review's restriction`, async () => {
    const w = await acceptedWorld({ 7: claim(71, `${localOnly}\n${publicationWait}`) })
    const other = `Look again by: ${publicationTime}\nCheck the index owner.`
    const note = claim(71, `The publication hold ended.\n${localOnly}\nReview continues.${where === "claim" ? `\n${other}` : ""}`, T(1))
    const notes = [note]
    if (where === "issue body") w.issues[0].body = other
    if (where === "separate comment") notes.push({ ...statusComment(72, T(1)), body: `${other}\n${DRAIN_STATUS_MARKER}` })
    w.notes[7] = notes
    Object.assign(w.issues[0], { comments: notes.length, updated_at: T(1) })
    await w.poll(NOW + 5_000)
    notes.push({ ...statusComment(73, T(2), "reader"), body: "Can you post it now?" })
    Object.assign(w.issues[0], { comments: notes.length, updated_at: T(2) })
    const early = await w.wake(NOW + 10_000)
    const [ordinary, limited] = early.message.split("Local waits:")
    assert.match(ordinary, /#100 .*gh ouro-pr claim/u)
    assert.doesNotMatch(ordinary, /#7\b/u)
    assert.match(limited, /#7 .*comment 73 by reader.*do not publish/iu)
    assert.doesNotMatch(limited, /gh ouro-pr|push the work|hand the issue on|look-again time passed/iu)
    assert.equal(w.state().seen[7].claimed, true)
    w.refuse = "not delivered"
    const [due] = (await w.poll(NOW + MINUTE)).wakes
    assert.deepEqual(due.events.map(e => [e.number, e.lookAgain, e.carryOn]), [[7, [publicationTime], undefined]])
    assert.match(due.message, /do not publish/iu)
    assert.doesNotMatch(due.message, /gh ouro-pr|push the work|hand the issue on/iu)
    assert.deepEqual((await w.poll(NOW + 2 * MINUTE)).wakes, [due])
    w.notes[7] = claim(71, localOnly, T(3))
    Object.assign(w.issues[0], { body: "body", comments: 1, updated_at: T(3) })
    const resumed = await w.wake(NOW + 3 * MINUTE)
    assert.equal(resumed.events.find(e => e.number === 7).carryOn.localReview, true)
  })
}

for (const keyed of [false, true]) {
  test(`a ${keyed ? "keyed" : "plain"} publication hold survives a review entirely between polls`, async () => {
    const wait = time => `Look again by: ${time}\n${keyed ? "Hold: h7:release-a\n" : ""}Finch checks whether licensing cleared.`
    const finished = time => `Review finished.\nDo not publish.\n${wait(time)}`
    const traces = []
    for (const sawReview of [false, true]) {
      const w = await acceptedWorld({ 7: claim(71, sawReview ? `${localOnly}\n${wait(publicationTime)}` : "Checking the index.") })
      w.edit(7, finished(publicationTime), 1)
      const trace = []
      for (const minute of [1, 3]) {
        if (minute === 3) w.edit(7, finished("2026-11-13T06:03Z"), 2)
        const [due] = (await w.poll(NOW + minute * MINUTE)).wakes
        assert.equal(w.state().seen[7].claimed, true)
        assert.equal(due.events[0].carryOn, undefined)
        assert.match(due.message, /do not publish/iu)
        assert.doesNotMatch(due.message, /gh ouro-pr|push the work|hand the issue on|local review only/iu)
        trace.push({ id: due.id, events: due.events, message: due.message })
      }
      w.edit(7, "Look again by: 2026-11-13T06:04Z\nCheck a different decision.", 4)
      const [other] = (await w.poll(NOW + 4 * MINUTE)).wakes
      assert.doesNotMatch(other.message, /do not publish/iu)
      assert.match(other.message, /hand the issue on/iu)
      traces.push(trace)
    }
    assert.deepEqual(traces[0], traces[1])
  })
}

test("publication waits in the earlier note format are just as restricted on the first read", async () => {
  const w = await acceptedWorld({
    7: claim(71, `Review finished.\n${publicationWait}`),
    8: claim(81, `Sam paused publication until licensing clears.\nLook again by: ${publicationTime}`),
    9: claim(91, `Look again by: ${publicationTime}\nFinch checks whether licensing permits publication.`),
    10: claim(101, `Sam paused publication until licensing clears.\nLook again by: ${publicationTime}\nHold: h7:release-a`),
  })
  const [due] = (await w.poll(NOW + MINUTE)).wakes
  assert.deepEqual(due.events.map(e => [e.number, e.localOnly, e.carryOn]), [[7, true, undefined], [8, true, undefined], [9, true, undefined], [10, true, undefined]])
  assert.doesNotMatch(due.message, /gh ouro-pr|push the work|hand the issue on/iu)
})

test("publication waits are recognised however the pause is worded", async () => {
  const notes = [
    "The operator has paused publication until licensing clears.",
    "Publication has been paused by the operator.",
    "Publication is paused until v1.2 ships.",
    "Sam checks whether v1.2 permits publication.",
    "The operator put publication on hold.",
    "The operator is holding publication.",
    "Publication is paused by the release owner.",
    "The operator paused publication. The publication hold was lifted for the docs only.",
  ]
  const w = await acceptedWorld(Object.fromEntries(notes.map((note, i) => [7 + i, claim(71 + i * 10, `Look again by: ${publicationTime}\n${note}`)])))
  const [due] = (await w.poll(NOW + MINUTE)).wakes
  assert.deepEqual(due.events.map(e => [e.number, e.localOnly]), notes.map((_, i) => [7 + i, true]))
})

test("a publication hold that a note says ended, by whom or when, no longer restricts the wake", async () => {
  const endings = [
    "The publication hold was lifted by the operator.",
    "The publication hold ended on Monday.",
    "Publication is allowed now.",
  ]
  const w = await acceptedWorld(Object.fromEntries(endings.map((ending, i) => [7 + i, claim(71 + i * 10, `Look again by: ${publicationTime}\nThe operator paused publication. ${ending}`)])))
  const [due] = (await w.poll(NOW + MINUTE)).wakes
  assert.deepEqual(due.events.map(e => [e.number, e.localOnly]), endings.map((_, i) => [7 + i, undefined]))
})

test("a publication hold that ends on a day still to come keeps restricting the wake", async () => {
  const endings = ["Publication is allowed again on Monday.", "Publication is allowed again on 2027-01-04.", "The publication hold is lifted on Monday."]
  const w = await acceptedWorld(Object.fromEntries(endings.map((ending, i) => [7 + i, claim(71 + i * 10, `Look again by: ${publicationTime}\nThe operator paused publication. ${ending}`)])))
  const [due] = (await w.poll(NOW + MINUTE)).wakes
  assert.deepEqual(due.events.map(e => [e.number, e.localOnly]), endings.map((_, i) => [7 + i, true]))
})

test("a comment before a held new issue is delivered does not take back the offer of its other work", async () => {
  for (const drain of [owner, DRAIN]) {
    const w = await acceptedWorld({}, drain)
    w.issues.push({ ...issue(7, T(1)), body: "Look again by: 2026-12-13T17:00Z\nHold: h7:publish" })
    const offer = /start a worker on that part/iu
    w.refuse = "not sent"
    assert.match((await w.poll(NOW + MINUTE)).wakes[0].message, offer)
    w.notes[7] = [statusComment(72, T(2), "alice")]
    Object.assign(w.issues[0], { comments: 1, updated_at: T(2) })
    const [later] = (await w.poll(NOW + 2 * MINUTE)).wakes
    assert.match(later.events[0].why, /comment 72/u)
    assert.match(later.message, offer)
  }
})

// The new issue's first two wakes aren't delivered, so its event still waits when the drain claims it.
for (const unread of [false, true]) test(`an undelivered new issue stops being offered once the drain ${unread ? "may have claimed it, in a claim GitHub won't show" : "claims it"}`, async () => {
  const commits = {}
  const w = await gitWorld([{ ...issue(8, T(0)), comments: 0 }], commits)
  const offer = /start a worker on that part/iu
  await w.poll()
  w.listChanges()
  const held = { ...issue(7, T(1)), body: "Look again by: 2026-12-13T17:00Z\nHold: h7:publish", comments: 0 }
  w.issues.push(held)
  w.refuse = "not sent"
  assert.match((await w.poll(NOW + MINUTE)).wakes[0].message, offer)
  w.comments = async (_, n) => n === 7 ? [statusComment(72, T(2), "alice")] : []
  Object.assign(held, { comments: 1, updated_at: T(2) })
  w.refuse = "not sent"
  assert.match((await w.poll(NOW + 2 * MINUTE)).wakes[0].message, offer)

  commits[7] = [claimPost(1, owner.claimAs, T(3))]
  if (unread) {
    w.api.keptClaims = async () => new Map()
    await w.poll(NOW + 3 * MINUTE)
    w.unlisted = 403
    held.updated_at = T(4)
  }
  const [later] = (await w.poll(NOW + 4 * MINUTE)).wakes
  assert.match(later.events[0].why, /comment 72/u)
  assert.doesNotMatch(later.message, offer)
  assert.equal(Boolean(w.state().seen["7"].unjudged), unread, "a claim nobody could read is judged again later")
})

test("a hold that ended on a new issue is still told once the drain has claimed the issue", async () => {
  const commits = {}
  const w = await gitWorld([{ ...issue(8, T(0)), comments: 0 }], commits)
  await w.poll()
  w.listChanges()
  w.issues.push({ ...issue(7, T(1)), body: "Look again by: 2026-12-13T17:00Z\nHold: h7:publish", comments: 0 })
  endPublicationHold(w)
  w.refuse = "not sent"
  const [first] = (await w.poll(NOW + MINUTE)).wakes
  assert.deepEqual(first.events.map(e => [e.number, e.why, e.endedHolds]), [[7, "new issue", ["h7:publish"]]])
  commits[7] = [claimPost(1, owner.claimAs, T(2))]
  const [later] = (await w.poll(NOW + 2 * MINUTE)).wakes
  assert.deepEqual(later.events.map(e => [e.number, e.why, e.endedHolds]), [[7, "hold ended", ["h7:publish"]]])
  assert.doesNotMatch(later.message, /new issue/u)
})

test("a question beside a reminder that isn't about a publication hold restricts nothing", async () => {
  const w = await acceptedWorld({ 7: claim(71, `Look again by: ${publicationTime}\nWho reviews the index next?`) })
  const [due] = (await w.poll(NOW + MINUTE)).wakes
  assert.deepEqual(due.events.map(e => [e.number, e.localOnly]), [[7, undefined]])
  assert.doesNotMatch(due.message, /do not publish|Local waits:/iu)
})

test("a drain that claims nothing is told about a publication hold too", async () => {
  const w = await acceptedWorld({ 7: claim(71, `Do not publish.\n${publicationWait}`) }, DRAIN)
  const [due] = (await w.poll(NOW + MINUTE)).wakes
  assert.deepEqual(due.events.map(e => [e.number, e.localOnly]), [[7, true]])
  assert.match(due.message, /Local waits: #7 .*do not publish/iu)
  assert.doesNotMatch(due.message, /hand the issue on/iu)
})

test("news saved by a listing that failed partway still says publication is held", async () => {
  const w = await acceptedWorld({ 7: { ...statusComment(71, T(0)), body: "Do not publish." } }, DRAIN)
  w.notes[7] = [w.notes[7], { id: 72, user: { login: "casey" }, body: "Can this go out?", created_at: T(1), updated_at: T(1) }]
  Object.assign(w.issues[0], { state: "open", labels: [], comments: 2, updated_at: T(1) })
  w.api.openIssuePage = async (_, page) => {
    if (page > 1) throw new Error("offline")
    return { body: [w.issues[0]], next: true }
  }
  const result = await w.poll(NOW + 25 * HOUR)
  assert.equal(result.errors.length, 1)
  assert.deepEqual(result.wakes.flatMap(wake => wake.events.map(event => [event.number, event.localOnly])), [[7, true]])
})

test("a publication hold without a time is still there when somebody else comments", async () => {
  const before = "2026-11-13T00:30:00Z"
  const w = await acceptedWorld({ 7: { ...statusComment(71, before), body: "Do not publish." } }, DRAIN)
  const notes = [w.notes[7], { id: 72, user: { login: "casey" }, body: "Can this go out?", created_at: T(2), updated_at: T(2) }]
  // As GitHub answers: only what changed since the time asked for.
  w.comments = async (_, n, since) => notes.filter(note => !since || note.updated_at >= since)
  Object.assign(w.issues[0], { comments: 2, updated_at: T(2) })
  const [wake] = (await w.poll(NOW + MINUTE)).wakes
  assert.deepEqual(wake.events.map(event => [event.number, event.localOnly]), [[7, true]])
  assert.match(wake.message, /Local waits: #7/u)
})

test("a claim under the name of one of the drain's starts is the drain's own", async () => {
  for (const [name, ours] of [["widget-drain-7-01012110", true], ["widget-drain-7-01012110-2", true], ["widget-drain-7-helper", false], ["widget-drain2-7-01012110", false], ["other-7-01012110", false]]) {
    const w = await world([{ ...issue(7, T(0)), comments: 1 }], { drain: owner })
    w.comments = async () => [{ ...claim(71, `Ready for review: ${work}`), body: claim(71, `Ready for review: ${work}`).body.replaceAll("widget-drain", name) }]
    w.api.claimChecks = async () => new Map([[7, false]])
    const { wakes } = await w.poll()
    assert.equal(/Carry on first: #7/u.test(wakes[0]?.message ?? ""), ours, name)
  }
})

test("a released issue due for a reminder is offered with the drain's own claim command", () => {
  const event = { number: 7, title: "Index", updatedAt: T(1), why: "look-again time passed", lookAgain: ["2026-11-13T06:00Z"], released: { id: 71, at: T(0) } }
  assert.match(wakeMessage(DRAIN.repo, [event], owner.claimAs), /gh ouro-pr claim <issue link> --as widget-drain-<issue>-<UTC time as MMDDHHMM> --handing-out -- <the command that starts the worker>\./u)
})

test("held released work doesn't make a drain read its other claims on every poll", async () => {
  const row = { ...issue(7, T(2)), state: "open", labels: [], assignees: [], comments: 2 }
  const other = { ...issue(8, T(1)), state: "open", labels: [], assignees: [], comments: 1 }
  const note = claimPost(71, owner.claimAs, T(0))
  note.body = note.body.replace("\n\n<!--", "\nDo not publish.\n<!--")
  const w = await world([row, other], { drain: owner })
  w.comments = async (_, n) => n === 7 ? [note, releasePost(72, owner.claimAs, T(2))] : [claim(81, "Working.", T(1))]
  let reads = []
  w.api.get = async route => { reads.push(Number(route.split("/").at(-1))); return { body: route.endsWith("/7") ? row : other } }
  w.api.claimChecks = async (_, candidates) => new Map(candidates.map(item => [item.number, false]))
  await w.poll()
  w.api.changedIssues = async () => ({ notModified: true })
  assert.equal((await w.poll(NOW + MINUTE)).wakes.length, 1)
  reads = []
  assert.deepEqual((await w.poll(NOW + 2 * MINUTE)).wakes, [])
  assert.deepEqual(reads, [7])
})

test("a new issue with a publication hold still offers the work the hold does not cover", () => {
  const message = wakeMessage(DRAIN.repo, [{ number: 7, title: "Index", updatedAt: T(1), why: "new issue", localOnly: true }], owner.claimAs)
  assert.match(message, /do not publish.*start a worker on that part with `gh ouro-pr claim <issue link> --as widget-drain-<issue>-<UTC time as MMDDHHMM> --handing-out -- /iu)
})

test("a local review whose publication hold ended is not told both to carry on and never to publish", () => {
  const message = wakeMessage(DRAIN.repo, [{ number: 7, title: "Index", updatedAt: T(1), endedHolds: ["h7:publish"], carryOn: { id: 71, at: T(0), localReview: true, publicationHeld: true } }], owner.claimAs)
  assert.match(message, /do not push or open a pull request until you confirm that any publication hold is over and so is the review/iu)
  assert.match(message, /keep the claim if.*you cannot verify the transfer/iu)
  assert.doesNotMatch(message, /keep the claim if[^.]*refused/iu)
})

test("an ended publication hold tells the drain to carry on, not only to tidy the note", () => {
  const message = wakeMessage(DRAIN.repo, [{ number: 7, title: "Index", updatedAt: T(1), endedHolds: ["h7:publish"], localOnly: true }], owner.claimAs)
  assert.match(message, /confirm the hold ended.*carry on with what is authorized/iu)
  assert.match(message, /only the hold is left.*release it once a successor can retrieve the work.*offer the work to nobody/iu)
  assert.doesNotMatch(message, /do not publish, claim, renew or release/iu)
})

test("a drain that stops hands on work a model provider refused like any other", () => {
  assert.match(wakeMessage(DRAIN.repo, [{ number: 8, title: "New", updatedAt: T(1), why: "new issue" }], owner.claimAs),
    /release <issue link> --as <that claim's name>, unless it waits for something you follow up yourself: then keep the claim/u)
})

test("a passed time never sends a drain back to ask a worker who has gone", () => {
  for (const [name, event] of [
    ["a wait alone", { why: "look-again time passed" }],
    ["a wait with news", { why: "issue changed" }],
    ["a wait on a claim that lapsed", { why: "claim lapsed", lapsed: "c1" }],
    ["a wait that kept the issue off the list", { why: "look-again time passed", pickupHeld: "waiting" }],
  ]) {
    const message = wakeMessage(DRAIN.repo, [{ number: 7, title: "Index", updatedAt: T(1), lookAgain: [T(1)], ...event }], owner.claimAs)
    assert.doesNotMatch(message, /ask its owner/u, name)
    assert.match(message, /Leave live work to its owner\./u, name)
    assert.match(message, /only an agent who has stopped could give is not a wait.*Ask nobody for it.*set no new time for it/u, name)
    for (const live of ["shows their claim as live", "if they pushed to it in the last two hours", "a comment of theirs from the last day, other than a claim, says they are on it", "assigned the issue to them other than through a claim", "If you can't read one of these, treat them as live", "a worker who wrote that they stopped has stopped, for the part they named, unless they or somebody else have claimed, pushed, commented that they are on it or been assigned since, or you can't tell", "a worker you started since does while its session runs", "A worker you started has stopped once its session has ended", "has stopped too, even while you hold the claim yourself"]) assert.ok(message.includes(live), `${name}: ${live}`)
    for (const wait of ["a person's stop or decision", "a rule", "pull request, release, check or run", "an answer from a live agent", "an active review", "a note says isn't free to take", "saved on only one machine"]) {
      assert.ok(message.slice(message.indexOf("Every other stop or wait still stands")).includes(wait), `${name}: ${wait}`)
    }
    assert.doesNotMatch(message, /Every other stop or wait still stands[^.]*a model provider refused/u, name)
    assert.match(message, /Only if nothing else waits, also remove the `waiting` label/u, name)
    assert.match(message, /continues the open pull request, or the saved branch/u, name)
    if (event.pickupHeld) assert.match(message, /Do not start these issues from this wake, unless the review below finds that part of one is free or that one only waits for an agent who has stopped\./u)
  }
  const held = wakeMessage(DRAIN.repo, [{ number: 7, title: "Index", updatedAt: T(1), why: "issue changed", pickupHeld: "waiting" }], owner.claimAs)
  assert.match(held, /Do not start these issues from this wake\./u)
  const local = wakeMessage(DRAIN.repo, [{ number: 7, title: "Index", updatedAt: T(1), lookAgain: [T(1)], why: "look-again time passed", localOnly: true }], owner.claimAs)
  assert.doesNotMatch(local, /only an agent who has stopped/u, "an issue held for local work keeps its own instructions")
  const lapsed = wakeMessage(DRAIN.repo, [{ number: 7, title: "Index", updatedAt: T(1), why: "claim lapsed", lapsed: "c1" }], owner.claimAs)
  assert.match(lapsed, /Don't ask its old worker first/u)
})

test("a separate publication restriction suppresses ordinary claim offers without disclosing its reason", async () => {
  const w = await acceptedWorld({ 7: claim(71, "Working."), 8: claim(81, "Working.") })
  w.notes[7] = [w.notes[7], { ...statusComment(72, T(1)), body: "Private reason: Paper Kestrel.\nDo not publish." }]
  Object.assign(w.issues[0], { comments: 2, updated_at: T(1) })
  const mixed = await w.wake(NOW)
  assert.deepEqual(mixed.events.filter(e => e.carryOn).map(e => e.number), [8])
  assert.equal(w.state().seen[7].claimed, true)
  assert.match(mixed.message, /Local waits: #7 .*do not publish/iu)
  assert.doesNotMatch(JSON.stringify(w.state()) + mixed.message, /Paper Kestrel/u)
  w.notes[7] = [w.notes[7][0], { ...statusComment(72, T(2)), body: "Cleared." }]
  w.issues[0].updated_at = T(2)
  assert.deepEqual(await w.carried(NOW + MINUTE), [7, 8])
})

test("a replaced wait, quoted instruction or reader comment cannot impose a publication restriction", async () => {
  const w = await acceptedWorld({
    7: claim(71, `${localOnly}\n${publicationWait}`),
    8: claim(81, "Reviewing the index."),
    9: claim(91, "Working."),
    10: claim(101, "Look again by: 2026-11-13T06:02Z\nCheck the journal's publication date."),
    11: claim(111, "The publication hold ended.\nLook again by: 2026-11-13T06:02Z"),
  })
  w.edit(7, "The publication hold ended.\nLook again by: 2026-11-13T06:02Z\nFinch will check a different decision.", 1)
  w.edit(8, "Example:\n<blockquote>\nLocal review only. Do not publish.\n</blockquote>\n> Do not publish.", 1)
  w.notes[9] = [w.notes[9], { ...statusComment(92, T(1), "reader"), body: "Do not publish." }]
  Object.assign(w.issues[2], { comments: 2, updated_at: T(1) })
  const [batch] = (await w.poll(NOW + 2 * MINUTE)).wakes
  assert.deepEqual(batch.events.filter(e => e.carryOn).map(e => e.number).sort(), [8, 9])
  assert.doesNotMatch(batch.message, /Local waits:|Local reviews:|do not publish/iu)
  assert.match(batch.message, /#7 .*look-again time passed.*hand the issue on/iu)
})

test("a refused publication reminder keeps its limits when a linked PR takes over the claim", async () => {
  const w = await pullWorld({ 7: claim(71, `${localOnly}\n${publicationWait}`) })
  await w.at(0)
  w.refuse = "not delivered"
  const [first] = (await w.poll(minutes(1))).wakes
  assert.equal(first.events[0].carryOn.localReview, true)
  w.links[7] = [link(43, "OPEN")]
  w.refuse = "not delivered"
  const [retry] = (await w.poll(minutes(2))).wakes
  assert.deepEqual(retry.events.map(e => [e.number, e.lookAgain, e.carryOn]), [[7, [publicationTime], undefined]])
  assert.match(retry.message, /do not publish/iu)
  assert.doesNotMatch(retry.message, /push the work|gh ouro-pr|hand the issue on|Carry on first/iu)
  assert.notEqual(first.id, retry.id)
  assert.deepEqual((await w.poll(minutes(3))).wakes, [retry])
  assert.deepEqual(await w.at(4), [])
})

test("after lapse a local review distinguishes a live hold from a conditional safe handoff", async () => {
  const w = await acceptedWorld({ 7: claim(71, `${localOnly}\n${publicationWait}`) })
  const held = await w.wake(NOW)
  assert.match(held.message, /#7 .*do not publish.*keep the claim while a review is active/iu)
  assert.match(held.message.split("Local reviews:").at(-1), /only a hold is left.*verify.*successor.*release only your own claim.*offer the held work to nobody/iu)
  w.edit(7, `Publication hold ended.\n${localOnly}`, 1)
  const resumed = (await w.wake(NOW + 3 * HOUR)).message.split("Local reviews:").at(-1)
  assert.match(resumed, /check.*owner.*reviewer.*renew only if.*active/iu)
  assert.match(resumed, /nobody continues.*ready work.*verify.*successor.*release only your own claim/iu)
  assert.match(resumed, /keep the claim.*only copy.*cannot verify/iu)
  assert.doesNotMatch(resumed, /push the work|open the pull request|or release the claim/iu)
  w.notes[7] = [w.notes[7], claimPost(72, "peer", hoursOn(3))]
  Object.assign(w.issues[0], { comments: 2, updated_at: hoursOn(3) })
  assert.deepEqual(await w.carried(NOW + 4 * HOUR), [])
})

for (const marker of [localOnly, "Do not publish."]) test(`a blocked local review uses the daily fallback without renewing, releasing or authorizing publication: ${marker}`, async () => {
  const w = await acceptedWorld({ 7: claim(71, marker), 8: claim(81, marker), 9: claim(91, marker), 10: claim(101, "Working.") })
  const blocked = "Blocked: Waiting for licensing."
  w.edit(7, `${blocked}\n${marker}`, 1)
  w.edit(8, `${blocked}\n${marker}\nLook again by: tomorrow`, 1)
  w.edit(9, `${marker}\n${blocked}\nLook again by: 2026-11-15T06:00Z`, 1)
  w.edit(10, blocked, 1)
  const day = Date.parse(T(1)) + 24 * HOUR
  assert.deepEqual(await w.carried(day - 1), [])
  const due = await w.wake(day)
  assert.deepEqual(due.events.filter(e => e.carryOn).map(e => [e.number, e.carryOn.waiting]), [[7, true], [8, true], [10, true]])
  assert.equal(due.message.match(/A hold needs a source outside you/gu)?.length, 1)
  const limited = due.message.split("Local waits:").at(-1)
  assert.match(limited, /#7 .*blocked or waiting.*#8 .*blocked or waiting.*do not publish/iu)
  assert.doesNotMatch(limited, /gh ouro-pr|push the work|start a worker|release only/iu)
  if (marker !== localOnly) assert.doesNotMatch(limited, /local review only/iu)
  assert.deepEqual(await w.carried(day + 24 * HOUR - 1), [])
  assert.deepEqual(await w.carried(day + 24 * HOUR), [7, 8, 10])
  const [future] = (await w.poll(Date.parse("2026-11-15T06:00Z"))).wakes
  assert.deepEqual(future.events.map(e => [e.number, e.carryOn]), [[9, undefined]])
  assert.match(future.message, /do not publish/iu)
  assert.doesNotMatch(future.message, /gh ouro-pr|push the work/iu)
})

test("a publication hold survives a checker sentence in either order until explicitly withdrawn", async () => {
  const held = "The operator paused publication until licensing clears."
  const cleared = "The operator no longer has publication on hold."
  const check = "Finch will check."
  const time = `Look again by: ${publicationTime}`
  for (const note of [`${time}\n${held} ${check}`, `${time}\n${check} ${held}`, `${held}\n${time}\n${check}`, `${time}\n${cleared} ${held} ${check}`]) {
    const w = await acceptedWorld({ 7: claim(71, note) })
    const [active] = (await w.poll(NOW + MINUTE)).wakes
    assert.match(active.message, /do not publish/iu)
    assert.doesNotMatch(active.message, /gh ouro-pr|push the work|hand the issue on|licensing/iu)
    w.edit(7, `Look again by: 2026-11-13T06:02Z\n${held} ${cleared} ${check}`, 2)
    const [withdrawn] = (await w.poll(NOW + 2 * MINUTE)).wakes
    assert.match(withdrawn.message, /hand the issue on/iu)
    assert.doesNotMatch(withdrawn.message, /do not publish|Local waits:/iu)
  }
})

test("asking whether a publication hold ended is not a withdrawal", async () => {
  const time = `Look again by: ${publicationTime}`
  const w = await acceptedWorld({
    7: claim(71, `${time}\nPublication hold lifted? Finch will check whether licensing permits publication.`),
    8: claim(81, `The operator paused publication. The publication hold has been lifted?\n${time}`),
    9: claim(91, `${time}\nHas the publication hold been lifted?`),
  })
  const [due] = (await w.poll(NOW + MINUTE)).wakes
  assert.deepEqual(due.events.map(e => [e.number, e.localOnly]), [[7, true], [8, true], [9, true]])
  assert.match(due.message, /do not publish/iu)
  assert.doesNotMatch(due.message, /hand the issue on|gh ouro-pr|licensing/iu)
})

test("a declared withdrawal clears only that older reminder, not a live restriction or the need for authority", async () => {
  const time = `Look again by: ${publicationTime}`
  const lifted = "The operator paused publication. The publication hold has been lifted."
  const w = await acceptedWorld({
    7: claim(71, `${time}\n${lifted}`),
    8: claim(81, `The operator paused publication. The operator no longer has publication on hold.\n${time}`),
    9: claim(91, `Do not publish.\n${time}\n${lifted}`),
    10: claim(101, `${publicationWait}\n${lifted}`),
    11: claim(111, `${time}\n${lifted} The operator paused publication.`),
  })
  const due = await w.wake(NOW + MINUTE)
  assert.deepEqual(due.events.filter(e => e.localOnly).map(e => e.number), [9, 10, 11])
  const [ordinary, limited] = due.message.split("Local waits:")
  assert.match(ordinary, /#7 .*#8 .*current instructions.*hand the issue on.*push only if authorized.*verify.*successor/iu)
  assert.doesNotMatch(ordinary, /#(?:9|10|11)\b|push any work/iu)
  assert.match(limited, /#9 .*#10 .*#11 .*do not publish/iu)
  assert.doesNotMatch(limited, /hand the issue on|gh ouro-pr/iu)
})

test("a separate publication key in the body or polling account's comment survives a withdrawn reminder", async () => {
  const withdrawn = `Look again by: ${publicationTime}\nThe operator paused publication. The publication hold has been lifted.`
  const w = await acceptedWorld({ 7: claim(71, withdrawn), 8: claim(81, withdrawn) })
  const clock = "Look again by: 2026-11-13T06:02Z"
  const held = `${clock}\nHold: h7:publish`
  const own = { ...statusComment(82, T(0)), body: held }
  w.issues[0].body = `${localOnly}\n${held}`
  w.notes[7] = [w.notes[7], { ...statusComment(72, T(0), "reader"), body: held }]
  w.notes[8] = [w.notes[8], own]
  for (const issue of w.issues) issue.comments = 2

  const mixed = await w.wake(NOW + MINUTE)
  const [ordinary, limited] = mixed.message.split("Local waits:")
  assert.match(ordinary, /#100 .*gh ouro-pr claim/u)
  assert.doesNotMatch(ordinary, /#(?:7|8)\b/u)
  assert.match(limited, /#7 .*#8 .*do not publish/iu)
  assert.doesNotMatch(limited, /gh ouro-pr|hand the issue on|local review only/iu)
  for (const number of [7, 8]) {
    assert.equal(w.state().seen[number].claimed, true)
    assert.equal(mixed.events.find(e => e.number === number).carryOn, undefined)
  }

  // Remove only the qualifying keys. Neither body prose nor a reader's copy counts.
  w.issues[0].body = `${localOnly}\n${clock}`
  own.body = clock
  const [next] = (await w.poll(NOW + 2 * MINUTE)).wakes
  assert.match(next.message, /#7 .*#8 .*hand the issue on/iu)
  assert.doesNotMatch(next.message, /Local waits:|Local reviews:|do not publish/iu)
})

test("withdrawing a publication hold leaves an unrelated credits reminder ordinary, with or without history", async () => {
  const wakes = []
  for (const history of ["", " The operator no longer has publication on hold.", " The operator paused publication yesterday and lifted the hold."]) {
    const w = await acceptedWorld({ 7: claim(71, `Look again by: ${publicationTime}\nFinch will check credits. The operator has publication on hold.`) })
    const [active] = (await w.poll(NOW + MINUTE)).wakes
    assert.match(active.message, /do not publish/iu)
    assert.doesNotMatch(active.message, /gh ouro-pr|hand the issue on/iu)
    w.edit(7, `Look again by: 2026-11-13T06:02Z\nFinch will check credits.${history}`, 2)
    const [credits] = (await w.poll(NOW + 2 * MINUTE)).wakes
    assert.match(credits.message, /hand the issue on/iu)
    assert.doesNotMatch(credits.message, /do not publish|Local waits:/iu)
    wakes.push(credits.message)
  }
  assert.equal(new Set(wakes).size, 1)
})

test("a different reminder reusing a local review's time does not inherit that review's restriction", async () => {
  const w = await acceptedWorld({ 7: claim(71, `${localOnly}\nLook again by: ${publicationTime}`) })
  w.notes[7] = { ...statusComment(72, T(1)), body: `Look again by: ${publicationTime}\nCheck the unrelated decision.\n${DRAIN_STATUS_MARKER}` }
  w.issues[0].updated_at = T(1)
  const [due] = (await w.poll(NOW + MINUTE)).wakes
  assert.deepEqual(due.events.map(e => [e.number, e.lookAgain]), [[7, [publicationTime]]])
  assert.doesNotMatch(due.message, /Local waits:|Local reviews:/u)
})

for (const key of ["", "h7:publish"]) {
  test(`a ${key ? "keyed" : "plain"} publication wait stays restricted through rescheduling but not replacement`, async () => {
    const reason = "Finch checks whether licensing permits publication."
    const wait = (time, what = reason, tag = key) => `Look again by: ${time}\n${tag ? `Hold: ${tag}\n` : ""}${what}`
    const w = await acceptedWorld({ 7: claim(71, `${localOnly}\n${wait(publicationTime)}`) })
    w.edit(7, `Review finished.\n${wait(publicationTime)}`, 1)
    const [first] = (await w.poll(NOW + MINUTE)).wakes
    assert.match(first.message, /do not publish/iu)
    assert.doesNotMatch(first.message, /gh ouro-pr|push the work|hand the issue on/iu)
    const later = "2026-11-13T06:04Z"
    w.edit(7, `Review finished.\n${wait(later)}`, 2)
    assert.deepEqual((await w.poll(NOW + 2 * MINUTE)).wakes, [])
    w.refuse = "not delivered"
    const [second] = (await w.poll(NOW + 4 * MINUTE)).wakes
    assert.deepEqual(second.events.map(e => [e.number, e.lookAgain, e.carryOn]), [[7, [later], undefined]])
    assert.match(second.message, /do not publish/iu)
    assert.doesNotMatch(second.message, /gh ouro-pr|push the work|hand the issue on/iu)
    assert.deepEqual((await w.poll(NOW + 5 * MINUTE)).wakes, [second])
    w.edit(7, wait("2026-11-13T06:06Z", "Finch checks a different decision.", key ? "h8:build" : ""), 6)
    const [other] = (await w.poll(NOW + 6 * MINUTE)).wakes
    assert.doesNotMatch(other.message, /Local waits:|do not publish/iu)
    assert.match(other.message, /hand the issue on/iu)
  })
}

for (const described of [true, false]) test(`a publication wait ${described ? "with its reason above the time" : "given a reason when review ends"} follows that reason until it changes`, async () => {
  const reason = "Sam paused publication until licensing clears."
  const w = await acceptedWorld({ 7: claim(71, `${described ? `${reason}\n` : ""}${localOnly}\nLook again by: ${publicationTime}`) })
  w.edit(7, `${reason}\nLook again by: ${publicationTime}`, 1)
  assert.match((await w.poll(NOW + MINUTE)).wakes[0].message, /do not publish/iu)
  w.edit(7, `${reason}\nLook again by: 2026-11-13T06:02Z`, 2)
  assert.match((await w.poll(NOW + 2 * MINUTE)).wakes[0].message, /do not publish/iu)
  w.edit(7, "Check the new budget decision.\nLook again by: 2026-11-13T06:03Z", 3)
  assert.doesNotMatch((await w.poll(NOW + 3 * MINUTE)).wakes[0].message, /do not publish/iu)
})

for (const change of ["review finished", "claim released", "linked PR"]) {
  test(`an undelivered first claim leaves its live publication reminders after ${change}`, async () => {
    const w = await world([], { drain: owner })
    await w.poll()
    endPublicationHold(w)
    const row = { ...issue(7, T(1)), comments: 1 }
    w.issues.push(row)
    const notes = [claim(71, `${localOnly}\n${publicationWait}`, T(1))]
    w.comments = async () => notes
    w.api.claimChecks = async () => new Map([[7, false]])
    w.refuse = "not delivered"
    const [first] = (await w.poll(NOW + MINUTE)).wakes
    assert.ok(first.events[0].firstClaim && first.events[0].carryOn.localReview)
    assert.deepEqual(first.events[0].endedHolds, ["h7:publish"])
    assert.deepEqual(first.events[0].lookAgain, [publicationTime])
    if (change === "review finished") notes[0] = claim(71, publicationWait, T(2))
    if (change === "claim released") notes.push(releasePost(72, owner.claimAs, T(2)))
    if (change === "linked PR") w.api.claimChecks = async () => new Map([[7, true]])
    Object.assign(row, { comments: notes.length, updated_at: T(2) })
    w.refuse = "not delivered"
    const [retry] = (await w.poll(NOW + 2 * MINUTE)).wakes
    assert.deepEqual(retry?.events.map(e => [e.number, e.carryOn, e.firstClaim, e.lookAgain, e.endedHolds]),
      [[7, undefined, undefined, [publicationTime], ["h7:publish"]]])
    assert.doesNotMatch(retry.message, /local review only|Carry on first|claim each issue/iu)
    assert.match(retry.message, /do not publish/iu)
    assert.doesNotMatch(retry.message, /gh ouro-pr|push the work|hand the issue on/iu)
    assert.equal(w.state().reviewOffers[7][publicationTime], NOW + MINUTE)
    assert.deepEqual((await w.poll(NOW + 100 * MINUTE)).wakes, [retry])
    assert.deepEqual((await w.poll(NOW + 189 * MINUTE)).wakes, [])
    const [clock] = (await w.poll(NOW + 190 * MINUTE)).wakes
    assert.deepEqual(clock.events.map(e => [e.lookAgain, e.endedHolds, e.carryOn]), [[[publicationTime], undefined, undefined]])
    assert.match(clock.message, /do not publish/iu)
    assert.doesNotMatch(clock.message, /gh ouro-pr|hand the issue on/iu)
  })
}

for (const early of [false, true]) {
  const kind = early ? "early hold review" : "due timer"
  const wait = early ? publicationWait.replace("06:01", "18:00") : publicationWait
  test(`a withdrawn ${kind} cannot ride a local review onto unrelated news`, async () => {
    const w = await acceptedWorld({ 7: claim(71, `${localOnly}\n${wait}`) })
    if (early) endPublicationHold(w)
    w.refuse = "not delivered"
    const [first] = (await w.poll(NOW + MINUTE)).wakes
    assert.ok(first.events[0].carryOn.localReview)
    assert.deepEqual(early ? first.events[0].endedHolds : first.events[0].lookAgain, early ? ["h7:publish"] : [publicationTime])
    w.edit(7, `${localOnly}\n${early ? wait.replace("h7:publish", "h7:second") : wait.replace("06:01", "18:00")}`, 2)
    w.issues.push(issue(8, T(2)))
    w.refuse = "not delivered"
    const [next] = (await w.poll(NOW + 2 * MINUTE)).wakes
    assert.deepEqual(next.events.map(e => [e.number, e.carryOn?.localReview, e.lookAgain, e.endedHolds]),
      [[7, true, undefined, undefined], [8, undefined, undefined, undefined]])
    assert.doesNotMatch(next.message, /look-again time passed|hold ended|h7:publish/u)
    assert.deepEqual((await w.poll(NOW + 3 * MINUTE)).wakes, [next])
    assert.equal(w.state().reviewOffers?.[7]?.[publicationTime], undefined)
    assert.deepEqual(w.state().seen[7].lookAgain.holds, [{ key: early ? "h7:second" : "h7:publish", time: "2026-11-13T18:00Z" }])
  })

  test(`confirming a publication hold ended at its ${kind} does not end or expand local review`, async () => {
    const w = await acceptedWorld({ 7: claim(71, `${localOnly}\n${wait}`) })
    if (early) endPublicationHold(w)
    const [check] = (await w.poll(NOW + MINUTE)).wakes
    assert.doesNotMatch(check.message, /Keep the claim and reminder/u)
    assert.match(check.message, /remove.*time.*Hold/iu)
    w.edit(7, `The publication hold ended.\n${localOnly}`, 2)
    const next = await w.wake(NOW + 2 * MINUTE)
    assert.deepEqual(next.events.map(e => [e.number, e.carryOn?.localReview]), [[7, true], [100, undefined]])
    assert.match(next.message, /#7 \(local review only; do not publish/u)
    assert.doesNotMatch(next.message, /Publication held:|hold ended:|look-again time passed/u)
    assert.deepEqual((await w.poll(NOW + 100 * MINUTE)).wakes, [])
  })
}

for (const [name, first] of [["a new issue", null], ["a first claim", "Working on it."]]) {
  test(`${name} that becomes blocked before its wake arrives, or is first seen blocked, does not wake the drain by itself`, async () => {
    const w = await acceptedWorld({ 7: claim(71, "Working on it.") })
    w.issues.push(first ? { ...issue(8, T(0)), comments: 1 } : issue(8, T(0)))
    if (first) w.notes[8] = claim(81, first)
    w.refuse = "not delivered"
    assert.ok((await w.poll(NOW)).wakes[0].events.some(event => event.number === 8))
    w.notes[8] = claim(81, "Blocked: the runner is off.", T(1))
    Object.assign(w.issues[1], { comments: 1, updated_at: T(1) })
    w.issues.push({ ...issue(9, T(1)), comments: 1 })
    w.notes[9] = claim(91, "Blocked: the runner is off.", T(1))
    assert.deepEqual((await w.poll(NOW + 60_000)).wakes, [])
    assert.deepEqual(await w.carried(NOW + 25 * HOUR), [7, 8, 9])
  })
}

test("an older claim that says it is blocked stays waiting when a later progress report does not say so", async () => {
  const bare = { ...claim(71, ""), body: `Blocked: the runner is off.\n<!-- ouro-claim: ${owner.claimAs} -->` }
  const w = await acceptedWorld({ 7: bare })
  w.notes[7] = [bare, { ...statusComment(72, T(1)), body: `Progress.\n<!-- ouro-drain-status: widget-drain -->\n${DRAIN_STATUS_MARKER}` }]
  Object.assign(w.issues[0], { comments: 2, updated_at: T(1) })
  assert.deepEqual(await w.carried(NOW), [])
  assert.match((await w.wake(NOW + 24 * HOUR)).message, /#7 \(blocked or waiting, with no time to look again;/u)
})

test("an undelivered offer is dropped when the claim says it is blocked, until a day has passed", async () => {
  const w = await acceptedWorld({ 7: claim(71, ACCEPTED) })
  w.refuse = "not delivered"
  assert.deepEqual(await w.carried(NOW), [7])
  w.edit(7, `${ACCEPTED}\nBlocked: the runner is off.`, 1)
  assert.deepEqual((await w.poll(NOW + 60_000)).wakes[0].events.map(event => event.number), [100])
  assert.deepEqual(await w.carried(NOW + 25 * HOUR), [7])
})

test("a Pull request: line on an accepted claim stops its offers; naming a related one in prose does not", async () => {
  const pull = "https://github.com/acme/widgets/pull/43"
  const w = await acceptedWorld({ 7: claim(71, `${ACCEPTED}\nPull request: ${pull}`), 8: claim(81, `${ACCEPTED}\nRelates to ${pull}`) })
  assert.deepEqual(await w.carried(NOW), [8])
  w.edit(8, `${ACCEPTED}\nPull request: ${pull}`, 1)
  assert.deepEqual(await w.carried(NOW + 25 * HOUR), [])
})

// ── A claim whose pull request merged while its issue is still open ──
// GitHub's answers go through the real client. Nothing changes on the issue when its pull request merges, so between polls only
// `pulls` (what the claim names) and `links` (what GitHub links) change. Each step is a poll the runner would make anyway.
const MERGED = "merged, issue still open: finish what's left, or close it"
const pullUrl = (number, repo = "acme/widgets") => `https://github.com/${repo}/pull/${number}`
const minutes = count => NOW + count * 60_000

async function pullWorld(notes, { pulls = {}, links = {}, drain = owner } = {}) {
  const w = await world(Object.keys(notes).map(n => ({ ...issue(Number(n), T(0)), state: "open", labels: [], assignees: [], comments: [notes[n]].flat().length })), { drain })
  Object.assign(w, { notes, pulls, links, asked: 0, broken: null })
  w.comments = async (_, n) => [w.notes[n] ?? []].flat()
  const real = await connectGithub(owner.account, {
    login: owner.account, spawn: () => ({ status: 0, stdout: "synthetic" }), env: {},
    fetchImpl: async (_, init) => {
      w.asked += 1
      if (w.broken) return w.broken()
      const { query } = JSON.parse(init.body)
      const data = { viewer: { login: w.viewer ?? owner.account }, repository: {} }
      const errors = []
      const heads = query.includes("isDraft headRefName headRepository { nameWithOwner }")
      for (const [, n] of query.matchAll(/ i(\d+): issue\(/gu)) {
        const row = w.issues.find(item => item.number === Number(n))
        const nodes = w.links[n] ?? []
        const linked = heads ? nodes : nodes.map(({ headRefName, ...rest }) => rest)
        data.repository[`i${n}`] = { number: row.number, updatedAt: row.updated_at, state: "OPEN", closedByPullRequestsReferences: { totalCount: nodes.length, nodes: linked } }
      }
      for (const [, n, oid] of query.matchAll(/ c(\d+): object\(oid: "(\w+)"/gu)) data.repository[`c${n}`] = w.missing ? null : { oid }
      for (const [, alias, by, name, n] of query.matchAll(/ (q\d+): repository\(owner: "([^"]+)", name: "([^"]+)"\) \{ issueOrPullRequest\(number: (\d+)/gu)) {
        const state = w.pulls[`${by}/${name}#${n}`]
        const head = heads && w.heads?.[`${by}/${name}#${n}`]
        data[alias] = { issueOrPullRequest: state === undefined || state.type ? null : state === "ISSUE" ? { __typename: "Issue" } : { __typename: "PullRequest", state, ...head } }
        if (state === undefined || state.type) errors.push({ type: state?.type ?? "NOT_FOUND", path: [alias, "issueOrPullRequest"], message: "unreadable" })
      }
      return Response.json({ data, errors })
    },
  })
  w.api.claimChecks = real.claimChecks
  // The runner's list is unchanged between hourly inventories, so the poll gets a 304 and nothing says to look.
  w.api.changedIssues = async () => ({ notModified: true })
  w.api.get = async route => ({ body: { ...w.issues.find(item => item.number === Number(route.split("/").at(-1))) } })
  w.at = async minute => (await w.poll(minutes(minute))).wakes.flatMap(wake => wake.events.map(event => event.number))
  return w
}
const link = (number, state, mergedAt = null) => ({ number, state, mergedAt, repository: { nameWithOwner: "acme/widgets" } })
const pullHead = ref => ({ headRefName: ref, headRepository: { nameWithOwner: "worker/fork" }, isDraft: false })

function branchActivity(w, pushes) {
  const get = w.api.get
  const reads = []
  w.api.get = async (route, options) => {
    if (!route.includes("/activity?")) return get(route, options)
    const url = new URL(route, "https://api.github.com")
    assert.equal(url.pathname, "/repos/worker/fork/activity")
    assert.equal(url.searchParams.get("per_page"), "100")
    const ref = url.searchParams.get("ref")
    reads.push(ref)
    const at = pushes[ref]
    if (at instanceof Error) throw at
    return { body: at && typeof at === "object" ? at : at ? [{ timestamp: at }] : [] }
  }
  return reads
}
const keeperPush = at => ({ timestamp: at, activity_type: "push", actor: { login: "ouro-merge-keeper[bot]" } })
// Pushes every hour and a half since T(0), which keep a claim made then standing until now, newest first.
const keptUp = last => [last, ...[-90, -180, -270].map(isoAt)].map(workerPush)
const workerPush = at => ({ timestamp: at, activity_type: "push", actor: { login: "maintainer" } })

test("the merge keeper's pushes show nothing about a claim's worker", async () => {
  const keeper = minute => keeperPush(isoAt(minute))
  for (const [pushes, offered, why] of [
    [[keeper(10), workerPush(isoAt(-180))], true, "only the keeper pushed since"],
    [[keeper(10), ...keptUp(isoAt(0))], false, "the worker pushed before the keeper"],
    [[...keptUp(isoAt(0)).slice(0, 1), keeper(-1), ...keptUp(isoAt(0)).slice(1)], false, "the worker pushed after the keeper"],
    [[workerPush(isoAt(0))], false, "a late push still keeps this drain's own claim"],
    [Array(100).fill(workerPush(isoAt(0))), false, "older pushes that weren't listed may have kept it"],
    [Array(100).fill(keeper(10)), false, "a full page of the keeper's pushes can hide the worker's"],
    [{ unreadable: true }, false, "an answer that is no list says nothing"],
  ]) {
    const w = await pullWorld({ 7: claim(71, "PR: #43") }, { pulls: { "acme/widgets#43": "OPEN" } })
    w.heads = { "acme/widgets#43": pullHead("one") }
    await w.at(0)
    otherNews(w, 100)
    branchActivity(w, { "refs/heads/one": pushes })
    assert.deepEqual(await w.at(11), offered ? [7, 100] : [100], why)
  }
})

function otherNews(w, number) {
  w.issues.push({ ...issue(number, T(0)), state: "open", labels: [], comments: 0 })
  w.api.changedIssues = async () => ({ issues: [w.issues.at(-1)] })
}

for (const named of [false, true]) {
  test(`comments on a local review with a ${named ? "named" : "linked"} open PR stay restricted before and at the deadline`, async () => {
    const note = claim(71, `${named ? "PR: #43\n" : ""}${localOnly}\n${publicationWait}`)
    const w = await pullWorld({ 7: [note], 8: [] }, named ? { pulls: { "acme/widgets#43": "OPEN" } } : { links: { 7: [link(43, "OPEN")] } })
    assert.deepEqual(await w.at(0), [])
    const comment = (n, minute) => {
      const id = 10 * n + minute
      w.notes[n].push({ ...statusComment(id, T(minute), "reader"), created_at: T(minute), body: "Is this out yet?" })
      Object.assign(w.issues[n - 7], { comments: w.notes[n].length, updated_at: T(minute) })
    }
    w.api.changedIssues = async () => ({ issues: w.issues })
    comment(7, 2)
    w.refuse = "not delivered"
    const [early] = (await w.poll(NOW + 10_000)).wakes
    assert.match(early.message, /#7 .*comment 72 by reader.*do not publish/iu)
    assert.doesNotMatch(early.message, /gh ouro-pr|push the work|look-again time passed|hand the issue on/iu)
    assert.deepEqual((await w.poll(NOW + 20_000)).wakes, [early])
    for (const minute of [3, 4]) {
      comment(7, minute)
      comment(8, minute)
      const [mixed] = (await w.poll(NOW + (minute === 3 ? 30_000 : MINUTE))).wakes
      assert.match(mixed.message, /exclude the local reviews and waits/u)
      const [ordinary, limited] = mixed.message.split("Local waits:")
      assert.match(ordinary, /#8 .*comment 8[34] by reader.*gh ouro-pr claim/iu)
      assert.doesNotMatch(ordinary, /#7\b/u)
      assert.match(limited, /#7 .*comment 7[34] by reader.*do not publish/iu)
      assert.doesNotMatch(limited, /#8\b|gh ouro-pr|push the work|hand the issue on/iu)
      const event = mixed.events.find(e => e.number === 7)
      assert.equal(event.carryOn, undefined)
      assert.deepEqual(event.lookAgain, minute === 4 ? [publicationTime] : undefined)
    }
  })
}

test("a renewed local review keeps its publication reminder when a named pull request merges", async () => {
  const note = claim(71, `Pull request: #43\n${localOnly}\n${publicationWait}`)
  const renewal = ouroPrPost(72, `Claim renewed by ${owner.claimAs}: still working on this.`, `claim: ${owner.claimAs}`, T(1))
  const w = await pullWorld({ 7: [note, renewal] }, { pulls: { "acme/widgets#43": "OPEN" } })
  w.issues[0].updated_at = T(1)
  assert.deepEqual(await w.at(0), [])
  const [due] = (await w.poll(minutes(1))).wakes
  assert.deepEqual(due.events.map(e => [e.number, e.lookAgain, e.carryOn]), [[7, [publicationTime], undefined]])
  assert.match(due.message, /do not publish/iu)
  assert.doesNotMatch(due.message, /gh ouro-pr|push the work|hand the issue on/iu)
  w.pulls["acme/widgets#43"] = "MERGED"
  assert.deepEqual(await w.at(11), [])
  const [merged] = (await w.poll(minutes(12))).wakes
  assert.deepEqual(merged.events.map(e => [e.number, e.carryOn.id, e.carryOn.merged, e.carryOn.localReview]),
    [[7, 71, "acme/widgets#43", true]])
  assert.match(merged.message, /local review only; do not publish; merged, issue still open/u)
  assert.match(merged.message, /--renew/u)
  assert.match(merged.message, /check on the worker again a minute after that time.*If it refuses, read why/u)
  assert.doesNotMatch(merged.message, /finish what's left, or close it|open the pull request|release <issue link>|without `--renew`/u)
  assert.deepEqual(await w.at(13), [])
  assert.deepEqual(w.state().seen[7].lookAgain.holds, [{ key: "h7:publish", time: publicationTime }])
})

test("a linked fix from before a local review claim does not wake the reviewer", async () => {
  const w = await pullWorld({ 7: claim(71, localOnly) }, { links: { 7: [link(43, "MERGED", "2026-11-12T23:00:00Z")] } })
  assert.deepEqual([await w.at(0), await w.at(1)], [[], []])
})

for (const [name, notes, { pulls, links }, merge] of [
  ["a Pull request: line", claim(71, `Shipped. This stays open for observations.\nPull request: ${pullUrl(43)}`), { pulls: { "acme/widgets#43": "OPEN" } }, w => { w.pulls["acme/widgets#43"] = "MERGED" }],
  ["a legacy progress report", [{ ...claim(71, ""), body: `Working on it.\n<!-- ouro-claim: ${owner.claimAs} -->` }, { ...statusComment(72, T(0)), body: `PR #43\n${DRAIN_STATUS_MARKER}`, updated_at: T(1) }], { pulls: { "acme/widgets#43": "OPEN" } }, w => { w.pulls["acme/widgets#43"] = "MERGED" }],
  ["a legacy claim's own line", { ...claim(71, ""), body: `PR #43.\n<!-- ouro-claim: ${owner.claimAs} -->` }, { pulls: { "acme/widgets#43": "OPEN" } }, w => { w.pulls["acme/widgets#43"] = "MERGED" }],
  ["a pull request in another repository", claim(71, `Pull request: ${pullUrl(9, "acme/gears")}`), { pulls: { "acme/gears#9": "OPEN" } }, w => { w.pulls["acme/gears#9"] = "MERGED" }],
  ["only GitHub's link", claim(71, "Working on it."), { links: { 7: [link(43, "OPEN")] } }, w => { w.links[7] = [link(43, "MERGED", T(30))] }],
]) test(`a merge brings back a quiet claim whose issue is still open, with no other news: ${name}`, async t => {
  const w = await pullWorld({ 7: notes }, { pulls, links })
  if (Array.isArray(notes)) w.issues[0].updated_at = T(1)
  assert.deepEqual([await w.at(0), await w.at(11), await w.at(70), await w.at(95)], [[], [], [], []], "while it is open the claim stays out")
  merge(w)
  const woken = []
  for (let minute = 96; minute <= 130; minute += 1) if ((await w.at(minute)).length) woken.push(minute)
  assert.equal(woken.length, 1, "once, not on every poll")
  assert.ok(woken[0] <= 107, "within ten minutes of the merge and one more poll")
  assert.equal(w.sent.length, 1)
  assert.ok(w.sent[0][1].startsWith(`New or changed issues in acme/widgets: Carry on first: #7 (${MERGED}; quiet `), w.sent[0][1])
  t.diagnostic(w.sent[0][1].slice(0, 190))
})

test("a merged claim comes with other news at most once a day, and a second pull request keeps it out until that merges too", async () => {
  const w = await pullWorld({ 7: claim(71, `Pull request: ${pullUrl(43)}`) }, { pulls: { "acme/widgets#43": "MERGED" } })
  assert.deepEqual([await w.at(0), await w.at(1), await w.at(2)], [[], [7], []])
  const news = n => { w.issues.push({ ...issue(n, T(0)), state: "open", labels: [], comments: 0 }); w.api.changedIssues = async () => ({ issues: [w.issues.at(-1)] }) }
  news(100)
  assert.deepEqual(await w.at(3), [100])
  news(101)
  assert.deepEqual(await w.at(24 * 60 + 1), [7, 101])
  w.notes[7] = claim(71, `Pull request: ${pullUrl(43)}\nPull request: ${pullUrl(44)}`, T(2))
  w.issues[0].updated_at = T(2)
  w.pulls["acme/widgets#44"] = "OPEN"
  news(102)
  assert.deepEqual(await w.at(26 * 60), [102])
  w.pulls["acme/widgets#44"] = "MERGED"
  assert.deepEqual([await w.at(26 * 60 + 11), await w.at(26 * 60 + 12), await w.at(26 * 60 + 13)], [[], [7], []])
})

const both = `Pull request: ${pullUrl(43)}\nPull request: ${pullUrl(44)}`
for (const [name, note, { pulls, links }, offered] of [
  ["closed without merging", `Pull request: ${pullUrl(43)}`, { pulls: { "acme/widgets#43": "CLOSED" } }, false],
  ["one merged, one open", both, { pulls: { "acme/widgets#43": "MERGED", "acme/widgets#44": "OPEN" } }, false],
  ["one merged, one that can't be found", both, { pulls: { "acme/widgets#43": "MERGED" } }, false],
  ["one merged, one that can't be opened", both, { pulls: { "acme/widgets#43": "MERGED", "acme/widgets#44": { type: "FORBIDDEN" } } }, false],
  ["one merged, one closed", both, { pulls: { "acme/widgets#43": "CLOSED", "acme/widgets#44": "MERGED" } }, true],
  ["two on one line, one still open", `Pull request: ${pullUrl(43)} and ${pullUrl(44)}`, { pulls: { "acme/widgets#43": "MERGED", "acme/widgets#44": "OPEN" } }, false],
  ["two numbers on one line, one still open", "Pull request: #43, #44", { pulls: { "acme/widgets#43": "MERGED", "acme/widgets#44": "OPEN" } }, false],
  ["a link and a number, the second still open", `Pull request: ${pullUrl(43)}, then acme/gears#9`, { pulls: { "acme/widgets#43": "MERGED", "acme/gears#9": "OPEN" } }, false],
  ["merged, on a line that also names an open issue", "Pull request: #43 for #7", { pulls: { "acme/widgets#43": "MERGED", "acme/widgets#7": "ISSUE" } }, true],
  ["named one closed, linked one merged", `Pull request: ${pullUrl(43)}`, { pulls: { "acme/widgets#43": "CLOSED" }, links: { 7: [link(45, "MERGED", T(30))] } }, true],
  ["one open, one GitHub couldn't read just now", both, { pulls: { "acme/widgets#43": { type: "SERVICE_UNAVAILABLE" }, "acme/widgets#44": "OPEN" } }, false],
  ["named one merged, linked one open", `Pull request: ${pullUrl(43)}`, { pulls: { "acme/widgets#43": "MERGED" }, links: { 7: [link(45, "OPEN")] } }, false],
  ["a linked one GitHub hides", "Working on it.", { links: { 7: [link(43, "MERGED", T(30)), null] } }, false],
  ["merged, then a wait with a time", `Pull request: ${pullUrl(43)}\nWaiting for the count.\nLook again by: 2026-11-20T06:00Z`, { pulls: { "acme/widgets#43": "MERGED" } }, false],
  ["merged, then a wait without a time", `Pull request: ${pullUrl(43)}\nBlocked: the runner is off.`, { pulls: { "acme/widgets#43": "MERGED" } }, false],
  ["merged, then released", `Pull request: ${pullUrl(43)}\nClaim released.`, { pulls: { "acme/widgets#43": "MERGED" } }, false],
  ["merged, claimed by another drain", null, { pulls: { "acme/widgets#43": "MERGED" } }, false],
  ["merged, held by a label", `Pull request: ${pullUrl(43)}`, { pulls: { "acme/widgets#43": "MERGED" } }, false],
]) test(`a claim's pull requests: ${name} ${offered ? "brings it back" : "doesn't wake the drain"}`, async () => {
  const w = await pullWorld({ 7: note === null ? { ...claim(71, `Pull request: ${pullUrl(43)}`, isoAt(0), "another-drain"), created_at: isoAt(0) } : claim(71, note) }, { pulls, links })
  if (note === null) Object.assign(w.issues[0], { updated_at: isoAt(0), assignees: [{ login: owner.account }] })
  if (name.includes("label")) w.issues[0].labels = [{ name: "drain: needs ari" }]
  const woken = [...await w.at(0), ...await w.at(1), ...await w.at(12), ...await w.at(70), ...await w.at(71)]
  assert.deepEqual(woken, offered ? [7] : [])
  assert.equal(w.state().lastError, undefined)
  if (/on one line|a link and/u.test(name)) assert.equal(w.state().seen[7].pulls.length, 2)
})

test("a claim whose own progress report releases it doesn't come back when its pull request merges", async () => {
  const notes = [{ ...claim(71, ""), body: `Pull request: ${pullUrl(43)}\n<!-- ouro-claim: ${owner.claimAs} -->` }, { ...statusComment(72, T(0)), body: `Claim released: finished here.\n${DRAIN_STATUS_MARKER}`, updated_at: T(1) }]
  const w = await pullWorld({ 7: notes }, { pulls: { "acme/widgets#43": "MERGED" } })
  w.issues[0].updated_at = T(1)
  assert.deepEqual([await w.at(0), await w.at(1), await w.at(12), await w.at(61), await w.at(62)], [[], [], [], [], []])
  assert.equal(w.state().seen[7].claim, undefined)
})

test("a linked fix that merged before the claim was taken is not this claim's work", async () => {
  const w = await pullWorld({ 7: { ...claim(71, ACCEPTED), created_at: T(0) } }, { links: { 7: [link(20, "MERGED", "2026-11-12T00:00:00Z")] } })
  assert.deepEqual([await w.at(0), await w.at(1)], [[], []])
  w.issues.push({ ...issue(100, T(0)), state: "open", labels: [], comments: 0 })
  w.api.changedIssues = async () => ({ issues: [w.issues.at(-1)] })
  assert.deepEqual(await w.at(2), [7, 100])
  assert.match(w.sent[0][1], /#7 \(accepted, needs a pull request;/u)
})

test("a wait with no time says its pull request merged, and still comes back only with other news", async () => {
  const w = await pullWorld({ 7: claim(71, `Pull request: ${pullUrl(43)}\nBlocked: the runner is off.`) }, { pulls: { "acme/widgets#43": "MERGED" } })
  assert.deepEqual([await w.at(0), await w.at(1), await w.at(26 * 60)], [[], [], []])
  w.issues.push({ ...issue(100, T(0)), state: "open", labels: [], comments: 0 })
  assert.deepEqual(await w.at(28 * 60), [7, 100])
  assert.ok(w.sent[0][1].includes(`#7 (${MERGED}; blocked or waiting, with no time to look again;`))
})

test("a failed delivery keeps a merged claim's offer, and the claim is read and checked again first", async () => {
  const w = await pullWorld({ 7: claim(71, `Pull request: ${pullUrl(43)}`) }, { pulls: { "acme/widgets#43": "MERGED" } })
  await w.at(0)
  w.refuse = "not delivered"
  const [lost] = (await w.poll(minutes(1))).wakes
  const [again] = (await w.poll(minutes(2))).wakes
  assert.equal(again.id, lost.id)
  assert.deepEqual(await w.at(3), [])
  assert.equal(w.sent.length, 2)
  // An edit inside the same second changes neither the list nor the issue's time.
  const released = await pullWorld({ 7: claim(71, `Pull request: ${pullUrl(43)}`) }, { pulls: { "acme/widgets#43": "MERGED" } })
  await released.at(0)
  released.notes[7] = claim(71, `Pull request: ${pullUrl(43)}\nClaim released.`)
  assert.deepEqual([await released.at(1), await released.at(2)], [[], []])
})

test("a claim saved before Desk watched its pull request comes back after the next hourly inventory", async () => {
  const w = await pullWorld({ 7: claim(71, `Pull request: ${pullUrl(43)}`) }, { pulls: { "acme/widgets#43": "MERGED" } })
  await w.at(0)
  writeFileSync(w.paths.state, JSON.stringify(readDrainStates(w.paths.state), (key, value) => {
    if (key === "pullCheck") return undefined
    if (key !== "7" || !value.claim) return value
    const { claim: _, pulls: _pulls, claimedAt: _at, pull: _pull, ...old } = value
    return old
  }))
  assert.equal(w.state().seen[7].claim, undefined)
  assert.deepEqual([await w.at(30), await w.at(60), await w.at(61), await w.at(62)], [[], [], [7], []])
})

test("status names merged claims and says when their pull requests couldn't be checked; a failed check wakes nobody and isn't repeated every poll", async () => {
  const w = await pullWorld({ 7: claim(71, `Pull request: ${pullUrl(43)}`) }, { pulls: { "acme/widgets#43": "MERGED" } })
  const line = minute => drainStatusLines([owner], readDrainStates(w.paths.state), minutes(minute)).at(-1)
  w.broken = () => new Response(null, { status: 502 })
  await w.at(0)
  const tried = w.asked
  const saved = Object.entries(readDrainStates(w.paths.state))
  const lineWith = part => drainStatusLines([owner], Object.fromEntries(saved.map(([key, state]) => [key, { ...state, ...part }])), minutes(2)).at(-1)
  assert.match(lineWith({ pullCheck: undefined }), /claims' pull requests not checked yet$/u)
  assert.doesNotMatch(lineWith({ seen: undefined }), /pull request/u)
  assert.deepEqual([await w.at(1), await w.at(2)], [[], []])
  assert.equal(w.asked, tried)
  assert.match(line(2), /claims' pull requests not checked yet \(.*502/u)
  assert.equal(w.state().lastError, undefined)
  w.broken = null
  assert.deepEqual(await w.at(11), [])
  assert.match(line(11), /, pull request merged but issue still open: #7/u)
  assert.doesNotMatch(line(11), /pull requests (?:last|not) checked/u)
  assert.match(line(80), /claims' pull requests last checked 69m ago/u)
  w.viewer = "stranger"
  assert.deepEqual(await w.at(12), [])
  assert.equal(w.state().lastErrorCode, "drains_claim_account")
  w.viewer = undefined
  w.pulls["acme/widgets#43"] = { type: "SERVICE_UNAVAILABLE" }
  assert.deepEqual(await w.at(13), [], "an unknown answer is asked again, never taken as merged")
  assert.equal(w.state().lastErrorCode, "drains_claim_unverified")
  w.pulls["acme/widgets#43"] = "MERGED"
  assert.deepEqual([await w.at(14), await w.at(15)], [[7], []])
})

test("a poll with only enough time left to save doesn't ask about pull requests, and the next one does", async () => {
  const w = await pullWorld({ 7: claim(71, `Pull request: ${pullUrl(43)}`) }, { pulls: { "acme/widgets#43": "OPEN" } })
  await w.at(0)
  w.pulls["acme/widgets#43"] = "MERGED"
  const states = readDrainStates(w.paths.state)
  const { triedAt } = states[owner.repo].pullCheck
  const { asked } = w
  await pollDrain(owner, states, { connect: w.connect, now: minutes(11), remaining: () => 10_000 })
  assert.deepEqual([w.asked, states[owner.repo].pullCheck.triedAt], [asked, triedAt])
  await pollDrain(owner, states, { connect: w.connect, now: minutes(12), remaining: () => 20_000 })
  assert.equal(states[owner.repo].pullCheck.triedAt, new Date(minutes(12)).toISOString())
  assert.ok(states[owner.repo].seen[7].pull, "it finds the merge")
})

test("a pull request check that never answers costs neither the poll's wake nor the next one's", async t => {
  const w = await pullWorld({ 7: claim(71, `Pull request: ${pullUrl(43)}`) }, { pulls: { "acme/widgets#43": "OPEN" } })
  await w.at(0)
  let asked = 0
  let request
  const api = await connectGithub(owner.account, {
    login: owner.account, spawn: () => ({ status: 0, stdout: "synthetic" }), env: {},
    fetchImpl: (_, init) => { asked += 1; request = init.signal; return new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason))) },
  })
  w.api.claimChecks = (...args) => { if (args[5]) return api.claimChecks(...args); return new Map() }
  w.issues.push({ ...issue(100, T(0)), state: "open", labels: [], comments: 0 })
  w.api.changedIssues = async () => ({ issues: [w.issues.at(-1)] })
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const poll = w.at(11)
  for (let turn = 0; !asked && turn < 1000; turn += 1) await new Promise(setImmediate)
  t.mock.timers.tick(10_000)
  assert.deepEqual(await poll, [100])
  assert.match(w.state().pullCheck.error, /took too long/u)
  assert.equal(request.aborted, true, "an open request would keep the poll's process, and its wake, waiting")
  assert.deepEqual([await w.at(12), asked], [[], 1])
})

test("a handoff or other news doesn't wait for the next check when a pull request closes without merging", async () => {
  const w = await pullWorld({ 7: claim(71, "Working on it."), 8: claim(81, `Pull request: ${pullUrl(43)}`) }, { pulls: { "acme/widgets#43": "OPEN" }, links: { 7: [link(45, "OPEN")] } })
  assert.deepEqual(await w.at(0), [])
  w.links[7] = []
  w.notes[8] = claim(81, `Ready for review: ${work}`, T(1))
  w.issues[1].updated_at = T(1)
  w.api.changedIssues = async () => ({ issues: [w.issues[1]] })
  assert.deepEqual(await w.at(2), [8, 7])
  assert.match(w.sent[0][1], /#8 \(review the handoff;[^#]*#7 \(check the handoff;/u)
})

test("a linked pull request that is still open doesn't have its claim read again at every check", async () => {
  const w = await pullWorld({ 7: claim(71, `Ready for review: ${work}`) }, { links: { 7: [link(43, "OPEN")] } })
  let reads = 0
  const get = w.api.get
  w.api.get = route => { reads += 1; return get(route) }
  for (let minute = 0; minute < 55; minute += 1) assert.deepEqual(await w.at(minute), [])
  assert.equal(reads, 0)
})

test("a merged claim whose handoff can't be offered doesn't have the other claims read again on every poll", async () => {
  const w = await pullWorld({ 7: claim(71, `Pull request: ${pullUrl(43)}\nReady for review: ${work}`), 8: claim(81, "Working on it.") }, { pulls: { "acme/widgets#43": "MERGED" } })
  w.missing = true
  let reads = 0
  const get = w.api.get
  w.api.get = route => { reads += 1; return get(route) }
  const woken = []
  for (let minute = 0; minute <= 180; minute += 1) woken.push(...await w.at(minute))
  assert.deepEqual([woken, w.state().lastError], [[7, 8], undefined])
  assert.ok(reads <= 5, `${reads} issue reads in three hours`)
})

test("work handed over after a merge is named as well, once its commit is really there", async () => {
  const w = await pullWorld({ 7: claim(71, `Pull request: ${pullUrl(43)}\nReady for review: ${work}`) }, { pulls: { "acme/widgets#43": "MERGED" } })
  assert.deepEqual([await w.at(0), await w.at(1), await w.at(2)], [[], [7], []])
  assert.ok(w.sent[0][1].includes(`#7 (${MERGED}; review the handoff; quiet`))
  assert.ok(w.sent[0][1].includes(work))
  const gone = await pullWorld({ 7: claim(71, `Pull request: ${pullUrl(43)}\nReady for review: ${work}`) }, { pulls: { "acme/widgets#43": "MERGED" } })
  gone.missing = true
  const polls = []
  for (const minute of [0, 1, 2, 12, 60, 61, 62, 125, 126]) polls.push((await gone.at(minute)).length)
  assert.deepEqual(polls, [0, 1, 0, 0, 0, 0, 0, 0, 0])
  assert.ok(gone.sent[0][1].includes(`#7 (${MERGED}; quiet`) && !gone.sent[0][1].includes(work))
  assert.equal(gone.state().lastError, undefined)
  const refused = await pullWorld({ 7: claim(71, "Working on it.") }, { links: { 7: [link(43, "OPEN")] } })
  assert.deepEqual(await refused.at(0), [])
  refused.issues.push({ ...issue(100, T(0)), state: "open", labels: [], comments: 0 })
  refused.api.changedIssues = async () => ({ issues: [refused.issues.at(-1)] })
  refused.links[7] = []
  refused.refuse = "not delivered"
  assert.deepEqual(await refused.at(1), [7, 100])
  refused.links[7] = [link(43, "MERGED", T(30))]
  assert.deepEqual(await refused.at(2), [7, 100])
  assert.deepEqual(refused.sent.map(([, message]) => message.includes(MERGED)), [false, true], "an undelivered offer is relabelled when the pull request merges")
})

test("the pull request check leaves GitHub's GraphQL reserve alone", async () => {
  const w = await pullWorld({ 7: claim(71, `Pull request: ${pullUrl(43)}`) }, { pulls: { "acme/widgets#43": "MERGED" } })
  w.api.graphqlQuota = () => ({ remaining: 25, limit: 5000, reset: NOW / 1000 + 3600 })
  assert.deepEqual([await w.at(0), await w.at(11)], [[], []])
  assert.equal(w.asked, 0)
  assert.match(w.state().pullCheck.error, /Wait for GitHub's quota/u)
})

// #4671: a claim whose worker stopped, with its pull request left open and conflicting, came to nobody, so a drain asked the gone worker.
test("a lapsed claim comes back with its open pull request in the same wake; a push, a renewal, a wait, a hold or an unknown push keeps it out", async t => {
  const iso = ms => new Date(ms).toISOString()
  const old = iso(NOW - 3 * HOUR)
  const w = await pullWorld({
    7: claim(71, `Pull request: ${pullUrl(43)}`),
    8: claim(81, `Pull request: ${pullUrl(44)}`),
    9: [claim(91, `Pull request: ${pullUrl(49)}`), ouroPrPost(92, `Claim renewed by ${owner.claimAs}: still working on this.`, `claim: ${owner.claimAs}`, iso(NOW - HOUR))],
    10: claim(101, `Pull request: ${pullUrl(46)}\nWaiting for the ferry operator's signed ramp measurements.`),
    11: claim(111, `Pull request: ${pullUrl(47)}`),
    12: claim(121, `Pull request: ${pullUrl(48)}`),
    13: claim(131, "Working on it."),
    14: claim(141, `Pull request: ${pullUrl(50)}\nWaiting for the count.\nLook again by: 2026-11-14T06:00Z`),
    15: claim(151, `PR: #51\n${localOnly}`),
    16: claim(161, "PR: #52\nDo not publish."),
    17: claim(171, "PR: #53"),
    18: claim(181, "PR: #54"),
    19: claim(191, "PR: #55"),
  }, {
    pulls: { "acme/widgets#48": { type: "FORBIDDEN" } },
    links: { 13: [{ ...link(45, "OPEN"), ...pullHead("linked") }] },
  })
  w.heads = {}
  for (const n of [43, 44, 46, 47, 49, 50, 51, 52, 53, 54, 55]) {
    w.pulls[`acme/widgets#${n}`] = "OPEN"
    w.heads[`acme/widgets#${n}`] = pullHead(`fix/${n}`)
  }
  // Pushing a commit written yesterday still keeps the claim alive.
  w.heads["acme/widgets#44"].commits = { nodes: [{ commit: { committedDate: old } }] }
  const pushes = { "refs/heads/fix/43": old, "refs/heads/linked": old, "refs/heads/fix/44": keptUp(iso(NOW - 30 * 60_000)),
    "refs/heads/fix/54": new Error("activity unavailable"), "refs/heads/fix/55": "invalid" }
  const reads = branchActivity(w, pushes)
  w.issues.find(item => item.number === 9).updated_at = iso(NOW - HOUR)
  w.issues.find(item => item.number === 11).labels = [{ name: "drain: needs ari" }]
  w.issues.find(item => item.number === 17).labels = [{ name: "waiting" }]
  assert.deepEqual([await w.at(0), await w.at(1)], [[], []], "a lapse alone wakes nobody")
  assert.deepEqual(reads, [])
  otherNews(w, 100)
  assert.deepEqual(await w.at(2), [7, 13, 100])
  assert.deepEqual(reads.sort(), ["refs/heads/fix/43", "refs/heads/fix/44", "refs/heads/fix/54", "refs/heads/fix/55", "refs/heads/linked"])
  const [, message] = w.sent.at(-1)
  t.diagnostic(message.split(". If a newer claim")[0])
  assert.match(message, /#7 \(claim lapsed with acme\/widgets#43 open: .*now, without asking the old worker;/u)
  assert.match(message, /#13 \(claim lapsed with acme\/widgets#45 open:/u)
  assert.match(message, /If it already has a pull request, write `Pull request: <URL>` on its own line in the claim and do not open another/u)
  const status = drainStatusLines([owner], { [owner.repo]: w.state() }, minutes(2))[0]
  assert.match(status, /#18 \(push not verified\)/u)
  t.diagnostic(status.slice(status.indexOf("not offered:")))
  pushes["refs/heads/fix/43"] = iso(minutes(3))
  otherNews(w, 101)
  assert.deepEqual(await w.at(4), [13, 101], "a push since brings this drain's own claim back to life")
})

test("only verified lapsed claims accompany news, respecting human stops but not historical drain notes", async () => {
  const note = (id, body) => ({ ...statusComment(id, T(0)), created_at: T(0), body })
  const stop = "Do not resume until I sign off."
  const w = await pullWorld({
    7: [claim(71, "PR: #43"), note(72, stop)],
    8: [claim(81, "PR: #43"), note(82, stop), note(83, "I lift my hold.")],
    9: [note(90, `Blocked: optional measurements.\n${DRAIN_STATUS_MARKER}`), claim(91, "PR: #43")],
    10: claim(101, "PR: #43"),
    11: claim(111, "PR: #43 and #44"),
    12: claim(121, "PR: #43 and #45"),
  }, { pulls: { "acme/widgets#43": "OPEN", "acme/widgets#44": "OPEN", "acme/widgets#45": { type: "INTERNAL" } } })
  w.issues.find(row => row.number === 10).body = stop
  w.heads = { "acme/widgets#43": pullHead("one"), "acme/widgets#44": pullHead("two") }
  branchActivity(w, { "refs/heads/one": T(0), "refs/heads/two": [-118, -200, -270].map(isoAt).map(workerPush) })
  assert.deepEqual(await w.at(0), [])
  w.api.claimRefs = async () => { throw Object.assign(new Error("unlisted"), { status: 403 }) }
  otherNews(w, 100)
  assert.deepEqual(await w.at(1), [100])
  w.api.claimRefs = noClaims
  otherNews(w, 101)
  assert.deepEqual(await w.at(2), [8, 9, 101], "a push exactly two hours ago still counts")
  otherNews(w, 102)
  assert.deepEqual(await w.at(3), [8, 9, 11, 102])
  assert.match(w.sent.at(-1)[1], /claim lapsed with acme\/widgets#43 and acme\/widgets#44 open/u)
})

test("a trusted renewal from a different login keeps the claim live, but an outsider cannot renew it", async () => {
  const at = new Date(NOW - HOUR).toISOString()
  const renewal = (id, role) => ({ ...claimPost(id, owner.claimAs, at, "teammate"), author_association: role })
  const w = await pullWorld({
    7: [claim(71, "PR: #43"), renewal(72, "MEMBER")],
    8: [claim(81, "PR: #44"), renewal(82, "NONE")],
  }, { pulls: { "acme/widgets#43": "OPEN", "acme/widgets#44": "OPEN" } })
  for (const row of w.issues) row.updated_at = at
  w.heads = { "acme/widgets#43": pullHead("one"), "acme/widgets#44": pullHead("two") }
  const reads = branchActivity(w, { "refs/heads/one": T(0), "refs/heads/two": T(0) })
  await w.at(0)
  otherNews(w, 100)
  assert.deepEqual(await w.at(1), [8, 100])
  assert.deepEqual(reads, ["refs/heads/two"])
})

test("a claim in git can resume an unheld draft, but incomplete links and closed PRs give no offer", async () => {
  const w = await pullWorld({ 7: [], 8: claim(81, "PR: #44"), 9: claim(91, "PR: #45") }, {
    pulls: { "acme/widgets#43": "OPEN", "acme/widgets#44": "CLOSED", "acme/widgets#45": "OPEN" },
    links: { 9: [link(46, "UNKNOWN")] },
  })
  w.api.claimRefs = async () => ({ refs: { 7: revision.slice(0, 12) } })
  w.api.keptClaims = async () => new Map([[7, { ids: [revision], claims: [claim(revision, "PR: #43")] }]])
  w.heads = { "acme/widgets#43": { ...pullHead("one"), isDraft: true }, "acme/widgets#45": pullHead("two") }
  branchActivity(w, { "refs/heads/one": T(0), "refs/heads/two": T(0) })
  await w.at(0)
  otherNews(w, 100)
  assert.deepEqual(await w.at(1), [7, 100])
  assert.match(w.sent.at(-1)[1], /claim lapsed with acme\/widgets#43 open/u)
})

test("an exhausted poll budget leaves the lapse unverified without holding unrelated news", async () => {
  const w = await pullWorld({ 7: claim(71, "PR: #43") }, { pulls: { "acme/widgets#43": "OPEN" } })
  w.heads = { "acme/widgets#43": pullHead("one") }
  const reads = branchActivity(w, { "refs/heads/one": T(0) })
  await w.at(0)
  otherNews(w, 100)
  const states = { [owner.repo]: w.state() }
  const before = w.asked
  await pollDrain(owner, states, { connect: w.connect, now: minutes(1), remaining: () => w.asked === before ? 40_000 : 5_000 })
  assert.deepEqual(reads, [])
  assert.deepEqual(states[owner.repo].pending.map(event => event.number), [100])
  assert.match(states[owner.repo].lastError, /too little time/u)
})

test("a backlog of older PRs does not consume the time for delivering the actual wake", async () => {
  const notes = Object.fromEntries(Array.from({ length: 50 }, (_, n) => [n + 1, claim(n + 1, `PR: #${200 + n}`)]))
  const w = await pullWorld(notes)
  w.heads = {}
  for (let n = 200; n < 250; n++) {
    w.pulls[`acme/widgets#${n}`] = "OPEN"
    w.heads[`acme/widgets#${n}`] = pullHead(`branch-${n}`)
  }
  await w.at(0)
  otherNews(w, 100)
  const get = w.api.get
  let left = 40_000
  w.api.get = async route => {
    left -= 900
    return route.includes("/activity?") ? { body: [{ timestamp: T(0) }] } : get(route)
  }
  const states = { [owner.repo]: w.state() }
  await pollDrain(owner, states, { connect: w.connect, now: minutes(1), remaining: () => left })
  assert.ok(left >= 5_000 && left < 40_000)
  const events = states[owner.repo].pending
  assert.equal(events.at(-1).number, 100)
  assert.ok(events.length > 1 && events.length < 51)
  assert.ok(events.slice(0, -1).every(event => event.carryOn?.lapsed))

  const legacy = w.state()
  for (const marker of Object.values(legacy.seen)) delete marker.renewedAt
  left = 40_000
  await pollDrain(owner, { [owner.repo]: legacy }, { connect: w.connect, now: minutes(1), remaining: () => left })
  assert.ok(left >= 5_000)
  assert.ok(legacy.pending.some(event => event.number === 100))

  const slow = w.state()
  const asked = w.asked
  await pollDrain(owner, { [owner.repo]: slow }, { connect: w.connect, now: minutes(1), remaining: () => 40_000 - (w.asked - asked) * 14_000 })
  assert.ok(w.asked - asked <= 2)
  assert.deepEqual(slow.pending.map(event => event.number), [100])

  const upgrade = w.state()
  for (const marker of Object.values(upgrade.seen)) delete marker.renewedAt
  left = 40_000
  w.api.get = async route => { left -= 100; return get(route) }
  w.api.newsOf = async () => { left -= 14_000; return new Map() }
  await pollDrain(owner, { [owner.repo]: upgrade }, { connect: w.connect, now: minutes(1), remaining: () => left })
  assert.ok(left >= 5_000)
  assert.ok(upgrade.pending.some(event => event.number === 100))
})

test("a stop on a newly discovered linked claim creates no wake; lifting it permits pickup with news", async () => {
  const w = await pullWorld({}, { links: { 7: [{ ...link(43, "OPEN"), ...pullHead("one") }] } })
  await w.at(0)
  const row = { ...issue(7, T(0)), state: "open", assignees: [], labels: [], comments: 2 }
  w.issues.push(row)
  w.notes[7] = [claim(71, "Working on it."), { ...statusComment(72, T(0)), created_at: T(0), body: "Do not resume until I sign off." }]
  w.api.changedIssues = async () => ({ issues: [row] })
  branchActivity(w, { "refs/heads/one": T(0) })
  assert.deepEqual(await w.at(1), [])
  w.notes[7].push({ ...statusComment(73, T(0)), created_at: T(0), body: "I lift my hold." })
  row.comments++
  otherNews(w, 100)
  w.api.changedIssues = async () => ({ issues: w.issues })
  assert.deepEqual(await w.at(2), [7, 100])
})

test("a merge observed during the push check supersedes pickup and is reported only once", async () => {
  const w = await pullWorld({ 7: claim(71, "PR: #43") }, { pulls: { "acme/widgets#43": "OPEN" } })
  w.heads = { "acme/widgets#43": pullHead("one") }
  await w.at(0)
  otherNews(w, 100)
  const get = w.api.get
  w.api.get = async route => {
    if (!route.includes("/activity?")) return get(route)
    w.pulls["acme/widgets#43"] = "MERGED"
    return { body: [{ timestamp: T(0) }] }
  }
  assert.deepEqual(await w.at(11), [100])
  assert.deepEqual([await w.at(12), await w.at(13)], [[7], []])
  assert.match(w.sent.at(-1)[1], /merged, issue still open/u)
  assert.ok(w.sent.every(([, message]) => !message.includes("claim lapsed")))
})

test("when only one PR merges during verification, the wake names only the remaining open PR", async () => {
  const w = await pullWorld({ 7: claim(71, "PR: #43 and #44") }, { pulls: { "acme/widgets#43": "OPEN", "acme/widgets#44": "OPEN" } })
  w.heads = { "acme/widgets#43": pullHead("one"), "acme/widgets#44": pullHead("two") }
  await w.at(0)
  otherNews(w, 100)
  const get = w.api.get
  w.api.get = async route => {
    if (!route.includes("/activity?")) return get(route)
    w.pulls["acme/widgets#43"] = "MERGED"
    return { body: [{ timestamp: T(0) }] }
  }
  assert.deepEqual(await w.at(11), [7, 100])
  assert.match(w.sent.at(-1)[1], /claim lapsed with acme\/widgets#44 open/u)
  w.pulls["acme/widgets#44"] = "MERGED"
  assert.deepEqual([await w.at(22), await w.at(23), await w.at(24)], [[], [7], []])
})

test("a lapsed linked PR accompanies news even during the daily rest of an accepted claim", async () => {
  const w = await pullWorld({ 7: claim(71, ACCEPTED), 8: claim(81, ACCEPTED) })
  await w.at(0)
  otherNews(w, 100)
  assert.deepEqual(await w.at(1), [7, 8, 100])
  w.links[7] = [{ ...link(43, "OPEN"), ...pullHead("one") }]
  branchActivity(w, { "refs/heads/one": new Date(minutes(5)).toISOString() })
  otherNews(w, 101)
  assert.deepEqual(await w.at(130), [7, 101])
  assert.match(w.sent.at(-1)[1], /claim lapsed with acme\/widgets#43 open/u)
})

test("finding a lapsed linked PR does not wake alone or acknowledge a missing checkpoint", async () => {
  const w = await pullWorld({}, { links: { 7: [{ ...link(43, "OPEN"), ...pullHead("one") }] } })
  await w.at(0)
  w.notes[7] = claim(71, "Working on it.")
  const row = { ...issue(7, T(0)), state: "open", assignees: [], labels: [], comments: 1 }
  w.issues.push(row)
  w.api.changedIssues = async () => ({ issues: [row] })
  branchActivity(w, { "refs/heads/one": T(0) })
  assert.deepEqual(await w.at(1), [])
  w.notes[7] = claim(71, `Ready for review: ${work}`)
  w.missing = true
  otherNews(w, 100)
  w.api.changedIssues = async () => ({ issues: w.issues })
  assert.deepEqual(await w.at(2), [7, 100])
  assert.match(w.sent.at(-1)[1], /claim lapsed with acme\/widgets#43 open/u)
  assert.ok(!w.sent.at(-1)[1].includes(work))
  assert.equal(w.state().seen[7].notifiedHandoffs, undefined)
  w.missing = false
  w.links[7] = []
  w.api.changedIssues = async () => ({ issues: [row] })
  assert.deepEqual(await w.at(3), [7])
  assert.ok(w.sent.at(-1)[1].includes(work))
})

test("only an applicable draft hold reserves the draft, including holds in git or on another linked issue", async () => {
  const hold = "Look again by: 2026-11-14T06:00Z\nHold: h8:publish"
  const w = await pullWorld({ 7: claim(71, "PR: #43"), 8: claim(81, "PR: #44"), 9: claim(91, "PR: #45"), 10: claim(101, "PR: #46"), 11: claim(111, hold) })
  const bodies = { 43: "Fixes #7", 44: `Fixes #8\n${hold}`, 45: "Fixes #9", 46: "Fixes #10 and #11" }
  w.heads = {}
  for (const number of Object.keys(bodies)) {
    w.pulls[`acme/widgets#${number}`] = "OPEN"
    w.heads[`acme/widgets#${number}`] = { ...pullHead(`fix-${number}`), isDraft: true }
  }
  w.api.claimRefs = async () => ({ refs: { 45: revision.slice(0, 12) } })
  w.api.keptClaims = async () => new Map([[45, { ids: [revision], claims: [claim(revision, hold)] }]])
  w.api.openPulls = async () => Object.entries(bodies).map(([number, body]) => ({ number: Number(number), state: "open", draft: true, updated_at: T(0), user: { login: owner.account }, body }))
  w.pull = async (_, n) => (await w.api.openPulls()).find(row => row.number === n)
  writeFileSync(w.paths.config, JSON.stringify({ drains: [owner], endedHolds: ["h9:build"] }))
  const reads = branchActivity(w, { "refs/heads/fix-43": T(0) })
  await w.at(0)
  otherNews(w, 100)
  assert.deepEqual(await w.at(1), [7, 100])
  assert.deepEqual(reads, ["refs/heads/fix-43"])
})

test("an unkeyed git wait, an open sibling's hold or a new claim on either keeps the draft out", async () => {
  for (const change of ["wait", "sibling", "draft claim", "other claim"]) {
    const w = await pullWorld({ 7: claim(71, "PR: #43"), 11: [] }, { pulls: { "acme/widgets#43": "OPEN" } })
    w.heads = { "acme/widgets#43": { ...pullHead("one"), isDraft: true } }
    const draft = { number: 43, state: "open", draft: true, updated_at: T(0), user: { login: owner.account }, body: "Fixes #7 and #11" }
    w.api.openPulls = async () => [draft]
    w.pull = async () => draft
    writeFileSync(w.paths.config, JSON.stringify({ drains: [owner], endedHolds: ["h9:build"] }))
    const sibling = w.issues[1]
    if (change === "sibling") sibling.labels.push({ name: "drain: needs ari" })
    if (change === "wait") {
      w.api.claimRefs = async () => ({ refs: { 43: revision.slice(0, 12) } })
      w.api.keptClaims = async () => new Map([[43, { ids: [revision], claims: [claim(revision, "Look again by: 2026-11-14T06:00Z")] }]])
    }
    const get = w.api.get
    w.api.get = async route => {
      if (!route.includes("/activity?")) return get(route)
      if (change.endsWith("claim")) w.api.claimRefs = async () => ({ refs: { [change === "draft claim" ? 43 : 11]: revision.slice(0, 12) } })
      return { body: [{ timestamp: T(0) }] }
    }
    await w.at(0)
    otherNews(w, 100)
    assert.deepEqual(await w.at(1), [100], change)
    if (change === "sibling") {
      sibling.state = "closed"
      otherNews(w, 101)
      w.api.changedIssues = async () => ({ issues: [sibling, w.issues.at(-1)] })
      assert.deepEqual(await w.at(2), [7, 101])
    }
  }
})

test("an upgraded draft rechecks old git wait evidence and does not mistake a missing sibling verdict for permission", async () => {
  const w = await pullWorld({ 7: claim(71, "PR: #43"), 11: [] }, { pulls: { "acme/widgets#43": "OPEN" } })
  w.heads = { "acme/widgets#43": { ...pullHead("one"), isDraft: true } }
  const draft = { number: 43, state: "open", draft: true, updated_at: T(0), user: { login: owner.account }, body: "Fixes #7 and #11" }
  w.api.openPulls = async () => [draft]
  w.pull = async () => draft
  w.api.claimRefs = async () => ({ refs: { 43: revision.slice(0, 12) } })
  w.api.keptClaims = async () => new Map([[43, { ids: [revision], claims: [claim(revision, "Working on it.")] }]])
  writeFileSync(w.paths.config, JSON.stringify({ drains: [owner], endedHolds: ["h9:build"] }))
  branchActivity(w, { "refs/heads/one": T(0) })
  await w.at(0)
  otherNews(w, 100)
  for (const unknown of [false, true]) {
    const state = w.state()
    delete state.drafts.seen[43].git[43].other
    if (unknown) delete state.seen[11].issueHeld
    await pollDrain({ ...owner, endedHolds: ["h9:build"] }, { [owner.repo]: state }, { connect: w.connect, now: minutes(1) })
    assert.deepEqual(state.pending.map(event => event.number), unknown ? [100] : [7, 100])
  }
})

test("a late credential refusal fences even an unrelated edit during a full inventory", async () => {
  const w = await pullWorld({ 7: claim(71, "PR: #43"), 100: [] }, { pulls: { "acme/widgets#43": "OPEN" } })
  w.heads = { "acme/widgets#43": pullHead("one") }
  const get = w.api.get
  w.api.get = async route => {
    if (!route.includes("/activity?")) return get(route)
    w.api.claimRefs = async () => { throw Object.assign(new Error("Login refused"), { status: 401 }) }
    return { body: [{ timestamp: T(0) }] }
  }
  await w.at(0)
  Object.assign(w.issues[1], { title: "Changed", updated_at: T(1) })
  assert.deepEqual(await w.at(61), [])
  assert.match(w.state().lastError, /Login refused/u)
  assert.ok(w.state().pending.some(event => event.number === 100 && event.waitForRead))
})

test("a stop, claim or assignment arriving during a push check prevents pickup, even in the same second", async () => {
  for (const change of ["body", "comment", "label", "assignee", "git", "refusal", "quota", "late limit", "late refusal"]) {
    const w = await pullWorld({ 7: claim(71, "PR: #43") }, { pulls: { "acme/widgets#43": "OPEN" } })
    w.heads = { "acme/widgets#43": pullHead("one") }
    const row = w.issues[0]
    row.labels.push("bug")
    row.assignees.push({ login: owner.account })
    const get = w.api.get
    w.api.get = async route => {
      if (!route.includes("/activity?")) return get(route)
      if (change === "body") row.body = "Do not resume until I sign off."
      if (change === "comment") w.notes[7] = claim(71, "PR: #43\nLook again by: 2026-11-14T06:00Z")
      if (change === "label") row.labels.push({ name: "waiting" })
      if (change === "assignee") row.assignees.push({ login: "another-worker" })
      if (change === "git") w.api.claimRefs = async () => ({ refs: { 7: "a".repeat(12) } })
      if (change === "refusal") throw Object.assign(new Error("Login refused"), { status: 401 })
      if (change === "late limit") w.api.claimRefs = async () => { throw Object.assign(new Error("Rate limited"), { status: 429 }) }
      if (change === "late refusal") w.api.claimRefs = refusedToken
      if (change === "quota") w.api.quota = () => ({ remaining: 0, limit: 5000, reset: NOW / 1000 + 3600 })
      return { body: [{ timestamp: T(0) }] }
    }
    await w.at(0)
    otherNews(w, 100)
    assert.deepEqual(await w.at(1), change.endsWith("refusal") ? [] : [100], change)
  }
})

test("a Pull request: line on an older claim's separate progress report stops its offers", async () => {
  const bare = { ...claim(71, ""), body: `${ACCEPTED}\n<!-- ouro-claim: ${owner.claimAs} -->` }
  const w = await acceptedWorld({ 7: bare })
  assert.deepEqual(await w.carried(NOW), [7])
  w.notes[7] = [bare, { ...statusComment(72, T(1)), body: `Pull request: https://github.com/acme/widgets/pull/43\n${DRAIN_STATUS_MARKER}` }]
  Object.assign(w.issues[0], { comments: 2, updated_at: T(1) })
  assert.deepEqual(await w.carried(NOW + 25 * HOUR), [])
})

test("an accepted claim without the status marker is offered and rests the same way", async () => {
  const bare = { ...claim(71, ""), body: `${ACCEPTED}\n<!-- ouro-claim: ${owner.claimAs} -->` }
  const w = await acceptedWorld({ 7: bare, 8: { ...claim(81, ""), body: `Working on it.\n<!-- ouro-claim: ${owner.claimAs} -->` } })
  // Acceptance can also be on the separate progress report that only these older claims use.
  w.notes[8] = [w.notes[8], { ...statusComment(82, T(1)), body: `${ACCEPTED}\n${DRAIN_STATUS_MARKER}` }]
  Object.assign(w.issues[1], { comments: 2, updated_at: T(1) })
  const { message } = await w.wake(NOW)
  assert.match(message, /#7 \(accepted, needs a pull request; [^)]*\) \S+#issuecomment-71, #8 \(accepted, needs a pull request; [^)]*\) \S+#issuecomment-82\./u)
  assert.deepEqual(await w.carried(NOW + HOUR), [])
  assert.deepEqual(await w.carried(NOW + 24 * HOUR), [7, 8])
})

test("a newer progress report that asks for changes ends an older claim's acceptance", async () => {
  const bare = { ...claim(71, ""), body: `${ACCEPTED}\n<!-- ouro-claim: ${owner.claimAs} -->` }
  const w = await acceptedWorld({ 7: bare })
  w.notes[7] = [bare, { ...statusComment(72, T(1)), body: `Changes needed: a second read found a fault.\n${DRAIN_STATUS_MARKER}` }]
  Object.assign(w.issues[0], { comments: 2, updated_at: T(1) })
  assert.match((await w.wake(NOW)).message, /#7 \(check the handoff;/u)
})

test("a wake does not read an accepted claim that is at rest again; a reply on its issue still brings it", async () => {
  const w = await acceptedWorld({ 7: claim(71, ACCEPTED) })
  assert.deepEqual(await w.carried(NOW), [7])
  const reads = []
  w.api.get = async url => { reads.push(url); return { body: { ...w.issues[0], state: "open", labels: [] } } }
  let changed = []
  w.api.changedIssues = async () => ({ issues: changed })
  changed = [issue(200, T(1))]
  assert.deepEqual((await w.poll(NOW + 60_000)).wakes[0].events.map(event => event.number), [200])
  assert.deepEqual(reads, [])
  w.notes[7] = [claim(71, ACCEPTED), { ...statusComment(72, T(2), "reader"), created_at: T(2), body: "Is this out yet?" }]
  Object.assign(w.issues[0], { comments: 2, updated_at: T(2) })
  changed = [w.issues[0]]
  const [reply] = (await w.poll(NOW + 120_000)).wakes
  assert.match(reply.message, /#7 \(accepted, needs a pull request; [^)]*comment 72 by reader\)/u)
})

test("dependency PR links are not a pull request for this claim", async () => {
  const w = await world([1, 2].map(number => ({ ...issue(number, T(0)), comments: 1 })), { drain: owner })
  w.comments = async (_, n) => [claim(n, `${n === 1 ? "Dependency" : "Pull request"}: https://github.com/acme/widgets/pull/43\nReady for review: ${work}`)]
  w.api.claimChecks = async (_, candidates) => new Map(candidates.map(item => [item.number, false]))
  assert.deepEqual((await w.poll()).wakes[0]?.events.map(event => event.number), [1])
})

test("a 304 retry verifies same-second claim edits and a hold before replaying the handoff", async () => {
  const row = { ...issue(7, T(0)), state: "open", comments: 1, labels: [] }
  const w = await causeWorld([row], owner)
  let note = claim(42, `Ready for review: ${work}`)
  w.comments = async () => [note]
  w.api.claimChecks = async () => new Map([[7, false]])
  const [first] = (await w.run("poll", 0)).wakes
  w.api.changedIssues = async () => ({ notModified: true })
  w.api.get = async () => ({ body: row })
  const next = work.replace(revision, "c".repeat(40))
  note = claim(42, `Ready for review: ${next}`)
  const [retry] = (await w.run("poll", 60)).wakes
  assert.ok(retry.message.includes(next))
  assert.notEqual(retry.id, first.id)
  assert.equal(ackWake({ paths: w.paths, repo: owner.repo, wake: first.id, now: NOW }).changed, false)
  row.labels = [{ name: "blocked" }]
  assert.deepEqual((await w.run("poll", 120)).wakes, [])
  assert.equal(ackWake({ paths: w.paths, repo: owner.repo, wake: retry.id, now: NOW }).changed, false)
})

test("a 304 cannot repeat a withdrawn wait or lose a newly due wait on the handoff", async () => {
  const row = { ...issue(7, T(0)), comments: 1, state: "open", labels: [] }
  const w = await causeWorld([row], owner)
  w.comments = async () => [claim(42, `Ready for review: ${work}`)]
  w.api.claimChecks = async () => new Map([[7, false]])
  assert.equal((await w.run("poll", 0)).wakes.length, 1)
  w.api.changedIssues = async () => ({ notModified: true })
  w.api.get = async () => ({ body: row })
  row.body = "Look again by: 2026-11-13T06:01Z"
  const out = await w.run("poll", 60)
  assert.deepEqual(out.wakes[0].events.map(event => event.why), ["look-again time passed"])
  row.body = "Look again by: 2026-11-13T07:00Z"
  assert.deepEqual((await w.run("poll", 120)).wakes, [])
})

test("an omitted claim costs nothing on idle or routine updates and must be readable before an unrelated wake", async () => {
  const rows = [7, 8].map(number => ({ ...issue(number, T(0)), comments: 1, state: "open", labels: [] }))
  const w = await causeWorld(rows, owner)
  const namedStatus = at => ({ ...statusComment(81, at), body: `Working.\n<!-- ouro-drain-status: widget-drain -->\n${DRAIN_STATUS_MARKER}` })
  const notes = { 7: claim(71, "Working."), 8: namedStatus(T(0)) }
  w.comments = async (_, n) => [notes[n]]
  w.api.claimChecks = async () => new Map([[7, false]])
  await w.run("poll", 0)
  const reads = []
  w.api.get = async route => {
    reads.push(route)
    return { body: rows[0] }
  }
  w.api.changedIssues = async () => ({ notModified: true })
  assert.deepEqual((await w.run("poll", 60)).wakes, [])
  rows[1].updated_at = T(1)
  notes[8] = namedStatus(T(1))
  w.api.changedIssues = async () => ({ issues: [rows[1]] })
  assert.deepEqual((await w.run("poll", 120)).wakes, [])
  assert.deepEqual(reads, [])
  notes[7] = claim(71, "Blocked: waiting for the release owner.")
  w.api.changedIssues = async () => ({ issues: [issue(9, T(2))] })
  const out = await w.run("poll", 180)
  assert.deepEqual(out.errors, [])
  assert.deepEqual(out.wakes[0].events.map(event => event.number), [9])
  assert.deepEqual(reads, ["/repos/acme/widgets/issues/7"])
})

test("page two of both inventories: a legacy claim precedes a fresh issue, a reply and a timed review", async t => {
  const rows = Array.from({ length: 102 }, (_, i) => ({ ...issue(i + 1, T(0)), state: "open", labels: [], comments: 0 }))
  const legacy = rows[100]
  legacy.comments = 101
  rows[101].body = "Look again by: 2026-11-13T06:01Z"
  const replies = Array.from({ length: 100 }, (_, i) => statusComment(i + 1, T(0), "reader"))
  replies.push(claim(811, `Replay passed on ${work}. Review pending.`))
  const w = await causeWorld([], owner)
  const requests = []
  let phase = "seed"
  const page = (url, items) => {
    const n = Number(url.searchParams.get("page"))
    assert.equal(url.searchParams.get("per_page"), "100")
    return Response.json(items.slice((n - 1) * 100, n * 100), { headers: n === 1 ? { link: '<next>; rel="next"' } : {} })
  }
  w.connect = () => connectGithub(owner.account, {
    login: owner.account, spawn: () => ({ status: 0, stdout: "synthetic" }), env: {},
    fetchImpl: async (target, init) => {
      const url = new URL(target)
      const route = url.pathname.replace("/repos/acme/widgets/issues", "")
      if (route.endsWith("/git/matching-refs/ouro-claims/")) return init.headers["If-None-Match"] ? new Response(null, { status: 304 }) : Response.json([], { headers: { etag: "none" } })
      requests.push(route || "list")
      if (!route && url.searchParams.get("state") === "open") return page(url, rows)
      if (!route && phase === "news") return Response.json([issue(103, T(3)), { ...rows[1], updated_at: T(2), comments: 1 }])
      if (!route) return new Response(null, { status: 304 })
      if (route === "/101/comments") return page(url, replies)
      if (route === "/101" || route === "/102") return Response.json(rows[Number(route.slice(1)) - 1])
      assert.equal(route, "/graphql")
      const { query } = JSON.parse(init.body)
      if (query.includes("closedByPullRequestsReferences")) {
        return Response.json({ data: { viewer: { login: owner.account }, repository: { i101: {
          number: 101, updatedAt: T(0), state: "OPEN", closedByPullRequestsReferences: { totalCount: 0 },
        } } } })
      }
      // GitHub batched news can cover the reply but not the entire older claim history.
      const empty = { pageInfo: { hasNextPage: false }, nodes: [] }
      const reply = { databaseId: 42, createdAt: T(2), updatedAt: T(2), body: "Also here.", author: { login: "reader", __typename: "User" } }
      return Response.json({ data: { repository: {
        i101: { comments: { ...empty, totalCount: 101 }, timelineItems: empty },
        i2: { comments: { ...empty, totalCount: 1, nodes: [reply] }, timelineItems: empty },
      } } })
    },
  })
  const seed = await w.run("poll", 0)
  assert.deepEqual(seed.errors, [])
  assert.deepEqual(seed.wakes, [])
  assert.equal(seed.calls, 7, "the inventory, one list of the claims kept in git, and one of the claim's pull requests")
  phase = "news"
  const out = await w.run("poll", 60)
  assert.deepEqual(out.errors, [])
  const [wake] = out.wakes
  assert.deepEqual(wake.events.map(event => [event.number, event.why]), [
    [101, "carry on"], [103, "new issue"], [2, "comment 42 by reader"], [102, "look-again time passed"],
  ])
  assert.match(wake.message, /#101 .*#103 .*#2 .*#102 .*Open the `draining-issues` skill.*are reminders to review/u)
  assert.ok(wake.message.includes(work))
  assert.equal(out.calls, 11)
  assert.equal(requests.filter(request => request === "/101/comments").length, 4)
  assert.equal(ackWake({ paths: w.paths, repo: owner.repo, wake: wake.id, now: NOW }).changed, true)
  phase = "idle"
  const idle = await w.run("poll", 120)
  assert.deepEqual(idle.errors, [])
  assert.deepEqual(idle.wakes, [])
  assert.equal(idle.calls, 2, "nothing new among the issues or the claims, and GitHub counts neither")
  t.diagnostic(`102 issues, 101 comments on the claim: ${seed.calls} seed requests, ${out.calls} at delivery, ${idle.calls} on idle 304. ${wake.message}`)
})

test("a claim-only retry never revives withdrawn work when the claim comment is edited at the same second", async () => {
  const row = { ...issue(7, T(0)), comments: 1, state: "open", labels: [] }
  const w = await causeWorld([row], owner)
  let note = claim(42, `Ready for review: ${work}`)
  w.comments = async () => [note]
  w.api.claimChecks = async () => new Map([[7, false]])
  const [first] = (await w.run("poll", 0)).wakes
  w.api.changedIssues = async () => ({ notModified: true })
  w.api.get = async () => ({ body: row })
  note = claim(42, "Working.")
  const retry = await w.run("poll", 1)
  assert.deepEqual(retry.errors, [])
  assert.deepEqual(retry.wakes, [])
  assert.equal(ackWake({ paths: w.paths, repo: owner.repo, wake: first.id, now: NOW }).changed, false)
})

test("a failed unlisted issue read holds only that new assignment and cannot move the delta past other work", async () => {
  const w = await causeWorld([], owner)
  await w.run("poll", 0)
  const first = { ...issue(7, T(0)), state: "open", comments: 0 }
  w.issues = [first]
  await w.run("poll", 60)
  w.api.changedIssues = async () => ({ issues: [issue(8, T(1))] })
  w.api.get = async () => { throw new Error("unread issue") }
  const partial = await w.run("poll", 120)
  assert.match(partial.errors[0]?.error ?? "", /unread issue/u)
  assert.deepEqual(partial.wakes[0].events.map(event => event.number), [8])
  w.issues.push(issue(8, T(1)))
  w.api.get = async () => ({ body: { ...first, labels: [] } })
  const healthy = await w.run("poll", 180)
  assert.deepEqual(healthy.errors, [])
  assert.deepEqual(healthy.wakes[0].events.map(event => event.number), [7, 8])
})

test("pending new work cannot be reassigned after a failed listing or incomplete current issue", async () => {
  const w = await causeWorld([], owner)
  await w.run("poll", 0)
  w.issues.push({ ...issue(7, T(0)), state: "open", comments: 0, labels: [] })
  const [wake] = (await w.run("poll", 1)).wakes
  w.api.changedIssues = async () => ({ notModified: true })
  w.api.get = async () => ({ body: { number: 7 } })
  const incomplete = await w.run("poll", 2)
  assert.deepEqual(incomplete.wakes, [])
  assert.equal(incomplete.errors.length, 1)
  const read = w.api.changedIssues
  w.api.changedIssues = async () => { throw new Error("unavailable") }
  const failed = await w.run("poll", 3)
  assert.deepEqual(failed.wakes, [])
  w.api.changedIssues = read
  w.api.get = async () => ({ body: w.issues[0] })
  assert.deepEqual((await w.run("poll", 4)).wakes, [wake])
})

test("a pending new assignment retains its live review when a peer claim is news", async () => {
  const w = await causeWorld([], owner)
  await w.run("poll", 0)
  const row = { ...issue(7, T(0), "Waiting", "Look again by: 2026-11-13T06:01Z"), comments: 0 }
  w.issues.push(row)
  const [mixed] = (await w.run("poll", 60)).wakes
  assert.deepEqual(mixed.events[0].lookAgain, ["2026-11-13T06:01Z"])
  row.comments = 1
  row.updated_at = T(1)
  w.comments = async () => [claim(71, "Working.", T(1), "peer")]
  const [retry] = (await w.run("poll", 120)).wakes
  assert.deepEqual(retry?.events.map(event => event.why), ["comment 71 by maintainer"])
  assert.deepEqual(retry.events[0].lookAgain, ["2026-11-13T06:01Z"])
  assert.match(retry.message, /Passed times are reminders to review/u)
  assert.notEqual(mixed.id, retry.id)
})

test("a released legacy claim drops from a failed delivery without suppressing separate feedback", async () => {
  const w = await causeWorld([issue(8, T(0))], owner)
  await w.run("poll", 0)
  w.issues.push({ ...issue(7, T(0)), comments: 1 })
  w.issues[0] = issue(8, T(1), "Revised")
  let note = claim(71, `Progress on ${work}.`)
  w.comments = async () => [note]
  w.api.claimChecks = async () => new Map([[7, false]])
  const [first] = (await w.run("poll", 60)).wakes
  assert.deepEqual(first.events.map(event => event.number), [7, 8])
  const open = w.api.openIssues
  w.api.openIssues = async () => { throw new Error("listing unavailable") }
  const [partial] = (await w.run("poll", 120)).wakes
  assert.deepEqual(partial.events.map(event => event.number), [8])
  assert.equal(ackWake({ paths: w.paths, repo: owner.repo, wake: partial.id, now: NOW }).changed, true)
  note = claim(71, "Claim released.")
  w.api.openIssues = open
  const settled = await w.run("poll", 180)
  assert.deepEqual(settled.errors, [])
  assert.deepEqual(settled.wakes, [])
  assert.deepEqual(w.state().pending, [])
})

test("an unread assignment stays pending while a sibling lands; a peer claim replaces it before retry", async () => {
  const w = await causeWorld([], owner)
  await w.run("poll", 0)
  w.issues.push({ ...issue(7, T(0)), comments: 0 })
  const [old] = (await w.run("poll", 1)).wakes
  w.issues[0].updated_at = T(1)
  w.issues[0].comments = 1
  w.issues.push(issue(8, T(2)))
  w.comments = async () => { throw new Error("read interrupted") }
  const partial = await w.run("poll", 2)
  assert.match(partial.errors[0].error, /read interrupted/u)
  assert.deepEqual(partial.wakes[0].events.map(event => event.number), [8])
  assert.equal(ackWake({ paths: w.paths, repo: owner.repo, wake: old.id, now: NOW }).changed, false)
  assert.equal(ackWake({ paths: w.paths, repo: owner.repo, wake: partial.wakes[0].id, now: NOW }).changed, true)
  assert.deepEqual(w.state().pending.map(event => event.number), [7])
  w.comments = async () => [claim(71, "Working.", T(1), "peer")]
  const [wake] = (await w.run("poll", 3)).wakes
  assert.deepEqual(wake.events.map(event => event.why), ["comment 71 by maintainer"])
  assert.equal(ackWake({ paths: w.paths, repo: owner.repo, wake: wake.id, now: NOW }).changed, true)
  assert.deepEqual(w.state().pending, [])
})

test("a comment whose author has no account any more still wakes a drain without a name", async () => {
  const w = await causeWorld([issue(7, T(0))])
  await w.run("poll", 0)
  Object.assign(w.issues[0], { comments: 1, updated_at: T(1) })
  w.comments = async () => [{ ...claim(71, "Still broken.", T(1)), body: "Still broken.", user: null }]
  const [wake] = (await w.run("poll", 1)).wakes
  assert.deepEqual(wake.events.map(event => event.why), ["comment 71 by nobody"])
})

test("what a deleted account says on an issue is told once, wherever its claim is kept, and never frees it", async () => {
  const nobody = post => ({ ...post, user: null })
  for (const drain of [DRAIN, owner]) for (const claimIn of ["comments", "git"]) for (const [what, post] of [["comment", personSays(20, T(1))], ["release", releasePost(20, "peer", T(1))]]) {
    const claimed = claimPost(1, "peer", T(0))
    const notes = claimIn === "git" ? [] : [claimed]
    const w = await gitWorld([unassigned(7, T(0), { comments: notes.length })], claimIn === "git" ? { 7: [claimed] } : {}, { 7: notes }, drain)
    await w.poll()
    w.listChanges()
    const say = post => { notes.push(post); Object.assign(w.issues[0], { comments: notes.length, updated_at: post.updated_at }) }
    say(nobody(post))
    const why = `${drain.claimAs ?? "unnamed"}, ${what}, claimed in ${claimIn}`
    assert.deepEqual([await toldBy(w), await toldBy(w)], [[[7, "comment 20 by nobody"]], []], why)
    say(personSays(21, T(2)))
    assert.deepEqual([await toldBy(w), await toldBy(w)], [[[7, "comment 21 by person"]], []], why)
  }
  const notes = [claimPost(1, "peer", T(0)), releasePost(2, "peer", T(0)), nobody(claimPost(3, "other", T(0)))]
  const w = await gitWorld([unassigned(7, T(0), { comments: 3 })], {}, { 7: notes }, DRAIN)
  assert.deepEqual([await toldBy(w), await toldBy(w)], [[], []], "a claim nobody signs still takes released work")
})

test("a counted comment without readable claim evidence cannot release a pending assignment", async () => {
  const w = await causeWorld([], owner)
  await w.run("poll", 0)
  w.issues.push({ ...issue(7, T(0)), comments: 0 })
  const [original] = (await w.run("poll", 1)).wakes
  const peer = claim(71, "Working.", T(1), "peer")
  w.issues[0].comments = 1
  w.issues[0].updated_at = T(1)
  for (const incomplete of [{ body: undefined }, { body: null }, { user: undefined }, { updated_at: undefined }]) {
    w.comments = async () => [{ ...peer, ...incomplete }]
    const out = await w.run("poll", 2)
    assert.deepEqual(out.wakes.map(wake => wake.events.map(event => event.number)), [])
    assert.equal(out.errors[0].code, "drains_comments_incomplete")
    assert.equal(w.state().seen[7].updatedAt, T(0))
    assert.equal(ackWake({ paths: w.paths, repo: owner.repo, wake: original.id, now: NOW }).changed, false)
  }
  w.comments = async () => [peer]
  const read = await w.run("poll", 3)
  assert.deepEqual(read.errors, [])
  assert.deepEqual(read.wakes[0].events.map(event => event.why), ["comment 71 by maintainer"])
  assert.equal(ackWake({ paths: w.paths, repo: owner.repo, wake: read.wakes[0].id, now: NOW }).changed, true)
  assert.deepEqual(w.state().pending, [])
})

test("a claim edited a second after its issue's update is read, and one edited a minute later waits", async () => {
  // On 2026-12-31 a live drain held seven issues for hours: GitHub stamped each claim edit a second after its issue.
  const w = await causeWorld([], owner)
  await w.run("poll", 0)
  w.issues.push({ ...issue(7, T(0)), comments: 0 })
  await w.run("poll", 1)
  const peer = claim(71, "Working.", T(1), "peer")
  Object.assign(w.issues[0], { comments: 1, updated_at: T(1) })
  w.comments = async () => [{ ...peer, updated_at: T(2) }]
  const later = await w.run("poll", 2)
  assert.equal(later.errors[0]?.code, "drains_comments_incomplete")
  assert.equal(w.state().seen[7].updatedAt, T(0))
  w.comments = async () => [{ ...peer, updated_at: T(1).replace(":00Z", ":01Z") }]
  const read = await w.run("poll", 3)
  assert.deepEqual(read.errors, [])
  assert.deepEqual(read.wakes[0].events.map(event => event.why), ["comment 71 by maintainer"])
  ackWake({ paths: w.paths, repo: owner.repo, wake: read.wakes[0].id, now: NOW })
  // The drain's own status comment later moves the issue; the claim it already read is not news again.
  Object.assign(w.issues[0], { comments: 2, updated_at: T(5) })
  w.comments = async () => [{ ...peer, updated_at: T(1).replace(":00Z", ":01Z") }, { ...statusComment(72, T(5), "maintainer"), body: "Triaged.\n<!-- ouro-drain-status: widget-drain -->" }]
  const quiet = await w.run("poll", 4)
  assert.deepEqual(quiet.errors, [])
  assert.deepEqual(quiet.wakes.map(wake => wake.events.map(event => event.why)), [])
})

for (const drain of [DRAIN, owner]) for (const seconds of [0, 1, 2]) {
  const when = minute => T(minute).replace(":00Z", `:0${seconds}Z`)
  const label = `+${seconds}s, ${drain.claimAs ?? "unnamed"}`
  const status = (id, at) => ({ ...statusComment(id, at), created_at: at,
    body: `Tested on ${work}\n<!-- ouro-drain-status: widget-drain -->\n${DRAIN_STATUS_MARKER}` })

  test(`a peer claim followed by a release is offered (${label})`, async () => {
    const row = unassigned(7, T(0), { comments: 1 })
    const notes = [claimPost(70, "peer", when(0))]
    const w = await world([row], { drain, comments: { 7: notes } })
    const start = Date.parse(T(0)) + 5000
    assert.deepEqual((await w.poll(start)).errors, [])
    assert.equal(w.state().seen[7].peer?.id, drain.claimAs ? 70 : undefined)
    notes.push(releasePost(71, "peer", when(1)))
    Object.assign(row, { comments: 2, updated_at: T(1) })
    const first = await w.poll(start + 60_000)
    assert.deepEqual(first.errors, [])
    assert.equal(w.state().seen[7].released?.id, 71)
    const next = await w.poll(start + 120_000)
    assert.deepEqual(next.errors, [])
    assert.deepEqual(next.wakes.flatMap(wake => wake.events.map(event => [event.why, event.released?.id])), [["released", 71]])
  })

  test(`a separate status and an edited ready claim belong only to the named drain (${label})`, async () => {
    const row = unassigned(7, T(0), { comments: 1 })
    const notes = [claimPost(70, owner.claimAs, T(0))]
    const w = await world([row], { drain, comments: { 7: notes } })
    w.api.claimChecks = async () => new Map([[7, false]])
    await w.poll()
    notes.push(status(71, when(1)))
    Object.assign(row, { comments: 2, updated_at: T(1) })
    const progress = await w.poll(NOW + 60_000)
    assert.deepEqual(progress.errors, [])
    assert.deepEqual(progress.wakes, [])
    assert.equal(w.state().seen[7].claim?.id, drain.claimAs ? 71 : undefined)
    notes[0] = claim(70, `Ready for review: ${work}`, when(2))
    row.updated_at = T(2)
    const ready = await w.poll(NOW + 120_000)
    assert.deepEqual(ready.errors, [])
    assert.deepEqual(ready.wakes.flatMap(wake => wake.events.map(event => [event.why, event.carryOn?.id, event.carryOn?.commit])),
      drain.claimAs ? [["carry on", 70, revision]] : [])
    assert.deepEqual((await w.poll(NOW + 150 * 60_000)).wakes, [])
  })

  test(`a person's comment is told once across a status-only update (${label})`, async () => {
    const row = unassigned(7, T(0))
    const notes = []
    const w = await world([row], { drain, comments: { 7: notes } })
    await w.poll()
    notes.push(personSays(71, when(1)))
    Object.assign(row, { comments: 1, updated_at: T(1) })
    const first = await w.poll(NOW + 60_000)
    assert.deepEqual(first.errors, [])
    assert.deepEqual(first.wakes.flatMap(wake => wake.events.map(event => event.why)), ["comment 71 by person"])
    notes.push(status(72, T(2)))
    Object.assign(row, { comments: 2, updated_at: T(2) })
    const second = await w.poll(NOW + 120_000)
    assert.deepEqual(second.errors, [])
    assert.deepEqual(second.wakes, [])
  })

  test(`each new reply is news even when the issue still has the previous status time (${label})`, async () => {
    const rows = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(n => unassigned(n, T(1), { comments: n === 7 ? 0 : 1 }))
    const notes = Object.fromEntries(rows.map(row => [row.number, [status(70, T(1))]]))
    notes[7] = []
    notes[9] = [personSays(79, T(0))]
    notes[10] = [status(80, T(0))]
    const w = await world(rows, { drain, comments: notes })
    const start = Date.parse(T(1)) + 5000
    await w.poll(start)
    const legacy = w.state()
    for (const n of [6, 7, 8]) delete legacy.seen[n].readAhead
    writeFileSync(w.paths.state, JSON.stringify({ [drain.repo]: legacy }))
    notes[1].push(personSays(71, when(1)))
    notes[2].push(claimPost(72, "peer", when(1)))
    notes[3].push(by("MEMBER", status(73, when(1))))
    notes[4][0] = personSays(74, when(1))
    notes[5].push(status(75, when(1)))
    notes[6].push(personSays(76, when(1)))
    notes[7].push(personSays(77, when(1)))
    notes[8][0] = personSays(78, when(1))
    Object.assign(notes[9][0], { updated_at: when(1), body: "Edited." })
    Object.assign(notes[10][0], { updated_at: when(1), body: `Edited.\n<!-- ouro-drain-status: widget-drain -->\n${DRAIN_STATUS_MARKER}` })
    for (const row of rows) row.comments = notes[row.number].length
    const first = await w.poll(start + 60_000)
    assert.deepEqual(first.errors, [])
    assert.deepEqual(first.wakes.flatMap(wake => wake.events.map(event => event.why)), [
      "comment 71 by person", "comment 72 by maintainer", "comment 73 by somebody", "comment 74 by person", "comment 76 by person",
      "comment 77 by person", "comment 78 by person", "comment 79 by person",
    ])
    for (const row of rows) {
      notes[row.number].push(status(81, T(2)))
      Object.assign(row, { comments: notes[row.number].length, updated_at: T(2) })
    }
    const next = await w.poll(start + 120_000)
    assert.deepEqual(next.errors, [])
    assert.deepEqual(next.wakes, [])
  })

  test(`a refused assignment is rechecked consistently when comments arrive (${label})`, async () => {
    const notes = { 1: [], 2: [], 3: [], 4: [] }
    const w = await world([], { drain, comments: notes })
    const start = Date.parse(T(1)) + 5000
    await w.poll(start)
    w.issues.push(...[1, 2, 3, 4].map(n => unassigned(n, T(1))))
    w.refuse = "offline"
    await w.poll(start + 60_000)
    notes[1].push(claimPost(71, "peer", when(1)))
    notes[2].push(by("MEMBER", status(72, when(1))))
    notes[3].push(personSays(73, when(1)))
    notes[4].push(status(74, when(1)))
    for (const row of w.issues) row.comments = 1
    const retry = await w.poll(start + 120_000)
    assert.deepEqual(retry.errors, [])
    const reasons = Object.fromEntries(retry.wakes.flatMap(wake => wake.events.map(event => [event.number, event.why])))
    assert.deepEqual(reasons, { ...(!drain.claimAs && { 1: "new issue" }), 2: "comment 72 by somebody", 3: "comment 73 by person", 4: "new issue" })
  })

  if (drain.claimAs) test(`a legacy peer stays quiet and a reply tied with a reminder is news (${label})`, async () => {
    const rows = [1, 2].map(n => unassigned(n, T(1), { comments: 1 }))
    const reminder = status(70, when(1))
    reminder.body = `Look again by: 2026-11-14T06:00Z\n${reminder.body}`
    const notes = { 1: [claimPost(70, "peer", when(1))], 2: [reminder] }
    const w = await world(rows, { drain, comments: notes })
    const start = Date.parse(T(1)) + 5000
    await w.poll(start)
    const legacy = w.state()
    for (const marker of Object.values(legacy.seen)) {
      delete marker.readAhead
      if (seconds) marker.readThrough = when(1)
    }
    writeFileSync(w.paths.state, JSON.stringify({ [drain.repo]: legacy }))
    notes[2].push(personSays(71, when(1)))
    rows[1].comments++
    const next = await w.poll(start + 60_000)
    assert.deepEqual(next.errors, [])
    assert.deepEqual(next.wakes.flatMap(wake => wake.events.map(event => event.why)), ["comment 71 by person"])
    assert.deepEqual((await w.poll(start + 120_000)).wakes, [])
  })
}

test("a future edit cannot introduce a wait until the issue catches up", async () => {
  const row = unassigned(7, T(1), { comments: 1 })
  const note = { ...statusComment(71, T(0)), created_at: T(0) }
  const w = await world([row], { comments: { 7: [note] } })
  await w.poll()
  note.updated_at = T(1).replace(":00Z", ":03Z")
  note.body = `Look again by: 2026-11-13T06:00Z\n${DRAIN_STATUS_MARKER}`
  const early = await w.poll(NOW + 60_000)
  assert.deepEqual(early.wakes, [])
  assert.equal(early.errors[0]?.code, "drains_comments_incomplete")
  row.updated_at = note.updated_at
  assert.deepEqual((await w.poll(NOW + 120_000)).wakes[0].events[0].lookAgain, ["2026-11-13T06:00Z"])
})

for (const legacy of [false, true]) test(`an incremental status read cannot forget a reply still ahead of the issue (legacy: ${legacy})`, async () => {
  const row = unassigned(7, T(0))
  const notes = []
  const w = await world([row], { comments: { 7: notes } })
  await w.poll()
  notes.push(personSays(71, T(1).replace(":00Z", ":02Z")))
  Object.assign(row, { comments: 1, updated_at: T(1) })
  assert.equal((await w.poll(NOW + 60_000)).wakes[0].events[0].why, "comment 71 by person")
  if (legacy) {
    const state = w.state()
    delete state.seen[7].readAhead
    writeFileSync(w.paths.state, JSON.stringify({ [DRAIN.repo]: state }))
  }
  const at = T(1).replace(":00Z", ":01Z")
  notes.push({ ...statusComment(72, at), created_at: at })
  Object.assign(row, { comments: 2, updated_at: at })
  w.comments = async (_, n, since) => since === T(1) ? notes.slice(1) : notes
  const partial = await w.poll(NOW + 120_000)
  assert.deepEqual(partial.errors, [])
  assert.deepEqual(partial.wakes, [])
  notes.push(statusComment(73, T(2)))
  Object.assign(row, { comments: 3, updated_at: T(2) })
  const full = await w.poll(NOW + 180_000)
  assert.deepEqual(full.errors, [])
  assert.deepEqual(full.wakes, [])
})

test("an older named drain's cutoff covers the original reply but not a later edit", async () => {
  const at = T(1).replace(":00Z", ":01Z")
  const row = unassigned(7, T(1), { comments: 1 })
  const notes = [personSays(71, at)]
  const w = await world([row], { drain: owner, comments: { 7: notes } })
  await w.poll()
  const state = w.state()
  delete state.seen[7].readAhead
  delete state.history
  state.seen[7].readThrough = at
  writeFileSync(w.paths.state, JSON.stringify({ [owner.repo]: state }))
  assert.deepEqual((await w.poll(NOW + 60_000)).wakes, [])
  writeFileSync(w.paths.state, JSON.stringify({ [owner.repo]: state }))
  Object.assign(notes[0], { body: "A correction.", updated_at: T(1).replace(":00Z", ":02Z") })
  row.updated_at = T(2)
  const edit = await w.poll(NOW + 120_000)
  assert.deepEqual(edit.wakes.flatMap(wake => wake.events.map(event => event.why)), ["comment 71 by person"])
})

for (const drain of [DRAIN, owner]) {
  test(`an upgrade distinguishes a replacement and a fresh edit from a previous notification (${drain.claimAs ?? "unnamed"})`, async () => {
    const rows = (drain.claimAs ? [1, 2, 3] : [1, 2]).map(n => unassigned(n, T(0)))
    const notes = { 1: [], 2: [], 3: [] }
    const w = await world(rows, { drain, comments: notes })
    await w.poll()
    for (const row of rows) {
      notes[row.number].push(personSays(71, T(1)))
      Object.assign(row, { comments: 1, updated_at: T(1) })
    }
    await w.poll(NOW + 60_000)
    const legacy = w.state()
    for (const row of rows) delete legacy.seen[row.number].readAhead
    writeFileSync(w.paths.state, JSON.stringify({ [drain.repo]: legacy }))
    notes[1][0] = personSays(72, T(1))
    Object.assign(notes[2][0], { updated_at: T(1).replace(":00Z", ":01Z"), body: "Changed." })
    if (drain.claimAs) {
      rows[2].updated_at = T(1).replace(":00Z", ":02Z")
      Object.assign(notes[3][0], { updated_at: rows[2].updated_at, body: "Changed with the issue." })
    }
    const revised = await w.poll(NOW + 120_000)
    assert.deepEqual(revised.wakes.flatMap(wake => wake.events.map(event => [event.number, event.why])),
      [[1, "comment 72 by person"], [2, "comment 71 by person"], ...(drain.claimAs ? [[3, "comment 71 by person"]] : [])])
    assert.deepEqual((await w.poll(NOW + 180_000)).wakes, [])
  })

  test(`a reply edited ahead of an unchanged issue is news once (${drain.claimAs ?? "unnamed"})`, async () => {
    const row = unassigned(7, T(1), { comments: 1 })
    const notes = [personSays(71, T(0))]
    const w = await world([row], { drain, comments: { 7: notes } })
    await w.poll()
    Object.assign(notes[0], { body: "One more detail.", updated_at: T(1).replace(":00Z", ":01Z") })
    const edited = await w.poll(NOW + 60_000)
    assert.deepEqual(edited.errors, [])
    assert.deepEqual(edited.wakes.flatMap(wake => wake.events.map(event => event.why)), ["comment 71 by person"])
    assert.deepEqual((await w.poll(NOW + 120_000)).wakes, [])
    row.updated_at = T(2)
    assert.deepEqual((await w.poll(NOW + 180_000)).wakes, [])
  })

  test(`a new comment sharing an earlier reply's timestamp is still news (${drain.claimAs ?? "unnamed"})`, async () => {
    const row = unassigned(7, T(0))
    const notes = []
    const w = await world([row], { drain, comments: { 7: notes } })
    await w.poll()
    const at = T(1).replace(":00Z", ":02Z")
    notes.push(personSays(71, at))
    Object.assign(row, { comments: 1, updated_at: T(1) })
    await w.poll(NOW + 60_000)
    notes.push(personSays(72, at, "One more detail."))
    Object.assign(row, { comments: 2, updated_at: at })
    const next = await w.poll(NOW + 120_000)
    assert.deepEqual(next.errors, [])
    assert.deepEqual(next.wakes.flatMap(wake => wake.events.map(event => event.why)), ["comment 72 by person"])
  })

  test(`an older drain's last notification distinguishes replies at the same time (${drain.claimAs ?? "unnamed"})`, async () => {
    const row = unassigned(7, T(0), { comments: 1 })
    const notes = [personSays(71, T(0))]
    const w = await world([row], { drain, comments: { 7: notes } })
    await w.poll()
    const at = T(1).replace(":00Z", ":02Z")
    Object.assign(notes[0], { body: "Edited.", updated_at: at })
    row.updated_at = T(1)
    assert.equal((await w.poll(NOW + 60_000)).wakes[0].events[0].why, "comment 71 by person")
    const state = w.state()
    delete state.seen[7].readAhead
    if (drain.claimAs) state.seen[7].readThrough = at
    writeFileSync(w.paths.state, JSON.stringify({ [drain.repo]: state }))
    notes.push(personSays(72, at, "One more detail."))
    Object.assign(row, { comments: 2, updated_at: T(2) })
    const next = await w.poll(NOW + 120_000)
    assert.deepEqual(next.errors, [])
    assert.deepEqual(next.wakes.flatMap(wake => wake.events.map(event => event.why)), ["comment 72 by person"])
  })

  for (const kind of ["release", "person", "peer"]) test(`a ${kind} three seconds ahead waits for the issue to catch up (${drain.claimAs ?? "unnamed"})`, async () => {
    const row = unassigned(7, T(0))
    const notes = []
    const w = await world([row], { drain, comments: { 7: notes } })
    await w.poll()
    const at = T(1).replace(":00Z", ":03Z")
    if (kind === "release") notes.push(claimPost(70, "peer", T(0)), releasePost(71, "peer", at))
    else notes.push(kind === "person" ? personSays(71, at) : claimPost(71, "peer", at))
    Object.assign(row, { comments: notes.length, updated_at: T(1) })
    const later = await w.poll(NOW + 60_000)
    assert.equal(later.errors[0]?.code, "drains_comments_incomplete")
    assert.deepEqual(later.wakes, [])
    assert.equal(w.state().seen[7].updatedAt, T(0))
    assert.equal(readClaim(drain, row, notes, {}).released, undefined)
    row.updated_at = at
    w.api.claimChecks = async () => new Map([[7, false]])
    const caughtUp = await w.poll(NOW + 120_000)
    assert.deepEqual(caughtUp.errors, [])
    if (kind === "release") assert.equal(w.state().seen[7].released?.id, 71)
    else {
      assert.deepEqual(caughtUp.wakes.flatMap(wake => wake.events.map(event => event.why)), [`comment 71 by ${kind === "person" ? "person" : "maintainer"}`])
      notes.push({ ...statusComment(72, T(2)), body: `Triaged.\n<!-- ouro-drain-status: widget-drain -->\n${DRAIN_STATUS_MARKER}` })
      Object.assign(row, { comments: 2, updated_at: T(2) })
      assert.deepEqual((await w.poll(NOW + 180_000)).wakes, [])
    }
  })
}

test("a reader reply survives a closing PR and still brings the other quiet claim first", async () => {
  const w = await world([7, 8].map(number => ({ ...issue(number, T(0)), comments: 1 })), { drain: owner })
  const notes = { 7: [claim(71, "Working.")], 8: [claim(81, `Tested on ${work}.`)] }
  w.comments = async (_, n) => notes[n]
  w.api.claimChecks = async () => new Map([[7, true], [8, false]])
  await w.poll()
  notes[7].push({ ...statusComment(72, T(1), "reader"), body: "Another case." })
  w.issues[0].comments = 2
  w.issues[0].updated_at = T(1)
  const [wake] = (await w.poll()).wakes
  assert.deepEqual(wake.events.map(event => [event.number, event.why]), [[8, "carry on"], [7, "comment 72 by reader"]])
  assert.deepEqual((await w.poll()).wakes, [])
})

for (const failure of ["alias", "batch", "account", "unauthorized"]) test(`claim batch two: ${failure} failure preserves only verified work`, async t => {
  const numbers = Array.from({ length: 21 }, (_, i) => i + 1)
  const w = await world(numbers.map(number => ({ ...issue(number, T(0)), comments: 1 })), { drain: owner })
  w.comments = async (_, n) => [claim(n, "Implementation in progress.")]
  const calls = []
  const api = await connectGithub(owner.account, {
    login: owner.account, spawn: () => ({ status: 0, stdout: "synthetic" }), env: {},
    fetchImpl: async (_, init) => {
      const batch = [...JSON.parse(init.body).query.matchAll(/i(\d+): issue/gu)].map(match => Number(match[1]))
      calls.push(batch)
      const last = batch.includes(21)
      if (last && failure === "batch") return new Response(null, { status: 403 })
      if (last && failure === "unauthorized") return new Response(null, { status: 401 })
      const login = last && failure === "account" ? "stranger" : owner.account
      const repository = Object.fromEntries(batch.map(number => [`i${number}`, {
        number, updatedAt: T(0), state: "OPEN", closedByPullRequestsReferences: { totalCount: 0 },
      }]))
      const errors = last && failure === "alias" ? [{ path: ["repository", "i21", "closedByPullRequestsReferences"], message: "inaccessible" }] : []
      return Response.json({ data: { viewer: { login }, repository }, errors })
    },
  })
  w.api.claimChecks = api.claimChecks
  assert.deepEqual((await w.poll()).wakes, [])
  calls.length = 0
  w.issues.unshift(issue(22, T(1)))
  const out = await w.poll()
  assert.deepEqual(calls, [numbers.slice(0, 20), [21]])
  assert.equal(out.errors.length, 1)
  if (failure === "account" || failure === "unauthorized") {
    assert.deepEqual(out.wakes.map(wake => wake.events.map(event => event.number)), [])
    assert.match(out.errors[0].error, /account|401/u)
  } else {
    assert.deepEqual(out.wakes[0].events.map(event => event.number), [...numbers.slice(0, 20), 22])
    assert.match(out.errors[0].error, /1 issue\(s\).*#21 /u)
  }
  t.diagnostic(`${failure}: ${calls.length} batches; offered ${out.wakes.flatMap(wake => wake.events.map(event => event.number)).join(", ") || "nothing"}`)
  w.api.claimChecks = async () => new Map(numbers.map(n => [n, false]))
  const retry = await w.poll()
  assert.deepEqual(retry.errors, [])
  assert.deepEqual(retry.wakes.flatMap(wake => wake.events.map(event => event.number)), failure === "account" || failure === "unauthorized" ? [...numbers, 22] : [])
})

test("a first sighting of legacy work survives a refused identity check without becoming a new assignment", async () => {
  const w = await world([], { drain: owner })
  await w.poll()
  w.issues.push({ ...issue(7, T(0)), comments: 1 })
  w.comments = async () => [claim(71, `Replay passed on ${work}.`)]
  w.api.claimChecks = async () => { throw Object.assign(new Error("wrong viewer"), { code: "drains_claim_account" }) }
  assert.deepEqual((await w.poll()).wakes, [])
  w.api.claimChecks = async () => new Map([[7, false]])
  const retry = await w.poll()
  assert.deepEqual(retry.wakes.flatMap(wake => wake.events.map(event => [event.number, event.why])), [[7, "carry on"]])
  assert.deepEqual((await w.poll()).wakes, [])
})

for (const stop of ["withdrawn", "closed"]) test(`a ${stop} trigger cannot wake for its context alone`, async () => {
  const w = await causeWorld([7, 8].map(number => ({ ...issue(number, T(0)), comments: 1 })), owner)
  const notes = { 7: claim(71, `Ready for review: ${work}`), 8: claim(81, "Work in progress.") }
  w.comments = async (_, n) => [notes[n]]
  w.api.claimChecks = async (_, candidates) => new Map(candidates.map(item => [item.number, false]))
  const [first] = (await w.run("poll", 0)).wakes
  assert.deepEqual(first.events.map(event => event.number), [7, 8])
  assert.equal(ackWake({ paths: w.paths, repo: owner.repo, wake: first.id, error: "failed", now: NOW }).changed, true)
  if (stop === "withdrawn") notes[7] = claim(71, "Still working.")
  else w.issues.shift()
  assert.deepEqual((await w.run("poll", 1)).wakes, [])
  assert.deepEqual(w.state().pending, [])
  w.issues.push(issue(9, T(1)))
  assert.deepEqual((await w.run("poll", 2)).wakes[0].events.map(event => event.number), stop === "withdrawn" ? [7, 8, 9] : [8, 9])
})

test("the CLI puts prior work beyond the oldest page first, even after a day, without treating it as a new assignment", async t => {
  const old = { ...issue(65, T(0)), comments: 1 }
  const w = await causeWorld([...Array.from({ length: 64 }, (_, i) => issue(i + 1, T(0))), old], owner)
  // A pre-upgrade claim, with neither a new field nor an explicit ready marker.
  w.comments = async () => [claim(876, `Replay passed on ${work}. Review and release remain open.`)]
  w.api.claimChecks = async () => new Map([[65, false]])
  assert.deepEqual((await w.run("poll", 0)).wakes, [])
  w.issues.unshift(issue(99, "2026-11-14T06:00:00Z", "Fresh issue"))
  const out = await w.run("poll", 86400)
  assert.deepEqual(out.errors, [])
  const [wake] = out.wakes
  assert.deepEqual(wake.events.map(event => [event.number, event.why]), [[65, "carry on"], [99, "new issue"]])
  assert.ok(wake.message.startsWith(wake.replaces))
  assert.match(wake.message, /#65 .*quiet 29h.*#99 Fresh issue/u)
  assert.ok(wake.message.includes(work))
  assert.match(wake.message, /review.*open the pull request.*waiting for.*who.*release/iu)
  assert.match(wake.message, /do not start another writer/iu)
  t.diagnostic(wake.message)
  const ack = await cli(wake.done.slice(2), { now: () => NOW + 24 * HOUR })
  assert.equal(JSON.parse(ack.out).changed, true)
  assert.deepEqual((await w.run("poll", 86460)).wakes, [])
  w.api.changedIssues = async () => ({ issues: [issue(100, "2026-11-14T06:02:00Z")] })
  w.api.get = async () => ({ body: { ...old, state: "open", labels: [] } })
  const again = await w.run("poll", 86520)
  assert.deepEqual(again.wakes[0].events.map(event => event.number), [65, 100])
})

test("a verified handoff wakes once, survives delivery failure, and an edit of that same status stays quiet", async () => {
  const w = await causeWorld([{ ...issue(7, T(0)), comments: 1 }], owner)
  let note = claim(42, "Working on this.")
  w.comments = async () => [note]
  w.api.claimChecks = async () => new Map([[7, false]])
  assert.deepEqual((await w.run("poll", 0)).wakes, [])
  const transfer = `Ready for review: coordinator verified transfer ${"b".repeat(64)}`
  note = claim(42, transfer, T(1))
  w.issues[0].updated_at = T(1)
  const [wake] = (await w.run("poll", 60)).wakes
  assert.equal(wake?.events[0].why, "carry on")
  assert.match(wake.message, /https:\/\/github.com\/acme\/widgets\/issues\/7#issuecomment-42/u)
  assert.doesNotMatch(wake.message, /bbbbbbbb/u)
  const ack = error => ackWake({ paths: w.paths, repo: DRAIN.repo, session: DRAIN.session, wake: wake.id, error, now: NOW })
  assert.equal(ack("delivery failed").changed, true)
  w.api.changedIssues = async () => ({ notModified: true })
  w.api.get = async () => ({ body: { ...w.issues[0], state: "open", labels: [] } })
  w.api.claimChecks = async () => { throw new Error("PR check failed") }
  const failed = await w.run("poll", 120)
  assert.deepEqual(failed.wakes, [])
  assert.match(failed.errors[0].error, /PR check failed/u)
  w.api.claimChecks = async () => new Map([[7, false]])
  const retry = await w.run("poll", 180)
  assert.equal(retry.wakes[0].id, wake.id)
  assert.equal(ack().changed, true)
  w.api.claimChecks = async () => assert.fail("a quiet poll must not look up PRs")
  assert.deepEqual((await w.run("poll", 240)).wakes, [])
  note = claim(42, `Still waiting.\n${transfer}`, T(2))
  w.issues[0].updated_at = T(2)
  assert.deepEqual((await w.run("poll", 4000)).wakes, [])
})

test("correcting a premature review request permits a fresh review of the finished transfer", async () => {
  const transfer = `coordinator verified transfer ${"b".repeat(64)}`
  const w = await world([{ ...issue(7, T(0)), comments: 1 }], { drain: owner })
  let note = claim(71, `Ready for review: ${transfer}`)
  w.comments = async () => [note]
  w.api.claimChecks = async () => new Map([[7, false]])
  const edit = async (minute, text) => {
    note = claim(71, text, T(minute))
    w.issues[0].updated_at = T(minute)
    return (await w.poll(NOW + minute * MINUTE)).wakes
  }
  assert.equal((await w.poll()).wakes.length, 1)
  for (const [i, digest] of [transfer, `coordinator verified transfer ${"c".repeat(64)}`].entries()) {
    w.issues[0].labels = ["drain: needs maintainer"]
    assert.deepEqual(await edit(3 * i + 1, `Still needs a tag.\nSaved copy: ${transfer}`), [])
    w.issues[0].labels = []
    assert.match((await edit(3 * i + 2, `Ready for review: ${digest}`))[0].message, /#7 \(review the handoff/u)
    assert.deepEqual(await edit(3 * i + 3, `Tag received.\nReady for review: ${digest}`), [])
  }
})

test("saved unfinished copies carry on without being called ready; finished and legacy handoffs remain reviewable", async () => {
  const transfer = `coordinator verified transfer ${"b".repeat(64)}`
  const notes = {
    7: `Write the remaining test.\nSaved copy: ${transfer}`,
    8: `Ready for review: ${transfer}`,
    9: `Ready for review: ${work}`,
    10: `Previous work: ${work}\nWrite the remaining test.\nSaved copy: https://github.com/acme/widgets/commit/${"d".repeat(40)}`,
  }
  const w = await world(Object.keys(notes).map(n => ({ ...issue(Number(n), T(0)), comments: 1 })), { drain: owner })
  w.comments = async (_, n) => [claim(n * 10 + 1, notes[n])]
  w.api.claimChecks = async (_, candidates) => new Map(candidates.map(item => [item.number, false]))
  const { message, events } = (await w.poll()).wakes[0]
  const saved = events.find(event => event.number === 7).carryOn
  assert.equal(saved.savedAt, 71)
  assert.equal(saved.handoff, undefined)
  assert.match(message, /#7 \(finish the work left on the claim;/u)
  assert.equal(events.find(event => event.number === 10).carryOn.commit, "d".repeat(40))
  assert.match(message, /#10 \(finish the work left on the claim;/u)
  assert.match(message, /#10 \(finish the work left on the claim;[^)]*\) https:\/\/github\.com\/acme\/widgets\/issues\/10#issuecomment-101/u)
  assert.match(message, new RegExp(`#9 \\(review the handoff;[^)]*\\) ${work}`, "u"))
  for (const n of [8, 9]) {
    assert.ok(events.find(event => event.number === n).carryOn.handoff)
    assert.match(message, new RegExp(`#${n} \\(review the handoff;`, "u"))
  }
  assert.doesNotMatch(message, /bbbbbbbb/u)
})

test("a saved copy neither lifts a stop nor exposes a held commit", async () => {
  const w = await acceptedWorld({
    7: claim(71, `Local review only. Do not publish.\nSaved copy: ${work}`),
    8: claim(81, `Blocked: waiting for the tag.\nLook again by: 2026-11-15T06:00Z\nSaved copy: ${work}`),
    9: claim(91, `Waiting for the tag.\nDo not publish.\nSaved copy: ${work}`),
  })
  const next = await w.wake(NOW + 24 * HOUR)
  assert.match(next.message, /#7 \(local review only; do not publish/u)
  assert.match(next.message, /Local waits: #9 \(blocked or waiting/u)
  assert.doesNotMatch(next.message, /#8\b|finish the work left|review the handoff|\/commit\//u)
})

test("only live own claims lead a wake; a missing PR or idle report is not evidence of completion", async () => {
  const notes = [
    claim(10, "Worker idle. No pull request."),
    claim(11, `Ready for review: ${work}`, T(0), "another-drain"),
    { ...claim(12, `Ready for review: ${work}`), user: { login: "another-user" } },
    claim(13, "Blocked: approval from the release owner."),
    claim(14, `Ready for review: ${work}`),
    claim(15, `Ready for review: ${work}`),
    claim(16, "Review accepted at 01:00 UTC."),
    claim(17, "Ready for review: https://evil.example/commit/private?token=secret"),
    claim(18, `Ready for review: ${work}`),
    claim(19, "Review and release remain open."),
    claim(20, `Ready for review: coordinator verified transfer ${"c".repeat(64)}`),
    { ...statusComment(21, T(0)), body: `Example:\n\`\`\`\n<!-- ouro-claim: widget-drain -->\n\`\`\`\nThis isn't a live claim.\n${DRAIN_STATUS_MARKER}` },
  ]
  const rows = notes.map((_, index) => ({ ...issue(index + 1, T(0)), comments: 1 }))
  rows[5].labels = [{ name: "blocked" }]
  rows[8].state = "closed"
  rows[9].labels = ["bug"]
  rows[10].labels = [{ name: "drain: needs ari" }]
  const w = await world(rows, { drain: owner })
  w.comments = async (_, number) => [notes[number - 1]]
  w.api.claimChecks = async (_, candidates) => new Map(candidates.map(item => [item.number, item.number === 5]))
  assert.deepEqual((await w.poll()).wakes, [])
  w.issues.push(issue(20, T(5)))
  const [wake] = (await w.poll(NOW + HOUR)).wakes
  // #7: review accepted it and no pull request carries it, so it still needs one.
  assert.deepEqual(wake.events.map(event => event.number), [1, 7, 8, 10, 20])
  assert.match(wake.message, /check.*handoff/iu)
  assert.doesNotMatch(wake.message, /evil|secret|Worker idle|another-drain/u)
})

test("a remote handoff needs the right viewer, open revision, matching commit and a complete PR check", async () => {
  const rows = [1, 2, 3].map(number => ({ ...issue(number, T(0)), comments: 1 }))
  const w = await world(rows, { drain: owner })
  let viewer = "wrong"
  let oid = null
  let prs = null
  const api = await connectGithub(owner.account, {
    login: owner.account, spawn: () => ({ status: 0, stdout: "synthetic" }), env: {},
    fetchImpl: async (url, init) => {
      assert.equal(url, "https://api.github.com/graphql")
      const { query } = JSON.parse(init.body)
      assert.match(query, /closedByPullRequestsReferences/u)
      const repository = {}
      for (const { number, updated_at } of rows) {
        repository[`i${number}`] = { number, updatedAt: updated_at, state: "OPEN", closedByPullRequestsReferences: { totalCount: number === 2 ? 1 : prs } }
        repository[`c${number}`] = { oid }
      }
      return Response.json({ data: { viewer: { login: viewer }, repository } })
    },
  })
  w.comments = async (_, n) => [claim(n, n === 3 ? "Review is open." : `Ready for review: ${work}`)]
  w.api.claimChecks = api.claimChecks
  w.api.graphqlQuota = () => ({ remaining: 25, reset: NOW / 1000 + 60 })
  assert.equal((await w.poll()).errors[0].code, "drains_rate_limited")
  w.api.graphqlQuota = () => ({ remaining: 5000, reset: NOW / 1000 + 3600 })
  for (const change of [() => {}, () => { viewer = "maintainer" }, () => { prs = 0 }]) {
    change()
    const failed = await w.poll()
    assert.deepEqual(failed.wakes, [])
    assert.equal(failed.errors.length, 1)
  }
  oid = revision
  const pass = await w.poll()
  assert.deepEqual(pass.errors, [])
  assert.deepEqual(pass.wakes[0].events.map(event => event.number), [1, 3])
  assert.deepEqual((await w.poll()).wakes, [])
})

test("a status refresh cannot mint another delivery for the same checkpoint or forget it after a wait", async () => {
  const row = { ...issue(12, T(0)), comments: 1 }
  const w = await causeWorld([row], owner)
  const ready = `Ready for review: ${work}`
  let note = claim(51, ready)
  w.comments = async () => [note]
  w.api.claimChecks = async () => new Map([[12, false]])
  const [first] = (await w.run("poll", 0)).wakes
  row.updated_at = T(1)
  note = claim(51, `Still waiting.\n${ready}`, T(1))
  assert.deepEqual((await w.run("poll", 60)).wakes, [first])
  assert.equal(ackWake({ paths: w.paths, repo: owner.repo, wake: first.id, now: NOW }).changed, true)
  row.labels = [{ name: "waiting" }]
  assert.deepEqual((await w.run("poll", 120)).wakes, [])
  row.labels = []
  assert.deepEqual((await w.run("poll", 180)).wakes, [])
  w.issues.push(issue(22, T(2)))
  const [again] = (await w.run("poll", 240)).wakes
  assert.deepEqual(again.events.map(event => event.number), [12, 22])
  assert.equal(ackWake({ paths: w.paths, repo: owner.repo, wake: again.id, now: NOW }).changed, true)
  assert.deepEqual((await w.run("poll", 300)).wakes, [])
})

test("a handoff leads new issues and keeps an external reply through a read failure, a delivery retry and a quota hold", async t => {
  const row = { ...issue(12, T(0)), comments: 1 }
  const w = await causeWorld([row], { ...owner, everySeconds: 60 })
  const replies = [claim(51, "Implementing.")]
  w.comments = async () => replies
  w.api.claimChecks = async () => new Map([[12, false]])
  await w.run("poll", 0)
  replies[0] = claim(51, `Ready for review: ${work}`, T(2))
  replies.push({ ...statusComment(52, T(3), "reader"), body: "One more case" })
  row.updated_at = T(3)
  row.comments = 2
  w.issues.unshift(issue(88, T(4), "New item"))
  const [first] = (await w.run("poll", 60)).wakes
  assert.deepEqual(first.events.map(event => event.number), [12, 88])
  assert.match(first.message, /#12 \(review the handoff; quiet .*comment 52 by reader\).*#88 New item/u)
  t.diagnostic(first.message)
  assert.deepEqual((await w.run("poll", 65)).wakes, [])
  w.api.login = "other"
  const failed = await w.run("poll", 120)
  assert.equal(failed.errors[0].code, "drains_claim_account")
  assert.deepEqual(failed.wakes, [], "the wrong login cannot verify a pending assignment")
  w.api.login = "maintainer"
  w.api.quota = () => ({ limit: 5000, remaining: 10, reset: NOW / 1000 + 300 })
  const retried = await w.run("poll", 180)
  assert.deepEqual(retried.wakes, [first])
  assert.deepEqual((await w.run("poll", 240)).wakes, [])
  assert.deepEqual((await w.run("poll", 301)).wakes, [first])
})

test("an old issue found with a linked pull request is never offered as new", async () => {
  const w = await world([], { drain: owner })
  await w.poll()
  w.comments = async () => [claim(25, `Implementation: ${work}`)]
  w.api.claimChecks = async () => new Map([[3, true]])
  w.issues.push({ ...issue(3, T(0)), comments: 1 })
  assert.deepEqual((await w.poll(NOW + 36 * HOUR)).wakes, [])
})

test("a claim that is blocked, held or another drain's is not a fresh assignment; blocked or accepted work with nothing to bring it back is carried on", async () => {
  const w = await world([], { drain: owner })
  await w.poll()
  w.issues.push(issue(1, T(0)))
  w.refuse = "not delivered"
  assert.equal((await w.poll()).wakes[0].events[0].why, "new issue")
  const notes = [
    claim(1, "Blocked: waiting for the release manager."),
    claim(2, "Review accepted at 01:00 UTC."),
    claim(3, "I have the fix.", T(0), "other-drain"),
    claim(4, `Ready for review: ${work}`),
  ]
  w.comments = async (_, n) => [notes[n - 1]]
  w.issues = notes.map((_, i) => ({ ...issue(i + 1, T(1)), comments: 1 }))
  w.issues[3].labels = [{ name: "waiting" }]
  w.issues.push(issue(5, T(1)))
  w.api.claimChecks = async (_, candidates) => new Map(candidates.map(item => [item.number, false]))
  const out = await w.poll(NOW + 24 * HOUR)
  assert.deepEqual(out.errors, [])
  assert.deepEqual(out.wakes[0].events.map(event => [event.number, event.why]), [[1, "carry on"], [2, "carry on"], [5, "new issue"]])
  assert.match(out.status.join(" "), /#4: missing look-again time/u)
})

test("the owner changes during a claim check: keep the delivery private and backfill the new owner's inventory", async () => {
  const w = await causeWorld([{ ...issue(7, T(0)), comments: 1 }], owner)
  w.comments = async () => [claim(55, `Ready for review: ${work}`)]
  w.api.claimChecks = async () => {
    w.configure({ ...owner, claimAs: "other" })
    return new Map([[7, false]])
  }
  assert.deepEqual((await w.run("poll", 0)).wakes, [])
  w.api.changedIssues = async () => assert.fail("the change of owner needs a full read")
  const switched = await w.run("poll", 60)
  assert.deepEqual(switched.errors, [])
  assert.deepEqual(switched.wakes, [])
})

test("the original claim and its later status carry forward until a blocker, without reviving a failed delivery", async () => {
  const old = { ...issue(7, T(5)), comments: 2 }
  const w = await causeWorld([old], owner)
  const replies = [
    { ...statusComment(71, T(1)), body: "Working on it.\n<!-- ouro-claim: widget-drain -->" },
    { ...statusComment(72, T(5)), body: `Passed replay on ${work}. Review pending.\n<!-- ouro-drain-status: widget-drain -->\n${DRAIN_STATUS_MARKER}` },
  ]
  w.comments = async () => replies
  w.api.claimChecks = async () => new Map([[7, false]])
  assert.deepEqual((await w.run("poll", 0)).wakes, [])
  w.issues.push(issue(19, T(6)))
  const [first] = (await w.run("poll", 60)).wakes
  assert.deepEqual(first.events.map(event => event.number), [7, 19])
  assert.ok(first.message.includes(work))
  assert.equal(ackWake({ paths: w.paths, repo: DRAIN.repo, wake: first.id, error: "lost", now: NOW }).changed, true)
  replies[1] = { ...statusComment(72, T(7)), body: `Blocked: release owner must approve.\n<!-- ouro-drain-status: widget-drain -->\n${DRAIN_STATUS_MARKER}` }
  old.updated_at = T(7)
  const [retry] = (await w.run("poll", 120)).wakes
  assert.deepEqual(retry.events.map(event => event.number), [19])
  assert.notEqual(retry.id, first.id)
  assert.equal(ackWake({ paths: w.paths, repo: DRAIN.repo, wake: first.id, now: NOW }).changed, false)
})

test("a stale first sighting never says new issue, and a passed time still calls only for review", async () => {
  const w = await world([], { drain: owner })
  await w.poll()
  w.comments = async () => [claim(321, `I have the change on ${work}.`)]
  w.api.claimChecks = async () => new Map([[7, false]])
  w.issues.push({ ...issue(7, T(1)), comments: 1 })
  w.refuse = "try again"
  const [wake] = (await w.poll(NOW + 24 * HOUR)).wakes
  assert.match(wake?.message ?? "", /Carry on first: #7/u)
  assert.doesNotMatch(wake.message, /new issue/iu)
  assert.deepEqual((await w.poll(NOW + 24 * HOUR + 1_000)).wakes, [wake])
  w.comments = async () => [claim(321, `Look again by: 2026-11-14T06:02Z\nReady for review: ${work}`, T(3))]
  w.issues[0].updated_at = T(3)
  assert.deepEqual((await w.poll(NOW + 24 * HOUR + 60_000)).wakes, [])
  const [due] = (await w.poll(NOW + 24 * HOUR + 120_000)).wakes
  assert.match(due.message, /a reminder to check/u)
  assert.doesNotMatch(due.message, /open the pull request|Drain them/u)
  // housesitter#1649, 29 December: twice in three hours a drain with no machine free set a new time on work another Mac could have done.
  // shepherd#1162, 31 December: three released issues and one of the drain's own waited for proof nobody was making, and each got a new time because none had been posted. One worker on its own claim covers them all. "Taken", because somebody may already be doing the test.
  // It has to meet the question before it's told to set a new time, and may let go only of its own claim.
  assert.match(due.message, /^New or changed.*If the claim on the issue is yours, first ask.*nobody has taken can usually start now.*ends no hold.*part of it could start now.*hand the issue on.*--as <your claim's name>.*an answer a person or a live worker owes you, keep the claim and offer the work to nobody.*set the new time.*a person put it on hold or a rule stops everyone.*release your claim too.*Otherwise, write what you found/u)
})

test("the checkpoint supersedes pending new work; an old receipt cannot remove a replacement or revive a release", async () => {
  const w = await causeWorld([], owner)
  await w.run("poll", 0)
  w.issues.push({ ...issue(7, T(0)), comments: 0 })
  const [newIssue] = (await w.run("poll", 1)).wakes
  w.issues[0].comments = 1
  w.issues[0].updated_at = T(1)
  let note = claim(8, `Ready for review: ${work}`, T(1))
  w.comments = async () => [note]
  w.api.claimChecks = async () => new Map([[7, false]])
  const [first] = (await w.run("poll", 2)).wakes
  assert.doesNotMatch(first.message, /new issue/iu)
  assert.equal(ackWake({ paths: w.paths, repo: owner.repo, wake: newIssue.id, now: NOW }).changed, false)
  note = claim(8, `Ready for review: ${work.replace(revision, "c".repeat(40))}`, T(1))
  const [second] = (await w.run("poll", 3)).wakes
  assert.notEqual(second.id, first.id)
  assert.equal(ackWake({ paths: w.paths, repo: owner.repo, wake: first.id, now: NOW }).changed, false)
  note = statusComment(8, T(1))
  assert.deepEqual((await w.run("poll", 4)).wakes, [])
  assert.equal(ackWake({ paths: w.paths, repo: owner.repo, wake: second.id, now: NOW }).changed, false)
})

test("the title limit never hides a claim, and untrusted examples cannot wake a drain", async () => {
  const w = await world(Array.from({ length: 23 }, (_, i) => ({ ...issue(i + 1, T(2)), comments: 1 })), { drain: owner })
  w.comments = async (_, number) => [claim(number, `Example:\n<blockquote>\nReady for review: ${work}\n</blockquote>`, T(number === 23 ? 0 : 1))]
  w.api.claimChecks = async (_, candidates) => new Map(candidates.map(item => [item.number, false]))
  assert.equal((await w.poll()).wakes.length, 0)
  w.issues.push(issue(24, T(3)))
  const [wake] = (await w.poll()).wakes
  assert.equal(wake.events.length, 24)
  assert.equal(wake.events[0].number, 23)
  assert.equal(wake.events.at(-1).number, 24)
  for (const { number } of w.issues) assert.ok(wake.message.includes(`#${number} `))
})

test("unread claims cannot become assignments or starve siblings, and a new owner cannot acknowledge a prior handoff", async () => {
  const w = await causeWorld([{ ...issue(1, T(0)), comments: 1 }, { ...issue(2, T(0)), comments: 1 }], owner)
  w.comments = async (_, number) => number === 1 ? [] : [claim(42, `Ready for review: ${work}`)]
  w.api.claimChecks = async () => new Map([[2, false]])
  const read = await w.run("poll", 0)
  assert.equal(read.errors[0].code, "drains_comments_incomplete")
  assert.deepEqual(read.wakes[0]?.events.map(event => event.number), [2])
  w.configure({ ...owner, claimAs: "different-drain" })
  const stale = await cli(read.wakes[0].done.slice(2), { now: () => NOW })
  assert.equal(JSON.parse(stale.out).changed, false)
  assert.deepEqual((await w.run("poll", 60)).wakes, [])
})

test("a partial hold end reaches every matching issue on the next unchanged poll, once", async () => {
  const at = time => Date.parse(`2026-12-27T${time}:00Z`)
  const rows = Array.from({ length: 22 }, (_, i) => ({ ...issue(i + 1, "2026-12-27T00:03:00Z"), comments: 1 }))
  const w = await deltaWorld(rows)
  const wait = (key, hour) => `Look again by: 2026-12-27T${hour}:00Z\nHold: ${key}`
  w.comments = async (_, n) => [{
    ...statusComment(n, rows[n - 1].updated_at),
    body: [wait("h7:build", 17 + n % 5), n === 1 ? wait("h7:delete", 18) : "", DRAIN_STATUS_MARKER].join("\n"),
  }]
  rows.push(issue(23, rows[0].updated_at, "Keep", wait("h7:delete", 19)))
  rows[1].body = `${wait("h8:build", 18)}\nLook again by: 2026-12-27T09:00Z\nWaiting on an answer.`
  assert.deepEqual((await w.poll(at("00:03"))).wakes, [])
  assert.deepEqual((await w.poll(at("06:24"))).wakes, [])
  const end = (...endedHolds) => writeFileSync(w.paths.config, JSON.stringify({ drains: [DRAIN], endedHolds }))
  end("h7:build")
  const result = await w.poll(at("06:25"))
  assert.deepEqual(result.errors, [])
  assert.deepEqual(result.wakes.flatMap(wake => wake.events.map(e => e.number)), Array.from({ length: 22 }, (_, i) => i + 1))
  const [batch] = result.wakes
  for (const event of batch.events) {
    assert.deepEqual(event.endedHolds, ["h7:build"])
    assert.equal(event.lookAgain, undefined)
    assert.match(batch.message, new RegExp(`#${event.number}\\b`, "u"))
  }
  assert.match(batch.message, /h7:build/u)
  assert.doesNotMatch(batch.message, /time passed|h7:delete|h8:build/u)
  assert.equal(w.opened, 2)
  const arrival = issue(24, "2026-12-27T06:50:00Z")
  rows.push(arrival)
  w.delta = async () => ({ issues: [arrival] })
  assert.deepEqual((await w.poll(at("06:50"))).wakes[0].events.map(e => e.number), [24])
  w.delta = async () => ({ notModified: true })
  for (const time of ["08:11", "08:15"]) assert.deepEqual((await w.poll(at(time))).wakes, [])
  end("h7:build", "h7:delete")
  const next = await w.poll(at("08:16"))
  assert.deepEqual(next.wakes[0].events.map(e => [e.number, e.endedHolds]), [[1, ["h7:delete"]], [23, ["h7:delete"]]])
  assert.deepEqual((await w.poll(at("09:00"))).wakes[0].events.map(e => [e.number, e.lookAgain]), [[2, ["2026-12-27T09:00Z"]]])
})

test("why --hold lists only live, scoped waits across repositories without revealing their source", async () => {
  const time = "2026-11-13T17:00Z"
  const wait = key => `Look again by: ${time}\nHold: ${key}`
  const w = await world([issue(1, T(0), "Private title", wait("h7:build")), issue(2, T(0), "Closed", wait("h7:build"))])
  const other = { ...DRAIN, repo: "acme/other" }
  writeFileSync(w.paths.config, JSON.stringify({ drains: [DRAIN, other] }))
  w.api.openIssues = async repo => repo === DRAIN.repo ? w.issues : [{ ...issue(3, T(0)), comments: 2 }, issue(4, T(0), "Untagged", "Waiting for h7:build")]
  w.comments = async () => [
    { ...statusComment(1, T(0)), body: [wait("h7:delete"), wait("h7:delete"), wait("h70:build"), wait("private/file"), "```", wait("h7:example"), "```"].join("\n") },
    { ...statusComment(2, T(0), "someone"), body: wait("h7:untrusted") },
  ]
  await w.poll()
  w.issues.pop()
  const report = await w.poll()
  assert.match(report.status.join(" "), /#3: invalid hold/u)
  const before = readFileSync(w.paths.state, "utf8")
  const result = await cli(["why", "--hold", "h7", "--config", w.paths.config, "--state", w.paths.state])
  assert.equal(result.code, 0, result.err)
  assert.deepEqual(JSON.parse(result.out).waits, [
    { issue: "acme/widgets#1", key: "h7:build", time, offered: false },
    { issue: "acme/other#3", key: "h7:delete", time, offered: false },
  ])
  assert.doesNotMatch(before + result.out + JSON.stringify(report), /private\/file/u)
  assert.doesNotMatch(result.out, /Private title/u)
  assert.equal(readFileSync(w.paths.state, "utf8"), before)
  assert.equal((await cli(["why", "acme/widgets#1", "--config", w.paths.config])).code, 2)
  for (const invalid of ["private/file", "h7:build", "h7*"]) assert.equal((await cli(["why", "--hold", invalid])).code, 2)
  for (const invalid of ["h7", [null], ["h7"], ["h7:*"], ["private/file"]]) {
    assert.throws(() => parseDrainConfig(JSON.stringify({ drains: [DRAIN], endedHolds: invalid })), /endedHolds/u)
  }
  for (const broken of ["{", '{"acme/widgets":{}}']) {
    writeFileSync(w.paths.state, broken)
    const unreadable = await cli(["why", "--hold", "h7", "--state", w.paths.state])
    assert.equal(unreadable.code, 1)
    assert.match(unreadable.err, /inventory is unreadable/u)
  }
})

test("why --hold distinguishes a complete empty inventory from absent, partial and time-only reads", async () => {
  const w = await world([])
  const lookup = () => cli(["why", "--hold", "h7", "--config", w.paths.config, "--state", w.paths.state])
  const incomplete = async () => {
    const result = await lookup()
    assert.equal(result.code, 1)
    assert.equal(result.out, "")
    assert.match(result.err, /inventory.*drains poll/iu)
    assert.doesNotMatch(result.err, /private read failure/u)
  }
  await incomplete()
  await w.poll()
  assert.deepEqual(JSON.parse((await lookup()).out).waits, [])
  const complete = w.state()
  writeFileSync(w.paths.config, JSON.stringify({ drains: [DRAIN, { ...DRAIN, repo: "acme/other" }] }))
  writeFileSync(w.paths.state, JSON.stringify({ [DRAIN.repo]: complete, "acme/removed": complete }))
  await incomplete()
  for (const partial of [
    { seeded: false }, { refresh: { page: 2 } }, { seedRemaining: { 7: {} } }, { reviewChecks: [7] }, { openCount: 1 },
    { seen: { 7: { lookAgain: { times: ["2026-12-01T01:02Z"] } } } }, { seen: { 7: {} } },
    { seen: { 7: null } }, { seen: { 7: { lookAgain: { times: ["bad time"], holds: [] } } } },
    { lastPollAt: T(17) }, { hold: "quota" }, { syncedAt: undefined },
    { lastError: "private read failure", lastErrorCode: "drains_comments_incomplete" },
  ]) {
    writeFileSync(w.paths.state, JSON.stringify({ [DRAIN.repo]: complete, "acme/other": { ...complete, ...partial } }))
    await incomplete()
  }
})

test("why --hold does not certify a first poll that ran out of time before a configured repository", async () => {
  const w = await world([])
  const other = { ...DRAIN, repo: "acme/other" }
  const env = { XDG_STATE_HOME: path.dirname(w.paths.state) }
  Object.assign(w.paths, drainPaths({ env }))
  mkdirSync(path.dirname(w.paths.state), { recursive: true })
  writeFileSync(w.paths.config, JSON.stringify({ drains: [DRAIN, other] }))
  let elapsed = 0
  w.api.openIssues = async repo => {
    elapsed = 89_000
    return repo === DRAIN.repo ? [] : [issue(7, T(0), "Wait", "Look again by: 2026-11-13T19:00Z\nHold: h7:build")]
  }
  await pollDrains({ paths: w.paths, connect: w.connect, now: NOW, clock: () => elapsed, ackCommand: [] })
  assert.deepEqual(Object.keys(readDrainStates(w.paths.state)), [DRAIN.repo])
  const lookup = () => cli(["why", "--hold", "h7"], { env })
  const partial = await lookup()
  assert.equal(partial.code, 1)
  assert.match(partial.err, /incomplete.*drains poll/iu)
  await w.poll(NOW + 120_000)
  assert.deepEqual(JSON.parse((await lookup()).out).waits.map(item => item.issue), ["acme/other#7"])
})

test("a claim drain verifies an ended hold before a retry and keeps a second wait with the same time", async () => {
  const time = "2026-11-13T17:00Z"
  const row = { ...issue(7, T(0)), comments: 1, state: "open", labels: [] }
  const w = await world([row], { drain: owner })
  const wait = part => `Look again by: ${time}\nHold: h7:${part}`
  let body = [wait("build"), wait("delete")].join("\n")
  w.comments = async () => [claim(1, body)]
  w.api.changedIssues = async () => ({ notModified: true })
  w.api.get = async () => ({ body: row })
  await w.poll()
  const end = (...endedHolds) => writeFileSync(w.paths.config, JSON.stringify({ drains: [owner], endedHolds }))
  end("h7:build")
  w.refuse = "not sent"
  const [first] = (await w.poll(NOW + 60_000)).wakes
  assert.deepEqual(first?.events[0].endedHolds, ["h7:build"])
  w.refuse = "not sent"
  assert.deepEqual((await w.poll(NOW + 120_000)).wakes, [first])
  body = wait("delete")
  assert.deepEqual((await w.poll(NOW + 180_000)).wakes, [])
  end("h7:build", "h7:delete")
  assert.deepEqual((await w.poll(NOW + 240_000)).wakes[0].events[0].endedHolds, ["h7:delete"])
})

test("a time-only inventory discovers hold keys on upgrade and combines endings with a clock and news", async () => {
  const time = "2026-11-13T06:02Z"
  const wait = "Look again by: 2026-11-13T19:00Z\nHold: h7:build"
  const row = issue(1, T(0), "First title", `${wait}\n${wait}\nLook again by: ${time}\nHold: h7:delete`)
  const w = await deltaWorld([row])
  await w.poll()
  const legacy = w.state()
  delete legacy.seen[1].lookAgain.holds
  writeFileSync(w.paths.state, JSON.stringify({ [DRAIN.repo]: legacy }))
  writeFileSync(w.paths.config, JSON.stringify({ drains: [DRAIN], endedHolds: ["h7:build", "h7:delete"] }))
  row.title = "Second title"
  row.updated_at = T(1)
  const [wake] = (await w.poll(NOW + 120_000)).wakes
  assert.deepEqual(wake?.events.map(event => [event.why, event.lookAgain, event.endedHolds]), [
    ["title or body edited", [time], ["h7:build", "h7:delete"]],
  ])
  row.body = wait.replace("19:00", "20:00")
  w.delta = async () => ({ issues: [row] })
  assert.deepEqual((await w.poll(NOW + 180_000)).wakes, [])
  const result = await cli(["why", "--hold", "h7", "--config", w.paths.config, "--state", w.paths.state])
  assert.deepEqual(JSON.parse(result.out).waits, [{ issue: "acme/widgets#1", key: "h7:build", time: "2026-11-13T20:00Z", offered: true }])
})

test("an inventory checkpoint cannot spend a hold ending while another claim check times out", async t => {
  const rows = [issue(1, T(0), "Wait", "Look again by: 2026-11-13T17:00Z\nHold: h7:build"), { ...issue(2, T(0)), comments: 1 }]
  const w = await world(rows, { drain: owner, comments: { 2: [claim(2, "Working.")] } })
  await w.poll()
  writeFileSync(w.paths.config, JSON.stringify({ drains: [owner], endedHolds: ["h7:build"] }))
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: NOW + HOUR })
  w.api.claimChecks = async () => new Promise(() => {})
  const stalled = w.poll(Date.now())
  await new Promise(setImmediate)
  t.mock.timers.tick(40_000)
  assert.equal((await stalled).errors[0]?.code, "drains_poll_timeout")
  w.api.claimChecks = async () => new Map([[2, false]])
  const retry = await w.poll(Date.now())
  assert.deepEqual(retry.wakes.flatMap(wake => wake.events.filter(event => event.endedHolds).map(event => event.number)), [1])
  assert.deepEqual((await w.poll(Date.now())).wakes, [])
})

test("an untouched issue wakes for review on a 304 once per look-again time, without reading the issue again", async t => {
  const w = await deltaWorld([{ ...issue(12, T(0), "Review the hold", "Look again by: 2026-11-13T06:02Z"), comments: 0 }])
  const calls = []
  const connect = async (_, { login }) => connectGithub("maintainer", {
    login, spawn: () => ({ status: 0, stdout: "synthetic" }), env: {},
    fetchImpl: async url => {
      const { pathname, searchParams } = new URL(url)
      calls.push(pathname)
      if (pathname === "/user") return Response.json({ login: "maintainer" })
      if (pathname.endsWith("/git/matching-refs/ouro-claims/")) return response([])
      assert.equal(pathname, "/repos/acme/widgets/issues")
      if (searchParams.get("state") === "open") return Response.json(w.issues)
      return new Response(null, { status: 304 })
    },
  })
  w.connect = connect
  assert.deepEqual((await w.poll()).wakes, [])
  const early = await w.poll(NOW + 60_000)
  assert.deepEqual(early.wakes, [])
  const due = await w.poll(NOW + 120_000)
  assert.deepEqual(due.errors, [])
  assert.deepEqual(due.wakes.map(wake => wake.events.map(event => [event.number, event.why])), [[[12, "look-again time passed"]]])
  assert.match(due.wakes[0].message, /#12 Review the hold \(look-again time passed\).*a reminder to check/iu)
  assert.match(due.wakes[0].message, /Leave live work to its owner\..*Ask nobody for it.*Every other stop or wait still stands/u)
  assert.match(due.wakes[0].message, /A test, measurement, design or safer way to roll out.*Starting it ends no hold/u)
  assert.doesNotMatch(due.wakes[0].message, /Drain them\./u)
  const later = await w.poll(NOW + 180_000)
  assert.deepEqual(later.wakes, [])
  assert.deepEqual([early.calls, due.calls, later.calls], [2, 2, 2])
  assert.deepEqual(calls, ["/user", ...Array(4).fill(["/repos/acme/widgets/issues", "/repos/acme/widgets/git/matching-refs/ouro-claims/"]).flat()])
  t.diagnostic(`304 calls: early ${early.calls}, due ${due.calls}, after ack ${later.calls}; quiet delta ${later.calls - early.calls}.`)
})

test("keeping a correction reminder off a claimed issue lets its finished work wake the drain", async () => {
  const reminder = { ...statusComment(72, T(0)), body: `Look again by: 2026-11-13T06:02Z\nFinch will verify the correction on #19.\n${DRAIN_STATUS_MARKER}` }
  for (const target of [7, 19]) {
    const notes = { 7: [claim(71, `Ready for review: ${work}`)], 19: [] }
    notes[target].push(reminder)
    const w = await world([7, 19].map(n => ({ ...issue(n, T(0)), comments: notes[n].length })), { drain: owner })
    w.comments = async (_, n) => notes[n]
    w.api.claimChecks = async () => new Map([[7, false]])
    const first = await w.poll()
    assert.deepEqual(first.errors, [])
    assert.deepEqual(first.wakes.flatMap(wake => wake.events.map(event => event.number)), target === 7 ? [] : [7])
    if (target === 19) assert.ok(first.wakes[0].message.includes(work))
    const due = await w.poll(NOW + 2 * MINUTE)
    assert.deepEqual(due.errors, [])
    assert.deepEqual(due.wakes.flatMap(wake => wake.events.filter(event => event.lookAgain).map(event => event.number)), [target])
    if (target === 7) assert.ok(!due.wakes[0].message.includes(work))
  }
})

test("on a quiet queue only a posted correction review wakes the drain, not a pending report", async () => {
  const w = await deltaWorld([12, 19].map(number => ({ ...issue(number, T(0)), comments: 1 })))
  const review = "Look again by: 2026-11-13T06:02Z\nFinch will verify the correction."
  const scheduled = { ...statusComment(12, T(0)), body: `${review}\n${DRAIN_STATUS_MARKER}` }
  const reported = { ...statusComment(19, T(0)), body: `Correction pending. Finch will recheck the note at 06:02 UTC.\n${DRAIN_STATUS_MARKER}` }
  w.comments = async (_, number) => [number === 12 ? scheduled : reported]
  assert.deepEqual((await w.poll()).wakes, [])
  assert.deepEqual((await w.poll(NOW + MINUTE)).wakes, [])
  const due = await w.poll(NOW + 2 * MINUTE)
  assert.deepEqual(due.errors, [])
  assert.deepEqual(due.wakes.flatMap(wake => wake.events.map(event => [event.number, event.why])), [[12, "look-again time passed"]])
  assert.equal(w.deltaCalls.length, 2)
  scheduled.body = `Correction verified.\n${DRAIN_STATUS_MARKER}`
  w.issues[0].updated_at = scheduled.updated_at = T(3)
  w.delta = async () => ({ issues: [w.issues[0]] })
  const edited = await w.poll(NOW + 3 * MINUTE)
  assert.deepEqual(edited.errors, [])
  assert.deepEqual(edited.wakes, [])
  assert.equal(w.state().seen[12].lookAgain.times, undefined)
  w.delta = async () => ({ notModified: true })
  const later = await w.poll(NOW + 92 * MINUTE)
  assert.deepEqual(later.errors, [])
  assert.deepEqual(later.wakes, [])
})

test("an unanswered look-again wake retries one turn after delivery, with a new receipt and no extra reads on a 304", async () => {
  const time = "2026-11-13T04:00Z"
  const w = await deltaWorld([issue(12, T(0), "Wait", `Look again by: ${time}`)])
  const poll = minute => pollDrains({ paths: w.paths, connect: w.connect, now: NOW + minute * 60_000, ackCommand: ["node", "drains.js"] })
  const ack = (wake, minute, error) => ackWake({ paths: w.paths, repo: DRAIN.repo, wake: wake.id, now: NOW + minute * 60_000, error })
  const [first] = (await poll(0)).wakes
  assert.equal(ack(first, 5, "not sent").changed, true)
  assert.deepEqual((await poll(100)).wakes, [first])
  assert.equal(ack(first, 110).changed, true)
  assert.deepEqual((await poll(199)).wakes, [])
  const [retry] = (await poll(200)).wakes
  assert.deepEqual(retry?.events.map(event => [event.number, event.lookAgain]), [[12, [time]]])
  assert.notEqual(retry.id, first.id)
  assert.equal(w.opened, 3)
  assert.equal(w.deltaCalls.length, 1)
  assert.deepEqual(w.calls.comments, [])
  assert.equal(ack(first, 201).changed, false)
  assert.deepEqual((await poll(202)).wakes, [retry])
  assert.equal(ack(retry, 203).changed, true)
  assert.deepEqual((await poll(292)).wakes, [])
  assert.deepEqual((await poll(293)).wakes[0].events[0].lookAgain, [time])
})

test("a delivered look-again batch names every hold and retries only the unanswered times, even alongside news", async () => {
  const one = "2026-11-13T04:00Z"
  const two = "2026-11-13T05:00Z"
  const rows = Array.from({ length: 25 }, (_, i) => ({ ...issue(i + 1, T(0)), comments: 1 }))
  const replies = rows.map(({ number }) => ({ ...statusComment(number, T(0)), body: `Look again by: ${one}\n${DRAIN_STATUS_MARKER}` }))
  rows[24].body = `Look again by: ${two}`
  const w = await world(rows)
  w.comments = async (_, n) => [replies[n - 1]]
  const [batch] = (await w.poll()).wakes
  for (const row of rows) assert.match(batch.message, new RegExp(`#${row.number}\\b`, "u"))
  assert.match(batch.message, /each issue.*link what shows it.*remove its line.*what you found.*new .*Look again by:/iu)
  for (const reply of replies.slice(0, 24)) reply.body = `Owner approved. Hold lifted.\n${DRAIN_STATUS_MARKER}`
  replies[24].body = `Still blocked.\nLook again by: 2026-11-14T06:00Z\n${DRAIN_STATUS_MARKER}`
  replies[22].body = `No change.\nLook again by: ${one}\n${DRAIN_STATUS_MARKER}`
  rows.splice(23, 1)
  const quiet = await w.poll(NOW + HOUR)
  assert.deepEqual(quiet.wakes, [])
  assert.match(quiet.status.join(" "), /unanswered.*#23.*04:00Z.*#25.*05:00Z/iu)
  assert.doesNotMatch(quiet.status.join(" "), /#1\b|#24\b/u)
  Object.assign(rows[22], { updated_at: T(5), title: "More news" })
  const [retry] = (await w.poll(NOW + 90 * 60_000)).wakes
  assert.deepEqual(retry.events.map(event => [event.number, event.why, event.lookAgain]), [
    [23, "title or body edited", [one]], [25, "look-again time passed", [two]],
  ])
  assert.match(retry.message, /reminders to review.*each issue/iu)
})

test("a named claim owner rechecks a legacy look-again delivery on a 304 before retrying a moved deadline", async () => {
  const row = { ...issue(7, T(0), "Wait", "Look again by: 2026-11-13T06:00Z"), comments: 0, state: "open", labels: [] }
  const w = await world([row], { drain: owner })
  await w.poll()
  await w.poll(NOW + HOUR)
  const legacy = w.state()
  delete legacy.reviewOffers
  writeFileSync(w.paths.state, JSON.stringify({ [owner.repo]: legacy }))
  w.api.changedIssues = async () => ({ notModified: true })
  w.api.get = async () => ({ body: row })
  row.body = "Look again by: 2026-11-13T07:31Z"
  assert.deepEqual((await w.poll(NOW + 90 * 60_000)).wakes, [])
  const due = await w.poll(NOW + 91 * 60_000)
  assert.deepEqual(due.wakes[0].events.map(event => event.lookAgain), [["2026-11-13T07:31Z"]])
})

test("legacy look-again receipts recover together and later deliveries do not reset another hold", async () => {
  const time = "2026-11-13T04:00Z"
  const w = await world([1, 2, 3].map(n => issue(n, T(0), `Wait ${n}`, `Look again by: ${time}`)))
  await w.poll()
  const { seen, reviewed, lastWakeAt } = w.state()
  writeFileSync(w.paths.state, JSON.stringify({ [DRAIN.repo]: { seeded: true, seen, reviewed, lastWakeAt, pending: [] } }))
  assert.deepEqual((await w.poll(NOW + HOUR)).wakes, [])
  w.issues[1].body = "The fix shipped."
  w.issues.push(issue(4, T(1)))
  assert.deepEqual((await w.poll(NOW + 80 * 60_000)).wakes[0].events.map(event => event.number), [4])
  const recovered = await w.poll(NOW + 90 * 60_000)
  assert.deepEqual(recovered.wakes.map(wake => wake.events.map(event => event.number)), [[1, 3]])
  assert.deepEqual((await w.poll(NOW + 91 * 60_000)).wakes, [])
  // An older poller offered one more time without recording its delivery separately.
  const older = w.state()
  older.reviewed[4] = [time]
  older.seen[4].lookAgain = { times: [time] }
  w.issues[3].body = `Look again by: ${time}`
  writeFileSync(w.paths.state, JSON.stringify({ [DRAIN.repo]: older }))
  assert.deepEqual((await w.poll(NOW + 180 * 60_000)).wakes[0].events.map(event => event.number), [1, 3, 4])
})

test("look-again catch-up keeps completed comments, retries an unfinished change and offers an arrival once across restarts", async t => {
  const w = await world(Array.from({ length: 100 }, (_, i) => issue(i + 1, T(0))))
  await w.poll()
  const before = w.state()
  for (const marker of Object.values(before.seen)) delete marker.lookAgain
  before.etag = { since: T(0), tag: '"old"' }
  writeFileSync(w.paths.state, JSON.stringify({ [DRAIN.repo]: before }))
  for (const row of w.issues) row.comments = 1
  Object.assign(w.issues[39], { updated_at: T(2), comments: 2 })
  const late = Promise.withResolvers()
  let turn = 0
  w.comments = async (_, n) => {
    if ((turn === 1 && n === 40) || (turn === 2 && n === 80)) return late.promise
    if (n !== 40) t.mock.timers.tick(1_000)
    const replies = [statusComment(n, T(0))]
    if (n < 39) replies[0].body = "Look again by: 2026-11-15T06:00Z"
    if (n === 40 && turn >= 4) replies.push({ id: 140, updated_at: T(2), body: "Missing reply", user: { login: "reader" } })
    return replies
  }
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: NOW + 2 * HOUR })
  const run = async () => {
    turn++
    const attempt = pollDrains({ paths: w.paths, connect: w.connect, now: Date.now(), clock: Date.now, ackCommand: [] })
    await new Promise(setImmediate)
    if (turn <= 2) t.mock.timers.tick(1_000)
    return attempt
  }
  const first = await run()
  assert.equal(first.errors[0]?.code, "drains_poll_timeout")
  assert.match(first.status.join(" "), /61 left to check/u)
  assert.deepEqual(w.state().seen[39].lookAgain, { count: 1 })
  assert.deepEqual(w.state().seen[40], before.seen[40])
  assert.equal(w.state().cursor, before.cursor)
  assert.equal(w.state().etag, undefined)
  assert.equal(w.state().lastOkAt, before.lastOkAt)
  w.issues.unshift(issue(101, T(3)))
  const second = await run()
  assert.equal(second.errors[0]?.code, "drains_poll_timeout")
  assert.match(second.status.join(" "), /22 left to check/u)
  assert.deepEqual(second.wakes[0].events.map(event => [event.number, event.why]), [[101, "new issue"]])
  assert.deepEqual(w.state().seen[40], before.seen[40])
  const third = await run()
  assert.equal(third.errors[0]?.code, "drains_comments_incomplete")
  assert.deepEqual(third.wakes, second.wakes)
  assert.match(third.status.join(" "), /1 left to check/u)
  assert.equal(w.calls.comments.filter(([, n]) => n === 1).length, 1)
  assert.deepEqual(w.state().seen[40], before.seen[40])
  assert.equal(w.state().history.length, 1)
  ackWake({ paths: w.paths, repo: DRAIN.repo, wake: second.wakes[0].id, now: Date.now() })
  w.api.changedIssues = async () => ({ notModified: true })
  const fourth = await run()
  assert.deepEqual(fourth.errors, [])
  assert.deepEqual(fourth.wakes[0].events.map(event => [event.number, event.why]), [[40, "comment 140 by reader"]])
  assert.equal(w.state().seen[40].updatedAt, T(2))
  assert.doesNotMatch(fourth.status.join(" "), /left to check/u)
  const current = w.state()
  late.resolve([statusComment(40, T(0))])
  await new Promise(setImmediate)
  assert.deepEqual(w.state(), current)
})

test("a slow GraphQL refresh commits each batch before asking for another, even when every issue already has a wait record", async t => {
  const w = await world(Array.from({ length: 45 }, (_, i) => issue(i + 1, T(0))))
  await w.poll()
  for (const row of w.issues) row.comments = 1
  const batches = []
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: NOW + HOUR })
  const connect = (account, options) => connectGithub(account, {
    ...options, env: {}, spawn: () => ({ status: 0, stdout: "fixture" }),
    fetchImpl: async (url, init) => {
      if (url.endsWith("/git/matching-refs/ouro-claims/")) return response([])
      if (!url.endsWith("/graphql")) return response(w.issues)
      const numbers = [...JSON.parse(init.body).query.matchAll(/i(\d+): issue/gu)].map(match => Number(match[1]))
      batches.push(numbers[0])
      if (batches.length === 2) return new Promise(() => {})
      const repository = Object.fromEntries(numbers.map(n => [`i${n}`, {
        comments: { totalCount: 1, pageInfo: { hasNextPage: false }, nodes: [{
          databaseId: n, body: "Private reply", createdAt: T(0), updatedAt: T(0), author: { __typename: "User", login: "reader" },
        }] },
        timelineItems: { pageInfo: { hasNextPage: false }, nodes: [] },
      }]))
      return response({ data: { repository } })
    },
  })
  const run = () => pollDrains({ paths: w.paths, connect, now: Date.now(), clock: Date.now, ackCommand: [] })
  const attempt = run()
  await new Promise(setImmediate)
  t.mock.timers.tick(40_000)
  assert.equal((await attempt).errors[0]?.code, "drains_poll_timeout")
  assert.deepEqual(w.state().seen[20].lookAgain, { count: 1 })
  assert.deepEqual(w.state().seen[21].lookAgain, {})
  assert.doesNotMatch(JSON.stringify(w.state()), /Private reply/u)
  const retry = await run()
  assert.deepEqual(batches, [1, 21, 21, 41])
  assert.deepEqual(retry.errors, [])
  assert.deepEqual(retry.wakes, [])
  assert.deepEqual(w.state().seen[45].lookAgain, { count: 1 })
})

test("look-again backfill finds every live time, including an old unmarked reply, once across restarts", async () => {
  const one = "2026-11-13T06:01Z"
  const two = "2026-11-13T06:02Z"
  const three = "2026-11-13T06:03Z"
  const w = await deltaWorld([{ ...issue(1, T(0), "Wait", `Look again by: ${two}`), comments: 103 }])
  const replies = [
    { id: 1, user: { login: "MAINTAINER" }, body: `Look again by: ${one}\r\nLook again by: ${two}`, updated_at: T(0) },
    ...Array.from({ length: 101 }, (_, i) => ({ ...statusComment(i + 2, T(0), "other"), body: "Look again by: 2026-11-13T05:00Z" })),
    { ...statusComment(103, T(0)), body: `Look again by: ${three}\n${DRAIN_STATUS_MARKER}` },
  ]
  w.comments = async (_, n, since) => replies.filter(reply => reply.updated_at > since)
  writeFileSync(w.paths.state, JSON.stringify({ [DRAIN.repo]: {
    seeded: true, syncedAt: new Date(NOW).toISOString(), cursor: T(59), seen: { 1: T(0) }, pending: [],
  } }))
  assert.deepEqual((await w.poll()).wakes, [])
  assert.equal(w.opened, 1)
  for (const [index, time] of [one, two, three].entries()) {
    const out = await w.poll(NOW + (index + 1) * 60_000)
    assert.deepEqual(out.wakes[0].events.map(event => event.lookAgain), [[time]])
  }
  assert.equal(w.calls.comments.length, 1, "no history rescan on quiet polls")
  replies[0].body = `Look again by: ${one}\nLook again by: 2026-11-13T07:01Z`
  assert.deepEqual((await w.poll(NOW + HOUR)).wakes, [])
  assert.equal(w.calls.comments.length, 2, "the hourly inventory checks same-second edits even when the count is unchanged")
  assert.equal(w.state().history.length, 3)
  assert.deepEqual((await w.poll(NOW + HOUR + 60_000)).wakes[0].events[0].lookAgain, ["2026-11-13T07:01Z"])
})

test("look-again groups already overdue times on the first inventory and preserves the hold", async () => {
  const held = {
    ...issue(1, T(1), "Wait", "Look again by: 2026-11-13T05:59Z\nLook again by: 2026-11-13T04:00Z"),
    labels: [{ name: "waiting" }], comments: 1,
  }
  const w = await world([structuredClone(held)])
  w.comments = async () => [{ ...statusComment(1, T(1)), body: "Look again by: 2026-11-13T04:00Z" }]
  const first = await w.poll()
  assert.deepEqual(first.wakes[0].events.map(event => event.lookAgain), [["2026-11-13T04:00Z", "2026-11-13T05:59Z"]])
  assert.deepEqual(w.issues, [held])
  assert.deepEqual((await w.poll(NOW + HOUR)).wakes, [])
})

test("look-again backfill leaves incomplete comments for retry without treating the issue as new", async () => {
  const w = await deltaWorld([{ ...issue(1, T(1)), comments: 1 }])
  const first = await w.poll()
  assert.equal(first.errors[0].code, "drains_comments_incomplete")
  assert.deepEqual(first.wakes, [])
  w.comments = async () => [{ ...statusComment(1, T(1)), body: "Look again by: 2026-11-13T05:59Z" }]
  const retry = await w.poll(NOW + 60_000)
  assert.deepEqual(retry.wakes[0].events.map(event => event.why), ["look-again time passed"])
  assert.equal(w.opened, 1, "the one issue left is read by number")
  assert.deepEqual((await w.poll(NOW + 120_000)).wakes, [])
  assert.equal(w.calls.comments.length, 2)
})

test("look-again backfill stops at the REST reserve instead of accepting a partial comment history", async () => {
  const w = await world([{ ...issue(1, T(0)), comments: 2 }])
  let reads = 0
  w.connect = async () => connectGithub("maintainer", {
    login: "maintainer", clock: () => NOW, spawn: () => ({ status: 0, stdout: "synthetic" }), env: {},
    fetchImpl: async url => {
      const { pathname } = new URL(url)
      if (pathname.endsWith("/git/matching-refs/ouro-claims/")) return response([])
      if (pathname === "/graphql") return Response.json({ errors: [{ message: "use REST" }] })
      if (pathname.endsWith("/issues")) return Response.json(w.issues)
      reads++
      return Response.json([{ ...statusComment(1, T(0)), body: "Look again by: 2026-11-13T06:00Z" }], { headers: {
        link: '<next>; rel="next"', "x-ratelimit-remaining": "25", "x-ratelimit-limit": "5000", "x-ratelimit-reset": String(NOW / 1000 + 600),
      } })
    },
  })
  const held = await w.poll()
  assert.equal(held.errors[0]?.code, "drains_rate_limited")
  assert.equal(reads, 1)
  assert.deepEqual(held.wakes, [])
  assert.equal(w.state().seen[1].lookAgain, undefined)
})

test("a same-second comment count change and a different polling account refresh the look-again inventory", async () => {
  const w = await deltaWorld([{ ...issue(1, T(0)), comments: 0 }])
  await w.poll()
  w.issues[0].comments = 2
  w.delta = async () => ({ issues: w.issues })
  w.comments = async () => ["maintainer", "other"].map((login, index) => ({
    ...statusComment(1 + index, T(0), login), body: `Look again by: 2026-11-13T06:0${index + 1}Z`,
  }))
  assert.deepEqual((await w.poll(NOW + 60_000)).wakes[0].events[0].lookAgain, ["2026-11-13T06:01Z"])
  writeFileSync(w.paths.config, JSON.stringify({ drains: [{ ...DRAIN, account: "other" }] }))
  w.connect = async (account, { login }) => ({ ...w.api, login: login ?? account })
  w.delta = async () => ({ notModified: true })
  assert.deepEqual((await w.poll(NOW + 120_000)).wakes[0].events[0].lookAgain, ["2026-11-13T06:02Z"])
})

test("a same-second same-count comment edit replaces the cached look-again time on a refreshed listing", async () => {
  const w = await deltaWorld([{ ...issue(1, T(0)), comments: 1 }])
  const reply = statusComment(1, T(0))
  const set = minute => { reply.body = `${DRAIN_STATUS_MARKER}\nLook again by: 2026-11-13T06:0${minute}Z` }
  set(1)
  w.comments = async () => [reply]
  await w.poll()
  set(2)
  w.delta = async () => ({ issues: w.issues })
  assert.deepEqual((await w.poll(NOW + 60_000)).wakes, [])
  w.delta = async () => ({ notModified: true })
  assert.deepEqual((await w.poll(NOW + 120_000)).wakes[0].events[0].lookAgain, ["2026-11-13T06:02Z"])
  assert.equal(w.calls.comments.length, 2)
})

test("a growing comment count without the new comment cannot advance the look-again inventory", async () => {
  const w = await world([{ ...issue(1, T(0)), comments: 0 }])
  await w.poll()
  Object.assign(w.issues[0], { comments: 1, updated_at: T(1) })
  const failed = await w.poll()
  assert.equal(failed.errors[0]?.code, "drains_comments_incomplete")
  assert.equal(w.state().seen[1].updatedAt, T(0))
  w.comments = async () => [{ ...statusComment(1, T(1)), body: `${DRAIN_STATUS_MARKER}\nLook again by: 2026-11-13T06:00Z` }]
  assert.equal((await w.poll()).wakes[0].events[0].why, "look-again time passed")
})

test("a comment at the inclusive cutoff cannot stand in for a missing new look-again comment", async t => {
  const w = await deltaWorld([{ ...issue(1, T(1)), comments: 1 }])
  const replies = [{ ...statusComment(1, T(1)), created_at: T(0) }]
  w.api.newsOf = async () => new Map([[1, {
    since: T(0), commentsWhole: true, comments: replies, eventsWhole: true, events: [], references: [], heads: [],
  }]])
  await w.poll()
  Object.assign(w.issues[0], { comments: 2, updated_at: T(2) })
  w.delta = async () => ({ issues: w.issues, etag: '"pending"' })
  const incomplete = await w.poll(NOW + 60_000)
  assert.equal(incomplete.errors[0]?.code, "drains_comments_incomplete")
  assert.equal(w.state().seen[1].updatedAt, T(1))
  assert.equal(w.state().etag, undefined)
  assert.deepEqual(incomplete.wakes, [])
  replies.push(replies[0])
  const duplicate = await w.poll(NOW + 90_000)
  assert.equal(duplicate.errors[0]?.code, "drains_comments_incomplete")
  assert.equal(w.state().seen[1].updatedAt, T(1))
  replies.pop()
  replies.push({ ...statusComment(2, T(2)), created_at: T(2), body: `${DRAIN_STATUS_MARKER}\nLook again by: 2026-11-13T06:01Z` })
  const retry = await w.poll(NOW + 120_000)
  assert.deepEqual(retry.wakes[0].events[0].lookAgain, ["2026-11-13T06:01Z"])
  assert.equal(w.calls.comments.length, 0, "the complete batched answer needs no REST history lookup")
  w.delta = async () => ({ notModified: true })
  assert.deepEqual((await w.poll(NOW + 180_000)).wakes, [])
  t.diagnostic(`${incomplete.errors[0].code}; after the missing reply arrived: ${retry.wakes[0].message}`)
})

test("the active account can change without a config edit; look-again ignores its predecessor and reuses the new identity", async () => {
  const drain = { repo: DRAIN.repo, session: DRAIN.session }
  const w = await world([{ ...issue(1, T(0)), comments: 2 }], { drain })
  let user = "first"
  const calls = []
  w.connect = async (account, options) => connectGithub(account, {
    ...options, spawn: () => ({ status: 0, stdout: `synthetic-identity-${user}` }), env: {},
    fetchImpl: async url => {
      const { pathname, searchParams } = new URL(url)
      calls.push(pathname)
      if (pathname === "/user") return Response.json({ login: user })
      if (pathname.endsWith("/git/matching-refs/ouro-claims/")) return response([])
      if (pathname === "/graphql") return Response.json({ errors: [{ message: "use REST" }] })
      if (pathname.endsWith("/comments")) return Response.json(["first", "second"].map((login, i) => ({
        ...statusComment(i + 1, T(0), login), body: `Look again by: 2026-11-13T06:0${i + 1}Z`,
      })))
      if (searchParams.get("state") === "open") return Response.json(w.issues)
      return new Response(null, { status: 304 })
    },
  })
  assert.deepEqual((await w.poll()).errors, [])
  user = "second"
  assert.deepEqual((await w.poll(NOW + 60_000)).wakes, [])
  assert.equal(w.state().login, user)
  assert.equal(calls.filter(route => route === "/user").length, 2)
  calls.length = 0
  const due = await w.poll(NOW + 120_000)
  assert.deepEqual(due.wakes[0].events[0].lookAgain, ["2026-11-13T06:02Z"])
  assert.deepEqual(calls, ["/repos/acme/widgets/issues", "/repos/acme/widgets/git/matching-refs/ouro-claims/"])
  assert.doesNotMatch(JSON.stringify([w.state(), due]), /synthetic-identity/u)
})

test("a missing GitHub username holds the previous inventory and explains how to resume without leaking credentials", async t => {
  const w = await deltaWorld([{ ...issue(1, T(0)), comments: 1 }])
  w.comments = async () => [{ ...statusComment(1, T(0)), body: "Look again by: 2026-11-13T06:01Z" }]
  w.api.credentialEpoch = "first"
  await w.poll()
  const before = w.state().seen
  w.connect = async (_, { verifyLogin }) => ({ ...w.api, credentialEpoch: "second", login: verifyLogin ? " " : w.api.login, token: "synthetic-private-value" })
  const held = await w.poll(NOW + 60_000)
  assert.deepEqual(held.wakes, [])
  assert.deepEqual(w.state().seen, before)
  assert.equal(held.errors[0].code, "drains_login_unknown")
  assert.match(held.errors[0].error, /^Run gh auth status --hostname github\.com, then retry the poll: .*GitHub username.*kept the previous issue inventory/u)
  assert.doesNotMatch(JSON.stringify([held, w.state()]), /synthetic-private-value/u)
  t.diagnostic(`${held.errors[0].code}: ${held.errors[0].error}`)
  w.connect = async () => ({ ...w.api, credentialEpoch: "second" })
  const recovered = await w.poll(NOW + 120_000)
  assert.deepEqual(recovered.errors, [])
  assert.equal(recovered.wakes[0].events[0].why, "look-again time passed")
})

test("a failed listing cannot replay a rejected look-again wake until its issue is read again", async () => {
  const w = await deltaWorld([issue(1, T(0), "Wait", "Look again by: 2026-11-13T06:00Z")])
  w.refuse = "not delivered"
  const [offer] = (await w.poll()).wakes
  w.delta = async () => { throw new Error("unavailable") }
  const failed = await w.poll(NOW + 60_000)
  assert.match(failed.errors[0].error, /unavailable/u)
  assert.deepEqual(failed.wakes, [])
  w.delta = async () => ({ notModified: true })
  assert.deepEqual((await w.poll(NOW + 120_000)).wakes, [offer])
  assert.equal(w.opened, 1, "the issue is read by number")
})

test("nested HTML quotes hide look-again times until the outer close", async () => {
  const body = "<blockquote>\n<blockquote cite='example'>\nquotation\n</blockquote>\n</pre>\nLook again by: 2026-11-13T04:00Z\n</blockquote>\nLook again by: 2026-11-13T06:01Z"
  const w = await deltaWorld([issue(1, T(0), "Review", body)])
  assert.deepEqual((await w.poll()).wakes, [])
  assert.deepEqual((await w.poll(NOW + 60_000)).wakes[0].events[0].lookAgain, ["2026-11-13T06:01Z"])
})

test("look-again ignores examples and other accounts, reports bad or missing times, and clears repaired status", async () => {
  const body = [
    "> Look again by: 2026-11-13T01:00Z", "    Look again by: 2026-11-13T01:00Z", "\tLook again by: 2026-11-13T01:00Z",
    "````md", "```", "Look again by: 2026-11-13T01:00Z", "````", "  ~~~", "Look again by: 2026-11-13T01:00Z", "~~~",
    "<blockquote>", "Look again by: 2026-11-13T01:00Z", "</blockquote>", "<pre>", "Look again by: 2026-11-13T01:00Z", "</pre>",
    "<!--", "Look again by: 2026-11-13T01:00Z", "-->", "Example: Look again by: 2026-11-13T01:00Z",
  ].join("\r\n")
  const w = await world([
    { ...issue(1, T(0), "Examples", body), comments: 1 },
    ...["2026-02-30T01:00Z", "2026-11-13T24:00Z", "2026-11-13T01:00", "2026-11-13T01:00Z private-note", ""]
      .map((time, i) => issue(i + 2, T(0), "Repair", `Look again by: ${time}`)),
    ...["waiting", "Blocked", "on-hold", "drain: waiting"].map((name, i) => ({ ...issue(i + 7, T(0)), labels: [{ name }] })),
    issue(11, T(0)),
  ])
  w.comments = async () => [{ ...statusComment(1, T(0), "someone"), body: `${DRAIN_STATUS_MARKER}\nLook again by: 2026-11-13T01:00Z` }]
  const out = await w.poll()
  assert.deepEqual(out.wakes, [])
  assert.deepEqual(out.errors, [])
  const status = drainStatusLines([DRAIN], { [DRAIN.repo]: w.state() }, NOW).join(" ")
  assert.doesNotMatch(status, /#1:|#11:|private-note/u)
  for (let n = 2; n <= 10; n++) assert.ok(status.includes(`#${n}: ${n < 6 ? "invalid" : "missing"} look-again time`), status)
  assert.match(status, /Look again by: 2026-12-26T22:00Z/u)
  w.issues = [{ ...issue(7, T(5), "Issue 7", "Look again by: 2026-11-13T07:00Z"), labels: [{ name: "waiting" }] }]
  assert.doesNotMatch((await w.poll()).status.join(" "), /look-again time/u)
})

test("a look-again time with a space for the T wakes its drain like the other form, once", async () => {
  const w = await world([])
  w.issues = ["2026-11-14 06:00Z", "2026-11-14 06:00 UTC", "2026-02-30 06:00Z", "2026-11-14 06:00"]
    .map((time, i) => ({ ...issue(i + 1, T(0), "Wait", `It waits for the release.\nLook again by: ${time}`), labels: [{ name: "waiting" }] }))
  const out = await w.poll()
  assert.deepEqual(w.state().seen[1].lookAgain.times, ["2026-11-14T06:00Z"])
  const status = out.status.join(" ")
  assert.doesNotMatch(status, /#[12]: invalid/u)
  for (const n of [3, 4]) assert.ok(status.includes(`#${n}: invalid look-again time`), status)
  const due = (at) => w.poll(Date.parse(at)).then(({ wakes }) => wakes.flatMap(({ events }) => events).filter(({ lookAgain }) => lookAgain).map(({ number, lookAgain }) => [number, lookAgain]))
  assert.deepEqual(await due("2026-11-14T05:59Z"), [])
  assert.deepEqual(await due("2026-11-14T06:00Z"), [[1, ["2026-11-14T06:00Z"]], [2, ["2026-11-14T06:00Z"]]])
})

test("an edited or removed look-again line cancels the old time, even on a failed delivery retry", async () => {
  const w = await deltaWorld([{ ...issue(1, T(0)), comments: 1 }])
  const reply = statusComment(1, T(0))
  const setTime = minute => { reply.body = `${DRAIN_STATUS_MARKER}\nLook again by: 2026-11-13T06:0${minute}Z` }
  setTime(1)
  w.comments = async () => [reply]
  await w.poll()
  const revise = async minute => {
    w.issues[0].updated_at = reply.updated_at = T(minute)
    w.delta = async () => ({ issues: w.issues })
    return w.poll(NOW + minute * 60_000)
  }
  setTime(2)
  assert.deepEqual((await revise(1)).wakes, [])
  w.refuse = "delivery failed"
  const [due] = (await revise(2)).wakes
  assert.deepEqual(due.events[0].lookAgain, ["2026-11-13T06:02Z"])
  w.refuse = "delivery failed"
  assert.deepEqual((await revise(3)).wakes, [due])
  reply.body = DRAIN_STATUS_MARKER
  assert.deepEqual((await revise(4)).wakes, [])
  setTime(2)
  assert.deepEqual((await revise(5)).wakes, [], "restoring the same time does not rearm it")
  setTime(7)
  await revise(6)
  w.comments = async () => []
  w.issues[0].comments = 0
  assert.deepEqual((await revise(7)).wakes, [])
  assert.equal(w.state().history.length, 1)
})

test("a failed look-again delivery waits for a readable update while siblings can still be acknowledged", async () => {
  const w = await world([{ ...issue(1, T(0)), comments: 1 }])
  const reply = { ...statusComment(1, T(0)), body: `${DRAIN_STATUS_MARKER}\nLook again by: 2026-11-13T06:00Z` }
  w.comments = async () => [reply]
  w.refuse = "not delivered"
  const [offer] = (await w.poll()).wakes
  w.issues[0].updated_at = T(1)
  w.issues.push(issue(2, T(1)))
  w.comments = async () => { throw new Error("comments not available") }
  const held = await w.poll(NOW + 60_000)
  assert.deepEqual(held.wakes[0].events.map(event => event.number), [2])
  assert.equal(w.state().lastWakeCount, 1)
  w.comments = async () => [reply]
  assert.deepEqual((await w.poll(NOW + 120_000)).wakes, [offer])
  assert.deepEqual((await w.poll(NOW + 180_000)).wakes, [])
})

test("a rejected named wake keeps both reviews through fresh news, then drops only the withdrawn reviews", async () => {
  const w = await world([{ ...issue(1, T(0)), comments: 1 }])
  const times = ["2026-11-13T06:00Z", "2026-11-13T06:01Z"]
  const reply = { ...statusComment(1, T(0)), body: [DRAIN_STATUS_MARKER, ...times.map(time => `Look again by: ${time}`)].join("\n") }
  w.comments = async () => [reply]
  for (const minute of [0, 1, 2]) {
    w.refuse = "not delivered"
    w.issues[0].updated_at = T(minute)
    if (minute === 2) w.issues[0].title = "Revised"
    const [wake] = (await w.poll(NOW + minute * 60_000)).wakes
    assert.deepEqual(wake.events[0].lookAgain, times.slice(0, minute + 1))
  }
  w.issues[0].updated_at = reply.updated_at = T(3)
  reply.body = DRAIN_STATUS_MARKER
  const [remaining] = (await w.poll(NOW + 180_000)).wakes
  assert.equal(remaining.events[0].why, "title or body edited")
  assert.doesNotMatch(remaining.message, /look-again/u)
  assert.deepEqual(w.state().pending, [])
})

test("a failed inventory holds rejected reminders but still retries ordinary sibling news", async () => {
  const w = await deltaWorld([issue(1, T(0), "Review", "Look again by: 2026-11-13T06:01Z")])
  await w.poll()
  w.issues.push(issue(2, T(1)))
  w.delta = async () => ({ issues: [w.issues[1]] })
  w.refuse = "not delivered"
  assert.equal((await w.poll(NOW + 60_000)).wakes[0].events.length, 2)
  w.delta = async () => { throw new Error("no listing") }
  const failed = await w.poll(NOW + 120_000)
  assert.deepEqual(failed.wakes[0].events.map(event => event.number), [2])
  w.delta = async () => ({ notModified: true })
  assert.deepEqual((await w.poll(NOW + 180_000)).wakes[0].events.map(event => event.number), [1])
})

test("a closed or unread issue cannot offer its cached look-again time; a sibling can combine a review and ordinary news", async () => {
  const w = await deltaWorld([1, 2, 3].map(n => ({ ...issue(n, T(0), `Issue ${n}`, "Look again by: 2026-11-13T06:01Z"), comments: 0 })))
  await w.poll()
  w.issues = w.issues.map((item, i) => ({ ...item, updated_at: T(5), state: i === 0 ? "closed" : "open", comments: 1 }))
  w.delta = async () => ({ issues: w.issues })
  w.comments = async (_, number) => {
    if (number === 2) throw new Error("failed read")
    return [{ id: 3, updated_at: T(5), user: { login: "reader" }, body: "News" }]
  }
  const out = await w.poll(NOW + 60_000)
  assert.deepEqual(out.wakes[0].events.map(event => [event.number, event.why, event.lookAgain]), [[3, "comment 3 by reader", ["2026-11-13T06:01Z"]]])
  assert.match(out.wakes[0].message, /comment 3 by reader; look-again time passed/u)
  assert.match(out.errors[0].error, /#2/u)
  w.comments = async () => [statusComment(1, T(5))]
  assert.deepEqual((await w.poll(NOW + 120_000)).wakes[0].events.map(event => event.number), [2])
  assert.deepEqual((await w.poll(NOW + 180_000)).wakes, [])
})

test("between full syncs a poll reads only what changed since the newest change it knew, and a 304 costs nothing and changes nothing", async () => {
  const w = await deltaWorld([issue(1, T(0)), issue(2, T(0))])
  await w.poll()
  assert.equal(w.opened, 1)
  matches(w.state(), { cursor: T(0), syncedAt: new Date(NOW).toISOString(), openCount: 2, login: "maintainer", loginAt: new Date(NOW).toISOString() })
  const before = JSON.stringify(w.state().seen)
  let out = await w.poll(NOW + 300_000)
  assert.equal(w.opened, 1, "no full listing")
  assert.deepEqual(w.deltaCalls, [[DRAIN.repo, "2026-11-13T00:58:00Z", undefined]], "from two minutes before the newest change")
  assert.deepEqual(out.wakes, [])
  assert.equal(JSON.stringify(w.state().seen), before)
  matches(w.state(), { lastOkAt: new Date(NOW + 300_000).toISOString(), lastPollAt: new Date(NOW + 300_000).toISOString() })
  // A change wakes, moves the newest-change time, and a new issue joins the count.
  w.delta = async () => ({ issues: [issue(1, T(5), "Issue 1", "edited"), { ...issue(9, T(0)), pull_request: {} }, issue(3, T(6)), issue(2, T(0))], etag: '"abc"' })
  out = await w.poll(NOW + 600_000)
  assert.deepEqual(out.wakes.map((wake) => wake.events.map((event) => [event.number, event.why])), [[[1, "title or body edited"], [3, "new issue"]]])
  matches(w.state(), { cursor: T(6), openCount: 3, etag: { since: "2026-11-13T00:58:00Z", tag: '"abc"' } })
  assert.equal(w.state().seen["9"], undefined, "a pull request is not an issue")
  // A new cursor means a new URL and no tag; the same URL asks again with its tag; a response without a tag keeps none.
  w.delta = async () => ({ notModified: true })
  await w.poll(NOW + 700_000)
  assert.deepEqual(w.deltaCalls.at(-1), [DRAIN.repo, "2026-11-13T01:04:00Z", undefined])
  w.delta = async () => ({ issues: [issue(3, T(6))], etag: '"def"' })
  await w.poll(NOW + 800_000)
  w.delta = async () => ({ notModified: true })
  await w.poll(NOW + 900_000)
  assert.deepEqual(w.deltaCalls.at(-1), [DRAIN.repo, "2026-11-13T01:04:00Z", '"def"'], "the same URL asks again with its tag")
  w.delta = async () => ({ issues: [issue(3, T(6))] })
  await w.poll(NOW + 1_000_000)
  assert.equal(w.state().etag, undefined)
  assert.equal(w.opened, 1)
})

test("a delta that lists an issue closed since marks it gone and drops its waiting event; a reopen is news; an hour on, the full list is read again", async () => {
  const w = await deltaWorld([issue(1, T(0)), issue(2, T(0)), issue(3, T(0))])
  await w.poll()
  w.refuse = "queued behind the app"
  w.delta = async () => ({ issues: [issue(2, T(5), "Issue 2", "edited")] })
  await w.poll(NOW + 300_000)
  assert.deepEqual(w.state().pending.map((event) => event.number), [2])
  // Issue 2 closes (a closed item is in the delta); issue 3 was never seen before and closes too.
  w.delta = async () => ({ issues: [{ ...issue(2, T(7), "Issue 2", "edited"), state: "closed" }, { ...issue(8, T(7)), state: "closed" }] })
  const out = await w.poll(NOW + 600_000)
  assert.deepEqual(out.wakes, [])
  assert.deepEqual(w.state().pending, [])
  assert.equal(typeof w.state().seen["2"].goneAt, "number")
  assert.equal(w.state().seen["8"], undefined)
  assert.equal(w.state().openCount, 2)
  matches(w.state(), { cursor: T(7) })
  // Issue 2 comes back, reopened by someone.
  w.events = async (_repo, n) => (n === 2 ? [lifecycle("reopened", T(9), "someone")] : [])
  w.delta = async () => ({ issues: [issue(2, T(9), "Issue 2", "edited")] })
  const back = await w.poll(NOW + 900_000)
  assert.equal(back.wakes[0].events[0].why, "reopened")
  assert.equal(w.state().openCount, 3)
  // An hour after the last full listing the whole list is read again, and its newest change becomes the cursor.
  w.issues = [issue(1, T(0)), issue(2, T(9), "Issue 2", "edited")]
  await w.poll(NOW + 3_600_000 + 1000)
  assert.equal(w.opened, 2)
  matches(w.state(), { syncedAt: new Date(NOW + 3_600_000 + 1000).toISOString(), openCount: 2, cursor: T(9) })
})

test("the login is asked of GitHub once a day and the same one is reused in between", async () => {
  const w = await deltaWorld([issue(1, T(0))])
  const asked = []
  w.connect = async (account, options) => { asked.push([account, options]); return w.api }
  await w.poll()
  await w.poll(NOW + 300_000)
  await w.poll(NOW + 24 * 3_600_000 + 1000)
  assert.deepEqual(asked.map(([account, options]) => [account, options.login]), [[DRAIN.account, undefined], [DRAIN.account, "maintainer"], [DRAIN.account, undefined]])
  matches(w.state(), { login: "maintainer", loginAt: new Date(NOW + 24 * 3_600_000 + 1000).toISOString() })
})

test("the state keeps the quota the connection saw and what the poll spent, even when the poll failed", async () => {
  const w = await world([issue(1, T(0))])
  const quota = { remaining: 4001, limit: 5000, reset: Math.floor(NOW / 1000) + 1800, at: new Date(NOW).toISOString() }
  w.api.quota = () => quota
  w.api.calls = () => ({ total: 7, notModified: 3 })
  await w.poll()
  matches(w.state(), { quota, calls: { total: 7, notModified: 3 } })
  w.api.openIssues = async () => { throw new Error("GitHub answered HTTP 403 for /repos/acme/widgets/issues") }
  w.api.quota = () => ({ ...quota, remaining: 0 })
  const out = await w.poll(NOW + 1000)
  assert.equal(out.calls, 7)
  matches(w.state(), { lastError: "GitHub answered HTTP 403 for /repos/acme/widgets/issues", quota: { remaining: 0 } })
  w.connect = async () => { throw new Error("no token") }
  await w.poll(NOW + 2000)
  assert.deepEqual(w.state().calls, { total: 0, notModified: 0 })
})

test("quotaHold: nothing without a reading or after the window reset, a pause near zero, a slower pace when low, and the normal pace otherwise", () => {
  const reset = Math.floor(NOW / 1000) + 1800
  const reading = (remaining, limit = 5000) => ({ remaining, limit, reset, at: new Date(NOW).toISOString() })
  const recent = new Date(NOW - 5 * 60_000).toISOString()
  const old = new Date(NOW - 20 * 60_000).toISOString()
  assert.equal(quotaHold(null, recent, NOW), null)
  assert.equal(quotaHold(reading(0), recent, reset * 1000), null, "the window has reset")
  assert.match(quotaHold(reading(25), old, NOW), /^25\/5000 calls left, paused until 2026-11-13T06:30:00\.000Z$/u)
  assert.match(quotaHold(reading(300), recent, NOW), /^300\/5000 calls left, polling every 15m until 2026-11-13T06:30:00\.000Z$/u)
  assert.equal(quotaHold(reading(300), old, NOW), null, "a slow poll is due")
  assert.equal(quotaHold(reading(300), undefined, NOW), null, "never polled")
  assert.equal(quotaHold(reading(499), recent, NOW) === null, false, "ten percent of a 5000 window")
  assert.equal(quotaHold(reading(501), recent, NOW), null)
  assert.equal(quotaHold(reading(150, 1000), recent, NOW) === null, false, "the floor applies to a small window")
})

test("a drain whose account is low on quota is not polled, the quota is shared by the drains on that account, and another account carries on", async () => {
  const dir = await mkTempRoot("desk-drains-")
  const paths = { config: path.join(dir, "config.json"), state: path.join(dir, "state.json") }
  const drains = [
    { repo: "corp/tools", session: "58fbd57e-e371-4169-b013-2f413ab4a046", account: "work" },
    { repo: "corp/apps", session: "48a0f0ab-56ad-406d-8831-5352815be337", account: "work" },
    { repo: "acme/widgets", session: "12345678-0000", account: "personal" },
  ]
  writeFileSync(paths.config, JSON.stringify({ drains }))
  const reset = Math.floor(NOW / 1000) + 1800
  const remaining = { work: 5000, personal: 5000 }
  const connected = []
  const issues = { "corp/tools": [issue(1, T(0))], "corp/apps": [issue(1, T(0))], "acme/widgets": [issue(1, T(0))] }
  const connect = async (account) => {
    connected.push(account)
    return { login: account, claimRefs: noClaims, openIssues: async (repo) => issues[repo], comments: async () => [], issueEvents: async () => [], timeline: async () => [], quota: () => ({ remaining: remaining[account], limit: 5000, reset, at: new Date(NOW).toISOString() }), calls: () => ({ total: 2, notModified: 1 }) }
  }
  const poll = (at) => pollDrains({ paths, connect, now: at, ackCommand: ["node", "drains.js"] })
  const first = await poll(NOW)
  assert.deepEqual(connected, ["work", "work", "personal"])
  assert.equal(first.calls, 6)
  assert.match(first.status[0], /^quota work: 5000\/5000 calls left, resets 2026-11-13T06:30:00\.000Z \(read just now\); the last cycle used 4 calls, 2 of them not modified$/u)
  assert.match(first.status[1], /^quota personal: 5000\/5000 .*used 2 calls, 1 of them not modified$/u)
  // The work account runs low while the first of its drains is read: the second is held, the personal one is not.
  connected.length = 0
  remaining.work = 20
  const second = await poll(NOW + 300_000)
  assert.deepEqual(connected, ["work", "personal"], "corp/tools was read and found the account at 20; corp/apps and later cycles wait")
  assert.match(second.status[0], /^quota work: 20\/5000 calls left/u)
  assert.match(second.status.find((line) => line.startsWith("issue drain corp/apps")), /held: 20\/5000 calls left, paused until 2026-11-13T06:30:00\.000Z$/u)
  assert.equal(readDrainStates(paths.state)["corp/apps"].calls.total, 0)
  // Held drains keep their pending wakes, and the next cycle still holds them until the window resets.
  connected.length = 0
  await poll(NOW + 600_000)
  assert.deepEqual(connected, ["personal"])
  connected.length = 0
  remaining.work = 5000
  const after = await poll(reset * 1000 + 1000)
  assert.deepEqual(connected, ["work", "work", "personal"])
  assert.equal(after.status.some((line) => line.includes("held:")), false)
  assert.equal(readDrainStates(paths.state)["corp/apps"].hold, undefined)
})

test("GitHub keeps two counts for one token: a fuller, later reading never hides the lower one before its reset, in a connection, a drain's state or an account's drains", async () => {
  const soon = Math.floor(NOW / 1000) + 600
  const answers = [[20, soon], [4000, soon + 1800]]
  const fetchImpl = async () => {
    const [remaining, reset] = answers.shift()
    return response([], { headers: { "x-ratelimit-remaining": String(remaining), "x-ratelimit-limit": "5000", "x-ratelimit-reset": String(reset) } })
  }
  const api = await connectGithub("work", { spawn: () => ({ status: 0, stdout: "tok" }), fetchImpl, login: "work", clock: () => NOW })
  await api.changedIssues("o/r", "2026-11-13T00:58:00Z")
  await api.changedIssues("o/r", "2026-11-13T00:58:00Z")
  assert.equal(api.quota().remaining, 20)

  const w = await world([issue(1, T(0))])
  const reading = (remaining, reset, at = NOW) => ({ remaining, limit: 5000, reset, at: new Date(at).toISOString() })
  const polled = {}
  const poll = async (quota, now) => {
    w.api.quota = () => quota
    await pollDrain(DRAIN, polled, { connect: async () => w.api, now })
    return polled[DRAIN.repo].quota.remaining
  }
  assert.equal(await poll(reading(20, soon), NOW), 20)
  assert.equal(await poll(reading(4000, soon + 1800), NOW), 20)
  assert.equal(await poll(reading(4000, soon + 1800), soon * 1000), 4000, "past its reset the lower reading is replaced")

  const drains = [{ repo: "a/b", account: "work" }, { repo: "c/d", account: "work" }]
  const states = { "a/b": { quota: reading(20, soon, NOW - 1000) }, "c/d": { quota: reading(4000, soon + 1800) } }
  assert.match(quotaLines(drains, states, NOW)[0], /^quota work: 20\/5000/u)
  assert.match(quotaLines(drains, states, soon * 1000)[0], /^quota work: 4000\/5000/u)
  assert.match(quotaLines(drains, states, (soon + 1800) * 1000)[0], /^quota work: 4000\/5000/u, "with every window past its reset, the newest is shown")
})

test("quota lines name each account once, with the active account when none is configured, and show nothing before a reading", () => {
  const drains = [{ repo: "a/b", session: "12345678-0", account: "work" }, { repo: "c/d", session: "12345678-1" }, { repo: "e/f", session: "12345678-2", account: "work" }]
  const reading = (remaining, at) => ({ remaining, limit: 5000, reset: Math.floor(NOW / 1000) + 600, at })
  const states = {
    "a/b": { pending: [], quota: reading(10, new Date(NOW - 60_000).toISOString()), calls: { total: 3, notModified: 3 } },
    "e/f": { pending: [], quota: reading(7, new Date(NOW - 10_000).toISOString()) },
    "c/d": { pending: [], quota: reading(900, new Date(NOW - 7_200_000).toISOString()), calls: { total: 1, notModified: 0 } },
  }
  assert.deepEqual(quotaLines(drains, states, NOW), [
    "quota work: 7/5000 calls left, resets 2026-11-13T06:10:00.000Z (read just now); the last cycle used 3 calls, 3 of them not modified",
    "quota the active account: 900/5000 calls left, resets 2026-11-13T06:10:00.000Z (read 2h ago); the last cycle used 1 calls, 0 of them not modified",
  ])
  assert.deepEqual(quotaLines(drains, { "a/b": { pending: [] } }, NOW), [])
  assert.match(drainStatusLines(drains, { "a/b": { pending: [], hold: "x" }, "c/d": { pending: [], lastPollAt: new Date(NOW).toISOString(), hold: "slow" } }, NOW).join("\n"), /issue drain a\/b -> 12345678: not polled yet, held: x\nissue drain c\/d.*held: slow/u)
})

test("conditional requests: a stored tag goes out as If-None-Match, a 304 is counted as free, and every answer's quota headers are kept, errors included", async () => {
  const spawn = () => ({ status: 0, stdout: "tok" })
  const headers = { "x-ratelimit-remaining": "4990", "x-ratelimit-limit": "5000", "x-ratelimit-reset": "1794600000" }
  const sent = []
  const answers = [
    response([issue(1, "u1")], { link: '<next>; rel="next"', headers: { ...headers, etag: '"t1"' } }),
    response([issue(2, "u2")], { headers }),
    response({}, { status: 304, headers: { ...headers, "x-ratelimit-remaining": "4989" } }),
    response({}, { status: 403, headers: { ...headers, "x-ratelimit-remaining": "0" } }),
    response({ message: "forbidden" }, { status: 403, headers: { ...headers, "x-ratelimit-remaining": "4000" } }),
    response({}, { status: 429 }),
    { ...response({}, { status: 403, headers: { "x-ratelimit-remaining": "4000" } }), text: async () => { throw new Error("body lost") } },
  ]
  const fetchImpl = async (url, init) => { sent.push([url, init.headers["If-None-Match"]]); return answers.shift() }
  const api = await connectGithub("work", { spawn, fetchImpl, login: "work_microsoft" })
  assert.equal(api.login, "work_microsoft")
  assert.equal(sent.length, 0, "a known login is not asked for")
  assert.equal(api.quota(), null)
  const listed = await api.changedIssues("o/r", "2026-11-13T00:58:00Z", '"old"')
  assert.deepEqual(listed.issues.map((item) => item.number), [1, 2])
  assert.equal(listed.etag, '"t1"')
  assert.deepEqual(sent, [
    ["https://api.github.com/repos/o/r/issues?state=all&sort=updated&direction=desc&since=2026-11-13T00%3A58%3A00Z&per_page=100&page=1", '"old"'],
    ["https://api.github.com/repos/o/r/issues?state=all&sort=updated&direction=desc&since=2026-11-13T00%3A58%3A00Z&per_page=100&page=2", undefined],
  ])
  assert.deepEqual(await api.changedIssues("o/r", "2026-11-13T00:58:00Z", '"t1"'), { notModified: true })
  assert.equal(sent.at(-1)[1], '"t1"')
  assert.deepEqual(api.calls(), { total: 3, notModified: 1 })
  assert.deepEqual({ remaining: api.quota().remaining, limit: api.quota().limit, reset: api.quota().reset }, { remaining: 4989, limit: 5000, reset: 1794600000 })
  await assert.rejects(api.changedIssues("o/r", "2026-11-13T00:58:00Z"), (error) => error.rateLimited === true && error.code === "drains_rate_limited" && /rate limited until 2026-/u.test(error.message) && !/gh auth/u.test(error.message))
  assert.equal(api.quota().remaining, 0, "the quota is read from the refusal too")
  await assert.rejects(api.changedIssues("o/r", "2026-11-13T00:58:00Z"), (error) => error.code === "drains_github_refused" && /GitHub refused the request with HTTP 403 for \/repos\/o\/r\/issues/u.test(error.message) && !/gh auth/u.test(error.message))
  await assert.rejects(api.changedIssues("o/r", "2026-11-13T00:58:00Z"), /rate limited until the next window \(HTTP 429/u)
  await assert.rejects(api.changedIssues("o/r", "2026-11-13T00:58:00Z"), (error) => error.code === "drains_github_refused" && !error.rateLimited, "a refusal whose body cannot be read is not called a rate limit, nor a credential problem")
})

test("newsOf reads the changed issues in one GraphQL query and answers in REST's shapes: an app's login with [bot], label, assignment and cross-reference events, a pull request's head, and whether each part is whole", async () => {
  const spawn = () => ({ status: 0, stdout: "tok" })
  const bodies = []
  const answer = { data: { rateLimit: { cost: 1 }, repository: {
    i7: { comments: { totalCount: 2, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [null, { databaseId: 71, body: "Old.", createdAt: "a", updatedAt: "a", authorAssociation: "MEMBER", author: null }, { id: "graph-comment", databaseId: 70, body: "Report.", createdAt: "a", updatedAt: "b", authorAssociation: "NONE", author: { __typename: "Bot", login: "github-actions" } }] },
      timelineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [
        null,
        { __typename: "LabeledEvent", createdAt: "c", actor: { __typename: "User", login: "ari" }, label: { name: "bug" } },
        { __typename: "AssignedEvent", createdAt: "d", actor: { __typename: "User", login: "ari" }, assignee: { __typename: "User", login: "lee" } },
        { __typename: "CrossReferencedEvent", createdAt: "e", source: { __typename: "PullRequest", number: 12, body: "Fixes #7", headRefName: "drain/7", repository: { nameWithOwner: "o/r" }, labels: { nodes: [null, { name: "drain: fixing" }] } } },
        { __typename: "CrossReferencedEvent", createdAt: "f", source: { __typename: "Issue", number: 3, body: "See #7", repository: { nameWithOwner: "o/s" }, labels: { nodes: [] } } },
        { __typename: "CrossReferencedEvent", createdAt: "g", source: {} },
        { __typename: "ReopenedEvent", createdAt: "h", actor: null },
      ] } },
    i8: { comments: { totalCount: 101, pageInfo: { hasNextPage: true, endCursor: null }, nodes: [] }, timelineItems: { pageInfo: { hasNextPage: true, endCursor: null }, nodes: [] } },
  } } }
  const fetchImpl = async (url, init) => { bodies.push([url, JSON.parse(init.body)]); return response(answer) }
  const api = await connectGithub("work", { spawn, fetchImpl, login: "work" })
  const news = await api.newsOf("o/r", [{ number: 7, since: "2026-12-07T10:00:00Z" }, { number: 8, since: "2026-12-07T10:01:00Z" }])
  assert.equal(bodies.length, 1)
  assert.equal(bodies[0][0], "https://api.github.com/graphql")
  assert.deepEqual(bodies[0][1].variables, { owner: "o", name: "r" })
  assert.match(bodies[0][1].query, /i7: issue\(number: 7\)[\s\S]*comments\(first: 100, orderBy: \{ field: UPDATED_AT, direction: DESC \}\)[\s\S]*timelineItems\(since: "2026-12-07T10:00:00Z"[\s\S]*i8: issue\(number: 8\)/u)
  assert.match(bodies[0][1].query, /comments\([^)]*\) \{[^}]*\} nodes \{ id databaseId\b/u)
  assert.deepEqual(news.get(7), {
    since: "2026-12-07T10:00:00Z", commentsWhole: true, commentsFloor: null, eventsWhole: true,
    comments: [{ id: 70, node_id: "graph-comment", user: { login: "github-actions[bot]", type: "Bot" }, author_association: "NONE", body: "Report.", created_at: "a", updated_at: "b" }, { id: 71, user: null, author_association: "MEMBER", body: "Old.", created_at: "a", updated_at: "a" }],
    events: [{ event: "labeled", created_at: "c", actor: { login: "ari", type: "User" }, label: { name: "bug" } }, { event: "assigned", created_at: "d", actor: { login: "lee", type: "User" }, assignee: { login: "lee", type: "User" }, assigner: { login: "ari", type: "User" } }, { event: "reopened", created_at: "h", actor: null }],
    references: [{ event: "cross-referenced", created_at: "e", source: { type: "issue", issue: { number: 12, body: "Fixes #7", repository_url: "https://api.github.com/repos/o/r", labels: [{ name: "drain: fixing" }], pull_request: {} } } }, { event: "cross-referenced", created_at: "f", source: { type: "issue", issue: { number: 3, body: "See #7", repository_url: "https://api.github.com/repos/o/s", labels: [] } } }],
    heads: [["o/r#12", "drain/7"]],
  })
  matches(news.get(8), { commentsWhole: false, commentsFloor: null, eventsWhole: false })
  assert.deepEqual(api.calls(), { total: 1, notModified: 0 })
  // 21 issues are two batches: a second that fails keeps what the first answered, and none is read while the quota says no.
  const many = Array.from({ length: 21 }, (_, i) => ({ number: 100 + i, since: "s" }))
  const first = { data: { rateLimit: { cost: null }, repository: Object.fromEntries(many.slice(1, 20).map(({ number }) => [`i${number}`, { comments: { totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] }, timelineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } }])) } }
  const queue = [response(first), response({}, { status: 502 }), response({}, { status: 502 })]
  const batched = await connectGithub("work", { spawn, fetchImpl: async () => queue.shift(), login: "work" })
  assert.deepEqual([...(await batched.newsOf("o/r", many)).keys()], many.slice(1, 20).map(({ number }) => number), "an issue gone from the answer is left to REST")
  assert.equal((await batched.newsOf("o/r", many, () => false)).size, 0)
})

test("asks GitHub who the active account is when none is configured", async () => {
  const spawned = []
  const spawn = (...args) => { spawned.push(args); return { status: 0, stdout: "tok" } }
  const answers = [response({ login: "ari" }), response({})]
  const fetchImpl = async () => answers.shift()
  assert.equal((await connectGithub(undefined, { spawn, fetchImpl })).login, "ari")
  assert.deepEqual(spawned[0][1], ["auth", "token", "--hostname", "github.com"])
  assert.equal((await connectGithub(undefined, { spawn, fetchImpl })).login, "")
  // When GitHub will not say, the configured account stands in; with neither the login is empty.
  const refused = async () => response({}, { status: 401 })
  assert.equal((await connectGithub("work_microsoft", { spawn, fetchImpl: refused })).login, "work_microsoft")
  assert.equal((await connectGithub(undefined, { spawn, fetchImpl: refused })).login, "")
})

test("fails with a fix when the CLI has no token, and names the HTTP status without the query when GitHub refuses", async () => {
  const none = { spawn: () => ({ status: 1, stdout: "" }) }
  await assert.rejects(connectGithub("nobody", none), /no token for nobody \(run `gh auth login --hostname github\.com`\)/u)
  await assert.rejects(connectGithub(undefined, none), /its active account/u)
  await assert.rejects(connectGithub("nobody", { spawn: () => ({ status: 0 }) }), /no token/u)
  const answers = [response({ login: "x" })]
  const fetchImpl = async () => answers.shift() ?? response({}, { status: 403 })
  const ok = await connectGithub(undefined, { spawn: () => ({ status: 0, stdout: "tok" }), fetchImpl })
  await assert.rejects(ok.openIssues("o/r"), /GitHub refused the request with HTTP 403 for \/repos\/o\/r\/issues;/u)
})

test("the default CLI asks for sign-in only for a missing token and retries a timeout", async (t) => {
  const dir = await mkTempRoot("desk-drains-")
  const originalEnv = process.env
  t.after(() => {
    process.env = originalEnv
    t.mock.restoreAll()
    syncBuiltinESMExports()
  })
  process.env = { HOME: dir, USERPROFILE: dir, GH_CONFIG_DIR: dir, PATH: dir, GH_TOKEN: "fixture-only" }
  // ghCliEnv adds local bin directories on POSIX, so an empty PATH cannot keep a real gh out.
  let reply = { status: 1, stdout: "", stderr: "no oauth token found for github.com account fixture-user\n" }
  const read = t.mock.method(childProcess, "spawnSync", (command, args, { env }) => {
    assert.equal(command, "gh")
    assert.deepEqual(args, ["auth", "token", "--hostname", "github.com", "--user", "fixture-user"])
    assert.equal(env.GH_CONFIG_DIR, dir)
    assert.equal(Object.hasOwn(env, "GH_TOKEN"), false)
    return reply
  })
  const network = t.mock.method(globalThis, "fetch", () => assert.fail("unexpected GitHub request"))
  syncBuiltinESMExports()

  await assert.rejects(connectGithub("fixture-user"), {
    code: "drains_sign_in_the_github_cli",
    message: "Sign in the GitHub CLI: the GitHub CLI has no token for fixture-user (run `gh auth login --hostname github.com`)",
  })
  assert.equal(read.mock.callCount(), 1)

  read.mock.resetCalls()
  reply = { status: null, stdout: "", stderr: "", error: Object.assign(new Error("spawnSync gh ETIMEDOUT"), { code: "ETIMEDOUT" }) }
  await assert.rejects(connectGithub("fixture-user", { pauseMs: 0 }), (error) => {
    assert.equal(error.code, "drains_github_cli_token_unavailable")
    assert.equal(error.transient, true)
    assert.match(error.message, /^Wait for the next poll, which reads the token again: .* for fixture-user gave no answer, .* \(spawnSync gh ETIMEDOUT\)$/u)
    assert.doesNotMatch(error.message, /sign in|gh auth login|no token|fixture-only/iu)
    return true
  })
  assert.equal(read.mock.callCount(), 3)
  assert.equal(network.mock.callCount(), 0)
})

test("poll with useGhToken checks the account even before repeating a pending wake, without a saved login", async t => {
  const dir = await mkTempRoot("desk-drains-")
  const config = path.join(dir, "config.json")
  const state = path.join(dir, "state.json")
  const drain = { ...DRAIN, useGhToken: true }
  const configure = entry => writeFileSync(config, JSON.stringify({ drains: [entry] }))
  configure(drain)
  const env = { XDG_STATE_HOME: dir, GH_CONFIG_DIR: dir, GH_TOKEN: "synthetic-only", MS_DESK_QUOTA_DIR: dir }
  const saved = t.mock.method(childProcess, "spawnSync", () => ({ status: 1, stderr: "no oauth token" }))
  syncBuiltinESMExports()
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
  const routes = []
  const claimsList = `/repos/${DRAIN.repo}/git/matching-refs/ouro-claims/`
  const issues = []
  let user = () => Response.json({ login: "Maintainer" })
  let listing = () => Response.json(issues)
  const now = Math.floor(Date.now() / 1000)
  const rate = remaining => writeFileSync(path.join(dir, "personal.rate"), `${remaining} ${now + 3600} 5000 ${now}\n`)
  rate(4000)
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const { pathname } = new URL(url)
    assert.equal(init.headers.Authorization, "Bearer synthetic-only")
    if (pathname === "/rate_limit") return Response.json({ resources: { core: { remaining: 4000, limit: 5000, reset: now + 3600 } } })
    routes.push(pathname)
    if (pathname === "/user") {
      assert.equal(init.headers["Cache-Control"], "no-cache")
      return user()
    }
    if (pathname === claimsList) return Response.json([])
    assert.equal(pathname, `/repos/${DRAIN.repo}/issues`)
    return listing()
  })
  const poll = async (at = NOW) => {
    routes.length = 0
    const { code, out, err } = await cli(["poll", "--config", config, "--state", state], { env, now: () => at })
    assert.equal(code, 0, err)
    assert.equal(err, "")
    assert.doesNotMatch(out + readFileSync(state), /synthetic-only/u)
    return JSON.parse(out)
  }
  assert.deepEqual((await poll()).errors, [])
  assert.deepEqual(routes, ["/user", `/repos/${DRAIN.repo}/issues`, claimsList])
  issues.push(issue(7, T(1)))
  const offered = await poll()
  assert.equal(offered.wakes[0].events[0].number, 7)
  assert.equal(offered.calls, 3)
  assert.deepEqual(routes, ["/user", `/repos/${DRAIN.repo}/issues`, claimsList])
  t.diagnostic(offered.wakes[0].message)
  listing = () => { throw new Error("synthetic-only") }
  const interrupted = await poll()
  assert.deepEqual(interrupted.wakes, [])
  assert.equal(interrupted.errors[0].code, "drains_gh_token_unverified")
  listing = () => {
    configure({ ...drain, account: "another" })
    return Response.json(issues)
  }
  assert.deepEqual((await poll()).wakes, [])
  configure(drain)
  listing = () => Response.json(issues)
  for (const [reply, code] of [
    [() => Response.json({ login: "synthetic-only" }), "drains_gh_token_account"],
    [() => Response.json({}), "drains_gh_token_account"],
    [() => Response.json({ login: "maintainer" }, { headers: { age: "60" } }), "drains_gh_token_unverified"],
    [() => Response.json({ message: "synthetic-only" }, { status: 401 }), "drains_gh_token_refused"],
    [() => Response.json({}, { status: 403 }), "drains_gh_token_refused"],
    [() => { throw new Error("synthetic-only") }, "drains_gh_token_unverified"],
    [() => new Response("synthetic-only"), "drains_gh_token_unverified"],
    [() => Response.json({}, { status: 429 }), "drains_rate_limited"],
  ]) {
    user = reply
    const failed = await poll()
    assert.deepEqual(failed.wakes, [])
    assert.equal(failed.errors[0].code, code)
    assert.deepEqual(routes, ["/user"])
    if (code === "drains_gh_token_refused") t.diagnostic(failed.errors[0].error)
  }
  delete env.GH_TOKEN
  const missing = await poll()
  assert.deepEqual(missing.wakes, [])
  assert.equal(missing.errors[0].code, "drains_gh_token_missing")
  t.diagnostic(missing.errors[0].error)
  assert.deepEqual(routes, [])
  env.GH_TOKEN = "synthetic-only"
  rate(100)
  const held = await poll()
  assert.deepEqual(held.wakes, [])
  assert.equal(held.errors[0].code, "drains_rate_limited")
  assert.deepEqual(routes, [])
  rate(4000)
  user = () => Response.json({ login: "Maintainer" })
  configure({ ...drain, everySeconds: 180 })
  assert.deepEqual((await poll()).wakes, [])
  assert.deepEqual(routes, [])
  assert.equal((await poll(NOW + 180_000)).wakes[0].id, offered.wakes[0].id)
  const log = readFileSync(path.join(dir, "calls.log"), "utf8")
  assert.match(log, /api user\t.*\trefused/u)
  assert.doesNotMatch(log, /synthetic-only/u)
  assert.equal(saved.mock.callCount(), 0)
  configure(DRAIN)
  assert.equal((await poll()).errors[0].code, "drains_sign_in_the_github_cli")
  assert.equal(saved.mock.callCount(), 1)
  assert.equal(Object.hasOwn(saved.mock.calls[0].arguments[2].env, "GH_TOKEN"), false)
})

test("a GH_TOKEN identity check that reaches the reserve holds this poll and the next without reading issues", async () => {
  const w = await world([], { drain: { ...DRAIN, useGhToken: true } })
  const headers = { "x-ratelimit-remaining": "25", "x-ratelimit-limit": "5000", "x-ratelimit-reset": String((NOW + HOUR) / 1000) }
  const calls = []
  w.connect = (account, options) => connectGithub(account, {
    ...options, clock: () => NOW, env: { GH_TOKEN: "synthetic-only" }, spawn: () => assert.fail("no saved login"),
    fetchImpl: async url => { calls.push(url); return Response.json({ login: account }, { headers }) },
  })
  const result = await w.poll()
  assert.equal(result.calls, 1)
  assert.equal(result.errors[0].code, "drains_rate_limited")
  assert.equal(w.state().quota.remaining, 25)
  assert.equal((await w.poll(NOW + 60_000)).calls, 0)
  assert.deepEqual(calls, ["https://api.github.com/user"])
})

for (const exhausted of ["/user", "/rate_limit"]) test(`unverified GH_TOKEN quota from ${exhausted} cannot hold a sibling using the configured account's saved login`, async () => {
  const w = await world([])
  const sibling = { ...DRAIN, repo: "acme/sibling" }
  writeFileSync(w.paths.config, JSON.stringify({ drains: [{ ...DRAIN, useGhToken: true }, sibling] }))
  const now = Math.floor(Date.now() / 1000)
  const dir = path.dirname(w.paths.config)
  const env = { GH_TOKEN: "synthetic-only", MS_DESK_QUOTA_DIR: dir }
  const headers = { "x-ratelimit-remaining": "0", "x-ratelimit-limit": "5000", "x-ratelimit-reset": String(now + 3600) }
  const lists = []
  w.connect = (account, options) => connectGithub(account, { ...options, env,
    spawn: () => ({ status: 0, stdout: "saved" }),
    fetchImpl: async (url, { headers: request }) => {
      const { pathname } = new URL(url)
      if (pathname === "/rate_limit") {
        const core = { remaining: 0, limit: 5000, reset: now + 3600 }
        return Response.json(exhausted === pathname && request.Authorization === "Bearer synthetic-only" ? { resources: { core } } : {})
      }
      if (request.Authorization === "Bearer synthetic-only") {
        assert.equal(pathname, "/user")
        return Response.json({ login: "different" }, { headers })
      }
      if (pathname === "/user") return Response.json({ login: account })
      lists.push(pathname)
      return Response.json([])
    },
  })
  const result = await w.poll()
  assert.deepEqual(result.errors.map(error => error.code), [exhausted === "/user" ? "drains_gh_token_account" : "drains_rate_limited"])
  assert.deepEqual(lists, ["/repos/acme/sibling/issues", "/repos/acme/sibling/git/matching-refs/ouro-claims/"])
  assert.equal(w.state().quota, undefined)
  assert.equal(w.state().tokenPause, undefined)
  assert.equal(w.state().calls.total, exhausted === "/user" ? 1 : 0)
  const rows = readFileSync(path.join(dir, "calls.log"), "utf8")
  if (exhausted === "/user") assert.match(rows, /\tunresolved\tapi user\t/u)
  assert.doesNotMatch(rows, /synthetic-only/u)
})

// One drain reads with GH_TOKEN, whose hourly limit is used up before GitHub says whose it is. Its sibling uses the same account's saved login.
async function exhaustedToken({ reset = (NOW + HOUR) / 1000 } = {}) {
  const token = { ...DRAIN, useGhToken: true }
  const sibling = { ...DRAIN, repo: "acme/sibling" }
  const w = await world([])
  writeFileSync(w.paths.config, JSON.stringify({ drains: [token, sibling] }))
  const env = { GH_TOKEN: "synthetic-only", MS_DESK_QUOTA: "off" }
  Object.assign(w, { env, limited: ["synthetic-only"], issues: [issue(1, T(0))] })
  w.poll = async at => {
    const asked = { token: [], saved: [] }
    const connect = (account, options) => connectGithub(account, { ...options, env, clock: () => at,
      spawn: () => ({ status: 0, stdout: "saved" }),
      fetchImpl: async (url, { headers }) => {
        const { pathname } = new URL(url)
        const used = headers.Authorization.split(" ")[1]
        asked[used === "saved" ? "saved" : "token"].push(pathname)
        if (w.limited.includes(used)) return Response.json({ message: "API rate limit exceeded" }, { status: 403,
          headers: { "x-ratelimit-remaining": "0", "x-ratelimit-limit": "5000", ...(reset && { "x-ratelimit-reset": String(reset) }) } })
        return Response.json(pathname === "/user" ? { login: account } : pathname.endsWith("/ouro-claims/") ? [] : w.issues)
      } })
    const out = await pollDrains({ paths: w.paths, connect, now: at, ackCommand: ["node", "drains.js"], env })
    return { ...out, asked, line: out.status.find(line => line.startsWith(`issue drain ${DRAIN.repo} `)) }
  }
  return w
}

test("a GH_TOKEN whose hourly limit is used up pauses its own drain until the reset, and no other", async () => {
  const w = await exhaustedToken()
  const first = await w.poll(NOW)
  assert.deepEqual(first.asked.token, ["/user"])
  assert.equal(first.errors[0].code, "drains_rate_limited")
  for (const minute of [1, 2, 59]) {
    const paused = await w.poll(NOW + minute * 60_000)
    assert.deepEqual(paused.asked.token, [], `minute ${minute}`)
    assert.deepEqual([...new Set(paused.asked.saved)], ["/repos/acme/sibling/issues", "/repos/acme/sibling/git/matching-refs/ouro-claims/"], `minute ${minute}`)
    assert.match(paused.line, /held: GH_TOKEN's hourly GitHub limit is used up, paused until 2026-11-13T07:00:00\.000Z/u)
  }
  assert.equal(w.state().quota, undefined)
  assert.equal(readDrainStates(w.paths.state)["acme/sibling"].hold, undefined)
  assert.doesNotMatch(readFileSync(w.paths.state, "utf8"), /synthetic-only/u)
  w.limited = []
  const back = await w.poll(NOW + HOUR)
  assert.deepEqual(back.asked.token, ["/user", `/repos/${DRAIN.repo}/issues`, `/repos/${DRAIN.repo}/git/matching-refs/ouro-claims/`])
  assert.deepEqual(back.errors, [])
  assert.doesNotMatch(back.line, /held|last error/u)
  assert.equal(w.state().tokenPause, undefined)
})

test("a paused GH_TOKEN drain polls again at once with another token, and says so when the token is gone", async () => {
  const w = await exhaustedToken()
  await w.poll(NOW)
  delete w.env.GH_TOKEN
  const missing = await w.poll(NOW + 60_000)
  assert.equal(missing.errors[0].code, "drains_gh_token_missing")
  w.env.GH_TOKEN = "synthetic-only"
  await w.poll(NOW + 120_000)
  assert.deepEqual((await w.poll(NOW + 180_000)).asked.token, [])
  w.env.GH_TOKEN = "synthetic-second"
  const changed = await w.poll(NOW + 240_000)
  assert.deepEqual(changed.asked.token, ["/user", `/repos/${DRAIN.repo}/issues`, `/repos/${DRAIN.repo}/git/matching-refs/ouro-claims/`])
  assert.deepEqual(changed.errors, [])
})

test("a paused drain that goes back to its saved login polls at once", async () => {
  const w = await exhaustedToken()
  await w.poll(NOW)
  writeFileSync(w.paths.config, JSON.stringify({ drains: [DRAIN] }))
  const saved = await w.poll(NOW + 60_000)
  assert.ok(saved.asked.saved.includes(`/repos/${DRAIN.repo}/issues`))
  assert.deepEqual(saved.errors, [])
})

test("a used-up GH_TOKEN limit without a reset time doesn't pause its drain", async () => {
  const w = await exhaustedToken({ reset: null })
  await w.poll(NOW)
  assert.deepEqual((await w.poll(NOW + 60_000)).asked.token, ["/user"])
})

test("useGhToken requires an explicit account and one unambiguous GH_TOKEN, including on Windows", async () => {
  const config = entry => parseDrainConfig(JSON.stringify({ drains: [entry] }))
  assert.throws(() => config({ ...DRAIN, useGhToken: "true" }), /useGhToken/u)
  assert.throws(() => config({ ...DRAIN, useGhToken: true, account: undefined }), /account/u)
  assert.deepEqual(config({ ...DRAIN, useGhToken: false }), [DRAIN])
  const spawn = () => assert.fail("no saved login")
  const connect = (env, platform = "win32") => connectGithub("maintainer", { env, platform, useGhToken: true, login: "maintainer", spawn,
    fetchImpl: async (url, init) => {
      assert.equal(url, "https://api.github.com/user")
      assert.equal(init.headers.Authorization, "Bearer synthetic-only")
      return Response.json({ login: "MAINTAINER" })
    } })
  const mixed = { Gh_ToKeN: "synthetic-only" }
  assert.equal((await connect(mixed)).login, "MAINTAINER")
  await assert.rejects(connect(mixed, "linux"), { code: "drains_gh_token_missing" })
  await assert.rejects(connect({ GH_TOKEN: " " }), { code: "drains_gh_token_missing" })
  await assert.rejects(connect({ GITHUB_TOKEN: "unselected" }), { code: "drains_gh_token_missing" })
  await assert.rejects(connect({ ...mixed, GH_TOKEN: "second" }), { code: "drains_gh_token_ambiguous" })
  await assert.rejects(connect({ ...mixed, Github_Token: "second" }), { code: "drains_gh_token_ambiguous" })
})

test("a state file that is not an object reads as no state", async () => {
  const dir = await mkTempRoot("desk-drains-")
  for (const text of ["[]", "null", "{", "7"]) {
    writeFileSync(path.join(dir, "s.json"), text)
    assert.deepEqual(readDrainStates(path.join(dir, "s.json")), {})
  }
})

test("pollDrain records a drain that has no state yet", async () => {
  const states = {}
  await pollDrain(DRAIN, states, { connect: async () => ({ login: "x", claimRefs: noClaims, openIssues: async () => [], comments: async () => [], issueEvents: async () => [] }), now: NOW })
  matches(states[DRAIN.repo], { seeded: true, openCount: 0, lastPollAt: new Date(NOW).toISOString() })
})

function cli(argv, extra = {}) {
  const out = []
  const err = []
  const io = { stdout: { write: (text) => out.push(text) }, stderr: { write: (text) => err.push(text) } }
  return runDrainsCli({ argv, script: SCRIPT, io, ...extra }).then((code) => ({ code, out: out.join(""), err: err.join("") }))
}

const tracked = { ...DRAIN, causeOfferSeconds: 120 }

async function causeWorld(issues = [], drain = tracked) {
  const w = await world(issues, { drain })
  w.file = `${w.paths.state}.causes.json`
  w.configure = (...drains) => writeFileSync(w.paths.config, JSON.stringify({ drains }))
  w.run = async (command, seconds) => {
    const result = await cli([command, "--config", w.paths.config, "--state", w.paths.state], { connect: w.connect, now: () => NOW + seconds * 1000 })
    assert.equal(result.code, 0, result.err)
    return JSON.parse(result.out)
  }
  w.report = async (command, seconds) => (await w.run(command, seconds)).causeState[DRAIN.repo]
  return w
}

test("cause tracking starts with a complete inventory, never with ordinary markers, a delta or a 304", async () => {
  const w = await causeWorld([issue(1, T(0))], DRAIN)
  const off = await w.run("poll", 0)
  assert.equal(off.causeState, undefined)
  assert.throws(() => readFileSync(w.file), { code: "ENOENT" })
  w.configure(tracked)
  assert.equal((await w.report("status", 1)).freshness, "unknown")
  w.api.changedIssues = async () => ({ issues: [issue(2, T(1))] })
  const delta = await w.report("poll", 10)
  assert.equal(delta.sources.inventory.coverage, "unknown")
  assert.deepEqual(delta.causes, [])
  w.api.changedIssues = async () => ({ notModified: true })
  const unchanged = await w.report("poll", 20)
  assert.equal(unchanged.freshness, "unknown")
  assert.equal(unchanged.sources.inventory.ageSeconds, null)
  w.issues = [issue(3, T(3))]
  const seeded = await w.report("poll", 3600)
  assert.equal(seeded.freshness, "fresh")
  assert.deepEqual(seeded.causes.map(c => c.number), [3])
  assert.equal(seeded.sources.inventory.coverage, "complete")
  assert.equal(JSON.parse(readFileSync(w.file)).version, 4)
  assert.equal(w.state().causeState, undefined)
  assert.throws(() => parseDrainConfig(JSON.stringify({ drains: [{ ...tracked, causeOfferSeconds: 0 }] })), /causeOfferSeconds/u)
})

test("cause status cannot certify an inventory before polling or after a poll by an older runner", async () => {
  const w = await causeWorld([issue(1, T(5))])
  const unpolled = await w.report("status", 0)
  assert.equal(unpolled.lastOkAt, null)
  assert.equal(unpolled.freshness, "unknown")
  assert.doesNotMatch((await w.run("status", 0)).status.join("\n"), /0 overdue/u)
  assert.throws(() => readFileSync(w.file), { code: "ENOENT" })
  await w.run("poll", 10)
  w.configure(DRAIN)
  await w.run("poll", 20)
  w.configure(tracked)
  const behind = await w.report("status", 30)
  assert.equal(behind.freshness, "stale")
  assert.equal(behind.sources.inventory.coverage, "unknown")
  assert.equal(behind.causes[0].number, 1)
})

test("cause tracking rejects a late close older than the last confirmed open revision", async () => {
  const w = await causeWorld([issue(1, T(5))])
  await w.run("poll", 0)
  w.api.changedIssues = async () => ({ issues: [{ ...issue(1, T(2)), state: "closed" }] })
  const stale = await w.report("poll", 60)
  assert.equal(stale.freshness, "stale")
  assert.equal(stale.sources.changes.coverage, "unknown")
  assert.equal(stale.causes[0].number, 1)
  w.api.changedIssues = async () => ({ issues: [{ ...issue(1, T(6)), state: "closed" }] })
  assert.deepEqual((await w.report("poll", 120)).causes, [])
})

test("cause deadlines start with the first offer, include every issue beyond the title cap, and age on 304s and holds without waking", async () => {
  const w = await causeWorld([issue(1, T(0))])
  const first = await w.run("poll", 0)
  assert.deepEqual(first.wakes, [])
  assert.equal(first.causeState[DRAIN.repo].causes[0].firstOfferDeadline, null)
  w.issues = Array.from({ length: 22 }, (_, i) => issue(i + 1, T(1), `New title ${i + 1}`))
  const offered = await w.run("poll", 60)
  const wake = offered.wakes[0]
  assert.match(wake.message, /and 2 more/u)
  const inventory = offered.causeState[wake.repo]
  assert.equal(inventory.causes.length, 22)
  assert.equal(wake.causeState.causes, undefined)
  assert.equal(wake.causeState.freshness, inventory.freshness)
  const firstCause = inventory.causes[0]
  assert.equal(firstCause.firstObservedAt, "2026-11-13T06:00:00.000Z")
  assert.equal(firstCause.firstOfferDeadline, "2026-11-13T06:03:00.000Z")
  assert.equal(inventory.causes[21].firstOfferDeadline, firstCause.firstOfferDeadline)
  const offeredAgain = await w.run("poll", 120)
  assert.equal(offeredAgain.wakes[0].id, wake.id)
  assert.equal(offeredAgain.causeState[wake.repo].causes[0].firstOfferDeadline, firstCause.firstOfferDeadline)
  assert.equal(JSON.parse((await cli(wake.done.slice(2), { now: () => NOW + 120_000 })).out).changed, true)
  w.api.changedIssues = async () => ({ notModified: true })
  w.api.quota = () => ({ at: "2026-11-13T06:03:00Z", remaining: 1, limit: 5000, reset: NOW / 1000 + 600 })
  const unchanged = await w.run("poll", 180)
  assert.deepEqual(unchanged.wakes, [])
  const after = unchanged.causeState[DRAIN.repo]
  assert.equal(after.cycle, "unchanged")
  assert.equal(after.causes.filter(c => c.overdue).length, 22)
  assert.equal(after.sources.inventory.ageSeconds, 60)
  assert.equal(after.sources.changes.ageSeconds, 0)
  w.connect = async () => assert.fail("a held poll cannot read GitHub")
  const held = await w.run("poll", 240)
  assert.deepEqual(held.wakes, [])
  const saved = held.causeState[DRAIN.repo]
  assert.equal(saved.cycle, "held")
  assert.equal(saved.freshness, "stale")
  assert.equal(saved.evaluatedAt, "2026-11-13T06:04:00.000Z")
  assert.equal(saved.sources.changes.ageSeconds, 60)
  assert.equal(saved.sources.inventory.ageSeconds, 120)
  assert.deepEqual(saved, await w.report("status", 240))
  assert.equal((await w.report("status", 270)).sources.changes.ageSeconds, 90)
})

test("cause freshness preserves the entire deferred set and the previous full read across partial polls", async () => {
  const w = await causeWorld([1, 2, 3, 4, 5].map(n => issue(n, T(0))))
  await w.run("poll", 0)
  w.comments = async () => { throw new Error("Read failed") }
  w.api.get = async () => { throw new Error("Read failed") }
  w.issues = [1, 2, 3, 4].map(n => issue(n, T(1)))
  const out = await w.run("poll", 60)
  const partial = out.causeState[DRAIN.repo]
  assert.equal(partial.lastOkAt, "2026-11-13T06:01:00.000Z")
  assert.equal(partial.lastCompleteAt, "2026-11-13T06:00:00.000Z")
  assert.equal(partial.freshness, "stale")
  assert.equal(partial.sources.changes.coverage, "unknown")
  assert.equal(partial.sources.inventory.coverage, "unknown")
  assert.deepEqual(partial.deferred, [1, 2, 3, 4])
  assert.deepEqual(partial.causes.map(c => c.number), [1, 2, 3, 4, 5])
  assert.match(out.status.join("\n"), /last ok poll .*causes: stale.*deferred #1, #2, #3, #4/u)
  w.api.changedIssues = async () => ({ issues: [{ ...issue(1, T(2)), state: "closed" }, issue(6, T(2)), { number: 8, pull_request: {} }] })
  const delta = await w.report("poll", 120)
  assert.deepEqual(delta.deferred, [2, 3, 4])
  assert.deepEqual(delta.causes.map(c => c.number), [2, 3, 4, 5, 6])
  w.api.changedIssues = async () => ({ notModified: true })
  const unchanged = await w.report("poll", 180)
  assert.deepEqual(unchanged.deferred, [2, 3, 4])
  assert.equal(unchanged.freshness, "stale")
  w.comments = async () => []
  w.api.changedIssues = async () => ({ issues: w.issues.slice(1) })
  const caughtUp = await w.report("poll", 240)
  assert.deepEqual(caughtUp.deferred, [])
  assert.equal(caughtUp.sources.inventory.coverage, "unknown")
  assert.equal(caughtUp.sources.changes.coverage, "complete")
  assert.equal(caughtUp.lastCompleteAt, partial.lastCompleteAt)
  assert.equal(caughtUp.freshness, "partial")
  w.issues = []
  assert.deepEqual((await w.report("poll", 3660)).causes, [])
})

test("cause tracking never calls a failed, malformed, deferred or skipped first read a complete inventory", async () => {
  const w = await causeWorld([issue(1, T(0))], DRAIN)
  await w.run("poll", 0)
  w.configure(tracked)
  w.comments = async () => { throw new Error("network unavailable") }
  w.issues = [issue(1, T(2)), issue(2, T(3))]
  const first = await w.report("poll", 60)
  assert.equal(first.sources.inventory.coverage, "unknown")
  assert.deepEqual(first.deferred, [1])
  assert.deepEqual(first.causes, [])
  w.issues = [issue(3, "invalid")]
  const invalid = await w.report("poll", 120)
  assert.equal(invalid.cycle, "unknown")
  assert.deepEqual(invalid.deferred, [1])
  w.issues = [issue(4, T(4))]
  const valid = await w.report("poll", 180)
  assert.equal(valid.freshness, "fresh")
  assert.equal((await w.report("status", 3780)).freshness, "stale")
  w.configure({ ...tracked, everySeconds: 180 })
  w.connect = async () => { throw new Error("offline") }
  const skipped = await w.report("poll", 240)
  assert.equal(skipped.cycle, "held")
  assert.equal(skipped.lastOkAt, valid.lastOkAt)
  const failure = await w.run("poll", 360)
  assert.equal(failure.errors[0].error, "offline")
  const failed = failure.causeState[DRAIN.repo]
  assert.equal(failed.cycle, "failed")
  assert.equal(failed.freshness, "stale")
  assert.equal(failed.sources.changes.ageSeconds, 180)
  assert.equal(failed.causes[0].number, 4)
})

test("cause tracking leaves unknown sidecar versions and damaged data intact without blocking ordinary wakes", async () => {
  const w = await causeWorld()
  await w.run("poll", 0)
  w.issues = [issue(1, T(0))]
  for (const text of ['{"version":5,"drains":{}}', '{"version":3,"drains":{}}', '{"version":4,"drains":{"acme/widgets":{}}}', "{"]) {
    writeFileSync(w.file, text)
    const result = await w.run("poll", 60)
    assert.equal(result.wakes[0].events[0].number, 1)
    assert.equal(result.wakes[0].causeState.freshness, "unknown")
    assert.match(result.status.join("\n"), /Check .*causes\.json.*drains poll/u)
    assert.doesNotMatch(result.status.join("\n"), /\.,/u)
    assert.equal(readFileSync(w.file, "utf8"), text)
  }
})

test("cause tracking reports the last known issues if it cannot recheck the config before saving", async () => {
  const w = await causeWorld([issue(1, T(0))])
  await w.run("poll", 0)
  w.api.openIssues = async () => {
    writeFileSync(w.paths.config, "{")
    return [issue(2, T(1))]
  }
  const result = await w.run("poll", 60)
  assert.equal(result.wakes[0].events[0].number, 2)
  const state = result.causeState[DRAIN.repo]
  assert.equal(state.freshness, "stale")
  assert.deepEqual(state.causes.map(c => c.number), [1])
  assert.match(state.problem, /config/u)
})

test("cause tracking ignores stale success and failure receipts, including a delivery after rollback", async () => {
  const w = await causeWorld()
  await w.run("poll", 0)
  w.issues = [issue(1, T(0))]
  const wake = (await w.run("poll", 10)).wakes[0]
  w.issues.push(issue(2, T(1)))
  const batch = (await w.run("poll", 20)).wakes[0]
  const before = readFileSync(w.file, "utf8")
  for (const error of ["history_preserved", undefined]) {
    const ack = ackWake({ paths: w.paths, repo: DRAIN.repo, wake: wake.id, error, now: NOW + 30_000 })
    assert.equal(ack.changed, false)
    assert.equal(readFileSync(w.file, "utf8"), before)
    assert.equal(w.state().pending.length, 2)
  }
  w.configure(DRAIN)
  assert.equal((await w.run("poll", 40)).causeState, undefined)
  assert.equal(ackWake({ paths: w.paths, repo: DRAIN.repo, wake: batch.id, now: NOW + 50_000 }).changed, true)
  assert.equal(readFileSync(w.file, "utf8"), before)
  assert.equal((await w.run("status", 60)).causeState, undefined)
})

for (const time of [60, 120]) test(`cause deferrals survive a delivery during the read ${time - 60}s after the offer`, async () => {
  const w = await causeWorld()
  await w.run("poll", 0)
  w.issues = [issue(1, T(1))]
  const wake = (await w.run("poll", 60)).wakes[0]
  w.issues = [issue(1, T(2))]
  w.comments = async () => {
    ackWake({ paths: w.paths, repo: DRAIN.repo, wake: wake.id, now: NOW + time * 1000 })
    throw new Error("offline")
  }
  const result = await w.run("poll", time)
  assert.deepEqual(result.wakes, [])
  assert.deepEqual(w.state().pending, [])
  assert.deepEqual(result.causeState[DRAIN.repo].deferred, [1])
  assert.equal(result.causeState[DRAIN.repo].sources.changes.coverage, "unknown")
  assert.equal((await w.report("status", 180)).freshness, "stale")
})

for (const retry of [180, 240]) test(`cause offers on a retry at ${retry}s survive a delayed save, delivery and full sync`, async () => {
  const drain = { ...tracked, everySeconds: 120 }
  const w = await causeWorld([issue(1, T(0))], drain)
  await w.run("poll", 0)
  const stored = readDrainStates(w.paths.state)
  w.issues.push(issue(2, T(1)))
  // Stop the optional save after the ordinary batch lands. Replay that save after the next poll delivers it.
  w.api.openIssues = async () => { w.configure(DRAIN); return w.issues }
  const original = await w.run("poll", 120)
  const states = readDrainStates(w.paths.state)
  const replay = () => drainReport(w.paths, [drain], states, NOW + 120_000, {
    stored, moved: new Set(), wakes: original.wakes, configured: () => readDrainConfig(w.paths.config),
    observations: new Map([[drain.repo, causeObservation({ full: true, issues: w.issues }, [])]]),
  })
  w.configure(drain)
  w.api.openIssues = async () => w.issues
  const again = await w.run("poll", retry)
  assert.equal(again.wakes[0].id, original.wakes[0].id)
  if (retry === 180) assert.equal(again.causeState[drain.repo].sources.inventory.coverage, "unknown")
  ackWake({ paths: w.paths, repo: drain.repo, wake: again.wakes[0].id, now: NOW + (retry + 1) * 1000 })
  replay()
  const complete = await w.report("poll", 360)
  const second = complete.causes.find(c => c.number === 2)
  assert.equal(second.firstObservedAt, "2026-11-13T06:02:00.000Z")
  assert.equal(second.firstOfferDeadline, "2026-11-13T06:04:00.000Z")
  assert.equal(second.overdue, true)
  w.configure()
  await w.run("poll", 370)
  w.configure(drain)
  const replaced = await w.report("poll", 420)
  const saved = readFileSync(w.file, "utf8")
  replay()
  assert.equal(readFileSync(w.file, "utf8"), saved)
  assert.equal(replaced.causes[1].firstOfferDeadline, null)
})

test("cause coverage cannot cross a disabled poll, account change or removal", async () => {
  const w = await causeWorld([issue(1, T(0))])
  await w.run("poll", 0)
  w.configure(DRAIN)
  w.issues = [issue(2, T(2))]
  await w.run("poll", 60)
  w.configure(tracked)
  w.api.changedIssues = async () => ({ notModified: true })
  const gap = await w.report("poll", 120)
  assert.equal(gap.sources.changes.coverage, "unknown")
  assert.deepEqual(gap.causes, [])
  delete w.api.changedIssues
  const reseed = await w.report("poll", 180)
  assert.deepEqual(reseed.causes.map(c => c.number), [2])
  assert.equal(reseed.causes[0].overdue, false)
  w.configure({ ...tracked, account: "other" })
  assert.equal((await w.report("status", 181)).freshness, "unknown")
  w.api.changedIssues = async () => ({ notModified: true })
  assert.deepEqual((await w.report("poll", 240)).causes, [])
})

// Both polls start from one baseline. The first publishes its events, then pauses before the cause save.
async function pausedCauseSave({ defer = false, competingAt = 120 } = {}) {
  const drain = { ...tracked, everySeconds: 120 }
  const w = await causeWorld([issue(1, T(0))], drain)
  await w.run("poll", 0)
  const stored = readDrainStates(w.paths.state)
  const listed = [issue(1, T(1)), issue(2, T(2))]
  if (defer) w.comments = async () => { throw new Error("offline") }
  const api = w.api.openIssues
  let original, states
  w.api.openIssues = async () => {
    w.api.openIssues = async () => { w.configure(DRAIN); return listed }
    original = await w.run("poll", 120)
    states = readDrainStates(w.paths.state)
    w.configure(drain)
    return [issue(1, T(0))]
  }
  const competing = await w.run("poll", competingAt)
  assert.equal(competing.wakes[0].id, original.wakes[0].id)
  assert.equal(ackWake({ paths: w.paths, repo: drain.repo, wake: competing.wakes[0].id, now: NOW + 121_000 }).changed, true)
  w.api.openIssues = api
  w.issues = listed
  w.comments = async () => []
  w.resume = () => drainReport(w.paths, [drain], states, NOW + 120_000, {
    stored, moved: new Set(), wakes: original.wakes, configured: () => readDrainConfig(w.paths.config),
    observations: new Map([[drain.repo, causeObservation({ full: true, issues: listed }, defer ? [{ number: 1 }] : [])]]),
  })
  return w
}

test("cause offer-only saves never supersede a winning observation one second earlier", async () => {
  const w = await pausedCauseSave({ defer: true, competingAt: 121 })
  assert.equal((await w.report("status", 121)).sources.changes.coverage, "unknown")
  w.resume()
  const state = await w.report("status", 122)
  assert.deepEqual(state.deferred, [1])
  assert.equal(state.causes[1].firstOfferDeadline, "2026-11-13T06:04:00.000Z")
  assert.equal(state.freshness, "stale")
  w.resume()
  assert.deepEqual(await w.report("status", 122), state)
})

// Pause only the optional save. Ordinary reads, wake construction, delivery and the saved generation are real.
async function captureCauseRead(w, at, items, full, pause, deferred = []) {
  const stored = readDrainStates(w.paths.state)
  const list = () => {
    if (pause) w.configure(DRAIN)
    return items
  }
  if (full) {
    delete w.api.changedIssues
    w.api.openIssues = async () => list()
  } else w.api.changedIssues = async () => ({ issues: list() })
  const { wakes } = await w.run("poll", at)
  const states = readDrainStates(w.paths.state)
  w.configure(tracked)
  for (const wake of wakes) assert.equal(ackWake({ paths: w.paths, repo: DRAIN.repo, wake: wake.id, now: NOW + at * 1000 }).changed, true)
  return ({ competingAt, offered = wakes } = {}) => drainReport(w.paths, [tracked], states, NOW + (competingAt ?? at) * 1000, {
    stored, moved: new Set(competingAt === undefined ? [] : [DRAIN.repo]), wakes: offered, configured: () => readDrainConfig(w.paths.config),
    observations: new Map([[DRAIN.repo, causeObservation({ full, issues: items }, deferred)]]),
  })
}

const callbackOrders = [[0, 2, 1], [0, 1, 2], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]

test("cause deferrals and first actual offers converge across competing saves and an unrelated delta", async () => {
  const run = async (order, filtered = false) => {
    const w = await causeWorld([issue(1, T(0))])
    await w.run("poll", 0)
    w.comments = async () => { throw new Error("offline") }
    w.api.get = w.comments
    const read = await captureCauseRead(w, 120, [issue(1, T(1)), issue(2, T(2))], true, Boolean(order), [{ number: 1 }])
    const next = await captureCauseRead(w, 180, [], false, Boolean(order))
    if (order) {
      const callbacks = [() => read(filtered ? { offered: [] } : {}), () => read({ competingAt: 121 }), next]
      for (const i of order) callbacks[i]()
    }
    return w.report("status", 181)
  }
  const serial = await run()
  assert.deepEqual(serial.deferred, [1])
  assert.equal(serial.causes[1].firstOfferDeadline, "2026-11-13T06:04:00.000Z")
  for (const order of callbackOrders) assert.deepEqual(await run(order), serial, order.join(","))
  const onlyCompetitor = await run([1, 2, 0], true)
  assert.equal(onlyCompetitor.causes[1].firstOfferDeadline, "2026-11-13T06:04:01.000Z")
})

test("cause deferrals from reads that lost to an ack join their pending generation only until a newer decision", async () => {
  const w = await causeWorld([issue(1, T(0))])
  await w.run("poll", 0)
  const winning = await captureCauseRead(w, 60, [issue(1, T(0)), issue(2, T(1))], true, true)
  const stored = readDrainStates(w.paths.state)
  const supplemental = observation => drainReport(w.paths, [tracked], stored, NOW + 61_000, {
    stored, moved: new Set([DRAIN.repo]), wakes: [], configured: () => readDrainConfig(w.paths.config),
    observations: new Map([[DRAIN.repo, observation]]),
  })
  const deferred = causeObservation({ full: false, issues: [issue(1, T(2))] }, [{ number: 1 }])
  supplemental({ cycle: "unchanged" })
  supplemental(deferred)
  winning()
  assert.deepEqual((await w.report("status", 70)).deferred, [1])
  await captureCauseRead(w, 120, [issue(1, T(3))], false, false)
  supplemental(deferred)
  assert.deepEqual((await w.report("status", 121)).deferred, [])
})

test("cause status hides obsolete deadlines as soon as the ordinary read advances, before another save", async () => {
  const w = await causeWorld()
  await w.run("poll", 0)
  await captureCauseRead(w, 60, [issue(1, T(1))], true, false)
  const close = await captureCauseRead(w, 120, [], true, true)
  const before = await w.report("status", 190)
  assert.equal(before.causes[0].overdue, null)
  assert.equal(before.sources.inventory.coverage, "unknown")
  close()
  assert.deepEqual((await w.report("status", 191)).causes, [])
})

async function lifecycleOrder(absence, order) {
  const w = await causeWorld()
  await w.run("poll", 0)
  const pause = Boolean(order)
  const close = { ...issue(1, "2026-11-13T06:01:45Z"), state: "closed" }
  const reopened = issue(1, "2026-11-13T06:01:55Z", "Reopened")
  const saves = [
    await captureCauseRead(w, 1, [issue(1, T(0))], true, pause),
    await captureCauseRead(w, 110, absence ? [] : [close], absence, pause),
    await captureCauseRead(w, 120, [reopened], true, pause),
  ]
  if (order) {
    for (const i of order) {
      saves[i]()
      if (i === 2 && order.indexOf(1) > order.indexOf(2)) {
        assert.notEqual((await w.report("status", 121)).freshness, "fresh", "a full inventory cannot bypass the missing close")
      }
    }
    saves[0]()
    saves[1]()
  }
  return w.report("status", 121)
}

for (const absence of [false, true]) test(`cause callbacks converge on serial behavior across ${absence ? "full absence" : "explicit close"} and reopening`, async () => {
  const serial = await lifecycleOrder(absence)
  assert.equal(serial.causes[0].firstObservedAt, "2026-11-13T06:02:00.000Z")
  assert.equal(serial.causes[0].firstOfferDeadline, "2026-11-13T06:04:00.000Z")
  for (const order of callbackOrders) {
    assert.deepEqual(await lifecycleOrder(absence, order), serial, order.join(","))
  }
})

test("cause rollback in a queued read cannot poison an earlier checkpoint or bypass the missing generation", async () => {
  const w = await causeWorld()
  await w.run("poll", 0)
  const first = await captureCauseRead(w, 120, [issue(1, T(1))], true, true)
  const rolledBack = await captureCauseRead(w, 110, [issue(2, T(2))], true, true)
  rolledBack()
  first()
  const status = await w.report("status", 180)
  assert.equal(status.sources.inventory.coverage, "unknown")
  assert.deepEqual(status.causes.map(c => c.number), [1])
  assert.equal(status.causes[0].overdue, null)
  const stored = readFileSync(w.file, "utf8")
  w.configure(DRAIN)
  await w.run("poll", 240)
  first()
  assert.equal(readFileSync(w.file, "utf8"), stored)
  w.configure(tracked)
  await captureCauseRead(w, 300, [issue(3, T(3))], true, false)
  rolledBack()
  const fresh = await w.report("status", 301)
  assert.equal(fresh.freshness, "fresh")
  assert.deepEqual(fresh.causes.map(c => c.number), [3])
})

test("cause tracking compacts retirement history without admitting stale reopens after compaction", async () => {
  const w = await causeWorld([issue(1, T(0))])
  await w.run("poll", 0)
  for (let i = 1; i <= 9; i++) {
    await captureCauseRead(w, i * 60, [{ ...issue(i, T(i)), state: "closed" }], false, false)
  }
  assert.ok(JSON.parse(readFileSync(w.file)).drains[DRAIN.repo].retired.length <= 4)
  await captureCauseRead(w, 600, [issue(1, T(5))], false, false)
  const delayed = await w.report("status", 601)
  assert.deepEqual(delayed.causes, [])
  assert.equal(delayed.sources.changes.coverage, "unknown")
  await captureCauseRead(w, 660, [issue(1, T(10))], true, false)
  assert.equal((await w.report("status", 660)).causes[0].number, 1)
})

test("cause tracking bounds a missing generation, rejects its late save and recovers only with a clean lifecycle", async () => {
  const w = await causeWorld()
  await w.run("poll", 0)
  await captureCauseRead(w, 60, [issue(1, T(0))], true, false)
  const missing = await captureCauseRead(w, 120, [], true, true)
  for (let at = 180; at <= 600; at += 60) {
    await captureCauseRead(w, at, [issue(1, "2026-11-13T06:02:50Z", "After gap")], true, false)
    const result = await w.report("status", at)
    assert.equal(result.sources.inventory.coverage, "unknown")
    assert.notEqual(result.freshness, "fresh")
    assert.ok(JSON.parse(readFileSync(w.file)).drains[DRAIN.repo].waiting.length <= 4)
  }
  const before = readFileSync(w.file, "utf8")
  missing()
  assert.equal(readFileSync(w.file, "utf8"), before)
  await captureCauseRead(w, 660, [], true, false)
  assert.equal((await w.report("status", 660)).freshness, "fresh")
  await captureCauseRead(w, 720, [issue(1, "2026-11-13T06:11:55Z", "New lifecycle")], true, false)
  const restored = await w.report("status", 720)
  assert.equal(restored.causes[0].firstOfferDeadline, "2026-11-13T06:14:00.000Z")
  w.configure(DRAIN)
  await w.run("poll", 780)
  w.configure(tracked)
  await w.run("poll", 840)
  const after = readFileSync(w.file, "utf8")
  missing()
  assert.equal(readFileSync(w.file, "utf8"), after)
})

for (const retry of [180, 240]) test(`cause offers delivered by a competing poll survive a retry at ${retry}s before the original save`, async () => {
  const w = await pausedCauseSave()
  w.issues = [issue(1, T(1)), issue(2, T(3))]
  assert.deepEqual((await w.run("poll", retry)).wakes, [])
  w.resume()
  const next = await w.report("poll", 360)
  assert.equal(next.freshness, "fresh")
  assert.equal(next.causes[1].updatedAt, T(3))
  assert.equal(next.causes[1].firstObservedAt, "2026-11-13T06:02:00.000Z")
  assert.equal(next.causes[1].firstOfferDeadline, "2026-11-13T06:04:00.000Z")
})

test("cause late observations recover an unsaved offer and deferral but never undo a newer decision", async () => {
  const w = await pausedCauseSave({ defer: true })
  await w.run("poll", 180)
  w.resume()
  const held = await w.report("status", 181)
  assert.deepEqual(held.deferred, [1])
  assert.equal(held.causes[1].firstOfferDeadline, "2026-11-13T06:04:00.000Z")
  w.issues = [issue(1, T(4))]
  await w.run("poll", 240)
  w.resume()
  const resolved = await w.report("status", 241)
  assert.deepEqual(resolved.deferred, [])
  assert.deepEqual(resolved.causes.map(c => c.number), [1])
  assert.equal(resolved.freshness, "fresh")
})

test("cause late observations without an intervening offer recover missing facts across a newer revision", async () => {
  const w = await causeWorld()
  await w.run("poll", 0)
  const stored = readDrainStates(w.paths.state)
  const listed = [issue(1, T(0)), issue(2, T(2))]
  w.api.openIssues = async () => { w.configure(DRAIN); return listed }
  const initial = await w.run("poll", 60)
  const states = readDrainStates(w.paths.state)
  ackWake({ paths: w.paths, repo: DRAIN.repo, wake: initial.wakes[0].id, now: NOW + 61_000 })
  w.configure(tracked)
  w.api.changedIssues = async () => ({ issues: [issue(1, T(3))] })
  await w.run("poll", 120)
  drainReport(w.paths, [tracked], states, NOW + 60_000, {
    stored, moved: new Set(), wakes: initial.wakes, configured: () => readDrainConfig(w.paths.config),
    observations: new Map([[DRAIN.repo, causeObservation({ full: false, issues: listed }, [])]]),
  })
  const saved = await w.report("status", 121)
  assert.deepEqual(saved.causes.map(c => [c.number, c.firstObservedAt, c.firstOfferDeadline]), [
    [1, "2026-11-13T06:01:00.000Z", "2026-11-13T06:03:00.000Z"],
    [2, "2026-11-13T06:01:00.000Z", "2026-11-13T06:03:00.000Z"],
  ])
  assert.equal(saved.causes[0].updatedAt, T(3))
})

test("cause facts from a late delta cannot undo a newer full inventory, even for an issue absent from both saved lists", async () => {
  const w = await causeWorld([issue(1, T(0))])
  await w.run("poll", 0)
  const stored = readDrainStates(w.paths.state)
  const listed = [{ ...issue(1, T(1)), state: "closed" }, issue(2, T(2))]
  w.api.changedIssues = async () => { w.configure(DRAIN); return { issues: listed } }
  const initial = await w.run("poll", 60)
  const states = readDrainStates(w.paths.state)
  w.configure(tracked)
  delete w.api.changedIssues
  w.issues = [issue(1, T(3), "Reopened")]
  const newer = await w.report("poll", 120)
  assert.equal(newer.sources.inventory.coverage, "unknown")
  drainReport(w.paths, [tracked], states, NOW + 60_000, {
    stored, moved: new Set(), wakes: initial.wakes, configured: () => readDrainConfig(w.paths.config),
    observations: new Map([[DRAIN.repo, causeObservation({ full: false, issues: listed }, [])]]),
  })
  const result = await w.report("status", 120)
  assert.deepEqual(result.causes.map(c => c.number), [1])
  assert.equal(result.causes[0].firstOfferDeadline, "2026-11-13T06:04:00.000Z")
  assert.equal(result.freshness, "fresh")
})

test("cause reads that yield to an ack cannot seed new members under the preceding poll's identity", async () => {
  const w = await causeWorld()
  await w.run("poll", 0)
  w.issues = [issue(1, T(0))]
  const original = await w.run("poll", 60)
  w.api.openIssues = async () => {
    ackWake({ paths: w.paths, repo: DRAIN.repo, wake: original.wakes[0].id, now: NOW + 121_000 })
    return [issue(1, T(0)), issue(2, T(1))]
  }
  const yielded = await w.report("poll", 120)
  assert.equal(yielded.freshness, "stale")
  assert.deepEqual(yielded.causes.map(c => c.number), [1])
})

test("cause deadlines and wake freshness never transfer a stale event across a confirmed closure", async () => {
  const w = await causeWorld([issue(1, T(0))])
  await w.run("poll", 0)
  w.api.changedIssues = async () => ({ issues: [{ ...issue(1, T(55)), state: "closed" }] })
  await w.run("poll", 60)
  w.api.changedIssues = async () => ({ issues: [issue(1, T(35), "Stale edit")] })
  const old = (await w.run("poll", 120)).wakes[0]
  delete w.api.changedIssues
  w.issues = [issue(1, T(56), "Stale edit")]
  const result = await w.run("poll", 180)
  assert.equal(result.wakes[0].id, old.id)
  assert.equal(result.causeState[DRAIN.repo].freshness, "fresh")
  assert.equal(result.wakes[0].causeState.freshness, "stale")
  assert.equal(result.causeState[DRAIN.repo].causes[0].firstOfferDeadline, null)
  assert.equal(ackWake({ paths: w.paths, repo: DRAIN.repo, wake: old.id, now: NOW + 181_000 }).changed, true)
  w.issues = [issue(1, T(57), "New request")]
  const current = await w.run("poll", 240)
  assert.equal(current.wakes[0].causeState.freshness, "fresh")
  assert.equal(current.causeState[DRAIN.repo].causes[0].firstOfferDeadline, "2026-11-13T06:06:00.000Z")
})

test("cause absence bars a delayed pre-absence edit but allows a true later reopen", async () => {
  const w = await causeWorld([issue(1, T(0))])
  await w.run("poll", 0)
  w.issues = []
  await w.run("poll", 60)
  w.api.changedIssues = async () => ({ issues: [issue(1, "2026-11-13T06:00:35Z", "Edited before absence")] })
  const stale = await w.report("poll", 120)
  assert.deepEqual(stale.causes, [])
  assert.equal(stale.sources.changes.coverage, "unknown")
  delete w.api.changedIssues
  w.issues = [issue(1, "2026-11-13T06:02:50Z", "Edited before absence")]
  const reopened = await w.report("poll", 180)
  assert.equal(reopened.causes[0].firstObservedAt, "2026-11-13T06:03:00.000Z")
  assert.equal(reopened.causes[0].firstOfferDeadline, null)
})

test("cause retirement stays current when another inventory confirms the absence", async () => {
  const w = await causeWorld([issue(1, T(0))])
  await w.run("poll", 0)
  w.issues = []
  await w.run("poll", 60)
  await w.run("poll", 120)
  w.api.changedIssues = async () => ({ issues: [issue(1, "2026-11-13T06:01:35Z", "Edited before the second absence")] })
  const delayed = await w.report("poll", 180)
  assert.deepEqual(delayed.causes, [])
  assert.equal(delayed.sources.changes.coverage, "unknown")
})

test("cause coverage rejects missing members on a full read, a delta and a rollback without replacing damaged data", async () => {
  const w = await causeWorld([issue(1, T(0))])
  await w.run("poll", 0)
  const first = readFileSync(w.file)
  const missing = JSON.parse(first)
  missing.drains[DRAIN.repo].causes = []
  writeFileSync(w.file, JSON.stringify(missing))
  assert.equal((await w.report("status", 1)).freshness, "unknown")
  writeFileSync(w.file, first)
  w.api.changedIssues = async () => ({ issues: [issue(2, T(1))] })
  await w.run("poll", 60)
  const second = readFileSync(w.file)
  for (const source of [second, first]) {
    const damaged = JSON.parse(source)
    damaged.drains[DRAIN.repo].causes.pop()
    const text = JSON.stringify(damaged)
    writeFileSync(w.file, text)
    const state = await w.report("status", 61)
    assert.equal(state.freshness, "unknown")
    assert.equal(state.sources.changes.coverage, "unknown")
    assert.equal((await w.run("poll", 120)).wakes[0].events[0].number, 2)
    assert.equal(readFileSync(w.file, "utf8"), text)
  }
})

test("cause retries use the original offer deadline even when a shorter delay is configured", async () => {
  const w = await causeWorld()
  await w.run("poll", 0)
  w.issues = [issue(1, T(0))]
  await w.run("poll", 60)
  w.configure({ ...tracked, causeOfferSeconds: 10 })
  const renewed = await w.report("poll", 90)
  assert.equal(renewed.causes[0].firstOfferDeadline, "2026-11-13T06:03:00.000Z")
})

test("cause deadlines from a removed repository cannot follow a newly configured drain", async () => {
  const w = await causeWorld()
  await w.run("poll", 0)
  w.issues = [issue(2, T(1))]
  const issued = await w.run("poll", 60)
  assert.equal(issued.wakes[0].events[0].number, 2)
  w.configure()
  await w.run("poll", 120)
  w.configure(tracked)
  assert.deepEqual((await w.report("status", 240)).causes, [])
  const readded = await w.report("poll", 300)
  assert.equal(readded.causes[0].firstOfferDeadline, null)
  assert.equal(readded.causes[0].firstObservedAt, "2026-11-13T06:05:00.000Z")
})

test("cause coverage stays unknown if a runner that does not stamp polls moved the ordinary cursor", async () => {
  const w = await causeWorld([issue(1, T(0))])
  await w.run("poll", 0)
  const state = w.state()
  state.cursor = T(9)
  state.lastPollAt = state.lastOkAt = "2026-11-13T06:02:00.000Z"
  writeFileSync(w.paths.state, JSON.stringify({ [DRAIN.repo]: state }))
  w.api.changedIssues = async () => ({ notModified: true })
  const unseen = await w.report("poll", 180)
  assert.equal(unseen.sources.changes.coverage, "unknown")
  assert.equal(unseen.lastCompleteAt, null)
})

test("cause offers before a seed stay provisional until a full read confirms the issue is open", async () => {
  const w = await causeWorld([], DRAIN)
  await w.run("poll", 0)
  w.configure(tracked)
  w.api.changedIssues = async () => ({ issues: [issue(2, T(3)), issue(3, T(4))] })
  const out = await w.run("poll", 60)
  assert.deepEqual(out.causeState[DRAIN.repo].causes, [])
  ackWake({ paths: w.paths, repo: DRAIN.repo, wake: out.wakes[0].id, now: NOW + 61_000 })
  w.issues = [issue(2, T(3))]
  const seeded = await w.report("poll", 3600)
  assert.deepEqual(seeded.causes.map(c => c.number), [2])
  assert.equal(seeded.causes[0].firstObservedAt, "2026-11-13T06:01:00.000Z")
  assert.equal(seeded.causes[0].firstOfferDeadline, "2026-11-13T06:03:00.000Z")
  assert.equal(seeded.causes[0].overdue, true)
})

for (const cycle of ["unchanged", "held"]) test(`cause tracking keeps an ordinary wake offered on an unseeded ${cycle} cycle after delivery`, async () => {
  const w = await causeWorld([], DRAIN)
  await w.run("poll", 0)
  w.issues = [issue(1, T(1)), issue(2, T(1))]
  const original = await w.run("poll", 60)
  w.configure({ ...tracked, ...(cycle === "held" ? { everySeconds: 180 } : {}) })
  w.api.changedIssues = async () => ({ notModified: true })
  const pending = await w.run("poll", 120)
  const state = pending.causeState[DRAIN.repo]
  assert.equal(state.cycle, cycle)
  assert.equal(state.sources.inventory.coverage, "unknown")
  assert.deepEqual(state.causes, [])
  assert.equal(pending.wakes[0].id, original.wakes[0].id)
  const saved = readFileSync(w.file, "utf8")
  assert.equal(JSON.parse((await cli(pending.wakes[0].done.slice(2), { now: () => NOW + 121_000 })).out).changed, true)
  assert.equal(readFileSync(w.file, "utf8"), saved)
  w.api.changedIssues = async () => ({ issues: [{ ...issue(2, T(2)), state: "closed" }] })
  await w.run("poll", 300)
  w.issues = [issue(1, T(1)), issue(2, T(3))]
  const seeded = await w.run("poll", 3660)
  assert.deepEqual(seeded.wakes, [])
  const [continuing, reopened] = seeded.causeState[DRAIN.repo].causes
  assert.equal(continuing.firstOfferDeadline, "2026-11-13T06:04:00.000Z")
  assert.equal(continuing.overdue, true)
  assert.equal(reopened.firstOfferDeadline, null)
  assert.equal(reopened.overdue, false)
})

test("cause offers that predate a seed keep the same deadline when the competing writer arrives last", async () => {
  const w = await causeWorld([], DRAIN)
  await w.run("poll", 0)
  w.issues = [issue(1, T(1)), issue(2, T(1))]
  await w.run("poll", 60)
  w.configure(tracked)
  const stored = readDrainStates(w.paths.state)
  w.api.changedIssues = async () => { w.configure(DRAIN); return { notModified: true } }
  const { wakes } = await w.run("poll", 120)
  const states = readDrainStates(w.paths.state)
  w.configure(tracked)
  const receipt = (competing, offered) => drainReport(w.paths, [tracked], states, NOW + (competing ? 121_000 : 120_000), {
    stored, moved: new Set(competing ? [DRAIN.repo] : []), wakes: offered, configured: () => readDrainConfig(w.paths.config),
    observations: new Map([[DRAIN.repo, { cycle: "unchanged" }]]),
  })
  receipt(false, [])
  assert.equal(ackWake({ paths: w.paths, repo: DRAIN.repo, wake: wakes[0].id, now: NOW + 122_000 }).changed, true)
  await captureCauseRead(w, 180, [{ ...issue(2, T(2)), state: "closed" }], false, false)
  await captureCauseRead(w, 360, [issue(1, T(1)), issue(2, T(3))], true, false)
  receipt(true, wakes)
  const status = await w.report("status", 361)
  assert.equal(status.causes[0].firstOfferDeadline, "2026-11-13T06:04:01.000Z")
  assert.equal(status.causes[1].firstOfferDeadline, null)
})

test("cause tracking distinguishes a proven new lifecycle from an issue that could span a discarded generation", async () => {
  const w = await causeWorld([issue(1, T(0)), issue(2, T(0))])
  await w.run("poll", 0)
  const lost = await captureCauseRead(w, 60, [], false, true)
  await captureCauseRead(w, 120, [{ ...issue(1, T(2)), state: "closed" }], false, false)
  const reopened = issue(1, T(3), "Reopened")
  await captureCauseRead(w, 180, [reopened], false, false)
  const both = [reopened, issue(2, T(0))]
  for (const time of [240, 300, 360]) await captureCauseRead(w, time, both, true, false)
  const status = await w.run("status", 361)
  const afterGap = status.causeState[DRAIN.repo]
  assert.equal(afterGap.sources.inventory.coverage, "unknown")
  const certain = afterGap.causes.find(c => c.number === 1)
  assert.equal(certain.firstObservedAt, "2026-11-13T06:03:00.000Z")
  assert.equal(certain.firstOfferDeadline, "2026-11-13T06:05:00.000Z")
  assert.equal(certain.overdue, true)
  assert.equal(afterGap.causes.find(c => c.number === 2).overdue, null)
  assert.match(status.status.join("\n"), /1 overdue, .*deadlines unknown/u)
  lost()
  await captureCauseRead(w, 420, [reopened], true, false)
  const recovered = await w.report("status", 421)
  assert.equal(recovered.freshness, "fresh")
  assert.deepEqual(recovered.causes, [certain])
})

test("cause issue coverage requires a decision in this poll even if it shares a timestamp with the preceding poll", async () => {
  const w = await causeWorld([issue(1, T(0)), issue(2, T(0))])
  await w.run("poll", 0)
  w.api.changedIssues = async () => ({ issues: [issue(1, T(1))] })
  const result = await w.report("poll", 0)
  assert.equal(result.sources["issue:1"].coverage, "complete")
  assert.equal(result.sources["issue:2"].coverage, "unknown")
})

test("cause tracking shows the first sighting age through two deferrals and a later complete seed", async () => {
  const w = await causeWorld([issue(1, T(0))], DRAIN)
  await w.run("poll", 0)
  w.configure(tracked)
  w.issues = [issue(1, T(1))]
  w.comments = async () => { throw new Error("offline") }
  for (const time of [60, 120]) {
    const result = await w.report("poll", time)
    assert.deepEqual(result.causes, [])
    assert.deepEqual(result.deferred, [1])
    assert.deepEqual(result.sources["issue:1"], { coverage: "unknown", ageSeconds: time - 60, observedAgeSeconds: time - 60 })
  }
  const status = await w.report("status", 150)
  assert.equal(status.sources["issue:1"].ageSeconds, 90)
  w.comments = async () => []
  const confirmed = await w.report("poll", 180)
  assert.equal(confirmed.causes[0].firstObservedAt, "2026-11-13T06:01:00.000Z")
  assert.deepEqual(confirmed.sources["issue:1"], { coverage: "complete", ageSeconds: 0, observedAgeSeconds: 120 })
})

test("cause retirement rejects an old reopen or equal conflicting revision and allows a later reopen", async () => {
  const w = await causeWorld([issue(1, T(5))])
  await w.run("poll", 0)
  const revision = (minute, state, seconds) => {
    w.api.changedIssues = async () => ({ issues: [{ ...issue(1, T(minute)), state }] })
    return w.report("poll", seconds)
  }
  assert.deepEqual((await revision(55, "closed", 60)).causes, [])
  const old = await revision(35, "open", 120)
  assert.deepEqual(old.causes, [])
  assert.equal(old.sources.changes.coverage, "unknown")
  assert.deepEqual((await revision(55, "open", 180)).causes, [])
  const reopened = await revision(56, "open", 240)
  assert.equal(reopened.causes[0].number, 1)
  const conflict = await revision(56, "closed", 300)
  assert.equal(conflict.sources.changes.coverage, "unknown")
  assert.deepEqual(conflict.causes, reopened.causes)
})

test("cause tracking refuses damaged timelines or duplicate identities without overwriting the evidence", async () => {
  const w = await causeWorld([issue(1, T(0))])
  await w.run("poll", 0)
  const good = readFileSync(w.file)
  for (const breakEntry of [
    entry => entry.causes.push(entry.causes[0]),
    entry => { entry.deferred = [1, 1] },
    entry => { entry.causes[0].firstObservedAt = "2099-12-31T00:00:00.000Z" },
    entry => { entry.lastCompleteAt = null },
    entry => { entry.gap = true },
    entry => { entry.cycle = "delta"; entry.evaluatedAt = "2026-11-13T06:00:10.000Z" },
    entry => { entry.cycle = "unsupported" },
    entry => { entry.causes[0].firstOfferDeadline = T(3) },
    entry => { entry.lastCheckedAt = T(1) },
  ]) {
    const data = JSON.parse(good)
    breakEntry(data.drains[DRAIN.repo])
    const text = JSON.stringify(data)
    writeFileSync(w.file, text)
    assert.equal((await w.report("status", 60)).freshness, "unknown")
    w.issues = [issue(2, T(1))]
    const polled = await w.run("poll", 120)
    assert.equal(polled.wakes[0].events[0].number, 2)
    assert.equal(readFileSync(w.file, "utf8"), text)
  }
})

test("cause tracking keeps a deferral even with a duplicate sibling in the listing", async () => {
  const w = await causeWorld([issue(1, T(0))])
  await w.run("poll", 0)
  w.issues = [issue(1, T(1)), issue(2, T(2)), issue(2, T(2))]
  w.comments = async () => { throw new Error("offline") }
  const result = await w.run("poll", 60)
  assert.match(result.errors[0].error, /#1/u)
  assert.deepEqual(result.causeState[DRAIN.repo].deferred, [1])
  assert.equal(result.causeState[DRAIN.repo].sources.changes.coverage, "unknown")
})

test("cause state keeps a newer inventory when an older poll returns last, and ignores a callback after opt-out", async () => {
  const w = await causeWorld([issue(1, T(0))])
  await w.run("poll", 0)
  const poll = (seconds, openIssues) => pollDrains({ paths: w.paths, connect: async () => ({ login: "maintainer", claimRefs: noClaims, openIssues }), now: NOW + seconds * 1000, ackCommand: [] })
  const old = await poll(60, async () => {
    await poll(120, async () => [issue(2, T(1))])
    return []
  })
  const current = await w.report("status", 120)
  assert.deepEqual(current.causes.map(c => c.number), [2])
  assert.equal(current.evaluatedAt, "2026-11-13T06:02:00.000Z")
  assert.equal(old.causeState[old.wakes[0].repo].causes[0].number, 2)
  await poll(130, async () => {
    await poll(130, async () => [issue(3, T(2))])
    return []
  })
  assert.deepEqual((await w.report("status", 130)).causes.map(c => c.number), [3])
  const saved = readFileSync(w.file, "utf8")
  await poll(90, async () => [])
  assert.equal(readFileSync(w.file, "utf8"), saved, "a clock rollback cannot erase later observations")
  await poll(180, async () => { w.configure(DRAIN); return [] })
  assert.equal(readFileSync(w.file, "utf8"), saved)
})

test("poll, ack and status run end to end through the command line, with the state and config passed as flags", async () => {
  const dir = await mkTempRoot("desk-drains-")
  const config = path.join(dir, "config.json")
  const state = path.join(dir, "state.json")
  writeFileSync(config, JSON.stringify({ drains: [DRAIN] }))
  let updated = "2026-11-13T01:00:00Z"
  const connect = async () => ({ login: "x", claimRefs: noClaims, openIssues: async () => [issue(1, updated, "T", updated)], comments: async () => [], issueEvents: async () => [] })
  const flags = ["--config", config, "--state", state]
  const first = await cli(["poll", ...flags], { connect, now: () => NOW })
  assert.equal(first.code, 0)
  assert.deepEqual(JSON.parse(first.out).wakes, [])
  updated = "2026-11-13T02:00:00Z"
  const second = JSON.parse((await cli(["poll", ...flags], { connect, now: () => NOW })).out)
  assert.equal(second.wakes.length, 1)
  assert.equal(second.wakes[0].message, ordinaryWake("#1 T (title or body edited)"))
  assert.equal(second.wakes[0].replaces, "New or changed issues in acme/widgets:")
  assert.ok(second.wakes[0].message.startsWith(second.wakes[0].replaces), "every message starts with the prefix it replaces")
  assert.deepEqual(second.wakes[0].done.slice(0, 2), [process.execPath, SCRIPT])
  assert.deepEqual(second.wakes[0].done.slice(-2), ["--state", state])
  const unflagged = JSON.parse((await cli(["poll", "--config", config], { connect, now: () => NOW })).out)
  assert.equal(unflagged.wakes.length, 0)
  const failed = await cli([...second.wakes[0].done.slice(2), "--error", "no answer"], { now: () => NOW })
  assert.equal(JSON.parse(failed.out).changed, true)
  assert.equal(readDrainStates(state)[DRAIN.repo].lastError, "the wake was not delivered: no answer")
  assert.equal(readDrainStates(state)[DRAIN.repo].pending.length, 1)
  const status = JSON.parse((await cli(["status", ...flags], { now: () => NOW })).out)
  assert.match(status.status[0], /^desk \S+ \(.*drains\.js\)$/u)
  assert.match(status.status[1], /last ok poll \S+ \(lag [^)]+\), polled .*1 waiting \(oldest [^)]+\), last wake never, last error: the wake was not delivered: no answer$/u)
  const delivered = await cli(second.wakes[0].done.slice(2), { now: () => NOW })
  assert.equal(JSON.parse(delivered.out).changed, true)
  assert.deepEqual(readDrainStates(state)[DRAIN.repo].pending, [])
})

for (const drain of [DRAIN, tracked]) {
  test(`a refused wake uses the poll's config ${drain.causeOfferSeconds ? "instead of another session's default" : "without a default"}`, async () => {
    const w = await causeWorld([], drain)
    const env = { ...process.env, XDG_STATE_HOME: path.dirname(w.paths.config) }
    const defaults = drainPaths({ env })
    mkdirSync(path.dirname(defaults.config), { recursive: true })
    if (drain.causeOfferSeconds) writeFileSync(defaults.config, JSON.stringify({ drains: [{ ...drain, session: "other" }] }))
    const flags = ["--config", path.relative(process.cwd(), w.paths.config), "--state", w.paths.state]
    const poll = async () => JSON.parse((await cli(["poll", ...flags], { connect: w.connect, env, now: () => NOW })).out)
    await poll()
    w.issues.push(issue(1, T(1)))
    const { wakes: [wake] } = await poll()
    const causes = drain.causeOfferSeconds && readFileSync(w.file, "utf8")
    const [node, ...args] = wake.done
    const run = (...extra) => spawnSync(node, [...args, ...extra], { cwd: env.XDG_STATE_HOME, env, encoding: "utf8", timeout: 10_000 })
    const refused = run("--error", "history_preserved")
    assert.equal(refused.status, 0, refused.stderr)
    assert.equal(JSON.parse(refused.stdout).changed, true)
    matches(w.state().unresumable, { session: drain.session, count: 1 })
    assert.deepEqual(w.state().pending, wake.events)
    const delivered = run()
    assert.equal(delivered.status, 0, delivered.stderr)
    assert.deepEqual(w.state().pending, [])
    assert.equal(w.state().unresumable, undefined)
    if (causes) assert.equal(readFileSync(w.file, "utf8"), causes)
  })
}

test("a missing or retargeted drain leaves the wake and cause records intact for a valid retry", async () => {
  const w = await causeWorld()
  await w.run("poll", 0)
  w.issues.push(issue(1, T(1)))
  const { wakes: [wake] } = await w.run("poll", 10)
  const ack = (...args) => cli([...wake.done.slice(2), ...args])
  const snapshot = () => [w.paths.state, w.file].map(file => readFileSync(file, "utf8"))
  const before = snapshot()
  for (const drains of [[], [{ ...tracked, session: "replacement" }]]) {
    w.configure(...drains)
    for (const args of [["--error", "history_preserved"], []]) {
      const result = await ack(...args)
      assert.equal(result.code, 1)
      assert.match(result.err, /acme\/widgets.*Fix: .*--config/u)
      assert.deepEqual(snapshot(), before)
    }
  }
  w.configure(tracked)
  assert.equal((await ack("--error", "history_preserved")).code, 0)
  matches(w.state().unresumable, { session: DRAIN.session, count: 1 })
  assert.deepEqual(w.state().pending, wake.events)
})

test("a legacy refusal naming only custom state cannot count against the default session", async () => {
  const w = await causeWorld()
  const env = { XDG_STATE_HOME: path.dirname(w.paths.state) }
  const defaults = drainPaths({ env })
  mkdirSync(path.dirname(defaults.config), { recursive: true })
  writeFileSync(defaults.config, JSON.stringify({ drains: [{ ...tracked, session: "other" }] }))
  await w.run("poll", 0)
  w.issues.push(issue(1, T(1)))
  const { wakes: [wake] } = await w.run("poll", 10)
  const legacy = (...args) => cli(["ack", "--repo", DRAIN.repo, "--wake", wake.id, "--state", w.paths.state, ...args], { env })
  const before = readFileSync(w.paths.state, "utf8")
  const causes = readFileSync(w.file, "utf8")
  const refused = await legacy("--error", "history_preserved")
  assert.equal(refused.code, 1)
  assert.match(refused.err, /acme\/widgets.*Fix: .*--config/u)
  assert.equal(readFileSync(w.paths.state, "utf8"), before)
  assert.equal((await legacy("--config", w.paths.config, "--error", "history_preserved")).code, 0)
  matches(w.state().unresumable, { session: DRAIN.session, count: 1 })
  const busy = JSON.parse((await legacy("--error", "busy")).out)
  matches(busy, { changed: true, recovery: { changed: false } })
  assert.deepEqual(w.state().pending, wake.events)
  assert.equal(JSON.parse((await legacy()).out).changed, true)
  assert.deepEqual(w.state().pending, [])
  assert.equal(readFileSync(w.file, "utf8"), causes)
})

test("an explicit legacy --state remains ambiguous when it matches the acknowledging home's default", async () => {
  const w = await world([], { drain: tracked })
  const origin = { XDG_STATE_HOME: path.dirname(w.paths.config) }
  const other = { XDG_STATE_HOME: path.join(origin.XDG_STATE_HOME, "other") }
  const { config, state } = drainPaths({ env: other })
  mkdirSync(path.dirname(config), { recursive: true })
  writeFileSync(config, JSON.stringify({ drains: [{ ...tracked, session: "other" }] }))
  const poll = () => cli(["poll", "--config", w.paths.config, "--state", state], { env: origin, connect: w.connect })
  await poll()
  w.issues.push(issue(1, T(1)))
  const { wakes: [wake] } = JSON.parse((await poll()).out)
  const snapshot = () => [state, `${state}.causes.json`].map(file => readFileSync(file, "utf8"))
  const before = snapshot()
  for (const env of [origin, other]) {
    const refusal = await cli(["ack", "--repo", wake.repo, "--wake", wake.id, "--state", state, "--error", "history_preserved"], { env })
    assert.equal(refusal.code, 1)
    assert.match(refusal.err, /Fix: .*--config/u)
    assert.deepEqual(snapshot(), before)
  }
  assert.equal((await cli([...wake.done.slice(2), "--error", "history_preserved"], { env: other })).code, 0)
  matches(readDrainStates(state)[wake.repo].unresumable, { session: DRAIN.session, count: 1 })
})

test("a legacy refusal still works for default files and can retry after the config is restored", async () => {
  const w = await world([])
  const env = { XDG_STATE_HOME: path.dirname(w.paths.state) }
  const paths = drainPaths({ env })
  mkdirSync(path.dirname(paths.config), { recursive: true })
  const restore = () => writeFileSync(paths.config, JSON.stringify({ drains: [DRAIN] }))
  restore()
  const poll = () => cli(["poll"], { env, connect: w.connect })
  await poll()
  w.issues.push(issue(1, T(1)))
  const { wakes: [wake] } = JSON.parse((await poll()).out)
  const refuse = () => cli(["ack", "--repo", DRAIN.repo, "--wake", wake.id, "--error", "history_preserved"], { env })
  writeFileSync(paths.config, '{"drains":[]}')
  const before = readFileSync(paths.state, "utf8")
  assert.match((await refuse()).err, /acme\/widgets.*Fix: .*--config/u)
  assert.equal(readFileSync(paths.state, "utf8"), before)
  restore()
  assert.equal((await refuse()).code, 0)
  matches(readDrainStates(paths.state)[DRAIN.repo].unresumable, { session: DRAIN.session, count: 1 })
})

test("a config-only poll binds its own state even if another home has the same wake", async () => {
  const w = await causeWorld()
  const homes = ["a", "b"].map(name => ({ XDG_STATE_HOME: path.join(path.dirname(w.paths.config), name) }))
  const poll = env => cli(["poll", "--config", w.paths.config], { env, connect: w.connect, now: () => NOW })
  for (const env of homes) await poll(env)
  w.issues.push(issue(1, T(1)))
  const [a, b] = await Promise.all(homes.map(async env => JSON.parse((await poll(env)).out).wakes[0]))
  assert.equal(a.id, b.id)
  const states = homes.map(env => drainPaths({ env }).state)
  const waiting = () => states.map(file => readDrainStates(file)[DRAIN.repo].pending.length)
  const causes = () => states.map(file => readFileSync(`${file}.causes.json`, "utf8"))
  const before = causes()
  assert.deepEqual(waiting(), [1, 1])
  assert.equal((await cli(a.done.slice(2), { env: homes[1] })).code, 0)
  assert.deepEqual(waiting(), [0, 1])
  assert.deepEqual(causes(), before)
})

for (const session of ["--help", "--json"]) {
  test(`the emitted command treats session ${session} as an id`, async () => {
    const w = await causeWorld([], { ...DRAIN, session })
    await w.run("poll", 0)
    w.issues.push(issue(1, T(1)))
    const { wakes: [wake] } = await w.run("poll", 10)
    const result = await cli([...wake.done.slice(2), "--error", "history_preserved"])
    assert.equal(result.code, 0, result.err)
    matches(w.state().unresumable, { session, count: 1 })
    assert.deepEqual(w.state().pending, wake.events)
  })
}

test("the command line says what is wrong: usage and a bad config", async () => {
  const dir = await mkTempRoot("desk-drains-")
  const config = path.join(dir, "config.json")
  const state = path.join(dir, "state.json")
  assert.equal((await cli(["--help"])).code, 0)
  assert.match((await cli(["--help"])).out, /poll +List each configured repository's open issues/u)
  const usage = await cli(["poll", "--bogus", "x"])
  assert.equal(usage.code, 2)
  assert.match(usage.err, /^drains: poll: .*--bogus.*Fix: /u)
  const nowhere = await cli(["nope"])
  assert.equal(nowhere.code, 2)
  assert.match(nowhere.err, /^drains: .*nope/u)
  assert.match((await cli(["ack", "--repo", "a/b"])).err, /--wake/u)
  for (const incomplete of [["--config", config], ["--state", state]]) {
    const reply = await cli(["ack", "--repo", "a/b", "--wake", "pickup-unknown", ...incomplete])
    assert.deepEqual(JSON.parse(reply.out), { ok: false, changed: false, reason: "unverified" })
  }
  for (const bad of [["why"], ["why", "a/b"], ["why", "a#1"], ["why", "a/b#x"]]) assert.match((await cli(bad)).err, /why: .*owner\/name#123/u, bad.join(" "))
  writeFileSync(config, "{")
  const bad = await cli(["poll", "--config", config, "--state", state])
  assert.equal(bad.code, 1)
  assert.match(bad.err, /^desk: drains config: .* is not valid JSON/u)
})

test("the Desk in use is named by its version, and by the release commit when the launcher's own copy runs", async () => {
  const dir = await mkTempRoot("desk-drains-")
  mkdirSync(path.join(dir, "mcp", "scripts"), { recursive: true })
  const script = path.join(dir, "mcp", "scripts", "drains.js")
  assert.deepEqual(deskInUse({ script, env: {} }), { version: "unknown", release: null, script, line: `desk unknown (${script})` })
  writeFileSync(path.join(dir, "plugin.json"), JSON.stringify({ name: "desk" }))
  assert.equal(deskInUse({ script, env: {} }).version, "unknown")
  writeFileSync(path.join(dir, "plugin.json"), JSON.stringify({ version: "3.2.122" }))
  const sha = "0123456789abcdef0123456789abcdef01234567"
  assert.deepEqual(deskInUse({ script, env: { DESK_DRAINS_RELEASE: sha } }), { version: "3.2.122", release: sha, script, line: "desk 3.2.122 (ourostack/desk@release 01234567, the launcher's own copy)" })
  assert.equal(deskInUse({ script, env: { DESK_DRAINS_RELEASE: "" } }).release, null)
  // Without an env argument it reads the process environment.
  assert.equal(deskInUse({ script }).release, process.env.DESK_DRAINS_RELEASE || null)
})

test("the script runs as a program and prints the poll's JSON", async () => {
  const dir = await mkTempRoot("desk-drains-")
  const home = path.join(dir, "state")
  const run = spawnSync(process.execPath, [SCRIPT, "status"], { encoding: "utf8", env: { ...process.env, HOME: dir, XDG_STATE_HOME: home } })
  assert.equal(run.status, 0, run.stderr)
  const printed = JSON.parse(run.stdout)
  assert.deepEqual(printed.status, [`desk ${printed.desk.version} (${SCRIPT})`])
  assert.match(printed.desk.version, /^\d+\.\d+\.\d+$/u)
  assert.equal(printed.desk.release, null)
  assert.equal(printed.desk.script, SCRIPT)
  assert.equal(printed.launcher.path, path.join(home, "ouroboros-skills", "desk", "drains", "run.mjs"))
  assert.equal(printed.launcher.sha256, sha256Of(LAUNCHER))
  assert.equal(sha256Of(printed.launcher.path), sha256Of(LAUNCHER))
})

const LAUNCHER = fileURLToPath(new URL("../../../../../plugins/desk/mcp/scripts/drains-launcher.mjs", import.meta.url))
const sha256Of = (file) => createHash("sha256").update(readFileSync(file)).digest("hex")

test("the launcher is installed at the stable path, kept identical to the shipped source and restored when it drifts", async () => {
  const dir = await mkTempRoot("desk-drains-")
  const env = { XDG_STATE_HOME: dir }
  const first = installLauncher({ env })
  assert.equal(first.path, path.join(dir, "ouroboros-skills", "desk", "drains", "run.mjs"))
  assert.equal(first.changed, true)
  assert.equal(first.sha256, sha256Of(LAUNCHER))
  assert.equal(sha256Of(first.path), first.sha256)
  assert.equal(installLauncher({ env }).changed, false)
  writeFileSync(first.path, "// edited by hand\n")
  assert.equal(installLauncher({ env }).changed, true)
  assert.equal(sha256Of(first.path), first.sha256)
  const other = path.join(dir, "other-launcher.mjs")
  writeFileSync(other, "// a newer launcher\n")
  const updated = installLauncher({ env, source: other })
  assert.equal(updated.sha256, sha256Of(other))
  assert.equal(sha256Of(first.path), sha256Of(other))
  assert.equal(installLauncher({ env: {}, homeDir: dir, source: other }).path, path.join(dir, ".local", "state", "ouroboros-skills", "desk", "drains", "run.mjs"))
  assert.equal(installLauncher().sha256, first.sha256)
})

test("a launcher that cannot be refreshed never stops a command, and the output says why", async () => {
  const dir = await mkTempRoot("desk-drains-")
  writeFileSync(path.join(dir, "blocker"), "x")
  const out = []
  const io = { stdout: { write: (text) => out.push(text) }, stderr: { write: () => {} } }
  const config = path.join(dir, "config.json")
  const state = path.join(dir, "state.json")
  writeFileSync(config, JSON.stringify({ drains: [] }))
  const code = await runDrainsCli({ argv: ["status", "--config", config, "--state", state], script: SCRIPT, io, env: { XDG_STATE_HOME: path.join(dir, "blocker") }, now: () => NOW })
  assert.equal(code, 0)
  const printed = JSON.parse(out.join(""))
  assert.equal(printed.status.length, 3)
  assert.match(printed.status[0], /./u)
  assert.ok(printed.status.slice(1).every((line) => /unreadable, so (sizes cannot be called verified|Desk cannot say there are no unmerged saves)/u.test(line)), printed.status.join("\n"))
  assert.deepEqual(printed.launcher, { error: "ENOTDIR" })
})

const ARCHIVED = "Failed to send message: invalid argument: This workspace is archived. Restore it before continuing."
const setup = { model: "verified", context_tier: "long_context", reasoning_effort: "high" }
const startSuccessor = (args, options) => launchSuccessor(args, { readSetup: () => setup, ...options })

function replied(sessionId, model = setup.model, home = process.env.COPILOT_HOME) {
  const dir = path.join(home, "session-state", sessionId)
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, "events.jsonl"), [
    { type: "session.start", data: { sessionId, contextTier: "long_context" } },
    { type: "session.usage_record", data: { usage: { model, reasoningEffort: "high" } } },
    { type: "assistant.message", data: { model } },
  ].map(e => JSON.stringify(e)).join("\n") + "\n")
  return { ok: true, session: sessionId, expected: setup }
}

test("Shepherd's list holds, even ones that say archived, leave the drain's session in place and start no successor", async () => {
  for (const hold of [
    "held: issue-list-incomplete: the plain list did not confirm the exact local, unarchived drain",
    "held: issue-list-archive: a live entry is also marked archived",
  ]) {
    const w = await world([issue(1, "2026-11-13T01:00:00Z")])
    await w.poll()
    w.issues.push(issue(2, "2026-11-13T03:00:00Z", "New thing"))
    w.refuse = hold
    await w.poll()
    assert.equal(w.state().pending.length, 1, hold)
    assert.equal(w.state().targetGone, undefined, hold)
  }
})

test("a drain whose session is archived starts a successor and sends its wakes there, keeping the waiting events", async () => {
  const w = await world([issue(1, "2026-11-13T01:00:00Z")])
  await w.poll()
  w.issues.push(issue(2, "2026-11-13T03:00:00Z", "New thing"))
  w.refuse = ARCHIVED
  await w.poll()
  assert.equal(w.state().pending.length, 1)
  assert.match(w.state().targetGone.error, /archived/u)
  const started = []
  const result = recoverDrainTarget({ paths: w.paths, repo: DRAIN.repo, now: NOW, start: (input) => { started.push(input); return replied("11111111-2222-3333-4444-555555555555") } })
  assert.equal(result.changed, true)
  assert.deepEqual(started, [{ repo: DRAIN.repo, predecessor: DRAIN.session, account: "maintainer", key: `desk drain ${DRAIN.repo} ${DRAIN.session} ${new Date(NOW).toISOString()}` }])
  assert.equal(w.state().targetGone, undefined)
  const out = await w.poll()
  assert.equal(out.wakes[0].session, "11111111-2222-3333-4444-555555555555")
  assert.match(out.status.find((line) => line.startsWith("issue drain")), /-> 11111111 \(succeeds 58fbd57e\)/u)
  assert.equal(w.state().pending.length, 0)
  assert.equal(JSON.parse(readFileSync(w.paths.config, "utf8")).drains[0].session, DRAIN.session)
})

test("a start that failed is carried on at every poll under one key, and under a new one after thirty minutes, and shows in the status", async () => {
  const w = await archivedDrain()
  const keys = []
  const fail = ({ key }) => { keys.push(key); return { ok: false, error: "the app is not running" } }
  for (const minute of [0, 1, 29, 30, 31]) assert.equal(w.recover(fail, { now: NOW + minute * MINUTE }).ok, false)
  assert.deepEqual(keys.map((key) => keys.indexOf(key)), [0, 0, 0, 3, 3])
  const out = await pollDrains({ paths: w.paths, connect: w.connect, now: NOW + 32 * MINUTE, ackCommand: [], recover: () => {} })
  assert.match(out.status.find((line) => line.startsWith("issue drain")), /archived or gone, starting a successor: starting its successor failed: the app is not running/u)
  w.recover(() => replied("22222222-2222-3333-4444-555555555555"), { now: NOW + 33 * MINUTE })
  assert.equal(w.state().successor.to, "22222222-2222-3333-4444-555555555555")
  assert.equal(w.state().recoverAt, undefined)
})

test("two processes that start the successor at once use one key, and what is written meanwhile is kept", async () => {
  const w = await archivedDrain()
  const keys = []
  w.recover(({ key }) => {
    keys.push(key)
    w.recover((again) => { keys.push(again.key); return { ok: false, error: "no" } }, { now: NOW + 1000 })
    w.save({ openCount: 7 })
    return { ok: false, error: "no" }
  })
  assert.equal(keys.length, 2)
  assert.equal(keys[0], keys[1])
  matches(w.state(), { openCount: 7, targetGone: { error: /no$/u } })
})

test("a start another process finished meanwhile is left as that process recorded it", async () => {
  const w = await archivedDrain()
  const session = "13131313-2222-3333-4444-555555555555"
  const result = w.recover(() => {
    assert.equal(w.recover(() => replied(session)).changed, true)
    return { ok: false, error: "the app did not answer in time" }
  })
  assert.match(result.reason, /another process finished this start/u)
  matches(w.state(), { successor: { to: session } })
  assert.equal(w.state().targetGone, undefined)
})

test("a drain that changes just before its start is saved is looked at again at the next poll", async () => {
  const w = await archivedDrain()
  const now = { valueOf: () => { w.save({ openCount: 9 }); return NOW } }
  assert.match(w.recover(() => assert.fail("started without its key saved"), { now }).reason, /another process changed this drain/u)
  assert.equal(w.recover(() => replied("12341234-2222-3333-4444-555555555555")).changed, true)
})

test("a named ack fencing the final successor write cannot report an installed successor or undo a sibling save", async () => {
  const w = await archivedDrain()
  const states = JSON.parse(readFileSync(w.paths.state))
  const sibling = { pickupPin: "other", pickupState: [{ number: 7, runnerSave: "saved", status: "unconfirmed" }] }
  states["example/widgets"] = sibling
  writeFileSync(w.paths.state, JSON.stringify(states))
  let finishing = false
  const now = { valueOf() {
    if (finishing) {
      finishing = false
      const wake = wakeId(DRAIN.repo, w.state().pending)
      assert.equal(ackWake({ paths: w.paths, repo: DRAIN.repo, wake, now: NOW }).changed, true)
    }
    return NOW
  } }
  const result = w.recover(() => {
    finishing = true
    return replied("12341234-2222-3333-4444-555555555555")
  }, { now })
  assert.equal(result.changed, false)
  assert.match(result.reason, /another process changed this drain/u)
  assert.equal(result.session, undefined)
  assert.equal(w.state().successor, undefined)
  assert.deepEqual(w.state().pending, [])
  assert.deepEqual(JSON.parse(readFileSync(w.paths.state))["example/widgets"], sibling)
})

for (const [condition, replacement] of [
  ["a removed named entry", JSON.stringify({ "example/widgets": { pickupPin: "other", pickupState: [{ number: 7, runnerSave: "saved" }] } })],
  ["a malformed state file", '{"example/widgets":{"pickupPin":"other"'],
]) test(`${condition} fences successor reservation and installation without rewriting state`, async () => {
  for (const install of [true, false]) {
    const w = await archivedDrain()
    let started = false
    const now = { valueOf() {
      if (started === install) writeFileSync(w.paths.state, replacement)
      return NOW
    } }
    const result = w.recover(() => {
      started = true
      return replied("12341234-2222-3333-4444-555555555555")
    }, { now })
    assert.equal(started, install)
    assert.equal(result.changed, false)
    assert.equal(result.session, undefined)
    assert.match(result.reason, /another process changed this drain/u)
    assert.equal(readFileSync(w.paths.state, "utf8"), replacement)
  }
})

async function archivedDrain() {
  const w = await world([issue(1, T(1))])
  await w.poll()
  w.issues.push(issue(2, T(3)))
  w.refuse = ARCHIVED
  await w.poll()
  w.save = (changes) => writeFileSync(w.paths.state, JSON.stringify({ [DRAIN.repo]: { ...w.state(), ...changes } }))
  w.recover = (start, extra) => recoverDrainTarget({ paths: w.paths, repo: DRAIN.repo, now: NOW, start, ...extra })
  return w
}

test("a start whose process was killed is carried on at the next look, under its key", async () => {
  const w = await archivedDrain()
  const source = new URL("../../../../../plugins/desk/mcp/src/runtime/drains.js", import.meta.url).href
  const killed = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { recoverDrainTarget } from ${JSON.stringify(source)}
    recoverDrainTarget({ paths: ${JSON.stringify(w.paths)}, repo: ${JSON.stringify(DRAIN.repo)}, now: ${NOW}, start: () => { process.stdout.write("starting"); process.kill(process.pid, "SIGKILL"); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000) } })`], { encoding: "utf8" })
  assert.equal(killed.stdout, "starting", killed.stderr)
  const keys = []
  const result = w.recover(({ key }) => { keys.push(key); return replied("12121212-2222-3333-4444-555555555555") }, { now: NOW + 1000 })
  assert.equal(result.changed, true, result.reason)
  assert.deepEqual(keys, [`desk drain ${DRAIN.repo} ${DRAIN.session} ${new Date(NOW).toISOString()}`], "the key the killed process saved")
})

test("a wake that fails while the successor is being started or checked keeps what is known about it", async () => {
  const w = await archivedDrain()
  const fail = () => ackWake({ paths: w.paths, repo: DRAIN.repo, wake: "late", error: ARCHIVED, now: NOW })
  for (const field of [{ recoverAt: "x" }, { targetGone: { session: DRAIN.session, error: "kept", candidate: { ok: true, session: "c" } } }]) {
    w.save({ recoverAt: undefined, targetGone: { session: DRAIN.session, error: "kept" }, ...field })
    fail()
    assert.equal(w.state().targetGone.error, "kept")
  }
})

test("a successor lapses when the config names a new session, and an ordinary failure never starts one", async () => {
  const w = await world([issue(1, "2026-11-13T01:00:00Z")])
  await w.poll()
  w.issues.push(issue(2, "2026-11-13T03:00:00Z"))
  w.refuse = "the app did not answer"
  await w.poll()
  assert.equal(w.state().targetGone, undefined)
  assert.equal(recoverDrainTarget({ paths: w.paths, repo: DRAIN.repo, now: NOW, start: () => assert.fail("no successor") }).changed, false)
  w.refuse = ARCHIVED
  await w.poll()
  recoverDrainTarget({ paths: w.paths, repo: DRAIN.repo, now: NOW, start: () => replied("33333333-2222-3333-4444-555555555555") })
  writeFileSync(w.paths.config, JSON.stringify({ drains: [{ ...DRAIN, session: "44444444-2222-3333-4444-555555555555" }] }))
  assert.equal((await pollDrains({ paths: w.paths, connect: w.connect, now: NOW, ackCommand: [] })).status.some((line) => line.includes("-> 44444444: ")), true)
})

test("drain recovery holds wakes through missing evidence and host fallback, without spawning another successor", async () => {
  const w = await world([])
  await w.poll()
  w.issues.push(issue(1, T("01")))
  w.refuse = ARCHIVED
  await w.poll()
  const session = randomUUID()
  const env = { COPILOT_HOME: await mkTempRoot("drain-history-") }
  const launches = []
  const start = args => launchSuccessor(args, { env, spawn: (_program, argv) => {
    launches.push(argv)
    return { status: 0, stdout: JSON.stringify({ ok: true, session_id: session }) }
  } })
  const recover = () => recoverDrainTarget({ paths: w.paths, repo: DRAIN.repo, now: NOW + HOUR, start })
  assert.match(recoverDrainTarget({ paths: w.paths, repo: DRAIN.repo, now: NOW, start }).error, /usage/u)
  assert.equal(launches.length, 0)
  replied(DRAIN.session, "verified", env.COPILOT_HOME)
  recover()
  assert.deepEqual(launches[0].slice(launches[0].indexOf("--model"), launches[0].indexOf("--model") + 6),
    ["--model", "verified", "--reasoning-effort", "high", "--context-tier", "long_context"])
  assert.deepEqual((await w.poll()).wakes, [])
  replied(session, "fallback")
  const held = await w.poll()
  assert.deepEqual(held.wakes, [])
  assert.match(held.status.join(" "), /fallback/u)
  assert.equal(w.state().pending.length, 1)
  replied(session)
  assert.equal((await w.poll()).wakes[0].session, session)
  assert.equal(launches.length, 1)
})

test("changing the configured drain while a successor is unverified releases the queued wake to the new target", async () => {
  const w = await world([])
  await w.poll()
  w.issues.push(issue(1, T("01")))
  w.refuse = ARCHIVED
  await w.poll()
  recoverDrainTarget({ paths: w.paths, repo: DRAIN.repo, now: NOW, start: () => ({ ok: true, session: randomUUID(), expected: setup }) })
  const session = randomUUID()
  writeFileSync(w.paths.config, JSON.stringify({ drains: [{ ...DRAIN, session }] }))
  assert.equal((await w.poll()).wakes[0].session, session)
  assert.equal(w.state().targetGone, undefined)
})

test("startSuccessor asks Shepherd to create the drain's session with a Succeeds line first, and reports why it could not", async () => {
  const seen = []
  const ok = startSuccessor({ repo: "acme/widgets", predecessor: DRAIN.session, account: "me", key: "the key" }, { env: { DESK_DRAINS_SHEPHERD: "shep" }, spawn: (...call) => { seen.push(call); return { status: 0, stdout: '{"ok":true,"session_id":"abc"}' } } })
  assert.deepEqual(ok, { ok: true, session: "abc", expected: setup })
  assert.equal(seen[0][0], "shep")
  const args = seen[0][1]
  assert.deepEqual(args.slice(0, 5), ["create", "--project", "acme/widgets", "--name", "Drain: acme/widgets"])
  assert.equal(args[args.indexOf("--prompt") + 1].split("\n")[0], `Succeeds: ${DRAIN.session}`)
  assert.match(args[args.indexOf("--why") + 1], /archived drain/u)
  assert.equal(args[args.indexOf("--idempotency-key") + 1], "the key")
  assert.match(successorKickoff({ repo: "a/b", predecessor: "x", account: "me" }), /Work on GitHub as me/u)
  const bad = startSuccessor({ repo: "a/b", predecessor: "x" }, { env: { DESK_DRAINS_SHEPHERD: "shep" }, spawn: () => ({ status: 1, stdout: '{"ok":false,"error":"no project \'a/b\'"}' }) })
  assert.deepEqual(bad, { ok: false, error: "no project 'a/b'" })
  assert.equal(startSuccessor({ repo: "a/b", predecessor: "x" }, { env: { DESK_DRAINS_SHEPHERD: "shep" }, spawn: () => ({ status: 1, stdout: "", stderr: "boom\nmore" }) }).error, "boom")
  assert.equal(startSuccessor({ repo: "a/b", predecessor: "x" }, { env: { DESK_DRAINS_SHEPHERD: "shep" }, spawn: () => ({ status: null, stdout: "", stderr: "", error: new Error("spawn shep ENOENT") }) }).error, "spawn shep ENOENT")
  assert.equal(startSuccessor({ repo: "a/b", predecessor: "x" }, { env: { DESK_DRAINS_SHEPHERD: "shep" }, spawn: () => ({ status: 1, stdout: "", stderr: "" }) }).error, "shepherd create printed no session")
  // Without an override: the housesitter release when it is installed, else shepherd on PATH.
  const home = await mkTempRoot("desk-drains-")
  const bin = path.join(home, "Library", "Application Support", "housesitter", "releases", "shepherd", "current", "bin")
  const programs = []
  const spawn = (program, args) => { programs.push([program, args[0]]); return { status: 0, stdout: '{"ok":true,"session_id":"s"}' } }
  startSuccessor({ repo: "a/b", predecessor: "x" }, { env: {}, homeDir: home, spawn })
  mkdirSync(bin, { recursive: true })
  writeFileSync(path.join(bin, "shepherd.mjs"), "")
  startSuccessor({ repo: "a/b", predecessor: "x" }, { env: {}, homeDir: home, spawn })
  assert.deepEqual(programs, [["shepherd", "create"], [process.execPath, path.join(bin, "shepherd.mjs")]])
})

test("a token read that times out or hits a busy keyring is retried and never says to sign in", async () => {
  const tries = []
  const flaky = [{ status: null, signal: "SIGTERM", stdout: "" }, { status: 1, stdout: "", stderr: "keychain is locked\n" }, { status: 0, stdout: "tok\n" }]
  const spawn = () => { tries.push(1); return flaky[tries.length - 1] }
  const api = await connectGithub("me", { spawn, pauseMs: 1, fetchImpl: async () => response({ login: "me" }) })
  assert.equal(api.login, "me")
  assert.equal(tries.length, 3)
  const never = { spawn: () => ({ status: null, signal: "SIGTERM" }), pauseMs: 1 }
  const failure = await connectGithub("me", never).catch((error) => error)
  assert.equal(failure.code, "drains_github_cli_token_unavailable")
  assert.doesNotMatch(failure.message, /Sign in|gh auth login/u)
  const missing = []
  const signedOut = await connectGithub("me", { spawn: () => { missing.push(1); return { status: 1, stdout: "", stderr: "no oauth token found for github.com account me" } }, pauseMs: 1 }).catch((error) => error)
  assert.equal(signedOut.code, "drains_sign_in_the_github_cli")
  assert.equal(missing.length, 1, "a signed-out account is not retried")
})

test("an archived-session error for a drain no longer in the config is still recorded", async () => {
  const w = await world([issue(1, "2026-11-13T01:00:00Z")])
  await w.poll()
  w.issues.push(issue(2, "2026-11-13T03:00:00Z", "New thing"))
  await w.poll()
  const config = JSON.parse(readFileSync(w.paths.config, "utf8"))
  writeFileSync(w.paths.config, JSON.stringify({ ...config, drains: [{ ...config.drains[0], repo: "other/repo" }] }))
  ackWake({ paths: w.paths, repo: DRAIN.repo, wake: wakeId(DRAIN.repo, w.state().pending), error: ARCHIVED, now: NOW })
  assert.match(w.state().targetGone.error, /archived/u)
})

test("a session counts as the successor only once it has its first message, whatever Shepherd could confirm", () => {
  const [bare, briefed, foreign] = [undefined, DRAIN.session, randomUUID()].map((from) => {
    const id = randomUUID()
    const file = path.join(process.env.COPILOT_HOME, "session-state", id, "events.jsonl")
    replied(id)
    const [first, ...rest] = readFileSync(file, "utf8").split("\n")
    // Shepherd puts the line in brackets above every message it sends.
    if (from) writeFileSync(file, [first, JSON.stringify({ type: "user.message", data: { content: `[From Ouroboros, another agent, not the owner. Answer here.]\n${successorKickoff({ repo: "a/b", predecessor: from })}` } }), ...rest].join("\n"))
    return id
  })
  const start = (session_id, ok = false) => startSuccessor({ repo: "a/b", predecessor: DRAIN.session, key: "k" }, { env: { ...process.env, DESK_DRAINS_SHEPHERD: "shep" }, readSetup: (id, env, read) => read === "kickoff" ? sessionSetup(id, env, read) : setup,
    spawn: () => ({ status: ok ? 0 : 1, stdout: JSON.stringify({ ok, session_id, created: true, delivery_state: ok ? "accepted" : "unknown", ...(ok ? {} : { error: "Kickoff delivery is unknown." }) }) }) })
  assert.deepEqual(start(briefed), { ok: true, session: briefed, expected: setup })
  for (const id of [bare, foreign]) assert.deepEqual(start(id), { ok: false, error: "Kickoff delivery is unknown." })
  assert.equal(start(bare, true).ok, true, "Shepherd confirmed the message; its record can lag")
})

test("a Shepherd without --idempotency-key starts nothing and the status says to update it", () => {
  const stdout = '{"error":{"code":"unknown-flag","exit":2,"message":"create: there is no --idempotency-key; its flags are --project"}}'
  assert.deepEqual(startSuccessor({ repo: "a/b", predecessor: "x", key: "k" }, { env: { DESK_DRAINS_SHEPHERD: "shep" }, spawn: () => ({ status: 2, stdout }) }),
    { ok: false, code: "shepherd_outdated", error: "Update Shepherd to 0.22.24 or later. The next poll then starts the successor." })
  const other = startSuccessor({ repo: "a/b", predecessor: "x", key: "k" }, { env: { DESK_DRAINS_SHEPHERD: "shep" }, spawn: () => ({ status: 2, stdout: '{"error":{"code":"usage","message":"create needs --why"}}' }) })
  assert.deepEqual(other, { ok: false, error: "create needs --why" })
})

test("a handoff is read below the line Shepherd puts above every message", () => {
  const read = (content) => {
    const id = randomUUID()
    const file = path.join(process.env.COPILOT_HOME, "session-state", id, "events.jsonl")
    replied(id)
    const [first, ...rest] = readFileSync(file, "utf8").split("\n")
    writeFileSync(file, [first, JSON.stringify({ type: "user.message", data: { content } }), ...rest].join("\n"))
    return sessionSetup(id, process.env, "kickoff")
  }
  const handoff = successorKickoff({ repo: "a/b", predecessor: DRAIN.session })
  const labels = ["[From Ouroboros, another agent, not the owner. Answer here, in this session; do not message another session with the answer.]", "[Relayed by Ouroboros at the owner's request]"]
  for (const label of labels) {
    assert.equal(read(`${label}\n${handoff}`)?.id, DRAIN.session, label)
    assert.equal(read(`${label}\nLook at the queue.\n${handoff}`), null, "only the first line of the message counts")
  }
})

test("a throttled merge write without a configured account uses the known or active login for its own spend", async () => {
  for (const login of ["writer", undefined]) {
    const dir = await mkTempRoot("desk-merge-spend-")
    writeFileSync(path.join(dir, "hosts.yml"), "github.com:\n    user: active\n")
    const now = Math.floor(Date.now() / 1000)
    writeFileSync(path.join(dir, "personal.rate"), `4000 ${now + 600} 5000 ${now}\n`)
    const sent = []
    const api = await connectGithub(undefined, {
      login, env: { MS_DESK_QUOTA_DIR: dir, GH_CONFIG_DIR: dir },
      spawn: () => ({ status: 0, stdout: "fixture" }),
      fetchImpl: async (url, init) => {
        sent.push([init.method ?? "GET", new URL(url).pathname])
        if (url.endsWith("/user")) return new Response('{"login":"active"}')
        return new Response("{}", { status: 403, headers: { "retry-after": "600" } })
      },
    })
    const result = await api.send("PUT", "/repos/o/pages/pulls/7/merge", { sha: "a".repeat(40) })
    assert.equal(result.retryAfterMs, 600_000)
    assert.equal(api.login, login ?? "active")
    assert.deepEqual(sent, [...(login ? [] : [["GET", "/user"]]), ["PUT", "/repos/o/pages/pulls/7/merge"]])
    assert.match(readFileSync(path.join(dir, "calls.log"), "utf8"), /\tapi repos\/o\/pages\/pulls\/7\/merge\t.*\twrite\n$/u)
  }
})

test("every kind of failed token read names what gh said, or that it stopped", async () => {
  const say = (result) => connectGithub("me", { spawn: () => result, pauseMs: 1 }).catch((error) => error.message)
  assert.match(await say({ status: null, error: new Error("spawnSync gh ETIMEDOUT") }), /ETIMEDOUT/u)
  assert.match(await say({ status: null, signal: "SIGKILL" }), /gh stopped \(SIGKILL\)/u)
  assert.match(await say({ status: null }), /gh stopped \(no status\)/u)
  assert.match(await connectGithub(undefined, { spawn: () => ({ status: null }), pauseMs: 1 }).catch((error) => error.message), /its active account/u)
  assert.match(await say({ status: 2, stderr: "", stdout: "" }), /no token for me/u)
  assert.match(await say({ status: null, error: Object.assign(new Error("spawn gh ENOENT"), { code: "ENOENT" }) }), /no token for me/u)
})

test("startSuccessor with no options uses the process environment and reports a missing shepherd", () => {
  const before = process.env.DESK_DRAINS_SHEPHERD
  process.env.DESK_DRAINS_SHEPHERD = "/no/such/shepherd-for-drains-test"
  try {
    const result = launchSuccessor({ repo: "a/b", predecessor: replied(randomUUID()).session })
    assert.equal(result.ok, false)
    assert.match(result.error, /ENOENT/u)
  } finally {
    if (before === undefined) delete process.env.DESK_DRAINS_SHEPHERD
    else process.env.DESK_DRAINS_SHEPHERD = before
  }
})

test("a drain whose session lost its workspace folder starts a successor like an archived one", async () => {
  const w = await world([issue(1, "2026-11-13T01:00:00Z")])
  await w.poll()
  w.issues.push(issue(2, "2026-11-13T03:00:00Z", "New thing"))
  w.refuse = "Failed to send message: invalid argument: this session can't receive messages because its workspace folder is missing."
  await w.poll()
  assert.match(w.state().targetGone.error, /workspace folder is missing/u)
  const started = []
  const result = recoverDrainTarget({ paths: w.paths, repo: DRAIN.repo, now: NOW, start: (input) => { started.push(input); return replied("11111111-2222-3333-4444-555555555555") } })
  assert.equal(result.changed, true)
  assert.equal(started.length, 1)
  assert.equal((await w.poll()).wakes[0].session, "11111111-2222-3333-4444-555555555555")
})

test("a failed successor start keeps its reason when the next wake is refused as archived again", async () => {
  const w = await world([issue(1, "2026-11-13T01:00:00Z")])
  await w.poll()
  w.issues.push(issue(2, "2026-11-13T03:00:00Z", "New thing"))
  await w.poll()
  const wake = wakeId(DRAIN.repo, w.state().pending)
  ackWake({ paths: w.paths, repo: DRAIN.repo, wake, error: ARCHIVED, now: NOW })
  recoverDrainTarget({ paths: w.paths, repo: DRAIN.repo, now: NOW, start: () => ({ ok: false, error: "no project" }) })
  ackWake({ paths: w.paths, repo: DRAIN.repo, wake, error: ARCHIVED, now: NOW + 1000 })
  assert.match(w.state().targetGone.error, /starting its successor failed: no project/u)
})

// The app refuses to resume a session it has shut down and loses the send (`history_preserved`); Shepherd calls the delivery unknown.
const UNRESUMABLE = "Failed to send message: delivery is unknown: the app would not resume the session (history_preserved)"
const MINUTE = 60_000

/** One waiting issue, then a refused wake at each of `minutes` after NOW, each answered with `outcomes[i]` (an error or null for delivered). */
async function refusedWakes(minutes, outcomes = minutes.map(() => UNRESUMABLE)) {
  const w = await world([issue(1, T(0))])
  await w.poll()
  w.issues.push(issue(2, T(5), "Waiting"))
  for (const [i, minute] of minutes.entries()) {
    w.refuse = outcomes[i]
    if (outcomes[i - 1] === null) w.issues.push(issue(10 + i, T(10 + i)))
    await w.poll(NOW + minute * MINUTE)
  }
  return w
}

test("a drain whose session the app will not resume on three wakes over fifteen minutes is gone, and recovery starts its successor", async () => {
  const w = await refusedWakes([0, 7, 15])
  matches(w.state(), { targetGone: { session: DRAIN.session, error: /history_preserved/u } })
  assert.match((await pollDrains({ paths: w.paths, connect: w.connect, now: NOW + 16 * MINUTE, ackCommand: [], recover: () => {} })).status.find((line) => line.startsWith("issue drain")), /starting a successor: .*3 wakes in a row over 15m/u)
  const started = []
  const result = recoverDrainTarget({ paths: w.paths, repo: DRAIN.repo, now: NOW + 16 * MINUTE, start: (input) => { started.push(input); return replied("66666666-2222-3333-4444-555555555555") } })
  assert.equal(result.changed, true)
  assert.deepEqual(started, [{ repo: DRAIN.repo, predecessor: DRAIN.session, account: "maintainer", key: `desk drain ${DRAIN.repo} ${DRAIN.session} ${new Date(NOW + 16 * MINUTE).toISOString()}` }])
  assert.equal(w.state().successor.to, "66666666-2222-3333-4444-555555555555")
})

test("the successor of an unresumable session gets its waiting events once, first saying they may already have been seen", async () => {
  const w = await refusedWakes([0, 7, 15])
  assert.deepEqual(w.state().pending.map((event) => event.number), [2])
  recoverDrainTarget({ paths: w.paths, repo: DRAIN.repo, now: NOW + 16 * MINUTE, start: () => replied("77777777-2222-3333-4444-555555555555") })
  const out = await w.poll(NOW + 17 * MINUTE)
  assert.equal(out.wakes.length, 1)
  assert.equal(out.wakes[0].session, "77777777-2222-3333-4444-555555555555")
  assert.deepEqual(out.wakes[0].events.map((event) => event.number), [2])
  assert.match(out.wakes[0].message, /^New or changed issues in acme\/widgets: #2 Waiting \(new issue\)\. Drain them\. .*may already have seen/u)
  assert.equal(w.state().pending.length, 0)
  assert.deepEqual((await w.poll(NOW + 18 * MINUTE)).wakes, [], "delivered once, never again")
  w.issues.push(issue(3, T(30)))
  assert.doesNotMatch((await w.poll(NOW + 19 * MINUTE)).wakes[0].message, /may already have seen/u, "only the first delivered wake carries the warning")
})

test("two refusals, or three within fifteen minutes, do not give up on the drain's session", async () => {
  for (const minutes of [[0, 20], [0, 7, 14]]) {
    const w = await refusedWakes(minutes)
    assert.equal(w.state().targetGone, undefined, `refused at ${minutes}`)
    assert.equal(w.state().lastError, `the wake was not delivered: ${UNRESUMABLE}`)
    assert.equal(recoverDrainTarget({ paths: w.paths, repo: DRAIN.repo, now: NOW + HOUR, start: () => assert.fail("no successor") }).changed, false)
  }
  const status = drainStatusLines([DRAIN], { [DRAIN.repo]: (await refusedWakes([0, 20])).state() }, NOW + 20 * MINUTE)
  assert.match(status[0], /would not resume 58fbd57e for 2 wakes since 20m ago; a successor starts after 3 in a row over 15m/u)
  const fourth = await refusedWakes([0, 7, 14, 15])
  assert.match(fourth.state().targetGone.error, /4 wakes in a row/u)
})

test("a delivered wake between refusals starts the count of unresumable wakes again", async () => {
  const w = await refusedWakes([0, 7, 8, 15, 22], [UNRESUMABLE, UNRESUMABLE, null, UNRESUMABLE, UNRESUMABLE])
  assert.equal(w.state().targetGone, undefined)
  w.issues.push(issue(4, T(40)))
  w.refuse = UNRESUMABLE
  await w.poll(NOW + 30 * MINUTE)
  assert.match(w.state().targetGone.error, /3 wakes in a row over 15m/u)
})

test("a delivery that arrives after the session was called unresumable calls off a successor not yet started, and keeps the warning for one being started", async () => {
  const w = await refusedWakes([0, 7, 15])
  ackWake({ paths: w.paths, repo: DRAIN.repo, wake: "an-older-batch", now: NOW + 16 * MINUTE })
  assert.equal(w.state().targetGone, undefined)
  assert.equal(recoverDrainTarget({ paths: w.paths, repo: DRAIN.repo, now: NOW + 16 * MINUTE, start: () => assert.fail("no successor") }).changed, false)
  const again = await refusedWakes([0, 7, 15])
  recoverDrainTarget({ paths: again.paths, repo: DRAIN.repo, now: NOW + 16 * MINUTE, start: () => ({ ok: false, error: "the app is not running" }) })
  ackWake({ paths: again.paths, repo: DRAIN.repo, wake: "an-older-batch", now: NOW + 17 * MINUTE })
  recoverDrainTarget({ paths: again.paths, repo: DRAIN.repo, now: NOW + 27 * MINUTE, start: () => replied("88888888-2222-3333-4444-555555555555") })
  assert.equal(again.state().successor.unconfirmed, DRAIN.session)
})

test("a late unresumable refusal while a successor's first reply is being checked starts no second successor", async () => {
  const w = await refusedWakes([0, 7, 15])
  const unchecked = { ok: true, session: randomUUID(), expected: setup }
  recoverDrainTarget({ paths: w.paths, repo: DRAIN.repo, now: NOW + 16 * MINUTE, start: () => unchecked })
  ackWake({ paths: w.paths, repo: DRAIN.repo, wake: wakeId(DRAIN.repo, w.state().pending), error: UNRESUMABLE, now: NOW + 17 * MINUTE })
  assert.equal(w.state().targetGone.candidate.session, unchecked.session)
  recoverDrainTarget({ paths: w.paths, repo: DRAIN.repo, now: NOW + 18 * MINUTE, start: () => assert.fail("a second successor was started") })
})

test("a successor's successor still warns that the first session may have seen the waiting events", async () => {
  const w = await refusedWakes([0, 7, 15])
  recoverDrainTarget({ paths: w.paths, repo: DRAIN.repo, now: NOW + 16 * MINUTE, start: () => replied("99999999-2222-3333-4444-555555555555") })
  w.refuse = ARCHIVED
  await w.poll(NOW + 17 * MINUTE)
  recoverDrainTarget({ paths: w.paths, repo: DRAIN.repo, now: NOW + 18 * MINUTE, start: () => replied("aaaaaaaa-2222-3333-4444-555555555555") })
  const out = await w.poll(NOW + 19 * MINUTE)
  assert.equal(out.wakes[0].session, "aaaaaaaa-2222-3333-4444-555555555555")
  assert.match(out.wakes[0].message, new RegExp(`Session ${DRAIN.session} may already have seen`, "u"))
})

// Shepherd never resumes a session whose history is over its resume cap, and refuses the wake without sending it (`stoppedReason` in its wakes.mjs).
const OVER_CAP = `session "Drain: acme/widgets" (${DRAIN.session.slice(0, 8)}) history is over the 500 MB resume cap`

test("a drain whose session is over the resume cap is gone on its first refused wake, and a fresh successor gets the waiting events with no warning", async () => {
  const w = await refusedWakes([0], [OVER_CAP])
  matches(w.state(), { targetGone: { session: DRAIN.session, error: /resume cap/u } })
  assert.equal(w.state().targetGone.unconfirmed, undefined, "Shepherd did not send the refused wake")
  assert.deepEqual(w.state().pending.map((event) => event.number), [2])
  const session = randomUUID()
  const launches = []
  const start = (args) => launchSuccessor(args, { readSetup: () => setup, env: { DESK_DRAINS_SHEPHERD: "shep" }, spawn: (_program, argv) => {
    launches.push(argv)
    return { status: 0, stdout: JSON.stringify({ ok: true, session_id: session }) }
  } })
  replied(session)
  assert.equal(recoverDrainTarget({ paths: w.paths, repo: DRAIN.repo, now: NOW + MINUTE, start }).changed, true)
  // A new session whose only history is the drain's brief: Shepherd's `create` opens a fresh session and sends just the prompt, so nothing of the oversize history is copied.
  assert.equal(launches.length, 1)
  assert.equal(launches[0][0], "create")
  assert.equal(launches[0][launches[0].indexOf("--prompt") + 1], successorKickoff({ repo: DRAIN.repo, predecessor: DRAIN.session, account: "maintainer" }))
  assert.deepEqual(launches[0].filter((arg) => arg.startsWith("--")), ["--project", "--name", "--prompt", "--mode", "--model", "--reasoning-effort", "--context-tier", "--idempotency-key", "--why", "--json"])
  const out = await w.poll(NOW + 2 * MINUTE)
  assert.equal(out.wakes[0].session, session)
  assert.deepEqual(out.wakes[0].events.map((event) => event.number), [2])
  assert.doesNotMatch(out.wakes[0].message, /may already have seen/u)
  assert.equal(w.state().pending.length, 0)
})

test("an over-cap refusal after history_preserved ones still warns the successor, since those sends' delivery is unknown", async () => {
  const w = await refusedWakes([0, 7], [UNRESUMABLE, OVER_CAP])
  matches(w.state(), { targetGone: { session: DRAIN.session, unconfirmed: DRAIN.session, error: /resume cap/u } })
  recoverDrainTarget({ paths: w.paths, repo: DRAIN.repo, now: NOW + 8 * MINUTE, start: () => replied("bbbbbbbb-2222-3333-4444-555555555555") })
  assert.match((await w.poll(NOW + 9 * MINUTE)).wakes[0].message, new RegExp(`Session ${DRAIN.session} may already have seen`, "u"))
})

test("only the over-cap refusal skips the history_preserved streak: one history_preserved refusal or a size warning gives nothing up", async () => {
  for (const [error, gone] of [[UNRESUMABLE, false], ["its history is 480 MB (approaching the 500 MB resume cap)", false], [OVER_CAP, true], [`its history is 616 MB, over the 500 MB resume cap`, true]]) {
    const w = await refusedWakes([0], [error])
    assert.equal(Boolean(w.state().targetGone), gone, error)
  }
  matches((await refusedWakes([0, 7, 15])).state(), { targetGone: { error: /3 wakes in a row over 15m/u } })
})

// Bot body edits. The fake GitHub keeps one edit history per issue in `w.hist[number]`, answers `editPage` one page at a time in
// either order and keeps the GraphQL quota in virtual windows of an hour: nothing sleeps and no real quota is spent.
const BOT = "github-actions[bot]"
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/u, "Z")
const LONG_AGO = Date.parse("2026-01-01T00:00:00Z")
const botEdit = (id, editedAt) => ({ id, editedAt, deletedAt: null, editor: { type: "Bot", login: BOT } })
const personEdit = (id, editedAt) => ({ id, editedAt, deletedAt: null, editor: { type: "User", login: "ari" } })

/** `count` old bot edits, made long before any poll and made up as they are asked for, then the `extra` edits that arrive. */
const history = (count, { order = "asc", extra = [] } = {}) => ({
  count, order, extra,
  get total() { return this.count + this.extra.length },
  at(index) { return index < this.count ? botEdit(`o${index}`, iso(LONG_AGO + index * 1000)) : this.extra[index - this.count] },
})

/** The page of up to 100 edits that follows `cursor` in a direction; a cursor is the position of the last edit of the page before it, so it stays valid as edits arrive. */
function pageOf(h, { backward, cursor }) {
  const step = (backward ? -1 : 1) * (h.order === "asc" ? 1 : -1)
  let index = cursor === null ? (step > 0 ? 0 : h.total - 1) : Number(cursor.slice(1)) + step
  const nodes = []
  let last = null
  while (nodes.length < 100 && index >= 0 && index < h.total) {
    nodes.push(h.at(index))
    last = index
    index += step
  }
  return { nodes, hasMore: index >= 0 && index < h.total, cursor: `c${last}` }
}

async function editsWorld(issues, { limit = 5000 } = {}) {
  const w = await deltaWorld(issues)
  w.delta = async () => ({ issues: w.issues, etag: '"t"' })
  w.hist = {}
  w.reads = []
  w.clock = NOW
  w.window = { limit, remaining: limit, reset: Math.floor(NOW / 1000) + 3600 }
  const refresh = () => {
    if (w.clock < w.window.reset * 1000) return
    w.window.remaining = w.window.limit
    w.window.reset = Math.floor(w.clock / 1000) + 3600
  }
  w.api.graphqlQuota = () => { refresh(); return { ...w.window, at: iso(w.clock) } }
  w.api.graphqlCost = () => 1
  w.api.editPage = async (repo, number, { backward = false, cursor = null } = {}) => {
    refresh()
    w.reads.push({ number, backward, cursor })
    if (w.window.remaining <= 0) throw Object.assign(new Error("Wait for the quota to reset: GraphQL limit used up"), { code: "drains_rate_limited" })
    w.window.remaining -= 1
    const h = w.hist[number]
    if (h instanceof Error) throw h
    const found = w.issues.find((item) => item.number === number)
    const page = h.page ? h.page({ backward, cursor }) : pageOf(h, { backward, cursor })
    return { updatedAt: h.stamp ?? found.updated_at, total: h.total, edits: page.nodes, hasMore: page.hasMore, cursor: page.cursor }
  }
  const poll = w.poll
  w.poll = async (at = NOW) => { w.clock = at; return poll(at) }
  /** The issue's body changes at `at`, with an `edit` to show for it (or none). */
  w.change = (number, at, edit) => {
    if (edit) w.hist[number].extra.push(edit)
    const index = w.issues.findIndex((item) => item.number === number)
    w.issues[index] = { ...w.issues[index], updated_at: iso(at), body: `health: ${at}` }
  }
  return w
}

const ISSUE = () => issue(1, T(0), "Health", "health: 0")

test("a direct poll without a deadline reads past the first page to find a human edit", async () => {
  const w = await editsWorld([ISSUE()])
  const states = {}
  await pollDrain(DRAIN, states, { connect: w.connect, now: NOW })
  w.hist[1] = history(100)
  const changed = NOW + 60_000
  w.change(1, changed, personEdit("human", iso(changed)))
  await pollDrain(DRAIN, states, { connect: w.connect, now: changed })
  assert.deepEqual(w.reads.map(page => page.cursor), [null, "c99"])
  assert.deepEqual(states[DRAIN.repo].pending.map(event => [event.number, event.why]), [[1, "title or body edited"]])
  assert.equal(states[DRAIN.repo].seen[1].updatedAt, iso(changed))
})

test("two slow edit histories wake the drain across polls without losing a completed verdict", async t => {
  const w = await editsWorld([issue(1, T(0)), issue(2, T(0))])
  await w.poll()
  const changed = NOW + 60_000
  for (const number of [1, 2]) {
    w.hist[number] = history(number === 1 ? 0 : 100)
    w.change(number, changed, personEdit(`human${number}`, iso(changed)))
  }
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: changed })
  const read = w.api.editPage
  w.api.editPage = async (...args) => {
    t.mock.timers.tick(22_000)
    return read(...args)
  }
  const run = () => pollDrains({ paths: w.paths, connect: w.connect, now: Date.now(), clock: Date.now, ackCommand: [] })
  const first = await run()
  assert.deepEqual(first.wakes[0]?.events.map(event => event.number), [1])
  assert.equal(w.state().seen[1].updatedAt, iso(changed))
  assert.equal(w.state().seen[2].updatedAt, T(0))
  assert.equal(w.state().etag, undefined)
  const second = await run()
  assert.deepEqual(second.wakes, first.wakes)
  assert.equal(w.state().seen[2].updatedAt, T(0))
  const third = await run()
  assert.deepEqual(third.wakes[0].events.map(event => event.number), [1, 2], "the first wake is still pending delivery")
  assert.deepEqual(w.reads.map(page => [page.number, page.cursor]), [[1, null], [2, null], [2, "c99"]])
  assert.deepEqual(third.errors, [])
})

for (const full of [false, true]) test(`a timed-out edit scan resumes at the last complete page without advancing the issue (${full ? "claim inventory" : "delta"})`, async t => {
  const w = await editsWorld([ISSUE()])
  if (full) {
    writeFileSync(w.paths.config, JSON.stringify({ drains: [owner] }))
    w.api.changedIssues = undefined
  }
  await w.poll()
  const before = w.state()
  w.hist[1] = history(200)
  w.change(1, NOW + 60_000, personEdit("human", iso(NOW + 60_000)))
  const read = w.api.editPage
  const late = Promise.withResolvers()
  w.api.editPage = async (...args) => args[2].cursor ? late.promise : read(...args)
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const run = w.poll(NOW + 60_000)
  await new Promise(setImmediate)
  t.mock.timers.tick(40_000)
  const failed = await run
  assert.equal(failed.errors[0].code, "drains_poll_timeout")
  assert.deepEqual(failed.wakes, [])
  const checkpoint = w.state()
  assert.deepEqual(checkpoint.seen, before.seen)
  assert.equal(checkpoint.cursor, before.cursor)
  assert.equal(checkpoint.lastOkAt, before.lastOkAt)
  assert.equal(checkpoint.scans?.[1]?.fwd.cursor, "c99")
  late.resolve(null)
  await new Promise(setImmediate)
  assert.deepEqual(w.state(), checkpoint)
  w.api.editPage = read
  const retry = await w.poll(NOW + 120_000)
  assert.deepEqual(w.reads.map(page => page.cursor), [null, "c99", "c199"])
  assert.equal(retry.wakes[0].events[0].why, "title or body edited")
  assert.deepEqual((await w.poll(NOW + 180_000)).wakes, [])
})

test("a history of 5,001 pages (500,100 edits) is read across quota windows from where it stopped, while a bot rewrites the body every six minutes: no restart, no wake, and the next change costs a page or two", async () => {
  for (const order of ["asc", "desc"]) {
    const w = await editsWorld([ISSUE()])
    w.hist[1] = history(500_100, { order })
    await w.poll()
    const wakes = []
    for (let k = 1; k <= 14; k++) {
      const at = NOW + k * 360_000
      w.change(1, at, botEdit(`n${k}`, iso(at)))
      wakes.push(...(await w.poll(at)).wakes)
      if (k < 10) {
        assert.ok(w.state().scans[1], `${order}: still reading at poll ${k}`)
        assert.match(w.state().lastError, /were left for it/u)
        assert.equal(w.state().lastErrorCode, "drains_rate_limited")
        assert.equal(w.state().seen[1].updatedAt, T(0), "the marker stays while the scan is open")
        assert.equal(w.state().etag, undefined, "no 304 for a list with a change still being read")
      }
      if (k === 9) {
        assert.equal(w.reads.filter((read) => !read.backward && read.cursor === null).length, 1, `${order}: the history was started once`)
        assert.ok(w.reads.length <= 5000 - 25, "the reserve of the quota is kept")
      }
    }
    assert.deepEqual(wakes, [], order)
    assert.equal(w.state().scans[1], undefined)
    assert.equal(w.state().lastError, undefined)
    assert.equal(w.state().seen[1].edits.total, 500_114)
    assert.ok(w.reads.length <= 5002 + 10 + 4 * 2 + 2, `${order}: ${w.reads.length} pages read in all, about one pass`)
  }
})

test("a person's edit among a bot's changes is not hidden by them, however long the scan takes: one wake, when the scan reaches it", async () => {
  for (const order of ["asc", "desc"]) {
    const w = await editsWorld([ISSUE()])
    w.hist[1] = history(500_100, { order })
    await w.poll()
    const wakes = []
    for (let k = 1; k <= 10; k++) {
      const at = NOW + k * 360_000
      w.change(1, at, k === 5 ? personEdit("human", iso(at)) : botEdit(`n${k}`, iso(at)))
      wakes.push(...(await w.poll(at)).wakes)
      if (k < 10) assert.deepEqual(wakes, [], `${order}: nothing woke while the scan was reading (poll ${k})`)
    }
    assert.equal(wakes.length, 1, order)
    assert.deepEqual(wakes[0].events.map((event) => event.why), ["title or body edited"])
    assert.equal(w.state().scans[1], undefined)
  }
})

test("scans that outnumber the pages the quota allows take turns, so none is starved and each finishes", async () => {
  const w = await editsWorld([issue(1, T(0), "A"), issue(2, T(0), "B"), issue(3, T(0), "C")], { limit: 25 + 1 + 450 })
  for (const n of [1, 2, 3]) w.hist[n] = history(40_000)
  await w.poll()
  for (const n of [1, 2, 3]) w.change(n, NOW + 3_600_000, botEdit(`n${n}`, iso(NOW + 3_600_000)))
  await w.poll(NOW + 3_600_000)
  const progress = [1, 2, 3].map((n) => w.state().scans[n].fwd.pages)
  assert.ok(Math.max(...progress) - Math.min(...progress) <= 1, `evenly served: ${progress}`)
  assert.equal(progress.reduce((a, b) => a + b), 450)
  await w.poll(NOW + 7_200_000)
  await w.poll(NOW + 10_800_000)
  const out = await w.poll(NOW + 14_400_000)
  assert.deepEqual(out.wakes, [])
  assert.deepEqual(w.state().scans, {})
  for (const n of [1, 2, 3]) assert.equal(w.state().seen[n].edits.total, 40_001)
})

test("cause tracking gives every changing edit history a turn under a one-page quota even when one always fails", async () => {
  // One point per page, with 26 remaining after the permitted read (the poll keeps more than 25).
  const w = await editsWorld([1, 2, 3].map(n => issue(n, T(0))), { limit: 27 })
  writeFileSync(w.paths.config, JSON.stringify({ drains: [tracked] }))
  w.hist = { 1: new Error("unavailable"), 2: history(0), 3: history(0) }
  await w.poll()
  const polls = []
  for (let cycle = 1; cycle <= 6; cycle++) {
    const at = NOW + cycle * HOUR
    w.change(1, at)
    for (const n of [2, 3]) w.change(n, at, personEdit(`edit-${n}-${cycle}`, iso(at)))
    polls.push(await w.poll(at))
    assert.equal(w.reads.length, cycle)
  }
  assert.deepEqual(w.reads.map(r => r.number), [1, 2, 3, 1, 2, 3])
  assert.deepEqual(polls.map(out => out.wakes.flatMap(wake => wake.events.map(event => event.number))), [[], [2], [3], [], [2], [3]])
  for (const [i, result] of polls.entries()) {
    const state = result.causeState[DRAIN.repo]
    assert.equal(state.freshness, "stale")
    assert.ok(state.deferred.includes(1))
    assert.equal(state.sources["issue:1"].coverage, "unknown")
    assert.equal(state.sources["issue:1"].ageSeconds, (i + 1) * 3600)
  }
  const last = polls.at(-1).causeState[DRAIN.repo]
  assert.equal(last.sources["issue:3"].coverage, "complete")
  assert.equal(last.sources["issue:3"].ageSeconds, 0)
  assert.equal(last.causes.find(c => c.number === 3).firstOfferDeadline, "2026-11-13T09:02:00.000Z")
})

test("a cheap issue a person edited is woken in the first poll, whatever an expensive scan or a failing read beside it does, and a new issue is not held back", async () => {
  for (const failure of ["quota", "network"]) {
    const w = await editsWorld([issue(1, T(0), "Big"), issue(2, T(0), "Small")], { limit: failure === "quota" ? 60 : 5000 })
    w.hist[1] = failure === "quota" ? history(500_100) : Object.assign(new Error("Check gh auth status, then try again: GitHub answered HTTP 502 for /graphql"), { code: "drains_check_gh_auth_status_then" })
    w.hist[2] = history(2)
    await w.poll()
    if (failure === "network") w.hist[1] = Object.assign(new Error("Check gh auth status, then try again: GitHub answered HTTP 502 for /graphql"), { code: "drains_check_gh_auth_status_then" })
    const big = w.hist[1]
    if (failure === "quota") w.change(1, NOW + 360_000, botEdit("n1", iso(NOW + 360_000)))
    else w.issues[0] = { ...w.issues[0], updated_at: iso(NOW + 360_000), body: "health: 1" }
    w.change(2, NOW + 360_000, personEdit("human", iso(NOW + 360_000)))
    w.issues.push(issue(3, iso(NOW + 360_000), "Fresh"))
    const out = await w.poll(NOW + 360_000)
    assert.deepEqual(out.wakes[0].events.map((event) => `${event.number} ${event.why}`).sort(), ["2 title or body edited", "3 new issue"], failure)
    assert.equal(w.state().seen[1].updatedAt, T(0), "the expensive issue keeps its marker")
    assert.equal(w.state().etag, undefined)
    assert.equal(out.errors.length, 1)
    assert.match(out.errors[0].error, /1 issue\(s\) were left for it: #1/u)
    assert.equal(w.state().lastErrorCode, failure === "quota" ? "drains_rate_limited" : "drains_check_gh_auth_status_then")
    assert.deepEqual(w.state().pending, [])
    if (failure === "network") {
      w.hist[1] = history(3)
      w.change(1, NOW + 720_000, botEdit("n1", iso(NOW + 720_000)))
      const again = await w.poll(NOW + 720_000)
      assert.deepEqual(again.wakes, [], "the issue that could not be read is judged on the next poll, and a bot's edit is quiet")
      assert.deepEqual(again.errors, [])
      assert.equal(w.state().seen[1].updatedAt, iso(NOW + 720_000))
    }
    void big
  }
})

test("a failed read alone wakes nobody, and keeps the marker, and lists the issue again next poll", async () => {
  const w = await editsWorld([ISSUE()])
  w.hist[1] = history(3)
  await w.poll()
  w.hist[1] = Object.assign(new Error("Check gh auth status, then try again: GitHub answered HTTP 401 for /graphql"), { code: "drains_check_gh_auth_status_then" })
  w.issues[0] = { ...w.issues[0], updated_at: T(5), body: "health: 2" }
  const out = await w.poll(NOW + 360_000)
  assert.deepEqual(out.wakes, [])
  assert.deepEqual(out.errors, [{ repo: DRAIN.repo, code: "drains_check_gh_auth_status_then", error: "Wait for the next poll: 1 issue(s) were left for it: #1 (Check gh auth status, then try again: GitHub answered HTTP 401 for /graphql)" }])
  assert.equal(w.state().seen[1].updatedAt, T(0))
  assert.equal(w.state().cursor, T(5), "the cursor moves on")
  assert.deepEqual(w.state().leftovers, [1], "the next poll reads the issue again")
})

test("a history whose cursors cycle, across polls, or that stands still is refused as news, never read for ever", async () => {
  const cycling = async (cursors) => {
    const w = await editsWorld([ISSUE()], { limit: 25 + 1 + 2 })
    w.hist[1] = Object.assign(history(250), { page: ({ cursor }) => ({ nodes: Array.from({ length: 100 }, (_, i) => botEdit(`${cursor}-${i}`, iso(LONG_AGO + i * 1000))), hasMore: true, cursor: cursors(cursor) }) })
    await w.poll()
    w.change(1, NOW + 360_000, null)
    return w
  }
  const w = await cycling((cursor) => (cursor === "a" ? "b" : "a"))
  let out = await w.poll(NOW + 360_000)
  assert.deepEqual(out.wakes, [])
  assert.equal(w.state().scans[1].fwd.pages, 2, "two pages of the quota were read, the cursor is kept")
  out = await w.poll(NOW + 3_960_000)
  assert.equal(out.wakes.length, 1, "the third and fourth page went round: the scan ends, as news")
  assert.deepEqual(out.wakes[0].events.map((event) => event.why), ["title or body edited"])
  assert.equal(w.state().scans[1], undefined)
  const still = await cycling((cursor) => cursor ?? "a")
  out = await still.poll(NOW + 360_000)
  assert.equal(out.wakes.length, 1, "a cursor that does not move is news")
})

test("once an issue has a baseline, the next bot edit costs one or two pages in either order and wakes nobody", async () => {
  for (const order of ["asc", "desc"]) {
    const w = await editsWorld([ISSUE()])
    w.hist[1] = history(250, { order })
    await w.poll()
    w.change(1, NOW + 360_000, botEdit("n1", iso(NOW + 360_000)))
    assert.deepEqual((await w.poll(NOW + 360_000)).wakes, [])
    assert.deepEqual({ ...w.state().seen[1].edits, tail: undefined }, { total: 251, at: iso(NOW + 360_000), tail: undefined })
    const before = w.reads.length
    w.change(1, NOW + 720_000, botEdit("n2", iso(NOW + 720_000)))
    assert.deepEqual((await w.poll(NOW + 720_000)).wakes, [])
    assert.ok(w.reads.length - before <= 2, `${order}: ${w.reads.length - before} pages`)
    assert.equal(w.state().seen[1].edits.total, 252)
    w.change(1, NOW + 1_080_000, personEdit("human", iso(NOW + 1_080_000)))
    assert.equal((await w.poll(NOW + 1_080_000)).wakes.length, 1, `${order}: a person's edit after the baseline wakes`)
  }
})

test("a history that lags the issue is read again next poll and settles then; the issue is not woken for the lag", async () => {
  const w = await editsWorld([ISSUE()])
  w.hist[1] = history(3)
  await w.poll()
  w.change(1, NOW + 360_000, botEdit("n1", iso(NOW + 360_000)))
  w.hist[1].stamp = T(0)
  let out = await w.poll(NOW + 360_000)
  assert.deepEqual(out.wakes, [])
  assert.match(out.errors[0].error, /were left for it: #1 \(Wait for the next poll: GitHub's edit history is behind the issue/u)
  assert.equal(w.state().seen[1].updatedAt, T(0))
  w.hist[1].stamp = undefined
  out = await w.poll(NOW + 720_000)
  assert.deepEqual(out.errors, [])
  assert.equal(w.state().seen[1].updatedAt, iso(NOW + 360_000))
})

test("a change is news unless every new edit is a bot's: a person, a person before or after a bot, an unknown or deleted edit, an edit with no time or id, no new edit at all", async () => {
  const at = iso(NOW + 360_000)
  const cases = [
    ["a person", [personEdit("p", at)]],
    ["a person, then a bot", [personEdit("p", at), botEdit("b", at)]],
    ["a bot, then a person", [botEdit("b", at), personEdit("p", at)]],
    ["a person at the second of the last poll", [personEdit("p", T(0)), botEdit("b", at)]],
    ["an edit whose editor is gone", [{ id: "x", editedAt: at, deletedAt: null, editor: null }, botEdit("b", at)]],
    ["a deleted edit", [{ ...botEdit("d", at), deletedAt: at }]],
    ["an edit with no time", [botEdit("t", null)]],
    ["an edit with no id", [{ ...botEdit("i", at), id: null }]],
    ["an editor with no type or login", [{ id: "e", editedAt: at, deletedAt: null, editor: { login: null, type: null } }]],
    ["no new edit at all", []],
  ]
  for (const [name, extra] of cases) {
    const w = await editsWorld([ISSUE()])
    w.hist[1] = history(3, { extra: [] })
    await w.poll()
    w.hist[1].extra.push(...extra)
    w.change(1, NOW + 360_000, null)
    const out = await w.poll(NOW + 360_000)
    assert.equal(out.wakes.length, 1, name)
    assert.deepEqual(out.wakes[0].events.map((event) => event.why), ["title or body edited"], name)
  }
})

test("a title change is news with no history read; a record without a title is news; so is a reader that is not there", async () => {
  const w = await editsWorld([ISSUE()])
  w.hist[1] = history(3)
  await w.poll()
  w.issues[0] = issue(1, T(5), "Renamed", "health: 2")
  const out = await w.poll(NOW + 360_000)
  assert.deepEqual(out.wakes[0].events.map((event) => `${event.number} ${event.why}`), ["1 title or body edited"])
  assert.deepEqual(w.reads, [])
  const legacy = await editsWorld([ISSUE()])
  await legacy.poll()
  const stored = JSON.parse(readFileSync(legacy.paths.state, "utf8"))
  delete stored[DRAIN.repo].seen[1].title
  writeFileSync(legacy.paths.state, JSON.stringify(stored))
  legacy.hist[1] = history(3)
  legacy.change(1, NOW + 360_000, botEdit("b", iso(NOW + 360_000)))
  assert.equal((await legacy.poll(NOW + 360_000)).wakes.length, 1)
  const none = await world([ISSUE()])
  await none.poll()
  none.issues[0] = issue(1, T(5), "Health", "health: 2")
  assert.equal((await none.poll(NOW + 360_000)).wakes.length, 1)
})

test("who created the issue is no veto: on a bot-created issue a bot-only rewrite is quiet, a person's edit wakes, and so does a person's edit followed by a bot's", async () => {
  const mine = () => ({ ...ISSUE(), user: { login: BOT, type: "Bot" } })
  const setup = async () => {
    const w = await editsWorld([mine()])
    w.hist[1] = history(3)
    await w.poll()
    return w
  }
  const quiet = await setup()
  quiet.change(1, NOW + 360_000, botEdit("b1", iso(NOW + 360_000)))
  quiet.issues[0] = { ...quiet.issues[0], user: { login: BOT, type: "Bot" } }
  await quiet.poll(NOW + 360_000)
  assert.deepEqual(quiet.sent, [])
  assert.ok(quiet.reads.length > 0, "the history was read")
  const human = await setup()
  human.change(1, NOW + 360_000, personEdit("p1", iso(NOW + 360_000)))
  human.issues[0] = { ...human.issues[0], user: { login: BOT, type: "Bot" } }
  assert.equal((await human.poll(NOW + 360_000)).wakes.length, 1)
  const both = await setup()
  both.change(1, NOW + 300_000, personEdit("p1", iso(NOW + 300_000)))
  both.change(1, NOW + 360_000, botEdit("b1", iso(NOW + 360_000)))
  both.issues[0] = { ...both.issues[0], user: { login: BOT, type: "Bot" } }
  const out = await both.poll(NOW + 360_000)
  assert.deepEqual(out.wakes[0].events.map((event) => event.number), [1])
})

test("a bot's body edit does not hide the rest: a person's comment, an outside label, a reopen, a cross-reference and an assignment still wake", async () => {
  const quietEdit = async (setup) => {
    const w = await editsWorld([ISSUE()])
    w.hist[1] = history(3)
    await w.poll()
    w.change(1, NOW + 360_000, botEdit("n1", iso(NOW + 360_000)))
    setup(w)
    await w.poll(NOW + 360_000)
    return w
  }
  const quiet = await quietEdit(() => {})
  assert.deepEqual(quiet.sent, [])
  const comment = await quietEdit((w) => { w.comments = async () => [{ id: 7, body: "please look", updated_at: iso(NOW + 300_000), user: { login: "ari", type: "User" } }] })
  assert.match(comment.sent[0][1], /comment 7 by ari/u)
  const label = await quietEdit((w) => { w.events = async () => [{ ...labelEvent(iso(NOW + 300_000), "bug"), actor: { login: "ari" } }] })
  assert.match(label.sent[0][1], /labeled bug/u)
  const reopen = await quietEdit((w) => { w.events = async () => [lifecycle("reopened", iso(NOW + 300_000), "ari")] })
  assert.match(reopen.sent[0][1], /reopened/u)
  const reference = await quietEdit((w) => { w.timeline = async () => [{ event: "cross-referenced", created_at: iso(NOW + 300_000), source: { issue: { number: 9, repository_url: "https://api.github.com/repos/acme/other" } } }] })
  assert.match(reference.sent[0][1], /cross-reference from acme\/other#9/u)
  const assigned = await quietEdit((w) => { w.events = async () => [lifecycle("assigned", iso(NOW + 300_000), "ari", { assignee: { login: "dev" } })] })
  assert.match(assigned.sent[0][1], /assigned dev/u)
  const unassigned = await quietEdit((w) => { w.events = async () => [lifecycle("unassigned", iso(NOW + 300_000), "ari", { assignee: { login: "dev" } })] })
  assert.match(unassigned.sent[0][1], /unassigned dev/u)
  const nobody = await quietEdit((w) => { w.events = async () => [lifecycle("unassigned", iso(NOW + 300_000), "ari")] })
  assert.match(nobody.sent[0][1], /unassigned nobody/u)
  const opening = await quietEdit((w) => { w.issues[0] = { ...w.issues[0], created_at: iso(NOW + 299_000) }; w.events = async () => [lifecycle("assigned", iso(NOW + 300_000), "ari", { assignee: { login: "dev" } })] })
  assert.deepEqual(opening.sent, [], "an assignment made as the issue was opened is not news")
  const own = await quietEdit((w) => { w.comments = async () => [statusComment(8, iso(NOW + 300_000))] })
  assert.deepEqual(own.sent, [], "the drain's own comment still wakes nobody")
})

const editAnswer = (nodes, { total = nodes.length, next = false, prev = false, start = "s", end = "e", updatedAt = T(5), cost = 1, headers = {} } = {}) =>
  response({ data: { rateLimit: { cost }, repository: { issue: { updatedAt, userContentEdits: { totalCount: total, pageInfo: { hasNextPage: next, hasPreviousPage: prev, startCursor: start, endCursor: end }, nodes } } } } }, { headers })

test("editPage reads one page from the start or the end with the account's token, and keeps GraphQL's quota and cost apart from REST's", async () => {
  const calls = []
  const answers = [
    response([issue(1, "u1")], { headers: { "x-ratelimit-remaining": "4000", "x-ratelimit-limit": "5000", "x-ratelimit-reset": "1900000000", "x-ratelimit-resource": "core" } }),
    editAnswer([{ id: "E1", editedAt: T(5), deletedAt: null, editor: { __typename: "Bot", login: "app[bot]" } }, { id: "E2", editedAt: T(1), deletedAt: T(2), editor: null }], { total: 250, next: true, end: "after-2", cost: 2, headers: { "x-ratelimit-remaining": "4990", "x-ratelimit-limit": "5000", "x-ratelimit-reset": "1900000100", "x-ratelimit-resource": "graphql" } }),
    editAnswer([], { total: 250, prev: true, start: "before-1" }),
  ]
  const api = await connectGithub("maintainer", { spawn: () => ({ status: 0, stdout: "tok\n" }), fetchImpl: async (url, init) => { calls.push([url, init]); return answers.shift() }, env: { PATH: "/bin" }, login: "maintainer" })
  await api.openIssues("o/r")
  assert.equal(api.graphqlCost(), 1, "one call until a page says otherwise")
  const first = await api.editPage("o/r", 5)
  assert.equal(api.graphqlCost(), 2, "the cost GitHub charged for the page")
  assert.equal(calls[1][0], "https://api.github.com/graphql")
  assert.equal(calls[1][1].headers.Authorization, "Bearer tok")
  assert.deepEqual(JSON.parse(calls[1][1].body).variables, { owner: "o", name: "r", number: 5, cursor: null })
  assert.match(JSON.parse(calls[1][1].body).query, /userContentEdits\(first: 100, after: \$cursor\)/u)
  assert.deepEqual(first, {
    updatedAt: T(5), total: 250, hasMore: true, cursor: "after-2",
    edits: [{ id: "E1", editedAt: T(5), deletedAt: null, editor: { type: "Bot", login: "app[bot]" } }, { id: "E2", editedAt: T(1), deletedAt: T(2), editor: null }],
  })
  const last = await api.editPage("o/r", 5, { backward: true, cursor: "x" })
  assert.match(JSON.parse(calls[2][1].body).query, /userContentEdits\(last: 100, before: \$cursor\)/u)
  assert.equal(JSON.parse(calls[2][1].body).variables.cursor, "x")
  assert.deepEqual({ hasMore: last.hasMore, cursor: last.cursor }, { hasMore: true, cursor: "before-1" })
  assert.equal(api.quota().remaining, 4000)
  assert.equal(api.graphqlQuota().remaining, 4990)
  assert.equal(api.graphqlCost(), 1)
  assert.deepEqual(api.calls(), { total: 3, notModified: 0 })
})

test("editPage: a missing issue is null and a page that is not a connection has no edits; failures say why: HTTP errors, GraphQL errors, no data, a spent quota", async () => {
  const connect = (answer) => connectGithub("maintainer", { spawn: () => ({ status: 0, stdout: "tok" }), fetchImpl: async () => answer, env: { PATH: "/bin" }, login: "maintainer" })
  assert.equal(await (await connect(response({ data: { repository: { issue: null } } }))).editPage("o/r", 1), null)
  assert.deepEqual(await (await connect(response({ data: { repository: { issue: { updatedAt: T(1), userContentEdits: {} } } } }))).editPage("o/r", 1), { edits: null })
  await assert.rejects((await connect(response({}, { status: 502 }))).editPage("o/r", 1), /HTTP 502 for \/graphql/u)
  await assert.rejects((await connect(response({ errors: [{ message: "Something went wrong" }] }))).editPage("o/r", 1), /Something went wrong/u)
  await assert.rejects((await connect(response({ data: null }))).editPage("o/r", 1), /refused or unreadable/u)
  await assert.rejects((await connect(response({ errors: [null, {}] }))).editPage("o/r", 1), /refused or unreadable \(; \)/u)
  await assert.rejects((await connect({ ...response({}), json: async () => { throw new Error("not json") } })).editPage("o/r", 1), /refused or unreadable \(no data\)/u)
  assert.deepEqual((await (await connect(editAnswer([null, { editor: { __typename: null, login: null } }], { next: true }))).editPage("o/r", 1)).edits, [
    { id: null, editedAt: null, deletedAt: null, editor: null },
    { id: null, editedAt: null, deletedAt: null, editor: { type: null, login: null } },
  ])
  const limited = response({ errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }] }, { headers: { "x-ratelimit-reset": "1900000000" } })
  await assert.rejects((await connect(limited)).editPage("o/r", 1), (error) => error.code === "drains_rate_limited" && /GraphQL limit is used up/u.test(error.message))
  await assert.rejects((await connect(response({}, { status: 403, headers: { "x-ratelimit-remaining": "0" } }))).editPage("o/r", 1), (error) => error.rateLimited === true)
})

test("the state keeps GraphQL's quota beside REST's", async () => {
  const w = await world([issue(1, T(0))])
  const graphqlQuota = { remaining: 4990, limit: 5000, reset: Math.floor(NOW / 1000) + 600, at: new Date(NOW).toISOString() }
  w.api.graphqlQuota = () => graphqlQuota
  await w.poll()
  matches(w.state(), { graphqlQuota })
  assert.equal(w.state().quota, undefined)
})

test("edit histories that are unusable, behind, unexplained or already at a baseline's second are judged conservatively, and a failing issue is left for the next poll", async () => {
  const BASE = iso(NOW + 60_000)
  const based = async (issues = [ISSUE()], options, baseline = true) => {
    const w = await editsWorld(issues, options)
    for (const item of issues) w.hist[item.number] = history(3)
    await w.poll()
    if (baseline) {
      w.change(1, NOW + 60_000, botEdit("n0", BASE))
      await w.poll(NOW + 60_000)
    }
    return w
  }
  const pages = (w, answer) => { w.hist[1] = { count: 0, extra: [], total: 5, page: answer } }
  const old = (index) => botEdit(`o${index}`, iso(LONG_AGO + index * 1000))
  const n0 = botEdit("n0", BASE)
  const outcome = async (name, setup, wakes) => {
    const w = await based()
    w.change(1, NOW + 360_000, null)
    setup(w)
    const out = await w.poll(NOW + 360_000)
    assert.equal(out.wakes.length, wakes, name)
    return w
  }
  await outcome("a new bot edit in the baseline's own second", (w) => pages(w, () => ({ nodes: [old(0), old(1), old(2), n0, botEdit("x", BASE)], hasMore: false, cursor: "c" })), 0)
  await outcome("more new edits than the count allows", (w) => pages(w, () => ({ nodes: [old(0), botEdit("x", iso(NOW + 120_000)), botEdit("y", iso(NOW + 120_000))], hasMore: true, cursor: "c" })), 1)
  await outcome("a count that cannot be explained", (w) => pages(w, () => ({ nodes: [old(0), old(1), old(2), n0], hasMore: false, cursor: "c" })), 1)
  await outcome("an unreadable page", (w) => pages(w, () => ({ nodes: null, hasMore: true, cursor: "c" })), 1)
  await outcome("an edit that is not an object", (w) => pages(w, () => ({ nodes: [null], hasMore: true, cursor: "c" })), 1)
  let call = 0
  await outcome("edits that arrive while the history is read, which nothing explains", (w) => {
    pages(w, function () {
      call += 1
      this.total = call === 1 ? 5 : 6
      return { nodes: call === 1 ? [old(0)] : call === 2 ? [n0] : [old(0)], hasMore: call === 1, cursor: "c" }
    })
  }, 1)
  const lagging = await based()
  lagging.change(1, NOW + 360_000, botEdit("n", iso(NOW + 360_000)))
  lagging.hist[1].stamp = T(0)
  await lagging.poll(NOW + 360_000)
  assert.equal((await lagging.poll(NOW + 720_000)).errors.length, 1, "still behind: read again next poll")
  lagging.hist[1].stamp = undefined
  lagging.hist[1].page = () => ({ nodes: null, hasMore: true, cursor: "c" })
  assert.equal((await lagging.poll(NOW + 1_080_000)).wakes.length, 1, "an unreadable page after the lag is news")
  const limited = await outcome("a quota error from the page", (w) => { w.hist[1] = Object.assign(new Error("Wait for the quota to reset: used up"), { code: "drains_rate_limited" }) }, 0)
  assert.equal(limited.state().lastErrorCode, "drains_rate_limited")
  const bare = await based([ISSUE()], { limit: 25 }, false)
  bare.change(1, NOW + 360_000, botEdit("n", iso(NOW + 360_000)))
  delete bare.api.graphqlQuota
  delete bare.api.graphqlCost
  const held = await bare.poll(NOW + 360_000)
  assert.match(held.errors[0].error, /quota/u, "a connection that reports no quota is held by the last reading")
  const gone = await based([issue(1, T(0), "A", "health: 0"), issue(2, T(0), "B")], { limit: 26 }, false)
  gone.hist[1] = history(500_100)
  gone.change(1, NOW + 360_000, botEdit("n", iso(NOW + 360_000)))
  await gone.poll(NOW + 360_000)
  assert.ok(gone.state().scans[1])
  gone.issues.splice(0, 1)
  gone.change(2, NOW + 720_000, personEdit("p", iso(NOW + 720_000)))
  await gone.poll(NOW + 720_000)
  assert.equal(gone.state().scans[1], undefined, "a scan for an issue that is no longer changed is dropped")
  const many = await based([1, 2, 3, 4, 5].map((n) => issue(n, T(0), `I${n}`, "health: 0")), undefined, false)
  for (const n of [1, 2, 3, 4, 5]) {
    many.hist[n] = Object.assign(new Error("Check gh auth status, then try again: HTTP 502"), { code: "drains_check_gh_auth_status_then" })
    many.issues[n - 1] = { ...many.issues[n - 1], updated_at: iso(NOW + n * 60_000), body: `changed ${n}` }
  }
  many.issues.push(issue(9, iso(NOW + 600_000)))
  const out = await many.poll(NOW + 600_000)
  assert.match(out.errors[0].error, /5 issue\(s\) were left for it: .*\), …/u)
  assert.equal(many.state().cursor, iso(NOW + 600_000), "the cursor moves on")
  assert.deepEqual(many.state().leftovers, [1, 2, 3, 4, 5], "and each failure is read again by number")
})

test("a GitHub 5xx is asked once more and, if it persists, worded as the server's fault with no auth advice; a 401 is not retried and still says to check auth", async () => {
  const connect = (answers) => {
    const asked = []
    const fetchImpl = async (url) => { asked.push(url); return answers.shift() ?? response({}, { status: 599 }) }
    return connectGithub("maintainer", { spawn: () => ({ status: 0, stdout: "tok" }), fetchImpl, login: "maintainer" }).then((api) => ({ api, asked }))
  }
  for (const status of [500, 502, 503, 504]) {
    const { api, asked } = await connect([response({}, { status }), response({}, { status })])
    await assert.rejects(api.openIssues("o/r"), (error) => error.code === "drains_github_server_error" && error.status === status && new RegExp(`server answered HTTP ${status} for /repos/o/r/issues`, "u").test(error.message) && !/gh auth/u.test(error.message))
    assert.equal(asked.length, 2, `${status}: exactly one retry`)
    assert.equal(api.calls().total, 2)
  }
  const recovers = await connect([response({}, { status: 502 }), response([])])
  assert.deepEqual(await recovers.api.openIssues("o/r"), [])
  assert.equal(recovers.asked.length, 2)
  const refused = await connect([response({}, { status: 401 })])
  await assert.rejects(refused.api.openIssues("o/r"), (error) => error.code === "drains_check_gh_auth_status_then" && /Check gh auth status/u.test(error.message))
  assert.equal(refused.asked.length, 1, "a refused credential is not retried")
  const graph = await connect([response({}, { status: 503 }), response({}, { status: 503 })])
  await assert.rejects(graph.api.editPage("o/r", 1), (error) => error.code === "drains_github_server_error" && /for \/graphql/u.test(error.message))
  assert.equal(graph.asked.length, 2)
  const bad = await connect([response({}, { status: 401 })])
  await assert.rejects(bad.api.editPage("o/r", 1), (error) => error.code === "drains_check_gh_auth_status_then")
  assert.equal(bad.asked.length, 1)
})

test("a persistent 5xx is recorded as the drain's last error, wakes nobody and leaves what was seen as it was", async () => {
  const w = await world([issue(1, T(0))])
  await w.poll()
  const before = JSON.stringify(w.state().seen)
  w.api.changedIssues = async () => { throw Object.assign(new Error("Wait for the next poll: GitHub's server answered HTTP 502 for /repos/acme/widgets/issues (asked twice); this usually clears on its own and needs nothing from you"), { code: "drains_github_server_error", status: 502 }) }
  const out = await w.poll(NOW + 360_000)
  assert.deepEqual(out.wakes, [])
  assert.equal(out.errors[0].code, "drains_github_server_error")
  assert.match(out.errors[0].error, /server answered HTTP 502/u)
  assert.equal(w.state().lastErrorCode, "drains_github_server_error")
  assert.equal(JSON.stringify(w.state().seen), before)
})

test("only a 401 is worded as a credential problem; other refusals and an unreadable GraphQL answer are not, and none is retried", async () => {
  const connect = (answers) => {
    const asked = []
    const fetchImpl = async (url) => { asked.push(url); return answers.shift() ?? response({}, { status: 599 }) }
    return connectGithub("maintainer", { spawn: () => ({ status: 0, stdout: "tok" }), fetchImpl, login: "maintainer" }).then((api) => ({ api, asked }))
  }
  for (const status of [403, 404, 422]) {
    const { api, asked } = await connect([response({}, { status }), response([])])
    await assert.rejects(api.openIssues("o/r"), (error) => error.code === "drains_github_refused" && error.status === status && !/gh auth/u.test(error.message))
    assert.equal(asked.length, 1, `${status} is not retried`)
  }
  const graph = await connect([response({ errors: [{ message: "Field 'x' doesn't exist" }] })])
  await assert.rejects(graph.api.editPage("o/r", 1), (error) => error.code === "drains_graphql_failed" && !/gh auth/u.test(error.message) && /Field 'x'/u.test(error.message))
  const forbidden = await connect([response({}, { status: 403 })])
  await assert.rejects(forbidden.api.editPage("o/r", 1), (error) => error.code === "drains_github_refused" && !/gh auth/u.test(error.message))
  assert.equal(forbidden.asked.length, 1)
  const unauthorized = await connect([response({}, { status: 401 })])
  await assert.rejects(unauthorized.api.openIssues("o/r"), (error) => error.code === "drains_check_gh_auth_status_then" && /token was refused/u.test(error.message))
})

// ── Bounded history reads (#1798): a fake GitHub over HTTP that serves oldest-first pages and counts the real requests ──

function historyGithub({ histories, issues }) {
  const log = []
  const failures = new Set()
  const page = (list, url) => {
    const number = Number(new URL(url).searchParams.get("page"))
    const last = Math.max(1, Math.ceil(list.length / 100))
    const link = [number < last ? `<https://api.github.com/x?page=${number + 1}>; rel="next"` : null, last > 1 ? `<https://api.github.com/x?per_page=100&page=${last}>; rel="last"` : null].filter(Boolean).join(", ")
    return response(list.slice((number - 1) * 100, number * 100), { link: link || null })
  }
  const fetchImpl = async (url) => {
    const { pathname, searchParams } = new URL(url)
    if (pathname === "/graphql") return response({ data: {} })
    if (pathname.endsWith("/git/matching-refs/ouro-claims/")) return response([])
    log.push(`${pathname}?page=${searchParams.get("page")}`)
    const [, , , , , number, kind] = pathname.split("/")
    if (failures.has(`${kind}:${searchParams.get("page")}`)) return response({}, { status: 502 })
    if (pathname === "/repos/o/r/issues") {
      const since = searchParams.get("since")
      return response(issues().filter((item) => searchParams.get("state") === "all" ? !since || item.updated_at >= since : item.state === "open"))
    }
    if (kind === "comments") return page(histories[number].comments.filter((item) => item.updated_at >= (searchParams.get("since") ?? "")), url)
    return page(histories[number][kind], url)
  }
  const history = () => log.filter((line) => /\/issues\/\d+\/(events|timeline|comments)/u.test(line))
  return { fetchImpl, log, history, failures }
}

const linked = (created_at, number, repo = "other/repo") => ({ event: "cross-referenced", created_at, source: { issue: { number, repository_url: `https://api.github.com/repos/${repo}` } } })

test("history reads follow what is new, not how long the issue's history is, and a failed read keeps its wake pending", async () => {
  const at = (index) => new Date(Date.parse("2026-11-01T00:00:00Z") + index * 60_000).toISOString().replace(".000", "")
  const noise = (count) => Array.from({ length: count }, (_, index) => ({ id: index, event: "milestoned", created_at: at(index) }))
  const long = { comments: [], events: noise(450), timeline: noise(450) }
  const state = { open: [{ number: 7, title: "Long", body: "b", state: "open", updated_at: at(500) }], closed: { number: 9, title: "Done", body: "b", state: "closed", updated_at: at(500) } }
  const world = historyGithub({ histories: { 3: { comments: [] }, 7: long, 9: { comments: [], events: noise(450), timeline: noise(450) } }, issues: () => [...state.open, ...(state.closed ? [state.closed] : [])] })
  const connect = (account, { login }) => connectGithub(account, { spawn: () => ({ status: 0, stdout: "tok" }), fetchImpl: world.fetchImpl, env: { PATH: "/bin" }, login })
  const states = {}
  const drain = { repo: "o/r", account: "maintainer", session: "s" }
  const poll = async (minutes) => {
    world.log.length = 0
    await pollDrain(drain, states, { connect, now: NOW + minutes * 60_000 })
    return states["o/r"]
  }
  await poll(0)
  assert.equal(states["o/r"].seeded, true)

  // The issue is closed afterwards and keeps changing: its history is never read.
  state.closed = { ...state.closed, updated_at: at(510) }
  await poll(1)
  assert.deepEqual(world.history(), [], "a closed issue's history is not read")

  // A change with nothing news in it: the newest page of the events and of the timeline is read, not all five of each.
  const since = at(500)
  long.events.push({ id: 900, event: "milestoned", created_at: at(520) })
  long.timeline.push(...[{ event: "commented", created_at: at(520) }, linked(at(521), 3)])
  state.open = [{ ...state.open[0], updated_at: at(521) }]
  world.failures.add("timeline:5")
  const failed = await poll(2)
  const failedReads = world.history()
  assert.ok(failedReads.every((line) => /page=[15]$/u.test(line)) && failedReads.some((line) => line.includes("/timeline?page=5")), `reads stay at the ends of the lists: ${failedReads}`)
  assert.equal(failed.seen[7].updatedAt, since, "the marker stays where it was, so the same change is judged again")
  assert.match(failed.lastError, /left for it/u)
  assert.equal(failed.pending.length, 0, "a read that failed is not a quiet success")

  world.failures.clear()
  const recovered = await poll(3)
  assert.equal(world.log.some((line) => line.includes("/repos/other/repo/issues/3/comments") && !line.endsWith("page=1")), false)
  const reads = world.history()
  assert.deepEqual(reads, ["comments?page=1", "events?page=1", "events?page=5", "timeline?page=1", "timeline?page=5"].map((tail) => `/repos/o/r/issues/7/${tail}`).concat(["/repos/o/r/issues/7/comments?page=1", "/repos/other/repo/issues/3/comments?page=1"]), "the first and last page of each list, never the pages between, then one page of comments to tell whose cross-reference it is")
  assert.equal(recovered.pending.length, 1)
  assert.match(recovered.pending[0].why, /cross-reference from other\/repo#3/u)
  assert.equal(recovered.seen[7].updatedAt, at(521))
  assert.equal(recovered.lastError, undefined)
})

test("recent reads stop at the first page that reaches back far enough, and read whole a list whose end GitHub does not name", async () => {
  const urls = []
  const stamped = Array.from({ length: 250 }, (_, index) => ({ id: index, created_at: new Date(Date.parse("2026-11-01T00:00:00Z") + index * 60_000).toISOString() }))
  const serve = (named) => async (url) => {
    urls.push(url)
    const number = Number(new URL(url).searchParams.get("page"))
    const link = [number < 3 ? `<https://api.github.com/x?page=${number + 1}>; rel="next"` : null, named ? '<https://api.github.com/x?per_page=100&page=3>; rel="last"' : null].filter(Boolean).join(", ")
    return response(stamped.slice((number - 1) * 100, number * 100), { link: link || null })
  }
  const connect = (named) => connectGithub("maintainer", { spawn: () => ({ status: 0, stdout: "tok" }), fetchImpl: serve(named), env: { PATH: "/bin" }, login: "maintainer" })
  const since = stamped[150].created_at
  const named = await connect(true)
  assert.equal((await named.issueEvents("o/r", 5, since)).length, 150, "pages 2 and 3 reach back to the time; page 1 is not read again")
  assert.deepEqual(urls.map((url) => new URL(url).searchParams.get("page")), ["1", "3", "2"])
  urls.length = 0
  const unnamed = await connect(false)
  assert.equal((await unnamed.timeline("o/r", 5, since)).length, 250)
  assert.deepEqual(urls.map((url) => new URL(url).searchParams.get("page")), ["1", "1", "2", "3"], "no `last` link: the whole list, as before")
  urls.length = 0
  assert.equal((await named.comments("o/r", 5, "1970-01-01T00:00:00Z", (page) => page.some((item) => item.id === 150))).length, 150)
  assert.deepEqual(urls.map((url) => new URL(url).searchParams.get("page")), ["1", "3", "2"], "a bot comment's previous one is found without reading the oldest pages")
  urls.length = 0
  assert.equal((await named.issueEvents("o/r", 5, "1970-01-01T00:00:00Z")).length, 250, "a time older than the whole list reads all of it, page 1 from the first answer")
  assert.deepEqual(urls.map((url) => new URL(url).searchParams.get("page")), ["1", "3", "2"])
})

test("a reopen by the drain's own claim is still recognised when the claim sits on the page before the last one read", async () => {
  const at = (index) => new Date(Date.parse("2026-11-01T00:00:00Z") + index * 1000).toISOString().replace(".000", "")
  const events = Array.from({ length: 201 }, (_, index) => ({ id: index, event: "milestoned", created_at: at(index) }))
  // Page 2 ends with the drain's claim; page 3 starts with an old event (the revision's second), so the last page alone reaches back to the revision.
  events[199] = { id: 199, event: "labeled", label: { name: "drain:claimed" }, actor: { login: "maintainer" }, created_at: at(199) }
  events.push({ id: 500, event: "reopened", actor: { login: "maintainer" }, created_at: at(230) })
  const world = historyGithub({ histories: { 7: { comments: [], events, timeline: [] } }, issues: () => [{ number: 7, title: "T", body: "b", state: "open", updated_at: at(231) }] })
  const connect = (account, { login }) => connectGithub(account, { spawn: () => ({ status: 0, stdout: "tok" }), fetchImpl: world.fetchImpl, env: { PATH: "/bin" }, login })
  const states = { "o/r": { seeded: true, seen: { 7: { updatedAt: at(200), digest: createHash("sha1").update("T\nb").digest("hex").slice(0, 16), title: "T" } }, pending: [], turns: [] } }
  await pollDrain({ repo: "o/r", account: "maintainer", session: "s" }, states, { connect, now: Date.parse(at(240)) })
  assert.equal(states["o/r"].lastError, undefined)
  assert.deepEqual(states["o/r"].pending, [], "the claim one minute before the reopen is found on page 2, so the reopen is the drain's own")
  assert.ok(world.history().some((line) => line.endsWith("events?page=2")))
})

test("recent follows the link on the last page it was told of, so an item added to a new page after the first answer is still read", async () => {
  const urls = []
  const stamped = Array.from({ length: 350 }, (_, index) => ({ id: index, created_at: new Date(Date.parse("2026-11-01T00:00:00Z") + index * 60_000).toISOString() }))
  const fetchImpl = async (url) => {
    urls.push(url)
    const number = Number(new URL(url).searchParams.get("page"))
    // The first answer names page 3 as the last; by the time page 3 is read, page 4 exists.
    const link = [number < 4 ? `<https://api.github.com/x?page=${number + 1}>; rel="next"` : null, `<https://api.github.com/x?per_page=100&page=${number === 1 ? 3 : 4}>; rel="last"`].filter(Boolean).join(", ")
    return response(stamped.slice((number - 1) * 100, number * 100), { link })
  }
  const api = connectGithub("maintainer", { spawn: () => ({ status: 0, stdout: "tok" }), fetchImpl, env: { PATH: "/bin" }, login: "maintainer" })
  const items = await (await api).timeline("o/r", 5, stamped[250].created_at)
  assert.ok(items.some((item) => item.id === 349), "the reference on page 4 is read")
  assert.deepEqual(urls.map((url) => new URL(url).searchParams.get("page")), ["1", "3", "4"], "page 3 reaches back far enough, so page 2 is not read")
})

test("a cross-reference is attributed from the end of a long comment history, and an unreadable comment page never hides it", async () => {
  const at = (index) => new Date(Date.parse("2026-11-01T00:00:00Z") + index * 1000).toISOString().replace(".000", "")
  const comments = Array.from({ length: 150 }, (_, index) => ({ id: index, user: { login: "someone" }, body: "hi", created_at: at(index), updated_at: at(index) }))
  comments[120] = { ...comments[120], user: { login: "maintainer" }, body: "<!-- ouro-drain-status --> working on #99" }
  const world = historyGithub({ histories: { 3: { comments: [] }, 7: { comments, events: [], timeline: [linked(at(300), 3)] } }, issues: () => [{ number: 7, title: "T", body: "b", state: "open", updated_at: at(301) }] })
  const connect = (account, { login }) => connectGithub(account, { spawn: () => ({ status: 0, stdout: "tok" }), fetchImpl: world.fetchImpl, env: { PATH: "/bin" }, login })
  const run = async () => {
    world.log.length = 0
    const states = { "o/r": { seeded: true, seen: { 7: { updatedAt: at(200), digest: createHash("sha1").update("T\nb").digest("hex").slice(0, 16), title: "T" } }, pending: [], turns: [] } }
    await pollDrain({ repo: "o/r", account: "maintainer", session: "s" }, states, { connect, now: Date.parse(at(310)) })
    return states["o/r"]
  }
  const read = await run()
  assert.match(read.pending[0]?.why ?? "", /cross-reference from other\/repo#3/u)
  assert.ok(world.history().includes("/repos/o/r/issues/7/comments?page=2"), "the own-comment lookup starts at the last page")
  world.failures.add("comments:2")
  const failed = await run()
  assert.match(failed.pending[0]?.why ?? "", /cross-reference from other\/repo#3/u, "a comment page that cannot be read is not evidence the drain caused the reference")
})

test("a bot comment that repeats the bot's previous one is noise, found by reading the comment history from its end", async () => {
  const at = (index) => new Date(Date.parse("2026-11-01T00:00:00Z") + index * 1000).toISOString().replace(".000", "")
  const comments = Array.from({ length: 150 }, (_, index) => ({ id: index, user: { login: "ci[bot]", type: "Bot" }, body: "build passed", created_at: at(index), updated_at: at(index) }))
  const world = historyGithub({ histories: { 7: { comments, events: [], timeline: [] } }, issues: () => [{ number: 7, title: "T", body: "b", state: "open", updated_at: at(251) }] })
  const connect = (account, { login }) => connectGithub(account, { spawn: () => ({ status: 0, stdout: "tok" }), fetchImpl: world.fetchImpl, env: { PATH: "/bin" }, login })
  const states = { "o/r": { seeded: true, seen: { 7: { updatedAt: at(125), digest: createHash("sha1").update("T\nb").digest("hex").slice(0, 16), title: "T" } }, pending: [], turns: [] } }
  await pollDrain({ repo: "o/r", account: "maintainer", session: "s" }, states, { connect, now: Date.parse(at(260)) })
  assert.equal(states["o/r"].lastError, undefined)
  assert.deepEqual(states["o/r"].pending, [])
  const commentReads = world.history().filter((line) => line.includes("/issues/7/comments"))
  assert.ok(commentReads.length <= 3, `the 24 repeated bot comments share one bounded lookup, not one each: ${commentReads.length} comment requests`)
})

test("repeated bot comments from two authors each find their own previous comment, reading further back when the shared tail lacks it", async () => {
  const at = (index) => new Date(Date.parse("2026-11-01T00:00:00Z") + index * 1000).toISOString().replace(".000", "")
  const run = async (newBody) => {
    const comments = Array.from({ length: 150 }, (_, index) => ({ id: index, user: { login: "ci[bot]", type: "Bot" }, body: "build passed", created_at: at(index), updated_at: at(index) }))
    // ci-two's only earlier comment (99) is on page 1, which the page-2 tail read does not reach; its new comment is the last one.
    comments[99] = { ...comments[99], user: { login: "ci-two[bot]", type: "Bot" }, body: "other" }
    comments[149] = { ...comments[149], user: { login: "ci-two[bot]", type: "Bot" }, body: newBody }
    const world = historyGithub({ histories: { 7: { comments, events: [], timeline: [] } }, issues: () => [{ number: 7, title: "T", body: "b", state: "open", updated_at: at(251) }] })
    const connect = (account, { login }) => connectGithub(account, { spawn: () => ({ status: 0, stdout: "tok" }), fetchImpl: world.fetchImpl, env: { PATH: "/bin" }, login })
    const states = { "o/r": { seeded: true, seen: { 7: { updatedAt: at(125), digest: createHash("sha1").update("T\nb").digest("hex").slice(0, 16), title: "T" } }, pending: [], turns: [] } }
    await pollDrain({ repo: "o/r", account: "maintainer", session: "s" }, states, { connect, now: Date.parse(at(260)) })
    return { pending: states["o/r"].pending }
  }
  const quiet = await run("other")
  assert.deepEqual(quiet.pending, [], "repeating its own previous text is quiet, found on the older page")
  const wakes = await run("build passed")
  assert.match(wakes.pending[0]?.why ?? "", /comment 149 by ci-two\[bot\]/u, "it matches the other author's previous text, not its own")
})

test("a person's body edit leaves a baseline, so the next body change on a long history reads a page or two, not the whole history again (#1798)", async () => {
  const w = await editsWorld([ISSUE()])
  w.hist[1] = history(30_000, { order: "asc" })
  await w.poll()
  const reads = []
  const step = async (k, edit) => {
    const at = NOW + k * 360_000
    const before = w.reads.length
    w.change(1, at, edit)
    const { wakes } = await w.poll(at)
    reads.push(w.reads.length - before)
    return wakes.length
  }
  assert.deepEqual([
    await step(1, personEdit("h1", iso(NOW + 360_000))),
    await step(2, botEdit("b2", iso(NOW + 720_000))),
    await step(3, personEdit("h3", iso(NOW + 1_080_000))),
    await step(4, botEdit("b4", iso(NOW + 1_440_000))),
  ], [1, 0, 1, 0])
  assert.ok(reads.slice(1).every((count) => count <= 4), `later changes read a few pages, got ${reads}`)
  assert.equal(w.state().seen[1].edits.total, 30_004)
})

test("a newest-first history is cheap without a baseline, and still wakes for what a person edited before (#1798)", async () => {
  const w = await editsWorld([ISSUE()])
  w.hist[1] = history(30_000, { order: "desc" })
  await w.poll()
  w.change(1, NOW + 360_000, personEdit("h1", iso(NOW + 360_000)))
  assert.equal((await w.poll(NOW + 360_000)).wakes.length, 1)
  const before = w.reads.length
  w.change(1, NOW + 720_000, botEdit("b2", iso(NOW + 720_000)))
  await w.poll(NOW + 720_000)
  assert.ok(w.reads.length - before <= 4)
})

test("a person's edit found early leaves no baseline that hides one that was not read (#1798)", async () => {
  const w = await editsWorld([ISSUE()])
  const h = history(250, { order: "asc" })
  const old = h.at.bind(h)
  // The first page reaches h1, the issue's own edit; a later person's edit h2 sits unread on a middle page.
  h.at = (index) => (index === 0 ? personEdit("h1", iso(NOW + 360_000)) : index === 150 ? personEdit("h2", iso(NOW + 400_000)) : old(index))
  w.hist[1] = h
  await w.poll()
  w.change(1, NOW + 360_000, personEdit("h1", iso(NOW + 360_000)))
  assert.equal((await w.poll(NOW + 360_000)).wakes.length, 1)
  const baseline = w.state().seen[1].edits
  h.extra.push(botEdit("b4", iso(NOW + 720_000)))
  w.change(1, NOW + 720_000, null)
  // The missed news comes first: a baseline that hides h2 lets the later bot edit pass as quiet.
  assert.equal((await w.poll(NOW + 720_000)).wakes.length, 1)
  assert.equal(baseline, undefined)
})

test("a person's edit with no id or time is news and leaves no baseline (#1798)", async () => {
  const w = await editsWorld([ISSUE()])
  w.hist[1] = history(3, { extra: [{ id: null, editedAt: iso(NOW + 360_000), deletedAt: null, editor: { type: "User", login: "ari" } }] })
  await w.poll()
  w.change(1, NOW + 360_000, null)
  assert.equal((await w.poll(NOW + 360_000)).wakes.length, 1)
  assert.equal(w.state().seen[1].edits, undefined)
})

test("connectGithub names the login and token together without holding the token, and a rate limit keeps what GitHub said about coming back", async () => {
  const spawn = () => ({ status: 0, stdout: "fake-token-x\n" })
  const limited = response({}, { status: 429, headers: { "retry-after": "90", "x-ratelimit-reset": "2000" } })
  const api = await connectGithub("a", { spawn, fetchImpl: async () => limited, login: "a", env: { PATH: "/bin", MS_DESK_QUOTA: "off" } })
  assert.equal(api.credentialEpoch, createHash("sha256").update("a\0fake-token-x").digest("hex"))
  assert.ok(!api.credentialEpoch.includes("fake-token-x"))
  await assert.rejects(api.get("/repos/o/r"), (error) => error.code === "drains_rate_limited" && error.retryAfterMs === 90_000 && error.resetAt === 2_000_000)
})

test("a drain with everySeconds is polled no more often than that, and a bad value is refused", async () => {
  const w = await world([issue(1, "2026-11-13T01:00:00Z")])
  writeFileSync(w.paths.config, JSON.stringify({ drains: [{ repo: "o/r", account: "maintainer", session: "s", everySeconds: 180 }] }))
  let opened = 0
  w.api.openIssues = async () => { opened += 1; return w.issues }
  w.api.quota = () => ({ remaining: 900, limit: 5000, reset: (NOW + HOUR) / 1000, at: new Date(NOW).toISOString() })
  w.api.calls = () => ({ total: 1, notModified: 0 })
  await w.poll(NOW)
  assert.equal(opened, 1)
  const skipped = await w.poll(NOW + 60_000)
  assert.equal(skipped.calls, 0)
  assert.match(skipped.status[0], /used 0 calls/u)
  assert.equal((await w.poll(NOW + 125_000)).calls, 0)
  assert.equal(opened, 1)
  await w.poll(NOW + 175_000)
  assert.equal(opened, 2)
  assert.throws(() => parseDrainConfig(JSON.stringify({ drains: [{ repo: "o/r", session: "s", everySeconds: 5 }] })), /everySeconds/u)
})

test("a read held locally under the quota floor is marked held and keeps the rate-limit error; a real 429 is not marked held", async (t) => {
  const quotaDir = mkdtempSync(path.join(os.tmpdir(), "held-read-"))
  t.after(() => removeTreeSync(quotaDir))
  const now = Math.floor(Date.now() / 1000)
  writeFileSync(path.join(quotaDir, "personal.rate"), `100 ${now + 3600} 5000 ${now}\n`)
  const connect = (answer, sent) => connectGithub("ari", { spawn: () => ({ status: 0, stdout: "tok\n" }), fetchImpl: async () => { sent.push(1); return answer }, login: "ari", pauseMs: 0, env: { PATH: "/bin", MS_DESK_QUOTA_DIR: quotaDir } })
  const sent = []
  await assert.rejects((await connect(response([]), sent)).changedIssues("o/r", "2026-11-13T00:58:00Z"), (error) => error.held === true && error.code === "drains_rate_limited" && error.status === 429 && error.rateLimited === true)
  assert.equal(sent.length, 0, "a held read sends nothing")
  writeFileSync(path.join(quotaDir, "personal.rate"), `4000 ${now + 3600} 5000 ${now}\n`)
  await assert.rejects((await connect(response({}, { status: 429, headers: { "retry-after": "60" } }), sent)).changedIssues("o/r", "2026-11-13T00:58:00Z"), (error) => error.status === 429 && error.rateLimited === true && error.held === undefined)
  assert.ok(sent.length >= 1)
})

test("ghCliEnv keeps Windows Path/PATH intact without POSIX prefixes and strips ambient gh overrides case-insensitively on Windows", () => {
  const win = ghCliEnv({ Path: "C:\\Program Files\\GitHub CLI;C:\\Windows\\System32", Gh_Token: "a", GITHUB_TOKEN: "b", gh_enterprise_token: "c", Gh_Host: "d", KEEP: "ok" }, "win32")
  assert.deepEqual(win, { Path: "C:\\Program Files\\GitHub CLI;C:\\Windows\\System32", KEEP: "ok" })
  const posix = ghCliEnv({ PATH: "/usr/bin", GH_TOKEN: "a", GITHUB_TOKEN: "b", GH_ENTERPRISE_TOKEN: "c", GH_HOST: "d", gh_token: "keep-lower", KEEP: "ok" }, "linux")
  assert.deepEqual(posix, { PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin", gh_token: "keep-lower", KEEP: "ok" })
  assert.equal(ghCliEnv({}, "linux").PATH, "/opt/homebrew/bin:/usr/local/bin")
})

test("comment-history lookbacks stop after three newest pages on a long issue, reuse an exhausted tail, and match recently edited status comments without extra reads (#1798)", async () => {
  const at = (index) => new Date(Date.parse("2026-11-01T00:00:00Z") + index * 1000).toISOString().replace(".000", "")
  const baseComments = () => Array.from({ length: 2300 }, (_, index) => ({ id: index + 1, user: { login: "someone" }, body: "hi", created_at: at(index), updated_at: at(index) }))
  const runCase = async ({ comments, timeline = [], updatedAt, since }) => {
    const world = historyGithub({ histories: { 3: { comments: [] }, 4: { comments: [] }, 7: { comments, events: [], timeline } }, issues: () => [{ number: 7, title: "Long", body: "b", state: "open", updated_at: updatedAt }] })
    const connect = (account, { login }) => connectGithub(account, { spawn: () => ({ status: 0, stdout: "tok" }), fetchImpl: world.fetchImpl, env: { PATH: "/bin" }, login })
    const states = { "o/r": { seeded: true, seen: { 7: { updatedAt: since, digest: createHash("sha1").update("Long\nb").digest("hex").slice(0, 16), title: "Long" } }, pending: [], turns: [] } }
    await pollDrain({ repo: "o/r", account: "maintainer", session: "s" }, states, { connect, now: Date.parse(updatedAt) + 10_000 })
    return { state: states["o/r"], commentReads: world.history().filter((line) => line.includes("/issues/7/comments")) }
  }

  // First comment by a new bot on a 23-page issue: stops after page 1 + newest 3 pages instead of walking all 23 pages.
  const firstBot = baseComments()
  firstBot.push({ id: 2301, user: { login: "new-ci[bot]", type: "Bot" }, body: "build failed", created_at: at(2500), updated_at: at(2500) })
  const botRun = await runCase({ comments: firstBot, updatedAt: at(2500), since: at(2400) })
  assert.match(botRun.state.pending[0]?.why ?? "", /comment 2301 by new-ci\[bot\]/u)
  assert.deepEqual(botRun.commentReads, ["/repos/o/r/issues/7/comments?page=1", "/repos/o/r/issues/7/comments?page=1", "/repos/o/r/issues/7/comments?page=24", "/repos/o/r/issues/7/comments?page=23", "/repos/o/r/issues/7/comments?page=22"])

  // Two cross-references on a 23-page issue where the first is self-caused on its source and the second is external: the tail is read once (capped at 3 newest pages) and reused.
  const xrefComments = baseComments()
  const xrefWorld = historyGithub({
    histories: {
      3: { comments: [{ id: 1, user: { login: "maintainer" }, body: `${DRAIN_STATUS_MARKER} see #7`, created_at: at(2500), updated_at: at(2500) }] },
      4: { comments: [] },
      7: { comments: xrefComments, events: [], timeline: [linked(at(2500), 3), linked(at(2501), 4)] },
    },
    issues: () => [{ number: 7, title: "Long", body: "b", state: "open", updated_at: at(2502) }],
  })
  const xrefStates = { "o/r": { seeded: true, seen: { 7: { updatedAt: at(2400), digest: createHash("sha1").update("Long\nb").digest("hex").slice(0, 16), title: "Long" } }, pending: [], turns: [] } }
  await pollDrain({ repo: "o/r", account: "maintainer", session: "s" }, xrefStates, { connect: (account, { login }) => connectGithub(account, { spawn: () => ({ status: 0, stdout: "tok" }), fetchImpl: xrefWorld.fetchImpl, env: { PATH: "/bin" }, login }), now: Date.parse(at(2510)) })
  assert.match(xrefStates["o/r"].pending[0]?.why ?? "", /cross-reference from other\/repo#4/u)
  assert.deepEqual(xrefWorld.history().filter((line) => line.includes("/issues/7/comments")), ["/repos/o/r/issues/7/comments?page=1", "/repos/o/r/issues/7/comments?page=1", "/repos/o/r/issues/7/comments?page=23", "/repos/o/r/issues/7/comments?page=22", "/repos/o/r/issues/7/comments?page=21"])

  // An intake status comment on page 1 edited during this poll window to name the source is matched from the already-fetched `since` comments with zero history reads.
  const editedOld = baseComments()
  editedOld[0] = { id: 1, user: { login: "maintainer" }, body: `${DRAIN_STATUS_MARKER} opened other/repo#3`, created_at: at(0), updated_at: at(2500) }
  const editedRun = await runCase({ comments: editedOld, timeline: [linked(at(2500), 3)], updatedAt: at(2501), since: at(2400) })
  assert.deepEqual(editedRun.state.pending, [])
  assert.deepEqual(editedRun.commentReads, ["/repos/o/r/issues/7/comments?page=1"])

  // A status comment from an earlier poll (updated before `since`) on the newest page is found from the tail without reading older pages.
  const priorTail = baseComments()
  priorTail[2250] = { id: 2251, user: { login: "maintainer" }, body: `${DRAIN_STATUS_MARKER} tracking other/repo#3`, created_at: at(2250), updated_at: at(2250) }
  const priorRun = await runCase({ comments: priorTail, timeline: [linked(at(2500), 3)], updatedAt: at(2501), since: at(2400) })
  assert.deepEqual(priorRun.state.pending, [])
  assert.deepEqual(priorRun.commentReads, ["/repos/o/r/issues/7/comments?page=1", "/repos/o/r/issues/7/comments?page=1", "/repos/o/r/issues/7/comments?page=23"])
})

test("a rolling 100-edit GitHub userContentEdits window stays quiet on repeated bot edits, wakes safely on person edits or eviction, and re-reads after lag (#1798)", async () => {
  const w = await editsWorld([ISSUE()])
  // Simulate GitHub's real Issue.userContentEdits: newest-first rolling window capped at 100 nodes (`totalCount: 100`, `hasNextPage: false`).
  let edits = Array.from({ length: 100 }, (_, i) => botEdit(`old-${99 - i}`, iso(LONG_AGO + (99 - i) * 1000)))
  let stamp = null
  const pushRolling = (edit) => {
    edits = [edit, ...edits].slice(0, 100)
  }
  w.hist[1] = {
    count: 0,
    extra: [],
    get total() { return edits.length },
    get stamp() { return stamp },
    page: () => ({ nodes: edits, hasMore: false, cursor: "c0" }),
  }
  await w.poll()

  // Cold pass establishes the baseline at total=100; the next two bot edits keep total=100 as older edits roll off and stay quiet in 1 read each.
  for (const [k, id] of [[1, "b1"], [2, "b2"], [3, "b3"]]) {
    const at = NOW + k * 360_000
    const before = w.reads.length
    pushRolling(botEdit(id, iso(at)))
    w.change(1, at, null)
    const out = await w.poll(at)
    assert.deepEqual(out.wakes, [], `bot edit ${id} on rolling 100-edit window stays quiet`)
    assert.equal(w.reads.length - before, 1, `bot edit ${id} costs one GraphQL read`)
    assert.deepEqual(w.state().seen[1].edits, { total: 100, at: iso(at), tail: [id] })
  }

  // A person's edit on the rolling window wakes and updates the baseline, so the following bot edit stays quiet.
  const hAt = NOW + 4 * 360_000
  pushRolling(personEdit("h4", iso(hAt)))
  w.change(1, hAt, null)
  assert.equal((await w.poll(hAt)).wakes.length, 1)
  assert.deepEqual(w.state().seen[1].edits, { total: 100, at: iso(hAt), tail: ["h4"] })
  const b5At = NOW + 5 * 360_000
  pushRolling(botEdit("b5", iso(b5At)))
  w.change(1, b5At, null)
  assert.equal((await w.poll(b5At)).wakes.length, 0)

  // Lag on a rolling window restarts the pass instead of trusting the unchanged totalCount, so a person's edit arriving during lag is never missed.
  const lagAt = NOW + 6 * 360_000
  pushRolling(botEdit("b6", iso(lagAt)))
  stamp = iso(b5At)
  w.change(1, lagAt, null)
  assert.equal((await w.poll(lagAt)).errors.length, 1)
  assert.equal(w.state().scans[1].lag, undefined)
  pushRolling(personEdit("h6", iso(lagAt + 1000)))
  stamp = iso(lagAt + 1000)
  assert.equal((await w.poll(lagAt + 60_000)).wakes.length, 1)

  // If 100+ edits roll the previous baseline's tail out of the window, the drain wakes conservatively.
  const evictAt = NOW + 8 * 360_000
  for (let i = 0; i < 100; i++) pushRolling(botEdit(`evict-${i}`, iso(evictAt - (100 - i) * 1000)))
  w.change(1, evictAt, null)
  assert.equal((await w.poll(evictAt)).wakes.length, 1)

  // A corrupted baseline with an empty tail fails safe as news, and a pre-upgrade persisted scan without `fwd.tail` resets cleanly.
  const corruptAt = NOW + 9 * 360_000
  const saved = readDrainStates(w.paths.state)
  saved[DRAIN.repo].seen[1].edits = { total: 100, at: iso(evictAt), tail: [] }
  saved[DRAIN.repo].scans = { 1: { of: iso(evictAt), floor: iso(evictAt), base: 100, tail: [], old: 0, found: {}, total: 0, passTotal: null, fwd: { cursor: null, pages: 0, done: false }, bwd: { cursor: null, pages: 0, done: false }, next: "fwd", stamp: null, served: 0 } }
  writeFileSync(w.paths.state, JSON.stringify(saved))
  pushRolling(botEdit("b9", iso(corruptAt)))
  w.change(1, corruptAt, null)
  assert.equal((await w.poll(corruptAt)).wakes.length, 1)
})

test("a repository with no open issues still records a cursor on seed so later polls use conditional delta reads (#1798)", async () => {
  const w = await world([])
  let opens = 0
  let deltas = 0
  w.api.openIssues = async () => { opens += 1; return [] }
  w.api.changedIssues = async (_repo, _since, etag) => {
    deltas += 1
    return etag ? { notModified: true } : { issues: [], etag: '"empty"' }
  }
  await w.poll(NOW)
  assert.equal(opens, 1)
  assert.equal(deltas, 0)
  assert.equal(w.state().cursor, iso(NOW))
  await w.poll(NOW + 60_000)
  await w.poll(NOW + 120_000)
  assert.equal(opens, 1, "between hourly full syncs an empty repository uses changedIssues with ETag")
  assert.equal(deltas, 2)
})

test("batched GraphQL catches old-comment edits on >100-comment issues with zero REST calls, preserves chronological comment order, and refuses non-contiguous edited comments in repeatsPrevious (#2282)", async () => {
  const spawn = () => ({ status: 0, stdout: "tok" })
  const restCalls = []
  let graphqlCalls = 0
  const digest = (title, body) => createHash("sha1").update(`${title}\n${body}`).digest("hex").slice(0, 16)
  const makeIssue = (number, updated_at, title = `Issue ${number}`) => ({ number, title, body: "body", state: "open", created_at: "2026-01-01T00:00:00Z", updated_at })
  const seed = (numbers, updatedAt) => Object.fromEntries(numbers.map((n) => [n, { updatedAt, digest: digest(`Issue ${n}`, "body"), title: `Issue ${n}` }]))

  // Poll 1: 5 changed issues in one poll -> 1 GraphQL call, 0 REST comments/events/timeline/pulls calls:
  // #1: >100 comments where comment #1 from 6 months ago was just edited; #2: two comments returned DESC by UPDATED_AT wake with oldest created first;
  // #3: >100 comments where an edited old status comment suppresses PR #55 cross-ref via recentComments; #4: drain-branch PR cross-ref suppressed via headRefName; #5: quiet drain label.
  const gqlReply1 = {
    data: {
      rateLimit: { cost: 1 },
      repository: {
        i1: {
          comments: {
            totalCount: 500,
            pageInfo: { hasNextPage: true, endCursor: "c1" },
            nodes: [
              { databaseId: 1, body: "Edited old comment!", createdAt: "2026-05-01T00:00:00Z", updatedAt: T(5), author: { __typename: "User", login: "alice" } },
              { databaseId: 499, body: "Older", createdAt: "2026-11-10T00:00:00Z", updatedAt: "2026-11-10T00:00:00Z", author: { __typename: "User", login: "bob" } },
            ],
          },
          timelineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
        },
        i2: {
          comments: {
            totalCount: 2,
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              { databaseId: 20, body: "Second", createdAt: T(6), updatedAt: T(6), author: { __typename: "User", login: "carol" } },
              { databaseId: 10, body: "First", createdAt: T(5), updatedAt: T(5), author: { __typename: "User", login: "bob" } },
            ],
          },
          timelineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
        },
        i3: {
          comments: {
            totalCount: 300,
            pageInfo: { hasNextPage: true, endCursor: "c3" },
            nodes: [
              { databaseId: 2, body: `${DRAIN_STATUS_MARKER} linked PR #55`, createdAt: "2026-06-01T00:00:00Z", updatedAt: T(5), author: { __typename: "User", login: "maintainer" } },
              { databaseId: 299, body: "Old", createdAt: "2026-11-10T00:00:00Z", updatedAt: "2026-11-10T00:00:00Z", author: { __typename: "User", login: "bob" } },
            ],
          },
          timelineItems: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [{ __typename: "CrossReferencedEvent", createdAt: T(5), source: { __typename: "PullRequest", number: 55, body: "Fixes #3", headRefName: "feature/x", repository: { nameWithOwner: "o/r" }, labels: { nodes: [] } } }],
          },
        },
        i4: {
          comments: { totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
          timelineItems: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [{ __typename: "CrossReferencedEvent", createdAt: T(5), source: { __typename: "PullRequest", number: 77, body: "Fixes #4", headRefName: "drain/4", repository: { nameWithOwner: "o/r" }, labels: { nodes: [] } } }],
          },
        },
        i5: {
          comments: { totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
          timelineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ __typename: "LabeledEvent", createdAt: T(5), actor: { __typename: "User", login: "maintainer" }, label: { name: "drain: triaged" } }] },
        },
      },
    },
  }
  const fetchImpl = async (url) => {
    const { pathname } = new URL(url)
    if (pathname === "/graphql") {
      graphqlCalls += 1
      return response(gqlReply1, { headers: { "x-ratelimit-remaining": "4900", "x-ratelimit-limit": "5000", "x-ratelimit-reset": "2000" } })
    }
    if (pathname === "/repos/o/r/issues") return response([1, 2, 3, 4, 5].map((n) => makeIssue(n, T(5))), { headers: { "x-ratelimit-remaining": "4800", "x-ratelimit-limit": "5000", "x-ratelimit-reset": "2000" } })
    if (pathname.endsWith("/git/matching-refs/ouro-claims/")) return response([])
    restCalls.push(pathname)
    return response([])
  }
  const states = { "o/r": { seeded: true, login: "maintainer", loginAt: new Date(NOW).toISOString(), seen: seed([1, 2, 3, 4, 5], T(0)), pending: [], turns: [] } }
  await pollDrain({ repo: "o/r", account: "maintainer", session: "s" }, states, { connect: (account, { login }) => connectGithub(account, { spawn, fetchImpl, env: { PATH: "/bin" }, login }), now: NOW + 600_000 })
  assert.equal(graphqlCalls, 1, "all 5 changed issues read in one batched GraphQL query")
  assert.deepEqual(restCalls, [], "zero REST comments/events/timeline/pulls calls for all 5 issues")
  assert.deepEqual(states["o/r"].pending.map((e) => [e.number, e.why]), [[1, "comment 1 by alice"], [2, "comment 10 by bob"]])
  assert.equal(states["o/r"].quota.remaining, 4800, "REST quota stays separate from GraphQL quota")
  assert.equal(states["o/r"].graphqlQuota.remaining, 4900, "GraphQL quota recorded separately")

  // Poll 2: edited old bot comment on a >100-comment issue is excluded from the contiguous creation tail, so repeatsPrevious falls back to REST and finds the real previous comment ("Build FAILED") instead of falsely suppressing #501.
  const restLookback = []
  const fetchLookback = async (url) => {
    const { pathname } = new URL(url)
    if (pathname === "/graphql") {
      return response({
        data: {
          rateLimit: { cost: 1 },
          repository: {
            i6: {
              comments: {
                totalCount: 501,
                pageInfo: { hasNextPage: true, endCursor: "c6" },
                nodes: [
                  { databaseId: 501, body: "Build passed", createdAt: T(5), updatedAt: T(5), author: { __typename: "Bot", login: "ci" } },
                  { databaseId: 10, body: "Build passed", createdAt: "2026-01-02T00:00:00Z", updatedAt: "2026-11-13T00:59:00Z", author: { __typename: "Bot", login: "ci" } },
                  { databaseId: 490, body: "Noise", createdAt: "2026-11-12T00:00:00Z", updatedAt: "2026-11-12T00:00:00Z", author: { __typename: "User", login: "bob" } },
                ],
              },
              timelineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
            },
          },
        },
      })
    }
    if (pathname === "/repos/o/r/issues") return response([makeIssue(6, T(5))])
    if (pathname.endsWith("/git/matching-refs/ouro-claims/")) return response([])
    restLookback.push(pathname)
    return response([
      { id: 10, user: { login: "ci[bot]", type: "Bot" }, body: "Build passed", created_at: "2026-01-02T00:00:00Z", updated_at: "2026-11-13T00:59:00Z" },
      { id: 450, user: { login: "ci[bot]", type: "Bot" }, body: "Build FAILED", created_at: "2026-11-11T00:00:00Z", updated_at: "2026-11-11T00:00:00Z" },
      { id: 501, user: { login: "ci[bot]", type: "Bot" }, body: "Build passed", created_at: T(5), updated_at: T(5) },
    ])
  }
  const states2 = { "o/r": { seeded: true, login: "maintainer", loginAt: new Date(NOW).toISOString(), seen: seed([6], T(0)), pending: [], turns: [] } }
  await pollDrain({ repo: "o/r", account: "maintainer", session: "s" }, states2, { connect: (account, { login }) => connectGithub(account, { spawn, fetchImpl: fetchLookback, env: { PATH: "/bin" }, login }), now: NOW + 600_000 })
  assert.deepEqual(restLookback, ["/repos/o/r/issues/6/comments"], "edited old comment is not trusted as contiguous previous comment")
  assert.deepEqual(states2["o/r"].pending.map((e) => [e.number, e.why]), [[6, "comment 501 by ci[bot]"]])
})

test("newsOf paginates comments and timelineItems on independent cursors and stops safely on stalled cursors, page caps, malformed pages, and quota exhaustion (#2282)", async () => {
  const spawn = () => ({ status: 0, stdout: "tok" })
  const queries = []
  const rounds = [
    // Round 1: #10 finishes comments & needs timeline page 2; #11 finishes timeline & needs comments page 2; #12 finishes both.
    response({
      data: {
        rateLimit: { cost: 1 },
        repository: {
          i10: {
            comments: { totalCount: 1, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ databaseId: 1, body: "hi", createdAt: T(1), updatedAt: T(1), author: { __typename: "User", login: "a" } }] },
            timelineItems: { pageInfo: { hasNextPage: true, endCursor: "t1" }, nodes: [{ __typename: "LabeledEvent", createdAt: T(2), actor: { __typename: "User", login: "a" }, label: { name: "l1" } }] },
          },
          i11: {
            comments: { totalCount: 150, pageInfo: { hasNextPage: true, endCursor: "c1" }, nodes: [{ databaseId: 11, body: "v1", createdAt: T(4), updatedAt: T(5), author: { __typename: "User", login: "a" } }, { databaseId: 12, body: "same", createdAt: T(3), updatedAt: T(4), author: { __typename: "User", login: "a" } }] },
            timelineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
          },
          i12: {
            comments: { totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
            timelineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
          },
        },
      },
    }),
    // Round 2: ONLY i10.timelineItems(after: "t1") and i11.comments(after: "c1") are requested; duplicate databaseIds keep newer updatedAt.
    response({
      data: {
        rateLimit: { cost: 1 },
        repository: {
          i10: {
            timelineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ __typename: "LabeledEvent", createdAt: T(5), actor: { __typename: "User", login: "a" }, label: { name: "l2" } }] },
          },
          i11: {
            comments: {
              totalCount: 150,
              pageInfo: { hasNextPage: true, endCursor: "c2" },
              nodes: [
                { databaseId: 11, body: "v2", createdAt: T(4), updatedAt: T(6), author: { __typename: "User", login: "a" } },
                { databaseId: 12, body: "same", createdAt: T(3), updatedAt: T(4), author: { __typename: "User", login: "a" } },
                { databaseId: 13, body: "old", createdAt: "2026-11-13T00:55:00Z", updatedAt: "2026-11-13T00:55:00Z", author: { __typename: "User", login: "a" } },
              ],
            },
          },
        },
      },
    }),
  ]
  const api = await connectGithub("work", {
    spawn,
    login: "work",
    fetchImpl: async (_url, init) => { queries.push(JSON.parse(init.body).query); return rounds.shift() },
  })
  const news = await api.newsOf("o/r", [10, 11, 12].map((number) => ({ number, since: T(0) })))
  assert.equal(queries.length, 2)
  assert.match(queries[1], /i10: issue\(number: 10\) \{ timelineItems\(since: "[^"]+", first: 100, after: "t1"/u)
  assert.doesNotMatch(queries[1], /i10: issue\(number: 10\) \{ comments/u)
  assert.match(queries[1], /i11: issue\(number: 11\) \{ comments\(first: 100, after: "c1", orderBy: \{ field: UPDATED_AT, direction: DESC \}\)/u)
  assert.doesNotMatch(queries[1], /i11: issue\(number: 11\) \{[^}]*timelineItems/u)
  assert.doesNotMatch(queries[1], /i12:/u)
  assert.equal(news.get(10).eventsWhole, true)
  assert.deepEqual(news.get(10).events.map((e) => e.label.name), ["l1", "l2"])
  assert.equal(news.get(11).commentsWhole, false)
  assert.equal(news.get(11).commentsFloor, "2026-11-13T00:55:00Z")
  assert.equal(news.get(11).comments.find((c) => c.id === 11).body, "v2")
  assert.equal(news.get(11).comments.length, 3)

  // Stalled cursors, malformed connections, page cap (5 pages), and mid-pagination quota stop all degrade to incomplete safely.
  const guardRounds = [
    response({
      data: {
        rateLimit: { cost: 1 },
        repository: {
          i1: { comments: { totalCount: 200, pageInfo: { hasNextPage: true, endCursor: "dup" }, nodes: [{ databaseId: 1, body: "x", createdAt: T(5), updatedAt: T(5), author: null }] }, timelineItems: { pageInfo: { hasNextPage: true, endCursor: "tdup" }, nodes: [] } },
          i2: { comments: { totalCount: "bad" }, timelineItems: { nodes: null } },
          i3: { comments: { totalCount: 600, pageInfo: { hasNextPage: true, endCursor: "p1" }, nodes: [{ databaseId: 31, body: "x", createdAt: T(5), updatedAt: T(5), author: null }] }, timelineItems: { pageInfo: { hasNextPage: true, endCursor: "tp1" }, nodes: [] } },
        },
      },
    }),
    response({
      data: {
        rateLimit: { cost: 1 },
        repository: {
          i1: { comments: { totalCount: 200, pageInfo: { hasNextPage: true, endCursor: "dup" }, nodes: [] }, timelineItems: { pageInfo: { hasNextPage: true, endCursor: "tdup" }, nodes: [] } },
          i3: { comments: { totalCount: 600, pageInfo: { hasNextPage: true, endCursor: "p2" }, nodes: [{ databaseId: 32, body: "x", createdAt: T(5), updatedAt: T(5), author: null }] }, timelineItems: { pageInfo: { hasNextPage: true, endCursor: "tp2" }, nodes: [] } },
        },
      },
    }),
    ...[3, 4, 5].map((p) => response({
      data: {
        rateLimit: { cost: 1 },
        repository: {
          i3: { comments: { totalCount: 600, pageInfo: { hasNextPage: true, endCursor: `p${p}` }, nodes: [{ databaseId: 30 + p, body: "x", createdAt: T(5), updatedAt: T(5), author: null }] }, timelineItems: { pageInfo: { hasNextPage: true, endCursor: `tp${p}` }, nodes: [] } },
        },
      },
    })),
  ]
  const guarded = await connectGithub("work", { spawn, login: "work", fetchImpl: async () => guardRounds.shift() })
  const out = await guarded.newsOf("o/r", [1, 2, 3].map((number) => ({ number, since: T(0) })))
  assert.equal(guardRounds.length, 0, "stops after 5 pages without looping")
  for (const n of [1, 2, 3]) matches(out.get(n), { commentsWhole: false, commentsFloor: null, eventsWhole: false })

  // Mid-pagination quota stop keeps round-1 finished connections and clears unfinished floor.
  let checks = 0
  const quotaApi = await connectGithub("work", {
    spawn,
    login: "work",
    fetchImpl: async () => response({
      data: {
        rateLimit: { cost: 1 },
        repository: {
          i9: {
            comments: { totalCount: 200, pageInfo: { hasNextPage: true, endCursor: "c1" }, nodes: [{ databaseId: 1, body: "x", createdAt: T(5), updatedAt: T(5), author: null }] },
            timelineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
          },
        },
      },
    }),
  })
  const partialQuota = await quotaApi.newsOf("o/r", [{ number: 9, since: T(0) }], () => ++checks <= 2)
  matches(partialQuota.get(9), { commentsWhole: false, commentsFloor: null, eventsWhole: true })
})

test("partial-alias GraphQL errors retain the failed issue's seen marker while advancing siblings and continuing later batches (#2282)", async () => {
  const spawn = () => ({ status: 0, stdout: "tok" })
  const digest = (title, body) => createHash("sha1").update(`${title}\n${body}`).digest("hex").slice(0, 16)
  const makeIssue = (number, updated_at) => ({ number, title: `Issue ${number}`, body: "body", state: "open", created_at: "2026-01-01T00:00:00Z", updated_at })
  const restCalls = []
  const fetchImpl = async (url) => {
    const { pathname } = new URL(url)
    if (pathname === "/graphql") {
      return response({
        data: {
          rateLimit: { cost: 1 },
          repository: {
            i1: { comments: { totalCount: 1, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ databaseId: 91, body: "Needs work", createdAt: T(5), updatedAt: T(5), author: { __typename: "User", login: "alice" } }] }, timelineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } },
            i2: null,
            i3: { comments: { totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] }, timelineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ __typename: "LabeledEvent", createdAt: T(5), actor: { __typename: "User", login: "maintainer" }, label: { name: "drain: triaged" } }] } },
          },
        },
        errors: [{ type: "NOT_FOUND", path: ["repository", "i2"], message: "Could not resolve to an Issue with the number of 2." }],
      })
    }
    if (pathname === "/repos/o/r/issues") return response([1, 2, 3].map((n) => makeIssue(n, T(5))))
    if (pathname.endsWith("/git/matching-refs/ouro-claims/")) return response([])
    restCalls.push(pathname)
    return response({}, { status: 404 })
  }
  const before2 = { updatedAt: T(0), digest: digest("Issue 2", "body"), title: "Issue 2" }
  const states = {
    "o/r": {
      seeded: true,
      login: "maintainer",
      loginAt: new Date(NOW).toISOString(),
      etag: { since: T(0), tag: '"old"' },
      seen: {
        1: { updatedAt: T(0), digest: digest("Issue 1", "body"), title: "Issue 1" },
        2: before2,
        3: { updatedAt: T(0), digest: digest("Issue 3", "body"), title: "Issue 3" },
      },
      pending: [],
      turns: [],
    },
  }
  await pollDrain({ repo: "o/r", account: "maintainer", session: "s" }, states, { connect: (account, { login }) => connectGithub(account, { spawn, fetchImpl, env: { PATH: "/bin" }, login }), now: NOW + 600_000 })
  assert.deepEqual(restCalls, ["/repos/o/r/issues/2/comments"], "only the failed alias falls back to REST; siblings pay zero REST calls")
  assert.deepEqual(states["o/r"].pending.map((e) => [e.number, e.why]), [[1, "comment 91 by alice"]])
  assert.equal(states["o/r"].seen[1].updatedAt, T(5), "woken sibling advances seen marker")
  assert.equal(states["o/r"].seen[3].updatedAt, T(5), "quiet sibling advances seen marker")
  assert.deepEqual(states["o/r"].seen[2], before2, "failed issue retains its earlier seen marker")
  assert.equal(states["o/r"].etag, undefined, "etag cleared while an issue is deferred")
  assert.match(states["o/r"].lastError, /#2/u)

  // Follow-up round alias errors invalidate only the failed connection while preserving the sibling connection,
  // and a batch-1 alias error does not abort batch 2 whereas a batch-wide error does.
  const many = Array.from({ length: 21 }, (_, i) => ({ number: 100 + i, since: T(0) }))
  const batchQueue = [
    response({
      data: {
        rateLimit: { cost: 1 },
        repository: {
          i100: null,
          ...Object.fromEntries(many.slice(1, 20).map(({ number }) => [`i${number}`, {
            comments: { totalCount: number === 101 ? 200 : 0, pageInfo: { hasNextPage: number === 101, endCursor: number === 101 ? "c1" : null }, nodes: number === 101 ? [{ databaseId: 1, body: "x", createdAt: T(5), updatedAt: T(5), author: null }] : [] },
            timelineItems: { pageInfo: { hasNextPage: number === 102, endCursor: number === 102 ? "t1" : null }, nodes: [] },
          }])),
        },
      },
      errors: [{ type: "NOT_FOUND", path: ["repository", "i100"], message: "missing" }],
    }),
    response({
      data: { rateLimit: { cost: 1 }, repository: { i101: null, i102: null } },
      errors: [
        { type: "FORBIDDEN", path: ["repository", "i101", "comments"], message: "denied" },
        { type: "FORBIDDEN", path: ["repository", "i102", "timelineItems"], message: "denied" },
      ],
    }),
    response({
      data: { rateLimit: { cost: 1 }, repository: { i120: { comments: { totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] }, timelineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } },
    }),
  ]
  const batchApi = await connectGithub("work", { spawn, login: "work", fetchImpl: async () => batchQueue.shift() })
  const batchOut = await batchApi.newsOf("o/r", many)
  assert.equal(batchOut.has(100), false, "failed alias in batch 1 omitted")
  assert.equal(batchOut.has(120), true, "batch 2 still runs after an alias-scoped error in batch 1")
  matches(batchOut.get(101), { commentsWhole: false, commentsFloor: null, eventsWhole: true })
  matches(batchOut.get(102), { commentsWhole: true, commentsFloor: null, eventsWhole: false })

  // A batch-wide GraphQL error (no alias path) aborts that batch cleanly.
  const globalErrApi = await connectGithub("work", { spawn, login: "work", fetchImpl: async () => response({ data: { rateLimit: { cost: 1 }, repository: {} }, errors: [{ message: "Internal failure" }] }) })
  assert.equal((await globalErrApi.newsOf("o/r", [{ number: 1, since: T(0) }])).size, 0)
})

test("batched GraphQL preserves title-edit attribution without duplicate RENAMED_TITLE_EVENT wakes, claim-slack, and news priority (#2282)", async () => {
  const spawn = () => ({ status: 0, stdout: "tok" })
  const digest = (title, body) => createHash("sha1").update(`${title}\n${body}`).digest("hex").slice(0, 16)
  const queries = []
  const restCalls = []
  const fetchImpl = async (url, init) => {
    const { pathname } = new URL(url)
    if (pathname === "/graphql") {
      const q = JSON.parse(init.body).query
      queries.push(q)
      return response({
        data: {
          rateLimit: { cost: 1 },
          repository: {
            // #2: title was renamed and reverted (same title/body as before); a RenamedTitleEvent in timelineItems causes no wake.
            i2: {
              comments: { totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
              timelineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ __typename: "RenamedTitleEvent", createdAt: T(5), actor: { __typename: "User", login: "alice" } }] },
            },
            // #3: drain's own claim label within CLAIM_SLACK_MS before reopen stays quiet.
            i3: {
              comments: { totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
              timelineItems: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  { __typename: "LabeledEvent", createdAt: "2026-11-13T00:59:30Z", actor: { __typename: "User", login: "maintainer" }, label: { name: "drain: in progress" } },
                  { __typename: "ReopenedEvent", createdAt: "2026-11-13T01:00:10Z", actor: { __typename: "User", login: "maintainer" } },
                ],
              },
            },
            // #4: comment, label, and cross-reference all present -> comment wins (existing news priority).
            i4: {
              comments: { totalCount: 1, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ databaseId: 44, body: "Priority comment", createdAt: T(5), updatedAt: T(5), author: { __typename: "User", login: "alice" } }] },
              timelineItems: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  { __typename: "LabeledEvent", createdAt: T(5), actor: { __typename: "User", login: "alice" }, label: { name: "bug" } },
                  { __typename: "CrossReferencedEvent", createdAt: T(5), source: { __typename: "Issue", number: 99, body: "Ref #4", repository: { nameWithOwner: "o/r" }, labels: { nodes: [] } } },
                ],
              },
            },
          },
        },
      })
    }
    if (pathname === "/repos/o/r/issues") {
      return response([
        { number: 1, title: "Renamed title", body: "body", state: "open", created_at: "2026-01-01T00:00:00Z", updated_at: T(5) },
        { number: 2, title: "Issue 2", body: "body", state: "open", created_at: "2026-01-01T00:00:00Z", updated_at: T(5) },
        { number: 3, title: "Issue 3", body: "body", state: "open", created_at: "2026-01-01T00:00:00Z", updated_at: T(5) },
        { number: 4, title: "Issue 4", body: "body", state: "open", created_at: "2026-01-01T00:00:00Z", updated_at: T(5) },
      ])
    }
    if (pathname.endsWith("/git/matching-refs/ouro-claims/")) return response([])
    restCalls.push(pathname)
    return response([])
  }
  const states = {
    "o/r": {
      seeded: true,
      login: "maintainer",
      loginAt: new Date(NOW).toISOString(),
      seen: Object.fromEntries([1, 2, 3, 4].map((n) => [n, { updatedAt: T(0), digest: digest(`Issue ${n}`, "body"), title: `Issue ${n}` }])),
      pending: [],
      turns: [],
    },
  }
  await pollDrain({ repo: "o/r", account: "maintainer", session: "s" }, states, { connect: (account, { login }) => connectGithub(account, { spawn, fetchImpl, env: { PATH: "/bin" }, login }), now: NOW + 600_000 })
  assert.equal(queries.length, 1)
  assert.doesNotMatch(queries[0], /i1:/u, "title-edited issue is attributed directly without querying newsOf")
  assert.doesNotMatch(queries[0], /RENAMED_TITLE_EVENT/u)
  assert.deepEqual(restCalls, [])
  assert.deepEqual(states["o/r"].pending.map((e) => [e.number, e.why]), [[1, "title or body edited"], [4, "comment 44 by alice"]])
})


// ── What a poll saves with each offer ──
// _wake_offers.json holds one synthetic offer of each kind as a poll saves and prints it, for a runner's own tests.
// Wake wording may change without touching it. To write it again: UPDATE_WAKE_OFFERS=1.
const OFFERS = new URL("./_wake_offers.json", import.meta.url)
const SHORT = DRAIN.session.slice(0, 8)
const SAME_PREFIX = `${SHORT}-0123-4567-89ab-0123456789ab`
const SUCCESSOR = "77777777-2222-3333-4444-555555555555"
const REVIEW_LINE = "Look again by: 2026-11-13T05:00Z"
const HELD = "Look again by: 2026-11-13T19:00Z\nHold: h7:build"

function edit(w, change) {
  const states = JSON.parse(readFileSync(w.paths.state, "utf8"))
  change(states[DRAIN.repo])
  writeFileSync(w.paths.state, JSON.stringify(states))
}

function confirms(offer) {
  const { wake } = offer
  const watch = offer.state[wake.repo].wakeWatch
  assert.deepEqual([watch.id, watch.offeredSession, watch.numbers],
    [wake.id, wake.session, wake.events.map(event => event.number)])
}

async function offerOf(w, seconds) {
  const out = await w.run("poll", seconds)
  assert.deepEqual(out.errors, [])
  const [wake] = out.wakes
  const { pending, wakeWatch, successor, claimOwner } = w.state()
  const offer = { config: JSON.parse(readFileSync(w.paths.config, "utf8")), state: { [DRAIN.repo]: { pending, wakeWatch, successor, claimOwner } },
    wake: { ...wake, done: ["node", "/desk/mcp/scripts/drains.js", ...wake.done.slice(2).map(arg => arg === w.paths.config ? "/drains/config.json" : arg === w.paths.state ? "/drains/state.json" : arg)] } }
  confirms(offer)
  return JSON.parse(JSON.stringify(offer))
}

async function offerAfterSeed({ drain = DRAIN, seed = [], then = [], comments = {}, endedHolds }) {
  const w = await causeWorld([...seed], drain)
  w.comments = async (_repo, n) => comments[n] ?? []
  w.api.claimChecks = async (_repo, candidates) => new Map(candidates.map(item => [item.number, false]))
  if (seed.length || then.length) assert.deepEqual((await w.run("poll", 0)).wakes, [])
  w.issues.push(...then)
  if (endedHolds) writeFileSync(w.paths.config, JSON.stringify({ drains: [drain], endedHolds }))
  return { w, offer: await offerOf(w, 3600) }
}

const NEWS = issue(3, T(3), "Café menu shows 東京 as “?” ☕")
const ordinaryOffer = (extra = {}) => offerAfterSeed({ then: [NEWS], ...extra })
const finished = [claim(1, `Ready for review: ${work}`)]

const offers = {
  ordinary: async () => (await ordinaryOffer()).offer,
  claim: async () => (await ordinaryOffer({ drain: owner })).offer,
  "carry-on": async () => {
    const w = await causeWorld([{ ...issue(1, T(4)), comments: 1 }], owner)
    w.comments = async () => finished
    w.api.claimChecks = async () => new Map([[1, false]])
    return offerOf(w, 0)
  },
  "review-only": async () => {
    const w = await causeWorld([issue(4, T(0), "Wait", REVIEW_LINE)], DRAIN)
    return offerOf(w, 0)
  },
  "ended hold": async () => (await offerAfterSeed({ seed: [issue(5, T(0), "Held", HELD)], endedHolds: ["h7:build"] })).offer,
  mixed: async () => {
    const w = await causeWorld([{ ...issue(1, T(4)), comments: 1 }, issue(4, T(0), "Wait", REVIEW_LINE), issue(5, T(0), "Held", HELD)], owner)
    w.comments = async (_repo, n) => n === 1 ? finished : []
    w.api.claimChecks = async (_repo, candidates) => new Map(candidates.map(item => [item.number, false]))
    await w.run("poll", 0)
    w.issues.push(NEWS)
    writeFileSync(w.paths.config, JSON.stringify({ drains: [owner], endedHolds: ["h7:build"] }))
    return offerOf(w, 3600)
  },
  "successor warning": async () => {
    const { w } = await ordinaryOffer()
    edit(w, state => { state.successor = { from: DRAIN.session, to: SUCCESSOR, predecessor: DRAIN.session, at: T(9), unconfirmed: DRAIN.session } })
    return offerOf(w, 3660)
  },
  "an unread issue stays out": async () => {
    const drain = { ...DRAIN, everySeconds: 7200 }
    const { w } = await offerAfterSeed({ then: [NEWS, issue(6, T(3))], drain: { ...DRAIN, everySeconds: 60 } })
    w.configure(drain)
    edit(w, state => { state.pending[1].waitForRead = true })
    return offerOf(w, 3601)
  },
  "another poll saved first": async () => {
    const { w } = await ordinaryOffer()
    const read = w.api.openIssues
    w.api.openIssues = async () => {
      w.api.openIssues = read
      w.issues.push(issue(7, T(7), "Só no outro"))
      await w.run("poll", 3660)
      edit(w, state => { delete state.wakeWatch })
      w.issues = w.issues.filter(item => item.number !== 7)
      return w.issues
    }
    return offerOf(w, 3661)
  },
  ...Object.fromEntries([
    ["full ID, unchanged", DRAIN.session, DRAIN.session, DRAIN.session],
    ["full ID, then short", DRAIN.session, SHORT, DRAIN.session],
    ["short ID, then full", SHORT, DRAIN.session, DRAIN.session],
    ["short ID, unchanged", SHORT, SHORT, SHORT],
    ["full ID, then another with its prefix", DRAIN.session, SAME_PREFIX, SAME_PREFIX],
  ].map(([name, from, to, retained]) => [name, async () => {
    const { w, offer: first } = await ordinaryOffer({ drain: { ...DRAIN, session: from } })
    w.configure({ ...DRAIN, session: to })
    const next = await offerOf(w, 3660)
    assert.equal(next.wake.message, first.wake.message)
    assert.equal(next.wake.id, first.wake.id)
    assert.equal(next.state[DRAIN.repo].wakeWatch.session, retained)
    return next
  }])),
  "successor serving": async () => {
    const { w } = await ordinaryOffer()
    edit(w, state => { state.successor = { from: DRAIN.session, to: SUCCESSOR, predecessor: DRAIN.session, at: T(9) } })
    return offerOf(w, 3660)
  },
  "offered before its successor was being checked": async () => {
    const { w, offer } = await ordinaryOffer()
    const targetGone = { session: DRAIN.session, at: T(9), error: "session archived", candidate: { session: SUCCESSOR, at: T(9) } }
    edit(w, state => { state.targetGone = targetGone })
    assert.deepEqual((await w.run("poll", 3660)).wakes, [])
    offer.state[DRAIN.repo].targetGone = targetGone
    return offer
  },
}

test("each kind of wake is saved with the exact offer it prints, as the shared fixture shows", async () => {
  const made = {}
  for (const [name, make] of Object.entries(offers)) made[name] = await make()
  const seen = name => made[name].wake
  assert.match(seen("ordinary").message, /東京/u)
  assert.match(seen("claim").message, /Claim each issue/u)
  assert.match(seen("carry-on").message, /Carry on first/u)
  assert.doesNotMatch(seen("review-only").message, /Drain them/u)
  assert.deepEqual(seen("ended hold").events[0].endedHolds, ["h7:build"])
  assert.deepEqual(seen("mixed").events.map(event => event.number).sort(), [1, 3, 4, 5])
  assert.match(seen("successor warning").message, /may already have seen/u)
  assert.deepEqual([seen("an unread issue stays out").events.length, made["an unread issue stays out"].state[DRAIN.repo].pending.length], [1, 2])
  assert.deepEqual(seen("another poll saved first").events.map(event => event.number), [3, 7])
  if (process.env.UPDATE_WAKE_OFFERS) writeFileSync(OFFERS, `${JSON.stringify(made, null, 2)}\n`)
  const shared = JSON.parse(readFileSync(OFFERS, "utf8"))
  const reworded = all => JSON.parse(JSON.stringify(all, (key, value) => key === "message" ? typeof value : value))
  for (const offer of Object.values(shared)) confirms(offer)
  assert.deepEqual(reworded(made), reworded(shared))
})

test("a changed message under the same batch ID keeps the first offer's time", async () => {
  const { w } = await ordinaryOffer()
  const successor = { from: DRAIN.session, to: SUCCESSOR, predecessor: DRAIN.session, at: T(9) }
  edit(w, state => { state.successor = successor })
  const plain = await offerOf(w, 3660)
  edit(w, state => { state.successor.unconfirmed = DRAIN.session })
  const warned = await offerOf(w, 3720)
  assert.deepEqual([warned.wake.id, warned.wake.session], [plain.wake.id, plain.wake.session])
  assert.notEqual(warned.wake.message, plain.wake.message)
  assert.equal(warned.state[DRAIN.repo].wakeWatch.since, plain.state[DRAIN.repo].wakeWatch.since)
})

for (const [saved, change] of [
  ["no watch", state => { delete state.wakeWatch }],
  ["a watch with a refusal", state => { state.wakeWatch.refusal = "first" }],
  ["an offer under a shorter spelling of the session", state => { state.wakeWatch.offeredSession = SHORT }],
  ["another batch's watch", state => { state.wakeWatch.id = "0".repeat(16) }],
]) test(`a wake rebuilt from another writer's save is confirmed without losing that save: ${saved}`, async () => {
  const { w } = await ordinaryOffer()
  const read = w.api.openIssues
  let winner
  w.api.openIssues = async () => {
    edit(w, state => {
      change(state)
      state.note = "the other writer's"
      winner = structuredClone(state)
    })
    return read()
  }
  const { state: { [DRAIN.repo]: { wakeWatch } } } = await offerOf(w, 3660)
  const { wakeWatch: before, ...rest } = winner
  const { wakeWatch: _, ...kept } = w.state()
  assert.deepEqual(kept, rest)
  if (before?.id === wakeWatch.id) assert.deepEqual(wakeWatch, { ...before, offeredSession: DRAIN.session })
  else assert.equal(wakeWatch.since, NOW + 3_660_000)
})

test("a poll that began before the drain moved to another session leaves that session's offer alone", async () => {
  const { w } = await ordinaryOffer()
  const read = w.api.openIssues
  let offered
  w.api.openIssues = async () => {
    w.api.openIssues = read
    w.configure({ ...DRAIN, session: SUCCESSOR })
    const [wake] = (await w.run("poll", 3660)).wakes
    assert.equal(wake.session, SUCCESSOR)
    assert.equal((await cli([...wake.done.slice(2), "--error", claimed])).code, 0)
    offered = w.state().wakeWatch
    return read()
  }
  assert.deepEqual((await w.run("poll", 3661)).wakes, [])
  assert.equal(offered.refusal, "first")
  assert.deepEqual(w.state().wakeWatch, offered)
})

test("a config that can't be read while a wake is rebuilt holds back that wake, not another drain's", async () => {
  const { w } = await ordinaryOffer()
  const peer = { ...DRAIN, repo: "example/peer" }
  w.configure(DRAIN, peer)
  writeFileSync(w.paths.state, JSON.stringify({ [DRAIN.repo]: w.state(), [peer.repo]: w.state() }))
  const read = w.api.openIssues
  w.api.openIssues = async (...args) => {
    edit(w, state => { state.note = "the other writer's" })
    writeFileSync(w.paths.config, "{")
    return read(...args)
  }
  assert.deepEqual((await w.run("poll", 3660)).wakes.map(wake => wake.repo), [peer.repo])
  assert.equal(w.state().note, "the other writer's")
  assert.ok(w.state().pending.length)
})

test("a wake names the stopped issues whose publication is held, and only those", () => {
  const held = { number: 7, title: "Held", why: "look-again time passed", lookAgain: true, pickupHeld: "on hold" }
  assert.doesNotMatch(wakeMessage("acme/widgets", [held]), /Publication is held on/u)
  assert.match(wakeMessage("acme/widgets", [held, { ...held, number: 8, localOnly: true }]), /Publication is held on #8: do not publish, and keep the source private\./u)
})

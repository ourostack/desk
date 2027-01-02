import { test } from "node:test"
import { strict as assert } from "node:assert"
import { mkdirSync, readdirSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { drainsHome, readStates, writeStates } from "../../../../../plugins/desk/mcp/src/runtime/poll-state.js"
import { hashOf } from "../../../../../plugins/desk/mcp/src/runtime/seats.js"
import { asksOf, cardName, judgeAgain, lookAt, noteFile, notRead, noteStarts, readConfig, workHome } from "../../../../../plugins/desk/mcp/src/runtime/work-ready.js"
import { card, issue, pull, redPull, reportBrief, world } from "./_work_helpers.js"

const skip = process.platform === "win32" && "the stand-in gh is a script with a shebang"
const AHEAD = "2099-01-05"
const ids = (list) => list.map(({ id }) => id)
const why = (list, id) => list.find((item) => item.id === id)?.reason

test("the real issue reader resumes either wait order early or at its deadline, without borrowing an older comment's run", async () => {
  const deadline = "Look again by: 2027-01-05T10:00Z"
  const run = "Waits for https://github.com/o/r/actions/runs/34 and #12 to merge"
  const github = {
    ...notRead(),
    issues: [
      issue("o/r#1", { labels: ["waiting"], comments: [`${run}\n${deadline}`] }),
      issue("o/r#2", { labels: ["waiting"], comments: [`${deadline}\n${run}`] }),
      issue("o/r#3", { labels: ["waiting"], comments: [run, deadline] }),
      issue("o/r#4", { labels: ["waiting"], body: run, comments: [deadline] }),
      issue("o/r#5", { labels: ["waiting"], comments: [`Look again by: 2027-01-04T10:00Z\n${deadline}\n${run}`] }),
    ],
    refs: new Map([["o/r/actions/runs/34", { state: "CLOSED" }], ["o/r#12", pull("o/r#12", { state: "MERGED" })]]),
  }
  const read = (now) => lookAt({ config: { desks: [] }, env: process.env, memory: {}, github, read: false, now: Date.parse(now) })
  const early = await read("2027-01-05T09:00Z")
  assert.deepEqual(ids(early.ready), ["o/r#1", "o/r#2", "o/r#5"])
  assert.deepEqual(ids(early.waiting), ["o/r#3", "o/r#4"])
  for (const id of ids(early.ready)) assert.equal(why(early.ready, id), "what it waited for has come")
  github.refs.set("o/r/actions/runs/34", { state: "OPEN" })
  const pending = await read("2027-01-05T09:00Z")
  assert.deepEqual(pending.ready, [])
  for (const id of ["o/r#1", "o/r#2", "o/r#5"]) assert.match(why(pending.waiting, id), /o\/r\/actions\/runs\/34 or 2027-01-05T10:00/u)
  const due = await read("2027-01-05T10:00Z")
  assert.deepEqual(ids(due.ready), ["o/r#1", "o/r#2", "o/r#3", "o/r#4", "o/r#5"])
  // The run is still going, so the next worker is told which one. An older comment's run isn't.
  for (const id of ["o/r#1", "o/r#2", "o/r#5"]) assert.equal(why(due.ready, id), "its date has come; see o/r/actions/runs/34")
  for (const id of ["o/r#3", "o/r#4"]) assert.equal(why(due.ready, id), "its date has come")
  assert.deepEqual(due.problems, [])
})

test("the real issue reader follows a newer wait past an older one that is over", async () => {
  const wait = (run) => `Waits for https://github.com/o/r/actions/runs/${run}`
  const said = (hour, body) => ({ body, updatedAt: `2027-01-05T${hour}:00Z` })
  const time = "Look again by: 2027-01-05T10:00Z"
  const github = {
    ...notRead(),
    issues: [[["08", `${wait(34)}\n\n${time}`], ["09", wait(35)]], [["08", time], ["11", wait(35)]], [["08", time], ["09", wait(35)]]]
      .map((comments, index) => issue(`o/r#${index + 1}`, { labels: ["waiting"], comments: comments.map(([hour, body]) => said(hour, body)) })),
    refs: new Map([["o/r/actions/runs/34", { state: "CLOSED" }], ["o/r/actions/runs/35", { state: "OPEN" }]]),
  }
  const { ready, waiting } = await lookAt({ config: { desks: [] }, env: process.env, memory: {}, github, read: false, now: Date.parse("2027-01-05T12:00Z") })
  assert.deepEqual(ids(ready), ["o/r#3"])
  for (const id of ["o/r#1", "o/r#2"]) assert.match(why(waiting, id), /runs\/35/u)
})

test("work ready lists cards, issues no card has and our stopped pull requests, in the order somebody waits for them", { skip }, () => {
  const { host, publish, github } = world()
  github({
    issues: [issue("o/r#1", { labels: ["idea"] }), issue("o/r#2", { createdAt: "2026-12-05T00:00:00Z" }), issue("o/r#3", { labels: ["priority"] }), issue("o/r#8", { labels: ["bug"], createdAt: "2026-11-01T00:00:00Z" }), issue("o/r#4"), issue("o/r#5", { labels: ["waiting"], comments: ["Look again by: 2026-12-01T10:00Z"] }), issue("o/r#6", { labels: ["waiting"], comments: [`Look again by: ${AHEAD}T10:00Z`] }), issue("o/r#9", { labels: ["waiting"], createdAt: "2026-12-09T00:00:00Z" }), issue("o/r#10", { labels: ["waiting"], body: "Look again by: 2099-01-31 18:00Z" }), issue("o/r#7", { pulls: [{ number: 70, repository: { nameWithOwner: "o/r" } }] })],
    refs: { "o/r#70": pull("o/r#70", { mergeQueueEntry: { state: "QUEUED" } }) },
    pulls: [pull("o/r#80", { mergeable: "CONFLICTING", createdAt: "2026-12-04T00:00:00Z" }), pull("o/r#81", { autoMergeRequest: { enabledAt: "x" } }), pull("o/r#82", { autoMergeRequest: { enabledAt: "x" }, reviewThreads: { nodes: [{ isResolved: false }] }, createdAt: "2026-10-01T00:00:00Z" })],
  })
  publish({
    plain: card("plain", { steps: [["build", "pending", "—"]] }),
    asked: card("asked", { steps: [["build", "pending", "—"]], asked: "- [ ] A blue door" }),
    holds: card("holds", { steps: [["fix", "blocked", "For o/r#4. Which colour?"]] }),
    drafted: card("drafted", { status: "drafting", steps: [["build", "pending", "—"]] }),
  })
  const { ready, waiting } = host("oak", { issues: "org:o" }).ready()
  assert.deepEqual(ids(ready), ["home/garden/asked", "o/r#5", "o/r#3", "o/r#2", "o/r#8", "o/r#80", "o/r#1", "o/r#82", "home/garden/plain"])
  assert.deepEqual(ids(waiting).sort(), ["home/garden/drafted", "home/garden/holds", "o/r#10", "o/r#4", "o/r#6", "o/r#7", "o/r#81", "o/r#9"])
  assert.match(why(ready, "o/r#80"), /conflict/u)
  assert.match(why(ready, "o/r#82"), /open review comment/u)
  assert.match(why(waiting, "o/r#6"), /2099-01-05T10:00/u)
  assert.match(why(waiting, "o/r#10"), /2099-01-31T18:00/u)
  assert.match(why(waiting, "home/garden/holds"), /Which colour/u)
  assert.match(why(waiting, "o/r#4"), /home\/garden\/holds/u)
})

test("a card waits exactly as long as what it names", { skip }, () => {
  const { host, publish, github } = world()
  const oak = host("oak")
  const oid = "b".repeat(40)
  github({
    refs: { "o/r#1": pull("o/r#1"), "o/r#2": pull("o/r#2", { state: "MERGED", mergeCommit: { oid } }), "o/r#3": pull("o/r#3", { autoMergeRequest: { enabledAt: "x" } }), "o/r#4": redPull("o/r#4"), "o/r#5": pull("o/r#5", { headRefName: cardName("home/garden/own"), mergeable: "CONFLICTING" }) },
    checks: { "o/r#4": [{ isRequired: true, conclusion: "FAILURE", checkSuite: { databaseId: 1, workflowRun: null } }] },
    releases: [{ tagName: "v2-7", isDraft: false }],
    compare: "ahead",
  })
  publish({
    open: card("open", { steps: [["a", "pending", "Waits for o/r#1 to merge"]] }),
    merged: card("merged", { steps: [["a", "blocked", "Waits for o/r#2 to merge"]] }),
    both: card("both", { next: `Water it. Waits for o/r#2 to merge and ${AHEAD}` }),
    released: card("released", { next: "Try it. Waits for o/r#2 to be released in v2-*" }),
    unreleased: card("unreleased", { next: "Try it. Waits for o/r#2 to be released in v3-*" }),
    moving: card("moving", { steps: [["a", "in review", "https://github.com/o/r/pull/3"]] }),
    failed: card("failed", { steps: [["a", "in review", "https://github.com/o/r/pull/4"]] }),
    own: card("own", { steps: [["a", "pending", "Waits for o/r#5 to merge"]] }),
    finished: card("finished", { steps: [["a", "delivered", "—"]] }),
  })
  const { ready, waiting } = oak.ready()
  assert.deepEqual(ids(ready).map((id) => id.split("/")[2]).sort(), ["failed", "finished", "merged", "own", "released"])
  assert.match(why(ready, "home/garden/failed"), /failed a check/u)
  assert.match(why(waiting, "home/garden/both"), /2099/u)
  github({ down: true })
  const down = oak.ready()
  assert.deepEqual(ids(down.ready), ["home/garden/finished"], "a wait nobody can read isn't over, and what needs no GitHub still goes")
  assert.match(why(down.waiting, "home/garden/merged"), /couldn't be read/u)
})

test("a pull request only its maintainers can merge waits for them, until it's our turn", { skip }, () => {
  const { host, publish, github } = world()
  const at = (day) => `2026-12-0${day}T00:00:00Z`
  const theirs = { nameWithOwner: "x/y", viewerPermission: "READ" }
  const asks = { latestOpinionatedReviews: { nodes: [{ state: "CHANGES_REQUESTED", submittedAt: at(3) }] } }
  const said = (viewerDidAuthor) => ({ comments: { nodes: [{ body: "Hm", createdAt: at(4), updatedAt: at(4), viewerDidAuthor, author: { __typename: "User" } }] } })
  const cases = {
    sent: {}, asked: asks, talked: { ...asks, ...said(false) }, replied: { ...asks, ...said(true) }, draft: { isDraft: true },
    triage: { repository: { ...theirs, viewerPermission: "TRIAGE" } },
    conflict: { mergeable: "CONFLICTING" },
    failed: { commits: { nodes: [{ commit: { statusCheckRollup: { state: "ERROR" } } }] } },
    thread: { reviewThreads: { nodes: [{ isResolved: false }] } },
    dismissed: { latestOpinionatedReviews: { nodes: [{ state: "DISMISSED", submittedAt: at(3) }] } },
    approved: { latestOpinionatedReviews: { nodes: [{ state: "APPROVED", submittedAt: at(3) }] } },
    pushed: { ...asks, commits: { nodes: [{ commit: { committedDate: at(5), statusCheckRollup: null } }] } },
    older: { latestOpinionatedReviews: { nodes: [{ state: "CHANGES_REQUESTED", submittedAt: at(3), commit: { oid: "b".repeat(40) } }] } },
    inline: { ...asks, viewerLatestReview: { submittedAt: at(4) } },
    ours: { repository: { nameWithOwner: "x/y", viewerPermission: "WRITE" } },
  }
  const slugs = Object.keys(cases)
  const made = (slug) => pull(`x/y#${slugs.indexOf(slug) + 1}`, { headRefName: cardName(`home/garden/${slug}`), repository: theirs, commits: { nodes: [{ commit: { committedDate: at(2), statusCheckRollup: { state: "SUCCESS" } } }] }, ...cases[slug] })
  github({
    refs: Object.fromEntries(slugs.map((slug) => [`x/y#${slugs.indexOf(slug) + 1}`, made(slug)])),
    pulls: [pull("x/y#20", { repository: theirs }), pull("x/y#21", { repository: theirs, headRefName: cardName("x/y#22") })],
    issues: [issue("x/y#22")],
  })
  publish(Object.fromEntries(slugs.map((slug, index) => [slug, card(slug, { steps: [["a", "in review", `https://github.com/x/y/pull/${index + 1} is open. Waits for x/y#${index + 1} to merge`]] })])))
  const oak = host("oak", { issues: "org:x" })
  const { ready, waiting } = oak.ready()
  assert.deepEqual(ids(ready).sort(), ["home/garden/asked", "home/garden/conflict", "home/garden/draft", "home/garden/failed", "home/garden/ours", "home/garden/talked", "home/garden/thread"])
  assert.match(why(ready, "home/garden/conflict"), /has a conflict/u)
  assert.match(why(ready, "home/garden/failed"), /failed a check/u)
  assert.match(why(ready, "home/garden/thread"), /open review comment/u)
  assert.match(why(ready, "home/garden/asked"), /was asked for changes/u)
  assert.match(why(ready, "home/garden/draft"), /still a draft/u)
  assert.match(why(ready, "home/garden/ours"), /nothing will merge it/u)
  assert.equal(why(waiting, "home/garden/sent"), "step a waits for x/y#1, which waits for its maintainers")
  for (const slug of ["triage", "approved", "dismissed", "replied", "pushed", "older", "inline"]) assert.match(why(waiting, `home/garden/${slug}`), /waits for its maintainers/u)
  assert.equal(why(waiting, "x/y#20"), "it waits for its maintainers")
  assert.equal(why(waiting, "x/y#22"), "x/y#21 fixes it and waits for its maintainers")
  assert.match(oak.work("run", "home/garden/sent").stderr, /nothing to do now: .*waits for its maintainers/u)
})

test("a long review neither hides work nor loses our reply between polls", { skip }, async () => {
  const { host, publish, github, asked } = world()
  const oak = host("oak", { issues: "org:x" })
  publish({ done: card("done", { status: "done" }) })
  const sent = (number, extra) => pull(`x/y#${number}`, { id: `pull${number}`, repository: { nameWithOwner: "x/y", viewerPermission: "READ" }, ...extra })
  const more = { pageInfo: { hasNextPage: true }, nodes: [] }
  const request = { state: "CHANGES_REQUESTED", submittedAt: "2026-12-02T00:00:00Z", commit: { oid: "a".repeat(40) } }
  const pulls = [
    sent(1, { reviewThreads: more }), sent(2, { latestOpinionatedReviews: more }),
    sent(3, { latestOpinionatedReviews: { nodes: [request] }, comments: { pageInfo: { hasPreviousPage: true }, nodes: [] } }),
  ]
  github({ pulls, reviews: {
    pull1: { reviewThreads: [...Array(100).fill({ isResolved: true }), { isResolved: false }] },
    pull2: { latestOpinionatedReviews: [...Array(100).fill({ state: "APPROVED" }), request] },
    pull3: { comments: [{ viewerDidAuthor: true, createdAt: "2026-12-03T00:00:00Z" }, ...Array(100).fill({ viewerDidAuthor: false })] },
  } })
  const { ready, waiting } = oak.ready()
  assert.match(why(ready, "x/y#1"), /open review comment/u)
  assert.match(why(ready, "x/y#2"), /asked for changes/u)
  assert.equal(why(waiting, "x/y#3"), "it waits for its maintainers")
  github({ pulls })
  const options = { config: readConfig(oak.config), env: oak.env, memory: {}, github: notRead() }
  const unread = await lookAt(options)
  assert.deepEqual(unread.ready, [])
  for (const id of ["x/y#1", "x/y#2", "x/y#3"]) assert.match(why(unread.waiting, id), /couldn't be read/u)
  const before = asked()
  await lookAt({ ...options, read: false })
  assert.equal(asked(), before)
})

test("a maintainer's decision doesn't hide work on another pull request for the step or issue", { skip }, async () => {
  const { host, publish, github } = world()
  const repository = { nameWithOwner: "x/y", viewerPermission: "TRIAGE" }
  const headRefName = cardName("home/garden/waits")
  const sent = pull("x/y#1", { repository, headRefName })
  const auto = redPull("x/y#2", "FAILURE", { repository, headRefName })
  const conflict = pull("x/y#3", { repository, mergeable: "CONFLICTING" })
  const draft = pull("x/y#7", { repository, isDraft: true })
  const fix = (...pulls) => ({ pulls: pulls.map(({ number }) => ({ number, repository })) })
  const update = (checks) => github({
    refs: { "x/y#1": sent, "x/y#2": auto, "x/y#3": conflict, "x/y#7": draft, "x/y#9": pull("x/y#9", { state: "CLOSED" }) },
    issues: [issue("x/y#4", fix(sent, conflict)), issue("x/y#5", fix(sent, auto)), issue("x/y#6", { ...fix(sent), labels: ["waiting"], body: `Look again by: ${AHEAD}` })],
    checks,
  })
  publish({
    both: card("both", { steps: [["land", "in review", "x/y#1 and x/y#2"]] }),
    lost: card("lost", { steps: [["land", "in review", "x/y#1. Waits for x/y#9 to merge"]] }),
    closed: card("closed", { steps: [["land", "in review", "x/y#1. Waits for x/y#9 to close"]] }),
    draft: card("draft", { steps: [["test", "in progress", "Waits for 2099-08-01"], ["land", "in review", "x/y#7 and x/y#1 and x/y#2", "test"]] }),
    waits: card("waits", { steps: [["land", "in review", "Waits for x/y#1 to merge and x/y#2 to merge"]] }),
  })
  const oak = host("oak", { issues: "org:x" })
  update({ "x/y#2": [{ isRequired: false, conclusion: "FAILURE" }] })
  const options = { config: readConfig(oak.config), env: oak.env, memory: {}, github: notRead() }
  const optional = await lookAt(options)
  assert.equal(why(optional.ready, "x/y#4"), "x/y#3 for it has a conflict")
  assert.match(why(optional.ready, "home/garden/lost"), /x\/y#9, closed without merging/u)
  assert.match(why(optional.waiting, "home/garden/closed"), /waits for its maintainers/u)
  assert.match(why(optional.waiting, "home/garden/draft"), /step land waits for step test, while x\/y#7 is a draft/u)
  assert.equal(optional.at, Date.parse(AHEAD))
  const due = await lookAt({ ...options, now: optional.at, read: false })
  assert.equal(why(due.ready, "x/y#6"), "its date has come")
  assert.match(why(optional.waiting, "home/garden/both"), /x\/y#1, which waits for its maintainers and x\/y#2, which merges by itself/u)
  assert.equal(why(optional.waiting, "x/y#5"), "x/y#2 fixes it and merges by itself")
  update({})
  const unread = oak.ready()
  for (const id of ["x/y#5", "home/garden/both"]) assert.match(why(unread.waiting, id), /couldn't be read/u)
  update({ "x/y#2": [{ isRequired: true, conclusion: "FAILURE" }] })
  const { ready } = oak.ready()
  for (const id of ["x/y#5", "home/garden/both", "home/garden/waits", "home/garden/draft"]) assert.match(why(ready, id), /x\/y#2 .*failed a check/u)
  const next = "Waits for x/y#1 to merge and x/y#2 to merge"
  publish({ waits: card("waits", { steps: [["build", "delivered", "—"]], next }) })
  assert.match(why(oak.ready().ready, "home/garden/waits"), /every step is settled, .*x\/y#2 failed a check/u)
  update({ "x/y#2": [{ isRequired: false, conclusion: "FAILURE" }] })
  publish({ draft: card("draft", { steps: [["test", "delivered", "—"], ["land", "in review", "x/y#7 and x/y#1 and x/y#2", "test"]] }) })
  assert.match(why(oak.ready().ready, "home/garden/draft"), /x\/y#7 is still a draft/u)
})

test("only a required failure stops auto-merge, on a card, its own wait, an issue's fix or a pull request found by search", { skip }, () => {
  const { host, publish, github, asked } = world()
  const oak = host("oak", { issues: "org:o" })
  publish({
    review: card("review", { steps: [["land", "in review", "https://github.com/o/r/pull/1"]] }),
    own: card("own", { next: "Land it. Waits for o/r#2 to merge" }),
  })
  const state = {
    refs: { "o/r#1": redPull("o/r#1"), "o/r#2": redPull("o/r#2", "ERROR", { headRefName: cardName("home/garden/own") }) },
    issues: [issue("o/r#3", { pulls: [{ number: 4, repository: { nameWithOwner: "o/r" } }] }), issue("o/r#11")],
    pulls: [
      redPull("o/r#4", "FAILURE", { closingIssuesReferences: { nodes: [{ number: 3, state: "OPEN", repository: { nameWithOwner: "o/r" } }] } }),
      redPull("o/r#5", "ERROR", { headRefName: cardName("o/r#11") }),
      redPull("o/r#6", "FAILURE", { autoMergeRequest: null }),
      redPull("o/r#7", "FAILURE", { mergeQueueEntry: { state: "QUEUED" } }),
      redPull("o/r#8", "FAILURE", { mergeable: "CONFLICTING" }),
      pull("o/r#9"), redPull("o/r#10", "PENDING"), redPull("o/r#12"), redPull("o/r#13", "SUCCESS"),
    ],
  }
  const job = (suite, conclusion) => ({ databaseId: 100 - suite, conclusion, isRequired: true, checkSuite: { databaseId: suite, workflowRun: { workflow: { id: "test" } } } })
  const runs = [{ isRequired: false, conclusion: "FAILURE" }, job(1, "CANCELLED"), job(2, "SUCCESS"), ...Array(176).fill({ isRequired: true, conclusion: "SUCCESS" })]
  const statuses = [{ isRequired: false, state: "ERROR" }, { isRequired: true, state: "PENDING" }]
  const checks = { "o/r#1": runs, "o/r#2": statuses, "o/r#4": statuses, "o/r#5": runs, "o/r#12": runs }
  github({ ...state, checks })
  const first = oak.ready()
  assert.deepEqual(ids(first.ready).sort(), ["o/r#6", "o/r#8", "o/r#9"])
  assert.equal(first.problems, undefined)
  assert.match(why(first.waiting, "home/garden/review"), /merges by itself/u)
  assert.match(why(first.waiting, "home/garden/own"), /waits for o\/r#2/u)
  // One question for all of them, and one more for each with over 100 checks.
  assert.equal(asked().match(/query=query\{a0:node/gu)?.length, 1)
  assert.equal(asked().match(/query\(\$id:/gu)?.length, 3)
  assert.match(oak.work("run", "home/garden/review").stderr, /merges by itself/u)

  github(state)
  const unread = oak.ready()
  assert.deepEqual(ids(unread.ready).sort(), ids(first.ready).sort())
  assert.match(why(unread.waiting, "o/r#3"), /couldn't be read/u)
  assert.match(why(unread.waiting, "o/r#11"), /couldn't be read/u)
  assert.match(why(unread.waiting, "o/r#12"), /couldn't be read/u)
  assert.match(unread.problems.join(" "), /cannot read checks/u)

  runs.push(job(4, "TIMED_OUT"), job(3, "SUCCESS"))
  statuses.push({ isRequired: true, state: "ERROR" })
  github({ ...state, checks })
  const { ready } = oak.ready()
  assert.ok(ids(ready).includes("home/garden/own"))
  for (const id of ["home/garden/review", "o/r#3", "o/r#6", "o/r#11", "o/r#12"]) assert.match(why(ready, id), /failed a check/u)
})

test("a moving pull request doesn't hide a required failure on the same review step or issue", { skip }, () => {
  const { host, publish, github } = world()
  const oak = host("oak", { issues: "org:o" })
  const review = (links) => card("review", { steps: [["land", "in review", links]] })
  publish({ first: review("o/r#1 and o/r#2"), last: review("o/r#2 and o/r#1") })
  const update = (run, status) => github({
    refs: { "o/r#1": redPull("o/r#1"), "o/r#2": redPull("o/r#2", "ERROR") },
    issues: [issue("o/r#3", { pulls: [{ number: 4, repository: { nameWithOwner: "o/r" } }] })],
    pulls: [
      redPull("o/r#4", "FAILURE", { closingIssuesReferences: { nodes: [{ number: 3, state: "OPEN", repository: { nameWithOwner: "o/r" } }] } }),
      redPull("o/r#5", "ERROR", { headRefName: cardName("o/r#3") }),
    ],
    checks: {
      "o/r#1": [{ isRequired: run, conclusion: "FAILURE" }], "o/r#2": [{ isRequired: status, state: "ERROR" }],
      "o/r#4": [{ isRequired: run, conclusion: "FAILURE" }], "o/r#5": [{ isRequired: status, state: "ERROR" }],
    },
  })
  update(false, false)
  assert.deepEqual(oak.ready().ready, [])
  for (const number of [1, 2]) {
    update(number === 1, number === 2)
    const { ready } = oak.ready()
    assert.deepEqual(ids(ready).sort(), ["home/garden/first", "home/garden/last", "o/r#3"])
    for (const id of ["home/garden/first", "home/garden/last"]) assert.ok(why(ready, id).includes(`o/r#${number} failed a check`))
    assert.equal(why(ready, "o/r#3"), `o/r#${number + 3} for it failed a check`)
  }
})

test("unread checks wait for a fresh poll without hiding a due look or an open review comment", { skip }, async () => {
  const { host, publish, github, asked } = world()
  const oak = host("oak")
  const review = (evidence) => card("review", { steps: [["land", "in review", evidence]] })
  publish({ later: review(`o/r#1. Look again by: ${AHEAD}`), due: review("o/r#1. Look again by: 2026-12-01"), comment: review("o/r#2") })
  const refs = { "o/r#1": redPull("o/r#1"), "o/r#2": redPull("o/r#2", "FAILURE", { reviewThreads: { nodes: [{ isResolved: false }] } }) }
  github({ refs })
  const options = { config: readConfig(oak.config), env: oak.env, memory: {}, github: notRead() }
  for (const read of [true, false, false]) {
    const { ready, waiting } = await lookAt({ ...options, read })
    assert.match(why(ready, "home/garden/due"), /date has come/u)
    assert.match(why(ready, "home/garden/comment"), /open review comment/u)
    assert.match(why(waiting, "home/garden/later"), /couldn't be read/u)
  }
  assert.equal(asked().match(/query\(\$id:/gu)?.length, 2)
  github({ refs, checks: { "o/r#1": [{ isRequired: true, conclusion: "FAILURE" }], "o/r#2": [{ isRequired: false, conclusion: "FAILURE" }] } })
  const { ready, waiting } = await lookAt(options)
  assert.equal(asked().match(/query=query\{a0:node/gu)?.length, 2)
  assert.match(why(waiting, "home/garden/later"), /2099/u)
  assert.match(why(ready, "home/garden/due"), /failed a check/u)
  assert.match(why(ready, "home/garden/comment"), /open review comment/u)
})

test("a next step holds the issues it names only on a card without a steps table", { skip }, () => {
  const { host, publish, github } = world()
  const numbers = Array.from({ length: 20 }, (_, index) => index + 1)
  github({ issues: [...numbers, 30].map((number) => issue(`o/r#${number}`)) })
  publish({
    table: card("table", { next: `Look at ${numbers.map((number) => `o/r#${number}`).join(", ")}.`, steps: [["a", "pending", "—"]] }),
    plain: card("plain", { next: "Fix o/r#30." }),
  })
  const { ready, waiting } = host("oak", { issues: "org:o" }).ready()
  assert.deepEqual(ids(ready).sort(), [...numbers.map((number) => `o/r#${number}`), "home/garden/plain", "home/garden/table"].sort())
  assert.match(why(waiting, "o/r#30"), /home\/garden\/plain/u)
})

test("a wait for a pull request that was closed without merging is work, and its reason says so", { skip }, () => {
  const { host, publish, github } = world()
  github({ refs: { "o/r#1": pull("o/r#1", { state: "CLOSED" }) } })
  publish({ merge: card("merge", { steps: [["a", "pending", "Waits for o/r#1 to merge"]] }), close: card("close", { steps: [["a", "pending", "Waits for o/r#1 to close"]] }) })
  const { ready } = host("oak").ready()
  assert.match(why(ready, "home/garden/merge"), /o\/r#1, closed without merging/u)
  assert.match(why(ready, "home/garden/close"), /its wait is over/u)
})

test("only issues that changed are read in full again, also by the next process", { skip }, () => {
  const { host, publish, github, asked } = world()
  publish({ a: card("a", { status: "drafting", next: "Water it." }) })
  const oak = host("oak", { issues: "org:o" })
  const old = { updatedAt: "2026-12-01T00:00:00Z" }
  const byOurs = [{ number: 4, repository: { nameWithOwner: "o/r" } }]
  const full = () => asked().split("\n").filter((line) => line.startsWith("read in full: ")).at(-1)?.slice(14)
  const times = () => asked().match(/read in full: /gu).length
  github({ issues: [issue("o/r#1", old), issue("o/r#2", old), issue("o/r#3", { ...old, state: "CLOSED" })] })
  assert.deepEqual(ids(oak.ready().ready).sort(), ["o/r#1", "o/r#2"])
  assert.equal(full().split(" ").length, 3)

  // A pull request that fixes it comes with the list.
  github({ issues: [issue("o/r#1", { ...old, pulls: byOurs }), issue("o/r#2", old)], refs: { "o/r#4": pull("o/r#4", { autoMergeRequest: { enabledAt: "x" } }) } })
  const linked = oak.ready()
  assert.equal(times(), 1)
  assert.match(why(linked.waiting, "o/r#1"), /merges by itself/u)
  assert.deepEqual(ids(linked.ready), ["o/r#2"])

  // GitHub leaves the date as it was when a label follows another change at once.
  const now = { updatedAt: new Date().toISOString() }
  github({ issues: [issue("o/r#1", now), issue("o/r#2", old)] })
  assert.deepEqual(ids(oak.ready().ready).sort(), ["o/r#1", "o/r#2"])
  github({ issues: [issue("o/r#1", { ...now, labels: ["blocked"] }), issue("o/r#2", old)] })
  assert.match(why(oak.ready().waiting, "o/r#1"), /labelled blocked/u)
  assert.equal(full(), "o/r#1")
  assert.equal(times(), 3)

  const file = path.join(workHome(oak.env), "issues.json")
  const kept = readStates(file)
  kept.issues["o/r#2"].readAt -= 86_400_000
  writeStates(file, kept)
  oak.ready()
  assert.equal(full(), "o/r#1 o/r#2")
})

test("an issue that is gone but still listed is left out, and any other failed read is said", { skip }, () => {
  const { host, publish, github } = world()
  publish({ a: card("a", { status: "drafting", next: "Water it." }) })
  const oak = host("oak", { issues: "org:o" })
  const issues = [issue("o/r#1"), issue("o/r#2")]
  github({ issues, unread: { "o/r#2": "NOT_FOUND" } })
  const gone = oak.ready()
  assert.deepEqual(ids(gone.ready), ["o/r#1"])
  assert.equal(gone.problems, undefined)
  github({ issues, unread: { "o/r#2": "RESOURCE_LIMITS_EXCEEDED" } })
  const failed = oak.ready()
  assert.deepEqual(ids(failed.ready), [])
  assert.match(failed.problems.join(), /refused to give the issues in full: no o\/r#2/u)
  github({ issues, refused: "rate limit exceeded" })
  assert.match(oak.ready().problems.join(), /refused to give the issues in full: rate limit exceeded/u)
})

test("issues are still offered when they can't be kept", { skip }, () => {
  const { host, publish, github } = world()
  publish({ a: card("a", { status: "drafting", next: "Water it." }) })
  const oak = host("oak", { issues: "org:o" })
  mkdirSync(path.join(workHome(oak.env), "issues.json"), { recursive: true })
  github({ issues: [issue("o/r#1")] })
  const { ready, problems } = oak.ready()
  assert.deepEqual(ids(ready), ["o/r#1"])
  assert.match(problems.join(), /couldn't be kept/u)
})

test("no pull request is offered while the issues can't be read, because one of them may have it", { skip }, () => {
  const { host, publish, github } = world()
  publish({ a: card("a", { status: "drafting", next: "Water it." }) })
  github({ noIssues: true, pulls: [pull("o/r#4", { headRefName: cardName("o/r#2") })] })
  assert.deepEqual(host("oak", { issues: "org:o" }).ready().ready, [])
})

test("an issue waits while the pull request that fixes it can't be read, and everything else still goes", { skip }, () => {
  const { host, publish, github } = world()
  publish({ a: card("a", { steps: [["build", "pending", "—"]] }) })
  github({ noRefs: true, issues: [issue("o/r#1", { pulls: [{ number: 70, repository: { nameWithOwner: "o/r" } }] }), issue("o/r#2")] })
  const { ready, waiting } = host("oak", { issues: "org:o" }).ready()
  assert.deepEqual(ids(ready), ["o/r#2", "home/garden/a"])
  assert.match(why(waiting, "o/r#1"), /couldn't be read/u)
})

test("what somebody else on our GitHub account pushed or said in the last two hours is theirs, whatever a bot says", { skip }, () => {
  const { host, publish, github, asked } = world()
  publish({ a: card("a", { status: "drafting", next: "Water it." }) })
  const updatedAt = new Date(Date.now() - 3_600_000).toISOString()
  const assignees = { totalCount: 1 }
  const said = (body, __typename = "User") => ({ body, updatedAt, viewerDidAuthor: true, author: { __typename } })
  const pushed = { nodes: [{ commit: { committedDate: updatedAt, statusCheckRollup: null } }] }
  github({
    issues: [issue("o/r#1", { comments: [said("Mine")] }), issue("o/r#2", { comments: [said("On it")], assignees }), issue("o/r#3", { assignees }), issue("o/r#6", { assignees, comments: [said(`<!-- ouro-claim: elm-${cardName("o/r#6")}-0a1b -->`)] }), issue("o/r#9", { assignees, createdAt: updatedAt })],
    pulls: [pull("o/r#4", { commits: pushed }), pull("o/r#5"), pull("o/r#7", { comments: { nodes: [said("Dropped from the queue", "Bot")] } })],
  })
  const { ready, waiting } = host("oak", { issues: "org:o" }).ready()
  assert.deepEqual(ids(ready).sort(), ["o/r#1", "o/r#3", "o/r#5", "o/r#6", "o/r#7"], "a claim by a worker whose seat is free holds nothing")
  for (const id of ["o/r#2", "o/r#4", "o/r#9"]) assert.match(why(waiting, id), /two hours/u)
  assert.match(asked(), /is:issue is:open sort:created-desc/u)
})

test("what can't be told is said, and nothing falls out of the list", { skip }, () => {
  const { host, publish, github } = world()
  publish({ broken: "---\nstatus: [\n---\n" })
  github({
    issues: [issue("o/r#1", { labels: ["waiting", "blocked"], comments: ["Look again by: 2026-12-01"] }), issue("o/r#2")],
    pulls: [pull("o/r#3", { closingIssuesReferences: { nodes: [{ number: 9, state: "OPEN", repository: { nameWithOwner: "else/where" } }] } }), pull("o/r#4", { closingIssuesReferences: { nodes: [{ number: 2, state: "OPEN", repository: { nameWithOwner: "o/r" } }] } })],
  })
  const { ready, waiting } = host("oak", { issues: "org:o" }).ready()
  assert.deepEqual(ids(ready).sort(), ["o/r#2", "o/r#3"])
  assert.match(why(waiting, "o/r#1"), /blocked/u)
  assert.match(why(waiting, "home/garden/broken"), /can't be read/u)
})

test("issues past the most that one GitHub search gives are read too", { skip }, () => {
  const { host, github, publish } = world()
  publish({ a: card("a", { status: "drafting", next: "Water it." }) })
  github({ most: 2, issues: [1, 2, 3, 4, 5].map((number) => issue(`o/r#${number}`, { createdAt: `2026-12-0${number}T00:00:00Z` })) })
  assert.deepEqual(host("oak", { issues: "org:o" }).ready().ready.map(({ id }) => id), [5, 4, 3, 2, 1].map((number) => `o/r#${number}`))
})

test("work ready says so when GitHub gives fewer than it counts", { skip }, () => {
  const { host, github, publish } = world()
  publish({ a: card("a", { status: "drafting", next: "Water it." }) })
  const oak = host("oak", { issues: "org:o" })
  // One closed while the search ran is no reason to say anything.
  github({ missing: 1, issues: [issue("o/r#1")] })
  assert.equal(oak.work("ready").status, 0)
  github({ missing: 6, issues: [issue("o/r#1")] })
  const run = oak.work("ready")
  assert.match(run.stdout, /o\/r#1/u)
  assert.match(run.stdout, /1 of 7/u)
  assert.equal(run.status, 1)
})

test("a published _meta/work-stopped.md stops everything, and taking it away starts it again", { skip }, () => {
  const { host, github, publish } = world()
  github({ issues: [issue("o/r#1")] })
  publish({ a: card("a", { steps: [["build", "pending", "—"]] }), "_meta/work-stopped.md": "Robin, 5 January:\n\"stop, all of it\"\n" })
  const oak = host("oak", { issues: "org:o" })
  const { ready, waiting } = oak.ready()
  assert.deepEqual(ready, [])
  for (const id of ["home/garden/a", "o/r#1"]) assert.match(why(waiting, id), /Robin, 5 January: "stop, all of it"/u)
  assert.match(oak.work("run", "o/r#1").stderr, /Robin/u)
  publish({ "_meta/work-stopped.md": null })
  assert.deepEqual(oak.ready().ready.map(({ id }) => id), ["o/r#1", "home/garden/a"])
})

test("an issue that a step filed elsewhere and waits for stays ready", { skip }, () => {
  const { host, github, publish } = world()
  github({ issues: [issue("o/r#4")], refs: { "o/r#4": issue("o/r#4") } })
  publish({ a: card("a", { steps: [["build", "pending", "Filed as O/r#4 for whoever owns the pump. Waits for o/r#4 to close"]] }) })
  const { ready, waiting } = host("oak", { issues: "org:o" }).ready()
  assert.deepEqual(ready.map(({ id }) => id), ["o/r#4"])
  assert.match(why(waiting, "home/garden/a"), /waits for o\/r#4/u)
})

test("a wait before the next action leaves the issue ready and holds the card until both runs finish", { skip }, () => {
  const { host, github, publish } = world()
  const oak = host("oak", { issues: "org:o" })
  const runs = "Waits for https://github.com/o/r/actions/runs/1 and Waits for https://github.com/o/r/actions/runs/2"
  publish({
    start: card("start", { steps: [["test", "pending", "Waits for o/r#4 to close. Then test it."]] }),
    middle: card("middle", { steps: [["ship", "blocked", "Built. Waits for o/r#5 to merge. Check the release."]] }),
    both: card("both", { steps: [["check", "merged", runs]] }),
    prose: card("prose", { next: "Row 21 waits for group 18. Paint it." }),
  })
  const state = { issues: [issue("o/r#4")], refs: { "o/r#4": issue("o/r#4"), "o/r#5": pull("o/r#5") } }
  github({ ...state, runs: { 1: "completed", 2: "queued" } })
  const { ready, waiting } = oak.ready()
  assert.deepEqual(ids(ready).sort(), ["home/garden/prose", "o/r#4"])
  assert.match(why(waiting, "home/garden/start"), /o\/r#4/u)
  assert.match(why(waiting, "home/garden/middle"), /o\/r#5/u)
  assert.match(why(waiting, "home/garden/both"), /runs\/2/u)
  github({ ...state, refs: { ...state.refs, "o/r#5": pull("o/r#5", { state: "MERGED" }) }, runs: { 1: "completed", 2: "completed" } })
  assert.deepEqual(ids(oak.ready().ready).sort(), ["home/garden/both", "home/garden/middle", "home/garden/prose", "o/r#4"])
})

test("a card goes on when its date has come, its card is done or what it names is over or doesn't exist, and waits for what can't be read", { skip }, () => {
  const { host, publish, github } = world()
  const merged = pull("o/r#1", { state: "MERGED", mergeCommit: { oid: "b".repeat(40) } })
  github({ refs: { "o/r#1": merged, "o/r#2": pull("o/r#2", { state: "CLOSED" }) }, unsure: ["o/r#8"], releases: [{ tagName: "v2-7", isDraft: false }], noCompare: true })
  const review = (number) => ({ steps: [["a", "in review", `https://github.com/o/r/pull/${number}`]] })
  publish({
    came: card("came", { next: "Water it. Waits for o/r#9 to close and 2026-12-02" }),
    merged: card("merged", review(1)),
    closed: card("closed", review(2)),
    unsure: card("unsure", { next: "Water it. Waits for o/r#8 to close" }),
    released: card("released", { next: "Try it. Waits for o/r#1 to be released in v2-*" }),
    after: card("after", { steps: [["a", "pending", "—"]] }).replace("track: garden", "track: garden\ndepends_on: [garden/came]"),
  })
  const { ready, waiting } = host("oak").ready()
  assert.deepEqual(ids(ready).sort(), ["home/garden/came", "home/garden/closed", "home/garden/merged"])
  assert.match(why(ready, "home/garden/merged"), /is merged/u)
  assert.match(why(ready, "home/garden/closed"), /was closed/u)
  assert.match(why(waiting, "home/garden/unsure"), /o\/r#8 .*couldn't be read/u)
  assert.match(why(waiting, "home/garden/released"), /the release of o\/r#1 .*couldn't be read/u)
  assert.match(why(waiting, "home/garden/after"), /it waits for garden\/came/u)
})

test("without a desk, a claim of this machine's own worker holds an issue until that worker was seen to end", { skip }, () => {
  const { host, github } = world()
  const claim = (worker) => ({ committedDate: new Date().toISOString(), message: `<!-- ouro-claim: ${worker} -->` })
  const mine = `box-alone-${cardName("o/r#1").slice(5)}-0a1b`
  github({ issues: [issue("o/r#1")], claims: { "o/r#1": claim(mine) } })
  const free = (worker, takeOver) => {
    const box = host("box", { issues: "org:o", desks: [], claims: "refs/ouro-claims/", takeOver })
    if (worker) writeStates(noteFile(box.env, "o/r#1"), { worker })
    return box.ready().ready.length === 1
  }
  assert.equal(free(null, ["true"]), false)
  assert.equal(free(mine.replace("0a1b", "0a1c"), ["true"]), false)
  assert.equal(free(mine, ["true"]), true)
  assert.equal(free(mine), false, "without takeOver, run would only be refused")
})

test("an issue whose pull request stopped is ready and says why", { skip }, () => {
  const { host, github } = world()
  github({ issues: [issue("o/r#1", { pulls: [{ number: 70, repository: { nameWithOwner: "o/r" } }] })], refs: { "o/r#70": pull("o/r#70", { mergeable: "CONFLICTING" }) } })
  const box = host("box", { issues: "org:o", desks: [] })
  assert.match(why(box.ready().ready, "o/r#1"), /o\/r#70 for it has a conflict/u)
})

test("what couldn't be read is said once, where the count is, and a config that can't be read says what to pass", { skip }, () => {
  const { host, publish, github } = world()
  publish({ a: card("a", { next: "Water it. Waits for o/r#1 to close" }) })
  github({ down: true })
  const oak = host("oak", { issues: "org:o" })
  const unread = oak.work("ready")
  assert.match(unread.stdout, /^0 ready, and there may be more:\n  .*no network.*\n1 waiting\n/u)
  assert.equal(`${unread.stdout}${unread.stderr}`.match(/no network/gu).length, 1)
  assert.equal(unread.status, 1)
  const lost = host("elm", { desks: [{ name: "home", repo: "/nowhere.git", branch: "main" }] }).work("ready")
  assert.match(lost.stderr, /\/nowhere\.git can't be reached/u)
  assert.ok(lost.status > 0)
  writeFileSync(oak.config, "{")
  const run = oak.work("ready")
  assert.equal(run.status, 2)
  assert.match(run.stderr, /can't be read as JSON[^]*--config/u)
})

test("a wait for something with a date after it ends with whichever comes first, on a card and on an issue", { skip }, () => {
  const { host, publish, github } = world()
  const wait = (ref, day) => `Waits for ${ref}. Look again by: ${day}`
  github({
    issues: [issue("o/r#1", { labels: ["waiting"], body: wait("o/r#7", "2026-12-01") }), issue("o/r#2", { labels: ["waiting"], comments: [`On hold.\n${wait("#8", AHEAD)}`] }), issue("o/r#3", { labels: ["waiting"], body: wait("o/r#7", AHEAD) })],
    refs: { "o/r#7": pull("o/r#7"), "o/r#8": pull("o/r#8", { state: "MERGED" }) },
  })
  publish({
    ...Object.fromEntries([["date", "o/r#7", "2026-12-01"], ["merged", "o/r#8", AHEAD], ["neither", "o/r#7", AHEAD]].map(([slug, ...when]) => [slug, card(slug, { steps: [["build", "blocked", wait(...when)]] })])),
    review: card("review", { steps: [["build", "in review", `o/r#7. ${wait("o/r#7 to merge", "2026-12-01")}`]] }),
  })
  const { ready, waiting } = host("oak", { issues: "org:o" }).ready()
  assert.deepEqual(ids(ready).sort(), ["home/garden/date", "home/garden/merged", "home/garden/review", "o/r#1", "o/r#2"])
  for (const id of ["home/garden/neither", "o/r#3"]) assert.match(why(waiting, id), /waits for o\/r#7 or 2099-01-05T00:00/u)
})

test("an issue labelled waiting needs no time: it waits for what it names, and is ready once that came or its own pull request stopped", { skip }, () => {
  const { host, publish, github } = world()
  const waits = (number, pulls = []) => issue(`o/r#${number}`, { labels: ["waiting"], comments: [`Waits for o/r#${number + 10} to merge\nThe hinge comes first.`], pulls: pulls.map((own) => ({ number: own, repository: { nameWithOwner: "o/r" } })) })
  github({
    issues: [waits(1, [11]), waits(2), waits(3), issue("o/r#4", { labels: ["waiting"], body: "For example:\n\n```\nWaits for o/r#13 to merge\n```\n", comments: ["Waits for the bakery"] })],
    refs: { "o/r#11": redPull("o/r#11"), "o/r#12": redPull("o/r#12"), "o/r#13": pull("o/r#13", { state: "MERGED" }) },
    checks: { "o/r#11": [{ isRequired: true, conclusion: "FAILURE" }] },
  })
  publish({ shed: card("shed") })
  const { ready, waiting } = host("oak", { issues: "org:o" }).ready()
  assert.deepEqual(ids(ready).filter((id) => id.startsWith("o/r")).sort(), ["o/r#1", "o/r#3"])
  assert.equal(why(ready, "o/r#1"), "o/r#11 for it failed a check")
  assert.match(why(waiting, "o/r#2"), /^it waits for o\/r#12/u)
  assert.equal(why(waiting, "o/r#4"), "it is labelled waiting")
})

test("a pull request without an issue, labelled waiting, waits for what it names before its conflict is anyone's work", { skip }, async () => {
  const { host, publish, github } = world()
  const head = "a".repeat(40)
  const red = redPull("o/r#23")
  const conflict = (number, body, { label = "waiting", ...extra } = {}) => pull(`o/r#${number}`, { headRefName: `topic-${number}`, mergeable: "CONFLICTING", labels: { nodes: [{ name: label }] }, comments: { nodes: [{ body, updatedAt: "2026-12-02T12:00:00Z", author: { __typename: "User" } }] }, ...extra })
  const merges = { autoMergeRequest: { enabledAt: "x" } }
  const time = `Look again by: ${AHEAD}`
  const pulls = [
    conflict(1, `o/r#11 replaces this.\n\nWaits for o/r#11 to merge. ${time}`), conflict(2, "Waits for o/r#12 to merge"), conflict(3, "Waits for o/r#13 to merge"), conflict(4, "Waits for the bakery"),
    conflict(5, "Waits for o/r#11 to merge", { label: "later" }), conflict(6, time), conflict(7, time, merges), conflict(8, "Waits for o/r#11 to merge", merges),
    conflict(9, "Waits for o/r#12 to merge", { labels: { nodes: [{ name: "blocked" }, { name: "waiting" }] } }),
    conflict(21, "Waits for o/r#21 to merge", merges), conflict(22, "Waits for https://github.com/o/r/actions/runs/5", { ...merges, headRefOid: head }),
    conflict(23, "Waits for o/r#23 to merge", { ...merges, mergeable: "MERGEABLE", commits: red.commits }),
  ]
  const refs = { "o/r#11": pull("o/r#11", merges), "o/r#12": pull("o/r#12", { state: "MERGED" }), "o/r#13": pull("o/r#13", { state: "CLOSED" }) }
  github({ issues: [], pulls, refs: { ...refs, "o/r#1": pulls[0], "o/r#2": pulls[1] }, runs: { 5: { status: "in_progress", head_sha: head } }, checks: { "o/r#23": [{ isRequired: true, conclusion: "FAILURE", completedAt: "2026-12-02T13:00:00Z" }] } })
  publish({ shed: card("shed") })
  const oak = host("oak", { issues: "org:o" })
  const { ready, waiting } = oak.ready()
  assert.deepEqual(ids(ready).filter((id) => id.startsWith("o/r")).sort(), ["o/r#2", "o/r#3", "o/r#4", "o/r#5", "o/r#7", "o/r#9", "o/r#21", "o/r#22", "o/r#23"].sort())
  assert.match(why(waiting, "o/r#1"), /^it waits for o\/r#11/u)
  assert.match(why(waiting, "o/r#6"), /^it waits for 2099-01-05/u)
  for (const number of [2, 4, 5, 7, 9, 21]) assert.equal(why(ready, `o/r#${number}`), "our pull request has a conflict")
  assert.match(why(ready, "o/r#22"), /^our pull request has a conflict/u)
  assert.equal(why(ready, "o/r#23"), "our pull request failed a check")
  assert.match(why(ready, "o/r#3"), /o\/r#13, closed without merging/u)
  const again = (number) => judgeAgain({ issue: `o/r#${number}`, branch: "mine", env: oak.env })
  assert.match((await again(1)).waits, /^it waits for o\/r#11/u, "a wait written since the list was read holds it too")
  assert.equal(await again(2), null)
  github({ issues: [issue("o/r#20", { labels: ["waiting"], comments: ["Waits for o/r#11 to merge"] })], pulls: [pulls[7]], refs })
  const { at } = await lookAt({ config: readConfig(oak.config), env: oak.env, memory: {} })
  assert.equal(at, Infinity, "without a time, nothing asks for another look before the usual one")
})

test("an issue whose own pull request failed a required check is ready while that commit's run goes on, and still waits for anything else", { skip }, async () => {
  const { host, publish, github } = world()
  const [head, older] = ["a".repeat(40), "b".repeat(40)]
  const run = (id) => `Waits for https://github.com/o/r/actions/runs/${id}`
  const cancelled = { id: 4, workflow_id: 7, run_number: 8, head_repository: { id: 1 }, head_branch: "topic", event: "push", created_at: "2026-12-01T00:00:00Z", status: "completed", conclusion: "cancelled", head_sha: older }
  const waits = { 1: run(1), 2: `${run(1)}. Look again by: ${AHEAD}`, 3: `Waits for O/r#50 to merge and ${AHEAD}`, 4: run(4), 5: run(2), 6: `Look again by: ${AHEAD}`, 7: "Waits for o/r#51 to close", 8: run(1), 9: run(1), 10: `${run(1)}. Look again by: 2026-12-02` }
  const issues = Object.entries(waits).map(([number, body]) => issue(`o/r#${number}`, { labels: [number === "8" ? "blocked" : "waiting"], body, pulls: [{ number: number === "9" ? 52 : 50, repository: { nameWithOwner: "o/r" } }] }))
  const green = pull("o/r#52", { headRefOid: head })
  github({
    issues, refs: { "o/r#1": issues[0], "o/r#50": redPull("o/r#50"), "O/r#50": redPull("o/r#50"), "o/r#51": issue("o/r#51"), "o/r#52": green }, checks: { "o/r#50": [{ isRequired: true, conclusion: "FAILURE" }] },
    runs: { 1: { status: "in_progress", head_sha: head }, 2: { status: "in_progress", head_sha: older }, 4: cancelled },
    workflows: { "/repos/o/r/actions/workflows/7/runs push topic": [{ ...cancelled, id: 5, run_number: 9, status: "queued", conclusion: null, head_sha: head }, cancelled] },
  })
  publish({ shed: card("shed") })
  const oak = host("oak", { issues: "org:o" })
  const { ready } = oak.ready()
  const mine = ready.filter(({ id }) => id.startsWith("o/r"))
  assert.deepEqual(ids(mine).sort(), ["o/r#1", "o/r#10", "o/r#2", "o/r#3", "o/r#4"])
  assert.equal(mine[0].id, "o/r#10", "a date that came still goes first")
  for (const number of [1, 2, 3]) assert.equal(why(mine, `o/r#${number}`), "o/r#50 for it failed a check")
  assert.match(why(mine, "o/r#4"), /^o\/r#50 for it failed a check; see .*runs\/5 /u)
  assert.equal((await judgeAgain({ issue: "o/r#1", branch: "mine", env: oak.env })).reason, "o/r#50 for it failed a check")
})

test("a wait that is only a time ends when the issue's own pull request, set to merge, has a conflict or failed a required check since", { skip }, async () => {
  const { host, publish, github } = world()
  const at = (hour) => `2026-12-02T${hour}:00:00Z`
  const time = `Look again by: ${AHEAD}`
  const conflict = { mergeable: "CONFLICTING", autoMergeRequest: { enabledAt: "x" } }
  const waits = (number, body, { label = "waiting", ...extra } = {}) => issue(`o/r#${number}`, { labels: [label], comments: [{ body, updatedAt: at(12) }], pulls: [{ number: number + 50, repository: { nameWithOwner: "o/r" } }], ...extra })
  const red = (time, more = {}) => ({ isRequired: true, conclusion: "FAILURE", completedAt: time && at(time), ...more })
  const checks = { 5: [red("14"), red("13")], 6: [red("14"), red("11")], 7: [{ isRequired: true, state: "FAILURE", createdAt: at("13") }], 8: [red("13")], 9: [red()], 10: [red("13")], 11: [red("13")], 12: [red("13")] }
  const issues = [
    waits(1, time), waits(2, time), waits(3, time, { label: "blocked" }), waits(4, `Waits for o/r#90 to close. ${time}`),
    waits(5, time), waits(6, time), waits(7, time), waits(8, `Waits for o/r#90 to close. ${time}`), waits(9, time), waits(10, "Waits for o/r#90 to close", { body: time }),
    waits(11, `Waits for ${AHEAD}`), waits(12, time, { comments: [{ body: time, updatedAt: at(12) }, { body: "I'll look again by Friday", updatedAt: at(15) }] }),
    waits(13, time, { closedByPullRequestsReferences: { nodes: [56, 51].map((number) => ({ number, repository: { nameWithOwner: "o/r" } })) } }),
  ]
  github({
    issues, checks: Object.fromEntries(Object.entries(checks).map(([number, found]) => [`o/r#${Number(number) + 50}`, found])),
    refs: {
      "o/r#1": issues[0], "o/r#5": issues[4], "o/r#90": issue("o/r#90"), "o/r#51": pull("o/r#51", conflict), "o/r#52": pull("o/r#52", { ...conflict, autoMergeRequest: null }), "o/r#53": pull("o/r#53", conflict), "o/r#54": pull("o/r#54", conflict),
      ...Object.fromEntries(Object.keys(checks).map((number) => `o/r#${Number(number) + 50}`).map((ref) => [ref, redPull(ref)])),
    },
  })
  publish({ shed: card("shed") })
  const oak = host("oak", { issues: "org:o" })
  const { ready } = oak.ready()
  const mine = ready.filter(({ id }) => id.startsWith("o/r"))
  assert.deepEqual(ids(mine).sort(), ["o/r#1", "o/r#11", "o/r#12", "o/r#13", "o/r#5", "o/r#7"])
  for (const number of [1, 13]) assert.equal(why(mine, `o/r#${number}`), "o/r#51 for it has a conflict")
  for (const number of [5, 7, 11, 12]) assert.equal(why(mine, `o/r#${number}`), `o/r#${number + 50} for it failed a check`)
  for (const [number, said] of [[1, "has a conflict"], [5, "failed a check"]]) assert.equal((await judgeAgain({ issue: `o/r#${number}`, branch: "mine", env: oak.env })).reason, `o/r#${number + 50} for it ${said}`)
})

test("a wait ends when the merge queue dropped the issue's own pull request since its last commit, over a conflict or a failed required check", { skip }, async () => {
  const { host, publish, github } = world()
  const at = (hour) => `2026-12-02T${hour}:00:00Z`
  const time = `Look again by: ${AHEAD}`
  const waits = (number, body) => issue(`o/r#${number}`, { labels: ["waiting"], comments: [{ body, updatedAt: at(12) }], pulls: [{ number: number + 50, repository: { nameWithOwner: "o/r" } }] })
  const dropped = (number, { queued = "11", state = "SUCCESS", ...extra } = {}) => pull(`o/r#${number}`, { queued: { nodes: queued ? [{ createdAt: at(queued) }] : [] }, commits: { nodes: [{ commit: { committedDate: at(10), statusCheckRollup: { state, id: `o/r#${number}` } } }] }, ...extra })
  const conflict = { mergeable: "CONFLICTING" }
  const red = { state: "FAILURE" }
  // The queue tests a commit of its own, so these stay green themselves.
  const left = (time, reason = "failed_checks") => ({ unqueued: { nodes: [{ createdAt: `2026-12-02T${time.padEnd(5, ":00")}:00Z`, reason }] } })
  const issues = [waits(1, time), waits(2, "Waits for o/r#52 to merge"), waits(3, time), waits(4, time), waits(5, time), waits(6, time), waits(7, time), waits(8, time), waits(9, time), waits(10, time), waits(11, time)]
  const pulls = [
    dropped(51, conflict), dropped(52, conflict), dropped(53, red), dropped(54, red), dropped(55, { ...conflict, isDraft: true }),
    dropped(56, { ...conflict, queued: null }), dropped(57, { ...conflict, queued: "09" }), dropped(58, { ...red, queued: null }),
    dropped(59, left("13")), dropped(60, left("11:30")), dropped(61, left("13", "manual")),
  ]
  const failedAt = (hour) => [{ isRequired: true, conclusion: "FAILURE", completedAt: at(hour) }]
  github({
    issues, checks: { "o/r#53": failedAt("13"), "o/r#54": failedAt("11"), "o/r#58": failedAt("13") },
    refs: Object.fromEntries([issues[0], issues[2], issues[8], ...pulls].map((node) => [`o/r#${node.number}`, node])),
  })
  publish({ shed: card("shed") })
  const oak = host("oak", { issues: "org:o" })
  const mine = oak.ready().ready.filter(({ id }) => id.startsWith("o/r"))
  assert.deepEqual(ids(mine).sort(), ["o/r#1", "o/r#2", "o/r#3", "o/r#9"])
  for (const [number, said] of [[1, "has a conflict"], [2, "has a conflict"], [3, "failed a check"], [9, "failed a check in the merge queue"]]) assert.equal(why(mine, `o/r#${number}`), `o/r#${number + 50} for it ${said}`)
  for (const [number, said] of [[1, "has a conflict"], [3, "failed a check"], [9, "failed a check in the merge queue"]]) assert.equal((await judgeAgain({ issue: `o/r#${number}`, branch: "mine", env: oak.env })).reason, `o/r#${number + 50} for it ${said}`)
})

test("a conflict in an issue's own pull request, set to merge, ends a wait for it or for a run of its newest commit", { skip }, async () => {
  const { host, publish, github } = world()
  const [head, older] = ["a".repeat(40), "b".repeat(40)]
  const run = (id) => `Waits for https://github.com/o/r/actions/runs/${id}`
  const conflict = { mergeable: "CONFLICTING", autoMergeRequest: { enabledAt: "x" }, headRefOid: head }
  const waits = (number, body, pulls, label = "waiting") => issue(`o/r#${number}`, { labels: [label], body, pulls: pulls.map((own) => ({ number: own, repository: { nameWithOwner: "o/r" } })) })
  const issues = [
    waits(1, `${run(1)}. Look again by: ${AHEAD}`, [51]), waits(2, "Waits for O/r#51 to merge and https://github.com/o/r/actions/runs/2", [51]),
    waits(3, run(1), [52]), waits(4, run(2), [51]), waits(5, run(1), [51], "blocked"), waits(6, "Waits for o/r#90 to close", [51]),
    waits(7, run(1), [53, 51]),
  ]
  github({
    issues, runs: { 1: { status: "in_progress", head_sha: head }, 2: { status: "in_progress", head_sha: older } }, checks: { "o/r#53": [{ isRequired: true, conclusion: "FAILURE" }] },
    refs: { "o/r#1": issues[0], "o/r#90": issue("o/r#90"), "o/r#51": pull("o/r#51", conflict), "O/r#51": pull("o/r#51", conflict), "o/r#52": pull("o/r#52", { ...conflict, autoMergeRequest: null }), "o/r#53": { ...redPull("o/r#53"), headRefOid: older } },
  })
  publish({ shed: card("shed") })
  const oak = host("oak", { issues: "org:o" })
  const mine = oak.ready().ready.filter(({ id }) => id.startsWith("o/r"))
  assert.deepEqual(ids(mine).sort(), ["o/r#1", "o/r#2", "o/r#7"])
  for (const number of [1, 2, 7]) assert.equal(why(mine, `o/r#${number}`), "o/r#51 for it has a conflict")
  assert.equal((await judgeAgain({ issue: "o/r#1", branch: "mine", env: oak.env })).reason, "o/r#51 for it has a conflict")
})

test("work that waits for its own pull request on another branch is ready when that one stops, and other work still waits for it", { skip }, () => {
  const { host, publish, github } = world()
  const auto = { autoMergeRequest: { enabledAt: "x" } }
  const states = { 11: redPull("o/r#11"), 12: pull("o/r#12", { ...auto, mergeable: "CONFLICTING" }), 13: pull("o/r#13"), 14: pull("o/r#14", auto) }
  const numbers = Object.keys(states)
  // GitHub doesn't mind the case of a name.
  const body = (number) => `Waits for O/r#${number} to merge. Look again by: ${AHEAD}`
  github({
    issues: numbers.flatMap((number) => [
      issue(`o/r#${number - 10}`, { labels: ["waiting"], body: body(number), pulls: [{ number: Number(number), repository: { nameWithOwner: "o/r" } }] }),
      issue(`o/r#${number - -10}`, { labels: ["waiting"], body: body(number) }),
    ]),
    refs: Object.fromEntries(Object.entries(states).flatMap(([number, found]) => [[`o/r#${number}`, found], [`O/r#${number}`, found]])),
    checks: { "o/r#11": [{ isRequired: true, conclusion: "FAILURE" }] },
  })
  publish(Object.fromEntries(numbers.flatMap((number) => [
    [`own${number}`, card(`own${number}`, { steps: [["land", "in review", `https://github.com/o/r/pull/${number} is up. ${body(number)}`]] })],
    [`other${number}`, card(`other${number}`, { steps: [["land", "in review", body(number)]] })],
    [`after${number}`, card(`after${number}`, { steps: [["land", "pending", `o/r#${number} has the fix. ${body(number)}`]] })],
    [`on${number}`, card(`on${number}`, { steps: [["land", "in review", `o/r#14 is up, on top of o/r#${number}. ${body(number)}`]] })],
  ])))
  const { ready, waiting } = host("oak", { issues: "org:o" }).ready()
  assert.deepEqual(ids(ready).sort(), ["home/garden/own11", "home/garden/own12", "home/garden/own13", "o/r#1", "o/r#2", "o/r#3"])
  const stopped = ["o/r#11 for it failed a check", "o/r#12 for it has a conflict", "o/r#13 for it is open and nothing will merge it"]
  stopped.forEach((reason, at) => {
    assert.equal(why(ready, `o/r#${at + 1}`), reason)
    assert.ok(why(ready, `home/garden/own1${at + 1}`).endsWith(reason.replace("for it ", "")))
  })
  assert.match(why(waiting, "o/r#4"), /o\/r#14 fixes it and merges by itself/u)
  assert.match(why(waiting, "home/garden/own14"), /waits for O\/r#14/u)
})

test("the newest ask goes first, and an issue it waits for takes its place", { skip }, () => {
  const { host, publish, github } = world()
  github({ issues: [issue("o/r#1"), issue("o/r#2", { labels: ["priority"] })], refs: { "o/r#1": issue("o/r#1") } })
  const steps = [["build", "pending", "—"]]
  publish({
    a: card("a", { steps, asked: '- **3 December 2026, 7:38pm, Robin:** "a door"\n  - [ ] A door' }),
    b: card("b", { steps: [["build", "pending", "Waits for o/r#1 to close"]], asked: "- [x] A wall, 9 December 2026\n- [ ] A gate, 2026-12-08" }),
    c: card("c", { steps, asked: '- **3 December 2026, 9:10pm, Robin:** "a roof"\n  - [ ] A roof' }),
    d: card("d", { steps, by: "operator", created: "2026-12-05T00:00:00Z" }),
    e: card("e", { steps }),
    // Something asked for waits for a card that waits for another one.
    f: card("f", { steps: [["build", "pending", "task:garden/g"]], asked: "- [ ] A pond, 2026-12-10" }),
    g: card("g", { steps: [["dig", "pending", "task:garden/h"]] }),
    h: card("h", { steps }),
    // An older ask that waits for the same issue leaves its place alone, and a paused one gives none.
    i: card("i", { steps: [["build", "pending", "Waits for o/r#1 to close"]], asked: "- [ ] A path, 2026-12-02" }),
    j: card("j", { status: "paused", steps: [["build", "pending", "Waits for o/r#2 to close"]], asked: "- [ ] A well, 2026-12-11" }),
  })
  assert.deepEqual(ids(host("oak", { issues: "org:o" }).ready().ready), ["home/garden/h", "o/r#1", "home/garden/d", "home/garden/c", "home/garden/a", "o/r#2", "home/garden/e"])
})

test("among the asks, work whose pull request stopped takes turns with the rest, the one left longest first", { skip }, () => {
  const { host, publish, github, git: bare } = world()
  const at = (day) => `2026-12-${day}T00:00:00Z`
  const left = (number, day, extra) => pull(`o/r#${number}`, { mergeable: "CONFLICTING", headRefName: `topic-${number}`, commits: { nodes: [{ commit: { committedDate: at(day), statusCheckRollup: null } }] }, ...extra })
  const pulls = [left(11, "10"), left(12, "12"), left(13, "11"), left(14, "01")]
  const fixedBy = (ref, number, extra) => issue(ref, { pulls: [{ number, repository: { nameWithOwner: "o/r" } }], ...extra })
  const ask = (slug, day, steps) => card(slug, { asked: `- [ ] A door, 2026-12-${day}`, steps })
  const fresh = [["build", "pending", "—"]]
  const cards = {
    old: ask("old", "02", [["paint", "pending", "—"], ["hang", "in review", "https://github.com/o/r/pull/11"]]),
    later: ask("later", "09", [["build", "in review", "https://github.com/o/r/pull/12"]]),
    newest: ask("newest", "20", fresh),
  }
  const state = {
    issues: [
      fixedBy("o/r#3", 13, { labels: ["asked-for"] }), issue("o/r#5", { labels: ["asked-for"], comments: ["https://github.com/o/r/tree/draft"] }),
      // Nobody asked for these, so the newest still goes first.
      fixedBy("o/r#4", 14, { labels: ["docs"] }), issue("o/r#6", { labels: ["docs"], createdAt: at("02") }),
    ],
    branches: { "o/r#draft": { ahead: 1, date: at("09") } },
    refs: Object.fromEntries(pulls.map((one) => [`o/r#${one.number}`, one])),
  }
  publish(cards)
  github(state)
  const oak = host("oak", { issues: "org:o" })
  const order = () => ids(oak.ready().ready).map((id) => id.replace("home/garden/", ""))
  const first = oak.ready().ready
  assert.deepEqual(order(), ["o/r#5", "old", "newest", "o/r#3", "later", "o/r#6", "o/r#4"])
  assert.match(why(first, "home/garden/old"), /step hang .*o\/r#11 has a conflict/u, "its agent is told about the step that stopped, too")
  assert.match(why(first, "home/garden/old"), /^step paint /u)

  // An older ask that was split up is no newer than any of them, and doesn't pass them either.
  publish({ ...cards, one: ask("one", "08", fresh), two: ask("two", "07", fresh) })
  const turns = () => order().slice(1, 7)
  assert.deepEqual(turns(), ["old", "newest", "o/r#3", "one", "later", "two"])

  const memory = (states) => writeStates(path.join(workHome({ HOME: oak.home, XDG_STATE_HOME: path.join(oak.home, "state") }), "serve.json"), states)
  memory({ "home/garden/old": { ended: Date.parse(at("11")) + 1 } })
  assert.deepEqual(turns(), ["o/r#3", "newest", "old", "one", "later", "two"], "it had a turn, so the one left longer goes first")
  memory({ "home/garden/old": { ended: Date.parse(at("20")), fails: 1, same: 1, until: 1 } })
  assert.deepEqual(turns(), ["o/r#3", "newest", "later", "one", "old", "two"], "a try that got no further doesn't put it behind every other ask")

  memory({})
  const cutOff = (day) => {
    const record = { seat: "home/garden/old", asked: asksOf({ open: ["A door, 2026-12-02"], quotes: [] }), unfinished: true, cuts: 1 }
    const sha = bare("commit-tree", bare("hash-object", "-w", "-t", "tree", "/dev/null"), "-m", JSON.stringify(record))
    const ref = `refs/seats/${hashOf(record.seat)}`
    bare("update-ref", ref, sha)
    writeStates(path.join(drainsHome({ env: oak.env }), "seats-seen.json"), { [ref]: { sha, at: Date.parse(at(day)), record } })
  }
  cutOff("20")
  assert.deepEqual(turns(), ["o/r#3", "newest", "later", "one", "old", "two"], "being cut off again and again counts as its turn, and doesn't put it behind every other ask")
})

test("an issue another machine's agent has had since GitHub was read waits until it has been read again", { skip }, async () => {
  const { host, publish, github, sit } = world()
  publish({ shed: card("shed", { steps: [["a", "pending", "—"]] }) })
  github({ issues: [issue("o/r#1"), issue("o/r#2"), issue("o/r#3"), issue("o/r#4")] })
  const oak = host("oak", { issues: "org:o" })
  const all = ["home/garden/shed", "o/r#1", "o/r#2", "o/r#3", "o/r#4"]
  const known = notRead()
  const look = async (read) => {
    const { ready, waiting } = await lookAt({ config: readConfig(oak.config), env: oak.env, memory: {}, github: known, read })
    return { ready: ids(ready).sort(), why: why(waiting, "o/r#1") }
  }
  // This one's agent is there when GitHub is read, and may still change something after that.
  const before = sit("o/r#1", "elm")
  assert.deepEqual((await look(true)).ready, all.filter((id) => id !== "o/r#1"))
  before()
  const after = ["home/garden/shed", "o/r#2"].map((id) => sit(id, "elm"))
  // An agent of this machine's own is judged when it ends.
  after.push(sit("o/r#3", "oak", { pid: process.pid }))
  await look(false)
  after[0]()
  after[1]()
  after[2]()
  // No look came while this one's agent was there, and then it was cut off.
  sit("o/r#4", "elm", { unfinished: true })
  const { ready, why: said } = await look(false)
  assert.deepEqual(ready, ["home/garden/shed", "o/r#3"], "a card is read at every look, so it needn't wait")
  assert.match(said, /another machine's agent has had it since GitHub was last read/u)
  assert.deepEqual((await look(true)).ready, all)
  assert.deepEqual((await look(false)).ready, all)
})

test("one issue that a stopped pull request fixes takes the place of the newest asked-for card that waits for it", { skip }, () => {
  const { host, publish, github } = world()
  const fixedBy = (ref, number, extra) => issue(ref, { pulls: [{ number, repository: { nameWithOwner: "o/r" } }], ...extra })
  // One agent is enough for a pull request, so the oldest issue that is free stands for it.
  const linked = [fixedBy("o/r#3", 5, { createdAt: "2026-12-04T00:00:00Z" }), fixedBy("o/r#7", 5, { createdAt: "2026-12-03T00:00:00Z" }), fixedBy("o/r#8", 5, { createdAt: "2026-12-02T00:00:00Z", labels: ["waiting"] })]
  const stopped = pull("o/r#5", { mergeable: "CONFLICTING", closingIssuesReferences: { nodes: linked } })
  // A worker's own pull request may not say which issue it fixes, but its branch does.
  const own = pull("o/r#6", { mergeable: "CONFLICTING", headRefName: cardName("o/r#4") })
  github({ issues: [...linked, issue("o/r#2", { labels: ["priority"] }), issue("o/r#4", { labels: ["docs"] })], pulls: [stopped, own], refs: { "o/r#5": stopped, "o/r#6": own } })
  const asks = (slug, day, evidence) => card(slug, { asked: `- [ ] A door, 2026-12-${day}`, steps: [["a", "pending", evidence]] })
  publish({
    arch: asks("arch", "09", "—"),
    door: asks("door", "08", "Waits for o/r#5 to merge"),
    gate: asks("gate", "07", "—"),
    path: asks("path", "06", "Waits for o/r#6 to merge"),
    shed: asks("shed", "05", "Waits for o/r#5 to merge"),
    well: asks("well", "04", "—"),
  })
  assert.deepEqual(ids(host("oak", { issues: "org:o" }).ready().ready), ["o/r#7", "home/garden/arch", "o/r#4", "home/garden/gate", "home/garden/well", "o/r#2", "o/r#3"])
})

test("an issue keeps the better of its own place and the one from its pull request, and one that waits for another pull request doesn't take it", { skip }, () => {
  const { host, publish, github } = world()
  const fixedBy = (ref, numbers, extra) => issue(ref, { pulls: numbers.map((number) => ({ number, repository: { nameWithOwner: "o/r" } })), ...extra })
  const linked = [fixedBy("o/r#3", [5], { createdAt: "2026-12-04T00:00:00Z", labels: ["docs"] }), fixedBy("o/r#7", [5, 9], { createdAt: "2026-12-03T00:00:00Z" })]
  const stopped = pull("o/r#5", { mergeable: "CONFLICTING", closingIssuesReferences: { nodes: linked } })
  const moving = pull("o/r#9", { autoMergeRequest: { enabledAt: "2026-12-05T00:00:00Z" } })
  github({ issues: [...linked, issue("o/r#2", { labels: ["priority"] })], pulls: [stopped, moving], refs: { "o/r#3": linked[0], "o/r#5": stopped, "o/r#9": moving } })
  const asks = (slug, day, evidence) => card(slug, { asked: `- [ ] A door, 2026-12-${day}`, steps: [["a", "pending", evidence]] })
  publish({ door: asks("door", "08", "Waits for o/r#5 to merge"), gate: asks("gate", "07", "—"), well: asks("well", "04", "Waits for o/r#3 to close") })
  assert.deepEqual(ids(host("oak", { issues: "org:o" }).ready().ready), ["o/r#3", "home/garden/gate", "o/r#2"])
})

test("what keeps a main red goes first among the asks, and so does a card it points to, until it's closed or its step waits", { skip }, () => {
  const { host, publish, github } = world()
  const red = (number) => issue(`o/r#${number}`, { labels: ["fixes-main"] })
  github({ issues: [red(1), red(2), red(3), issue("o/r#4")], refs: { "o/r#3": red(3) } })
  const on = (day) => `- [ ] A door, 2026-12-${day}`
  const steps = (...evidence) => evidence.map((text, index) => [`s${index}`, "in progress", text])
  publish({
    newest: card("newest", { steps: steps("o/r#4"), asked: on("20") }),
    first: card("first", { steps: steps("build it", "fix o/r#1"), asked: on("05") }),
    second: card("second", { steps: steps("o/r#2: see task:garden/gone, now task:garden/helper"), asked: on("04") }),
    third: card("third", { steps: steps("o/r#2: see task:garden/helper"), asked: on("04") }),
    helper: card("helper", { steps: steps("dig") }),
    later: card("later", { steps: steps("dig", `o/r#3. Waits for ${AHEAD}`), asked: on("03") }),
    until: card("until", { steps: steps("dig", "Waits for o/r#3 to close"), asked: on("02") }),
  })
  const oak = host("oak", { issues: "org:o" })
  assert.deepEqual(ids(oak.ready().ready).slice(0, 4), ["home/garden/first", "home/garden/helper", "home/garden/newest", "home/garden/later"])
  github({ issues: [issue("o/r#4")] })
  assert.deepEqual(ids(oak.ready().ready), ["newest", "first", "helper", "later", "until"].map((slug) => `home/garden/${slug}`))
})

test("an issue about a red main that no card has goes before what was asked for, and waits like any other", { skip }, () => {
  const { host, publish, github } = world()
  const on = (ref, label, day) => issue(ref, { labels: [label], createdAt: `2026-12-${day}T00:00:00Z` })
  const issues = [on("o/r#1", "asked-for", "20"), on("o/r#2", "fixes-main", "03"), on("o/r#3", "priority", "21"), issue("o/r#4", { labels: ["fixes-main", "waiting"], body: `Look again by: ${AHEAD}` }), on("o/r#5", "fixes-main", "05")]
  github({ issues })
  publish({ asks: card("asks", { steps: [["dig", "pending", "—"]], asked: "- [ ] A door, 2026-12-22" }) })
  const { ready, waiting } = host("oak", { issues: "org:o" }).ready()
  assert.deepEqual(ids(ready), ["o/r#5", "o/r#2", "home/garden/asks", "o/r#1", "o/r#3"])
  assert.match(why(waiting, "o/r#4"), /^it waits for /u)
  // One that a card has too doesn't overtake that card.
  const its = on("o/r#2", "fixes-main", "03")
  github({ issues: [its], refs: { "o/r#2": its } })
  publish({
    asks: card("asks", { steps: [["dig", "pending", "—"]], asked: "- [ ] A door, 2026-12-22" }),
    has: card("has", { steps: [["fix", "pending", "For o/r#2"]] }),
    needs: card("needs", { steps: [["use", "pending", "Waits for o/r#2 to close"]], asked: "- [ ] A gate, 2026-12-21" }),
  })
  assert.deepEqual(ids(host("oak", { issues: "org:o" }).ready().ready), ["home/garden/has", "home/garden/asks", "o/r#2"])
})

const hurt = (ref, line, extra) => issue(ref, { authorAssociation: "MEMBER", body: `It went wrong.\n\n${line}`, labels: ["docs"], ...extra })

test("an issue that says who it hurt goes between a red main and the asks: what can't be undone first, then the newest day", { skip }, () => {
  const { host, publish, github } = world()
  const says = (line, authorAssociation) => ({ body: line, authorAssociation })
  github({ issues: [
    hurt("o/r#1", "Hurt: 2026-12-02, somebody got a text twice"),
    hurt("o/r#2", "**Hurt:** 2026-12-04, somebody got a wrong number"),
    hurt("o/r#3", "Hurt: 2026-11-30, can't be undone: a file lost its end, in a try"),
    issue("o/r#4", { labels: ["fixes-main"] }),
    issue("o/r#5", { labels: ["asked-for"], authorAssociation: "MEMBER" }),
    // A stranger's issue counts once somebody of ours says it in a comment.
    hurt("o/r#6", "It broke.", { authorAssociation: "NONE", comments: [says("Hurt: 2026-12-03, the person who wrote this", "COLLABORATOR")] }),
    // None of these does: a stranger's line, one in a sentence, an example, no such day, a day to come, and one that waits.
    hurt("o/r#10", "Hurt: 2026-12-05, me", { authorAssociation: "NONE", comments: [says("Hurt: 2026-12-05, me too", "CONTRIBUTOR")] }),
    hurt("o/r#11", "Write Hurt: 2026-12-05, and who"),
    hurt("o/r#12", "```\nHurt: 2026-12-05, somebody\n```"),
    hurt("o/r#13", "Hurt: 2026-13-45, somebody"),
    hurt("o/r#14", `Hurt: ${AHEAD.slice(0, 10)}, somebody`),
    hurt("o/r#15", `Hurt: 2026-12-05, somebody\n\nLook again by: ${AHEAD}`, { labels: ["waiting"] }),
  ] })
  publish({ asks: card("asks", { steps: [["dig", "pending", "—"]], asked: "- [ ] A door, 2026-12-22" }) })
  const { ready, waiting } = host("oak", { issues: "org:o" }).ready()
  assert.deepEqual(ids(ready).slice(0, 7), ["o/r#4", "o/r#3", "o/r#2", "o/r#6", "o/r#1", "home/garden/asks", "o/r#5"])
  assert.deepEqual(ids(ready).slice(7).sort(), ["o/r#10", "o/r#11", "o/r#12", "o/r#13", "o/r#14"])
  assert.deepEqual(ids(waiting), ["o/r#15"])
})

test("a card takes the place of a hurting issue its step is about, and so does what that step waits for", { skip }, () => {
  const { host, publish, github } = world()
  const issues = [hurt("o/r#1", "Hurt: 2026-12-02, somebody"), hurt("o/r#2", "Hurt: 2026-12-03, somebody"), hurt("o/r#3", "Hurt: 2026-12-04, somebody"), issue("o/r#7", { labels: ["docs"] }), issue("o/r#8", { labels: ["docs"] })]
  github({ issues, refs: Object.fromEntries(issues.map((one) => [`o/r#${one.number}`, one])) })
  publish({
    asks: card("asks", { steps: [["dig", "pending", "—"]], asked: "- [ ] A door, 2026-12-22" }),
    has: card("has", { steps: [["fix", "pending", "For o/r#1"], ["other", "pending", "Waits for o/r#8 to close"]] }),
    held: card("held", { steps: [["fix", "in progress", "For o/r#2. Waits for o/r#7 to close"]] }),
    later: card("later", { steps: [["dig", "pending", "—"], ["fix", "in progress", `For o/r#3. Waits for ${AHEAD}`]] }),
  })
  assert.deepEqual(ids(host("oak", { issues: "org:o" }).ready().ready), ["o/r#7", "home/garden/has", "home/garden/asks", "o/r#8", "home/garden/later"])
  // When a more urgent step waits for an issue that a card has, the card goes there and not the issue. One that can't go on itself leaves its issues free, each in its own place.
  const old = hurt("o/r#9", "Hurt: 2026-11-29, somebody")
  github({ issues: [...issues, old], refs: Object.fromEntries([...issues, old].map((one) => [`o/r#${one.number}`, one])) })
  publish({
    asks: card("asks", { steps: [["dig", "pending", "—"], ["use", "pending", "Waits for o/r#9 to close"]], asked: "- [ ] A door, 2026-12-22" }),
    has: card("has", { steps: [["fix", "pending", "For o/r#1"]] }),
    held: card("held", { steps: [["fix", "in progress", "For o/r#2. Waits for o/r#1 to close"]] }),
    later: card("later", { steps: [["fix", "in progress", "For o/r#3. Waits for o/r#7 to close"]] }),
    stuck: card("stuck", { steps: [["fix", "pending", "For o/r#7 and o/r#9"]] }).replace("track: garden", "track: garden\ndepends_on: [garden/later]"),
  })
  const { ready, waiting } = host("oak", { issues: "org:o" }).ready()
  assert.deepEqual(ids(ready), ["o/r#7", "home/garden/has", "o/r#9", "home/garden/asks", "o/r#8"])
  assert.match(why(waiting, "o/r#1"), /the card .* has it/u)
})

test("what a step about a hurting issue waits for passes that place on, and what the card's other steps wait for doesn't", { skip }, () => {
  const { host, publish, github } = world()
  const issues = [hurt("o/r#1", "Hurt: 2026-12-02, somebody"), issue("o/r#2", { labels: ["waiting"], body: "Waits for #3 to close" }), issue("o/r#3", { labels: ["docs"] }), issue("o/r#4", { labels: ["docs"] })]
  github({ issues, refs: Object.fromEntries(issues.map((one) => [`o/r#${one.number}`, one])) })
  publish({
    asks: card("asks", { steps: [["dig", "pending", "—"]], asked: "- [ ] A door, 2026-12-22" }),
    held: card("held", { steps: [["fix", "in progress", "For o/r#1. Waits for o/r#2 to close"], ["use", "in progress", "Waits for o/r#4 to close"]] }),
  })
  assert.deepEqual(ids(host("oak", { issues: "org:o" }).ready().ready), ["o/r#3", "home/garden/asks", "o/r#4"])
})

test("a card that has an issue labelled priority takes that issue's place", { skip }, () => {
  const { host, publish, github } = world()
  const on = (number, day) => issue(`o/r#${number}`, { labels: ["priority"], createdAt: `2026-12-${day}T00:00:00Z` })
  const issues = [on(1, "05"), on(2, "04"), on(3, "03"), issue("o/r#4"), on(5, "02")]
  github({ issues, refs: { "o/r#2": issues[1], "o/r#5": issues[4] } })
  const fix = { steps: [["old", "pending", "For o/r#5"], ["fix", "pending", "For o/r#2"]] }
  publish({ has: card("has", fix) })
  const oak = host("oak", { issues: "org:o" })
  assert.deepEqual(ids(oak.ready().ready), ["o/r#1", "home/garden/has", "o/r#3", "o/r#4"])
  publish({ has: card("has", { ...fix, asked: "- [ ] A door, 2026-12-01" }) })
  assert.deepEqual(ids(oak.ready().ready), ["home/garden/has", "o/r#1", "o/r#3", "o/r#4"])
})

test("every card a step points to takes the asked-for card's place", { skip }, () => {
  const { host, publish } = world()
  const steps = (evidence) => [["build", "in progress", evidence]]
  publish({
    asks: card("asks", { steps: steps("half in task:garden/one and half in `task:garden/two`"), asked: "- [ ] A door, 2026-12-05" }),
    other: card("other", { steps: steps("dig"), asked: "- [ ] A gate, 2026-12-04" }),
    one: card("one", { steps: steps("dig") }),
    two: card("two", { steps: steps("dig") }),
  })
  assert.equal(ids(host("oak").ready().ready).at(-1), "home/garden/other")
})

test("a step handed to another card waits for it, and the card's other steps and their issues don't", { skip }, () => {
  const { host, publish, github } = world()
  const issues = [issue("o/r#1")]
  github({ issues, refs: { "o/r#1": issues[0] } })
  const handed = ["handed", "in progress", "task:garden/other"]
  const other = card("other", { status: "blocked", steps: [["dig", "pending", "—"]] })
  publish({
    other,
    split: card("split", { steps: [handed, ["own", "pending", "For o/r#1"]] }),
    rest: card("rest", { steps: [handed, ["own", "pending", `Waits for ${AHEAD}`]] }),
    whole: card("whole", { steps: [handed] }),
  })
  const oak = host("oak", { issues: "org:o" })
  const { ready, waiting } = oak.ready()
  assert.deepEqual(ids(ready), ["home/garden/split"])
  assert.match(why(ready, "home/garden/split"), /^step own is pending/u)
  assert.match(why(waiting, "home/garden/rest"), /^step handed waits for garden\/other; step own waits for /u)
  assert.equal(why(waiting, "home/garden/whole"), "it waits for garden/other")
  publish({ other: other.replace("status: blocked", "status: done") })
  assert.deepEqual(ids(oak.ready().ready).sort(), ["home/garden/rest", "home/garden/split", "home/garden/whole"])
  publish({ whole: card("whole", { steps: [["handed", "blocked", "task:garden/other"]] }) })
  assert.match(why(oak.ready().ready, "home/garden/whole"), /^step handed is blocked with task:garden\/other, which is finished or gone/u)
})

test("a step about a red main puts the card that holds it up first, not its own card, and what a later step waits for keeps the ask's place", { skip }, () => {
  const { host, publish, github } = world()
  const issues = [issue("o/r#1", { labels: ["fixes-main"] }), issue("o/r#2", { labels: ["later"] }), issue("o/r#3", { labels: ["priority"] })]
  github({ issues, refs: { "o/r#1": issues[0], "o/r#2": issues[1] } })
  const handed = ["handed", "in progress", "task:garden/other"]
  const after = (evidence) => ({ id: "after", evidence })
  const withAfter = (text, { id, evidence }) => text.replace(/(\| handed \|.*\n)/u, `$1| ${id} | handed | — | in progress | ${evidence} |\n`)
  publish({
    other: card("other", { steps: [["dig", "pending", "—"]] }),
    red: withAfter(card("red", { steps: [handed, ["own", "pending", "—"]] }), after("For o/r#1")),
    asks: withAfter(card("asks", { steps: [handed], asked: "- [ ] A door, 2026-12-05" }), after("Waits for o/r#2 to close")),
  })
  assert.deepEqual(ids(host("oak", { issues: "org:o" }).ready().ready), ["home/garden/other", "o/r#2", "o/r#3", "home/garden/red"])
})

test("a card that can fix a red main by itself doesn't put what its other steps wait for first", { skip }, () => {
  const { host, publish, github } = world()
  const red = issue("o/r#1", { labels: ["fixes-main"] })
  github({ issues: [red, issue("o/r#3", { labels: ["priority"] })], refs: { "o/r#1": red } })
  publish({
    other: card("other", { steps: [["dig", "pending", "—"]] }),
    split: card("split", { steps: [["handed", "in progress", "task:garden/other"], ["own", "pending", "For o/r#1"]] }),
  })
  assert.deepEqual(ids(host("oak", { issues: "org:o" }).ready().ready), ["home/garden/split", "o/r#3", "home/garden/other"])
})

test("an issue a step names is free while that step waits for the pull request that fixes it", { skip }, () => {
  const { host, publish, github } = world()
  const fix = (number, { state = "OPEN", branch = `topic-${number}` } = {}) => pull(`o/r#${number + 10}`, { state, headRefName: branch, mergeable: "CONFLICTING", closingIssuesReferences: { nodes: [{ number, state: "OPEN", repository: { nameWithOwner: "o/r" } }] } })
  // Of 4 to 6 the card has the pull request itself: on its branch, as the one its step is about, or because its date has come.
  const refs = { "o/r#11": fix(1), "o/r#12": pull("o/r#12"), "o/r#13": fix(3, { state: "CLOSED" }), "o/r#14": fix(4, { branch: cardName("home/garden/a") }), "o/r#15": fix(5), "o/r#16": fix(6) }
  const issues = [1, 2, 3, 4, 5, 6].map((number) => issue(`o/r#${number}`))
  github({ issues, pulls: [1, 4, 5, 6].map((number) => refs[`o/r#${number + 10}`]), refs })
  const step = (number, state = "in progress", words = "has its own worker", more = "") => [`s${number}`, state, `O/r#${number} ${words}. Waits for o/r#${number + 10} to merge${more}`]
  publish({ a: card("a", { steps: [step(1), step(2), step(3), step(4), step(5, "in review", "is fixed by o/r#15"), step(6, "in progress", "has its own worker", ". Look again by: 2026-12-02")] }) })
  const { ready, waiting } = host("oak", { issues: "org:o" }).ready()
  assert.deepEqual(ids(ready).sort(), ["home/garden/a", "o/r#1"])
  for (const number of [2, 3, 4, 5, 6]) assert.match(why(waiting, `o/r#${number}`), /the card .* has it/u)
})

test("an issue an asked-for card waits for stays free though another card mentions it, or another step of its own, but not one it fixed itself", { skip }, () => {
  const { host, publish, github } = world()
  const issues = [issue("o/r#1"), issue("o/r#2"), issue("o/r#4")]
  const stopped = pull("o/r#3", { mergeable: "CONFLICTING" })
  github({ issues, pulls: [stopped], refs: { "o/r#1": issues[0], "o/r#2": issues[1], "o/r#3": stopped, "o/r#4": issues[2] } })
  const steps = (...evidence) => evidence.map((text, index) => [`s${index}`, "in progress", text])
  publish({
    asks: card("asks", { steps: steps("Waits for o/r#1 to close and o/r#3 to merge"), asked: "- [ ] A door, 2026-12-05" }),
    both: card("both", { steps: steps("o/r#2", "Waits for o/r#2 to close"), asked: "- [ ] A gate, 2026-12-04" }),
    fixed: card("fixed", { steps: [["fix", "merged", "Fixes o/r#4"], ["close", "pending", "Waits for o/r#4 to close", "fix"]], asked: "- [ ] A hose, 2026-12-03" }),
    mentions: card("mentions", { steps: steps("dig, like o/r#1 and o/r#2, in https://github.com/o/r/pull/3") }),
  })
  const { ready, waiting } = host("oak", { issues: "org:o" }).ready()
  assert.deepEqual(ids(ready).sort(), ["home/garden/both", "home/garden/mentions", "o/r#1", "o/r#2", "o/r#3"])
  assert.match(why(waiting, "o/r#4"), /the card home\/garden\/fixed has it/u)
})

test("a card that gets no agent holds no issue, nor does a step that only names one another step of its card waits for", { skip }, () => {
  const { host, publish, github } = world()
  const issues = [1, 2, 3, 4].map((number) => issue(`o/r#${number}`))
  const claim = { committedDate: new Date().toISOString(), message: "Claimed.\n\n<!-- ouro-claim: elm -->" }
  github({ issues, refs: Object.fromEntries(issues.map((node) => [`o/r#${node.number}`, node])), claims: { "o/r#4": claim } })
  publish({
    paused: card("paused", { status: "paused", next: "Once it rains, the newest build must have o/r#1." }),
    passing: card("passing", { steps: [["a", "pending", "Waits for o/r#2 to close"], ["b", "pending", "Keep the hose out until o/r#2 is live"], ["c", "pending", "Fix o/r#3"], ["d", "pending", "Waits for o/r#3 to close", "e, f"], ["e", "delivered", "Dug"], ["f", "pending", "Try it", "c"]] }),
    // Somebody's claim still keeps an agent off the step that names the issue, so that two never do the same work.
    claimed: card("claimed", { steps: [["a", "pending", "Fix o/r#4"], ["b", "pending", "Waits for o/r#4 to close"]] }),
  })
  const { ready, waiting } = host("oak", { issues: "org:o", claims: "refs/ouro-claims/" }).ready()
  assert.deepEqual(ids(ready).sort(), ["home/garden/passing", "o/r#1", "o/r#2"])
  assert.match(why(waiting, "o/r#3"), /the card home\/garden\/passing has it/u)
  assert.match(why(waiting, "home/garden/claimed"), /elm's claim on o\/r#4/u)
  assert.match(why(waiting, "home/garden/paused"), /it is paused/u)
})

test("even paused, a card keeps its branch and reviews, not a mention, a prerequisite or a finished step", { skip }, () => {
  const stopped = (number, extra) => pull(`o/r#${number}`, { mergeable: "CONFLICTING", ...extra })
  const pulls = [stopped(11), stopped(12), stopped(13, { headRefName: cardName("home/garden/paused") }), redPull("o/r#14"), stopped(15), stopped(16), stopped(17)]
  const { host, publish, github } = world({
    pulls,
    refs: Object.fromEntries([...pulls, stopped(18)].map((node) => [node.id, node])),
    checks: { "o/r#14": [{ isRequired: true, conclusion: "FAILURE", checkSuite: { databaseId: 1, workflowRun: null } }] },
    claims: { "o/r#17": { committedDate: new Date().toISOString(), message: "<!-- ouro-claim: elm -->" } },
  })
  publish({
    paused: card("paused", { status: "paused", steps: [
      ["review", "in review", "#11 is up. Waits for o/r#11 to merge", "—", "—"],
      ["compare", "blocked", "Check against o/r#12 and o/r#17"],
      ["stack", "in review", "[Review](https://www.github.com/o/r/pull/18): on top of o/r#14. Waits for O/r#14 to merge"],
      ["done", "delivered", "o/r#15"],
    ] }).replace("track: garden", "track: garden\nrepos:\n  - name: O/r"),
    later: card("later", { status: "paused", next: "Compare with https://github.com/o/r/pull/16." }),
  })
  const { ready, waiting, problems } = host("oak", { issues: "org:o", claims: "refs/ouro-claims/" }).ready()
  assert.equal(problems, undefined)
  assert.deepEqual(ids(ready).sort(), ["o/r#12", "o/r#14", "o/r#15", "o/r#16"])
  assert.match(why(ready, "o/r#14"), /failed a check/u)
  assert.deepEqual(ids(waiting).sort(), ["home/garden/later", "home/garden/paused", "o/r#17"])
  assert.match(why(waiting, "o/r#17"), /claimed/u)
  github({ down: true })
  const offline = host("elm").ready()
  assert.equal(offline.problems, undefined)
  assert.deepEqual(ids(offline.waiting).sort(), ["home/garden/later", "home/garden/paused"])
})

test("an issue stands for a stopped prerequisite but never gives a card's own pull request a second agent", { skip }, async () => {
  const repository = { nameWithOwner: "o/r" }
  const issues = [1, 2, 3, 4].map((number) => issue(`o/r#${number}`, { pulls: [{ number: number + 10, repository }] }))
  const pulls = issues.map((fixed) => pull(`o/r#${fixed.number + 10}`, {
    mergeable: "CONFLICTING", closingIssuesReferences: { nodes: [fixed] },
    ...(fixed.number === 1 && { headRefName: cardName("o/r#1") }),
    ...(fixed.number === 3 && { headRefName: cardName("home/garden/branch") }),
  }))
  const refs = Object.fromEntries([...issues, ...pulls].map((node) => [`o/r#${node.number}`, node]))
  // The fourth pull request doesn't match the search. GitHub only returned it on the issue.
  pulls.pop()
  refs["o/r#14"].viewerDidAuthor = true
  const { host, publish, github } = world({ pulls, issues, refs })
  publish({
    waits: card("waits", { steps: [["try", "pending", "Check o/r#1 after o/r#11. Waits for o/r#11 to merge"]] }),
    paused: card("paused", { status: "paused", steps: [["land", "in review", "https://github.com/o/r/pull/12: check"]] }),
    branch: card("branch", { status: "paused", next: "Finish the gate." }),
    active: card("active", { steps: [["land", "in review", "o/r#14"]] }),
  })
  const oak = host("oak", { issues: "org:o", claims: "refs/ouro-claims/" })
  const { ready, waiting } = oak.ready()
  assert.deepEqual(ids(ready).sort(), ["home/garden/active", "o/r#1"])
  assert.match(why(ready, "o/r#1"), /o\/r#11.*conflict/u)
  for (const n of [2, 3, 4]) assert.match(why(waiting, `o/r#${n}`), /a card has o\/r#1/u)
  // GitHub knows the first fix only by its branch. A second fix for the paused review is free unless either is claimed.
  pulls[0].closingIssuesReferences.nodes = []
  issues[0].closedByPullRequestsReferences.nodes = []
  publish({ waits: card("waits", { status: "paused", steps: [["try", "pending", "Check o/r#1 after o/r#11. Waits for O/r#11 to merge"]] }) })
  issues[1].closedByPullRequestsReferences.nodes.push({ number: 15, repository })
  refs["o/r#15"] = pull("o/r#15", { mergeable: "CONFLICTING", closingIssuesReferences: { nodes: [issue("o/r#2")] } })
  pulls.push(refs["o/r#15"])
  github({ pulls, issues, refs, claims: { "o/r#12": { committedDate: new Date().toISOString(), message: "<!-- ouro-claim: elm -->" } } })
  assert.match(why(oak.ready().waiting, "o/r#2"), /claimed o\/r#12/u)
  github({ pulls, issues, refs })
  const next = oak.ready()
  assert.match(why(next.ready, "o/r#1"), /o\/r#11.*conflict/u)
  const reason = why(next.ready, "o/r#2")
  assert.match(reason, /o\/r#15.*conflict/u)
  assert.equal((await judgeAgain({ issue: "o/r#2", branch: cardName("o/r#2"), selectedPull: "o/r#15", env: oak.env })).reason, reason)
  refs["o/r#12"].mergeable = "UNKNOWN"
  github({ pulls, issues, refs, decided: { "o/r#12": { state: "MERGED" } } })
  assert.match((await judgeAgain({ issue: "o/r#2", branch: cardName("o/r#2"), selectedPull: "o/r#15", env: oak.env })).waits, /just merged/u)
})

test("a claim the mentioning card found behind a page of comments still protects the pull request", { skip }, () => {
  const claim = { body: "<!-- ouro-claim: elm -->", viewerDidAuthor: true, updatedAt: new Date().toISOString() }
  const replies = Array(30).fill({ body: "Checking.", author: { __typename: "Bot" } })
  const stopped = pull("o/r#11", { mergeable: "CONFLICTING", comments: { nodes: replies, pageInfo: { hasPreviousPage: true } } })
  const { host, publish } = world({
    pulls: [stopped],
    refs: Object.fromEntries(["o/r#11", "O/r#11"].map((ref) => [ref, { ...stopped, comments: { nodes: [claim, ...replies] } }])),
    reviews: Object.fromEntries(["o/r#11", "O/r#11"].map((ref) => [ref, { comments: [claim, ...replies] }])),
  })
  const oak = host("oak", { issues: "org:o" })
  publish({ mentioned: card("mentioned", { next: "Compare with O/r#11." }) })
  const { ready, waiting } = oak.ready()
  assert.deepEqual(ready, [])
  assert.match(why(waiting, "o/r#11"), /claimed/u)
  assert.match(why(waiting, "home/garden/mentioned"), /elm's claim/u)
  publish({ mentioned: card("mentioned", { status: "paused", next: "Compare with o/r#11." }) })
  assert.match(why(oak.ready().waiting, "o/r#11"), /claimed/u)
})

test("an issue can be the only link to a stopped prerequisite, including when the pull search misses it", { skip }, async () => {
  const repository = { nameWithOwner: "o/r" }
  const fix = (number) => ({ number, repository })
  const stopped = (number) => pull(`o/r#${number}`, { mergeable: "CONFLICTING", viewerDidAuthor: true })
  const refs = { "o/r#11": stopped(11), "o/r#12": stopped(12), "o/r#18": stopped(18) }
  const issues = [issue("o/r#6", { pulls: [fix(11)] })]
  const { host, publish, github } = world({ issues, refs })
  publish({ stack: card("stack", { status: "paused", steps: [["ship", "in review", "o/r#18 on o/r#11 for o/r#6. Waits for O/r#11 to merge"]] }) })
  const oak = host("oak", { issues: "org:o", claims: "refs/ouro-claims/" })
  assert.deepEqual(ids(oak.ready().ready), ["o/r#6"])
  const pulls = [refs["o/r#11"]]
  github({ issues, refs, pulls })
  assert.deepEqual(ids(oak.ready().ready), ["o/r#6"])
  github({ issues, refs, pulls, claims: { "o/r#6": { committedDate: new Date().toISOString(), message: "<!-- ouro-claim: elm -->" } } })
  assert.deepEqual(oak.ready().ready, [])
  refs["o/r#6"] = issue("o/r#6", { pulls: [fix(11), fix(12)], labels: ["waiting"], body: "Waits for #11 to merge and #12 to merge" })
  github({ refs })
  const recheck = await judgeAgain({ issue: "o/r#6", selectedPull: "o/r#12", branch: cardName("o/r#6"), env: oak.env })
  assert.match(recheck.reason, /o\/r#12 for it has a conflict/u)
  refs["o/r#11"].autoMergeRequest = { enabledAt: "x" }
  refs["o/r#6"].body += " and #23 to close"
  refs["o/r#23"] = issue("o/r#23")
  github({ refs })
  const again = () => judgeAgain({ issue: "o/r#6", selectedPull: "o/r#12", branch: cardName("o/r#6"), env: oak.env })
  assert.match((await again()).waits, /o\/r#23/u)
  refs["o/r#6"].closedByPullRequestsReferences.nodes.pop()
  github({ refs })
  assert.match((await again()).waits, /selected pull request/u)
})

test("asks of the same date take turns on all machines, and a newer one still goes first", { skip }, () => {
  const { host, publish } = world()
  const asked = (date, next = "Water it.") => card("x", { next, asked: `- [ ] A door (${date})` })
  publish({ a: asked("2026-12-04"), b: asked("2026-12-04"), c: asked("2026-12-04"), newer: asked("2026-12-05") }, "2026-12-06T00:00:00Z")
  const oak = host("oak")
  const order = () => ids(oak.ready().ready).map((id) => id.split("/")[2])
  const ended = (ago) => ({ ended: Date.now() - ago * 60_000 })
  writeStates(path.join(workHome({ HOME: oak.home, XDG_STATE_HOME: path.join(oak.home, "state") }), "serve.json"), { "home/garden/a": ended(1), "home/garden/b": ended(9), "home/garden/newer": ended(0) })
  assert.deepEqual(order(), ["newer", "c", "b", "a"])
  // What a worker on another machine published, on the card or beside it, was that card's turn.
  publish({ c: asked("2026-12-04", "Water it again.") })
  assert.deepEqual(order(), ["newer", "b", "a", "c"])
  publish({ "garden/b/log.md": "Watered." }, new Date(Date.now() + 60_000).toISOString())
  assert.deepEqual(order(), ["newer", "a", "c", "b"])
})

test("an issue labelled asked-for stands among the asks by when it was made or reopened, and takes turns with them", { skip }, () => {
  const { host, github, publish } = world()
  const at = (day) => `2026-12-${day}T00:00:00Z`
  const wanted = (number, day, extra) => issue(`o/r#${number}`, { labels: ["asked-for"], createdAt: at(day), ...extra })
  const ask = (when, next = "Water it.") => card("x", { next, asked: `- [ ] A door (${when})` })
  publish({ old: ask(at("04")), same: ask(at("10")), newest: ask(at("20")), points: ask(at("15"), "Waits for o/r#5 to close") }, at("21"))
  const reopened = { timelineItems: { nodes: [{ createdAt: at("12") }] } }
  github({
    issues: [wanted(1, "10"), wanted(2, "01", reopened), wanted(3, "18", { labels: ["asked-for", "blocked"] }), issue("o/r#4", { labels: ["bug"], createdAt: at("22") }), wanted(5, "02")],
    refs: { "o/r#5": issue("o/r#5") },
  })
  const oak = host("oak", { issues: "org:o", claims: "refs/ouro-claims/" })
  const order = () => ids(oak.ready().ready).map((id) => id.replace("home/garden/", ""))
  assert.deepEqual(order(), ["newest", "o/r#5", "o/r#2", "o/r#1", "same", "old", "o/r#4"])
  // Another machine's agent claimed it and gave it back.
  github({
    issues: [wanted(1, "10")],
    claims: { "o/r#1": { committedDate: at("23"), message: "Given back.\n\n<!-- ouro-claim-release: elm -->" } },
    refs: { "o/r#5": issue("o/r#5") },
  })
  assert.deepEqual(order(), ["newest", "same", "o/r#1", "old"])
})

test("a card that has an asked-for issue takes its place, and an asked-for issue whose pull request stopped gets its turn first", { skip }, () => {
  const { host, github, publish } = world()
  const at = (day) => `2026-12-${day}T00:00:00Z`
  const wanted = (number, extra) => issue(`o/r#${number}`, { labels: ["asked-for"], createdAt: at("10"), ...extra })
  publish({ old: card("old", { next: "Water it.", asked: `- [ ] A door (${at("04")})` }), holder: card("holder", { steps: [["fix", "pending", "For o/r#3"]] }) })
  const fix = pull("o/r#11", { headRefName: "fix", mergeable: "CONFLICTING", commits: { nodes: [{ commit: { committedDate: at("20"), statusCheckRollup: null } }] }, closingIssuesReferences: { nodes: [{ number: 1, state: "OPEN", repository: { nameWithOwner: "o/r" } }] } })
  github({ issues: [wanted(1, { pulls: [{ number: 11, repository: { nameWithOwner: "o/r" } }] }), wanted(2), wanted(3, { createdAt: at("15") })], pulls: [fix], refs: { "o/r#11": fix } })
  assert.deepEqual(ids(host("oak", { issues: "org:o" }).ready().ready), ["o/r#1", "home/garden/holder", "o/r#2", "home/garden/old"])
})

test("what an asked-for issue or card waits for takes its place all the way down, through issues and pull requests", { skip }, () => {
  const { host, github, publish } = world()
  const at = (day) => `2026-12-${day}T00:00:00Z`
  const waiting = (number, waits, extra = {}) => issue(`o/r#${number}`, { body: `Waits for ${waits}`, ...extra, labels: ["waiting", ...(extra.labels ?? [])] })
  const asked = (day) => ({ labels: ["asked-for"], createdAt: at(day) })
  const plain = (number) => issue(`o/r#${number}`, { labels: ["enhancement"] })
  const step = (evidence) => [["build", "pending", evidence]]
  const conflict = pull("o/r#33", { mergeable: "CONFLICTING", closingIssuesReferences: { nodes: [{ number: 23, state: "OPEN", repository: { nameWithOwner: "o/r" } }] } })
  const ours = pull("o/r#34", { mergeable: "CONFLICTING", body: "Waits for #25 to close", labels: { nodes: [{ name: "waiting" }] }, comments: { nodes: [] } })
  // It's merged, so what it once waited for holds nothing up.
  const merged = pull("o/r#35", { state: "MERGED", body: "Waits for #26 to close", labels: { nodes: [{ name: "waiting" }] }, comments: { nodes: [] } })
  const issues = [
    // The card's issue waits for an issue and for a pull request, and the issue that one fixes waits for another.
    waiting(21, "#22 to close and #33 to merge and #34 to merge and #35 to merge"), plain(22), waiting(23, "#24 to close"), plain(24), plain(25), plain(26),
    // Two issues wait for each other, and one thing they wait for was asked for later than they were.
    waiting(1, "#2 to close and #4 to close", asked("10")), waiting(2, "#1 to close and #3 to close"), plain(3), issue("o/r#4", asked("15")),
    // Nobody asked for the first. A paused card names the second, which doesn't hold it up.
    waiting(5, "#6 to close"), plain(6), waiting(9, "#10 to close", asked("18")), plain(10),
    issue("o/r#7", { labels: ["bug"] }),
  ]
  github({ issues, pulls: [conflict, ours], refs: Object.fromEntries([...issues, conflict, ours, merged].map((node) => [`o/r#${node.number}`, node])) })
  publish({
    asks: card("asks", { steps: step("Waits for o/r#21 to close"), asked: `- [ ] A door (${at("20")})` }),
    mentions: card("mentions", { steps: step("dig, like o/r#3") }),
    paused: card("paused", { status: "paused", steps: step("For o/r#9") }),
  })
  const { ready, waiting: later } = host("oak", { issues: "org:o" }).ready()
  const order = ids(ready)
  assert.deepEqual(order.slice(0, 3).sort(), ["o/r#22", "o/r#24", "o/r#25"])
  assert.deepEqual(order.slice(3, 7), ["o/r#10", "o/r#4", "o/r#3", "o/r#7"])
  assert.deepEqual(order.slice(7).sort(), ["home/garden/mentions", "o/r#26", "o/r#6"])
  assert.equal(why(later, "o/r#34"), "it waits for o/r#25")
})

test("the newest ask frees what it waits for from an older one, and a card about a red main keeps the nearer place another gives it", { skip }, () => {
  const { host, github, publish } = world()
  const red = (number) => issue(`o/r#${number}`, { labels: ["fixes-main"] })
  const issues = [issue("o/r#1", { labels: ["enhancement"] }), red(2), red(3), red(4)]
  github({ issues, refs: Object.fromEntries(issues.map((node) => [`o/r#${node.number}`, node])) })
  const asked = (day, ...evidence) => ({ asked: `- [ ] A door (2026-12-${day}T00:00:00Z)`, steps: evidence.map((text, index) => [`s${index}`, "pending", text]) })
  publish({
    newer: card("newer", asked("20", "Waits for o/r#1 to close")),
    // It has the issue and waits for it too, but the newer ask is the one that gave the issue its place.
    older: card("older", asked("10", "For o/r#1", "Waits for o/r#1 to close")),
    // The newest needs the oldest, so the oldest goes before the one between them.
    newest: card("newest", asked("19", "For o/r#2, after task:garden/oldest")),
    between: card("between", asked("15", "For o/r#3")),
    oldest: card("oldest", asked("05", "For o/r#4")),
  })
  const { ready } = host("oak", { issues: "org:o" }).ready()
  assert.deepEqual(ids(ready), ["home/garden/oldest", "home/garden/between", "o/r#1", "home/garden/older"])
})

test("an asked-for issue passes its place on though a paused card has it too, to the card that has a stopped pull request, and frees nothing its own card has", { skip }, () => {
  const { host, github, publish } = world()
  const step = (evidence) => [["build", "in review", evidence]]
  const stopped = pull("o/r#33", { mergeable: "CONFLICTING" })
  const moving = pull("o/r#34", { autoMergeRequest: { enabledAt: "x" }, headRefName: "other" })
  const issues = [
    issue("o/r#1", { labels: ["asked-for", "waiting"], body: "Waits for #2 to close and #3 to close and #33 to merge and #34 to merge" }),
    issue("o/r#2", { labels: ["enhancement"] }), issue("o/r#3", { labels: ["enhancement"] }), issue("o/r#4", { labels: ["bug"] }), issue("o/r#5", { labels: ["enhancement"] }),
  ]
  github({ issues, pulls: [stopped, moving], refs: Object.fromEntries([...issues, stopped, moving].map((node) => [`o/r#${node.number}`, node])) })
  publish({
    active: card("active", { steps: [["build", "pending", "For o/r#1 and o/r#2"]] }),
    also: card("also", { steps: [["build", "pending", "For o/r#1"]] }),
    paused: card("paused", { status: "paused", steps: [["build", "pending", "For o/r#1"]] }),
    // It has the stopped pull request, and waits for an issue besides.
    has: card("has", { steps: [...step("https://github.com/o/r/pull/33"), ["next", "pending", "Waits for o/r#5 to close"]] }),
    // Its pull request merges by itself, so nothing in it holds the ask up.
    moves: card("moves", { steps: [...step("https://github.com/o/r/pull/34"), ["next", "pending", "—"]] }),
  })
  const { ready, waiting } = host("oak", { issues: "org:o" }).ready()
  const order = ids(ready)
  assert.deepEqual(order.slice(0, 5).sort(), ["home/garden/active", "home/garden/also", "home/garden/has", "o/r#3", "o/r#5"])
  assert.deepEqual(order.slice(5), ["o/r#4", "home/garden/moves"])
  assert.match(why(waiting, "o/r#2"), /the card .* has it/u)
})

test("an issue stays with the card that has it when that card's own ask comes back to it, and a card about a red main still passes an ask on", { skip }, () => {
  const { host, github, publish } = world()
  const wanted = (number, body) => issue(`o/r#${number}`, { labels: ["asked-for", "waiting"], body })
  const enhancement = (number) => issue(`o/r#${number}`, { labels: ["enhancement"] })
  const stopped = (number, extra) => pull(`o/r#${number}`, { mergeable: "CONFLICTING", headRefName: `topic-${number}`, ...extra })
  const issues = [
    wanted(1, "Waits for #31 to merge"), enhancement(2), wanted(3, "Waits for #4 to close"), enhancement(4),
    wanted(5, "Waits for #32 to merge and #33 to merge"), issue("o/r#6", { labels: ["fixes-main", "blocked"] }), issue("o/r#7", { labels: ["bug"] }),
  ]
  // The issue the third fixes is in a repository that isn't searched.
  const pulls = [stopped(31), stopped(32), stopped(33, { closingIssuesReferences: { nodes: [{ number: 8, state: "OPEN", repository: { nameWithOwner: "p/q" } }] } })]
  github({ issues, pulls, refs: Object.fromEntries([...issues, ...pulls, issue("p/q#8")].map((node) => [`${node.repository.nameWithOwner}#${node.number}`, node])) })
  const steps = (...evidence) => evidence.map((text, index) => [`s${index}`, "pending", text])
  publish({
    // Its ask waits for the pull request of `other`, which waits for an issue this card has.
    origin: card("origin", { steps: steps("For o/r#1", "For o/r#2") }),
    other: card("other", { steps: [["land", "in review", "https://github.com/o/r/pull/31"], ...steps("Waits for o/r#2 to close")] }),
    // Both have the ask. One waits for what the other has.
    one: card("one", { steps: steps("For o/r#3", "Waits for o/r#4 to close") }),
    two: card("two", { steps: steps("For o/r#3", "For o/r#4") }),
    red: card("red", { steps: [["fix", "pending", "For o/r#6"], ["land", "in review", "https://github.com/o/r/pull/32. Waits for o/r#32 to merge"], ["rest", "pending", "task:garden/needed"]] }),
    needed: card("needed", { steps: steps("dig") }),
    outside: card("outside", { steps: steps("For p/q#8") }),
  })
  const { ready, waiting } = host("oak", { issues: "repo:o/r" }).ready()
  for (const ref of ["o/r#2", "o/r#4"]) assert.match(why(waiting, ref), /the card .* has it/u)
  const order = ids(ready)
  assert.equal(order[0], "home/garden/red")
  assert.deepEqual(order.slice(1, 7).sort(), ["needed", "one", "origin", "other", "outside", "two"].map((slug) => `home/garden/${slug}`))
  assert.deepEqual(order.slice(7), ["o/r#7"])
})

test("what an ask waits for is offered though a card up the line names it, a red main's place stays with its own card, and a waiting issue's stopped pull request counts", { skip }, () => {
  const { host, github, publish } = world()
  const stopped = (number, closes = []) => pull(`o/r#${number}`, { mergeable: "CONFLICTING", headRefName: `topic-${number}`, closingIssuesReferences: { nodes: closes.map((one) => ({ number: one, state: "OPEN", repository: { nameWithOwner: "o/r" } })) } })
  const issues = [
    issue("o/r#1", { labels: ["asked-for", "waiting"], body: "Waits for #3 to close" }), issue("o/r#2", { labels: ["enhancement"] }),
    issue("o/r#3", { labels: ["waiting"], body: "Waits for 2099-01-05" }), issue("o/r#6", { labels: ["fixes-main", "blocked"] }), issue("o/r#7", { labels: ["bug"] }),
  ]
  const pulls = [stopped(32), stopped(33, [3])]
  github({ issues, pulls, refs: Object.fromEntries([...issues, ...pulls].map((node) => [`o/r#${node.number}`, node])) })
  const steps = (...evidence) => evidence.map((text, index) => [`s${index}`, "pending", text])
  publish({
    // It can't start before `part`, and `part` can't before the issue.
    umbrella: card("umbrella", { steps: steps("task:garden/part", "task:garden/part, then check o/r#2"), asked: "- [ ] A door (2026-12-20T00:00:00Z)" }),
    part: card("part", { steps: steps("Waits for o/r#2 to close") }),
    has: card("has", { steps: [["land", "in review", "https://github.com/o/r/pull/33"]] }),
    red: card("red", { steps: [["fix", "pending", "For o/r#6"], ["land", "in review", "https://github.com/o/r/pull/32"], ["use", "pending", "For o/r#6. Waits for o/r#32 to merge"], ["rest", "pending", "task:garden/needed"]] }),
    needed: card("needed", { steps: steps("dig") }),
  })
  const order = ids(host("oak", { issues: "org:o" }).ready().ready)
  assert.equal(order[0], "home/garden/red")
  assert.deepEqual(order.slice(1, 3).sort(), ["home/garden/has", "o/r#2"])
  assert.deepEqual(order.slice(3), ["o/r#7", "home/garden/needed"])
})

test("the card that has an issue's stopped pull request takes the ask's place for it, and one that only mentions it doesn't", { skip }, () => {
  const { host, github, publish } = world()
  const stopped = pull("o/r#32", { mergeable: "CONFLICTING", headRefName: "topic", closingIssuesReferences: { nodes: [{ number: 2, state: "OPEN", repository: { nameWithOwner: "o/r" } }] } })
  const issues = [issue("o/r#1", { labels: ["asked-for", "waiting"], body: "Waits for #2 to close" }), issue("o/r#2", { labels: ["enhancement"] }), issue("o/r#3", { labels: ["bug"] })]
  github({ issues, pulls: [stopped], refs: Object.fromEntries([...issues, stopped].map((node) => [`o/r#${node.number}`, node])) })
  publish({
    lands: card("lands", { steps: [["land", "in review", "https://github.com/o/r/pull/32"]] }),
    mentions: card("mentions", { steps: [["dig", "pending", "Like o/r#32"]] }),
  })
  const { ready, waiting } = host("oak", { issues: "org:o" }).ready()
  assert.deepEqual(ids(ready), ["home/garden/lands", "o/r#3", "home/garden/mentions"])
  assert.equal(why(waiting, "o/r#2"), "a card has o/r#32 for it")
})

test("the place an issue gives its card goes on to what that card waits for, unless the card is paused", { skip }, () => {
  const { host, github, publish } = world()
  const at = (day) => `2026-12-${day}T00:00:00Z`
  const wanted = (number, day) => issue(`o/r#${number}`, { labels: ["asked-for"], createdAt: at(day) })
  const ask = (day) => `- [ ] A door (${at(day)})`
  const fixing = (number, ...waits) => [["fix", "pending", `For o/r#${number}`], ...waits.map((evidence, index) => [`w${index}`, "in progress", evidence])]
  const dig = [["dig", "pending", ""]]
  publish({
    old: card("old", { steps: dig, asked: ask("04") }),
    // Its issue was asked for later than `old`, and what it waits for waits for a card and an issue in turn.
    holder: card("holder", { steps: fixing(1, "task:garden/middle"), asked: ask("02") }),
    middle: card("middle", { steps: [["dig", "pending", "task:garden/last"], ["sow", "pending", "Waits for o/r#9 to close"]] }),
    last: card("last", { steps: dig }),
    // A card that stands nearer the front by itself keeps its place.
    newer: card("newer", { steps: dig, asked: ask("20") }),
    other: card("other", { steps: fixing(2, "task:garden/newer") }),
    paused: card("paused", { status: "paused", steps: fixing(3, "task:garden/rest") }),
    rest: card("rest", { steps: dig }),
  }, at("21"))
  github({ issues: [wanted(1, "10"), wanted(2, "08"), wanted(3, "25"), issue("o/r#9", { labels: ["later"], createdAt: at("22") })], refs: { "o/r#9": issue("o/r#9") } })
  assert.deepEqual(ids(host("oak", { issues: "org:o" }).ready().ready), ["o/r#3", "home/garden/newer", "home/garden/last", "home/garden/holder", "o/r#9", "home/garden/other", "home/garden/old", "home/garden/rest"])
})

test("a finished pull request that only has a conflict goes ahead of bugs, by itself or for its issue", { skip }, () => {
  const { host, github, publish } = world()
  publish({ plain: card("plain", { next: "Water it." }) })
  const at = (hour) => `2026-12-20T${hour}:00:00Z`
  const commits = { nodes: [{ commit: { committedDate: at("10"), statusCheckRollup: null } }] }
  const queued = { nodes: [{ createdAt: at("11") }] }
  const conflict = (number, extra) => pull(`o/r#${number}`, { headRefName: `topic-${number}`, mergeable: "CONFLICTING", commits, queued, ...extra })
  const says = (hour, typename = "User") => ({ comments: { nodes: [{ body: "Findings are open. Look again by: 2026-12-21", updatedAt: at(hour), author: { __typename: typename } }] } })
  const finished = [conflict(11, { queued: { nodes: [] }, autoMergeRequest: { enabledAt: "x" } }), conflict(12), conflict(13, says("09")), conflict(14, says("12", "Bot"))]
  const others = [
    conflict(21, { isDraft: true }), conflict(22, { reviewThreads: { nodes: [{ isResolved: false }] } }), conflict(23, { queued: { nodes: [{ createdAt: at("09") }] } }),
    conflict(24, says("12")), conflict(25, { labels: { nodes: [{ name: "on-hold" }] } }), conflict(26, { mergeable: "MERGEABLE" }),
  ]
  const idle = pull("o/r#31", { headRefName: "idle" })
  const fixes = { nodes: [{ number: 5, state: "OPEN", repository: { nameWithOwner: "o/r" } }] }
  const fix = conflict(32, { closingIssuesReferences: fixes })
  const by = (...numbers) => ({ pulls: numbers.map((number) => ({ number, repository: { nameWithOwner: "o/r" } })) })
  github({
    issues: [issue("o/r#1", { labels: ["bug"] }), issue("o/r#2"), issue("o/r#3", { labels: ["priority"] }), issue("o/r#4", { labels: ["fixes-main"] }), issue("o/r#5", { labels: ["later"], ...by(31, 32) }), issue("o/r#6", { labels: ["later"] }), issue("o/r#7", { labels: ["later"], ...by(33, 34) })],
    pulls: [...finished, ...others, fix],
    // A failed required check has to be fixed first, so issue 7 keeps its place.
    refs: { "o/r#31": idle, "o/r#33": redPull("o/r#33"), "o/r#34": conflict(34) },
    checks: { "o/r#33": [{ isRequired: true, conclusion: "FAILURE", checkSuite: { databaseId: 1, workflowRun: null } }] },
  })
  const { ready } = host("oak", { issues: "org:o" }).ready()
  const groups = [["o/r#4"], ["o/r#3"], ["o/r#11", "o/r#12", "o/r#13", "o/r#14", "o/r#5"], ["o/r#1", "o/r#2"], ["o/r#21", "o/r#22", "o/r#23", "o/r#24", "o/r#25", "o/r#26", "o/r#6", "o/r#7"], ["home/garden/plain"]]
  const order = ids(ready)
  for (const group of groups) assert.deepEqual(order.splice(0, group.length).sort(), group)
  assert.deepEqual(order, [])
  assert.match(why(ready, "o/r#5"), /o\/r#32 for it has a conflict/u)
})

test("a claim on a pull request holds its issue, and one on an issue its pull request", { skip }, () => {
  const { host, github, publish } = world()
  publish({ done: card("done", { status: "done", next: "Nothing." }) })
  const on = (numbers) => ({ nodes: numbers.map((number) => ({ number, state: "OPEN", repository: { nameWithOwner: "o/r" } })) })
  const fix = (number, ...of) => pull(`o/r#${number}`, { headRefName: `topic-${number}`, mergeable: "CONFLICTING", closingIssuesReferences: on(of) })
  const claim = (worker) => ({ committedDate: new Date(Date.now() - 600_000).toISOString(), message: `<!-- ouro-claim: ${worker} -->` })
  const its = (number) => ({ pulls: [{ number, repository: { nameWithOwner: "o/r" } }] })
  github({
    // Issues 8 and 9 aren't among those the search gives, so 19 stands by itself. 11 and 13 are somebody else's, so only their issues name them.
    issues: [issue("o/r#1", its(11)), issue("o/r#2", its(12)), issue("o/r#3", its(13))],
    pulls: [fix(12, 2), fix(19, 9)],
    refs: { "o/r#11": fix(11, 1), "o/r#13": fix(13, 3, 8) },
    claims: { "o/r#11": claim("robin"), "o/r#12": claim(`elm-${cardName("o/r#2")}-4f2e`), "o/r#8": claim("robin"), "o/r#9": claim("robin") },
  })
  const { ready, waiting } = host("oak", { issues: "org:o", claims: "refs/ouro-claims/" }).ready()
  assert.deepEqual(ids(ready), ["o/r#2"])
  assert.match(why(waiting, "o/r#1"), /somebody has claimed o\/r#11, so/u)
  assert.match(why(waiting, "o/r#3"), /somebody has claimed o\/r#8, so/u)
  assert.match(why(waiting, "o/r#19"), /somebody has claimed o\/r#9, so/u)
})

test("a claim in a comment of ours holds like one in the repository, and one that waits is kept until two hours after its time", { skip }, () => {
  const { host, github, publish } = world()
  publish({ done: card("done", { status: "done", next: "Nothing." }) })
  const now = Math.floor(Date.now() / 60_000) * 60_000
  const ago = (hours) => new Date(now - hours * 3_600_000).toISOString()
  const text = (mark = "ouro-claim", more = "") => `Said by robin.${more}\n\n<!-- ${mark}: robin -->`
  const waits = (hours, line = "Waiting for the gate.") => text("ouro-claim", `\n${line}\nLook again by: ${ago(hours).slice(0, 16)}Z`)
  const said = (hours, body = text(), viewerDidAuthor = true) => ({ body, updatedAt: ago(hours), viewerDidAuthor })
  const commit = (hours, message = text()) => ({ committedDate: ago(hours), message })
  const comments = {
    1: [said(1)], 2: [said(5, waits(1))], 3: [said(5, waits(1, "Still at it."))], 4: [said(1), said(0.5, text("ouro-claim-release"))], 5: [said(1, text(), false)], 7: [said(1)], 8: [said(5, text("ouro-claim-release"))],
    10: [said(1, `For example:\n\n\`\`\`\n${text()}\n\`\`\`\n`)], 11: [said(5, `${waits(1)}\nLook again by: ${ago(3).slice(0, 16)}Z\nLook again by: 2026-13-01T10:00Z`)],
  }
  github({
    issues: [...[1, 2, 3, 4, 5, 6, 7, 8, 10, 11].map((number) => issue(`o/r#${number}`, { comments: comments[number] })), issue("o/r#12", { pulls: [{ number: 13, repository: { nameWithOwner: "o/r" } }] })],
    refs: { "o/r#13": pull("o/r#13", { mergeable: "CONFLICTING", comments: { nodes: [said(1)] } }) },
    pulls: [pull("o/r#9", { mergeable: "CONFLICTING", comments: { nodes: [said(1)] } })],
    claims: { "o/r#6": commit(5, waits(1)), "o/r#7": commit(0.5, text("ouro-claim-release")), "o/r#8": commit(1) },
  })
  const { ready, waiting } = host("oak", { issues: "org:o", claims: "refs/ouro-claims/" }).ready()
  assert.deepEqual(ids(ready).sort(), ["o/r#10", "o/r#3", "o/r#4", "o/r#5", "o/r#7"])
  for (const id of ["o/r#1", "o/r#2", "o/r#6", "o/r#8", "o/r#9", "o/r#11"]) assert.match(why(waiting, id), /somebody has claimed it/u)
  assert.match(why(waiting, "o/r#12"), /somebody has claimed o\/r#13/u)
  for (const id of ["o/r#2", "o/r#6", "o/r#11"]) assert.ok(why(waiting, id).includes(ago(-1)), why(waiting, id))
})

test("work that had nothing to do and then read differently doesn't wait again once it reads as before", async () => {
  const memory = {}
  const look = async (body) => {
    const node = { ...issue("o/r#1"), body }
    return lookAt({ config: { desks: [], issues: "org:o" }, env: process.env, memory, github: { ...notRead(), at: Date.now(), issues: [node] }, read: false })
  }
  memory["o/r#1"] = { idle: (await look("Water it.")).prints.get("o/r#1"), until: Date.now() + 3_600_000 }
  assert.deepEqual(ids((await look("Water it.")).ready), [])
  assert.deepEqual(ids((await look("Water the roses.")).ready), ["o/r#1"])
  assert.deepEqual(ids((await look("Water it.")).ready), ["o/r#1"])
})

test("what a bot says on an issue doesn't count as progress on it, and what anybody else says does", async () => {
  const print = async (...comments) => {
    const nodes = comments.map(([body, typename]) => ({ body, updatedAt: "2026-12-05T00:00:00Z", author: { __typename: typename } }))
    const github = { ...notRead(), at: Date.now(), issues: [{ ...issue("o/r#1", { labels: ["fixes-main"] }), comments: { nodes } }] }
    return (await lookAt({ config: { desks: [], issues: "org:o" }, env: process.env, memory: {}, github, read: false })).prints.get("o/r#1")
  }
  assert.equal(await print(["Still failing", "Bot"], ["Still failing", "Bot"]), await print())
  assert.notEqual(await print(["It's the clock", "User"]), await print())
})

test("an issue or pull request claimed elsewhere holds only the step that has it, until the claim lapses", { skip }, async () => {
  const { host, publish, github, asked } = world()
  const oak = host("oak", { issues: "org:o", claims: "refs/ouro-claims/" })
  const committedDate = "2027-01-01T13:00:00Z"
  const claim = (worker) => ({ committedDate, message: `<!-- ouro-claim: ${worker} -->` })
  const earlier = `elm-${cardName("home/garden/own")}-4f2e`
  const stopped = pull("o/r#2", { mergeable: "CONFLICTING" })
  github({
    issues: [issue("o/r#1", { labels: ["fixes-main"] }), issue("o/r#7", { labels: ["priority"] })],
    pulls: [stopped],
    claims: {
      "o/r#1": { ...claim("robin"), message: `Taken over from ${earlier}.\n\n<!-- ouro-claim: robin -->` },
      "o/r#2": claim("ash"), "o/r#3": claim(earlier),
      "o/r#4": { committedDate, message: "<!-- ouro-claim-release: robin -->" },
      "x/y#5": claim("birch"),
    },
  })
  publish({
    dig: card("dig", { next: "Fix https://github.com/o/r/issues/1." }),
    review: card("review", { steps: [["land", "in review", "https://github.com/o/r/pull/2"]] }),
    own: card("own", { steps: [["build", "pending", "Fix #3"]] }),
    free: card("free", { next: "Finish o/r#4." }),
    split: card("split", { steps: [["dig", "in progress", "Fix #1"], ["plant", "pending", "Plant seeds."]] }),
    after: card("after", { steps: [["build", "delivered", "Done."]], next: "Check x/y#5." }),
    waits: card("waits", { next: "Waits for x/y#5 to close" }),
  })
  const options = { config: readConfig(oak.config), env: oak.env, memory: {}, github: notRead() }
  const first = await lookAt({ ...options, now: Date.parse("2027-01-01T13:33:00Z") })
  assert.deepEqual(ids(first.ready).sort(), ["home/garden/free", "home/garden/own", "home/garden/split", "home/garden/waits", "o/r#7"])
  assert.equal(first.ready[0].id, "o/r#7", "the independent step doesn't get the claimed step's red-main priority")
  assert.match(why(first.ready, "home/garden/split"), /^step plant is pending.*step dig.*robin/u)
  assert.match(why(first.waiting, "o/r#1"), /the card .* has it/u)
  assert.match(why(first.waiting, "home/garden/dig"), /robin.*o\/r#1.*2027-01-01T15:00:00.000Z/u)
  assert.match(why(first.waiting, "home/garden/review"), /step land.*ash.*o\/r#2.*15:00/u)
  assert.match(why(first.waiting, "home/garden/after"), /birch.*x\/y#5.*15:00/u)
  assert.equal(first.at, Date.parse("2027-01-01T15:00:00Z"))
  const before = asked()
  const expired = await lookAt({ ...options, read: false, now: first.at })
  assert.equal(asked(), before)
  assert.match(why(expired.ready, "home/garden/dig"), /next step can be done/u)
  assert.match(why(expired.ready, "home/garden/review"), /has a conflict/u)
})

test("a claim still holds a stopped review repeated in a wait or identified by the card's branch", { skip }, () => {
  const { host, publish, refs } = world({
    refs: {
      "o/r#12": pull("o/r#12", { mergeable: "CONFLICTING" }),
      "o/r#13": pull("o/r#13", { mergeable: "CONFLICTING", headRefName: cardName("home/garden/branch") }),
    },
    claims: Object.fromEntries(["o/r#12", "o/r#13"].map((ref) => [ref, { committedDate: new Date().toISOString(), message: "<!-- ouro-claim: robin -->" }])),
  })
  publish({
    review: card("review", { steps: [["land", "in review", "o/r#12 is up. Waits for o/r#12 to merge"]] }),
    branch: card("branch", { next: "Waits for o/r#13 to merge" }),
    other: card("other", { next: "Waits for o/r#12 to merge" }),
  })
  const oak = host("oak", { claims: "refs/ouro-claims/" })
  const { ready, waiting } = oak.ready()
  assert.deepEqual(ready, [])
  assert.equal(why(waiting, "home/garden/other"), "the next step waits for o/r#12")
  for (const slug of ["review", "branch"]) {
    const id = `home/garden/${slug}`
    assert.match(why(waiting, id), /robin.*o\/r#1[23].*T\d\d:/u)
    assert.match(oak.work("run", id).stderr, /nothing to do now: .*robin/u)
  }
  assert.equal(refs(), "")
})

test("a stacked review leaves its prerequisite pull request available for a separate worker", { skip }, () => {
  const base = pull("o/r#11", { mergeable: "CONFLICTING" })
  const { host, publish } = world({ pulls: [base], refs: { "o/r#11": base, "o/r#14": pull("o/r#14") } })
  publish({ stack: card("stack", { steps: [["land", "in review", "o/r#14 is up, on top of o/r#11. Waits for o/r#11 to merge"]] }) })
  const { ready, waiting } = host("oak", { issues: "org:o", claims: "refs/ouro-claims/" }).ready()
  assert.deepEqual(ids(ready), ["o/r#11"])
  assert.match(why(waiting, "home/garden/stack"), /waits for o\/r#11/u)
})

test("a new card keeps its issue's comment claim between polls and past a page of replies", { skip }, async () => {
  const claim = (worker) => ({ body: `<!-- ouro-claim: ${worker} -->`, updatedAt: new Date().toISOString(), viewerDidAuthor: true })
  const replies = Array(30).fill({ body: "A reply", viewerDidAuthor: true })
  const comments = [claim("robin"), ...replies]
  const own = [claim(`elm-${cardName("home/garden/own")}-4f2e`), ...replies]
  const named = issue("o/r#1", { comments: comments.slice(0, 30) })
  const { host, publish, github } = world({
    issues: [named],
    refs: { "o/r#1": named, "o/r#2": pull("o/r#2", { comments: { nodes: own } }) },
    reviews: { "o/r#1": { comments }, "o/r#2": { comments: own } },
  })
  const oak = host("oak", { issues: "org:o", claims: "refs/ouro-claims/" })
  const options = { config: readConfig(oak.config), env: oak.env, memory: {}, github: notRead() }
  publish({ own: card("own", { next: "Finish o/r#2." }) })
  const first = await lookAt(options)
  assert.match(why(first.waiting, "o/r#1"), /claimed/u)
  publish({ shed: card("shed", { next: "Fix o/r#1." }) })
  const id = "home/garden/shed"
  const between = await lookAt({ ...options, read: false })
  assert.match(why(between.waiting, id), /robin.*o\/r#1/u)
  github({
    refs: { "o/r#1": issue("o/r#1", { comments }), "o/r#2": pull("o/r#2", { comments: { nodes: own } }) },
    reviews: { "o/r#1": { comments }, "o/r#2": { comments: own } },
  })
  const later = await lookAt(options)
  assert.deepEqual(ids(later.ready), ["home/garden/own"])
  assert.equal(why(later.waiting, id), why(between.waiting, id))
  assert.match(oak.work("run", id).stderr, /nothing to do now: .*robin/u)
})

test("one inaccessible repository leaves other steps' claims readable, including claims in comments", { skip }, () => {
  const { host, publish } = world({
    unsure: ["gone/private#8"],
    refs: { "o/r#21": issue("o/r#21", { comments: [{ body: "Waiting for a test.\nLook again by: 2099-01-05T10:00Z\n<!-- ouro-claim: elm -->", updatedAt: "2026-12-01T00:00:00Z", viewerDidAuthor: true }] }) },
  })
  publish({
    shed: card("shed", { steps: [["lost", "pending", "Fix gone/private#8"], ["build", "pending", "Fix o/r#20"]] }),
    tree: card("tree", { next: "Fix o/r#21" }),
  })
  const oak = host("oak", { claims: "refs/ouro-claims/", agent: reportBrief })
  const { ready, waiting, problems } = oak.ready()
  assert.match(why(ready, "home/garden/shed"), /^step build is pending.*step lost.*couldn't be read/u)
  assert.match(problems.join(), /incomplete answer for claims on gone\/private#8/u)
  assert.match(why(waiting, "home/garden/tree"), /elm.*2099-01-05T12:00/u)
  assert.match(oak.work("run", "home/garden/shed").stdout, /opened:\*\* step build is pending/u)
  assert.match(host("ash").work("run", "home/garden/tree").stderr, /nothing to do now: .*elm/u)
})

test("a readable claim does not stand in for the status of a review GitHub omitted", { skip }, () => {
  const { host, publish } = world({ noRefs: true, refs: { "o/r#12": pull("o/r#12") } })
  publish({ shed: card("shed", { steps: [["land", "in review", "o/r#12"]] }) })
  const { ready, waiting, problems } = host("oak", { claims: "refs/ouro-claims/" }).ready()
  assert.deepEqual(ready, [])
  assert.match(why(waiting, "home/garden/shed"), /step land waits for o\/r#12 .*couldn't be read/u)
  assert.match(problems.join(), /502/u)
})

test("work run reads card claims again before dispatch, even without an issue search", { skip }, () => {
  const { host, publish, github, refs } = world()
  const oak = host("oak", { claims: "refs/ouro-claims/", agent: reportBrief })
  const id = "home/garden/shed"
  const build = ["build", "pending", "Fix #1"]
  publish({ shed: card("shed", { steps: [build] }) })
  const reason = why(oak.ready().ready, id)
  assert.match(reason, /step build/u)
  const run = () => oak.work("run", id, "--reason", reason)
  const take = (worker) => github({ claims: { "o/r#1": { committedDate: new Date().toISOString(), message: `<!-- ouro-claim: ${worker} -->` } } })
  take("robin")
  const held = run()
  assert.match(held.stderr, /nothing to do now: .*robin.*o\/r#1/u)
  assert.equal(held.stdout, "")
  assert.equal(refs(), "")
  take(`elm-${cardName(id)}-4f2e`)
  assert.match(run().stdout, /opened:\*\* step build is pending/u)
  github({ noClaims: true })
  assert.match(run().stderr, /nothing to do now: .*couldn't be read/u)
  assert.match(oak.ready().problems.join(), /502/u)
  publish({ shed: card("shed", { steps: [build, ["paint", "pending", "Paint the gate."]] }) })
  take("robin")
  assert.match(run().stdout, /opened:\*\* step paint is pending.*step build.*robin/u)
  assert.equal(refs(), "")
})

test("a claim younger than two hours holds an issue or pull request, unless it was given back or is this work's own", { skip }, () => {
  const { host, publish, github } = world()
  publish({ a: card("a", { next: "Water it." }) })
  const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString()
  const claim = (worker, minutes, mark = "ouro-claim") => ({ committedDate: ago(minutes), message: `Said by ${worker}.\n\n<!-- ${mark}: ${worker} -->` })
  const own = `elm-${cardName("o/r#4")}-4f2e`
  const claims = { "o/r#1": claim("robin", 60), "o/r#2": claim("robin", 121), "o/r#3": claim("robin", 5, "ouro-claim-release"), "o/r#4": claim(own, 5), "o/r#9": claim("robin", 5), "o/r#10": claim("robin", 5) }
  claims["o/r#6"] = { committedDate: ago(5), message: `Taken over by robin from elm-${cardName("o/r#6")}-4f2e: it ended\n\n<!-- ouro-claim: robin -->` }
  // GitHub names at most five pull requests on an issue, so this one only says itself what it fixes.
  const unlisted = pull("o/r#10", { closingIssuesReferences: { nodes: [{ number: 7, state: "OPEN", repository: { nameWithOwner: "o/r" } }] } })
  const state = { issues: [1, 2, 3, 4, 5, 6, 7].map((number) => issue(`o/r#${number}`, number === 4 ? { assignees: { totalCount: 1 }, comments: [{ body: "On it.", updatedAt: ago(5) }] } : {})), pulls: [pull("o/r#9", { mergeable: "CONFLICTING" }), unlisted], claims }
  github(state)
  const looks = (extra) => host("oak", { issues: "org:o", ...extra }).ready()
  const { ready, waiting } = looks({ claims: "refs/ouro-claims/" })
  assert.deepEqual(ids(ready).sort(), ["home/garden/a", "o/r#2", "o/r#3", "o/r#4", "o/r#5"])
  assert.ok(why(waiting, "o/r#1").includes(new Date(Date.parse(claims["o/r#1"].committedDate) + 7_200_000).toISOString()))
  for (const id of ["o/r#6", "o/r#9"]) assert.match(why(waiting, id), /claimed/u)
  assert.match(why(waiting, "o/r#7"), /somebody has claimed o\/r#10, so/u)
  assert.ok(ids(looks({}).ready).includes("o/r#1"), "without the config nobody asks")
  github({ ...state, noClaims: true })
  const unread = looks({ claims: "refs/ouro-claims/" })
  assert.ok(ids(unread.ready).includes("o/r#1"), "the claim command still decides")
  assert.match(unread.problems.join(), /502/u)
})

test("a reopened issue counts from when it was last reopened", { skip }, () => {
  const { host, github } = world()
  const at = "2026-12-20T00:00:00Z"
  github({ issues: [issue("o/r#1", { createdAt: "2026-12-10T00:00:00Z" }), issue("o/r#2", { createdAt: "2026-11-01T00:00:00Z", timelineItems: { nodes: [{ createdAt: at }] } }), issue("o/r#3", { timelineItems: { nodes: [] } })] })
  assert.deepEqual(ids(host("oak", { issues: "org:o", desks: [] }).ready().ready), ["o/r#2", "o/r#1", "o/r#3"])
})

test("a wait for a workflow run ends with the run, and a date that came only asks for a look", { skip }, () => {
  const { host, publish, github } = world()
  const run = (number) => `Waits for https://github.com/o/r/actions/runs/${number}`
  github({ runs: { 1: "completed", 2: "in_progress", 3: "broken" } })
  publish(Object.fromEntries([1, 2, 3, 4].map((number) => [`r${number}`, card(`r${number}`, { next: run(number) })])))
  publish({ late: card("late", { next: `${run(2)}. Look again by: 2026-12-02` }) })
  const { ready, waiting } = host("oak").ready()
  assert.deepEqual(ids(ready).sort(), ["home/garden/late", "home/garden/r1", "home/garden/r4"])
  assert.match(why(ready, "home/garden/late"), /its date has come/u)
  assert.match(why(waiting, "home/garden/r2"), /o\/r\/actions\/runs\/2$/u)
  assert.match(why(waiting, "home/garden/r3"), /couldn't be read/u)
})

test("a cancelled run follows its replacements only until the first result, on cards and issues", { skip }, async () => {
  const { host, publish, github, refs } = world()
  const wait = `Waits for https://github.com/o/r/actions/runs/34. Look again by: ${AHEAD}`
  const held = issue("o/r#1", { labels: ["waiting"], body: wait })
  const run = { id: 34, workflow_id: 7, run_number: 8, head_repository: { id: 1 }, head_branch: "topic/a+b", event: "push", created_at: "2026-12-01T00:00:00Z", status: "completed", conclusion: "cancelled" }
  const next = { ...run, id: 35, run_number: 9 }
  const pending = { ...run, id: 36, run_number: 10, status: "queued", conclusion: null }
  const state = { issues: [held], refs: { "o/r#1": held }, runs: { 34: run } }
  const list = (runs, missingRuns = 0) => github({ ...state, workflows: { "/repos/o/r/actions/workflows/7/runs push topic/a+b": runs }, missingRuns })
  publish({ tree: card("tree", { next: wait }) })
  const oak = host("oak", { issues: "org:o" })
  const both = ["home/garden/tree", "o/r#1"]
  list([pending, next, run])
  const { waiting } = oak.ready()
  for (const id of both) assert.match(why(waiting, id), /runs\/36 .*runs\/34.* or 2099/u)
  const refused = oak.work("run", "o/r#1")
  assert.equal(refused.status, 1, refused.stderr)
  assert.match(refused.stderr, /nothing to do now: .*runs\/36/u)
  assert.equal(refs(), "")

  const newer = Array.from({ length: 1001 }, (_, i) => ({ ...pending, id: 1037 - i, run_number: 1011 - i, created_at: new Date(Date.parse(run.created_at) + (1011 - i) * 1000).toISOString() }))
  list([...newer, { ...next, conclusion: "failure" }, run])
  const { ready } = oak.ready()
  for (const id of both) assert.match(why(ready, id), /runs\/35 .*runs\/34/u)
  const fresh = await judgeAgain({ issue: "o/r#1", env: oak.env })
  assert.equal(fresh.reason, why(ready, "o/r#1"))

  list([run, { ...pending, run_number: 7 }, { ...pending, workflow_id: 8 }, { ...pending, event: "workflow_dispatch" }, { ...pending, head_branch: "main" }, { ...pending, head_repository: { id: 2 } }])
  assert.deepEqual(ids(oak.ready().ready).sort(), both)
  list([])
  assert.deepEqual(ids(oak.ready().ready).sort(), both)

  list([pending], 1)
  assert.match(oak.ready().problems.join(), /didn't return all/u)
  // The window can't shrink when 1,000 runs share the boundary second.
  list(newer.map((item) => ({ ...item, created_at: run.created_at })))
  const tied = oak.ready()
  assert.match(tied.problems.join(), /didn't return all/u)
  for (const id of both) assert.match(why(tied.waiting, id), /GitHub couldn't be read/u)
  github(state)
  const unread = oak.ready()
  assert.match(unread.problems.join(), /502/u)
  for (const id of both) assert.match(why(unread.waiting, id), /GitHub couldn't be read/u)
})

test("at the deadline the worker knows which replacement to check, whether or not it finished", { skip }, () => {
  const { host, publish, github } = world()
  const wait = "Waits for https://github.com/o/r/actions/runs/34. Look again by: 2026-01-01"
  const held = issue("o/r#1", { labels: ["waiting"], body: wait })
  const run = { id: 34, workflow_id: 7, run_number: 8, head_repository: { id: 1 }, head_branch: "main", event: "push", created_at: "2025-12-01T00:00:00Z", status: "completed", conclusion: "cancelled" }
  const combined = (action) => wait.replace("Waits for ", `Waits for o/r#4 to ${action} and `)
  const lost = issue("o/r#5", { labels: ["waiting"], body: combined("merge").replace("2026-01-01", AHEAD) })
  const closed = issue("o/r#6", { labels: ["waiting"], body: combined("close").replace("2026-01-01", AHEAD) })
  const refs = { "o/r#1": held, "o/r#2": pull("o/r#2", { state: "MERGED" }), "o/r#3": pull("o/r#3", { mergeable: "CONFLICTING" }), "o/r#4": pull("o/r#4", { state: "CLOSED" }), "o/r#5": lost, "o/r#6": closed }
  publish({
    tree: card("tree", { next: wait }),
    merged: card("merged", { steps: [["land", "in review", `o/r#2. ${wait}`]] }),
    stopped: card("stopped", { steps: [["land", "in review", `o/r#3. ${wait}`]] }),
    lost: card("lost", { next: combined("merge") }),
  })
  const oak = host("oak", { issues: "org:o", agent: reportBrief })
  for (const status of ["queued", "completed"]) {
    const next = { ...run, id: 35, run_number: 9, status, conclusion: status === "queued" ? null : "failure" }
    github({ issues: [held, lost, closed], refs, runs: { 34: run }, workflows: { "/repos/o/r/actions/workflows/7/runs push main": [next, run] } })
    const { ready, waiting } = oak.ready()
    for (const id of ["home/garden/tree", "home/garden/merged", "home/garden/stopped", "home/garden/lost", "o/r#1"]) assert.match(why(ready, id), /its date has come.*runs\/35 .*runs\/34/u)
    assert.match(why(ready, "home/garden/merged"), /o\/r#2 is merged/u)
    assert.match(why(ready, "home/garden/stopped"), /o\/r#3 has a conflict/u)
    assert.match(why(ready, "home/garden/lost"), /o\/r#4, closed without merging/u)
    if (status === "queued") {
      for (const id of ["o/r#5", "o/r#6"]) assert.match(why(waiting, id), /runs\/35/u)
    } else {
      assert.match(why(ready, "o/r#5"), /o\/r#4, closed without merging.*runs\/35/u)
      assert.match(why(ready, "o/r#6"), /what it waited for has come.*runs\/35/u)
    }
    for (const id of ["home/garden/merged", "o/r#1", ...(status === "completed" ? ["o/r#5"] : [])]) {
      const opened = oak.work("run", id, "--reason", "what it waited for has come")
      assert.equal(opened.status, 0, opened.stderr)
      assert.ok(opened.stdout.includes(`Why you were opened:** ${why(ready, id)}.`))
    }
  }
  github({ refs, runs: { 34: run } })
  const unread = oak.work("run", "home/garden/merged", "--reason", "its date has come")
  assert.match(unread.stdout, /Why you were opened:.*its date has come.*o\/r#2 is merged.*runs\/34 .*GitHub couldn't be read/u)
})

test("a step that is in review only because its pull request is a draft waits for the steps before it", { skip }, () => {
  const { host, publish, github } = world()
  github({
    refs: {
      "o/r#1": pull("o/r#1", { isDraft: true }), "o/r#2": pull("o/r#2"), "o/r#3": pull("o/r#3", { state: "MERGED" }),
      "o/r#4": pull("o/r#4", { isDraft: true }), "o/r#5": redPull("o/r#5"), "o/r#6": redPull("o/r#6"),
      "o/r#7": pull("o/r#7", { isDraft: true, headRefName: cardName("home/garden/own") }),
      "o/r#8": pull("o/r#8", { isDraft: true, headRefName: cardName("home/garden/self") }),
      "o/r#9": pull("o/r#9", { state: "CLOSED" }),
    },
    checks: { "o/r#5": [{ isRequired: false, conclusion: "FAILURE" }], "o/r#6": [{ isRequired: true, conclusion: "FAILURE" }] },
  })
  const land = (...numbers) => ["land", "in review", numbers.map((number) => `https://github.com/o/r/pull/${number}`).join(" and "), "fix"]
  const running = ["fix", "in progress", `Waits for ${AHEAD}`]
  publish({
    draft: card("draft", { steps: [running, land(1)] }),
    blocked: card("blocked", { steps: [["fix", "blocked", "Waiting for an answer", "—", "—"], land(1)] }),
    lost: card("lost", { steps: [running, ["land", "in review", "o/r#1. Waits for o/r#9 to merge", "fix"]] }),
    drafts: card("drafts", { steps: [running, land(1, 4)] }),
    own: card("own", { steps: [running, ["land", "in review", "Waits for https://github.com/o/r/pull/7 to merge", "fix"]] }),
    due: card("due", { steps: [running, ["land", "in review", "o/r#1. Look again by: 2026-12-01", "fix"]] }),
    optional: card("optional", { steps: [running, land(1, 5)] }),
    required: card("required", { steps: [running, land(1, 6)] }),
    open: card("open", { steps: [running, land(2)] }),
    mixed: card("mixed", { steps: [running, land(1, 2)] }),
    partly: card("partly", { steps: [running, land(3, 1)] }),
    circular: card("circular", { steps: [["fix", "in progress", "Waits for o/r#1"], land(1)] }),
    self: card("self", { steps: [["fix", "in progress", "Waits for o/r#8"], ["land", "in review", "o/r#1 and o/r#8. Waits for o/r#8", "fix"]] }),
    tell: card("tell", { steps: [["gate", "in progress", "Waits for o/r#4"], ["tell-the-person", "pending", "Waits for o/r#4", "gate", "—"], ["land", "in review", "o/r#1 and o/r#4", "tell-the-person"]] }),
    fixed: card("fixed", { steps: [["fix", "delivered", "—"], land(1)] }),
  })
  const oak = host("oak")
  const { ready, waiting } = oak.ready()
  assert.deepEqual(ids(ready).sort(), ["home/garden/circular", "home/garden/due", "home/garden/fixed", "home/garden/lost", "home/garden/mixed", "home/garden/open", "home/garden/required", "home/garden/self", "home/garden/tell"])
  assert.match(why(ready, "home/garden/lost"), /o\/r#9, closed without merging/u)
  assert.match(why(ready, "home/garden/self"), /o\/r#8 is open/u)
  assert.match(why(ready, "home/garden/tell"), /o\/r#4 is open/u)
  assert.match(why(waiting, "home/garden/own"), /step land waits for step fix, while o\/r#7 is a draft/u)
  assert.match(why(ready, "home/garden/mixed"), /o\/r#2 is open/u)
  assert.match(why(ready, "home/garden/required"), /o\/r#6 failed a check/u)
  for (const id of ["blocked", "draft", "optional", "partly"]) assert.match(why(waiting, `home/garden/${id}`), /step land waits for step fix, while o\/r#1 is a draft/u)
  assert.match(why(waiting, "home/garden/drafts"), /o\/r#1 and o\/r#4 are drafts/u)
  assert.match(oak.work("run", "home/garden/draft").stderr, /nothing to do now: .*step land waits for step fix/u)
})

test("a merged step waits as long as the step after it says", { skip }, () => {
  const { host, publish, github } = world()
  github({ refs: { "o/r#1": pull("o/r#1"), "o/r#2": pull("o/r#2", { state: "MERGED", mergeCommit: { oid: "b".repeat(40) } }) } })
  const then = (evidence, state = "pending", land = "https://github.com/o/r/pull/2") => ({ steps: [["land", "merged", land], ["check", state, evidence, "land"]] })
  publish({
    ahead: card("ahead", then(`Not released yet. Look again by: ${AHEAD}T07:45Z`)),
    blocked: card("blocked", then("Waits for o/r#1 to merge", "blocked")),
    far: card("far", { steps: [["land", "merged", "—"], ["more", "merged", "—", "land"], ["check", "pending", `Look again by: ${AHEAD}`, "more", "—"]] }),
    bare: card("bare", { steps: [["land", "merged", "—"], ["check", "pending", "Waits for #1 to merge", "land", "—"]] }).replace("track: garden", "track: garden\nrepos: [{ name: o/r }]"),
    came: card("came", then("Look again by: 2026-12-01T10:00Z")),
    over: card("over", then("Waits for o/r#2 to merge")),
    plain: card("plain", then("—")),
    own: card("own", then(`Look again by: ${AHEAD}`, "pending", "Look again by: 2026-12-01")),
    first: card("first", then("Waits for o/r#2 to merge", "pending", `Look again by: ${AHEAD}`)),
    fork: card("fork", { steps: [["land", "merged", "—"], ["announce", "pending", `Look again by: ${AHEAD}`, "land"], ["migrate", "pending", "—", "land"]] }),
    tell: card("tell", { steps: [["land", "merged", "—"], ["tell-the-person", "pending", `Look again by: ${AHEAD}`, "land"]] }),
    early: card("early", { steps: [["land", "merged", "—"], ["build", "in review", "https://github.com/o/r/pull/2"], ["check", "pending", `Look again by: ${AHEAD}`, "land, build"]] }),
  })
  const { ready, waiting } = host("oak").ready()
  assert.deepEqual(ids(waiting).sort(), ["home/garden/ahead", "home/garden/bare", "home/garden/blocked", "home/garden/far", "home/garden/first"])
  assert.match(why(waiting, "home/garden/ahead"), /step check waits for 2099-01-05T07:45/u)
  assert.deepEqual(ids(ready).sort(), ["home/garden/came", "home/garden/early", "home/garden/fork", "home/garden/over", "home/garden/own", "home/garden/plain", "home/garden/tell"])
  assert.match(why(ready, "home/garden/over"), /step check is pending and its wait is over/u)
  assert.match(why(ready, "home/garden/plain"), /step land is merged/u)
})

test("when every step is settled the next step is what's left, so its wait and the issues it names count", { skip }, () => {
  const { host, publish, github } = world()
  const over = (slug, next) => card(slug, { next, steps: [["build", "delivered", "—"], ["ask", "dropped", "—"]] })
  github({ issues: [issue("o/r#1"), issue("o/r#2")], refs: { "o/r#7": pull("o/r#7") } })
  publish({
    date: over("date", `Read what they say. Look again by: ${new Date(Date.now() + 86_400_000).toISOString()}`),
    merge: over("merge", "Waits for o/r#7 to merge"),
    came: over("came", "See if it held. Waits for 2026-12-02."),
    work: over("work", "Fix o/r#1."),
    none: over("none"),
    half: card("half", { next: "Fix o/r#2.", steps: [["build", "delivered", "—"], ["paint", "pending", "—"]] }),
  })
  const { ready, waiting } = host("oak", { issues: "org:o" }).ready()
  assert.deepEqual(ids(ready).sort(), ["home/garden/came", "home/garden/half", "home/garden/none", "home/garden/work", "o/r#2"])
  assert.match(why(waiting, "home/garden/date"), /^every step is settled, and the next step that's left waits for \d{4}-/u)
  assert.match(why(waiting, "home/garden/merge"), /next step that's left waits for o\/r#7/u)
  assert.match(why(waiting, "o/r#1"), /home\/garden\/work/u)
  assert.match(why(ready, "home/garden/work"), /^every step is settled, and the next step that's left can be done$/u)
  assert.match(why(ready, "home/garden/none"), /^every step is settled, so it only has to be finished/u)
})

test("a citation on another open PR does not start work while the step's own PR merges", { skip }, () => {
  const { host, publish } = world({ refs: { "o/r#1": pull("o/r#1"), "o/r#2": pull("o/r#2", { autoMergeRequest: { enabledAt: "x" } }) } })
  const files = "[Files](https://github.com/o/r/pull/2/files)"
  const comment = '[o/r#1](https://github.com/o/r/pull/1#issuecomment-345 "comment")'
  publish({ edit: card("edit", { steps: [["ship", "in review", `${files}${comment}`]] }) })
  const oak = host("oak")
  const { ready, waiting } = oak.ready()
  assert.deepEqual(ready, [])
  assert.match(why(waiting, "home/garden/edit"), /o\/r#2, which merges by itself/u)
  assert.match(oak.work("run", "home/garden/edit").stderr, /nothing to do now: .*merges by itself/u)
})

test("a card with only tell-the-person left is no worker's", { skip }, () => {
  const { host, publish } = world()
  publish({ told: card("told", { steps: [["build", "delivered", "—"], ["tell-the-person", "pending", "—"]] }), both: card("both", { steps: [["build", "pending", "—"], ["tell-the-person", "pending", "—"]] }) })
  const { ready, waiting } = host("oak").ready()
  assert.deepEqual(ids(ready), ["home/garden/both"])
  assert.match(why(waiting, "home/garden/told"), /only tell-the-person is left/u)
})

test("judging one card again says when it is gone, or when what it waits for can't be read", { skip }, async () => {
  const { dir, host, publish, github } = world()
  assert.deepEqual(await judgeAgain({ desk: { withCards: (use) => use(dir) }, path: "garden/a", env: {} }), { waits: "it is finished or gone" })
  publish({ a: card("a", { next: "Water it. Waits for https://github.com/o/r/actions/runs/7" }) })
  github({ runs: { 7: "broken" } })
  assert.match(host("oak").work("run", "home/garden/a").stderr, /nothing to do now: .*runs\/7/u)
})

test("an older issue with saved work leads its group and the worker sees only branches still ahead without a pull request", { skip }, async () => {
  const id = "o/r#1"
  const saved = issue(id, { comments: [
    "See [old](https://github.com/o/r/tree/deleted)[work](https://github.com/O/R/tree/topic%2Ftwo).",
    "https://github.com/o/r/tree/topic/one https://github.com/o/r/tree/deleted https://github.com/o/r/tree/merged https://github.com/o/r/tree/in-review",
  ] })
  const newer = issue("o/r#2", { createdAt: "2026-12-02T00:00:00Z" })
  const other = issue("o/r#3", { comments: ["https://github.com/other/r/tree/topic/one\n```\nhttps://github.com/o/r/tree/topic/one\n```", "https://github.com/o/r/tree/%ZZ https://github.com/o/r/tree/not%20a%20branch"] })
  const branches = { "o/r#topic/one": { ahead: 1 }, "o/r#topic/two": { ahead: 2 }, "o/r#merged": { ahead: 0 }, "o/r#in-review": { ahead: 3, open: 1 }, "other/r#topic/one": { ahead: 1 } }
  const state = { issues: [saved, newer, other, issue("o/r#4", { labels: ["priority"] })], branches, refs: { [id]: saved } }
  const { host, github } = world(state)
  const box = host("box", { desks: [], issues: "org:o", agent: reportBrief })
  const options = { config: readConfig(box.config), env: box.env, memory: {}, github: notRead() }
  const first = await lookAt(options)
  assert.deepEqual(first.problems, [])
  assert.deepEqual(ids(first.ready), ["o/r#4", id, "o/r#2", "o/r#3"])
  const run = () => {
    const brief = box.work("run", id, "--reason", why(first.ready, id))
    assert.equal(brief.status, 0, brief.stderr)
    return brief.stdout.split("\n").find((line) => line.includes("Why you were opened"))
  }
  const reason = run()
  assert.match(reason, /Check .*topic\/one.*topic\/two.*before/u)
  assert.equal(reason.split("topic/one").length, 2)
  assert.doesNotMatch(reason, /merged|in-review|deleted/u)
  const manual = host("manual", { desks: [], agent: reportBrief })
  assert.match(manual.work("run", id, "--reason", "Check the draft first").stdout, /Check the draft first.*topic\/one/u)
  assert.match(manual.work("run", id).stdout, /Why you were opened:.*open issue.*topic\/one/u)

  github({ ...state, branches: { ...branches, "o/r#topic/one": { ahead: 0 }, "o/r#topic/two": { ahead: 2, open: 1 } } })
  assert.deepEqual((await lookAt({ ...options, read: false })).ready, first.ready)
  options.memory[id] = { same: 2, ended: Date.now() }
  const later = await lookAt({ ...options, read: false })
  assert.deepEqual(ids(later.ready), ["o/r#4", "o/r#2", "o/r#3", id])
  assert.match(why(later.ready, id), /2 tries got no further/u)
  assert.doesNotMatch(run(), /topic\/(?:one|two)/u, "a merge or new pull request since selection changes the brief")
  assert.equal(ids((await lookAt({ ...options, memory: {} })).ready)[1], "o/r#2")
})

test("a saved branch still counts past the comment window, and another push counts as progress", { skip }, async () => {
  const id = "o/r#1"
  const { host, github } = world()
  const box = host("box", { desks: [], issues: "org:o" })
  const look = (count, oid) => {
    const comments = ["[work](https://github.com/o/r/tree/fix(foo(bar)))", ...Array(count).fill("Still looking.")]
    github({
      issues: [issue(id, { id: "first", comments }), issue("o/r#2", { createdAt: "2026-12-02T00:00:00Z" })],
      branches: { "o/r#fix(foo(bar))": { ahead: 1, oid }, "o/r#fix": { ahead: 0 } },
    })
    return lookAt({ config: readConfig(box.config), env: box.env, memory: {} })
  }
  const recent = await look(29, "a".repeat(40))
  assert.equal(recent.ready[0].id, id)
  const before = await look(130, "a".repeat(40))
  assert.equal(before.ready[0].id, id)
  assert.match(before.ready[0].reason, /fix\(foo\(bar\)\)/u)
  const after = await look(130, "b".repeat(40))
  assert.notEqual(after.prints.get(id), before.prints.get(id))
  assert.equal(after.prints.get("o/r#2"), before.prints.get("o/r#2"))
})

test("another issue's branch link or missing comments don't change this issue's progress", { skip }, async () => {
  const id = "o/r#1"
  const own = issue(id, { comments: ["Branch: topic/a\nBranch: topic/b"] })
  const { host, github } = world()
  const box = host("box", { desks: [], issues: "org:o" })
  const look = (comments, noMore = false) => {
    const newer = issue("o/r#2", { id: "second", createdAt: "2026-12-02T00:00:00Z", comments })
    github({ issues: [own, newer], noMore, branches: { "o/r#topic/a": { ahead: 1 }, "o/r#topic/b": { ahead: 1 } } })
    return lookAt({ config: readConfig(box.config), env: box.env, memory: {} })
  }
  const before = await look([])
  const shared = await look(["Branch: topic/b"])
  assert.equal(shared.prints.get(id), before.prints.get(id))
  for (const noMore of [true, false, "offline"]) {
    const partial = await look([null, ...Array(30).fill("Still looking.")], noMore)
    assert.match(partial.problems.join(" "), /earlier comments on o\/r#2/u)
    if (noMore === "offline") assert.match(partial.problems.join(" "), /502/u)
    assert.deepEqual(partial.ready, before.ready)
  }
})

test("one unreadable branch reports a problem without hiding another issue's saved work", { skip }, async () => {
  const saved = issue("o/r#1", { body: "Saved branch: `topic/a`" })
  const unsure = issue("o/r#2", { createdAt: "2026-12-02T00:00:00Z", comments: ["https://github.com/o/r/tree/topic/b"] })
  const { host, github } = world({ issues: [saved, unsure], refs: { "o/r#2": unsure }, branches: { "o/r#topic/a": { ahead: 1 }, "o/r#topic/b": { unread: true } } })
  const box = host("box", { desks: [], issues: "org:o" })
  const { ready, problems } = await lookAt({ config: readConfig(box.config), env: box.env, memory: {} })
  assert.match(problems.join(" "), /Cannot read o\/r#topic\/b/u)
  assert.deepEqual(ids(ready), ["o/r#1", "o/r#2"])
  assert.match((await judgeAgain({ issue: "o/r#2", env: box.env })).waits, /GitHub couldn't be read/u)
  github({ issues: [saved, unsure], noBranches: "refused" })
  const refused = await lookAt({ config: readConfig(box.config), env: box.env, memory: {} })
  assert.match(refused.problems.join(" "), /rate limit exceeded/u)
  assert.deepEqual(ids(refused.ready), ["o/r#2", "o/r#1"])
  github({ refs: { "o/r#2": unsure }, noBranches: "offline" })
  assert.match((await judgeAgain({ issue: "o/r#2", env: box.env })).waits, /GitHub couldn't be read/u)
})

test("only work whose last worker got no further goes behind the others", { skip }, () => {
  const { host, publish } = world()
  const asked = (date) => card("x", { next: "Water it.", asked: `- [ ] A door (${date})` })
  publish({ newest: asked("2026-12-05"), older: asked("2026-12-04"), oldest: asked("2026-12-03") })
  const oak = host("oak")
  const ended = Date.now() - 60_000
  const after = (memory) => {
    writeStates(path.join(workHome({ HOME: oak.home, XDG_STATE_HOME: path.join(oak.home, "state") }), "serve.json"), { "home/garden/newest": { ended, ...memory } })
    return ids(oak.ready().ready)[0]
  }
  assert.equal(after({}), "home/garden/newest", "its worker changed something")
  assert.equal(after({ fails: 1, same: 1, until: ended }), "home/garden/older")
})

test("ready shows the oldest issue with the turn's label where its turn comes", { skip }, () => {
  const { host, github, publish } = world()
  publish({ kept: card("kept", { status: "done" }) })
  const at = (day) => `2026-12-${day}T00:00:00Z`
  const asks = [1, 2, 3, 4].map((number) => issue(`o/r#${number}`, { labels: ["asked-for"], createdAt: at(`2${number}`) }))
  const ideas = [issue("o/r#11", { labels: ["idea"], createdAt: at("11") }), issue("o/r#12", { labels: ["idea", "priority"], createdAt: at("12") })]
  github({ issues: [...asks, ...ideas] })
  const order = (oak) => ids(oak.ready().ready).map((id) => id.slice(4))
  assert.deepEqual(order(host("elm", { issues: "org:o" })), ["4", "3", "2", "1", "12", "11"], "without the setting the label changes nothing")
  const oak = host("oak", { issues: "org:o", turn: { label: "idea", every: 3 } })
  assert.equal(readConfig(host("yew", { turn: { label: "idea" } }).config).turn.every, 20)
  assert.deepEqual(order(oak), ["4", "3", "11", "2", "1", "12"])
  const started = (starts) => noteStarts(oak.env, () => starts)
  started(1)
  assert.deepEqual(order(oak), ["4", "11", "3", "2", "1", "12"])
  started(7)
  assert.deepEqual(order(oak), ["11", "4", "3", "2", "1", "12"], "a turn nobody could use stays due")
  const memory = (states) => writeStates(path.join(workHome(oak.env), "serve.json"), states)
  const tried = (day) => Date.parse(at(day))
  memory({ "o/r#11": { ended: tried("13"), fails: 1, same: 1, until: tried("13") } })
  assert.deepEqual(order(oak), ["12", "4", "3", "2", "1", "11"], "an idea whose last worker got no further lets the next one go")
  memory({ "o/r#11": { fails: 1, until: tried("13") } })
  assert.deepEqual(order(oak), ["12", "4", "3", "2", "1", "11"], "one that was refused can't keep the others from their turn")
  memory({ "o/r#11": { fails: 1, until: tried("14") }, "o/r#12": { fails: 1, until: tried("13") } })
  assert.equal(order(oak)[0], "12", "the one refused longest ago is tried first")
  github({ issues: [...asks, ...ideas.slice(0, 1), issue("o/r#13", { labels: ["idea"], createdAt: at("15") })] })
  assert.equal(order(oak)[0], "11", "one filed after the refusal doesn't pass it")
})

test("a desk another process has just cloned is used as it is", { skip }, () => {
  const { bin, host, publish } = world()
  publish({ a: card("a", { next: "Water it." }) })
  // This git puts a finished clone in the place the new one is meant for.
  writeFileSync(path.join(bin, "git"), `#!/bin/sh\nPATH="\${PATH#*:}"\ngit "$@" || exit\n[ "$1" = clone ] || exit 0\nfor fresh; do :; done\ncp -R "$fresh" "\${fresh%.*}"\n`, { mode: 0o755 })
  const oak = host("oak")
  assert.deepEqual(ids(oak.ready().ready), ["home/garden/a"])
  const clones = readdirSync(oak.home, { recursive: true }).filter((name) => /^desk-[0-9a-f]{12}[^/]*$/u.test(path.basename(name)))
  assert.equal(clones.length, 1, clones.join(", "))
})

test("a cloud agent's draft and the issue it was started on are one piece of work, though GitHub links neither", { skip }, () => {
  // ourostack/ouroboros#5904 and its draft #6035 were two places in the line, so a worker on the issue would have built it again.
  const { host, publish, github } = world()
  const oak = host("oak", { issues: "org:o" })
  publish({ done: card("done", { status: "done" }) })
  const prompt = (...of) => `What it does\n\n> Fix this, all of it.\n> \n> This is for ${of.map((number) => `https://github.com/o/r/issues/${number}`).join(" and ")}\n`
  const draft = (ref, more) => redPull(ref, "FAILURE", { autoMergeRequest: null, isDraft: true, headRefName: `copilot/fix-${ref.split("#")[1]}`, ...more })
  const pulls = [
    draft("o/r#11", { body: prompt(1) }),
    draft("o/r#12", { body: prompt(2, 3) }),
    draft("o/r#13", { body: prompt(99) }),
    draft("o/r#14", { body: prompt(4), headRefName: "topic" }),
    draft("o/r#15", { body: null }),
  ]
  github({ issues: [1, 2, 3, 4].map((number) => issue(`o/r#${number}`)), pulls })
  const { ready } = oak.ready()
  assert.match(why(ready, "o/r#1"), /o\/r#11 for it failed a check/u)
  assert.match(why(ready, "o/r#2"), /o\/r#12 for it failed a check/u)
  assert.match(why(ready, "o/r#3"), /o\/r#12 for it failed a check/u)
  assert.equal(why(ready, "o/r#4"), "an open issue nobody has a card for", "a link in anybody else's text is no claim to the issue")
  assert.deepEqual(ids(ready).sort(), ["o/r#1", "o/r#13", "o/r#14", "o/r#15", "o/r#2", "o/r#3", "o/r#4"], "its closed issue leaves the draft in the line by itself")
})

test("an issue waits while its cloud agent may still be at work, and no longer once a seat's worker has it", { skip }, async () => {
  const pushed = new Date(Date.now() - 5 * 60_000).toISOString()
  const { host, publish, github } = world()
  const oak = host("oak", { issues: "org:o", claims: "refs/ouro-claims/" })
  publish({ done: card("done", { status: "done" }) })
  const draft = (number, committedDate) => pull(`o/r#${number}`, { isDraft: true, headRefName: `copilot/fix-${number}`, body: `> This is for https://github.com/o/r/issues/${number - 10}`, commits: { nodes: [{ commit: { committedDate, statusCheckRollup: null } }] } })
  const state = { issues: [issue("o/r#1"), issue("o/r#2")], pulls: [draft(11, pushed), draft(12, "2026-12-01T00:00:00Z")] }
  github(state)
  const { ready, waiting } = oak.ready()
  assert.deepEqual(ids(ready), ["o/r#2"])
  assert.match(why(waiting, "o/r#1"), /somebody changed it less than two hours ago, so it's looked at again at/u)
  const readyAfter = (committedDate, mark = "ouro-claim") => {
    github({ ...state, claims: { "o/r#1": { committedDate, message: `<!-- ${mark}: oak-${cardName("o/r#1")}-1 -->` } } })
    return ids(oak.ready().ready).sort()
  }
  assert.deepEqual(readyAfter(pushed), ["o/r#1", "o/r#2"], "its own worker pushed and ended, so the next one goes on")
  assert.deepEqual(readyAfter("2026-12-01T00:00:00Z"), ["o/r#2"], "an old claim of ours says nothing about a push of today")
  assert.deepEqual(readyAfter(pushed, "ouro-claim-release"), ["o/r#2"], "our worker let it go, so the push is somebody else's")
})

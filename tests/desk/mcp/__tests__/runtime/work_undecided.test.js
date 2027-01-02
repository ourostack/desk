import { test } from "node:test"
import { strict as assert } from "node:assert"
import { cardName, lookAt, notRead, readConfig } from "../../../../../plugins/desk/mcp/src/runtime/work-ready.js"
import { card, issue, pull, world } from "./_work_helpers.js"

const skip = process.platform === "win32" && "the stand-in gh is a script with a shebang"
const ids = (list) => list.map(({ id }) => id)
const why = (list, id) => list.find((item) => item.id === id)?.reason
const auto = { autoMergeRequest: { enabledAt: "x" } }
const unknown = { mergeable: "UNKNOWN" }
const fixedBy = (number) => ({ pulls: [{ number, repository: { nameWithOwner: "o/r" } }] })
const TELLS = /GitHub can't tell yet whether it has a conflict/u

test("a pull request GitHub hasn't checked for a conflict is asked about again, and only that one", { skip }, () => {
  const { host, publish, github, asked } = world()
  const oak = host("oak", { issues: "org:o" })
  publish({
    review: card("review", { steps: [["land", "in review", "https://github.com/o/r/pull/11"]] }),
    undecided: card("undecided", { steps: [["land", "in review", "https://github.com/o/r/pull/12"]] }),
    own: card("own", { next: "Land it. Waits for o/r#13 to merge" }),
    release: card("release", { next: "Waits for o/r#26 to be released in v2-*" }),
  })
  github({
    issues: [issue("o/r#1", fixedBy(21)), issue("o/r#2", fixedBy(22)), issue("o/r#3", fixedBy(26))],
    refs: {
      "o/r#11": pull("o/r#11", { ...auto, ...unknown }),
      "o/r#12": pull("o/r#12", { ...auto, ...unknown }),
      "o/r#13": pull("o/r#13", { ...auto, ...unknown, headRefName: cardName("home/garden/own") }),
    },
    pulls: [
      pull("o/r#21", { ...auto, ...unknown }), pull("o/r#22", { ...auto, ...unknown }),
      pull("o/r#23", { ...auto, ...unknown }), pull("o/r#24", { ...auto, ...unknown }), pull("o/r#25", unknown), pull("o/r#26", { ...auto, ...unknown }),
      pull("o/r#27", { ...auto, ...unknown, mergeQueueEntry: { state: "QUEUED" } }), pull("o/r#28", auto), pull("o/r#29", { ...auto, mergeable: "CONFLICTING" }),
    ],
    decided: { "o/r#11": { mergeable: "CONFLICTING" }, "o/r#21": { mergeable: "CONFLICTING" }, "o/r#23": { mergeable: "MERGEABLE" }, "o/r#26": { state: "MERGED" } },
  })
  const { ready, waiting, problems } = oak.ready()
  assert.equal(problems, undefined)
  assert.match(why(ready, "home/garden/review"), /o\/r#11 has a conflict/u)
  assert.equal(why(ready, "o/r#1"), "o/r#21 for it has a conflict")
  for (const id of ["home/garden/undecided", "home/garden/own", "o/r#2", "o/r#24"]) assert.match(why(waiting, id), TELLS)
  assert.equal(why(waiting, "o/r#23"), "it merges by itself")
  assert.equal(why(ready, "o/r#25"), "our pull request is open and nothing will merge it, and GitHub can't tell yet whether it has a conflict")
  assert.ok(![...ids(ready), ...ids(waiting)].includes("o/r#26"), "one that merged meanwhile is nobody's work")
  assert.equal(why(waiting, "o/r#3"), "o/r#26 for it has just merged", "its issue was read while it was still open")
  assert.match(why(waiting, "home/garden/release"), /the release of o\/r#26 .*couldn't be read/u)
  const again = asked().split("\n").filter((line) => line.startsWith("asked again: ")).map((line) => line.split(" ").slice(2).sort())
  assert.deepEqual(again[0], [11, 12, 13, 21, 22, 23, 24, 25, 26].map((number) => `o/r#${number}`))
  for (const later of again.slice(1)) assert.deepEqual(later, [12, 13, 22, 24, 25].map((number) => `o/r#${number}`))
})

test("a pull request GitHub leaves undecided for half an hour needs somebody, until GitHub decides", { skip }, async () => {
  const { host, github, asked } = world()
  const oak = host("oak", { issues: "org:o", desks: [] })
  const begun = Date.parse("2027-01-01T12:00Z")
  const state = { issues: [issue("o/r#1", fixedBy(11))], refs: { "o/r#11": pull("o/r#11", { ...auto, ...unknown }) } }
  github(state)
  const look = (minutes, config = {}) => lookAt({ config: { ...readConfig(oak.config), ...config }, env: oak.env, memory: {}, now: begun + minutes * 60_000 })
  assert.match(why((await look(0)).waiting, "o/r#1"), TELLS)
  assert.match(why((await look(31)).waiting, "o/r#1"), TELLS, "nobody looked for half an hour, so it may have been decided in between")
  for (const minutes of [40, 49, 58]) assert.match(why((await look(minutes)).waiting, "o/r#1"), TELLS)
  const before = Date.now()
  // It isn't waited for any more, or every look would take this long.
  assert.match(why((await look(62, { undecidedSeconds: 60 })).ready, "o/r#1"), /^o\/r#11 for it has waited over half an hour for GitHub to tell/u)
  assert.ok(Date.now() - before < 50_000)
  const times = asked().split("asked again: ").length
  github({ ...state, decided: { "o/r#11": { mergeable: "MERGEABLE" } } })
  assert.match(why((await look(63)).waiting, "o/r#1"), /merges by itself/u)
  assert.equal(asked().split("asked again: ").length, times + 1)
  github(state)
  assert.match(why((await look(64)).waiting, "o/r#1"), TELLS, "once decided, the half hour starts again")
})

test("when GitHub refuses to say more about an undecided pull request, ready says so and doesn't call it settled", { skip }, () => {
  const { host, publish, github } = world()
  publish({ done: card("done", { status: "done" }) })
  github({ refused: "rate limit exceeded", pulls: [pull("o/r#1", { ...auto, ...unknown })] })
  const { waiting, problems } = host("oak", { issues: "org:o" }).ready()
  assert.match(problems.join(" "), /which pull requests have a conflict: rate limit exceeded/u)
  assert.match(why(waiting, "o/r#1"), TELLS)
})

test("GitHub is asked until it decides, and no longer", { skip }, async () => {
  const { host, github, asked } = world()
  const oak = host("oak", { issues: "org:o", desks: [] })
  github({ issues: [issue("o/r#1", fixedBy(11))], refs: { "o/r#11": pull("o/r#11", { ...auto, ...unknown }) }, decided: { "o/r#11": { after: 2, mergeable: "CONFLICTING" } } })
  const { ready } = await lookAt({ config: { ...readConfig(oak.config), undecidedSeconds: 60 }, env: oak.env, memory: {} })
  assert.equal(why(ready, "o/r#1"), "o/r#11 for it has a conflict")
  assert.equal(asked().split("asked again: ").length - 1, 2)
})

test("a wait for a release reads the releases of a pull request that merged while GitHub was being read", { skip }, async () => {
  const { host, publish, github, asked } = world()
  // Without a desk, pull requests aren't searched for.
  publish({ done: card("done", { status: "done" }) })
  const merged = { state: "MERGED", mergeCommit: { oid: "b".repeat(40) } }
  const waits = (number, tag) => ({ labels: ["waiting"], comments: [`Waits for o/r#${number} to be released in ${tag}`] })
  github({
    issues: [issue("o/r#1", waits(11, "v2-*")), issue("o/r#2", waits(12, "v2-*")), issue("o/r#3", waits(11, "v3-*")), issue("o/r#4", waits(13, "v2-*")), issue("o/r#5")],
    // The search still lists #11 and #13 as open, and #12 merges while it's asked about again.
    pulls: [pull("o/r#11", merged), pull("o/r#12", { ...auto, ...unknown }), pull("o/r#13", merged)],
    decided: { "o/r#12": merged },
    refs: { "o/r#11": pull("o/r#11", merged), "o/r#12": pull("o/r#12", merged) },
    unsure: ["o/r#13"],
    releases: [{ tagName: "v2-7", isDraft: false }],
    compare: "ahead",
  })
  const oak = host("oak", { issues: "org:o" })
  const snapshot = { config: readConfig(oak.config), env: oak.env, memory: {}, github: notRead() }
  const { ready, waiting } = await lookAt(snapshot)
  assert.deepEqual(ids(ready).sort(), ["o/r#1", "o/r#2", "o/r#5"])
  assert.equal(why(waiting, "o/r#3"), "it waits for the release of o/r#11 in v3-*")
  assert.equal(why(waiting, "o/r#4"), "it waits for the release of o/r#13 (GitHub couldn't be read)")
  const before = asked()
  const cached = await lookAt({ ...snapshot, read: false })
  assert.deepEqual(cached.ready, ready)
  assert.deepEqual(cached.waiting, waiting)
  assert.equal(asked(), before, "using the old list during a refresh never waits for another release or comparison request")
})

test("a card, an issue or a pull request that can't be judged is left out with the reason, and the rest is ready", { skip }, () => {
  const { host, publish, github } = world()
  const broken = { ...auto, reviewThreads: null }
  publish({ a: card("a", { steps: [["land", "in review", "https://github.com/o/r/pull/11"]] }), b: card("b", { next: "Water it." }) })
  const waitingPull = pull("o/r#13", { labels: { nodes: [{ name: "waiting" }] }, comments: { nodes: [null] } })
  github({ issues: [issue("o/r#1", { assignees: null }), issue("o/r#2")], pulls: [pull("o/r#12", broken), waitingPull], refs: { "o/r#11": pull("o/r#11", broken) } })
  const { ready, waiting } = host("oak", { issues: "org:o" }).ready()
  assert.deepEqual(ids(ready).sort(), ["home/garden/b", "o/r#2"])
  for (const id of ["home/garden/a", "o/r#1", "o/r#12"]) assert.match(why(waiting, id), /^Desk left this item waiting.*readiness check failed: Cannot read .*work ready --config <file>/u)
  assert.match(why(waiting, "o/r#13"), /readiness check failed: .*incomplete comment.*work ready --config <file>/u)
})

test("skipping an item keeps its claims on shared fixes, including older comments and one-sided links", { skip }, () => {
  const claim = { body: "<!-- ouro-claim: elm -->", viewerDidAuthor: true, updatedAt: new Date().toISOString() }
  const replies = Array(30).fill({ body: "Checking.", author: { __typename: "Bot" } })
  const stopped = pull("o/r#11", { ...auto, mergeable: "CONFLICTING", labels: null, comments: { nodes: replies, pageInfo: { hasPreviousPage: true } } })
  const { host, publish } = world({
    issues: [
      issue("o/r#1", fixedBy(11)), issue("o/r#2"),
      { ...issue("o/r#3", { ...fixedBy(12), comments: [claim] }), labels: null },
      issue("o/r#4", fixedBy(12)), issue("o/r#5", { pulls: [null] }),
    ],
    pulls: [stopped, pull("o/r#12", { mergeable: "CONFLICTING" }), pull("o/r#13", { headRefName: cardName("o/r#5") })],
    refs: {
      "o/r#11": { ...stopped, comments: { nodes: [claim, ...replies] } },
      "o/r#14": pull("o/r#14", { ...auto, closingIssuesReferences: { nodes: [null] } }),
    },
    reviews: { "o/r#11": { comments: [claim, ...replies] } },
  })
  publish({ blocked: card("blocked", { next: "Waits for o/r#14 to merge" }) })
  const { ready, waiting } = host("oak", { issues: "org:o" }).ready()
  assert.deepEqual(ids(ready), ["o/r#2"])
  assert.match(why(waiting, "home/garden/blocked"), /waits for o\/r#14/u)
  assert.match(why(waiting, "o/r#1"), /claimed o\/r#11, so it's looked at again at/u)
  assert.match(why(waiting, "o/r#4"), /claimed o\/r#3/u)
  assert.match(why(waiting, "o/r#5"), /incomplete list of linked issues/u)
  for (const id of ["o/r#3", "o/r#11"]) assert.match(why(waiting, id), /readiness check failed/u)
})

test("one that couldn't be judged for a while still waits after a worker that found nothing to do", { skip }, async () => {
  const { host, github } = world()
  const oak = host("oak", { desks: [], issues: "org:o" })
  const look = async (fields, memory) => {
    github({ issues: [issue("o/r#1", fields)] })
    return lookAt({ config: readConfig(oak.config), env: oak.env, memory })
  }
  const until = Date.now() + 3_600_000
  const memory = { "o/r#1": { idle: (await look({}, {})).prints.get("o/r#1"), until } }
  await look({ assignees: null }, memory)
  assert.match(why((await look({}, memory)).waiting, "o/r#1"), /^retry at .*nothing to do$/u)
})

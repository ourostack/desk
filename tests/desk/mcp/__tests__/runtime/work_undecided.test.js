import { test } from "node:test"
import { strict as assert } from "node:assert"
import { cardName, lookAt, readConfig } from "../../../../../plugins/desk/mcp/src/runtime/work-ready.js"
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

test("a pull request that merges while GitHub is asked again passes no ask's place on", { skip }, () => {
  const { host, publish, github } = world()
  const merges = pull("o/r#11", { ...auto, ...unknown, body: "Waits for #3 to close", labels: { nodes: [{ name: "waiting" }] }, comments: { nodes: [] } })
  const issues = [
    issue("o/r#1", { labels: ["asked-for", "waiting"], body: "Waits for #2 to close" }), issue("o/r#2", { ...fixedBy(11), labels: ["waiting"], body: "Waits for 2099-01-05" }),
    issue("o/r#3", { labels: ["enhancement"] }), issue("o/r#4", { labels: ["bug"] }),
  ]
  github({ issues, pulls: [merges], refs: Object.fromEntries([...issues, merges].map((node) => [`o/r#${node.number}`, node])), decided: { "o/r#11": { state: "MERGED" } } })
  publish({ has: card("has", { steps: [["land", "in review", "https://github.com/o/r/pull/11"], ["next", "pending", "\u2014"]] }) })
  const { ready, waiting } = host("oak", { issues: "org:o" }).ready()
  assert.deepEqual(ids(ready), ["o/r#4", "o/r#3", "home/garden/has"])
  assert.equal(why(waiting, "o/r#2"), "o/r#11 for it has just merged")
})

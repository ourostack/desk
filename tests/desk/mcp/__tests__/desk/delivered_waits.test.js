// A card that still waits on an issue another worker's change closed is listed at session start until its worker has read what landed (ourostack/desk#4336).
import { test } from "node:test"
import assert from "node:assert/strict"
import * as fs from "node:fs"
import * as path from "node:path"
import { mkTempRoot } from "../_temp_roots.js"
import { osEnv } from "../_os_env.js"
import { DELIVERED_FIX, deliveredLines, deliveredWaits, landedIssues, waitedLinks } from "../../../../../plugins/desk/mcp/src/desk/delivered-waits.js"
import { bootOnce } from "../../../../../plugins/desk/mcp/src/runtime/boot.js"
import { formatBootText } from "../../../../../plugins/desk/mcp/src/runtime/boot-text.js"

const REPOS = [{ name: "acme/widgets", mode: "remote" }]
const waited = (body, repos = REPOS) => waitedLinks(body, repos).map(({ owner, name, number }) => `${owner}/${name}#${number}`)
const pull = (number, state = "MERGED", mergedAt = "2026-11-03T09:00:00Z") => ({ number, state, mergedAt: state === "MERGED" ? mergedAt : null, repository: { nameWithOwner: "acme/widgets" } })
const closed = ({ closers = [], mentions = [], stateReason = "COMPLETED" } = {}) => ({
  state: "CLOSED", stateReason, closedAt: "2026-11-03T10:15:30Z",
  closedByPullRequestsReferences: { nodes: closers }, timelineItems: { nodes: mentions.map((source) => ({ source })) },
})

// GitHub with these issues, by number. Any other number is one it can't show, which makes gh exit 1 with the rest on stdout.
function github(issues) {
  const asked = []
  const runner = async (args) => {
    const query = args.at(-1)
    asked.push(query)
    const links = [...query.matchAll(/(l\d+): repository\(owner: "([\w.-]+)", name: "([\w.-]+)"\) \{ issueOrPullRequest\(number: (\d+)\)/gu)]
    const data = Object.fromEntries(links.map(([, key, , , number]) => [key, issues[number] === undefined ? null : { issueOrPullRequest: issues[number] }]))
    return { code: Object.values(data).includes(null) ? 1 : 0, stdout: JSON.stringify({ data }), stderr: "" }
  }
  return { asked, runner }
}

const card = (body, more = {}) => ({ card: "tools/seal", created: 0, updated: 0, body, repos: REPOS, ...more })
const listed = async (cards, issues) => deliveredWaits(cards, (await landedIssues({ links: cards.flatMap(({ body, repos }) => waitedLinks(body, repos)), runner: github(issues).runner })).landed)

test("a card's own issue is the first its opening links, and other links there are context", () => {
  assert.deepEqual(waited("[Seal #12](https://github.com/acme/widgets/issues/12). Same suite as #15.\n\n**Next step:** Run it when it's cleared.\n\n## Notes\n\nSee #40."), ["acme/widgets#12"])
  assert.deepEqual(waited("Tidy the seal.\n\n## Notes\n\nSee #40."), [])
})

test("the next step's waits, the blocker and a blocked step's reason name what a card waits on, and what comes after a wait doesn't", () => {
  assert.deepEqual(waited("**Next step:** After #12 and #15 land, rebuild #20. Then read #21."), ["acme/widgets#12", "acme/widgets#15"])
  assert.deepEqual(waited("**Next step:** Post the result on #20. Wait for acme/pumps#31 (the valve), and #32: then ship."), ["acme/pumps#31", "acme/widgets#32"])
  assert.deepEqual(waited("**Blocker:** The valve in #18.\n\n**Next step:** Test it."), ["acme/widgets#18"])
  assert.deepEqual(waited("## Outcome\n\nA seal.\n\n## Steps\n\n| Step | Depends on | Repo | State | Evidence |\n|---|---|---|---|---|\n| fit-it | — | acme/widgets | blocked | needs acme/pumps#19 |\n"), ["acme/pumps#19"])
})

test("one worker's delivery shows on the card of another who waits, and the wait's controls stay off the list", async () => {
  const issues = {
    12: closed({ mentions: [pull(50, "CLOSED"), pull(51), pull(52), {}, null, pull(53, "MERGED", "2026-11-04T09:00:00Z")] }),
    13: closed({ closers: [pull(60)], mentions: [pull(61)] }),
    14: closed(),
    15: closed({ closers: [pull(62)], stateReason: "NOT_PLANNED" }),
    16: { state: "OPEN", stateReason: null },
    17: {},
  }
  const waits = await listed([
    card("For #12.", { card: "tools/by-hand", updated: 2 }),
    card("For #13.", { card: "tools/by-pull", updated: 1 }),
    card("For #14.", { card: "tools/no-delivery" }),
    card("For #15.", { card: "tools/not-planned" }),
    card("For #16.", { card: "tools/open" }),
    card("For acme/widgets#17.", { card: "tools/a-pull-request" }),
    card("For #99.", { card: "tools/unknown" }),
    card("Seal it.\n\n## Notes\n\nUnlike #13.", { card: "tools/unrelated-mention" }),
    card("For #13. Made in https://github.com/acme/widgets/pull/60.", { card: "tools/knows" }),
    card("For #13.", { card: "tools/written-since", created: Date.parse("2026-11-03T09:30:00Z") }),
  ], issues)
  assert.deepEqual(waits, {
    count: 2, fix: DELIVERED_FIX,
    cards: [
      { card: "tools/by-pull", issue: "acme/widgets#13", closed: "2026-11-03T10:15Z", closed_by: ["acme/widgets#60"] },
      { card: "tools/by-hand", issue: "acme/widgets#12", closed: "2026-11-03T10:15Z", named_by: ["acme/widgets#51", "acme/widgets#52"] },
    ],
  })
  assert.deepEqual(deliveredLines(waits).slice(2), [
    "- tools/by-pull: acme/widgets#13 closed 2026-11-03T10:15Z by acme/widgets#60",
    "- tools/by-hand: acme/widgets#12 closed 2026-11-03T10:15Z. Merged before that and naming it: acme/widgets#51, acme/widgets#52",
  ])
  assert.equal(deliveredLines(waits, "tools/by-hand/task.md").length, 3, "a named task shows only its own")
  assert.deepEqual(deliveredLines(waits, "tools/open/task.md"), [])
  assert.deepEqual(deliveredLines(null), [])
})

test("a long list is cut to ten cards and three pull requests each, and says what is left", () => {
  const landed = new Map([["acme/widgets#12", { closed: "2026-11-03T10:15Z", closed_by: [1, 2, 3, 4, 5].map((n) => ({ pull: `acme/widgets#7${n}`, merged: "2026-11-03T09:00:00Z" })) }]])
  const lines = deliveredLines(deliveredWaits(Array.from({ length: 12 }, (_, index) => card("For #12.", { card: `tools/t${index}` })), landed))
  assert.equal(lines[2], "- tools/t0: acme/widgets#12 closed 2026-11-03T10:15Z by acme/widgets#73, acme/widgets#74, acme/widgets#75 and 2 earlier")
  assert.equal(lines.length, 13)
  assert.equal(lines.at(-1), "- and 2 more, listed as these are dealt with")
})

test("GitHub is asked once when nothing closed, once more about what did, and a hundred links at a time", async () => {
  const link = (number) => ({ owner: "acme", name: "widgets", number })
  const quiet = github({ 12: { state: "OPEN" } })
  assert.deepEqual(await landedIssues({ links: [link(12), link(12)], runner: quiet.runner }), { landed: new Map(), pending: [] })
  assert.equal(quiet.asked.length, 1)
  assert.equal(quiet.asked[0].match(/issueOrPullRequest/gu).length, 1)
  const busy = github(Object.fromEntries(Array.from({ length: 101 }, (_, index) => [index + 1, index === 0 ? closed({ closers: [pull(60)] }) : { state: "OPEN" }])))
  assert.deepEqual([...(await landedIssues({ links: Array.from({ length: 101 }, (_, index) => link(index + 1)), runner: busy.runner })).landed.keys()], ["acme/widgets#1"])
  assert.equal(busy.asked.length, 3)
})

test("an answer that doesn't come is said, not read as nothing landed", async () => {
  const links = [{ owner: "acme", name: "widgets", number: 12 }]
  const none = await landedIssues({ links, runner: async () => ({ code: null, stdout: "", stderr: "", timedOut: true }) })
  assert.equal(none.landed.size, 0)
  assert.match(none.pending[0], /GitHub didn't answer/u)
  let calls = 0
  const { runner } = github({ 12: closed({ closers: [pull(60)] }) })
  const half = await landedIssues({ links, runner: async (args) => (calls += 1) === 1 ? runner(args) : { stdout: "{}" } })
  assert.equal(half.landed.size, 0)
  assert.equal(half.pending.length, 1)
  const gone = github({ 12: closed({ closers: [pull(60)] }) })
  const vanished = await landedIssues({ links, runner: async (args) => gone.asked.length === 0 ? gone.runner(args) : github({}).runner(args) })
  assert.deepEqual(vanished, { landed: new Map(), pending: [] })
})

test("a synthetic handoff: the first worker's session start says what the second delivered, until the card names it", async () => {
  const root = await mkTempRoot("desk-delivered-")
  const write = (slug, body, more = "") => {
    fs.mkdirSync(path.join(root, "tools", slug), { recursive: true })
    fs.writeFileSync(path.join(root, "tools", slug, "task.md"), `---\nschema_version: 1\ntitle: ${slug}\nstatus: blocked\ncreated: 2026-11-01T00:00:00Z\nupdated: '2026-11-02T00:00:00Z'\ntrack: tools\nrepos:\n  - name: acme/widgets\n    mode: remote\n${more}---\n\n${body}\n`)
  }
  const wait = "**Next step:** Run the seal check once it's cleared.\n\nThe label also needs Marlow's reading."
  write("fit-seal", `For #12.\n\n${wait}`)
  write("no-delivery", `For #14.\n\n${wait}`)
  const { runner } = github({ 12: closed({ mentions: [pull(51)] }), 14: closed() })
  const ok = async () => ({ code: 0, stdout: "gh version 2.80.0", stderr: "" })
  const boot = (more = {}) => bootOnce({
    env: osEnv({ DESK: root }), cwd: root, homeDir: root, gh: ok, jq: ok, ghAuth: async (args) => args[0] === "api" ? runner(args) : ok(),
    migrationsFn: async () => [], prFn: async () => ({ prs: [], pending: [] }), syncFn: async () => ({ state: "synced" }), staleDeskFn: async () => null, ...more,
  })
  const first = await boot()
  assert.deepEqual(first.delivered_waits.cards, [{ card: "tools/fit-seal", issue: "acme/widgets#12", closed: "2026-11-03T10:15Z", named_by: ["acme/widgets#51"] }])
  assert.match(formatBootText(first), /Cards whose issue closed after a change landed \(1\): [^\n]+\n- tools\/fit-seal: acme\/widgets#12 closed/u)
  assert.doesNotMatch(formatBootText(await boot({ taskQuery: "no-delivery" })), /closed after a change/u)

  const cleared = await boot({ syncFn: async () => { write("fit-seal", "For #12. The seal check landed in #51.\n\n**Next step:** Get Marlow's reading for the label."); return { state: "synced" } } })
  assert.equal(cleared.delivered_waits, null, "the card as it is after the sync is what counts")

  write("fit-seal", `For #12.\n\n${wait}`)
  const late = await boot({ landedFn: async () => ({ landed: new Map(), pending: ["issues: late"] }) })
  assert.ok(late.pending.includes("issues: late"))
  const broken = await boot({ landedFn: async () => { throw new Error("gh gone") } })
  assert.ok(broken.degraded.includes("delivered_waits: gh gone"))
})

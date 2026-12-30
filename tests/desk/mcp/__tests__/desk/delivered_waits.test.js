// A card that still waits on an issue another worker's change closed is listed at session start until its worker has read what landed (ourostack/desk#4336).
import { test } from "node:test"
import assert from "node:assert/strict"
import * as fs from "node:fs"
import * as path from "node:path"
import { removeTreeSync } from "../_remove_tree.js"
import { mkTempRoot } from "../_temp_roots.js"
import { osEnv } from "../_os_env.js"
import { DELIVERED_FIX, deliveredLines, deliveredWaits, landedIssues, waitedLinks } from "../../../../../plugins/desk/mcp/src/desk/delivered-waits.js"
import { bootOnce, landedLastWait } from "../../../../../plugins/desk/mcp/src/runtime/boot.js"
import { formatBootText } from "../../../../../plugins/desk/mcp/src/runtime/boot-text.js"

const REPOS = [{ name: "acme/widgets", mode: "remote" }]
const CLOSED_AT = "2026-11-03T10:15:30Z"
const day = (text) => Date.parse(`${text}T00:00:00Z`)
const card = (body, more = {}) => ({ card: "tools/seal", created: day("2026-11-01"), updated: day("2026-11-02"), body, repos: REPOS, pause: "", ...more })
const waited = (body, more) => waitedLinks(card(body, more)).map(({ owner, name, number }) => `${owner}/${name}#${number}`)
const pull = (number, mergedAt = "2026-11-03T09:00:00Z", repo = "acme/widgets") => ({ number, state: mergedAt === null ? "CLOSED" : "MERGED", mergedAt, repository: { nameWithOwner: repo } })
const closed = ({ closer = null, linked = [], mentions = [], stateReason = "COMPLETED" } = {}) => ({
  state: "CLOSED", stateReason, closedAt: CLOSED_AT, closing: { nodes: [{ closer }] }, linked: { nodes: linked }, mentions: { nodes: mentions.map((source) => source && { source }) },
})

// GitHub with these issues, by number. Any other number is one it can't show, which makes gh exit 1 with the rest on stdout.
function github(issues) {
  const asked = []
  const runner = async (args) => {
    const query = args.at(-1)
    asked.push(query)
    const links = [...query.matchAll(/(l\d+): repository\(owner: "([\w.-]+)", name: "([\w.-]+)"\) \{ issueOrPullRequest\(number: (\d+)\)/gu)]
    const missing = links.filter(([, , , , number]) => issues[number] === undefined)
    const data = Object.fromEntries(links.map(([, key, , , number]) => [key, issues[number] === undefined ? null : { issueOrPullRequest: issues[number] }]))
    return { code: missing.length > 0 ? 1 : 0, stdout: JSON.stringify({ data, ...(missing.length > 0 ? { errors: missing.map(() => ({ type: "NOT_FOUND" })) } : {}) }), stderr: "" }
  }
  return { asked, runner }
}
const listed = async (cards, issues) => deliveredWaits(cards, (await landedIssues({ links: cards.flatMap(waitedLinks), runner: github(issues).runner })).landed)
const onlyIssue = async (body, issue, more) => (await listed([card(body, more)], { 12: issue }))?.issues[0]

test("what a card says it is for names its issues, wherever it says so, and its notes don't", () => {
  for (const body of [
    "[Seal #12](https://github.com/acme/widgets/issues/12).\n\n**Next step:** Run it when it's cleared.\n\n## Notes\n\nSee #40.",
    "# Fit the seal\n\nFor #12.",
    "## Outcome\n\nDeliver #12: a seal.\n\n## Resources\n\nSee #40.",
    "Seal it.\n\n## Intake proposal\n\n### Outcome\n\nDeliver #12.",
    "Seal it.\n\n## Summary\n\nDeliver #12.",
    "**Next step:** Run the check\nat 3 bar.\n**Issue:** #12",
    "For #12. Unlike #13, it needs no valve.\n\n## Scope\n\nOut of scope: #40.",
    "Deliver #12 (see also #40).",
    "Similar to #10, this delivers #12.",
    "Unlike #10, [#11](https://github.com/acme/widgets/issues/11) and #13, this delivers #12. #40 is out of scope.",
    "Deliver #12, a seal that unlike the old one needs no valve.",
    "Seal it.\n\n## Outcome\n\n### What\n\nDeliver #12.\n\n### Out of scope\n\n#40\n\n### Related\n\n#41",
    "# Seal\n\n## Goals\n\nDeliver #12.\n\n- 2026-11-01: read #40.",
    "# Outcome\n\nDeliver #12.\n\n## Notes\n\n#40",
    "Unlike the old seal, #12 holds pressure.", "Unlike #10, #12 needs no valve.", "Compared to #10, acme/widgets#12 is small.", "Similar to the old one, [#12](https://github.com/acme/widgets/issues/12) seals the valve.",
    "Deliver #12 but the label is out of scope.", "This is for #12 and the valve is out of scope.", "Unlike #10 this delivers #12.", "Deliver #12; #40 and #41 are out of scope.",
    "For #12.\n\n## Scope\n\n**Out of scope:**\n\n#40 and #41.\n\n## Issues found\n\n- #42 leaks.",
    "Out of scope:\n- the label\n\nThis is for #12.", "**Next step:** Run these:\n- a\n- b\n\nThis task is for #12.", "**Next step:** Run the check:\n\n```\ncheck\n```\n\nThis task is for #12.",
    "## Goals and scope\n\nDeliver #12.", "Unlike #10, #12, which is new, needs a valve.", "Deliver #12, unlike #40, #41.",
    "Unlike the old seal, this one covers:\n\n- #12\n\n**Out of scope:**\n\n- #40\n- #41\n\n```\ngit show #42\n```",
  ]) assert.deepEqual(waited(body), ["acme/widgets#12"], body)
  assert.deepEqual(waited("Tests acme/widgets#51, the fix for acme/widgets#12."), ["acme/widgets#51", "acme/widgets#12"])
  assert.deepEqual(waited("Deliver #12 (see also #40), #13 and the label."), ["acme/widgets#12", "acme/widgets#13"])
  assert.deepEqual(waited("Tidy the seal.\n\n**Next step:** Read #20.\n\n## Notes\n\nSee #40."), [])
  assert.deepEqual(waited("## Notes\n\nSee #40."), [])
  assert.deepEqual(waited("For #12.", { repos: [{ url: "git@github.com:acme/widgets.git" }] }), ["acme/widgets#12"])
})

test("the next step's waits, the blocker, the pause reason and a blocked step's reason name what a card waits on", () => {
  for (const next of ["After [#12](https://github.com/acme/widgets/issues/12), [#15](https://github.com/acme/widgets/issues/15) land, ship.", "Read #20. Waiting for the seal check, tracked in #12 and #15.", "After lunch, once #12 and #15 land, ship."]) assert.deepEqual(waited(`**Next step:** ${next}`), ["acme/widgets#12", "acme/widgets#15"], next)
  for (const [next, links] of [["Ship; no longer waiting on #12.", []], ["Don't wait for #12.", []], ["Not blocked on #12, but waiting for #15.", ["acme/widgets#15"]], ["Wait for these:\n- #12\n- #15, the valve\n\n## Notes\n\n#20", ["acme/widgets#12", "acme/widgets#15"]], ["Wait for these:\n1. #12 lands.\n2. the valve,\n   in #15.", ["acme/widgets#12", "acme/widgets#15"]], ["Two things are left:\n- wait for the checks:\n  - #12\n  - #15\n- read #20", ["acme/widgets#12", "acme/widgets#15"]], ["Wait for these:\n\n#12 and #15.", ["acme/widgets#12", "acme/widgets#15"]], ["Wait for these:", []]]) assert.deepEqual(waited(`**Next step:** ${next}`), links, next)
  // Under a heading of their own, so only the wait can name them.
  const fenced = (indent) => `${indent}\`\`\`\n${indent}check #77\n${indent}\`\`\``
  assert.deepEqual(waited(`## Notes\n\n**Next step:** Wait for these:\n- #12\n${fenced("  ")}\n- #15\n\nRead #20.`), ["acme/widgets#12", "acme/widgets#15"], "a code block inside an item leaves the list going")
  assert.deepEqual(waited(`## Notes\n\n**Next step:** Wait for these:\n- the valve\n  - #12\n${fenced("  ")}\n- #15`), ["acme/widgets#12", "acme/widgets#15"], "so does one after a list inside an item")
  for (const [second, indent] of [["- #15", "  "], [" - #15", "   "]]) assert.deepEqual(waited(`## Notes\n\n**Next step:** Wait for these:\n-   #12\n${second}\n${fenced(indent)}\n- #16`), ["acme/widgets#12", "acme/widgets#15", "acme/widgets#16"], `and one in an item spaced unlike the first: ${second}`)
  for (const [item, indent] of [["-", ""], ["-", " "], ["1.", "  "]]) assert.deepEqual(waited(`## Notes\n\n**Next step:** Wait for these:\n${item} #12\n\n${fenced(indent)}\n\n- Read #20.`), ["acme/widgets#12"], `a code block outside the list ends it: ${item}, ${indent.length} spaces`)
  assert.deepEqual(waited(`## Outcome\n\nOut of scope:\n- #12\n\n${fenced("")}\n\n- Deliver #15.`), ["acme/widgets#15"])
  assert.deepEqual(waited("**Blocker:** The valve in #18.\n\n**Next step:** Test it."), ["acme/widgets#18"])
  assert.deepEqual(waited("Seal it.", { pause: "Needs acme/pumps#17." }), ["acme/pumps#17"])
  assert.deepEqual(waited("## Outcome\n\nA seal.\n\n## Steps\n\n| Step | Depends on | Repo | State | Evidence |\n|---|---|---|---|---|\n| fit-it | — | acme/widgets | blocked | needs acme/pumps#19 |\n"), ["acme/pumps#19"])
  assert.deepEqual(waited("**Next step:** After #12 lands, ship.\n\n## Notes\n\nhttps://github.com/acme/pumps/issues/12"), ["acme/pumps#12"], "a number the card links in full elsewhere is that link")
  assert.deepEqual(waited("For #12.\n\n## Notes\n\nhttps://github.com/acme/widgets/issues/12, unlike acme/pumps#12."), ["acme/widgets#12"], "unless its own repository's is linked too")
})

test("one worker's delivery shows on the card of another who waits, and the controls stay off the list", async () => {
  const waits = await listed([
    card("For #12.", { card: "tools/by-hand", updated: day("2026-11-02") + 1 }),
    card("For #13.", { card: "tools/by-pull" }),
    card("For #14.", { card: "tools/no-delivery" }),
    card("For #15.", { card: "tools/not-planned" }),
    card("For #16.", { card: "tools/open" }),
    card("For acme/widgets#17.", { card: "tools/a-pull-request" }),
    card("For #99.", { card: "tools/unknown" }),
    card("Seal it.\n\n## Notes\n\nUnlike #13.", { card: "tools/unrelated-mention" }),
    card("For #13.", { card: "tools/written-after", created: day("2026-11-04"), updated: day("2026-11-04") }),
  ], {
    12: closed({ linked: [pull(50, null)], mentions: [pull(51), pull(52, "2026-11-03T09:30:00Z"), {}, null, pull(53, "2026-11-04T09:00:00Z")] }),
    13: closed({ closer: pull(60), mentions: [pull(61)] }), 14: closed(), 15: closed({ closer: pull(62), stateReason: "NOT_PLANNED" }), 16: { state: "OPEN", stateReason: null }, 17: {},
  })
  assert.deepEqual(waits, {
    count: 2, fix: DELIVERED_FIX,
    issues: [
      { card: "tools/by-pull", issue: "acme/widgets#13", closed: "2026-11-03T10:15Z", closed_by: ["acme/widgets#60"] },
      { card: "tools/by-hand", issue: "acme/widgets#12", closed: "2026-11-03T10:15Z", named_by: ["acme/widgets#52", "acme/widgets#51"] },
    ],
  })
  assert.deepEqual(deliveredLines(waits).slice(2), [
    "- tools/by-pull: acme/widgets#13 closed 2026-11-03T10:15Z by acme/widgets#60",
    "- tools/by-hand: acme/widgets#12 closed 2026-11-03T10:15Z. Merged pull requests that mention it: acme/widgets#52, acme/widgets#51",
  ])
  assert.equal(deliveredLines(waits, "tools/by-hand").length, 3, "a named task shows only its own")
  assert.deepEqual(deliveredLines(waits, "tools/open"), [])
  assert.deepEqual(deliveredLines(null), [])
})

test("what closed the issue this time is named, not what closed it before it was reopened", async () => {
  const reopened = closed({ linked: [pull(60, "2026-10-01T09:00:00Z")], mentions: [pull(61)] })
  assert.deepEqual((await onlyIssue("For #12.", reopened)).named_by, ["acme/widgets#61", "acme/widgets#60"])
  const commit = { abbreviatedOid: "abc1234", repository: { nameWithOwner: "acme/widgets" } }
  assert.deepEqual((await onlyIssue("For #12.", closed({ closer: { ...commit, associatedPullRequests: { nodes: [pull(60)] } } }))).closed_by, ["acme/widgets#60"])
  assert.deepEqual((await onlyIssue("For #12.", closed({ closer: commit }))).closed_by, ["acme/widgets@abc1234"])
  assert.equal(await onlyIssue("For #12.\n\n- 2026-11-04: Landed: abc1234.", closed({ closer: commit }), { updated: day("2026-11-04") }), undefined)
  assert.ok(await onlyIssue("For #12.", closed({ mentions: [pull(51, "2026-11-01T09:00:00Z")] }), { created: day("2026-11-03") }), "a card written between the merge and the close is still told")
  assert.ok(await onlyIssue("For #12.", closed({ mentions: [pull(51, "2026-11-03T10:16:00Z")] })), "an issue closed just before the merge")
})

test("a card leaves the list once a dated entry says each change shown has landed, and no other words do that", async () => {
  const issue = closed({ closer: pull(51) }), since = { updated: day("2026-11-05") }
  const log = (...entries) => `For #12.\n\n# Blocker\n\nThe seal needs #51.\n\n## Progress log\n\n${entries.map((entry) => `- ${entry}\n`).join("")}`
  for (const entry of ["2026-11-04: Landed: #51.", "2026-11-05: landed: acme/widgets#51 fits; still waiting for Marlow's reading.", "**2026-11-04:** Landed https://github.com/acme/widgets/pull/51, which ran the seal check.", "2026-11-03: Landed: #51. The wait for the seal check is over.", "2026-11-02: Landed: #51, in a time zone behind the close."]) assert.equal(await onlyIssue(log(entry), issue, since), undefined, entry)
  for (const entry of ["2026-11-05: still waiting for #51 to be evaluated.", "2026-11-05: Read #51: it looks right; wait for it to merge.", "2026-11-01: Landed: #51.", "2026-11-05: Landed: acme/pumps#51.", "2026-11-05: Landed: #512.", "Landed: #51."]) assert.ok(await onlyIssue(log(entry), issue, since), entry)
  assert.ok(await onlyIssue(log("2026-11-03: Landed: #51."), issue, { updated: Date.parse("2026-11-03T08:00:00Z") }), "nothing written before the close says what the close brought")
  assert.ok(await onlyIssue("Read #51, the fix for #12.\n\n**Next step:** Wait for #51 to merge.", issue, since))
  const two = closed({ mentions: [pull(49, "2026-10-01T09:00:00Z"), pull(51)] })
  assert.ok(await onlyIssue(log("2026-11-04: Landed: #51."), two, since))
  assert.equal(await onlyIssue(log("2026-11-04: Landed: #51 fits the seal. #49 is only a mention."), two, since), undefined)
  assert.equal(await onlyIssue(log("2026-11-04: Landed: #51.", "2026-11-05: Landed: #49."), two, since), undefined)
  const elsewhere = closed({ closer: pull(51, undefined, "acme/pumps") })
  assert.ok(await onlyIssue(log("2026-11-04: Landed: #51."), elsewhere, since), "a bare number is in the issue's own repository")
  assert.equal(await onlyIssue(log("2026-11-04: Landed: acme/pumps#51."), elsewhere, since), undefined)
  assert.match(DELIVERED_FIX, /one `note` that starts with `Landed:` and names each change/u)
})

test("a long card is read once, however many sentences it has", () => {
  const long = (lines) => card(`## Outcome\n\n${"Deliver #12 with a seal that holds.\n\n".repeat(lines)}\n## Notes\n\n${"The valve is in #40.\n\n".repeat(lines)}`)
  // The same amount of text each time: Windows counts processor time in ticks of about 16 ms, so one short card alone can cost nothing there.
  const cost = (lines, cards) => { const read = long(lines), from = process.cpuUsage(); for (let n = 0; n < cards; n += 1) waitedLinks(read); return process.cpuUsage(from).user }
  cost(100, 5)
  const phrase = (words) => { const from = process.cpuUsage(); waitedLinks(card(`Unlike ${"the seal and the valve ".repeat(words)}`)); return process.cpuUsage(from).user }
  assert.ok(phrase(2000) < 200_000, "one very long sentence doesn't hold up session start")
  assert.ok(cost(6400, 1) < cost(100, 64) * 10, "one long card costs about as much as 64 short ones with the same text, not 64 times as much")
})

test("a long list is cut to ten issues and three changes each, and counts cards once", () => {
  const landed = new Map([12, 13].map((number) => [`acme/widgets#${number}`, { closed: CLOSED_AT, closed_by: [5, 4, 3, 2, 1].map((n) => `acme/widgets#7${n}`) }]))
  const lines = deliveredLines(deliveredWaits(Array.from({ length: 6 }, (_, index) => card("For #12 and #13.", { card: `tools/t${index}` })), landed))
  assert.match(lines[1], /^Cards whose issue closed after they were written \(6\): /u)
  assert.equal(lines[2], "- tools/t0: acme/widgets#12 closed 2026-11-03T10:15Z by acme/widgets#75, acme/widgets#74, acme/widgets#73 and 2 older")
  assert.equal(lines.length, 13)
  assert.equal(lines.at(-1), "- and 2 more, listed as these are dealt with")
})

test("GitHub is asked once when nothing closed, once more about what did, and a hundred links at a time", async () => {
  const link = (number) => ({ owner: "acme", name: "widgets", number })
  const quiet = github({ 12: { state: "OPEN" } })
  assert.deepEqual(await landedIssues({ links: [link(12), link(12)], runner: quiet.runner }), { landed: new Map(), pending: [] })
  assert.equal(quiet.asked.length, 1)
  assert.equal(quiet.asked[0].match(/issueOrPullRequest/gu).length, 1)
  const busy = github(Object.fromEntries(Array.from({ length: 101 }, (_, index) => [index + 1, closed({ closer: pull(60) })])))
  const { landed } = await landedIssues({ links: Array.from({ length: 101 }, (_, index) => link(index + 1)), runner: busy.runner })
  assert.equal(landed.size, 101)
  assert.equal(busy.asked.length, 4)
  assert.ok(busy.asked.every((query) => query.length < 30_000), "Windows allows about 32,000 characters")
})

test("an answer that doesn't come is said, and one odd answer doesn't cost the others", async () => {
  const links = [12, 13].map((number) => ({ owner: "acme", name: "widgets", number }))
  const none = await landedIssues({ links, runner: async () => ({ code: null, stdout: "", stderr: "", timedOut: true }) })
  assert.equal(none.landed.size, 0)
  assert.match(none.pending[0], /GitHub didn't answer/u)
  const limited = await landedIssues({ links, runner: async () => ({ code: 1, stdout: JSON.stringify({ data: { l0: null }, errors: [{ type: "RESOURCE_LIMITS_EXCEEDED" }] }) }) })
  assert.equal(limited.pending.length, 1)
  const issues = { 12: closed({ closer: pull(60) }), 13: { ...closed(), closing: null, linked: { nodes: [null] }, mentions: { nodes: null } } }
  const odd = await landedIssues({ links, runner: github(issues).runner })
  assert.deepEqual([...odd.landed.values()], [{ closed: CLOSED_AT, closed_by: ["acme/widgets#60"] }, { closed: CLOSED_AT, named_by: [] }])
  const gone = github(issues)
  const vanished = await landedIssues({ links, runner: async (args) => gone.asked.length === 0 ? gone.runner(args) : github({}).runner(args) })
  assert.deepEqual(vanished, { landed: new Map(), pending: [] })
})

test("a synthetic handoff: the first worker's session start says what the second delivered, until the card says it was read", async () => {
  const root = await mkTempRoot("desk-delivered-")
  const write = (slug, body, updated = "2026-11-02", more = "", dir = "tools") => {
    fs.mkdirSync(path.join(root, dir, slug), { recursive: true })
    fs.writeFileSync(path.join(root, dir, slug, "task.md"), `---\nschema_version: 1\ntitle: ${slug}\nstatus: blocked\ncreated: 2026-11-01T00:00:00Z\nupdated: '${updated}T00:00:00Z'\ntrack: tools\n${more}repos:\n  - name: acme/widgets\n    mode: remote\n---\n\n${body}\n`)
  }
  const wait = "**Next step:** Run the seal check once it's cleared.\n\nThe label also needs Marlow's reading."
  const { runner } = github({ 12: closed({ mentions: [pull(51)] }), 14: closed() })
  const ok = async () => ({ code: 0, stdout: "gh version 2.80.0", stderr: "" })
  const boot = (more = {}) => bootOnce({
    env: osEnv({ DESK: root }), cwd: root, homeDir: root, gh: ok, jq: ok, ghAuth: async (args) => args[0] === "api" ? runner(args) : ok(),
    migrationsFn: async () => [], prFn: async () => ({ prs: [], pending: [] }), syncFn: async () => ({ state: "synced" }), staleDeskFn: async () => null, ...more,
  })
  const calls = []
  write("quiet", "Tidy up.")
  assert.equal((await boot({ landedFn: async () => calls.push(1) })).delivered_waits, null)
  assert.deepEqual(calls, [], "no card names an issue, so GitHub isn't asked")

  write("no-delivery", `For #14.\n\n${wait}`)
  write("fit-seal", `For #12.\n\n${wait}`)
  const first = await boot()
  assert.deepEqual(first.delivered_waits.issues, [{ card: "tools/fit-seal", issue: "acme/widgets#12", closed: "2026-11-03T10:15Z", named_by: ["acme/widgets#51"] }])
  assert.match(formatBootText(first), /were written \(1\): [^\n]+\n- tools\/fit-seal: acme\/widgets#12 closed/u)
  assert.doesNotMatch(formatBootText(await boot({ taskQuery: "no-delivery" })), /were written/u)
  assert.match(formatBootText(await boot({ taskQuery: "fit-seal" })), /- tools\/fit-seal: acme\/widgets#12 closed/u)
  write("fit-valve", `For #12.\n\n${wait}`, "2026-11-02", "", "desks/sam/tools")
  assert.match(formatBootText(await boot({ taskQuery: "fit-valve" })), /were written \(1\): [^\n]+\n- desks\/sam\/tools\/fit-valve: acme\/widgets#12 closed/u, "a card in a person's desk is found by its whole path")
  removeTreeSync(path.join(root, "desks/sam/tools/fit-valve"))

  const read = async () => { write("fit-seal", "For #12.\n\n**Next step:** Get Marlow's reading for the label.\n\n## Progress log\n\n- 2026-11-04: Landed: acme/widgets#51 ran the seal check.", "2026-11-04"); return { state: "synced" } }
  assert.equal((await boot({ syncFn: read })).delivered_waits, null, "the card as it is after the sync is what counts")

  let asked = []
  const landedFn = async ({ links }) => { asked = links.map(({ number }) => number); return { landed: new Map(), pending: ["late"] } }
  write("paused-by-url", "Fit it.", "2026-11-02", "pause_reason:\n  blocker:\n    url: https://github.com/acme/widgets/issues/21\n")
  write("paused-in-words", "Fit it.", "2026-11-02", "pause_reason:\n  operator_words: Pause this until acme/widgets#23 ships.\n")
  write("paused-by-id", "Fit it.", "2026-11-02", "pause_reason:\n  blocker:\n    id: acme/widgets#22\n", "desks/sam/tools")
  assert.ok((await boot({ landedFn })).pending.includes("late"))
  assert.deepEqual(asked.sort(), [12, 14, 21, 22, 23])
  const broken = await boot({ landedFn: async () => { throw new Error("gh gone") } })
  assert.ok(broken.degraded.includes("delivered_waits: gh gone"))
  const hung = await boot({ now: (() => { let at = 0; return () => (at += 10_000) })(), landedFn: () => new Promise(() => {}) })
  assert.ok(hung.pending.some((line) => line.includes("GitHub was slow to answer")))
})

test("a slow GitHub adds only a short wait to session start", () => {
  assert.equal(landedLastWait(1000), 5500)
  assert.equal(landedLastWait(6900), 0)
  assert.equal(landedLastWait(7000), 4000)
})

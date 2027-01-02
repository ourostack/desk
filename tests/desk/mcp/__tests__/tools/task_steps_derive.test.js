// A step's in review, merged and delivered states come from its PR (or its delegated card), and a card with steps closes on its steps: any that isn't settled is a gap the card and the answer name.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { promises as fs } from "node:fs"
import { desk_ready } from "../../../../../plugins/desk/mcp/src/tools/ready.js"
import { task_create, task_update, task_archive } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { deriveSteps } from "../../../../../plugins/desk/mcp/src/desk/step-delivery.js"
import { readSteps } from "../../../../../plugins/desk/mcp/src/desk/steps.js"
import { clean, gapped, mkTempDeskRoot, readFront } from "./_helpers.js"

const REPOS = [{ name: "widgets" }]
const POLICY = { schema_version: 1, rules: [{ paths: ["src/**"], delivered_at: { kind: "github_label", name: "released" } }] }
const url = (number) => `https://github.com/o/widgets/pull/${number}`

// A fake GitHub keyed by pull request number: `{ merged, state, labels }`; a number it does not know answers 404; `down` makes every request fail; `policy: null` simulates a repo with no `.desk/delivery.json`.
function github(prs, { down = false, policy = POLICY } = {}) {
  const calls = []
  const answer = (status, body) => ({ status, text: async () => (typeof body === "string" ? body : JSON.stringify(body)) })
  const fetchFn = async (address) => {
    calls.push(address)
    if (down) throw new Error("offline")
    if (address.includes("/contents/")) return policy === null ? answer(404, "") : answer(200, policy)
    if (address.includes("/files?")) return answer(200, [{ filename: "src/a.js" }])
    if (address.endsWith("/repos/o/widgets")) return answer(200, {})
    const number = Number(/\/pulls\/(\d+)/u.exec(address)[1])
    const pr = prs[number]
    return pr === undefined ? answer(404, "") : answer(200, { state: pr.state ?? (pr.merged ? "closed" : "open"), merged_at: pr.merged ? "2026-10-06T00:00:00Z" : null, labels: (pr.labels ?? []).map((name) => ({ name })) })
  }
  return { fetchFn, calls }
}

async function newCard(rowsText, extra = {}, slug = "chain") {
  const root = await mkTempDeskRoot()
  const body = `## Outcome\n\nShip it.\n\n## Steps\n\n| Step | Depends on | Repo | State | Evidence |\n|---|---|---|---|---|\n${rowsText}\n\n## Progress log\n\n- 2026-10-01: began\n`
  await task_create({ deskRoot: root, input: { track: "t", slug, title: "T", body, repos: REPOS, ...extra } })
  return { root, file: path.join(root, "t", slug, "task.md") }
}
const update = (root, input, fake, slug = "chain") => task_update({ deskRoot: root, input: { track: "t", slug, ...input }, fetchFn: fake?.fetchFn })
const rows = async (file) => Object.fromEntries(readSteps((await fs.readFile(file, "utf8")).replace(/^---[\s\S]*?\n---\n/u, "")).rows.map((row) => [row.id, row.state]))
const note = { note: "checked" }

test("a step's state follows its PR: open is in review, merged but unlabeled is merged, labeled is delivered", async () => {
  const { root, file } = await newCard(`| a | — | widgets | pending | ${url(1)} |\n| b | — | widgets | in progress | ${url(2)} |\n| c | — | widgets | merged | ${url(3)} |\n| d | — | widgets | pending | — |`)
  const fake = github({ 1: {}, 2: { merged: true }, 3: { merged: true, labels: ["released"] } })
  const result = await update(root, note, fake)
  assert.deepEqual(await rows(file), { a: "in review", b: "merged", c: "delivered", d: "pending" })
  assert.deepEqual(result.steps_refreshed, ["a: pending -> in review", "b: in progress -> merged", "c: merged -> delivered"])
  assert.equal(result.steps_notes, undefined)
  assert.match(await fs.readFile(file, "utf8"), /- \d{4}-\d\d-\d\d: checked/u, "the note and the refreshed cells are one write")
})

test("a delivered comment edit stays delivered on write and close, even on an open PR", async () => {
  const { root, file } = await newCard("| edit | — | widgets | in review | — |")
  const fake = github({ 12: {} })
  const evidence = `${url(12)}#issuecomment-345`
  const result = await update(root, { step: { id: "edit", state: "delivered", evidence } }, fake)
  assert.equal(result.step.state, "delivered")
  assert.equal(result.step.evidence, evidence)
  assert.deepEqual(await rows(file), { edit: "delivered" })
  clean(await update(root, { status: "done", evidence: { kind: "steps" } }, fake))
  assert.deepEqual(fake.calls, [])
})

test("a review or discussion does not advance a step, and only the PR being delivered counts", async () => {
  const { root, file } = await newCard([
    `| discuss | — | widgets | in progress | [thread](${url(12)}/files?diff=split&amp;w=1#discussion_r345) |`,
    `| review | — | widgets | pending | ${url(12)}?w=1#pullrequestreview-456 |`,
    `| ship | — | widgets | pending | ${url(23)}/commits and ${url(34)}#issuecomment-567 |`,
  ].join("\n"))
  const fake = github({ 12: { merged: true, labels: ["released"] }, 23: { merged: true }, 34: {} })
  await update(root, note, fake)
  assert.deepEqual(await rows(file), { discuss: "in progress", review: "pending", ship: "merged" })
})

test("a step put back in the call that sends a finished card back stays back, though its merged PR reads as delivered", async () => {
  const delivered = github({ 1: { merged: true, labels: ["released"] }, 2: { merged: true, labels: ["released"] } })
  const { root, file } = await newCard(`| a | — | widgets | delivered | ${url(1)} |\n| b | — | widgets | delivered | ${url(2)} |`)
  await update(root, { status: "done", evidence: url(1) }, delivered)
  const result = await update(root, { status: "processing", return_reason: "agent_error", step: { id: "a", state: "in progress" } }, delivered)
  assert.deepEqual(await rows(file), { a: "in progress", b: "delivered" })
  assert.match(result.steps_notes.join(), new RegExp(url(1), "u"), "the answer keeps the link")
  await update(root, note, delivered)
  assert.deepEqual(await rows(file), { a: "in progress", b: "delivered" })
})

test("a delivered step makes its dependent ready, and the answer says so", async () => {
  const { root } = await newCard(`| a | — | widgets | in review | ${url(1)} |\n| b | a | widgets | pending | — |`)
  const result = await update(root, note, github({ 1: { merged: true, labels: ["released"] } }))
  assert.equal(result.step_note, "now ready: b")
  const again = await update(root, note, github({ 1: { merged: true, labels: ["released"] } }))
  assert.equal(again.step_note, undefined)
  assert.equal(again.steps_refreshed, undefined)
  assert.deepEqual(again.next_step_gaps, { ready: ["b"] })
})

test("task_update names only ready steps missing from the saved next step, without rewriting it", async () => {
  const { root, file } = await newCard([
    "| build | — | widgets | pending | — |",
    "| build-docs | — | widgets | pending | — |",
    "| smoke-test | — | widgets | pending | — |",
    "| lint | — | widgets | pending | — |",
    "| preview | — | widgets | pending | — |",
    "| publish | build | widgets | pending | — |",
    "| review | — | widgets | blocked | needs feedback |",
  ].join("\n"))
  const next_step = "Run `build-docs`, then wait."
  const answer = await update(root, { next_step })
  assert.equal(answer.status, "updated")
  assert.equal(answer.next_step, next_step)
  assert.deepEqual(answer.next_step_gaps, { ready: ["build", "smoke-test", "lint", "preview"] })
  assert.ok((await readFront(file)).content.includes(`**Next step:** ${next_step}\n`))
  const unchanged = await update(root, { note: "Discussed build and smoke-test." })
  assert.deepEqual(unchanged.next_step_gaps, answer.next_step_gaps)
  assert.equal(unchanged.next_step, next_step)
  assert.ok(unchanged.next_step_note)
  const all = await update(root, { next_step: "Build, `build-docs`, smoke-test, lint and preview." })
  assert.ok(!Object.hasOwn(all, "next_step_gaps"))
})

test("only merged dependencies still awaiting delivery are called out, separately from ready steps", async () => {
  const { root, file } = await newCard([
    `| api | — | widgets | in review | ${url(1)} |`,
    "| docs | — | widgets | delivered | shipped |",
    "| legacy | — | widgets | dropped | obsolete |",
    "| client | api, docs, legacy | widgets | pending | — |",
    "| checks | — | widgets | pending | — |",
    "| release | api, checks | widgets | pending | — |",
    "| paused | api | widgets | blocked | needs feedback |",
  ].join("\n"))
  const merged = github({ 1: { merged: true } })
  const answer = await update(root, { next_step: "Wait." }, merged)
  assert.deepEqual(answer.steps_refreshed, ["api: in review -> merged"])
  assert.deepEqual(answer.next_step_gaps, { ready: ["checks"], waiting_for_delivery: [{ step: "client", merged: ["api"] }] })
  assert.equal((await rows(file)).api, "merged")
  assert.deepEqual((await desk_ready({ deskRoot: root })).ready[0].ready_steps, ["checks"])
  const waiting = await update(root, { next_step: "Run checks." }, merged)
  assert.deepEqual(waiting.next_step_gaps, { waiting_for_delivery: [{ step: "client", merged: ["api"] }] })
  const covered = await update(root, { next_step: "Run checks and verify delivery before client." }, merged)
  assert.ok(!Object.hasOwn(covered, "next_step_gaps"))
  const delivered = await update(root, { next_step: "Run checks." }, github({ 1: { merged: true, labels: ["released"] } }))
  assert.equal(delivered.step_note, "now ready: client")
  assert.deepEqual(delivered.next_step_gaps, { ready: ["client"] })
})

test("a missing delegated card cannot confirm delivery for the next-step advice", async () => {
  const { root, file } = await newCard([
    "| api | — | widgets | delivered | task:t/missing |",
    "| client | api | widgets | pending | — |",
    "| docs | — | widgets | merged | awaiting release |",
    "| publish | api, docs | widgets | pending | — |",
    "| lint | — | widgets | pending | — |",
  ].join("\n"))
  const result = await update(root, { next_step: "Wait.", step: { id: "preview", repo: "widgets", depends_on: ["api"] } })
  assert.match(result.steps_notes[0], /t\/missing was not found/u)
  assert.equal(result.step_note, undefined)
  assert.deepEqual(result.next_step_gaps, { ready: ["lint"] })
  assert.equal((await rows(file)).api, "delivered")
  assert.deepEqual((await desk_ready({ deskRoot: root })).ready[0].ready_steps, ["client", "lint", "preview"])
  await task_create({ deskRoot: root, input: { track: "t", slug: "missing", title: "API", status: "done" } })
  const found = await update(root, note)
  assert.deepEqual(found.next_step_gaps, { ready: ["client", "lint", "preview"], waiting_for_delivery: [{ step: "publish", merged: ["docs"] }] })
})

test("both ready notices require the delegated references on the final card to have been checked", async () => {
  const { root, file } = await newCard([
    `| package | — | widgets | in review | ${url(1)} |`,
    "| api | — | widgets | delivered | task:t/original |",
    "| client | api, package | widgets | pending | — |",
    "| lint | package | widgets | pending | — |",
  ].join("\n"))
  await task_create({ deskRoot: root, input: { track: "t", slug: "original", title: "API", status: "done" } })
  const fake = github({ 1: { merged: true, labels: ["released"] } })
  const fetchFn = async (address, options) => {
    if (fake.calls.length === 0) {
      const card = await fs.readFile(file, "utf8")
      await fs.writeFile(file, card.replace("task:t/original |", [
        "task:t/replacement |",
        "| docs | — | widgets | delivered | task:t/new |",
        "| publish | docs, package | widgets | pending | — |",
      ].join("\n")))
    }
    return fake.fetchFn(address, options)
  }
  const result = await update(root, { next_step: "Wait." }, { fetchFn })
  assert.deepEqual(result.next_step_gaps, { ready: ["lint"] })
  assert.equal(result.step_note, "now ready: lint")
  assert.deepEqual((await desk_ready({ deskRoot: root })).ready[0].ready_steps, ["publish", "client", "lint"])
  for (const slug of ["replacement", "new"]) {
    await task_create({ deskRoot: root, input: { track: "t", slug, title: slug, status: "done" } })
  }
  assert.deepEqual((await update(root, note)).next_step_gaps, { ready: ["publish", "client", "lint"] })
})

test("link destinations and hidden titles do not name a step, but labels and following text can", async () => {
  const { root } = await newCard("| build | — | widgets | pending | — |\n| test | — | widgets | pending | — |")
  for (const next_step of ["Check [test](../build/42).", "Check [test](https://example.org/build/42).", "Run test. See https://example.org/build/42.", 'Check [details](./42 "build") and test.']) {
    assert.deepEqual((await update(root, { next_step })).next_step_gaps, { ready: ["build"] })
  }
  const covered = await update(root, { next_step: 'Check [test](../build/42 "details") and [build](/test/42).' })
  assert.ok(!Object.hasOwn(covered, "next_step_gaps"))
})

test("a delivery contradicted by a closed PR cannot make dependent steps sound ready or waiting only for a merge to ship", async () => {
  const { root, file } = await newCard([
    `| api | — | widgets | in review | ${url(1)} |`,
    "| docs | — | widgets | merged | awaiting release |",
    "| client | api | widgets | pending | — |",
    "| publish | api, docs | widgets | pending | — |",
    "| lint | — | widgets | pending | — |",
    "| preview | docs | widgets | pending | — |",
  ].join("\n"))
  const result = await update(root, { step: { id: "api", state: "delivered" }, next_step: "Wait." }, github({ 1: { state: "closed" } }))
  assert.equal(result.status, "updated")
  assert.match(result.steps_notes.join(), /PR closed without merge/u)
  assert.equal((await rows(file)).api, "delivered")
  assert.deepEqual(result.next_step_gaps, { ready: ["lint"], waiting_for_delivery: [{ step: "preview", merged: ["docs"] }] })
  assert.equal(result.step_note, undefined)
})

test("a contradiction about an old PR does not suppress advice for replacement evidence", async () => {
  const { root, file } = await newCard(`| api | — | widgets | delivered | ${url(1)} |\n| client | api | widgets | pending | — |`)
  const fake = github({ 1: { state: "closed" } })
  const fetchFn = async (address, options) => {
    if (fake.calls.length === 0) await fs.writeFile(file, (await fs.readFile(file, "utf8")).replace(url(1), "delivered by hand"))
    return fake.fetchFn(address, options)
  }
  const result = await update(root, { step: { id: "api", state: "delivered" } }, { fetchFn })
  assert.match(result.steps_notes.join(), /PR closed without merge/u)
  assert.match((await readFront(file)).content, /delivered by hand/u)
  assert.deepEqual(result.next_step_gaps, { ready: ["client"] })
})

test("a PR closed without merge leaves the declared state and says so", async () => {
  const { root, file } = await newCard(`| a | — | widgets | in progress | ${url(1)} |`)
  const result = await update(root, note, github({ 1: { state: "closed" } }))
  assert.deepEqual(await rows(file), { a: "in progress" })
  assert.deepEqual(result.steps_notes, [`step a: PR closed without merge (o/widgets#1)`])
})

test("an answer GitHub cannot give leaves the cell and says it was not verified; a PR it does not know says so too", async () => {
  const { root, file } = await newCard(`| a | — | widgets | in review | ${url(1)} |\n| b | — | widgets | in progress | ${url(9)} |`)
  const down = await update(root, note, github({}, { down: true }))
  assert.deepEqual(await rows(file), { a: "in review", b: "in progress" })
  assert.equal(down.steps_notes.length, 2)
  assert.match(down.steps_notes[0], /^step a: not verified \(.*unreachable.*\), so its state is left as in review$/u)
  const unknown = await update(root, note, github({ 1: {} }))
  assert.deepEqual(unknown.steps_notes, ["step b: GitHub does not know o/widgets#9, so its state is left as it is"])
})

test("a delegated step follows its card: done is delivered, blocked is blocked, anything else is in progress, an archived card counts, a missing one is noted", async () => {
  const { root, file } = await newCard(["done", "stuck", "going", "gone", "ghost"].map((name) => `| ${name} | — | widgets | pending | task:t/${name === "done" ? "card-done" : name === "stuck" ? "card-stuck" : name === "going" ? "card-going" : name === "gone" ? "card-gone" : "card-none"} |`).join("\n"))
  for (const [slug, status] of [["card-done", "done"], ["card-stuck", "blocked"], ["card-going", "drafting"], ["card-gone", "done"]]) {
    await task_create({ deskRoot: root, input: { track: "t", slug, title: slug, status } })
  }
  await task_archive({ deskRoot: root, input: { track: "t", slug: "card-gone" } })
  const result = await update(root, note)
  assert.deepEqual(await rows(file), { done: "delivered", stuck: "blocked", going: "in progress", gone: "delivered", ghost: "pending" })
  assert.deepEqual(result.steps_notes, ["step ghost: the card t/card-none was not found, so its state is left as it is"])
  assert.match((await fs.readFile(file, "utf8")), /\| stuck \| — \| widgets \| blocked \| task:t\/card-stuck \|/u)
  // A delegated card moving on moves the step after it, including back out of blocked.
  await update(root, { track: "t", slug: "card-stuck", frontmatter: { status: "processing" } }, undefined, "card-stuck")
  await update(root, note)
  assert.equal((await rows(file)).stuck, "in progress")
})

test("a readable delegated card with no status stays in progress rather than proving delivery", async () => {
  const { root, file } = await newCard("| a | — | widgets | pending | task:t/card-legacy |")
  await task_create({ deskRoot: root, input: { track: "t", slug: "card-legacy", title: "Legacy" } })
  const delegated = path.join(root, "t", "card-legacy", "task.md")
  await fs.writeFile(delegated, (await fs.readFile(delegated, "utf8")).replace(/^status: drafting\n/mu, ""))
  const result = await update(root, note)
  assert.deepEqual(await rows(file), { a: "in progress" })
  assert.deepEqual(result.steps_refreshed, ["a: pending -> in progress"])
  assert.equal(result.steps_notes, undefined)
})

test("dropped steps and blocked steps that point at a PR are left alone", async () => {
  const { root, file } = await newCard(`| a | — | widgets | dropped | no longer needed (was: ${url(1)}) |\n| b | — | widgets | blocked | waits on infra (was: ${url(2)}) |\n| c | — | widgets | dropped | task:t/anything |`)
  const fake = github({ 1: { merged: true, labels: ["released"] }, 2: { merged: true, labels: ["released"] } })
  await update(root, note, fake)
  assert.deepEqual(await rows(file), { a: "dropped", b: "blocked", c: "dropped" })
  assert.equal(fake.calls.length, 0)
})

test("a step given with its PR in the same call is derived in that call's write, and one PR on two steps is asked about once", async () => {
  const { root, file } = await newCard(`| b | — | widgets | pending | ${url(1)} |`)
  const fake = github({ 1: {}, 2: {} })
  const result = await update(root, { step: { id: "a", depends_on: [], repo: "widgets", evidence: url(2) } }, fake)
  assert.deepEqual(await rows(file), { b: "in review", a: "in review" })
  assert.deepEqual(result.steps_refreshed, ["b: pending -> in review", "a: pending -> in review"])
  const twice = await newCard(`| a | — | widgets | pending | ${url(1)} |\n| b | — | widgets | pending | ${url(1)} |`, {}, "twice")
  const other = github({ 1: {} })
  await update(twice.root, note, other, "twice")
  assert.equal(other.calls.filter((address) => address.endsWith("/pulls/1")).length, 1)
})

test("a card with no steps, an unreadable table, and a call under the test runner make no network call", async () => {
  const plain = await mkTempDeskRoot()
  await task_create({ deskRoot: plain, input: { track: "t", slug: "plain", title: "P", body: "## Outcome\n\nx\n" } })
  const fake = github({})
  const noTable = await update(plain, note, fake, "plain")
  assert.equal(noTable.steps_refreshed, undefined)
  assert.ok(!Object.hasOwn(noTable, "next_step_gaps"))
  const broken = await newCard(`| a | nobody | widgets | pending | ${url(1)} |`, {}, "broken")
  const unreadable = await update(broken.root, note, fake, "broken")
  assert.equal(unreadable.status, "updated")
  assert.match(unreadable.next_step_gaps?.unreadable ?? "", /nobody/u)
  assert.equal(unreadable.next_step_gaps.ready, undefined)
  assert.equal(fake.calls.length, 0)
  const { root, file } = await newCard(`| a | — | widgets | pending | ${url(1)} |`, {}, "runner")
  const result = await update(root, note, undefined, "runner")
  assert.equal(result.steps_notes, undefined)
  assert.deepEqual(await rows(file), { a: "pending" })
})

const DONE = { frontmatter: { status: "done" } }

const closeOnSteps = (root, ghApi) => task_update({ deskRoot: root, input: { track: "t", slug: "chain", ...DONE, evidence: { kind: "steps" } }, ghApi })
const pull = "/repos/o/widgets/pulls/1"
const policy = "/repos/o/widgets/contents/.desk/delivery.json"
const files = `${pull}/files?per_page=100&page=1`
const page2 = `${pull}/files?per_page=100&page=2`

for (const [name, target, truncated] of [["PR", pull, '{"labels":'], ["second page of files", page2, '[{"filename":']]) {
  test(`task_update closes on steps after rereading only a cut-off ${name}`, async () => {
    const { root, file } = await newCard(`| ship | — | widgets | in review | ${url(1)} |`)
    const replies = {
      [pull]: JSON.stringify({ merged_at: "2026-10-06T00:00:00Z", changed_files: 101, labels: [{ name: "released" }] }),
      [policy]: JSON.stringify(POLICY),
      [files]: JSON.stringify(Array.from({ length: 100 }, (_, i) => ({ filename: `tests/${i}.js` }))),
      [page2]: '[{"filename":"src/a.js"}]',
    }
    const calls = []
    const result = await closeOnSteps(root, async (route) => {
      const first = !calls.includes(route)
      calls.push(route)
      return { status: 200, body: route === target && first ? truncated : replies[route] }
    })
    assert.deepEqual(calls, target === pull ? [pull, pull, policy, files, page2] : [pull, policy, files, page2, page2])
    assert.deepEqual(result.steps_refreshed, ["ship: in review -> delivered"])
    assert.equal((await readFront(file)).data.status, "done")
    assert.deepEqual(await rows(file), { ship: "delivered" })
  })
}

test("two unreadable GitHub bodies leave the step's state alone, and the gap reports only the last body's size", async () => {
  for (const [target, body, size] of [
    [pull, "", "0 bytes"],
    [files, undefined, "0 bytes"],
    [files, "private-π", "10 bytes"],
    [pull, '{"labels":[],"merged_at":true}', "30 bytes"],
    [files, "{}", "2 bytes"],
    [files, "[", "1 byte"],
    [files, '[{"filename":""}]', "17 bytes"],
  ]) {
    const { root, file } = await newCard(`| ship | — | widgets | in review | ${url(1)} |`)
    let reads = 0
    const result = await closeOnSteps(root, async (route) => {
      if (route === target) return { status: 200, body: ++reads === 1 ? "private-cut-off" : body }
      return { status: 200, body: route === policy ? JSON.stringify(POLICY) : '{"merged_at":"2026-10-06T00:00:00Z","labels":[]}' }
    })
    gapped(result, /ship is in review \(not verified: .*o\/widgets#1.*unreadable.*body/iu)
    gapped(result, new RegExp(`\\b${size}\\b`, "u"))
    assert.doesNotMatch(JSON.stringify(result), /private|HTTP 200/u)
    assert.equal(reads, 2)
    assert.deepEqual(await rows(file), { ship: "in review" })
  }
})

test("a card with steps is checked on its steps whatever evidence it is given, and the gap names each one not delivered or dropped", async () => {
  const text = `| a | — | widgets | in progress | ${url(1)} |\n| b | — | widgets | pending | — |\n| c | — | widgets | blocked | waits on infra |\n| d | — | widgets | pending | ${url(4)} |\n| e | — | widgets | dropped | not needed |`
  const fake = github({ 1: { merged: true }, 4: { state: "closed" } })
  for (const [evidence, recorded] of [
    [{ kind: "steps" }, { kind: "steps", ref: "1 of 5 steps settled" }],
    [undefined, { kind: "steps", ref: "1 of 5 steps settled" }],
    [{ kind: "pr", ref: url(1) }, { kind: "steps", ref: "1 of 5 steps settled", also: url(1) }],
  ]) {
    const { root, file } = await newCard(text)
    const result = await update(root, { ...DONE, ...(evidence === undefined ? {} : { evidence }) }, fake)
    assert.equal(result.done_gaps.length, 1)
    gapped(result, /^4 steps aren't delivered or dropped\. /u)
    gapped(result, /a is merged \(o\/widgets#1 is merged but not delivered: it must carry the `released` label\)/u)
    gapped(result, /b is pending/u)
    gapped(result, /c is blocked \(waits on infra\)/u)
    gapped(result, /d is pending \(PR closed without merge \(o\/widgets#4\)\)/u)
    gapped(result, /`evidence: \{"kind":"steps"\}`\.$/u)
    assert.doesNotMatch(result.done_gaps[0], /e is/u)
    const { data } = await readFront(file)
    assert.equal(data.status, "done")
    assert.equal(data.evidence_gaps.length, 1)
    const { recorded_at: at, ...saved } = data.evidence
    assert.equal(at, data.updated)
    assert.equal(saved.kind, recorded.kind)
    assert.ok(saved.ref.startsWith(recorded.ref), saved.ref)
    assert.equal(saved.also, recorded.also)
  }
})

test("when every step is delivered or dropped the card closes on its steps, with the refreshed cells in the same write", async () => {
  const { root, file } = await newCard(`| a | — | widgets | in review | ${url(1)} |\n| b | — | widgets | dropped | not needed |`)
  const result = await update(root, { ...DONE, evidence: { kind: "steps" } }, github({ 1: { merged: true, labels: ["released"] } }))
  const front = (await readFront(file)).data
  assert.equal(front.status, "done")
  assert.equal(front.evidence.kind, "steps")
  assert.equal(front.evidence.ref, "all 2 steps settled: 1 delivered, 1 dropped")
  assert.deepEqual(await rows(file), { a: "delivered", b: "dropped" })
  assert.deepEqual(result.steps_refreshed, ["a: in review -> delivered"])
})

test("offline, a step already delivered still counts and the answer says it was not verified", async () => {
  const { root, file } = await newCard(`| a | — | widgets | delivered | ${url(1)} |`)
  const result = await update(root, { ...DONE, evidence: { kind: "steps" } }, github({}, { down: true }))
  assert.equal(((await readFront(file)).data).status, "done")
  assert.match(result.steps_notes[0], /^step a: not verified/u)
})

test("a previously delivered step is a gap on two unreadable PRs or incomplete file lists", async () => {
  for (const target of [pull, files]) {
    const { root, file } = await newCard(`| ship | — | widgets | delivered | ${url(1)} |`)
    let reads = 0
    gapped(await closeOnSteps(root, async (route) => {
      if (route === target) {
        reads += 1
        return { status: 200, body: route === pull ? "{" : "[]" }
      }
      return { status: 200, body: route === policy ? JSON.stringify(POLICY) : '{"merged_at":"2026-10-06T00:00:00Z","changed_files":1,"labels":[]}' }
    }), /ship is delivered \(not verified: .*o\/widgets#1.*unreadable/iu)
    assert.equal(reads, 2)
    assert.deepEqual(await rows(file), { ship: "delivered" })
  }
})

test("kind steps is a gap on a card with no steps table or an empty one, and other evidence fills it", async () => {
  const plain = await mkTempDeskRoot()
  await task_create({ deskRoot: plain, input: { track: "t", slug: "plain", title: "P", body: "## Outcome\n\nx\n" } })
  gapped(await update(plain, { ...DONE, evidence: { kind: "steps" } }, undefined, "plain"), /the card has no steps to count as evidence/u)
  clean(await update(plain, { ...DONE, evidence: { kind: "non_code", screenshot: "https://example.invalid/shot.png", ref: "https://example.com/proof" } }, undefined, "plain"))
  const empty = await newCard("", { repos: [] }, "empty")
  gapped(await update(empty.root, { ...DONE, evidence: { kind: "steps" } }, undefined, "empty"), /the card has no steps to count as evidence/u)
  clean(await update(empty.root, { ...DONE, evidence: { kind: "non_code", screenshot: "https://example.invalid/shot.png", ref: "https://example.com/proof" } }, undefined, "empty"))
  assert.equal((await readFront(empty.file)).data.status, "done")
})

test("a Steps heading over a table Desk cannot read is a gap, through task_update and task_archive", async () => {
  const proof = { kind: "non_code", screenshot: "https://example.invalid/shot.png", ref: "https://example.com/proof" }
  const why = /Desk can't read the `## Steps` table, because step "a" depends on "nobody", which is not a step/u
  const table = "| a | nobody | — | pending | — |"
  for (const evidence of [proof, { kind: "steps" }]) {
    const { root, file } = await newCard(table, { repos: [] }, "broken")
    gapped(await update(root, { ...DONE, evidence }, undefined, "broken"), why)
    assert.equal((await readFront(file)).data.status, "done")
  }
  const { root } = await newCard(table, { repos: [] }, "broken")
  gapped(await task_archive({ deskRoot: root, input: { track: "t", slug: "broken", evidence: proof } }), why)
})

test("task_archive closes a card with steps the same way: any not delivered or dropped is a gap on the archived card", async () => {
  const run = async (fake) => {
    const { root } = await newCard(`| a | — | widgets | in review | ${url(1)} |`)
    const result = await task_archive({ deskRoot: root, input: { track: "t", slug: "chain", evidence: { kind: "steps" } }, fetchFn: fake.fetchFn })
    return { result, data: (await readFront(path.join(root, "t", "_archive", "chain", "task.md"))).data }
  }
  const open = await run(github({ 1: {} }))
  gapped(open.result, /a is in review \(o\/widgets#1 is open\)/u)
  assert.match(open.result.done_gaps_note, /"unarchive":true/u)
  assert.deepEqual(open.data.evidence_gaps, ["1 step isn't delivered or dropped"])
  const released = await run(github({ 1: { merged: true, labels: ["released"] } }))
  clean(released.result)
  assert.deepEqual([released.data.status, released.data.evidence.kind, released.data.evidence_gaps], ["done", "steps", undefined])
})

test("cancelling a card with steps needs no steps evidence", async () => {
  const { root, file } = await newCard(`| a | — | widgets | pending | — |`)
  const result = await update(root, { frontmatter: { status: "cancelled" } })
  assert.ok(!Object.hasOwn(result, "next_step_gaps"))
  assert.equal(((await readFront(file)).data).status, "cancelled")
})

test("a delegated step Desk derived as blocked keeps its card reference when it is dropped, and a card Desk cannot read counts as not found", async () => {
  const { root, file } = await newCard("| a | — | widgets | pending | task:t/card-stuck |\n| b | — | widgets | pending | task:t/card-bad |")
  await task_create({ deskRoot: root, input: { track: "t", slug: "card-stuck", title: "S", status: "blocked" } })
  await task_create({ deskRoot: root, input: { track: "t", slug: "card-bad", title: "B" } })
  await fs.writeFile(path.join(root, "t", "card-bad", "task.md"), "---\nstatus: [unclosed\n---\n")
  const result = await update(root, note)
  assert.deepEqual(await rows(file), { a: "blocked", b: "pending" })
  assert.deepEqual(result.steps_notes, ["step b: the card t/card-bad was not found, so its state is left as it is"])
  await update(root, { step: { id: "a", state: "dropped", reason: "no longer needed", expect: "blocked" } })
  assert.match(await fs.readFile(file, "utf8"), /\| a \| — \| widgets \| dropped \| no longer needed \(was: task:t\/card-stuck\) \|/u)
})

test("a step made ready by the call and one made ready by the refresh are named together", async () => {
  const { root } = await newCard(`| b | — | widgets | in review | ${url(1)} |\n| c | b | widgets | pending | — |`)
  const result = await update(root, { step: { id: "d", depends_on: [], repo: "widgets" } }, github({ 1: { merged: true, labels: ["released"] } }))
  assert.equal(result.step_note, "now ready: d, c")
})

test("a table another session breaks while the call waits on GitHub is left as that session wrote it", async () => {
  const { root, file } = await newCard(`| a | — | widgets | pending | ${url(1)} |`)
  const fake = github({ 1: {} })
  const broken = async (address, options) => {
    await fs.writeFile(file, (await fs.readFile(file, "utf8")).replace("| Step | Depends on |", "| Step | Needs |"))
    return fake.fetchFn(address, options)
  }
  const result = await task_update({ deskRoot: root, input: { track: "t", slug: "chain", ...note }, fetchFn: broken })
  assert.equal(result.steps_refreshed, undefined)
  assert.match(await fs.readFile(file, "utf8"), /\| a \| — \| widgets \| pending \|/u)
})

test("another session's frontmatter change during the GitHub wait survives the call", async () => {
  const { root, file } = await newCard(`| a | — | widgets | pending | ${url(1)} |`)
  const fake = github({ 1: {} })
  const meanwhile = async (address, options) => {
    await fs.writeFile(file, (await fs.readFile(file, "utf8")).replace("status: drafting", "status: processing\nowner: ari"))
    return fake.fetchFn(address, options)
  }
  await task_update({ deskRoot: root, input: { track: "t", slug: "chain", ...note }, fetchFn: meanwhile })
  const front = (await readFront(file)).data
  assert.equal(front.status, "processing")
  assert.equal(front.owner, "ari")
  assert.deepEqual(await rows(file), { a: "in review" })
})

test("a pause on a step delivered during refresh says the step is finished", async () => {
  const { root, file } = await newCard(`| a | — | widgets | in review | ${url(1)} |`)
  const delivered = github({ 1: { merged: true, labels: ["released"] } })
  const result = await update(root, { status: "paused", pause_reason: { blocker: { step: "a" } } }, delivered)
  assert.match(result.pause_note, /the step it waits on, a, is already delivered/u)
  assert.equal((await readFront(file)).data.status, "paused")
})

test("a pause retry cannot overwrite a resume during step refresh", async () => {
  const pause = { status: "paused", pause_reason: { operator_words: "Pause this." } }
  const { root, file } = await newCard(`| a | — | widgets | pending | ${url(1)} |`, pause)
  const fake = github({ 1: {} })
  let resumed = false
  const fetchFn = async (address, options) => {
    if (!resumed) {
      resumed = true
      await update(root, { status: "processing" }, fake)
    }
    return fake.fetchFn(address, options)
  }
  await assert.rejects(update(root, pause, { fetchFn }), { code: "task_update_frontmatter_conflict" })
  const { data } = await readFront(file)
  assert.equal(data.status, "processing")
  assert.equal(data.pause_reason, undefined)
})

test("a row added during the wait is a gap, because the close is checked against the card as it is then", async () => {
  const { root, file } = await newCard(`| a | — | widgets | in review | ${url(1)} |`)
  const fake = github({ 1: { merged: true, labels: ["released"] } })
  let added = false
  const meanwhile = async (address, options) => {
    if (!added) await fs.writeFile(file, (await fs.readFile(file, "utf8")).replace(/(\| a \|[^\n]*\n)/u, "$1| z | — | widgets | pending | — |\n"))
    added = true
    return fake.fetchFn(address, options)
  }
  gapped(await task_update({ deskRoot: root, input: { track: "t", slug: "chain", ...DONE, evidence: { kind: "steps" } }, fetchFn: meanwhile }), /1 step isn't delivered or dropped\. z is pending/u)
  assert.deepEqual(await rows(file), { a: "delivered", z: "pending" })
})

test("the ordinary refresh skips delivered steps and the done check reads them again; a contradicted delivered step is a gap, an unreachable one stays", async () => {
  const text = `| a | — | widgets | delivered | ${url(1)} |\n| b | — | widgets | delivered | ${url(2)} |\n| c | — | widgets | delivered | ${url(3)} |`
  const { root, file } = await newCard(text)
  const fake = github({ 1: { merged: true, labels: ["released"] }, 2: { state: "closed" }, 3: { merged: true } })
  await update(root, note, fake)
  assert.equal(fake.calls.length, 0, "an ordinary refresh does not ask about delivered steps")
  const closed = await update(root, { ...DONE, evidence: { kind: "steps" } }, fake)
  gapped(closed, /b is delivered \(PR closed without merge \(o\/widgets#2\)\)/u)
  gapped(closed, /c is merged \(o\/widgets#3 is merged but not delivered/u)
  assert.doesNotMatch(closed.done_gaps.join(), /a is/u)
  const quiet = await newCard(`| a | — | widgets | delivered | ${url(1)} |`, {}, "quiet")
  await update(quiet.root, { ...DONE, evidence: { kind: "steps" } }, github({}, { down: true }), "quiet")
  assert.equal((await readFront(quiet.file)).data.status, "done")
  assert.deepEqual(await rows(file), { a: "delivered", b: "delivered", c: "merged" })
})

test("at most four pull requests are asked about at once", async () => {
  const text = [1, 2, 3, 4, 5, 6, 7].map((n) => `| s${n} | — | widgets | pending | ${url(n)} |`).join("\n")
  const { root, file } = await newCard(text)
  const fake = github(Object.fromEntries([1, 2, 3, 4, 5, 6, 7].map((n) => [n, {}])))
  let running = 0
  let most = 0
  const slow = async (address, options) => {
    running += 1
    most = Math.max(most, running)
    await new Promise((resolve) => setTimeout(resolve, 15))
    running -= 1
    return fake.fetchFn(address, options)
  }
  await task_update({ deskRoot: root, input: { track: "t", slug: "chain", ...note }, fetchFn: slow })
  assert.ok(most > 1 && most <= 4, `most in flight: ${most}`)
  assert.equal(Object.values(await rows(file)).every((state) => state === "in review"), true)
})

test("a refresh past its total budget leaves the unchecked steps as they are, with one note", async () => {
  const rows = [{ id: "a", state: "pending", evidence: url(1) }, { id: "b", state: "pending", evidence: url(2) }]
  const hangs = () => new Promise(() => {})
  const result = await deriveSteps(rows, { env: {}, fetchFn: hangs, totalBudgetMs: 30 })
  assert.equal(result.changes.size, 0)
  assert.deepEqual(result.notes, ["the steps refresh ran out of its 0.03-second budget; not checked, so left as they are: a, b"])
  assert.match(result.why.get("a"), /not verified: o\/widgets#1 was not checked in time/u)
})

test("a step with several PRs takes the least advanced state; a closed one is noted without stopping the others; an unreadable one leaves the cell", async () => {
  const two = (a, b) => `${url(a)} and ${url(b)}`
  const { root, file } = await newCard([`| a | — | widgets | pending | ${two(1, 2)} |`, `| b | — | widgets | pending | ${two(3, 4)} |`, `| c | — | widgets | pending | ${two(4, 9)} |`, `| d | — | widgets | pending | ${two(5, 5)} |`].join("\n"))
  const fake = github({ 1: { merged: true, labels: ["released"] }, 2: { merged: true }, 3: { state: "closed" }, 4: { merged: true, labels: ["released"] }, 5: {} })
  const result = await update(root, note, fake)
  assert.deepEqual(await rows(file), { a: "merged", b: "delivered", c: "pending", d: "in review" })
  assert.deepEqual(result.steps_notes, ["step b: PR closed without merge (o/widgets#3)", "step c: GitHub does not know o/widgets#9, so its state is left as it is"])
})

test("a delegated step whose card is cancelled is blocked, with a note; a card that cannot be read is a note, never a failed call", async () => {
  const { root, file } = await newCard("| a | — | widgets | pending | task:t/card-x |")
  await task_create({ deskRoot: root, input: { track: "t", slug: "card-x", title: "X", status: "cancelled" } })
  const result = await update(root, note)
  assert.deepEqual(await rows(file), { a: "blocked" })
  assert.deepEqual(result.steps_notes, ["step a: its card t/card-x is cancelled, so the step is blocked; decide whether to drop it"])
  gapped(await update(root, { ...DONE, evidence: { kind: "steps" } }), /a is blocked \(card cancelled \(t\/card-x\)\)/u)
  const broke = await deriveSteps([{ id: "b", state: "pending", evidence: "task:t/y" }], { env: {}, cardStatus: async () => { throw new Error("EACCES") } })
  assert.deepEqual(broke.notes, ["step b: its card t/y could not be read (EACCES), so its state is left as it is"])
})

test("task_archive writes the derived cells into the archived card and leaves its frontmatter alone", async () => {
  const { root } = await newCard(`| a | — | widgets | in review | ${url(1)} |`)
  await task_archive({ deskRoot: root, input: { track: "t", slug: "chain", evidence: { kind: "steps" } }, fetchFn: github({ 1: { merged: true, labels: ["released"] } }).fetchFn })
  const archived = await fs.readFile(path.join(root, "t", "_archive", "chain", "task.md"), "utf8")
  assert.match(archived, /\| a \| — \| widgets \| delivered \| https:/u)
  assert.match(archived, /^---\n[\s\S]*status: done[\s\S]*\n---\n/u)
})

test("a step with only non-GitHub evidence keeps its declared state through a refresh, and the answer that declared it says so", async () => {
  const { root, file } = await newCard(`| a | — | widgets | pending | — |`)
  const fake = github({})
  const ado = "https://dev.azure.com/o/p/_git/r/pullrequest/3"
  const declared = await update(root, { step: { id: "a", state: "merged", evidence: ado } }, fake)
  assert.match(declared.steps_notes[0], /can't read merged from this evidence/u)
  const later = await update(root, note, fake)
  assert.deepEqual(await rows(file), { a: "merged" })
  assert.equal(later.steps_refreshed, undefined)
  assert.equal(fake.calls.length, 0)
})

test("a step the call adds and the refresh derives past pending is not called ready; one the refresh unblocks still is", async () => {
  const { root, file } = await newCard(`| z | — | widgets | pending | — |`)
  const fake = github({ 1: { merged: true, labels: ["released"] } })
  const added = await update(root, { step: { id: "table", depends_on: [], repo: "widgets", evidence: url(1) } }, fake)
  assert.deepEqual(added.steps_refreshed, ["table: pending -> delivered"])
  assert.equal(added.step_note, undefined)
  assert.equal((await rows(file)).table, "delivered")
  const dependent = await update(root, { step: { id: "after", depends_on: ["table"], repo: "widgets" } }, fake)
  assert.equal(dependent.step_note, "now ready: after")
  const both = await update(root, { step: { id: "t2", depends_on: [], repo: "widgets", evidence: url(1) } }, fake)
  assert.equal(both.step_note, undefined)
  const { root: other } = await newCard(`| b | — | widgets | in review | ${url(1)} |\n| c | b | widgets | pending | — |`, {}, "other")
  const unblocked = await update(other, { step: { id: "t3", depends_on: [], repo: "widgets", evidence: url(2) } }, github({ 1: { merged: true, labels: ["released"] }, 2: { merged: true, labels: ["released"] } }), "other")
  assert.deepEqual(unblocked.steps_refreshed, ["b: in review -> delivered", "t3: pending -> delivered"])
  assert.equal(unblocked.step_note, "now ready: c")
})

test("a step with no repo takes a GitHub PR as evidence, and a state set by hand gives way to what Desk reads", async () => {
  const { root, file } = await newCard(`| a | — | — | pending | — |\n| s | — | — | in progress | — |`)
  const answer = await update(root, { step: { id: "a", state: "merged", evidence: url(1) } }, github({ 1: {} }))
  assert.deepEqual(await rows(file), { a: "in review", s: "in progress" })
  assert.deepEqual([answer.step.repo, answer.steps_notes], [null, undefined])
  // A delivered step is read in the call that says so, so its dependents and cleanup don't start on an open pull request.
  await update(root, { step: { id: "s", depends_on: ["a"] } }, github({ 1: {} }))
  const claimed = await update(root, { step: { id: "a", state: "delivered" } }, github({ 1: {} }))
  assert.deepEqual([await rows(file), claimed.step_note], [{ a: "in review", s: "in progress" }, undefined])
  const reopened = await update(root, { step: { id: "a", state: "delivered" } }, github({ 1: { merged: true, labels: ["released"] } }))
  assert.equal(reopened.step.state, "delivered")
  const back = await update(root, { step: { id: "a", state: "in progress" } }, github({ 1: { merged: true, labels: ["released"] } }))
  assert.deepEqual([back.step.state, back.steps_notes], ["delivered", undefined], "Desk set it back itself, so there is nothing to warn about")
})

test("a finish looks at the steps as this call leaves them, and a finished card's changed steps are looked at again", async () => {
  const table = (state) => `| Step | Depends on | Repo | State | Evidence |\n|---|---|---|---|---|\n| a | — | — | ${state} | — |`
  const { root, file } = await newCard("| a | — | — | delivered | — |")
  const closed = await update(root, { status: "done", evidence: { kind: "steps" }, replace_section: { heading: "Steps", markdown: table("pending") } }, github({}))
  assert.match(closed.done_gaps.join(" "), /a is pending/u)
  const settled = await update(root, { step: { id: "a", state: "delivered", evidence: "shelf is up" } }, github({}))
  assert.deepEqual([settled.done_gaps, (await readFront(file)).data.evidence_gaps], [undefined, undefined])
  const added = await update(root, { step: { id: "b" } }, github({}))
  assert.match(added.done_gaps.join(" "), /b is pending/u)
  assert.equal(added.archive_due, undefined)
  assert.equal((await update(root, note, github({}))).done_gaps, undefined, "said when the steps change")
})

test("only evidence that is used is checked: a reason on a dropped step, or an ignored field, is not refused", async () => {
  const { root, file } = await newCard(`| a | — | — | pending | — |`)
  await update(root, { step: { id: "a", state: "dropped", reason: `superseded by ${url(1)}` } })
  assert.deepEqual(await rows(file), { a: "dropped" })
  assert.match(await fs.readFile(file, "utf8"), /superseded by/u)
})

test("an existing row with no repo and a PR still refreshes", async () => {
  const { root, file } = await newCard(`| a | — | — | pending | ${url(1)} |`)
  const result = await update(root, note, github({ 1: { merged: true, labels: ["released"] } }))
  assert.deepEqual(result.steps_refreshed, ["a: pending -> delivered"])
  assert.deepEqual(await rows(file), { a: "delivered" })
})

test("a card with no repos accepts a PR on a step with no repo", async () => {
  const root = await mkTempDeskRoot()
  await task_create({ deskRoot: root, input: { track: "t", slug: "bare", title: "T" } })
  const result = await update(root, { step: { id: "a", depends_on: [], repo: "—", evidence: url(1) } }, github({ 1: {} }), "bare")
  assert.equal(result.step.evidence, url(1))
})

test("a PR outside the step's repo is taken with a note, and a repo Desk cannot match says nothing", async () => {
  const { root } = await newCard(`| z | — | o/widgets | pending | — |`, { repos: [{ name: "o/widgets" }, { name: "label" }] })
  const other = await update(root, { step: { id: "a", depends_on: [], repo: "o/widgets", evidence: "https://github.com/o/gadgets/pull/1" } })
  assert.deepEqual(other.steps_notes, ['Check the link: step "a" is in repo "o/widgets", and its pull request https://github.com/o/gadgets/pull/1 is in o/gadgets. Correct `evidence` or `repo` if one is wrong.'])
  assert.equal((await update(root, { step: { id: "b", depends_on: [], repo: "o/widgets", evidence: url(1) } }, github({ 1: {} }))).steps_notes, undefined)
  const loose = await update(root, { step: { id: "c", depends_on: [], repo: "label", evidence: "https://github.com/o/gadgets/pull/1" } })
  assert.deepEqual([loose.step.repo, loose.steps_notes], ["label", undefined])
})

test("task_create takes a step whose PR is in another repo, with the note", async () => {
  const root = await mkTempDeskRoot()
  const made = await task_create({ deskRoot: root, input: { track: "t", slug: "made", title: "T", repos: [{ name: "o/widgets" }], steps: [{ id: "a", depends_on: [], repo: "o/widgets", evidence: "https://github.com/o/gadgets/pull/1" }] } })
  assert.match(made.steps_notes[0], /^Check the link: step "a"/u)
})

test("task_update returns the post-refresh step.state alongside steps_refreshed and the saved card", async () => {
  // Merged PR with no `.desk/delivery.json` derives in progress -> delivered and unblocks its dependent.
  const { root, file } = await newCard(`| ship | — | widgets | in progress | — |\n| next | ship | widgets | pending | — |`)
  const delivered = await update(root, { step: { id: "ship", evidence: url(1) } }, github({ 1: { merged: true } }, { policy: null }))
  assert.deepEqual(delivered.steps_refreshed, ["ship: in progress -> delivered"])
  assert.deepEqual(delivered.step, { id: "ship", depends_on: [], repo: "widgets", state: "delivered", evidence: url(1) })
  assert.equal(delivered.step_note, "now ready: next")
  assert.equal((await rows(file)).ship, "delivered")

  // Newly added step with an open PR derives pending -> in review and is not marked ready.
  const opened = await update(root, { step: { id: "review-me", depends_on: [], repo: "widgets", evidence: url(2) } }, github({ 2: {} }))
  assert.deepEqual(opened.steps_refreshed, ["review-me: pending -> in review"])
  assert.deepEqual(opened.step, { id: "review-me", depends_on: [], repo: "widgets", state: "in review", evidence: url(2) })
  assert.equal(opened.step_note, undefined)
  assert.equal((await rows(file))["review-me"], "in review")

  // Merged PR whose delivery policy still needs its label derives in progress -> merged.
  const { root: labeledRoot, file: labeledFile } = await newCard(`| ship | — | widgets | in progress | — |`, {}, "labeled")
  const merged = await update(labeledRoot, { step: { id: "ship", evidence: url(3) } }, github({ 3: { merged: true } }), "labeled")
  assert.deepEqual(merged.steps_refreshed, ["ship: in progress -> merged"])
  assert.equal(merged.step.state, "merged")
  assert.equal((await rows(labeledFile)).ship, "merged")

  // Delegated task: evidence pointing at a done card derives in progress -> delivered; a blocked card derives in progress -> blocked.
  const { root: taskRoot, file: taskFile } = await newCard(`| sub-done | — | widgets | in progress | — |\n| sub-stuck | — | widgets | in progress | — |`, {}, "delegated")
  await task_create({ deskRoot: taskRoot, input: { track: "t", slug: "card-done", title: "Done", status: "done" } })
  await task_create({ deskRoot: taskRoot, input: { track: "t", slug: "card-stuck", title: "Stuck", status: "blocked" } })
  const taskDone = await update(taskRoot, { step: { id: "sub-done", evidence: "task:t/card-done" } }, undefined, "delegated")
  assert.deepEqual(taskDone.steps_refreshed, ["sub-done: in progress -> delivered"])
  assert.deepEqual(taskDone.step, { id: "sub-done", depends_on: [], repo: "widgets", state: "delivered", evidence: "task:t/card-done" })
  assert.equal((await rows(taskFile))["sub-done"], "delivered")
  const taskBlocked = await update(taskRoot, { step: { id: "sub-stuck", evidence: "task:t/card-stuck" } }, undefined, "delegated")
  assert.deepEqual(taskBlocked.steps_refreshed, ["sub-stuck: in progress -> blocked"])
  assert.equal(taskBlocked.step.state, "blocked")
  assert.equal((await rows(taskFile))["sub-stuck"], "blocked")

  // Unverifiable PR leaves step.state unchanged as in progress alongside steps_notes.
  const { root: downRoot, file: downFile } = await newCard(`| ship | — | widgets | in progress | — |`, {}, "down")
  const notVerified = await update(downRoot, { step: { id: "ship", evidence: url(4) } }, github({}, { down: true }), "down")
  assert.equal(notVerified.steps_refreshed, undefined)
  assert.equal(notVerified.step.state, "in progress")
  assert.equal(notVerified.step.evidence, url(4))
  assert.match(notVerified.steps_notes[0], /^step ship: not verified/u)
  assert.equal((await rows(downFile)).ship, "in progress")
})

test("a delivered claim is read whichever way it is written: a section, a correction or a new card", async () => {
  const fake = github({ 1: {} })
  const { root, file } = await newCard("| a | — | widgets | pending | — |")
  const table = (state, evidence) => `| Step | Depends on | Repo | State | Evidence |\n|---|---|---|---|---|\n| a | — | widgets | ${state} | ${evidence} |`
  await update(root, { replace_section: { heading: "Steps", markdown: table("delivered", url(1)) } }, fake)
  assert.deepEqual(await rows(file), { a: "in review" })
  const calls = fake.calls.length
  await update(root, { replace_section: { heading: "Steps", markdown: table("delivered", "commit abc1234") } }, fake)
  await update(root, note, fake)
  assert.equal(fake.calls.length, calls)
  const create = (slug, steps) => task_create({ deskRoot: root, input: { track: "t", slug, title: "T", repos: REPOS, steps }, fetchFn: fake.fetchFn })
  const made = await create("born", [{ id: "a", repo: "widgets", state: "delivered", evidence: url(1) }])
  assert.ok(made.steps_notes.includes("Read from GitHub: a: delivered -> in review."), made.steps_notes.join())
  assert.equal((await create("by-commit", [{ id: "a", state: "delivered", evidence: "commit abc1234" }])).steps_notes.length, 1)
})

test("a done card keeps the pull request given beside its steps when a step changes, and loses a table's gap with the table", async () => {
  const { root, file } = await newCard("| a | — | — | delivered | commit abc1234 |")
  await update(root, { status: "done", evidence: { kind: "pr", ref: url(9) } })
  assert.equal((await readFront(file)).data.evidence.also, url(9))
  await update(root, { step: { id: "b", state: "dropped", reason: "not needed" } })
  assert.equal((await readFront(file)).data.evidence.also, url(9))
  await update(root, { replace_section: { heading: "Steps", markdown: "| Step |\n|---|\n| a |" } })
  assert.match(JSON.stringify((await readFront(file)).data.evidence_gaps), /can't read the/u)
  await update(root, { replace_section: { heading: "Steps", markdown: "All finished." } })
  assert.doesNotMatch(JSON.stringify((await readFront(file)).data.evidence_gaps ?? ""), /no Depends on/u)
})

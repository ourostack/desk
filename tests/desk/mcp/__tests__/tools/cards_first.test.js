// task_create's answer shows the cards already there, and one task_update folds the new card into the one it belongs to.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { promises as fs, realpathSync } from "node:fs"
import { spawnSync } from "node:child_process"
import * as path from "node:path"
import { callTool, TOOL_IMPLS } from "../../../../../plugins/desk/mcp/src/server.js"
import { task_create, task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { cardsFirst } from "../../../../../plugins/desk/mcp/src/tools/cards-first.js"
import { postCards, startReading } from "../../../../../plugins/desk/mcp/src/search/read-cards.js"
import { askedFor } from "../../../../../plugins/desk/mcp/src/desk/card-text.js"
import { mkTempDeskRoot, readFront, exists } from "./_helpers.js"

const desk = async () => realpathSync(await mkTempDeskRoot())

async function card(root, rel, { title, status = "processing", outcome, body = "", updated = "2026-01-01" }) {
  const file = path.join(root, rel, "task.md")
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, `---\nschema_version: 1\ntitle: ${title}\nstatus: ${status}\ncreated: 2026-01-01\nupdated: ${updated}\n---\n\n**Next step:** Look again on Monday.\n\n${outcome ? `## Outcome\n\n${outcome}\n\n` : ""}${body}`)
  return file
}

async function registered(desks, extra = {}) {
  const home = await desk()
  const file = path.join(home, "desks.md")
  await fs.writeFile(file, `| desk | local path | repo |\n|---|---|---|\n${desks.map(([name, where]) => `| ${name} | ${where} | sample/${name} |`).join("\n")}\n`)
  return { ...process.env, HOME: home, DESK_REGISTRY: file, DESK_IDENTITY: "sample-member", DESK_PERSON: "", ...extra }
}

const git = (root, ...args) => {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" })
  assert.equal(result.status, 0, result.stderr)
}
function commitAll(root) {
  git(root, "init", "-q")
  git(root, "config", "user.email", "test@example.com")
  git(root, "config", "user.name", "Test")
  git(root, "add", "-A")
  git(root, "commit", "-qm", "cards")
}

async function call(deskRoot, name, input, env, statusContext = {}) {
  const result = await callTool({ deskRoot, name, input, env, statusContext })
  const answer = JSON.parse(result.content[0].text)
  assert.ok(!result.isError, answer.message)
  return answer
}

const NEW = { track: "house", slug: "quiet-boiler", title: "Stop the boiler banging at night" }

test("the card is made in one call, and the answer shows the cards already there with the call that folds it into each", async () => {
  const here = await desk()
  const env = await registered([["home", here]])
  await card(here, "house/heating-noise", { title: "Heating is silent overnight", outcome: "Nobody is woken by the boiler." })
  const made = await call(here, "task_create", NEW, env)
  assert.equal(made.status, "created")
  assert.ok(await exists(path.join(here, NEW.track, NEW.slug, "task.md")))
  assert.deepEqual(made.cards_already_there.cards, [{
    desk: "home", path: "house/heating-noise/task.md", status: "processing", title: "Heating is silent overnight",
    outcome: "Nobody is woken by the boiler.", update: { track: "house", slug: "quiet-boiler", into_task: "heating-noise" },
  }])
})

test("with no other card there is nothing to show, and code that imports task_create never looks", async () => {
  const here = await desk()
  assert.equal((await call(here, "task_create", NEW, await registered([["home", here]]))).cards_already_there, undefined)
  const direct = await task_create({ deskRoot: here, input: { ...NEW, slug: "second" } })
  assert.deepEqual([direct.status, direct.cards_already_there], ["created", undefined])
})

test("ten closest by title and outcome from every desk, finished and archived too, then the track's other open cards", async () => {
  const [here, other] = [await desk(), await desk()]
  const env = await registered([["home", here], ["reports", other]])
  for (let n = 0; n < 12; n++) await card(here, `garden/plant-${n}`, { title: `Plant bed ${n}`, body: "## Progress log\n\n- boiler banging night boiler banging night\n" })
  await card(here, "house/_archive/boiler-service", { title: "Boiler serviced", status: "done", outcome: "The boiler stops banging." })
  await card(other, "flat/noise", { title: "Banging boiler at night", status: "done" })
  await card(other, "_archive/old/old-boiler", { title: "Boiler banging", status: "cancelled" })
  for (let n = 0; n < 11; n++) await card(here, `house/room-${n}`, n === 0 ? { title: "Paint room 0 green as everyone agreed last spring", status: "paused", updated: "2025-01-01" } : { title: `Paint room ${n}` })
  await card(here, "house/finished", { title: "Shelves", status: "done" })
  const { cards, other_open_cards: others } = (await call(here, "task_create", NEW, env)).cards_already_there
  assert.equal(cards.length, 10)
  assert.deepEqual(cards.slice(0, 3).map(({ title }) => title).sort(), ["Banging boiler at night", "Boiler banging", "Boiler serviced"])
  const inTrack = [...cards.filter((entry) => entry.path.startsWith("house/room-")).map((entry) => entry.update.into_task), ...others.cards.map((line) => /^[\w-]+/u.exec(line)[0])]
  assert.deepEqual(inTrack.sort(), Array.from({ length: 11 }, (_, n) => `room-${n}`).sort(), "each open card of the track once, and no finished one")
  assert.ok(others.cards.every((line) => /^room-(\d+): Paint room \1$/u.test(line) || line === "room-0 (paused): Paint room 0 green as everyone agreed…"), others.cards.join("\n"))
  assert.ok(others.cards.some((line) => line.includes("(paused)")))
  assert.match(others.how, /at house\/<slug>\/task\.md\. .*\{"track":"house","slug":"quiet-boiler","into_task":"<slug>"\}/u)
  const by = (title) => cards.find((entry) => entry.title === title)
  assert.deepEqual(by("Boiler serviced").update, { track: "house", slug: "quiet-boiler", into_task: "boiler-service", return_reason: "agent_error" })
  assert.equal(by("Boiler serviced").status, "done, archived")
  assert.deepEqual(by("Banging boiler at night"), {
    desk: "reports", path: path.join(other, "flat/noise/task.md"), status: "done", title: "Banging boiler at night",
    update: { desk: other, track: "flat", slug: "noise", status: "processing", return_reason: "agent_error" },
    then: { track: "house", slug: "quiet-boiler", status: "cancelled", frontmatter: { merged_into: `flat/noise in ${other}` } },
  })
  const back = by("Boiler banging").update
  assert.match(back, /^Its whole track is archived\. From .*(?:git )?mv _archive\/old old/su)
  assert.ok(back.includes(`From ${other}, bring the track back`), back)
})

test("a card this session can't write to is handed to a session that can, before anything it would do there", async () => {
  const [here, other] = [await desk(), await desk()]
  const env = await registered([["home", here], ["team", other]])
  await fs.mkdir(path.join(here, "desks/rosa"), { recursive: true })
  await card(other, "_archive/old/boiler", { title: "Boiler banging", status: "done" })
  await card(other, "flat/boiler", { title: "Boiler banging" })
  const answer = (await cardsFirst({ deskRoot: here, person: "rosa", input: NEW, env }))("quiet-boiler")
  assert.equal(answer.cards.length, 2)
  const live = answer.cards.findIndex((entry) => entry.status === "processing")
  assert.match(answer.cards[live].update, /tell the person if you can't: Call task_update \{"track":"flat","slug":"boiler"\}\.$/u)
  assert.match(answer.cards[1 - live].update, /^This session can't write to the team desk\. Give this to a session there with the person's words, or tell the person if you can't: Its whole track is archived\. .*call task_update \{"track":"old"/su)
})

test("on a Crew desk the track's other cards are said to be in the member's folder", async () => {
  const here = await desk()
  const env = await registered([["home", here]])
  await fs.mkdir(path.join(here, "_meta"), { recursive: true })
  await fs.writeFile(path.join(here, "_meta/crew.json"), JSON.stringify({ version: 1 }))
  await fs.writeFile(path.join(here, "_meta/desks.md"), "| alias | role | identity | desk |\n|---|---|---|---|\n| rosa | member | sample-member | desks/rosa |\n")
  for (let n = 0; n < 12; n++) await card(here, `desks/rosa/house/room-${n}`, { title: `Boiler ${n}` })
  const answer = (await cardsFirst({ deskRoot: here, person: "rosa", input: NEW, env }))("quiet-boiler")
  assert.ok(answer.cards.every((entry) => entry.path.startsWith("desks/rosa/house/")))
  assert.match(answer.other_open_cards.how, /at desks\/rosa\/house\/<slug>\/task\.md\./u)
})

test("the call it gives puts the new words on an archived card of another desk and only the failed step back", async () => {
  const [here, other] = [await desk(), await desk()]
  const env = await registered([["home", here], ["reports", other]])
  const PR = "https://github.com/o/widgets/pull/1"
  await card(other, "flat/_archive/noise", { title: "Boiler is quiet", status: "done", body: `## Steps\n\n| Step | Depends on | Repo | State | Evidence |\n|---|---|---|---|---|\n| fit-valve | — | — | delivered | ${PR} |\n| tell-rosa | fit-valve | — | delivered | ${PR} |\n` })
  commitAll(other)
  const [found] = (await call(here, "task_create", NEW, env)).cards_already_there.cards
  assert.deepEqual(found.delivered_steps, ["fit-valve", "tell-rosa"])
  await call(here, "task_update", { ...found.update, log: "31 Dec, Rosa: it's banging again", step: { id: "fit-valve", state: "in progress", evidence: "Banging again" } }, env)
  await call(here, "task_update", found.then, env)
  assert.equal((await readFront(path.join(here, "house/quiet-boiler/task.md"))).data.status, "cancelled")
  const again = (await call(here, "task_create", { ...NEW, slug: "boiler-again" }, env)).cards_already_there.cards
  assert.deepEqual(again.map((entry) => entry.path), [path.join(other, "flat/noise/task.md")], "a card that went into another isn't shown")
  const file = path.join(other, "flat/noise/task.md")
  assert.equal((await readFront(file)).data.status, "processing")
  assert.match(await fs.readFile(path.join(other, "flat/noise/log.md"), "utf8"), /it's banging again/u)

  // The merged pull request would read as delivered again if the step had kept it.
  const fetchFn = async (address) => ({ status: address.includes("/contents/") ? 404 : 200, text: async () => JSON.stringify(address.includes("/files?") ? [{ filename: "a.js" }] : { state: "closed", merged_at: "2026-10-06T00:00:00Z", labels: [] }) })
  await TOOL_IMPLS.task_update({ deskRoot: other, input: { track: "flat", slug: "noise", note: "looked" }, env, fetchFn })
  const text = await fs.readFile(file, "utf8")
  assert.match(text, /\| fit-valve \| — \| — \| in progress \| Banging again \|/u)
  assert.match(text, /\| tell-rosa \| fit-valve \| — \| delivered \|/u)
})

test("a card on this session's own desk needs no desk when the new one goes to another, whose track's cards are shown", async () => {
  const [here, other] = [await desk(), await desk()]
  const env = await registered([["home", here], ["reports", other]])
  await card(here, "flat/noise", { title: "Banging boiler" })
  for (let n = 0; n < 12; n++) await card(other, `house/room-${n}`, { title: `Boiler ${n}` })
  const { cards, other_open_cards: others } = (await call(here, "task_create", { ...NEW, desk: "reports" }, env)).cards_already_there
  assert.equal(cards.find((entry) => entry.desk === "home").update.desk, undefined)
  assert.equal(cards.filter((entry) => entry.desk === "reports").length + others.cards.length, 12)
  assert.ok(others.how.includes(JSON.stringify({ desk: other, track: "house", slug: "quiet-boiler", into_task: "<slug>" })), others.how)
  assert.ok(others.how.includes(path.join(other, "house")), others.how)
  assert.ok(await exists(path.join(other, NEW.track, NEW.slug, "task.md")))
})

test("a desk that is missing, unreadable or slow is named, and the call goes on without it", async () => {
  const [here, other, slow] = [await desk(), await desk(), await desk()]
  const env = await registered([["home", here], ["gone", path.join(other, "nowhere")], ["slow", slow]])
  const made = await call(here, "task_create", NEW, env)
  assert.equal(made.status, "created")
  assert.equal(made.cards_already_there.desks_not_read.length, 1)
  assert.match(made.cards_already_there.desks_not_read[0], /^gone \(/u)

  const read = (target) => (target.name === "slow" ? { cards: [{ track: "a", slug: "b", title: "Boiler", status: "processing", rel: "a/b/task.md" }], ended: new Promise(() => {}) } : { cards: [], ended: Promise.resolve() })
  const started = Date.now()
  const answer = (await cardsFirst({ deskRoot: here, person: null, input: { ...NEW, slug: "another" }, env, read, readMs: 50 }))("another")
  assert.ok(Date.now() - started < 1500)
  assert.deepEqual(answer.cards.map((entry) => entry.title), ["Boiler"], "what was read in time is still shown")
  assert.ok(answer.desks_not_read.some((line) => line.startsWith("slow (")))

  const failed = (await cardsFirst({ deskRoot: here, person: null, input: { ...NEW, slug: "third" }, env, read: () => { throw new Error("no reader") } }))("third")
  assert.equal(failed.cards, undefined)
  assert.match(failed.desks_not_read.join(), /home \(/u)
})

test("a name or an outcome that carries a secret's value isn't shown", async () => {
  const here = await desk()
  const env = await registered([["home", here]])
  await card(here, "house/router", { title: "set pw hunter2", outcome: "Guests join with set pw hunter2: always." })
  for (let n = 0; n < 10; n++) await card(here, `flat/boiler-${n}`, { title: `Boiler ${n}` })
  await card(here, "house/older", { title: "set pw hunter2", updated: "2025-01-01" })
  assert.doesNotMatch(JSON.stringify(await call(here, "task_create", NEW, env)), /hunter2/u)
})

const STEPS = (rows) => `## Steps\n\n| Step | Depends on | Repo | State | Evidence |\n|---|---|---|---|---|\n${rows.map(([id, state, evidence = ""]) => `| ${id} | — | — | ${state} | ${evidence} |`).join("\n")}\n`
const PROOF = "https://github.com/o/widgets/pull/1"
const FOLDED = { ...NEW, body: "## Outcome\n\nRosa sleeps through.\n\n## What she said\n\nIt's banging again, and the hall radiator is cold now.", steps: [{ id: "hall-radiator" }, { id: "tell-rosa" }] }

for (const [name, rel, status] of [["an open", "house/noise", "paused"], ["a done", "house/noise", "done"], ["an archived", "house/_archive/noise", "done"], ["a cancelled", "house/_archive/noise", "cancelled"]]) {
  for (const onGit of [false, true]) {
    test(`one call folds the new card into ${name} one on a ${onGit ? "Git" : "plain"} desk: its words and date go there, no step is added beside its own, and only the failed one is put back`, async () => {
      const here = await desk()
      const env = await registered([["home", here]])
      await card(here, rel, { title: "Boiler is quiet", status, body: STEPS([["fit-valve", "delivered", PROOF], ["tell-rosa", "delivered", PROOF]]) })
      await fs.writeFile(path.join(here, "house/track.md"), "---\ntitle: House\n---\n\n## Tasks\n\n| Task | State |\n|---|---|\n")
      if (onGit) commitAll(here)
      const made = await call(here, "task_create", FOLDED, env)
      const [found] = made.cards_already_there.cards
      const answer = await call(here, "task_update", { ...found.update, step: { id: "fit-valve", state: "in progress", evidence: "Banging again" } }, env)
      const kept = path.join(here, "house/noise")
      const { data, content } = await readFront(path.join(kept, "task.md"))
      assert.equal(data.status, status === "paused" ? "paused" : "processing")
      assert.match(content, /\| fit-valve \|[^\n]*\| in progress \| Banging again \|/u)
      assert.match(content, /\| tell-rosa \|[^\n]*\| delivered \|/u, "a part that was delivered stays delivered")
      assert.doesNotMatch(content, /hall-radiator/u)
      assert.match(content, /\*\*Next step:\*\* Asked for again on \d{4}-\d\d-\d\d: see why it isn't done, or what didn't hold, before going on\. Look again on Monday\./u)
      const add = JSON.parse(/task_update (\{.*\})\.$/u.exec(answer.kept_task.steps_not_added)[1])
      assert.deepEqual(add, { track: "house", slug: "noise", step: { id: "hall-radiator", depends_on: [] } })
      if (status === "done") assert.match(JSON.stringify(data), /agent_error/u)
      const log = await fs.readFile(path.join(kept, "log.md"), "utf8")
      assert.match(log, /Stop the boiler banging at night[\s\S]*\d{4}-\d\d-\d\d[\s\S]*the hall radiator is cold now/u)
      assert.doesNotMatch(log, /^## (?:Outcome|What she said|Steps)/mu, "a heading in the words would read as another entry")
      assert.equal(await exists(path.join(here, "house/quiet-boiler")), false)
      assert.equal(await exists(path.join(here, "house/_archive/noise")), false)
      assert.ok(await exists(path.join(here, ...answer.to.split("/"), "merged-task.md")))
      assert.equal(answer.merge_note, undefined)
      await call(here, "task_update", add, env)
      assert.match((await readFront(path.join(kept, "task.md"))).content, /\| hall-radiator \|[^\n]*\| pending \|/u)
      if (onGit) assert.doesNotMatch(spawnSync("git", ["-C", here, "status", "--porcelain"], { encoding: "utf8" }).stdout, /task\.md/u)
    })
  }
}

for (const [name, rel, status] of [["an open", "house/noise", "processing"], ["an archived, cancelled", "house/_archive/noise", "cancelled"]]) {
  test(`the call exactly as the answer gives it carries the words to ${name} card`, async () => {
    const here = await desk()
    const env = await registered([["home", here]])
    await card(here, rel, { title: "Boiler is quiet", status })
    const [found] = (await call(here, "task_create", FOLDED, env)).cards_already_there.cards
    assert.deepEqual(found.update, { track: "house", slug: "quiet-boiler", into_task: "noise" })
    const answer = await call(here, "task_update", found.update, env)
    const { data, content } = await readFront(path.join(here, "house/noise/task.md"))
    assert.equal(data.status, "processing")
    assert.match(content, /before going on\. Look again on Monday/u, "its own next step stays when the call has none")
    assert.match(content, /\| hall-radiator \|[^\n]*\| pending \|/u, "a card with no steps gets them")
    assert.match(await fs.readFile(path.join(here, "house/noise/log.md"), "utf8"), /the hall radiator is cold now/u)
    assert.ok(answer.kept_task)
    assert.equal(await exists(path.join(here, "house/quiet-boiler")), false)
  })
}

test("a fold that can't finish leaves the new card live, and the same call again finishes it with one entry", async () => {
  const here = await desk()
  const env = await registered([["home", here]])
  await card(here, "house/_archive/noise", { title: "Boiler is quiet", status: "done", body: STEPS([["fit-valve", "delivered", PROOF]]) })
  commitAll(here)
  const [found] = (await call(here, "task_create", FOLDED, env)).cards_already_there.cards
  const failMv = (command, args, options) => args.includes("mv") && args.some((arg) => String(arg).includes("quiet-boiler")) ? { status: 1, stdout: "", stderr: "busy" } : spawnSync(command, args, options)
  const fold = { ...found.update, next_step: "Bleed the hall radiator." }
  await assert.rejects(TOOL_IMPLS.task_update({ deskRoot: here, input: fold, env, spawnGit: failMv, schedulePush() {} }), /Send the same call again/u)
  assert.ok(await exists(path.join(here, "house/quiet-boiler/task.md")))
  const { to } = await call(here, "task_update", fold, env)
  assert.match((await readFront(path.join(here, "house/noise/task.md"))).content, /\*\*Next step:\*\* Asked for again on [^.]*\. Bleed the hall radiator\./u)
  assert.doesNotMatch(await fs.readFile(path.join(here, ...to.split("/"), "merged-task.md"), "utf8"), /Bleed/u, "nobody acts on a next step in the history")
  assert.equal((await fs.readFile(path.join(here, "house/noise/log.md"), "utf8")).split("the hall radiator is cold now").length, 2)
  assert.equal(await exists(path.join(here, "house/quiet-boiler")), false)
})

test("a step the older card can't take is refused with the new card still live", async () => {
  const here = await desk()
  const env = await registered([["home", here]])
  await card(here, "house/_archive/noise", { title: "Boiler is quiet", status: "done" })
  const [found] = (await call(here, "task_create", FOLDED, env)).cards_already_there.cards
  const result = await callTool({ deskRoot: here, name: "task_update", input: { ...found.update, step: { id: "valve", state: "someday" } }, env })
  assert.equal(result.isError, true)
  assert.match(JSON.parse(result.content[0].text).message, /quiet-boiler is still a card of its own/u)
  assert.ok(await exists(path.join(here, "house/quiet-boiler/task.md")))
  await call(here, "task_update", found.update, env)
  assert.equal((await readFront(path.join(here, "house/noise/task.md"))).data.status, "processing")
})

test("a finished duplicate folded into an archived card is history only: that card stays archived", async () => {
  const here = await desk()
  await card(here, "house/_archive/noise", { title: "Boiler is quiet", status: "done" })
  await card(here, "house/twin", { title: "Quiet boiler", status: "done" })
  const answer = await TOOL_IMPLS.task_update({ deskRoot: here, input: { track: "house", slug: "twin", into_task: "noise" } })
  assert.equal(answer.to, "house/_archive/noise/_iterations/2026-01-01-twin")
  assert.equal((await readFront(path.join(here, "house/_archive/noise/task.md"))).data.status, "done")
})

test("the same slug can be made and folded twice in a day, and each fold's words arrive", async () => {
  const here = await desk()
  const env = await registered([["home", here]])
  await card(here, "house/noise", { title: "Boiler is quiet" })
  const kept = []
  for (const words of ["It woke me at two.", "It woke me at four."]) {
    const [found] = (await call(here, "task_create", { ...NEW, body: words }, env)).cards_already_there.cards
    kept.push((await call(here, "task_update", found.update, env)).to)
  }
  assert.equal(new Set(kept).size, 2)
  for (const to of kept) assert.ok(await exists(path.join(here, ...to.split("/"), "merged-task.md")))
  assert.equal((await readFront(path.join(here, "house/noise/task.md"))).content.split("Asked for again").length, 2, "asked again later, the sentence is replaced")
  assert.match(await fs.readFile(path.join(here, "house/noise/log.md"), "utf8"), /at two[\s\S]*at four|at four[\s\S]*at two/u)
})

const ASKS = (content) => content.split("\n").filter((line) => line.startsWith("- [ ] "))

for (const [name, made, asked, expected] of [
  ["the words in the call", { initiated_by: "operator" }, { words: "It's banging again.", who: "Rosa", at: "2027-01-02T01:48+01:00" }, /^- \[ \] \*\*2027-01-02 00:48 UTC, Rosa:\*\* "It's banging again\."$/u],
  ["the person's quoted words", { body: "## Outcome\n\n> It's banging again.\n" }, undefined, /^- \[ \] \*\*\d{4}-\d\d-\d\d \d\d:\d\d UTC:\*\* "It's banging again\."$/u],
  ["an open item with its own date", { body: '## Asked for\n\n- [ ] **2026-12-30 10:00 UTC, Rosa:** "Quiet, please."\n' }, undefined, /^- \[ \] \*\*2026-12-30 10:00 UTC, Rosa:\*\* "Quiet, please\."$/u],
  ["an open item with the date above it", { body: '## Asked for\n\n**2026-12-30 10:00 UTC, Rosa:**\n- [ ] quiet nights\n' }, undefined, /^- \[ \] \*\*2026-12-30 10:00 UTC:\*\* quiet nights$/u],
  ["the title of a card the person started", { initiated_by: "operator", body: "It bangs." }, undefined, /UTC:\*\* Stop the boiler banging at night$/u],
  ["nothing of a card an agent started", { initiated_by: "agent", body: "It bangs." }, undefined, null],
]) {
  test(`a fold puts ${name} under the older card's asks, once even when it is sent again`, async () => {
    const here = await desk()
    const env = await registered([["home", here]])
    await card(here, "house/noise", { title: "Boiler is quiet" })
    commitAll(here)
    const [found] = (await call(here, "task_create", { ...NEW, ...made }, env)).cards_already_there.cards
    const fold = { ...found.update, ...(asked && { asked }) }
    const failMv = (command, args, options) => args.includes("mv") ? { status: 1, stdout: "", stderr: "busy" } : spawnSync(command, args, options)
    await assert.rejects(TOOL_IMPLS.task_update({ deskRoot: here, input: fold, env, spawnGit: failMv, schedulePush() {} }), /Send the same call again/u)
    await call(here, "task_update", fold, env)
    const asks = ASKS((await readFront(path.join(here, "house/noise/task.md"))).content)
    assert.equal(asks.length, expected === null ? 0 : 1)
    if (expected !== null) assert.match(asks[0], expected)
  })
}

for (const [name, status, extra] of [["a finished card", "done", {}], ["a card the call cancels", "processing", { status: "cancelled" }], ["an open card", "processing", {}]]) {
  test(`an ask sent with the fold of ${name} goes on the card that stays, also when its words were asked there before`, async () => {
    const here = await desk()
    await card(here, "house/noise", { title: "Boiler is quiet", body: '## Asked for\n\n- [x] **2026-01-01 10:00 UTC, Rosa:** "Is it fixed?"\n- [ ] **2026-01-02 10:00 UTC, Rosa:** "Is it fixed?"\n' })
    await card(here, "house/twin", { title: "Quiet boiler", status })
    await TOOL_IMPLS.task_update({ deskRoot: here, input: { track: "house", slug: "twin", into_task: "noise", asked: { words: "Is it fixed?", who: "Rosa" }, ...extra } })
    assert.equal(ASKS((await readFront(path.join(here, "house/noise/task.md"))).content).length, 2)
    assert.equal(await exists(path.join(here, "house/twin")), false)
  })
}

for (const asked of [undefined, null]) {
  test(`a fold with asked ${asked} keeps an ask that only begins like one already there`, async () => {
    const here = await desk()
    await card(here, "house/noise", { title: "Boiler is quiet", body: "## Asked for\n\n- [ ] **2026-12-30, Rosa:** quiet nights\n" })
    await card(here, "house/twin", { title: "Quiet boiler", body: "## Asked for\n\n- [ ] **2026-12-30, Rosa:** quiet\n" })
    await TOOL_IMPLS.task_update({ deskRoot: here, input: { track: "house", slug: "twin", into_task: "noise", asked } })
    assert.deepEqual(ASKS((await readFront(path.join(here, "house/noise/task.md"))).content), ["- [ ] **2026-12-30, Rosa:** quiet nights", "- [ ] **2026-12-30, Rosa:** quiet"])
  })
}

for (const [rel, status] of [["house/_archive/twin", "processing"], ["house/twin", "bogus"]]) {
  test(`a fold of ${rel} refused for the status ${status} saves no ask`, async () => {
    const here = await desk()
    await card(here, "house/noise", { title: "Boiler is quiet" })
    await card(here, rel, { title: "Quiet boiler", status: "done" })
    const before = await fs.readFile(path.join(here, "house/noise/task.md"), "utf8")
    await assert.rejects(TOOL_IMPLS.task_update({ deskRoot: here, input: { track: "house", slug: "twin", into_task: "noise", status, asked: { words: "Is it fixed?", who: "Rosa" } } }), /status/u)
    assert.equal(await fs.readFile(path.join(here, "house/noise/task.md"), "utf8"), before)
  })
}

test("a fold refused after its ask is saved says the ask is there", async () => {
  const here = await desk()
  await card(here, "house/noise", { title: "Boiler is quiet" })
  await card(here, "house/twin", { title: "Quiet boiler", status: "done" })
  const fold = { track: "house", slug: "twin", into_task: "noise", asked: { words: "Is it fixed?", who: "Rosa" }, correct: [{ wrong: "not there", right: "y", checked: "c" }] }
  await assert.rejects(TOOL_IMPLS.task_update({ deskRoot: here, input: fold }), /without `asked`: noise already has the ask/u)
  assert.equal(ASKS((await readFront(path.join(here, "house/noise/task.md"))).content).length, 1)
})

test("a name that begins with Am or Pm isn't read as the half of the day", () => {
  for (const name of ["Amy", "Pmela"]) assert.equal(askedFor(`## Asked for\n\n- [ ] **2026-01-02 12:30 UTC ${name}:** x\n`).on, Date.parse("2026-01-02T12:30Z"))
  assert.equal(askedFor("## Asked for\n\n- [ ] **2026-01-02 12:30 Amy:** x\n").on, Date.parse("2026-01-02 12:30"))
})

test("a pause sent with a fold is kept with its reason on the card that stays", async () => {
  const here = await desk()
  await card(here, "house/noise", { title: "Boiler is quiet" })
  await card(here, "house/twin", { title: "Quiet boiler" })
  const answer = await TOOL_IMPLS.task_update({ deskRoot: here, input: { track: "house", slug: "twin", into_task: "noise", status: "paused", pause_reason: { operator_words: "Leave the boiler until the spring." } } })
  assert.match(JSON.stringify((await readFront(path.join(here, "house/noise/task.md"))).data.pause_reason), /until the spring/u)
  assert.doesNotMatch(JSON.stringify(answer), /was not recorded|no reason/u)
})

test("a card another session makes during the look is never overwritten", async () => {
  const here = await desk()
  const file = path.join(here, NEW.track, NEW.slug, "task.md")
  const during = async () => { await card(here, `${NEW.track}/${NEW.slug}`, { title: "Theirs" }) }
  const made = await task_create({ deskRoot: here, input: NEW, cardsFirst: during })
  assert.equal(made.path, "house/quiet-boiler-2/task.md")
  assert.match(await fs.readFile(file, "utf8"), /Theirs/u)
})

test("a card in an archived track of the new card's own name is moved out alone, since that track is live again", async () => {
  const here = await desk()
  const env = await registered([["home", here]])
  await card(here, "_archive/house/noise", { title: "Boiler is quiet", status: "done" })
  const [found] = (await call(here, "task_create", NEW, env)).cards_already_there.cards
  assert.match(found.update, /mv _archive\/house\/noise house\/noise/u)
})

const HEARD = "## Steps\n\n| Step | Depends on | Repo | State | Evidence |\n|---|---|---|---|---|\n| bleed | — | — | delivered | Rosa heard nothing |\n"

for (const [rel, status] of [["shop/old", "processing"], ["shop/old", "done"], ["shop/_archive/old", "done"]]) for (const onGit of [false, true]) {
  test(`an ask under the title of the ${status} card at ${rel}${onGit ? ", on Git," : ""} makes its own card, with that one unchanged and shown first`, async () => {
    for (const [title, said, body] of [
      ["The badges are printed", "Do not print the blue badges.", "Print the blue badges."],
      ["The scale is right", "Calibrate scale 24-B.", "Calibrate scale 24."],
      ["The boiler is quiet", "Stop the boiler banging.", "Stop the boiler banging."],
    ]) {
      const here = await desk()
      const env = await registered([["home", here]])
      const old = await card(here, rel, { title, status, body: `${said}\n\n${HEARD}` })
      if (onGit) commitAll(here)
      const before = await fs.readFile(old)
      const answer = await call(here, "task_create", { track: "shop", slug: "new", title, body, status: "processing" }, env)
      assert.deepEqual([answer.status, answer.path], ["created", "shop/new/task.md"])
      assert.deepEqual(await fs.readFile(old), before)
      assert.equal(await exists(path.join(path.dirname(old), "log.md")), false)
      const [first] = answer.cards_already_there.cards
      assert.deepEqual([first.path, first.update.into_task], [`${rel}/task.md`, "old"])
      assert.match(JSON.stringify(await call(here, "desk_status", {}, env)), /shop\/new|"new"/u)
    }
  })
}

test("the same call sent twice is answered with the card that's there, unchanged, and any difference makes a card", async () => {
  for (const where of ["this", "another"]) for (const more of [{}, { body: "Rosa heard it again.\n\n## Notes\n\nTuesday.\n", steps: [{ id: "bleed" }], intake_proposal: { outcome: "Rosa sleeps through" } }]) {
    const [here, other] = [await desk(), await desk()]
    const env = await registered([["home", here], ["reports", other]])
    const root = where === "this" ? here : other
    const ask = { ...NEW, ...more, ...(where === "another" && { desk: other }) }
    await call(here, "task_create", ask, env)
    const file = path.join(root, "house/quiet-boiler/task.md")
    const before = await fs.readFile(file)
    const set = []
    const focus = { get: () => null, declared: () => false, set: (target) => set.push(target) }
    const twice = await call(here, "task_create", { ...ask, focus: true }, env, { focus })
    assert.deepEqual([twice.status, twice.path, twice.focused], ["already_there", "house/quiet-boiler/task.md", where === "this" ? true : undefined])
    assert.equal(set.length, where === "this" ? 1 : 0)
    assert.deepEqual(await fs.readFile(file), before)
    assert.equal(await exists(path.join(root, "house/quiet-boiler-2")), false)
    for (const [index, change] of [{ title: NEW.title.toUpperCase() }, { body: `${more.body ?? ""}\nNot on Tuesday.` }, { slug: "boiler" }].entries()) {
      assert.equal((await call(here, "task_create", { ...ask, ...change }, env)).status, "created", String(index))
    }
    assert.deepEqual(await fs.readFile(file), before)
  }
})

test("the same call after its card is finished or archived makes a new card, with that one shown first", async () => {
  for (const archive of [false, true]) {
    const here = await desk()
    const env = await registered([["home", here]])
    const ask = { ...NEW, body: "Rosa heard it again." }
    await call(here, "task_create", ask, env)
    const file = path.join(here, "house/quiet-boiler/task.md")
    await fs.writeFile(file, (await fs.readFile(file, "utf8")).replace("status: drafting", "status: done"))
    if (archive) {
      await fs.mkdir(path.join(here, "house/_archive"))
      await fs.rename(path.dirname(file), path.join(here, "house/_archive/quiet-boiler"))
    }
    const again = await call(here, "task_create", ask, env)
    assert.deepEqual([again.path, again.cards_already_there.cards[0].path], ["house/quiet-boiler-2/task.md", `house/${archive ? "_archive/" : ""}quiet-boiler/task.md`])
  }
})

const TABLE = "| Colour | Litres |\n|---|---|\n| green | 2 |"
const RESOURCES = "## Resources\n\nMind the ladder.\n\n| Exact resource / generation identity | Owning task / attempt / generation | Active writers / consumers | Intended disposition | Evidence pointer | Terminal disposition details |\n|---|---|---|---|---|---|\n| folder:shed:/srv/paint | step a | — | remove | — | — |\n\nIt goes back on Friday."
const OWN_STEPS = STEPS([["a", "pending"]]).replace("## Steps\n", "## Steps\n\nSam says hurry.\n")
for (const [name, body, words, steps = [{ id: "a", state: "blocked", reason: "The brush is lost" }, { id: "b" }]] of [
  ["no heading", "Sam, again: the fence is still bare", ["the fence is still bare"]],
  ["text between the heading and the table, and after it", `${OWN_STEPS}\nThe gate too, please.`, ["Sam says hurry", "The gate too"]],
  ["a table of the person's own", `Sam wants this:\n\n${TABLE}`, ["Sam wants this", "| green | 2 |"]],
  ["only a table of the person's own", TABLE, ["| green | 2 |"]],
  ["text around a Resources table", RESOURCES, ["Mind the ladder", "back on Friday"]],
  ["a quoted file", "Sam's list:\n\n```\n# Fence\n```", ["```\n# Fence\n```"]],
  ["a Steps section Desk can't read", `## Steps\n\n${TABLE}`, ["**Steps**", "| green | 2 |"], null],
]) {
  test(`every word reaches the card by fold, from a body with ${name}`, async () => {
    const here = await desk()
    const env = await registered([["home", here]])
    const first = { track: "garden", slug: "fence", title: "The back fence is painted", body: "Sam: paint the fence", steps: [{ id: "a" }] }
    await call(here, "task_create", first, env)
    const ask = { ...first, slug: "fence-again", title: "Fence still bare", body, steps: steps ?? undefined }
    const made = await call(here, "task_create", ask, env)
    const answer = await call(here, "task_update", made.cards_already_there.cards[0].update, env)
    const log = await fs.readFile(path.join(here, "garden/fence/log.md"), "utf8")
    if (steps) assert.match(log, /a \(blocked; .*The brush is lost/u)
    for (const word of words) assert.ok(log.includes(word), `${word}\n${log}`)
    assert.doesNotMatch(log, /Depends on|folder:shed/u)
    if (steps) {
      assert.match((await readFront(path.join(here, "garden/fence/task.md"))).content, /\| a \|[^\n]*\| pending \|(?![\s\S]*\| b \|)/u)
      assert.match(JSON.stringify(answer), /"steps_not_added":"a, b: /u)
    }
    if (body === RESOURCES) assert.match(answer.stayed_behind, /`## Resources`/u)
  })
}

test("a finished card that says nothing is left to do gives way to what was asked", async () => {
  const here = await desk()
  const env = await registered([["home", here]])
  const file = await card(here, "house/noise", { title: "Boiler is quiet", status: "done" })
  await fs.writeFile(file, (await fs.readFile(file, "utf8")).replace("Look again on Monday.", "None. This task is done and waits on nobody."))
  await call(here, "task_update", (await call(here, "task_create", NEW, env)).cards_already_there.cards[0].update, env)
  assert.match((await readFront(file)).content, /^\*\*Next step:\*\* Asked for again on \d{4}-\d\d-\d\d: see why it isn't done, or what didn't hold, before going on\.$/mu)
})

test("a fold says what stays on the folded card alone", async () => {
  const here = await desk()
  const env = await registered([["home", here]])
  await card(here, "house/noise", { title: "Boiler is quiet" })
  const [found] = (await call(here, "task_create", { ...NEW, requester: "Rosa", body: `${"It bangs. ".repeat(400)}Ask Sam.` }, env)).cards_already_there.cards
  const answer = await call(here, "task_update", { ...found.update, note: "Rosa rang", return_reason: "agent_error" }, env)
  assert.match(answer.stayed_behind, /merged-task\.md: the end of its text, `requester`, `note`\. Send noise/u)
  assert.match(answer.return_note, /not used/u)
  assert.equal(await exists(path.join(here, /at (\S+merged-task\.md)/u.exec(answer.stayed_behind)[1])), true)
})

test("a card with the same title in an archived track is shown first too", async () => {
  const here = await desk()
  const env = await registered([["home", here]])
  await card(here, "_archive/house/night-noise", { title: NEW.title, status: "done" })
  for (let n = 0; n < 12; n++) await card(here, `garden/boiler-${n}`, { title: `Boiler banging at night ${n}`, outcome: "Stop the boiler banging at night." })
  const answer = await call(here, "task_create", NEW, env)
  assert.deepEqual([answer.status, answer.cards_already_there.cards[0].path], ["created", "_archive/house/night-noise/task.md"])
})

test("a title with no letters or digits is nobody's own title", async () => {
  const here = await desk()
  await card(here, "house/one", { title: '"???"' })
  assert.equal((await call(here, "task_create", { track: "house", slug: "two", title: "!!!" }, await registered([["home", here]]))).status, "created")
})

for (const taken of ["house/quiet-boiler", "house/_archive/quiet-boiler", "_archive/house/quiet-boiler", "_archive/house/_archive/quiet-boiler"]) test(`a name that ${taken} has is not used again: the card gets the next free one, on this desk or another`, async () => {
  for (const where of ["this", "another"]) {
    const [here, other] = [await desk(), await desk()]
    const env = await registered([["home", here], ["reports", other]])
    const root = where === "this" ? here : other
    const file = await card(root, taken, { title: "Boiler service papers", status: taken.includes("_archive") ? "done" : "processing" })
    await card(root, "house/quiet-boiler-2", { title: "Shelves" })
    const before = await fs.readFile(file, "utf8")
    const focus = { get: () => null, declared: () => false, set: () => assert.fail("a call that named another card can't focus this one") }
    const answer = await call(here, "task_create", { ...NEW, focus: true, ...(where === "another" && { desk: other }) }, env, { focus })
    assert.deepEqual([answer.status, answer.path], ["created", "house/quiet-boiler-3/task.md"])
    assert.match(answer.name_note, /^Use the name in `path` from here on/u)
    assert.match(answer.focus_note, where === "this" ? /task_focus \{"track":"house","slug":"quiet-boiler-3"\}/u : /can't focus a card on another desk/u)
    assert.equal(await fs.readFile(file, "utf8"), before)
    const shown = answer.cards_already_there.cards.find(({ title }) => title === "Boiler service papers")
    assert.match(JSON.stringify(shown.update), /quiet-boiler-3.*into_task/u)
  }
})

test("each card is read for its title, status, outcome and delivered steps, and one that can't be read is said to be missing", async () => {
  const here = await desk()
  const write = async (rel, text) => {
    await fs.mkdir(path.join(here, rel), { recursive: true })
    await fs.writeFile(path.join(here, rel, "task.md"), text)
  }
  const front = (rest) => `---\ntitle: Warm hall\nstatus: processing\n${rest}---\n\n`
  await write("house/heading", `${front("updated: 2026-01-02\n")}## Outcome\n\nThe hall is\nwarm by seven.\n**Next step:** Ring Sam.\n\n${STEPS([["bleed", "delivered", PROOF], ["valve", "pending"]])}`)
  await write("house/label", `${front('updated: "yesterday"\n')}- **Outcome:** The hall is dry.\n\n## Outcome\n\n## Notes\n\nLater.\n`)
  await write("house/prose", `${front("updated: 2026-99-99\n")}**Next step:** Ring Sam.\n\n## Progress log\n\nRang twice.\n\n## What she said\n\n| a |\n\nIt is cold.\nVery.\n`)
  await write("house/empty-outcome", `${front("")}## Outcome\n`)
  await write("house/broken", "---\ntitle: [Warm\n---\n\nStill cold.\n")
  await write("house/_archive/moved-on", "---\ntitle: Moved\nstatus: cancelled\nmerged_into: flat/hall in /desks/flat\n---\n")
  await write("_archive/old/long", `${front("")}${"word ".repeat(20000)}`)
  await fs.mkdir(path.join(here, "house/notes"), { recursive: true })
  const read = (base) => {
    const posted = []
    postCards(base, { postMessage: (message) => posted.push(message) })
    return { posted, unread: posted.at(-1).unread, cards: new Map(posted.flatMap((message) => message.cards).map((entry) => [entry.slug, entry])) }
  }
  const { cards, unread } = read(here)
  assert.equal(unread, false)
  assert.deepEqual(Object.fromEntries([...cards].filter(([slug]) => slug !== "long").map(([slug, { title, updated, outcome, delivered }]) => [slug, [title, updated, outcome, delivered]])), {
    heading: ["Warm hall", "2026-01-02T00:00:00.000Z", "The hall is warm by seven.", ["bleed"]],
    label: ["Warm hall", "yesterday", "The hall is dry.", []],
    prose: ["Warm hall", "", "It is cold. Very.", []],
    "empty-outcome": ["Warm hall", "", "", []],
    broken: ["broken", "", "Still cold.", []],
  })
  assert.deepEqual([cards.get("long").archived, cards.get("long").trackArchived], [false, true])

  await fs.mkdir(path.join(here, "house/no-file/task.md"), { recursive: true })
  for (let n = 0; n < 120; n++) await card(here, `garden/plant-${n}`, { title: `Plant ${n}` })
  const second = read(here)
  assert.deepEqual([second.unread, second.cards.size, second.posted.length], [true, 126, 2], "the others are still read, a hundred at a time")
  assert.equal(read(path.join(here, "gone")).unread, true)
  const reading = startReading(here)
  assert.deepEqual([await reading.ended, reading.cards.length], [true, 126], "the same on a thread of its own")
})

test("trouble in the look is named and the call goes on, but a cancelled call ends", async () => {
  const here = await desk()
  const env = await registered([["home", here]])
  const look = (more) => cardsFirst({ deskRoot: here, person: null, input: NEW, env, ...more })
  await card(here, "house/noise", { title: "Boiler is quiet" })
  const noList = (await look({ env: await registered([["home", here]]), stat: () => new Promise(() => {}) }))(NEW.slug)
  assert.deepEqual([noList.cards.length, noList.desks_not_read], [1, ["the other registered desks (the list of them did not answer in time)"]])

  const found = (...cards) => () => ({ cards, ended: Promise.resolve(true) })
  const old = { track: "old", slug: "noise", rel: "_archive/old/noise/task.md", title: "Boiler is quiet", status: "", trackArchived: true }
  const part = (await look({ read: found(old) }))(NEW.slug)
  assert.deepEqual(part.desks_not_read, ["home (part of it couldn't be read)"])
  assert.equal(part.cards[0].status, "no status, archived")
  assert.match(part.cards[0].update, /Bring the track's folder out of _archive\. Then call task_update/u, "a command that could miss cards isn't given")

  const many = Array.from({ length: 12 }, (_, n) => ({ track: "house", slug: `room-${n}`, rel: `house/room-${n}/task.md`, title: `Room ${n}`, status: "" }))
  assert.match((await look({ read: found(...many) }))(NEW.slug).other_open_cards.cards[0], /^room-\d+ \(status missing\): Room/u)

  const failed = ["the cards already there (looking for them failed)"]
  assert.deepEqual((await look({ stat: () => { throw new Error("no such call") } }))(NEW.slug).desks_not_read, failed)
  const unusable = (await look({ read: () => ({ cards: [{ ...old, rel: undefined }], ended: Promise.resolve(false) }) }))(NEW.slug)
  assert.deepEqual(unusable, { desks_not_read: failed })

  const cancel = new AbortController()
  const read = () => {
    cancel.abort()
    return { cards: [], ended: new Promise(() => {}) }
  }
  await assert.rejects(look({ read, signal: cancel.signal }), { name: "AbortError" })
})

const noCommit = (command, args, options) => (args.includes("commit") || args.includes("commit-tree") ? { status: 1, stdout: "", stderr: "busy" } : spawnSync(command, args, options))
test("a fold whose older card isn't committed stops with the new card live; `allow_dirty` goes along to bring it back", async () => {
  const here = await desk()
  const env = await registered([["home", here]])
  await card(here, "house/_archive/noise", { title: "Boiler is quiet", status: "done" })
  commitAll(here)
  const [found] = (await call(here, "task_create", FOLDED, env)).cards_already_there.cards
  const answer = await TOOL_IMPLS.task_update({ deskRoot: here, input: { ...found.update, allow_dirty: true }, env, spawnGit: noCommit, schedulePush() {} })
  assert.match(answer.next, /Then send the same call again: quiet-boiler is still a card of its own\.$/u)
  assert.ok(await exists(path.join(here, "house/quiet-boiler/task.md")))
})

test("the same call after a save that failed says the card isn't committed, and the call it gives commits it", async () => {
  const here = await desk()
  const env = await registered([["home", here]])
  await card(here, "garden/fence", { title: "The fence is painted" })
  commitAll(here)
  await task_create({ deskRoot: here, input: NEW, env, spawnGit: noCommit, schedulePush() {} })
  const twice = await call(here, "task_create", NEW, env)
  await call(here, "desk_save", JSON.parse(/desk_save (\{.*\})\.$/u.exec(twice.not_saved)[1]), env)
  assert.equal((await call(here, "task_create", NEW, env)).not_saved, undefined)
  assert.match((await task_create({ deskRoot: here, input: { ...NEW, slug: "other" }, env, spawnGit: noCommit, schedulePush() {} })).path, /other/u)
  const there = await desk()
  const both = await registered([["home", there], ["house", here]])
  assert.match((await call(there, "task_create", { ...NEW, slug: "other", desk: here }, both)).not_saved, /\}, from a session on that desk\.$/u)
})

test("code that asks for the focus under a taken name is told which card to focus", async () => {
  const here = await desk()
  await card(here, "house/quiet-boiler", { title: "Boiler papers" })
  assert.match((await task_create({ deskRoot: here, input: { ...NEW, focus: true } })).focus_note, /^Call task_focus \{"track":"house","slug":"quiet-boiler-2"\} now/u)
})

test("a fold on another desk names that desk, and says all a step it didn't add said", async () => {
  const [here, other] = [await desk(), await desk()]
  const env = await registered([["home", here], ["reports", other]])
  await card(other, "house/noise", { title: "Boiler is quiet", body: STEPS([["valve", "pending"]]) })
  await call(here, "task_create", { ...NEW, desk: other, steps: [{ id: "bleed" }, { id: "fit", depends_on: ["bleed"], repo: "widgets" }] }, env)
  const answer = await call(here, "task_update", { desk: other, track: "house", slug: NEW.slug, into_task: "noise" }, env)
  assert.match(answer.kept_task.steps_not_added, new RegExp(`task_update \\{"desk":${JSON.stringify(other).replace(/[\\/.]/gu, "\\$&")}`, "u"))
  assert.match(await fs.readFile(path.join(other, "house/noise/log.md"), "utf8"), /fit \(in widgets; after bleed\)/u)
})

test("a card with no title folds under its name, and an empty next step is refused with that card still live", async () => {
  const here = await desk()
  await card(here, "house/noise", { title: "Boiler is quiet" })
  const file = await card(here, "house/twin", { title: "x" })
  await fs.writeFile(file, (await fs.readFile(file, "utf8")).replace("title: x\n", ""))
  const fold = { track: "house", slug: "twin", into_task: "noise" }
  await assert.rejects(TOOL_IMPLS.task_update({ deskRoot: here, input: { ...fold, next_step: " " } }), /next_step/u)
  assert.ok(await exists(file))
  await TOOL_IMPLS.task_update({ deskRoot: here, input: fold })
  assert.match(await fs.readFile(path.join(here, "house/noise/log.md"), "utf8"), /"twin", asked 2026-01-01, was folded/u)
})

test("a step another session added meanwhile is left as it is; the others arrive with all they said", async () => {
  const here = await desk()
  const file = await card(here, "house/noise", { title: "Boiler is quiet", body: STEPS([["bleed", "in progress", "Sam is on it"]]) })
  const step = (id) => ({ id, state: "pending", depends_on: [], repo: null, evidence: "" })
  await task_update({ deskRoot: here, input: { track: "house", slug: "noise", log: "Asked again." }, carriedSteps: [step("bleed"), { ...step("fit"), repo: "widgets", state: "in progress", evidence: "ordered" }, { ...step("order"), repo: "widgets", state: "delivered", evidence: PROOF }] })
  const { content } = await readFront(file)
  assert.match(content, /\| bleed \|[^\n]*\| in progress \| Sam is on it \|/u)
  assert.match(content, /\| fit \|[^\n]*\| widgets \| in progress \| ordered \|/u)
  assert.match(content, /\| order \|/u)
})

test("a card sent back with a step says so on a delivered one, whose old proof would deliver it again, and on no other", async () => {
  const here = await desk()
  const file = await card(here, "house/noise", { title: "Boiler is quiet", status: "done", body: STEPS([["bleed", "blocked", "no key"], ["valve", "delivered", PROOF]]) })
  await TOOL_IMPLS.task_update({ deskRoot: here, input: { track: "house", slug: "noise", status: "processing", return_reason: "agent_error", step: { id: "bleed", state: "in progress" } } })
  assert.match((await readFront(file)).content, /\| bleed \|[^\n]*\| in progress \| — \|/u)
  await TOOL_IMPLS.task_update({ deskRoot: here, input: { track: "house", slug: "noise", return_reason: "agent_error", step: { id: "valve", state: "in progress" } } })
  assert.match((await readFront(file)).content, /\| valve \|[^\n]*\| in progress \| sent back: agent_error \|/u)
})

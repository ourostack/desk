// task_create shows the cards already there before it makes a new one, so asking for something again goes back to its card.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { promises as fs, realpathSync } from "node:fs"
import { spawnSync } from "node:child_process"
import * as path from "node:path"
import { callTool, TOOL_IMPLS } from "../../../../../plugins/desk/mcp/src/server.js"
import { task_create } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { cardsFirst } from "../../../../../plugins/desk/mcp/src/tools/cards-first.js"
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

test("the first call makes nothing and shows the cards; the same call again makes the card", async () => {
  const here = await desk()
  const env = await registered([["home", here]])
  await card(here, "house/heating-noise", { title: "Heating is silent overnight", outcome: "Nobody is woken by the boiler." })
  const focus = { set: () => assert.fail("nothing to focus yet"), get: () => null }
  const shown = await call(here, "task_create", { ...NEW, focus: true }, env, { focus })
  assert.equal(shown.status, "not_created")
  assert.equal(shown.focused, undefined)
  assert.deepEqual(shown.cards, [{
    desk: "home", path: "house/heating-noise/task.md", status: "processing", title: "Heating is silent overnight",
    outcome: "Nobody is woken by the boiler.", update: { track: "house", slug: "heating-noise" },
  }])
  assert.equal(await exists(path.join(here, NEW.track, NEW.slug)), false)

  assert.equal((await call(here, "task_create", NEW, env)).status, "created")
  assert.ok(await exists(path.join(here, NEW.track, NEW.slug, "task.md")))
})

test("with no other card anywhere the card is made straight away, and code that imports task_create is never stopped", async () => {
  const here = await desk()
  assert.equal((await call(here, "task_create", NEW, await registered([["home", here]]))).status, "created")
  assert.equal((await task_create({ deskRoot: here, input: { ...NEW, slug: "second" } })).status, "created")
})

test("a call that can't be made is refused before any card is shown", async () => {
  const here = await desk()
  const env = await registered([["home", here]])
  await card(here, "house/heating-noise", { title: "Heating" })
  const result = await callTool({ deskRoot: here, name: "task_create", input: { ...NEW, status: "someday" }, env })
  assert.equal(result.isError, true)
  assert.equal((await call(here, "task_create", NEW, env)).status, "not_created")
})

test("the list is shown again once the last showing is old", async () => {
  const here = await desk()
  const env = await registered([["home", here]])
  await card(here, "house/heating-noise", { title: "Heating" })
  const ask = (now) => cardsFirst({ deskRoot: here, person: null, input: NEW, env, now })
  assert.equal((await ask(0)).answer.status, "not_created")
  assert.equal((await ask(60 * 60 * 1000)).answer.status, "not_created")
  assert.equal((await ask(61 * 60 * 1000)).answer, undefined)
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
  const { cards, other_open_cards: others } = await call(here, "task_create", NEW, env)
  assert.equal(cards.length, 10)
  assert.deepEqual(cards.slice(0, 3).map(({ title }) => title).sort(), ["Banging boiler at night", "Boiler banging", "Boiler serviced"])
  const inTrack = [...cards.filter((entry) => entry.path.startsWith("house/room-")).map((entry) => entry.update.slug), ...others.cards.map((line) => /^[\w-]+/u.exec(line)[0])]
  assert.deepEqual(inTrack.sort(), Array.from({ length: 11 }, (_, n) => `room-${n}`).sort(), "each open card of the track once, and no finished one")
  assert.ok(others.cards.every((line) => /^room-(\d+): Paint room \1$/u.test(line) || line === "room-0 (paused): Paint room 0 green as everyone agreed…"), others.cards.join("\n"))
  assert.ok(others.cards.some((line) => line.includes("(paused)")))
  assert.match(others.how, /at house\/<slug>\/task\.md\. .*\{"track":"house","slug":"<slug>"\}/u)
  const by = (title) => cards.find((entry) => entry.title === title)
  assert.deepEqual(by("Boiler serviced").update, { track: "house", slug: "boiler-service", unarchive: true, status: "processing", return_reason: "agent_error" })
  assert.equal(by("Boiler serviced").status, "done, archived")
  assert.deepEqual(by("Banging boiler at night"), {
    desk: "reports", path: path.join(other, "flat/noise/task.md"), status: "done", title: "Banging boiler at night",
    update: { desk: other, track: "flat", slug: "noise", status: "processing", return_reason: "agent_error" },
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
  const { answer } = await cardsFirst({ deskRoot: here, person: "rosa", input: NEW, env })
  assert.equal(answer.cards.length, 1)
  assert.match(answer.cards[0].update, /^This session can't write to the team desk\. Give this to a session there with the person's words, or tell the person if you can't: Its whole track is archived\. .*call task_update \{"track":"old"/su)
})

test("on a Crew desk the track's other cards are said to be in the member's folder", async () => {
  const here = await desk()
  const env = await registered([["home", here]])
  await fs.mkdir(path.join(here, "_meta"), { recursive: true })
  await fs.writeFile(path.join(here, "_meta/crew.json"), JSON.stringify({ version: 1 }))
  await fs.writeFile(path.join(here, "_meta/desks.md"), "| alias | role | identity | desk |\n|---|---|---|---|\n| rosa | member | sample-member | desks/rosa |\n")
  for (let n = 0; n < 12; n++) await card(here, `desks/rosa/house/room-${n}`, { title: `Boiler ${n}` })
  const { answer } = await cardsFirst({ deskRoot: here, person: "rosa", input: NEW, env })
  assert.ok(answer.cards.every((entry) => entry.path.startsWith("desks/rosa/house/")))
  assert.match(answer.other_open_cards.how, /at desks\/rosa\/house\/<slug>\/task\.md\./u)
})

test("the call it gives puts the new words on an archived card of another desk and only the failed step back", async () => {
  const [here, other] = [await desk(), await desk()]
  const env = await registered([["home", here], ["reports", other]])
  const PR = "https://github.com/o/widgets/pull/1"
  await card(other, "flat/_archive/noise", { title: "Boiler is quiet", status: "done", body: `## Steps\n\n| Step | Depends on | Repo | State | Evidence |\n|---|---|---|---|---|\n| fit-valve | — | — | delivered | ${PR} |\n| tell-rosa | fit-valve | — | delivered | ${PR} |\n` })
  commitAll(other)
  const shown = await call(here, "task_create", NEW, env)
  const [found] = shown.cards
  assert.deepEqual(found.delivered_steps, ["fit-valve", "tell-rosa"])
  assert.match(shown.if_it_is_one_of_these, /"step":\{"id":"<the part that failed>","state":"in progress","evidence":"<what they say is wrong>"\}/u)
  await call(here, "task_update", { ...found.update, log: "31 Dec, Rosa: it's banging again", step: { id: "fit-valve", state: "in progress", evidence: "Banging again" } }, env)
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
  const { cards, other_open_cards: others } = await call(here, "task_create", { ...NEW, desk: "reports" }, env)
  assert.equal(cards.find((entry) => entry.desk === "home").update.desk, undefined)
  assert.equal(cards.filter((entry) => entry.desk === "reports").length + others.cards.length, 12)
  assert.ok(others.how.includes(JSON.stringify({ desk: other, track: "house", slug: "<slug>" })), others.how)
  assert.ok(others.how.includes(path.join(other, "house")), others.how)
  assert.equal((await call(here, "task_create", { ...NEW, desk: "reports" }, env)).status, "created")
  assert.ok(await exists(path.join(other, NEW.track, NEW.slug, "task.md")))
})

test("a desk that is missing, unreadable or slow is named, and the call goes on without it", async () => {
  const [here, other, slow] = [await desk(), await desk(), await desk()]
  const env = await registered([["home", here], ["gone", path.join(other, "nowhere")], ["slow", slow]])
  const made = await call(here, "task_create", NEW, env)
  assert.equal(made.status, "created")
  assert.equal(made.desks_not_read.length, 1)
  assert.match(made.desks_not_read[0], /^gone \(/u)

  const read = (target) => (target.name === "slow" ? { cards: [{ track: "a", slug: "b", title: "Boiler", status: "processing", rel: "a/b/task.md" }], ended: new Promise(() => {}) } : { cards: [], ended: Promise.resolve() })
  const started = Date.now()
  const { answer } = await cardsFirst({ deskRoot: here, person: null, input: { ...NEW, slug: "another" }, env, read, readMs: 50 })
  assert.ok(Date.now() - started < 1500)
  assert.deepEqual(answer.cards.map((entry) => entry.title), ["Boiler"], "what was read in time is still shown")
  assert.ok(answer.desks_not_read.some((line) => line.startsWith("slow (")))

  const failed = await cardsFirst({ deskRoot: here, person: null, input: { ...NEW, slug: "third" }, env, read: () => { throw new Error("no reader") } })
  assert.equal(failed.answer, undefined)
  assert.match(failed.notRead.join(), /home \(/u)
})

test("a name or an outcome that carries a secret's value isn't shown", async () => {
  const here = await desk()
  const env = await registered([["home", here]])
  await card(here, "house/router", { title: "set pw hunter2", outcome: "Guests join with set pw hunter2: always." })
  for (let n = 0; n < 10; n++) await card(here, `flat/boiler-${n}`, { title: `Boiler ${n}` })
  await card(here, "house/older", { title: "set pw hunter2", updated: "2025-01-01" })
  assert.doesNotMatch(JSON.stringify(await call(here, "task_create", NEW, env)), /hunter2/u)
})

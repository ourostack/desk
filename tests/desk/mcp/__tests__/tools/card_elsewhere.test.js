// #3845: a card tool that finds no card says which other desk on this machine has it, or which desks it looked on.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { promises as fs, realpathSync } from "node:fs"
import * as path from "node:path"
import { callTool } from "../../../../../plugins/desk/mcp/src/server.js"
import { withCardElsewhere } from "../../../../../plugins/desk/mcp/src/tools/card-elsewhere.js"
import { mkTempDeskRoot } from "./_helpers.js"

const CARD = "---\nschema_version: 1\ntitle: Work\nstatus: processing\ncreated: 2026-01-01\nupdated: 2026-01-01\n---\n\n# Work\n"
const desk = async () => realpathSync(await mkTempDeskRoot())
const table = (kind, rows) => `| ${kind} | local path | repo |\n|---|---|---|\n${rows.map(([name, where]) => `| ${name} | ${where} | sample/${name} |`).join("\n")}\n\n`

async function card(root, ...segments) {
  const folder = path.join(root, ...segments)
  await fs.mkdir(folder, { recursive: true })
  await fs.writeFile(path.join(folder, "task.md"), CARD)
  return path.join(folder, "task.md")
}

async function registered({ solo, crew = [] }) {
  const home = await desk()
  const file = path.join(home, "desks.md")
  await fs.writeFile(file, table("desk", solo) + table("crew", crew))
  return { ...process.env, HOME: home, DESK_REGISTRY: file, DESK_IDENTITY: "sample-member", DESK_PERSON: "" }
}

async function refused(deskRoot, name, input, env, person = null, statusContext = {}) {
  const result = await callTool({ deskRoot, name, input: { track: "t", slug: "work", ...input }, env, person, statusContext })
  assert.equal(result.isError, true)
  return JSON.parse(result.content[0].text)
}

const CALLS = [
  ["desk_context", {}, "desk_context_card_not_found"],
  ["task_update", { note: "x" }, "task_update_task_does_not_exist_at"],
  ["task_update", { log: "x" }, "task_update_task_does_not_exist_at"],
  ["task_update", { to_slug: "renamed" }, "task_update_move_task_does_not_exist_at"],
  ["task_archive", {}, "task_archive_task_does_not_exist_at"],
]

test("a card on another registered desk is named with that desk and the way to reach it", async () => {
  const [here, other] = [await desk(), await desk()]
  const env = await registered({ solo: [["mine", here], ["reports", other]] })
  const file = await card(other, "t", "work")
  for (const [name, input, code] of CALLS) {
    const answer = await refused(here, name, input, env)
    assert.equal(answer.code, code)
    assert.ok(answer.message.includes(`on the reports desk, at ${file}, not on the mine desk`), answer.message)
    assert.doesNotMatch(answer.message, /not found|does not exist/u)
    if (name === "desk_context") assert.match(answer.message, /Read that file/u)
    else assert.ok(answer.message.includes(`desk: "${other}"`), answer.message)
  }
  assert.equal(await fs.readFile(file, "utf8"), CARD)

  const { desk_root } = JSON.parse((await callTool({ deskRoot: here, name: "task_update", input: { track: "t", slug: "work", note: "x", desk: other }, env })).content[0].text)
  assert.equal(desk_root, other, "the way it names works")
})

test("a Crew card is found in the member's own folder, archived or not, and a solo desk is not offered to a Crew writer", async () => {
  const [here, team] = [await desk(), await desk()]
  await fs.mkdir(path.join(team, "_meta"))
  await fs.writeFile(path.join(team, "_meta", "desks.md"), "| alias | identity | path |\n|---|---|---|\n| sam | sample-member | desks/sam |\n")
  const file = await card(team, "desks", "sam", "t", "_archive", "work")
  const env = await registered({ solo: [["mine", here]], crew: [["team", team]] })
  const crew = (await refused(here, "task_update", { note: "x" }, env)).message
  assert.ok(crew.includes(`on the team desk, at ${file} (archived)`), crew)
  assert.ok(crew.includes(`desk: "${team}"`))
  // `desk` would reach the folder DESK_PERSON names there, not the one the card is in.
  const named = (await refused(here, "task_update", { note: "x" }, { ...env, DESK_PERSON: "samuel" })).message
  assert.ok(named.includes(file), named)
  assert.doesNotMatch(named, /Pass `desk/u)
  // Registered as a solo desk, the Crew would be written at its root.
  const mixed = (await refused(here, "task_update", { note: "x" }, await registered({ solo: [["mine", here], ["team", team]] }))).message
  assert.ok(mixed.includes(file), mixed)
  assert.doesNotMatch(mixed, /Pass `desk/u)

  await card(here, "t", "other")
  const solo = (await refused(team, "task_update", { slug: "other", note: "x" }, env, "sam")).message
  assert.match(solo, /Call task_update on that desk's own Desk server/u)
  assert.doesNotMatch(solo, /Pass `desk/u)
})

test("a card this desk has in another place is named there, not on the other desk that has one like it", async () => {
  const [here, other] = [await desk(), await desk()]
  const env = await registered({ solo: [["mine", here], ["reports", other]] })
  await card(other, "t", "work")
  const live = await card(here, "t", "work")
  const said = async (name, input) => (await refused(here, name, input, env)).message
  assert.equal(await said("task_update", { unarchive: true }), `task_update: Make the same call without \`unarchive\`: this card is on the mine desk and isn't archived, at ${live}.`)

  const archived = await card(here, "t", "_archive", "done")
  const whole = await card(here, "_archive", "old", "work")
  assert.equal(await said("task_archive", { slug: "done", file: "notes.md" }), `task_archive: Bring the task back with task_update and \`unarchive: true\`, then try again: this card is archived on the mine desk, at ${archived}.`)
  assert.ok((await said("task_archive", { track: "old", file: "notes.md" })).includes(`Read ${whole} instead: this card's whole track is archived on the mine desk`))

  // An edit goes ahead in this desk's archive, even when the other desk has a live card at the same address.
  for (const [track, slug, file] of [["t", "done", archived], ["old", "work", whole]]) {
    const theirs = await card(other, track, slug)
    const result = await callTool({ deskRoot: here, name: "task_update", input: { track, slug, note: "Saved here" }, env })
    assert.ok(!result.isError, result.content[0].text)
    assert.match(JSON.parse(result.content[0].text).archived_note, /saved in the archive/u)
    assert.notEqual(await fs.readFile(file, "utf8"), CARD)
    assert.equal(await fs.readFile(theirs, "utf8"), CARD)
  }
})

test("a worktree is not sent to its own primary, and an isolated checkout is not told to pass `desk`", async () => {
  const [here, worktree, other] = [await desk(), await desk(), await desk()]
  const env = await registered({ solo: [["mine", here], ["reports", other]] })
  await card(here, "t", "work")
  const { message } = await refused(worktree, "desk_context", {}, env, null, { root: { worktree: { primary: here } } })
  assert.ok(message.endsWith(`Desk looked on: mine (only its worktree at ${worktree}), reports.`), message)

  await card(other, "t", "elsewhere")
  const isolated = (await refused(here, "task_update", { slug: "elsewhere", note: "x" }, { ...env, DESK_PUBLICATION: "deferred" })).message
  assert.match(isolated, /Call task_update on that desk's own Desk server: this card is on the reports desk/u)
})

test("a card on no desk names the desks looked on and those that could not be read", async () => {
  const [here, other] = [await desk(), await desk()]
  const env = await registered({ solo: [["mine", here], ["reports", other], ["gone", path.join(other, "missing")]] })
  for (const [name, input, code] of CALLS) {
    const answer = await refused(here, name, input, env)
    assert.equal(answer.code, code)
    assert.match(answer.message, /not found at t\/work|does not exist at t\/work/u)
    assert.match(answer.message, /Desk looked on: mine, reports\. It could not look on: gone \(Not on this machine\)\.$/u)
  }
})

test("the first error stands when the card has turned up where the tool looked, and a missing registry leaves only this desk", async () => {
  const here = await desk()
  const { HOME: _, ...env } = await registered({ solo: [["mine", here]] })
  const error = Object.assign(new Error("task_update: task does not exist at t/work"), { code: "task_update_task_does_not_exist_at" })
  const call = { tool: "task_update", deskRoot: here, input: { track: "t", slug: "work" }, env: { ...env, DESK_REGISTRY: path.join(here, "missing.md") } }
  assert.equal((await withCardElsewhere(error, call)).message, `${error.message}. Desk looked on: ${path.basename(here)}.`)
  await card(here, "t", "work")
  assert.equal(await withCardElsewhere(error, call), error)
})

test("a desk that fails or never answers neither fails the call nor holds it", async () => {
  const [here, broken, stuck] = [await desk(), await desk(), await desk()]
  const env = await registered({ solo: [["mine", here], ["broken", broken], ["stuck", stuck]] })
  const error = Object.assign(new Error("task_update: task does not exist at t/work"), { code: "task_update_task_does_not_exist_at" })
  const find = async ({ deskRoot }) => {
    if (deskRoot === here) return null
    if (deskRoot === broken) throw new Error("EIO")
    return new Promise(() => {})
  }
  const started = Date.now()
  const call = { tool: "task_update", deskRoot: here, input: { track: "t", slug: "work" }, env, find }
  const { message } = await withCardElsewhere(error, call)
  assert.ok(Date.now() - started < 5000)
  assert.match(message, /Desk looked on: mine\. It could not look on: broken .*; stuck /u)
  assert.equal(await withCardElsewhere(error, { ...call, env: null }), error, "the first error stands when the lookup itself fails")
  const unrelated = new Error("something else")
  assert.equal(await withCardElsewhere(unrelated, call), unrelated)
})

test("a desk whose folder never answers is left out, and asked only once until it does", async () => {
  const [here, other, dead] = [await desk(), await desk(), await desk()]
  const env = await registered({ solo: [["mine", here], ["reports", other], ["dead", dead]] })
  await card(dead, "t", "work")
  const error = Object.assign(new Error("task_update: task does not exist at t/work"), { code: "task_update_task_does_not_exist_at" })
  let asks = 0
  let answer
  const stat = (folder) => {
    if (folder !== dead) return fs.stat(folder)
    asks += 1
    return new Promise((resolve) => { answer = resolve })
  }
  const say = async () => (await withCardElsewhere(error, { tool: "task_update", deskRoot: here, input: { track: "t", slug: "work" }, env, stat })).message
  for (let i = 0; i < 2; i += 1) assert.match(await say(), /Desk looked on: mine, reports\. It could not look on: dead \(Its folder did not answer in time\)\.$/u)
  assert.equal(asks, 1)
  const registryDead = (file) => file === "/dead/desks.md" ? new Promise(() => {}) : fs.stat(file)
  assert.equal(await withCardElsewhere(error, { tool: "task_update", deskRoot: here, input: { track: "t", slug: "work" }, env: { ...env, DESK_REGISTRY: "/dead/desks.md" }, stat: registryDead }), error)
  answer()
  await new Promise(setImmediate)
  const { message } = await withCardElsewhere(error, { tool: "task_update", deskRoot: here, input: { track: "t", slug: "work" }, env })
  assert.match(message, /on the dead desk/u)
})

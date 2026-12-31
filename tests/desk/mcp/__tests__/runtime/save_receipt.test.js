// The record one task_update leaves for the next (#4405), at the edges the session tests can't reach by timing. What a caller sees is in task_update_answers_in_time.test.js.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { createSaveReceipt } from "../../../../../plugins/desk/mcp/src/runtime/save-receipt.js"
import { withSaveReceipt } from "../../../../../plugins/desk/mcp/src/tools/task-late-save.js"
import { mkTempRoot } from "../_temp_roots.js"

const DAY = 24 * 60 * 60 * 1000
const GONE = 2 ** 30

async function desk() {
  const root = await mkTempRoot("desk-receipt-")
  const stateDir = path.join(root, "late-saves")
  const dir = path.join(root, "work", "slow")
  mkdirSync(dir, { recursive: true })
  const card = path.join(dir, "task.md")
  writeFileSync(card, "# Slow\n")
  const receipt = (key, extra = {}) => createSaveReceipt({ stateDir, key, ...extra })
  // One call through the tool's wrapper; `save` writes and gives the tool's result.
  const update = (saveReceipt, input, save) => withSaveReceipt({ deskRoot: root, input: { track: "work", slug: "slow", ...input }, saveReceipt }, async ({ input: rest }) => {
    saveReceipt.begin("card")
    const result = save?.(rest)
    saveReceipt.wrote("card", "the commit")
    return result ?? { status: "updated" }
  })
  const append = ({ body_append: text }) => writeFileSync(card, `${readFileSync(card, "utf8")}${text}\n`)
  return { root, stateDir, card, receipt, update, append, files: () => readdirSync(stateDir).sort() }
}

const record = (root, fields, extra = {}) => JSON.stringify({ v: 1, at: Date.now(), pid: GONE, ended: false, deskRoot: root, person: "null", places: ["work/slow"], fields, ...extra })
const words = (text) => ({ field: "body_append", text, owner: null, copies: 0 })

test("a call whose caller has given up refuses to begin, whether its time ran out or it was cancelled", async () => {
  const { receipt, stateDir } = await desk()
  const expired = receipt("a")
  assert.equal(expired.expire(45_000).status, "not_saved")
  const cancelled = receipt("b", { signal: AbortSignal.abort() })
  for (const one of [expired, cancelled]) assert.throws(() => one.begin("card"), { code: "task_update_answered_before_writing" })
  assert.equal(existsSync(stateDir), false)
})

test("where no record can be made, a call the idle proxy may stop does not write, and one it can't stop still saves", async () => {
  const { stateDir, receipt } = await desk()
  writeFileSync(stateDir, "a file where the folder goes")
  const shared = receipt("a", { shared: true })
  assert.throws(() => shared.begin("card"), { code: "task_update_record_failed", message: /Nothing was written, because .* got E[A-Z]+\.$/u })
  assert.equal(shared.begun, false)
  const alone = receipt("b")
  alone.begin("card")
  assert.equal(alone.begun, true)
})

test("a failed commit is told to the call sent again, with the reason when there is one", async () => {
  for (const [result, expected] of [
    [{ commit: { status: "failed", reason: "the hook said no" } }, /did not finish \(failed\): the hook said no/u],
    [{ update: { commit: { status: "failed" } } }, /did not finish \(failed\): no reason given/u],
  ]) {
    const { receipt, update, append } = await desk()
    const first = receipt("a")
    await update(first, { body_append: "Once." }, (input) => { append(input); return result })
    first.answeredLate()
    const again = await update(receipt("b"), { body_append: "Once." })
    assert.deepEqual([again.status, again.already_saved], ["already_saved", ["body_append"]])
    assert.match(again.already_saved_problem, expected)
  }
})

test("a call without a task's address goes on to task_update, which says what is wrong with it", async () => {
  const { root, receipt } = await desk()
  const seen = []
  await assert.rejects(withSaveReceipt({ deskRoot: root, input: { log: "words" }, saveReceipt: receipt("a") }, async ({ input }) => { seen.push(input); throw new Error("no address") }), /no address/u)
  assert.deepEqual(seen, [{ log: "words" }])
})

test("records that can't be read, belong to a call still in time, or are more than a day old change nothing", async () => {
  const { root, stateDir, card, receipt, update, append, files } = await desk()
  mkdirSync(stateDir)
  writeFileSync(card, "# Slow\nWords.\n")
  writeFileSync(path.join(stateDir, "broken.json"), "{")
  writeFileSync(path.join(stateDir, "in-time.json"), record(root, [words("Words.")], { pid: process.pid }))
  writeFileSync(path.join(stateDir, "old.json"), record(root, [words("Words.")], { at: Date.now() - DAY - 1000 }))
  const then = new Date(Date.now() - DAY - 1000)
  utimesSync(path.join(stateDir, "old.json"), then, then)
  const mine = receipt("mine")
  const answer = await update(mine, { body_append: "Words." }, append)
  assert.equal(answer.already_saved, undefined, JSON.stringify(answer))
  assert.equal(readFileSync(card, "utf8"), "# Slow\nWords.\nWords.\n")
  mine.heard(true)
  assert.deepEqual(files(), ["broken.json", "in-time.json"], "the old record is dropped")
})

test("a card that is gone holds none of the text an earlier call meant to save", async () => {
  const { root, stateDir, card, receipt, update } = await desk()
  mkdirSync(stateDir)
  writeFileSync(path.join(stateDir, "gone.json"), record(root, [words("Words.")]))
  rmSync(card)
  const answer = await update(receipt("a"), { body_append: "Words." })
  assert.equal(answer.already_saved, undefined, JSON.stringify(answer))
})

test("a record another call has already cleared is left cleared, and only the first word on whether the caller read the answer counts", async () => {
  const { stateDir, receipt, update, append, files } = await desk()
  const first = receipt("a")
  await update(first, { body_append: "Once." }, append)
  first.answeredLate()
  // Told later that the answer went out after all, it still counts as unread.
  first.heard(true)
  assert.deepEqual(files(), ["a.json", "a.late"])
  const second = receipt("b")
  assert.deepEqual((await update(second, { body_append: "Once." })).already_saved, ["body_append"])
  rmSync(path.join(stateDir, "a.json"))
  rmSync(path.join(stateDir, "a.late"))
  second.heard(true)
  second.heard(false)
  assert.deepEqual(files(), [])

  const swept = receipt("c")
  await update(swept, { note: "words" }, () => rmSync(path.join(stateDir, "c.json")))
  assert.deepEqual(files(), [], "a record dropped while its call ran is not made again")
})

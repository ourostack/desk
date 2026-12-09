import { test } from "node:test"
import { strict as assert } from "node:assert"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"

const repoRoot = new URL("../../../../../", import.meta.url)
const read = (file) => readFileSync(new URL(file, repoRoot), "utf8")
const evaluation = () => read("plugins/desk/skills/online-evaluation/SKILL.md")

test("the evaluation skill states its own agreed-horizon or request trigger", () => {
  assert.match(evaluation(), /at an agreed evaluation endpoint or observation horizon, or for a requested work-item evaluation or retrospective/iu)
})

test("the evaluation trigger preserves absent-skill, disabled-recording and collection-authority boundaries on its own owning skill", () => {
  const text = evaluation()
  assert.match(text, /report evaluation unavailable/iu)
  assert.match(text, /invocation grants no collection consent/iu)
  assert.match(text, /this is a trigger, not another engine, store or lifecycle/iu)
})

test("the evaluation reads the factory's job report and never the retired manual ledger", () => {
  const text = evaluation()
  assert.match(text, /Accounting is automatic: the factory captures each session when it ends and reports each finished job/u)
  assert.match(text, /`factory_report:`/u)
  assert.match(text, /desk:factory-evaluator/u)
  assert.match(text, /mark flow and consumption unavailable with that reason/u)
  assert.doesNotMatch(text, /desk_work_ledger|work-measurement-ledger|ledger/iu)
})

test("the packaged evaluation skill is the exact parent-approved body", () => {
  const body = readFileSync(new URL("plugins/desk/skills/online-evaluation/SKILL.md", repoRoot))
  assert.equal(createHash("sha256").update(body).digest("hex"), "4992e7ad5237a64048cb5ab9f4ce9d509df1afa90383a5a6615217f780d1f3cc")
})

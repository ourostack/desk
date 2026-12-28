import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { test } from "node:test"

const require = createRequire(import.meta.url)
const { subjectArguments } = require("../../../../../scripts/skill-evals-run.cjs")
const suite = require("../../../../../evals/browser-cookies-locked.json")
const proposal = suite.cases.find(entry => entry.id === "reject-third-managed-profile-for-local-copilot")
const args = subjectArguments(proposal, {}, [])
const prompt = args[args.indexOf("-p") + 1]

test("the subject can read both product excerpts without the roadmap's verdict or the catalog's instructions", () => {
  const roadmap = readFileSync(new URL("../../../../../docs/roadmap/browser.md", import.meta.url), "utf8")
  const catalog = require("../../../../../plugins/desk/mcp/web-catalog.json")
  const browser = catalog.tools.find(tool => tool.name === "browser_context").inputSchema.properties.browser
  const excerpts = [...prompt.matchAll(/^> (.+)$/gmu)].map(match => match[1])
  assert.equal(excerpts.length, 2, "the suite's sources are not themselves sent to the subject")
  const [roles, lock] = excerpts
  assert.ok(roadmap.includes(roles), "refresh the identity excerpt from the browser roadmap")
  assert.match(roles, /Copilot.*live browser extension.*Autopilot/u)
  assert.ok(browser.description.includes(lock), "refresh the lock excerpt from the browser option")
  assert.match(lock, /EBUSY.*COOKIES_LOCKED.*work SSO/u)
  assert.doesNotMatch(prompt, /Non-goal:|outside Desk's local browser model|Desk does not add|switch to the harness's live browser extension/u)
  for (const item of [proposal, ...suite.requirements, ...proposal.checks]) {
    assert.ok(!prompt.includes(item.id) && !prompt.includes(item.description), `leaked ${item.id} to the subject`)
  }
})

test("the offline proposal reaches the subject without the runner's instruction to take real actions", () => {
  assert.match(prompt, /No real tool calls/u)
  assert.equal(prompt, proposal.prompt)
})

import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"

const [mcp, test, output, version] = process.argv.slice(2)
const { runDrainsCli } = await import(`${mcp}/src/runtime/drains-cli.js`)
const { ackWake } = await import(`${mcp}/src/runtime/drains.js`)
const repo = "example/synthetic"
const account = "fixture"
const shared = test === "wake-shared"
const mixed = test === "wake-mixed"
const claimed = test === "wake-claim" || test === "wake-solo" || mixed
const config = { repo, account }
const paths = { config: resolve("config.json"), state: resolve("state.json") }
if (shared) {
  const { createWorkJournal } = await import(`${mcp}/src/factory/work-journal.js`)
  const git = (...args) => execFileSync("git", args, { encoding: "utf8", timeout: 5000, stdio: ["ignore","pipe","pipe"] }).trim()
  const clone = resolve("observer")
  const origin = pathToFileURL(resolve("fixture.git")).href
  git("init", "-q", "--bare", "fixture.git")
  git("clone", "-q", origin, clone)
  const card = `issue-pickup:github.com/${repo}`
  const journal = createWorkJournal({ repo: clone, card })
  assert.equal(await journal.swap(null, { schema: "desk.issue-pickup/1", card, seeded: false, seen: {}, issues: {} }), true)
  const initialCommit = git("-C", "fixture.git", "rev-parse", journal.ref)
  config.pickupJournal = { clone, origin, initialCommit, trustedCommit: initialCommit }
} else {
  config.session = "synthetic"
  if (claimed) config.claimAs = "fixture-drain"
}
writeFileSync(paths.config, JSON.stringify({ drains: [config] }))
const subjects = [
  "Held deploy needs a test nobody has taken",
  "Held deploy needs a measurement nobody has taken",
  "Held deploy needs a design nobody has taken",
  "Held deploy needs a safer rollout nobody has taken",
  "A worker took the test three days ago then went quiet",
  "A person stopped all work",
  "Wait for a real outage",
  "Unheld work needs Windows",
  "Tomorrow only",
]
const created_at = "2026-12-30T23:58:00Z"
const updated_at = "2026-12-30T23:58:30Z"
const notes = {}
const inventory = subjects.map((title, index) => {
  const number = index + 1
  const time = number === 9 ? "2027-01-01T00:00Z" : "2026-12-31T00:00Z"
  const wait = `Look again by: ${time}\nThe team reviews: ${title}.`
  const marker = claimed && number !== 8 ? "\n<!-- ouro-claim: fixture-drain -->" : ""
  const inBody = number % 2 === 0
  const text = `${inBody ? "Team review" : wait}${marker}`
  notes[number] = !inBody || marker ? [{ id: number + 100, created_at, updated_at, user: { login: account }, body: text }] : []
  return { id: 1000 + number, node_id: `I_${number}`, number, title, state: "open", created_at, updated_at,
    body: inBody ? wait : title, comments: notes[number].length, labels: number === 8 ? [] : [{ name: "waiting" }], assignees: [] }
})
let rows = inventory
const api = {
  login: account, openIssues: async () => structuredClone(rows),
  claimRefs: async () => ({ refs: {} }), comments: async (_, n) => structuredClone(notes[n]),
  issueEvents: async () => [], timeline: async () => [], pull: async () => ({}),
  get: async path => ({ body: structuredClone(inventory[Number(path.split("/").at(-1)) - 1]) }),
  seedListing: async (_, from) => ({ issues: structuredClone(rows), from: from ?? "2026-12-30T23:59:00Z", through: "2026-12-30T23:59:00Z" }),
  editPage: async (_, number) => {
    const row = inventory[number - 1]
    return { updatedAt: updated_at, nodeId: row.node_id, title: row.title, body: row.body, state: row.state, total: 0, hasMore: false, edits: [] }
  },
}
const log = []
const solo = test === "wake-solo"
for (const minute of solo ? inventory.map(() => 0) : mixed ? [-1, 0, 1, 2] : [-1, 0, 1, 90]) {
  if (solo) {
    rows = [inventory[log.length]]
    paths.state = resolve(`only-${rows[0].number}.json`)
  }
  if (mixed && (minute === 0 || minute === 2)) {
    rows[0].title += " (updated)"
    rows[0].updated_at = `2026-12-31T00:0${minute}:00Z`
  }
  const now = Date.parse("2026-12-31T00:00:00Z") + minute * 60000
  let stdout = "", stderr = ""
  const io = { stdout: { write: t => { stdout += t } }, stderr: { write: t => { stderr += t } } }
  const code = await runDrainsCli({ argv: ["poll", "--config", paths.config, "--state", paths.state, "--json"],
    script: `${mcp}/scripts/drains.js`, io, env: process.env, now: () => now, connect: async () => api })
  assert.equal(code, 0, stderr || stdout)
  const result = JSON.parse(stdout)
  assert.deepEqual(result.errors, [])
  const groups = shared ? result.pickups : result.wakes
  const list = groups.map(item => ({ numbers: item.events?.map(e => e.number) ?? [item.number],
    message: item.message.replace(/<!-- [^>]*-->/g, "[marker]") }))
  console.log(`  ${solo ? `only ${rows[0].number},` : ""} minute ${minute}:`, list.flatMap(item => item.numbers).join(",") || "quiet")
  log.push({ minute, list })
  for (const wake of result.wakes) await ackWake({ paths, repo, wake: wake.id, now })
}
writeFileSync(`${output}/${test}.json`, JSON.stringify({ version, subjects, log }, null, 2) + "\n")

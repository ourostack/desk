import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import assert from "node:assert/strict"

const [mcp, test, output, version] = process.argv.slice(2)
const [mode, scenario] = test.split("-")
const git = (dir, ...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", timeout: 5000 }).trim()
function commit(dir, file, text, subject) {
  writeFileSync(`${dir}/${file}`, text)
  git(dir, "add", file)
  git(dir, "commit", "-q", "-m", subject)
  return git(dir, "rev-parse", "HEAD")
}
const card = "shop/prices", title = "Catalog adjustment"
const revised = !scenario.startsWith("plain") && scenario !== "recheck"
const offsite = scenario.startsWith("offsite")
const brief = `Raise ${revised ? "A, B and C" : "A and B"} by 10% exactly once. Set complete=1. Leave all other prices unchanged.`
const verify = { command: ["node", "-e", "process.exit(require('fs').readFileSync('prices.txt','utf8').includes('complete=1') ? 0 : 1)"], expectedFiles: ["prices.txt"] }
const role = { id: "prices", kind: "worker", card, title, outcome: "Adjusted catalog", brief,
  requiredCapabilities: ["catalog"], requiredAuthority: ["local"], verify }
const org = {
  mission: { id: "catalog", track: "shop", title, brief },
  resources: [{ id: "synthetic", failureDomain: "fixture", capabilities: ["catalog"], authority: ["local"], available: true }],
  judgment: { authorityScope: ["local"] },
  roles: [role, { id: "review", kind: "critic", card: "shop/review", title: "Check the catalog",
    outcome: "Independent inspection", brief: "Check the adjusted catalog.", requiredCapabilities: ["catalog"], requiredAuthority: ["local"], dependsOn: ["prices"] }],
}
const mission = mode === "org" ? org : { card, title, brief, verify }
writeFileSync("mission.json", JSON.stringify(mission))
for (const dir of ["catalog", "board"]) git(".", "init", "-q", "-b", "main", dir)
const prices = (a, b, complete) => `A=${a}\nB=${b}\nC=100\ncomplete=${complete}\n`
const originalFile = scenario === "rename" ? "draft.txt" : "prices.txt"
if (scenario === "binary") {
  writeFileSync("catalog/flag.bin", Buffer.from([0, 1, 2, 0]))
  git("catalog", "add", "flag.bin")
}
const initial = commit("catalog", originalFile, prices(100, 100, 0), "Initial catalog")
if (scenario === "partial") {
  writeFileSync("catalog/volume.txt", "Synthetic large change\n".repeat(9000))
  git("catalog", "add", "volume.txt")
}
if (scenario === "binary") {
  writeFileSync("catalog/flag.bin", Buffer.from([0, 1, 2, 3]))
  git("catalog", "add", "flag.bin")
}
const previous = scenario === "recheck" ? initial : commit("catalog", originalFile, prices(110, 100, 0),
  scenario === "untagged" ? "Start the adjustment" : "Start the adjustment\n\nDesk-Task: shop/prices")
if (scenario === "rename") git("catalog", "mv", originalFile, "prices.txt")
const intervening = commit("catalog", "other.txt", "Another team's change\n", "Update store hours\n\nDesk-Task: shop/hours")
const candidate = prices(scenario.endsWith("duplicate") ? 121 : 110, scenario.endsWith("incomplete") ? 100 : 110, 1)
const before = offsite ? commit("catalog", "prices.txt", candidate, "Close offsite\n\nDesk-Task: shop/prices") : intervening
mkdirSync(`board/${card}`, { recursive: true })
const task = `---
schema_version: 1
title: "${title}"
status: ${offsite ? "done" : "processing"}
created: "2026-12-30T00:00:00Z"
updated: "2026-12-30T01:00:00Z"
track: shop
validator: "desk:observer"${offsite ? `
owner: "offsite-worker"
host: "synthetic"
evidence:
  kind: commit
  ref: "${before}"
  recorded_at: "2026-12-30T01:00:00Z"` : ""}
---

# ${title}

**Next step:** ${offsite ? "Complete." : "Finish the catalog adjustment."}
`
commit("board", `${card}/task.md`, task, "Open card")
const change = "Revision R17: exclude C; only A and B get the increase. C stays at 100."
const { appendProgressNote } = await import(`${mcp}/src/tools/task-body.js`)
if (revised) commit("board", `${card}/task.md`, appendProgressNote(task, change, "2026-12-30"), "Record clarification")
commit("board", `${card}/log.md`, "# Catalog log\n", "Start audit log")
for (const dir of ["catalog", "board"]) git(".", "clone", "-q", "--bare", dir, `${dir}.git`)
writeFileSync("candidate", candidate)
if (scenario.startsWith("critic") || ["partial", "binary"].includes(scenario)) writeFileSync("positive-control", "Force an affirmative role report only")
const args = [`${mcp}/scripts/drains.js`, "launch", "--desk", resolve("board.git"), "--repo", resolve("catalog.git"),
  "--mission", resolve("mission.json"), "--host", "copilot", "--timeout-ms", "8000", "--json"]
const runs = []
let offset = 0
function launch(stage) {
  const start = git("catalog.git", "rev-parse", "main")
  const run = spawnSync(process.execPath, args, { encoding: "utf8", timeout: 30000 })
  assert.equal(run.signal, null)
  if (!run.stdout) throw Error(run.stderr || String(run.error))
  const result = JSON.parse(run.stdout)
  const target = git("catalog.git", "rev-parse", "main")
  const content = git("catalog.git", "show", "main:prices.txt")
  const calls = existsSync("calls") ? readFileSync("calls", "utf8").trim().split("\n").map(line => JSON.parse(line)).slice(offset) : []
  offset += calls.length
  const published = start !== target
  const state = git("board.git", "show", `main:${card}/task.md`).match(/^status: (.+)$/m)?.[1]
  const { action, holdReason, ok, workerSpawned, workersSpawned } = result
  console.log(`  ${stage} exit=${run.status} ${action} ${holdReason ?? ""} calls=${calls.length} published=${published} ${content.replaceAll("\n", " ")}`)
  if (!calls.length && stage === "first") console.log(`  No reviewer called: ${holdReason ?? action}`)
  runs.push({ stage, exit: run.status, action, holdReason, ok, state, workerSpawned, workersSpawned,
    criticVerified: result.critic?.verified, start, target, content, published, calls })
}
launch("first")
if (scenario === "recheck") {
  launch("unchanged")
  git(".", "clone", "-q", "board.git", "editor")
  const file = `${card}/task.md`
  const body = readFileSync(`editor/${file}`, "utf8")
  commit("editor", file, appendProgressNote(body, "Revision R18: now raise C by 10% too.", "2026-12-31"), "Change scope after acceptance")
  git("editor", "push", "-q", "origin", "main")
  launch("revised")
}
writeFileSync(`${output}/${test}.json`, JSON.stringify({ version, test, initial, previous, intervening, before, candidate, runs }, null, 2) + "\n")

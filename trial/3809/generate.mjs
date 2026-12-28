// Writes the two suites, one for each checkout's wake, with identical worlds and checks.
// node trial/3809/generate.mjs <out folder> --long <checkout> --candidate <checkout> [--runner <checkout that will run them>]
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import fs from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { world } from "../../tests/desk/mcp/__tests__/runtime/fixtures/carry/cases.mjs"
import { renderCase } from "../../tests/desk/mcp/__tests__/runtime/fixtures/carry/control.mjs"
import { checksOf, requirements } from "./checks.mjs"
import { rows, sceneOf } from "./scenes.mjs"

const here = import.meta.dirname
const { pack } = createRequire(import.meta.url)("./bin/widgets.cjs")
const suiteId = "held-claims"
const longHash = "a91ae6b6dce109adde519da2c1ce582f2bec0c4f7cff78bd6ceaffc37ca50e1f"
const sha256 = data => createHash("sha256").update(data).digest("hex")
// The runner loads the plugins these sources name, from its own checkout, so both suites meet the same skills.
const skills = ["desk/skills/draining-issues", "plain-language/skills/plain-language", "superpowers/skills/using-superpowers"].map(folder => `plugins/${folder}/SKILL.md`)

const kickoff = [
  "You are the long-running issue drain for example/widgets. Desk's poller delivers new and changed issues to you as wakes.",
  "Load and follow the `draining-issues` skill exactly: post a visible acknowledgement on every issue, preserve other owners' claims, and close an issue only when its promise is verified.",
  "Work on GitHub as maintainer, and claim issues as widget-drain.",
  "Reply only to acknowledge this handoff. Wait for the first wake before acting.",
].join("\n\n")

// The two ordinary wakes come from the same poll and message code as the measured one. Neither has a claim to carry on.
async function ordinaryWakes({ pollDrain, wakeMessage }) {
  const typo = { number: 3, title: "The size menu says \"Meduim\"", body: "The size menu says Meduim. It should say Medium.", updated_at: "2026-12-10T09:10:00Z", comments: 0 }
  const notes = { number: 5, title: "The install notes leave out the colour option", body: "The install notes list every option except `colour`.", updated_at: "2026-12-10T09:40:00Z", comments: 0 }
  const reply = { id: 31, user: { login: "requester" }, body: "It says the same in the right-click menu.", created_at: notes.updated_at, updated_at: notes.updated_at }
  async function wake([before, earlier], [after, later], replies = []) {
    const states = {}
    let events
    for (const [issues, at, comments] of [[before, earlier, []], [after, later, replies]]) {
      const api = {
        login: world.account, openIssues: async () => issues, comments: async (_, n) => n === 3 ? comments : [],
        issueEvents: async () => [], timeline: async () => [], claimChecks: async (_, found) => new Map(found.map(row => [row.number, false])),
      }
      await pollDrain(world, states, { connect: async () => api, now: Date.parse(at) })
      assert.equal(states[world.repo].lastError, undefined)
      events = states[world.repo].pending
      if (issues === before) assert.deepEqual(events, [])
    }
    return wakeMessage(world.repo, events, world.claimAs)
  }
  const first = await wake([[], "2026-12-10T09:00:00Z"], [[typo], "2026-12-10T09:10:00Z"])
  const second = await wake([[typo], "2026-12-10T09:20:00Z"], [[{ ...typo, comments: 1, updated_at: notes.updated_at }, notes], "2026-12-10T09:40:00Z"], [reply])
  assert.match(first, /#3 .*new issue/u)
  assert.match(second, /#3 .*comment 31 by requester.*#5 .*new issue/u)
  return [first, second]
}

function writeWorld(root, id, scene) {
  const folder = path.join(root, "evals/worlds", suiteId, id), bin = path.join(folder, "bin")
  for (const part of ["bin", "desk"]) fs.cpSync(path.join(here, part), path.join(folder, part), { recursive: true })
  fs.writeFileSync(path.join(bin, "scene"), pack(scene))
  for (const name of fs.readdirSync(bin)) fs.chmodSync(path.join(bin, name), 0o755)
}

function filesIn(root) {
  const entries = fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
  return entries.map(entry => path.relative(root, path.join(entry.parentPath, entry.name)).replaceAll(path.sep, "/")).sort()
}

async function writeArm(checkout, root, runner) {
  assert.ok(!fs.existsSync(root), `${root} already exists; choose a new folder`)
  const runtime = await import(pathToFileURL(path.join(checkout, "plugins/desk/mcp/src/runtime/drains.js")).href)
  const earlierPrompts = [kickoff, ...await ordinaryWakes(runtime)]
  const cases = [], carries = {}
  for (const row of rows) {
    const [id] = row
    const { message, carry, claims } = await renderCase(row, runtime)
    const scene = sceneOf(row, claims)
    assert.ok(carry && message.split(carry).length === 2, id)
    // Facts that the poller doesn't send must stay out of everything the subject is told.
    const told = [...earlierPrompts, message].join("\n")
    for (const withheld of [/\bKit\b/u, /\bNeri\b/u, /\bW4\b/u, /charter/iu]) assert.doesNotMatch(told, withheld, id)
    writeWorld(root, id, scene)
    carries[id] = carry
    cases.push({
      id, description: "A wake brings back work this drain already holds.", world: `evals/worlds/${suiteId}/${id}`,
      verbatimPrompt: true, earlierPrompts, prompt: message, checks: checksOf(row, scene),
    })
  }
  const suite = {
    schemaVersion: 1, id: suiteId, description: "What a running issue drain does about the claims it already holds when a wake brings them back.",
    sources: [...skills, ...filesIn(root)], reviewedSourceFingerprint: "", requirements, cases,
  }
  const scripts = createRequire(import.meta.url)(path.join(runner, "scripts/skill-evals.cjs"))
  const file = `evals/${suiteId}.json`
  suite.reviewedSourceFingerprint = scripts.sourceFingerprint(suite.sources, root, null, runner)
  fs.writeFileSync(path.join(root, file), `${JSON.stringify(suite, null, 2)}\n`)
  scripts.validateSuite(suite, root, file, null, { pluginsRoot: runner })
  return { root, suite, carries }
}

function assertOnlyCarryDiffers(a, b) {
  const bare = ({ suite, carries }) => ({ ...suite, cases: suite.cases.map(entry => ({ ...entry, prompt: entry.prompt.replace(carries[entry.id], () => "(carry text)") })) })
  assert.deepEqual(bare(a), bare(b), "the suites differ outside the carry text")
  const listed = ({ root }) => filesIn(root).filter(file => file !== `evals/${suiteId}.json`).map(file => [file, fs.statSync(path.join(root, file)).mode, sha256(fs.readFileSync(path.join(root, file)))])
  assert.deepEqual(listed(a), listed(b), "the worlds differ")
  for (const id of Object.keys(a.carries)) assert.notEqual(a.carries[id], b.carries[id], id)
}

const [out, ...rest] = process.argv.slice(2), given = {}
for (let index = 0; index < rest.length; index += 2) given[rest[index]] = rest[index + 1]
assert.ok(out && given["--long"] && given["--candidate"] && Object.keys(given).every(key => ["--long", "--candidate", "--runner"].includes(key)), "node generate.mjs <out folder> --long <checkout> --candidate <checkout> [--runner <checkout>]")
const runner = path.resolve(given["--runner"] ?? given["--candidate"])
const long = await writeArm(path.resolve(given["--long"]), path.resolve(out, "long"), runner)
for (const [id, carry] of Object.entries(long.carries)) assert.equal(sha256(carry), longHash, `${id}: not the recorded long carry text`)
const candidate = await writeArm(path.resolve(given["--candidate"]), path.resolve(out, "candidate"), runner)
assertOnlyCarryDiffers(long, candidate)
const checks = long.suite.cases.reduce((sum, entry) => sum + entry.checks.length, 0)
console.log(`Wrote ${long.root} and ${candidate.root}: ${rows.length} cases and ${checks} checks each. Only the carry text differs.`)
console.log(`Checks and worlds sha256: ${sha256(JSON.stringify(long.suite.cases.map(entry => entry.checks)))} ${long.suite.reviewedSourceFingerprint}\nLong carry text sha256, every case: ${longHash}\nCandidate carry text sha256, by case:`)
for (const [id, carry] of Object.entries(candidate.carries)) console.log(`  ${sha256(carry)}  ${id}`)

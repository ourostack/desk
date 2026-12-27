// lesson_add — a correction lands where something loads it, and the reply says whether it is in effect.
//
// personal: a line on the LESSONS.md shelf beside the person's AGENTS.md.
// desk: a system friction entry plus an improvement card against the named owner.
// team: lesson_team.test.js.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import nativeFs, { promises as fs } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { spawn, spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { lesson_add as lessonAdd } from "../../../../../plugins/desk/mcp/src/tools/lesson.js"
import { AGENTS_MD_CAP_BYTES, personAgentsCap, printedPart, readAgentsMd } from "../../../../../plugins/desk/mcp/src/runtime/agents-md.js"
import { SHELF_HEADER, shelfIndex } from "../../../../../plugins/desk/mcp/src/runtime/lessons-shelf.js"
import { lessonEntries } from "../../../../../plugins/desk/mcp/src/runtime/lesson-section.js"
import { taskFocus } from "../../../../../plugins/desk/mcp/src/tools/task-focus.js"
import { task_create } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { factoryStateRoot } from "../../../../../plugins/desk/mcp/src/factory/outbox.js"
import { readCards } from "../../../../../plugins/desk/mcp/src/desk/improvement-cards.js"
import { createSearchEngine } from "../../../../../plugins/desk/mcp/src/search/engine.js"
import { osEnv } from "../_os_env.js"
import { readFriction, mkTempDeskRoot, exists } from "./_helpers.js"

const DAY = /\d{4}-\d{2}-\d{2}/u.source
const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../../plugins/desk")
const SOLO = async () => ({ status: "ok", personPrefix: "" })

// Every call gets a fixed environment and, unless the test says otherwise, a session start that resolves a solo desk.
const lesson_add = (args) => lessonAdd({ env: {}, personOf: SOLO, ...args })

function initGit(root) {
  const run = (args) => {
    const result = spawnSync("git", args, { cwd: root, encoding: "utf8" })
    assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`)
  }
  run(["init", "-q"])
  run(["config", "user.email", "test@example.com"])
  run(["config", "user.name", "Test"])
}

function git(root, args) {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout
}

const personal = (topic, body) => ({ scope: "personal", topic, body })

// ── personal ────────────────────────────────────────────────────────────────

const SHELF_LESSONS = (rule) => new RegExp(`^# Shelved lessons\\n[\\s\\S]*## Lessons\\n\\n${rule}$`, "u")

test("lesson_add personal writes only to LESSONS.md and explains the limit on topics shown at session start", async () => {
  const root = await mkTempDeskRoot()
  const agents = "# Desk\n\nRules.\n"
  await fs.writeFile(path.join(root, "AGENTS.md"), agents, "utf8")
  const result = await lesson_add({ deskRoot: root, input: personal("Answer before a long wait.", "Reply to the operator before starting a blocking wait.") })
  assert.equal(result.status, "added")
  assert.equal(result.scope, "personal")
  assert.equal(result.path, "LESSONS.md")
  assert.equal(result.tier, "shelf")
  assert.equal(result.in_effect, true)
  const visibility = /Session start lists the newest topics first and counts the rest/u
  assert.match(result.message, visibility)
  assert.equal(await fs.readFile(path.join(root, "AGENTS.md"), "utf8"), agents)
  const shelf = await fs.readFile(path.join(root, "LESSONS.md"), "utf8")
  assert.match(shelf, visibility)
  assert.match(shelf, SHELF_LESSONS(`- \\*\\*Answer before a long wait\\.\\*\\* Reply to the operator before starting a blocking wait\\. \\(${DAY}\\)\\n`))
})

test("lesson_add personal creates no AGENTS.md when the desk has none", async () => {
  const root = await mkTempDeskRoot()
  await lesson_add({ deskRoot: root, input: personal("Rule", "Do it.") })
  assert.equal(await exists(path.join(root, "AGENTS.md")), false)
  assert.ok(await exists(path.join(root, "LESSONS.md")))
})

test("lesson_add personal adds to the end of the shelf's Lessons section", async () => {
  const root = await mkTempDeskRoot()
  await lesson_add({ deskRoot: root, input: personal("Old", "Old rule.") })
  await lesson_add({ deskRoot: root, input: personal("New", "New rule.") })
  const lines = (await fs.readFile(path.join(root, "LESSONS.md"), "utf8")).split("\n").filter((line) => line.startsWith("- **"))
  assert.deepEqual(lines.map((line) => line.slice(0, 9)), ["- **Old.*", "- **New.*"])
})

test("lesson_add personal replaces the line for the same topic instead of adding a second one", async () => {
  const root = await mkTempDeskRoot()
  await lesson_add({ deskRoot: root, input: personal("Rule", "First wording.") })
  await lesson_add({ deskRoot: root, input: personal("Other", "Other rule.") })
  const result = await lesson_add({ deskRoot: root, input: personal("Rule.", "Second wording.") })
  assert.equal(result.status, "updated")
  const content = await fs.readFile(path.join(root, "LESSONS.md"), "utf8")
  assert.equal(content.includes("First wording"), false)
  assert.match(content, new RegExp(`\\n- \\*\\*Rule\\.\\*\\* Second wording\\. \\(${DAY}\\)\\n`, "u"))
  assert.match(content, /\n- \*\*Other\.\*\* Other rule\./u)
})

test("lesson_add personal takes an older AGENTS.md line on the same topic off, and touches nothing else in the file", async () => {
  const root = await mkTempDeskRoot()
  const before = "# Desk\n\nRules.\n\n## Lessons\n\n- **Rule.** Old wording. (2026-01-01)\n- **Other.** Kept. (2026-01-02)\n"
  await fs.writeFile(path.join(root, "AGENTS.md"), before, "utf8")
  await lesson_add({ deskRoot: root, input: personal("Rule", "New wording.") })
  assert.equal(await fs.readFile(path.join(root, "AGENTS.md"), "utf8"), "# Desk\n\nRules.\n\n## Lessons\n\n- **Other.** Kept. (2026-01-02)\n")
})

test("lesson_add personal with a person writes that person's LESSONS.md in a shared workspace", async () => {
  const root = await crewRoot()
  const result = await lesson_add({ deskRoot: root, person: "ari", personOf: async () => ({ status: "ok", personPrefix: "desks/ari" }), input: personal("Rule", "Do it.") })
  assert.equal(result.path, path.posix.join("desks", "ari", "LESSONS.md"))
  assert.equal(result.in_effect, true)
  assert.ok(await exists(path.join(root, "desks", "ari", "LESSONS.md")))
  assert.equal(await exists(path.join(root, "LESSONS.md")), false)
})

test("lesson_add personal refuses in a shared workspace when the session has no person, so the team's AGENTS.md is never written", async () => {
  const root = await crewRoot()
  await fs.writeFile(path.join(root, "AGENTS.md"), "# Crew\n", "utf8")
  await assert.rejects(() => lesson_add({ deskRoot: root, input: personal("Rule", "I want short replies.") }), /shared workspace and this session has no person/u)
  await assert.rejects(() => lesson_add({ deskRoot: root, person: " ", input: personal("Rule", "I want short replies.") }), /no person/u)
  assert.equal(await fs.readFile(path.join(root, "AGENTS.md"), "utf8"), "# Crew\n")
})

test("lesson_add personal is not in effect when session start resolves a different person, or none", async () => {
  const root = await crewRoot()
  const other = await lesson_add({ deskRoot: root, person: "ari", personOf: async () => ({ status: "ok", personPrefix: "desks/bo" }), input: personal("Rule", "Do it.") })
  assert.equal(other.in_effect, false)
  assert.equal(other.message, "Written to desks/ari/LESSONS.md, but not in effect: session start on this desk prints desks/bo/AGENTS.md, not this file; set DESK_PERSON to the alias this session writes for.")
  const none = await lesson_add({ deskRoot: root, person: "ari", personOf: async () => ({ status: "unresolved", reason: "login_not_cached" }), input: personal("Rule", "Do it.") })
  assert.equal(none.in_effect, false)
  assert.match(none.message, /cannot tell whose desk this is \(login_not_cached\)/u)
  const solo = await mkTempDeskRoot()
  const elsewhere = await lesson_add({ deskRoot: solo, person: "ari", input: personal("Rule", "Do it.") })
  assert.equal(elsewhere.in_effect, false)
  assert.match(elsewhere.message, /prints only the desk's AGENTS\.md, not this file/u)
})

test("lesson_add personal asks session start's own lookup, with the call's environment", async () => {
  const root = await crewRoot()
  const result = await lessonAdd({ deskRoot: root, person: "ari", env: { DESK_PERSON: "ari" }, input: personal("Rule", "Do it.") })
  assert.equal(result.in_effect, true)
  const unset = await lessonAdd({ deskRoot: root, person: "ari", env: { HOME: root }, now: Date.now(), input: personal("Rule", "Do it again.") })
  assert.equal(unset.in_effect, false)
})

test("lesson_add personal never grows AGENTS.md, however large it is, and the shelf takes every lesson", async () => {
  const root = await mkTempDeskRoot()
  const big = `# Desk\n\n${"x".repeat(AGENTS_MD_CAP_BYTES - 20)}\n`
  await fs.writeFile(path.join(root, "AGENTS.md"), big, "utf8")
  const result = await lesson_add({ deskRoot: root, input: personal("Rule", "Do it.") })
  assert.deepEqual([result.status, result.tier, result.path, result.in_effect], ["added", "shelf", "LESSONS.md", true])
  assert.equal(await fs.readFile(path.join(root, "AGENTS.md"), "utf8"), big)
  const shelf = await fs.readFile(path.join(root, "LESSONS.md"), "utf8")
  assert.ok(shelf.startsWith(SHELF_HEADER))
  assert.match(shelf, new RegExp(`\\n## Lessons\\n\\n- \\*\\*Rule\\.\\*\\* Do it\\. \\(${DAY}\\)\\n$`, "u"))
  const again = await lesson_add({ deskRoot: root, input: personal("Rule", "Do it.") })
  assert.equal(again.status, "unchanged")
})

test("lesson_add personal writes nothing to a copy of the desk that is behind its remote", async () => {
  const remote = await mkTempDeskRoot()
  git(remote, ["init", "-q", "--bare", "-b", "main"])
  const root = await mkTempDeskRoot()
  initGit(root)
  git(root, ["checkout", "-q", "-b", "main"])
  await fs.writeFile(path.join(root, "AGENTS.md"), `# Desk\n\n## Lessons\n\n- **Rule.** Old wording. (2026-01-01)\n`, "utf8")
  git(root, ["add", "AGENTS.md"])
  git(root, ["commit", "-q", "-m", "init"])
  git(root, ["remote", "add", "origin", remote])
  git(root, ["push", "-q", "-u", "origin", "main"])
  const other = path.join(await mkTempDeskRoot(), "clone")
  git(root, ["clone", "-q", remote, other])
  git(other, ["config", "user.email", "t@example.com"])
  git(other, ["config", "user.name", "T"])
  const trimmed = "# Desk\n\nTrimmed.\n"
  await fs.writeFile(path.join(other, "AGENTS.md"), trimmed, "utf8")
  git(other, ["commit", "-q", "-am", "trim"])
  git(other, ["push", "-q", "origin", "main"])
  const result = await lesson_add({ deskRoot: root, schedulePush: () => {}, env: {}, input: personal("Rule", "New wording.") })
  assert.equal(result.in_effect, true)
  assert.equal(await fs.readFile(path.join(root, "AGENTS.md"), "utf8"), trimmed, "the stale AGENTS.md was brought up to date, not written back")
  assert.match(await fs.readFile(path.join(root, "LESSONS.md"), "utf8"), /New wording\./u)
})

test("lesson_add personal commits only LESSONS.md, in one commit", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  await fs.writeFile(path.join(root, "AGENTS.md"), "# Desk\n", "utf8")
  git(root, ["add", "AGENTS.md"])
  git(root, ["commit", "-q", "-m", "init"])
  const result = await lesson_add({ deskRoot: root, schedulePush: () => {}, input: personal("Rule", "Do it.") })
  assert.equal(result.tier, "shelf")
  assert.equal(result.commit, undefined)
  assert.equal(result.in_effect, true)
  assert.deepEqual(git(root, ["show", "--name-only", "--format=", "HEAD"]).split("\n").filter(Boolean), ["LESSONS.md"])
  assert.equal(git(root, ["status", "--short"]).trim(), "")
})

test("lesson_add personal treats the same lesson twice on one day as already in effect, with nothing to commit", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  const pushes = []
  const schedulePush = (call) => pushes.push(call)
  const first = await lesson_add({ deskRoot: root, schedulePush, input: personal("Rule", "Do it.") })
  const again = await lesson_add({ deskRoot: root, schedulePush, input: personal("Rule", "Do it.") })
  assert.equal(first.in_effect, true)
  assert.deepEqual([again.status, again.in_effect, again.commit], ["unchanged", true, undefined])
  assert.equal(git(root, ["log", "--format=%s"]).trim().split("\n").length, 1)
  assert.equal(pushes.length, 1)
})

test("lesson_add personal keeps a CRLF AGENTS.md's line ending when it takes an older line on the topic off", async () => {
  const root = await mkTempDeskRoot()
  await fs.writeFile(path.join(root, "AGENTS.md"), "# Desk\r\n\r\n## Lessons\r\n\r\n- **Rule.** Old. (2026-01-01)\r\n- **Keep.** Kept. (2026-01-02)\r\n\r\n## Next\r\n", "utf8")
  const result = await lesson_add({ deskRoot: root, input: personal("Rule", "Replaced.") })
  assert.equal(result.status, "updated")
  assert.equal(await fs.readFile(path.join(root, "AGENTS.md"), "utf8"), "# Desk\r\n\r\n## Lessons\r\n\r\n- **Keep.** Kept. (2026-01-02)\r\n\r\n## Next\r\n")
})

test("lesson_add personal keeps every lesson written at the same time", async () => {
  const root = await mkTempDeskRoot()
  await Promise.all(["One", "Two", "Three", "Four"].map((topic) => lesson_add({ deskRoot: root, input: personal(topic, `${topic} rule.`) })))
  const content = await fs.readFile(path.join(root, "LESSONS.md"), "utf8")
  for (const topic of ["One", "Two", "Three", "Four"]) assert.match(content, new RegExp(`\\*\\*${topic}\\.\\*\\*`, "u"))
  assert.deepEqual((await fs.readdir(root)).filter((name) => name.startsWith("LESSONS.md.")), [])
})

test("concurrent lessons can replace an existing shelf when Windows refuses to rename over an open reader", async (t) => {
  const root = await mkTempDeskRoot()
  const shelf = path.join(root, "LESSONS.md")
  await lesson_add({ deskRoot: root, input: personal("One", "One rule.") })
  const { readFile } = fs
  const { renameSync } = nativeFs
  const release = Promise.withResolvers()
  let reading = false
  // Keep one asynchronous reader open through the other writer's turn on the event loop.
  t.mock.method(fs, "readFile", async (file, ...args) => {
    if (file !== shelf || reading) return readFile(file, ...args)
    reading = true
    await release.promise
    reading = false
    return readFile(file, ...args)
  })
  t.mock.method(nativeFs, "renameSync", (from, to) => {
    if (to === shelf && reading) throw Object.assign(new Error("shelf is open"), { code: "EPERM" })
    return renameSync(from, to)
  })
  syncBuiltinESMExports()
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
  const writes = ["Two", "Three"].map((topic) => lesson_add({ deskRoot: root, input: personal(topic, `${topic} rule.`) }).finally(release.resolve))
  for (const result of await Promise.allSettled(writes)) if (result.status === "rejected") throw result.reason
  assert.deepEqual(lessonEntries(await readFile(shelf, "utf8")).map((entry) => entry.topic).sort(), ["One", "Three", "Two"])
})

test("lesson_add checks its input", async () => {
  const root = await mkTempDeskRoot()
  await assert.rejects(() => lesson_add({ deskRoot: root }), /scope/u)
  await assert.rejects(() => lesson_add({ deskRoot: root, input: { topic: "x", body: "y" } }), /scope/u)
  await assert.rejects(() => lesson_add({ deskRoot: root, input: { scope: "everyone", topic: "x", body: "y" } }), /scope/u)
  await assert.rejects(() => lesson_add({ deskRoot: root, input: personal(undefined, "y") }), /topic/u)
  await assert.rejects(() => lesson_add({ deskRoot: root, input: personal(" . ", "y") }), /topic/u)
  await assert.rejects(() => lesson_add({ deskRoot: root, input: personal("x", 3) }), /body/u)
  assert.equal(await exists(path.join(root, "AGENTS.md")), false)
})

test("lesson_add personal commits exactly LESSONS.md and schedules one push", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  await fs.writeFile(path.join(root, "other.md"), "x", "utf8")
  git(root, ["add", "other.md"])
  const calls = []
  const result = await lesson_add({ deskRoot: root, input: personal("Rule", "Do it."), schedulePush: (opts) => calls.push(opts) })
  assert.equal(result.commit, undefined)
  assert.equal(result.in_effect, true)
  assert.equal(result.message, "In effect: the lesson is in LESSONS.md. Session start lists the newest topics first and counts the rest. task_focus returns the lessons that fit, closest to your task first.")
  assert.equal(git(root, ["log", "-1", "--format=%s"]).trim(), "lesson_add: personal rule")
  assert.deepEqual(git(root, ["show", "--name-only", "--format=", "HEAD"]).split("\n").filter(Boolean), ["LESSONS.md"])
  assert.match(git(root, ["status", "--short"]), /^A  other\.md$/mu)
  assert.deepEqual(calls, [{ root }])
})

test("lessons recorded by several processes at once are all committed, and none says it is in effect before it is", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  await fs.writeFile(path.join(root, "LESSONS.md"), "# Shelved lessons\n", "utf8")
  git(root, ["add", "LESSONS.md"])
  git(root, ["commit", "-q", "-m", "init"])
  const script = `import { spawnSync } from "node:child_process"
import { lesson_add } from ${JSON.stringify(new URL("../../../../../plugins/desk/mcp/src/tools/lesson.js", import.meta.url).href)}
const [deskRoot, topic] = process.argv.slice(1)
const said = await lesson_add({ deskRoot, env: {}, personOf: async () => ({ status: "ok", personPrefix: "" }), input: { scope: "personal", topic, body: "Do it." }, schedulePush() {} })
const held = spawnSync("git", ["-C", deskRoot, "show", "HEAD:LESSONS.md"], { encoding: "utf8" }).stdout.includes(topic)
if (said.in_effect === true && !held) throw new Error("in effect, but not committed")`
  const topics = ["Alpha", "Bravo", "Charlie", "Delta"]
  const codes = await Promise.all(topics.map((topic) => new Promise((resolve) => spawn(process.execPath, ["--input-type=module", "-e", script, root, topic], { stdio: ["ignore", "inherit", "inherit"] }).on("close", resolve))))
  assert.deepEqual(codes, [0, 0, 0, 0])
  const held = git(root, ["show", "HEAD:LESSONS.md"])
  assert.deepEqual(topics.filter((topic) => !held.includes(topic)), [])
})

test("lesson_add personal leaves a LESSONS.md that already held unstaged edits uncommitted, and commits nothing of AGENTS.md's", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  await fs.writeFile(path.join(root, "LESSONS.md"), "# Shelved lessons\n", "utf8")
  git(root, ["add", "LESSONS.md"])
  git(root, ["commit", "-q", "-m", "init"])
  await fs.writeFile(path.join(root, "LESSONS.md"), "# Shelved lessons\n\nAnother session's edit.\n", "utf8")
  const calls = []
  const result = await lesson_add({ deskRoot: root, input: personal("Rule", "Do it."), schedulePush: (opts) => calls.push(opts) })
  assert.equal(result.in_effect, false)
  assert.match(result.message, /not committed \(LESSONS\.md already held changes from elsewhere/u)
  assert.equal(git(root, ["log", "--format=%s"]).trim(), "init")
  assert.match(await fs.readFile(path.join(root, "LESSONS.md"), "utf8"), /Another session's edit\./u)
  assert.deepEqual(calls, [])
})

test("lesson_add personal reports a commit failure without losing the write", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  const spawnGit = (cmd, args, opts) => (args.includes("commit") ? { status: 1, stdout: "", stderr: "boom" } : spawnSync(cmd, args, opts))
  const result = await lesson_add({ deskRoot: root, input: personal("Rule", "Do it."), spawnGit, schedulePush: () => {} })
  assert.equal(result.commit.status, "failed")
  assert.equal(result.in_effect, false)
  assert.match(result.message, /the commit failed: boom/u)
  assert.match(await fs.readFile(path.join(root, "LESSONS.md"), "utf8"), /Do it\./u)
})

// ── desk ────────────────────────────────────────────────────────────────────

function frictionSpy(answer) {
  const calls = []
  const addFriction = async (args) => {
    calls.push(args)
    return answer
  }
  return { calls, addFriction }
}

test("lesson_add desk records a lesson whose owner it can't place, and says why and where a reader finds it", async () => {
  const root = await mkTempDeskRoot()
  const { calls, addFriction } = frictionSpy({ path: "_meta/_friction/x.md", improvement: "opened", improvement_path: "_meta/improvement/x.md" })
  const scan = () => ({ dirs: [] })
  const add = (owner) => lesson_add({ deskRoot: root, scan, input: { scope: "desk", topic: "Rule", body: "Do it.", owner }, addFriction })
  for (const [owner, plugin, why] of [
    [undefined, "desk", "no owner was given"],
    ["somewhere", "desk", "somewhere isn't a skill"],
    ["the pre-commit\nhook", "desk", "the pre-commit hook isn't a skill"],
    ["tool:no_such_tool", "desk", "Desk has no tool named no_such_tool"],
    ["skill:desk", "desk", "skill:desk isn't a skill"],
    ["skill:Bad:x", "desk", "skill:Bad:x isn't a skill"],
    ["skill:desk:Bad Name", "desk", "the desk plugin has no skill named Bad Name"],
    ["skill:desk:no-such-skill", "desk", "the desk plugin has no skill named no-such-skill"],
    ["skill:elsewhere:x", "elsewhere", "no plugin named elsewhere is installed on this machine (installed: desk)"],
  ]) {
    const result = await add(owner)
    assert.deepEqual([result.status, result.in_effect], ["routed", false], owner)
    assert.ok(result.owner_note.startsWith("Use skill:<plugin>:<skill>, tool:<tool name>, brief or foundation"), owner)
    assert.ok(result.owner_note.includes(why), `${result.owner_note} / ${why}`)
    assert.ok(result.owner_note.endsWith(`finds the lesson in _meta/_friction/x.md and _meta/improvement/x.md, under the ${plugin} plugin.`), result.owner_note)
    assert.equal(calls.at(-1).input.plugin, plugin)
    assert.equal(calls.at(-1).input.friction_class, "other")
  }
  assert.match((await add(42)).owner_note, /42 isn't a skill/u)
  assert.equal((await add("brief")).owner_note, undefined)
})

test("lesson_add desk: a lesson with an owner nothing has reaches the desk's friction and an improvement card", async () => {
  const root = await mkTempDeskRoot()
  const env = { XDG_STATE_HOME: path.join(await mkTempDeskRoot(), "state") }
  const result = await lesson_add({ deskRoot: root, env, scan: () => ({ dirs: [] }), input: { scope: "desk", topic: "Say what a hook skipped", body: "Print it.", owner: "the pre-commit hook" } })
  assert.equal(result.status, "routed")
  assert.match(await fs.readFile(path.join(root, result.path), "utf8"), /Lesson for `the pre-commit hook`: \*\*Say what a hook skipped\.\*\* Print it\./u)
  if (result.improvement === "opened") assert.ok(await exists(path.join(root, result.improvement_path)))
  assert.ok(result.owner_note.includes(result.path))
})

async function fixturePlugin(name, manifest) {
  const dir = await fs.mkdtemp(path.join((await mkTempDeskRoot()), "plugin-"))
  await fs.mkdir(path.join(dir, "skills", "s"), { recursive: true })
  await fs.writeFile(path.join(dir, "skills", "s", "SKILL.md"), "# s\n")
  await fs.writeFile(path.join(dir, "plugin.json"), JSON.stringify({ name, version: "1.0.0", ...manifest }))
  return dir
}

const opened = { status: "added", path: "_meta/friction.md", kaizen: "candidate", improvement: "opened", improvement_key: "friction_candidate:0123", improvement_path: "_meta/improvement/x.md" }

test("deferred desk lessons keep the handoff and unopened-card recovery in the isolated checkout", async () => {
  const deskRoot = await mkTempDeskRoot()
  const env = { DESK_PUBLICATION: "deferred" }
  const input = { scope: "desk", topic: "Rule", body: "Do it.", owner: "brief" }
  const unplaced = await lesson_add({ deskRoot, env, input: { ...input, owner: "skill:missing:x" }, scan: () => ({ dirs: [] }), addFriction: frictionSpy(opened).addFriction })
  assert.match(unplaced.message, /publication is deferred/iu)
  assert.match(unplaced.owner_note, /no plugin named missing is installed/u)
  assert.equal(unplaced.route, undefined)
  for (const added of [opened, { path: opened.path, improvement: "factory_state_unavailable" }]) {
    const result = await lesson_add({ deskRoot, env, input, addFriction: frictionSpy(added).addFriction })
    assert.equal(result.in_effect, false)
    assert.equal(result.path, added.path)
    assert.match(result.message, /publication is deferred/iu)
    assert.doesNotMatch(result.message, /file an issue|issue drain|start a drain/iu)
    assert.equal(result.route, undefined)
    if (added !== opened) {
      assert.match(result.next, /isolated checkout/u)
      assert.equal(result.route_around.steps.some(step => step.tool || step.argv), false)
    }
  }
})

test("lesson_add desk names the owner's own repository, never confirms a consumer, and says what to hand off", async () => {
  const root = await mkTempDeskRoot()
  const other = await fixturePlugin("thirdparty", { repository: "https://github.com/acme/thirdparty.git" })
  const result = await lesson_add({ deskRoot: root, scan: () => ({ dirs: [other] }), input: { scope: "desk", topic: "Rule", body: "Do it.", owner: "skill:thirdparty:s" }, addFriction: frictionSpy(opened).addFriction })
  assert.deepEqual(result.route, { state: "unconfirmed", repository: "acme/thirdparty" })
  assert.equal(result.in_effect, false)
  assert.match(result.message, /No curator or drain is confirmed/u)
  assert.match(result.message, /First confirm that a running curator or an issue drain that can reach this card will take it/u)
  assert.match(result.message, /Only if none will: file an issue on the owner's repository, acme\/thirdparty, that carries this lesson AND get a drain started/u)
  assert.match(result.message, /invisible to a drain on the owner's repository/u)
  assert.match(result.message, /Do not report the lesson as kept/u)
  assert.doesNotMatch(result.message, /ourostack\/desk/u)
})

test("lesson_add desk reads a repository given as an npm-style object", async () => {
  const root = await mkTempDeskRoot()
  const other = await fixturePlugin("thirdparty", { repository: { type: "git", url: "git+https://github.com/acme/objrepo.git" } })
  const result = await lesson_add({ deskRoot: root, scan: () => ({ dirs: [other] }), input: { scope: "desk", topic: "Rule", body: "Do it.", owner: "skill:thirdparty:s" }, addFriction: frictionSpy(opened).addFriction })
  assert.equal(result.route.repository, "acme/objrepo")
})

test("lesson_add desk says ownership is unknown when the plugin names no repository, and never guesses one", async () => {
  const root = await mkTempDeskRoot()
  const reasons = [[{}, /names no repository/u], [{ repository: "https://gitlab.com/acme/x" }, /not on GitHub/u], [{ repository: 7 }, /not on GitHub/u], [{ repository: { type: "git" } }, /not on GitHub/u]]
  for (const [manifest, reason] of reasons) {
    const other = await fixturePlugin("thirdparty", manifest)
    const result = await lesson_add({ deskRoot: root, scan: () => ({ dirs: [other] }), input: { scope: "desk", topic: "Rule", body: "Do it.", owner: "skill:thirdparty:s" }, addFriction: frictionSpy(opened).addFriction })
    assert.equal(result.route.state, "unconfirmed")
    assert.equal(result.route.repository, null)
    assert.match(result.route.repository_reason, reason)
    assert.match(result.message, /can't tell which repository carries this owner .*Only if none will: resolve the owner's repository/u)
    assert.doesNotMatch(result.message, /ourostack\/desk|file an issue on the owner/u)
  }
})

test("lesson_add desk reports an unreadable or invalid active Desk manifest, never another install's repository", async () => {
  const root = await mkTempDeskRoot()
  const other = await fixturePlugin("desk", { repository: "https://github.com/acme/other-desk" })
  for (const [content, reason] of [["{not json", "unreadable"], [JSON.stringify({ version: "1.0.0" }), "invalid"], [null, "unreadable"]]) {
    const active = await fixturePlugin("desk", { repository: "https://github.com/acme/active-desk" })
    if (content === null) await fs.rm(path.join(active, "plugin.json"))
    else await fs.writeFile(path.join(active, "plugin.json"), content)
    const result = await lesson_add({ deskRoot: root, env: { DESK_PLUGIN_ROOT: active }, scan: () => ({ dirs: [other] }), input: { scope: "desk", topic: "Rule", body: "Do it.", owner: "brief" }, addFriction: frictionSpy(opened).addFriction })
    assert.equal(result.route.repository, null)
    assert.match(result.route.repository_reason, reason === "invalid" ? /no plugin name/u : /can't be read/u)
    assert.doesNotMatch(result.message, /acme\//u)
  }
})

test("lesson_add desk keeps its not-opened words unchanged", async () => {
  const root = await mkTempDeskRoot()
  const { addFriction } = frictionSpy({ status: "added", path: "_meta/friction.md", improvement: "failed" })
  const result = await lesson_add({ deskRoot: root, input: { scope: "desk", topic: "Rule", body: "Do it.", owner: "brief" }, addFriction })
  assert.match(result.message, /^Not in effect, and no improvement card opened \(failed\)/u)
  assert.doesNotMatch(result.message, /curator/u)
  assert.equal(result.route, undefined)
})

test("lesson_add desk never reports a configured drain as a confirmed consumer", async () => {
  const root = await mkTempDeskRoot()
  const state = path.join(root, "state", "ouroboros-skills", "desk", "drains")
  await fs.mkdir(state, { recursive: true })
  await fs.writeFile(path.join(state, "config.json"), JSON.stringify({ drains: [{ repo: "ourostack/desk", session: "s-1" }] }))
  const result = await lesson_add({ deskRoot: root, env: { XDG_STATE_HOME: path.join(root, "state") }, input: { scope: "desk", topic: "Rule", body: "Do it.", owner: "brief" }, addFriction: frictionSpy(opened).addFriction })
  assert.equal(result.route.state, "unconfirmed")
  assert.equal(result.in_effect, false)
  assert.doesNotMatch(result.message, /s-1|configured/u)
})

test("lesson_add desk records system friction against the owner and says it is not in effect until the card ships", async () => {
  const root = await mkTempDeskRoot()
  const card = "_meta/improvement/friction_candidate--0123456789ab.md"
  const { calls, addFriction } = frictionSpy({ status: "added", path: "_meta/friction.md", kaizen: "candidate", improvement: "opened", improvement_key: "friction_candidate:0123", improvement_path: card })
  const env = { marker: true }
  const result = await lesson_add({ deskRoot: root, person: "ari", env, input: { scope: "desk", topic: "Answer before a long wait", body: "Reply before a blocking wait.", owner: "skill:desk:interaction-style" }, addFriction })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].deskRoot, root)
  assert.equal(calls[0].person, "ari")
  assert.equal(calls[0].env, env)
  assert.deepEqual(calls[0].input, {
    about: "system",
    title: "Lesson for skill:desk:interaction-style: Answer before a long wait",
    plugin: "desk",
    friction_class: "skill",
    body: "Lesson for `skill:desk:interaction-style`: **Answer before a long wait.** Reply before a blocking wait.",
  })
  // The card is titled from the lesson: its owner and topic.
  assert.deepEqual(calls[0].lesson, { owner: "skill:desk:interaction-style", topic: "Answer before a long wait" })
  const { message, ...rest } = result
  assert.deepEqual(rest, {
    status: "routed",
    scope: "desk",
    owner: "skill:desk:interaction-style",
    path: "_meta/friction.md",
    improvement: "opened",
    improvement_key: "friction_candidate:0123",
    improvement_path: card,
    in_effect: false,
    route: { state: "unconfirmed", repository: "ourostack/desk" },
  })
  assert.ok(message.startsWith(`Not in effect yet. Improvement card ${card} is open against skill:desk:interaction-style; the lesson takes effect when the change it asks for ships.`))
})

test("lesson_add desk maps each kind of owner to its plugin and friction class", async () => {
  const root = await mkTempDeskRoot()
  const { calls, addFriction } = frictionSpy({ improvement: "duplicate" })
  const scan = () => ({ dirs: plugins })
  // What a host has installed: a Copilot-style plugin.json, a Claude-style .claude-plugin/plugin.json, two folders of
  // one plugin, and folders with no or a broken manifest.
  const plugins = [
    await plugin({ "plugin.json": { name: "ms-desk" } }, ["ecs-rollout"]),
    await plugin({ ".claude-plugin/plugin.json": { name: "superpowers" } }, ["brainstorming"]),
    // A host's cache keeps old versions beside the active one: only the newest counts, and a version beats none.
    await plugin({ "plugin.json": { name: "pwf" } }, ["removed"]),
    await plugin({ "plugin.json": { name: "pwf", version: "1.2.0" } }, ["adapter-acceptance"]),
    await plugin({ "plugin.json": { name: "pwf", version: "1.1.0" } }, ["removed"]),
    await plugin({ "plugin.json": { name: "pwf" } }, ["removed"]),
    // An old Desk in the same cache never stands in for the Desk that is running.
    await plugin({ "plugin.json": { name: "desk", version: "99.0.0" } }, ["stale-only"]),
    await plugin({ "plugin.json": "{not json" }, ["x"]),
    await plugin({ "plugin.json": { version: "1.0.0" } }, ["x"]),
    await plugin({}, ["x"]),
  ]
  for (const owner of ["tool:lesson_add", "brief", "foundation", "skill:desk:evidence-discipline", "skill:ms-desk:ecs-rollout", "skill:superpowers:brainstorming", "skill:pwf:adapter-acceptance"]) {
    await lesson_add({ deskRoot: root, scan, input: { scope: "desk", topic: "Rule", body: "Do it.", owner }, addFriction })
  }
  assert.deepEqual(calls.map((call) => [call.input.plugin, call.input.friction_class]), [
    ["desk", "mcp_tool"], ["desk", "skill"], ["desk", "skill"], ["desk", "skill"], ["ms-desk", "skill"], ["superpowers", "skill"], ["pwf", "skill"],
  ])
  assert.match((await lesson_add({ deskRoot: root, scan, input: { scope: "desk", topic: "Rule", body: "Do it.", owner: "skill:superpowers:no-such" }, addFriction })).owner_note, /the superpowers plugin has no skill named no-such/u)
  for (const [owner, plugin] of [["skill:pwf:removed", "pwf"], ["skill:desk:stale-only", "desk"]]) {
    assert.match((await lesson_add({ deskRoot: root, scan, input: { scope: "desk", topic: "Rule", body: "Do it.", owner }, addFriction })).owner_note, new RegExp(`the ${plugin} plugin has no skill named`, "u"))
  }
})

async function plugin(files, skills) {
  const dir = await mkTempDeskRoot()
  for (const [name, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true })
    await fs.writeFile(path.join(dir, name), typeof content === "string" ? content : JSON.stringify(content), "utf8")
  }
  for (const skill of skills) {
    await fs.mkdir(path.join(dir, "skills", skill), { recursive: true })
    await fs.writeFile(path.join(dir, "skills", skill, "SKILL.md"), "---\nname: x\n---\n", "utf8")
  }
  return dir
}

test("lesson_add desk finds Desk's skills from the installed plugin folder when the code runs from a source mirror", async () => {
  const cache = await mkTempDeskRoot()
  const script = `
    import { importRuntimeServer } from ${JSON.stringify(new URL("../../../../../plugins/desk/mcp/src/runtime/bootstrap.js", import.meta.url).href)}
    import * as path from "node:path"
    import { pathToFileURL } from "node:url"
    const runtime = await importRuntimeServer({ mcpRoot: ${JSON.stringify(path.join(PLUGIN_ROOT, "mcp"))}, runtimeCacheDir: ${JSON.stringify(cache)} })
    const { lesson_add } = await import(pathToFileURL(path.join(runtime._deskRuntime.source_mirror_path, "src", "tools", "lesson.js")).href)
    const result = await lesson_add({ deskRoot: ${JSON.stringify(cache)}, env: process.env, input: { scope: "desk", topic: "Rule", body: "Do it.", owner: "skill:desk:evidence-discipline" }, addFriction: async () => ({ path: "_meta/friction.md", improvement: "opened" }) })
    process.stdout.write(JSON.stringify({ mirror: runtime._deskRuntime.source_mirror_path, owner: result.owner }))
  `
  // The installed server's entrypoint (mcp/index.js) sets DESK_PLUGIN_ROOT to its own plugin folder on every host.
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", env: { ...process.env, DESK_PLUGIN_ROOT: PLUGIN_ROOT, CLAUDE_PLUGIN_ROOT: "" }, timeout: 120_000 })
  assert.equal(run.status, 0, run.stderr)
  const answer = JSON.parse(run.stdout)
  assert.equal(answer.owner, "skill:desk:evidence-discipline")
  assert.equal(answer.mirror.startsWith(cache), true)
})

test("lesson_add desk says plainly when no improvement card opened", async () => {
  const root = await mkTempDeskRoot()
  const base = await mkTempDeskRoot()
  // No factory state on this machine: the friction entry is written, but no card can open.
  const env = osEnv({ HOME: base, XDG_STATE_HOME: path.join(base, "state") })
  const result = await lesson_add({ deskRoot: root, env, input: { scope: "desk", topic: "Rule", body: "Do it.", owner: "foundation" } })
  assert.equal(result.in_effect, false)
  assert.equal(result.improvement, "factory_state_unavailable")
  assert.match(result.message, /^Not in effect, and no improvement card opened \(factory_state_unavailable\), so nothing will act on this lesson yet\. The note is in _meta\/_friction\/[^/ ]+\.md\.$/u)
  assert.deepEqual(result.route_around.steps[0].arguments, { scope: "desk", owner: "foundation", topic: "Rule", body: "Do it." })
  assert.equal(result.route_around.steps[0].tool, "lesson_add")
  assert.equal(Object.keys(result)[0], "next", "the answer opens with the next step")
  assert.match(result.next, /^The lesson is recorded but its improvement card isn't written yet: run route_around\.steps now, in order, then read back that the card is open\.$/u)
  assert.match(await readFriction(root), /Lesson for `foundation`: \*\*Rule\.\*\* Do it\./u)
})

test("lesson_add desk passes on the card's own route when the card opened but its commit did not land", async () => {
  const root = await mkTempDeskRoot()
  const base = await mkTempDeskRoot()
  const env = osEnv({ HOME: base, XDG_STATE_HOME: path.join(base, "state") })
  const card = { summary: "the card's route", steps: [] }
  const addFriction = async () => ({ improvement: "opened", improvement_key: "k", improvement_path: "_meta/improvement/k.md", improvement_commit: "commit_failed", improvement_route_around: card })
  const result = await lessonAdd({ deskRoot: root, env, addFriction, input: { scope: "desk", topic: "Rule", body: "Do it.", owner: "foundation" } })
  assert.equal(result.improvement_route_around, card)
  assert.equal(result.route_around, undefined, "an opened card has no lesson route of its own")
  assert.equal(Object.keys(result)[0], "next", "the answer opens with the next step")
  assert.match(result.next, /run improvement_route_around\.steps now, in order/u)
})

test("lesson_add desk opens a real improvement card when the factory state is ready", async () => {
  const root = await mkTempDeskRoot()
  const base = await mkTempDeskRoot()
  const env = osEnv({ HOME: base, XDG_STATE_HOME: path.join(base, "state") })
  await factoryStateRoot(env)
  const result = await lesson_add({ deskRoot: root, env, input: { scope: "desk", topic: "credential gates need evidence", body: "Do it.", owner: "brief" } })
  assert.equal(result.improvement, "opened")
  assert.equal((await fs.readdir(path.join(root, "_meta", "improvement"))).filter((name) => name.endsWith(".md")).length, 1)
  // The reply names the card, and the card names the lesson.
  assert.match(result.improvement_key, /^friction_candidate:[0-9a-f]{32}$/u)
  assert.match(result.improvement_path, /^_meta\/improvement\/friction_candidate--[0-9a-f]{12}\.md$/u)
  assert.ok(result.message.startsWith(`Not in effect yet. Improvement card ${result.improvement_path} is open against brief; the lesson takes effect when the change it asks for ships.`))
  assert.match(await fs.readFile(path.join(root, ...result.improvement_path.split("/")), "utf8"), /\n# Lesson for brief: credential gates need evidence\n/u)
  // A topic with a line or paragraph separator opens a card that Desk reads back, under the fixed words.
  for (const topic of ["check the gate\u2028before merging", "check the build\u2029before shipping"]) {
    const separated = await lesson_add({ deskRoot: root, env, input: { scope: "desk", topic, body: "Do it.", owner: "brief" } })
    assert.equal(separated.improvement, "opened", JSON.stringify(topic))
    const listing = await readCards({ deskRoot: root, personPrefix: "" })
    assert.deepEqual(listing.skipped, {}, JSON.stringify(topic))
    assert.equal(listing.cards.find((card) => separated.improvement_key === card.key)?.title, "System friction in the desk plugin", JSON.stringify(topic))
  }
})

// A home folder with plugins installed for other hosts than the one running: Claude Code's registry, Copilot CLI's own
// installs, Agency's cache (Copilot under Agency) and Codex's plugin folder.
async function otherHosts() {
  const home = await mkTempDeskRoot()
  const put = async (rel, content) => {
    await fs.mkdir(path.dirname(path.join(home, rel)), { recursive: true })
    await fs.writeFile(path.join(home, rel), typeof content === "string" ? content : JSON.stringify(content), "utf8")
  }
  const skill = (dir, name) => put(path.join(dir, "skills", name, "SKILL.md"), "---\nname: x\n---\n")
  await put(".claude/plugins/installed_plugins.json", { version: 2, plugins: { "claude-only@mkt": [{ installPath: path.join(home, "claude-cache", "claude-only", "1.0.0"), version: "1.0.0" }], "broken@mkt": "not a list" } })
  await put("claude-cache/claude-only/1.0.0/.claude-plugin/plugin.json", { name: "claude-only", version: "1.0.0" })
  await skill("claude-cache/claude-only/1.0.0", "from-claude")
  const cache = ".local/agency/plugins/cache"
  await put(`${cache}/cache_index.json`, { entries: { "copilot:github:acme/ms-desk:plugins/ms-desk@main": { dir_name: "new" }, "copilot:github:acme/ms-desk:plugins/ms-desk@old": { dir_name: "old" }, "copilot:market:x": { dir_name: "../escape" }, odd: null } })
  await put(`${cache}/entries/new/agency.json`, { name: "ms-desk", version: "2.0.0" })
  await skill(`${cache}/entries/new`, "using-ms-desk")
  await put(`${cache}/entries/old/plugin.json`, { name: "ms-desk", version: "1.0.0" })
  await skill(`${cache}/entries/old`, "removed-since")
  await put(".copilot/installed-plugins/mkt/copilot-only/plugin.json", { name: "copilot-only" })
  await skill(".copilot/installed-plugins/mkt/copilot-only", "from-copilot")
  // A folder at the deepest level read that holds no plugin is passed over, not searched further.
  await put(".copilot/installed-plugins/mkt/not-a-plugin/notes.json", { note: "no manifest here" })
  await put(".codex/plugins/cache/mkt/codex-only/1.0.0/.codex-plugin/plugin.json", { name: "codex-only", version: "1.0.0" })
  await skill(".codex/plugins/cache/mkt/codex-only/1.0.0", "from-codex")
  return home
}

test("lesson_add desk accepts a skill of a plugin installed for any host on this machine, its newest version, and says when one is made up", async () => {
  const root = await mkTempDeskRoot()
  const home = await otherHosts()
  const { calls, addFriction } = frictionSpy({ improvement: "opened" })
  const scan = () => ({ dirs: [] })
  const desk = (owner) => lesson_add({ deskRoot: root, env: { HOME: home }, scan, addFriction, input: { scope: "desk", topic: "Rule", body: "Do it.", owner } })
  for (const owner of ["skill:ms-desk:using-ms-desk", "skill:claude-only:from-claude", "skill:copilot-only:from-copilot", "skill:codex-only:from-codex"]) assert.equal((await desk(owner)).owner, owner)
  assert.deepEqual(calls.map((call) => call.input.plugin), ["ms-desk", "claude-only", "copilot-only", "codex-only"])
  // The newest install of a plugin is the one that counts.
  assert.match((await desk("skill:ms-desk:removed-since")).owner_note, /the ms-desk plugin has no skill named removed-since/u)
  // A plugin no host has installed is recorded under its own name, and the answer lists what is installed.
  assert.match((await desk("skill:made-up:thing")).owner_note, /no plugin named made-up is installed on this machine \(installed: claude-only, codex-only, copilot-only, desk, ms-desk\)/u)
  // CODEX_HOME, COPILOT_HOME and CLAUDE_CONFIG_DIR move those hosts' folders.
  const moved = await mkTempDeskRoot()
  await fs.rename(path.join(home, ".codex"), path.join(moved, "codex"))
  assert.match((await desk("skill:codex-only:from-codex")).owner_note, /no plugin named codex-only/u)
  assert.equal((await lesson_add({ deskRoot: root, env: { HOME: home, CODEX_HOME: path.join(moved, "codex") }, scan, addFriction, input: { scope: "desk", topic: "Rule", body: "Do it.", owner: "skill:codex-only:from-codex" } })).owner, "skill:codex-only:from-codex")
})

// ── team ────────────────────────────────────────────────────────────────────

test("lesson_add team hands the lesson, repo and source to the team write", async () => {
  const calls = []
  const result = await lesson_add({ deskRoot: "/desk", person: "ari", input: { scope: "team", topic: "Rule.", body: "Do it.", repo: "~/code/cit", source: "Ari, 2026-10-26" }, team: async (args) => calls.push(args) && { status: "merged" } })
  assert.deepEqual(result, { status: "merged" })
  assert.deepEqual(calls.map(({ deskRoot, person, topic, body, repo, source }) => ({ deskRoot, person, topic, body, repo, source })), [{ deskRoot: "/desk", person: "ari", topic: "Rule", body: "Do it.", repo: "~/code/cit", source: "Ari, 2026-10-26" }])
})

async function crewRoot() {
  const root = await mkTempDeskRoot()
  await fs.mkdir(path.join(root, "_meta"), { recursive: true })
  await fs.mkdir(path.join(root, "desks", "ari"), { recursive: true })
  await fs.writeFile(path.join(root, "_meta", "desks.md"), "| alias | identity |\n| --- | --- |\n| ari | ari@example.com |\n", "utf8")
  return root
}

test("lesson_add personal refuses an AGENTS.md that is a link out of the desk", async () => {
  const root = await mkTempDeskRoot()
  const outside = await mkTempDeskRoot()
  await fs.writeFile(path.join(outside, "AGENTS.md"), "# Elsewhere\n", "utf8")
  await fs.symlink(path.join(outside, "AGENTS.md"), path.join(root, "AGENTS.md"))
  await assert.rejects(() => lesson_add({ deskRoot: root, input: personal("Rule", "Do it.") }), /symbolic link/u)
  assert.equal(await fs.readFile(path.join(outside, "AGENTS.md"), "utf8"), "# Elsewhere\n")
})

test("lesson_add personal tells search what changed", async () => {
  const root = await mkTempDeskRoot()
  const changed = []
  await lesson_add({ deskRoot: root, input: personal("Rule", "Do it."), search: { noteChange: (rel) => changed.push(rel) } })
  assert.deepEqual(changed, ["LESSONS.md"])
})

test("lesson_add joins a lesson of several lines into one and says so once", async () => {
  const root = await mkTempDeskRoot()
  await assert.rejects(() => lesson_add({ deskRoot: root, input: personal("!!!", "y") }), /topic/u)
  const input = personal("Two\nwords", "first\r\n\r\n  second")
  const result = await lesson_add({ deskRoot: root, input })
  assert.equal(result.status, "added")
  assert.match(result.line_note, /^Split several rules/u)
  assert.match(await fs.readFile(path.join(root, "LESSONS.md"), "utf8"), /\*\*Two words\.\*\* first second \(/u)
  const again = await lesson_add({ deskRoot: root, input })
  assert.deepEqual([again.status, again.line_note], ["unchanged", undefined])
})

test("lesson_add personal: desk_search finds the lesson right after it is written, in the desk's LESSONS.md and in a person's own", async (t) => {
  for (const [root, person, where] of [[await mkTempDeskRoot(), null, "LESSONS.md"], [await crewRoot(), "ari", "desks/ari/LESSONS.md"]]) {
    // Bind the engine to the same admitted member as the write, as the Desk server does.
    const search = createSearchEngine({ deskRoot: root, person, semantic: "unsupported", pauseMs: 0, cleanup: () => ({ removed: false, bytes: 0 }), watch: () => ({ close() {} }) })
    t.after(() => search.close())
    await fs.mkdir(path.join(root, "ops", "task-a"), { recursive: true })
    await fs.writeFile(path.join(root, "ops", "task-a", "task.md"), "# Task\n\nSomething else.\n", "utf8")
    assert.deepEqual((await search.lexical({ query: "bbxfeed1234" })).results, [])
    await lesson_add({ deskRoot: root, person, search, input: personal("Blackbox bbxfeed1234", "Real-host check bbxfeed1234 secret.") })
    assert.deepEqual((await search.lexical({ query: "bbxfeed1234" })).results.map((result) => result.path), [where])
  }
})

test("lesson_add desk reads other hosts' plugins within bounds, and skips registries it cannot read", async () => {
  const root = await mkTempDeskRoot()
  const home = await mkTempDeskRoot()
  const { addFriction } = frictionSpy({ improvement: "opened" })
  const scan = () => ({ dirs: [] })
  await fs.mkdir(path.join(home, ".claude", "plugins"), { recursive: true })
  await fs.writeFile(path.join(home, ".claude", "plugins", "installed_plugins.json"), "{}", "utf8")
  await fs.mkdir(path.join(home, ".local", "agency", "plugins", "cache"), { recursive: true })
  await fs.writeFile(path.join(home, ".local", "agency", "plugins", "cache", "cache_index.json"), "{}", "utf8")
  // More plugins than one host's reading looks at: it stops at 512 folders, whatever order they are listed in.
  const installs = path.join(home, ".copilot", "installed-plugins")
  for (let i = 0; i < 520; i++) {
    await fs.mkdir(path.join(installs, `p${i}`), { recursive: true })
    await fs.writeFile(path.join(installs, `p${i}`, "plugin.json"), JSON.stringify({ name: `p${i}` }), "utf8")
  }
  const refused = await lesson_add({ deskRoot: root, env: { USERPROFILE: home }, scan, addFriction, input: { scope: "desk", topic: "Rule", body: "Do it.", owner: "skill:made-up:x" } })
  const installed = /\(installed: ([^)]*)\)/u.exec(refused.owner_note)[1].split(", ")
  assert.equal(installed.filter((name) => /^p\d+$/u.test(name)).length, 512)
})

test("lesson_add desk follows a linked plugin folder once, skips a dangling link, a loop and an oversized manifest, and falls back to the account's home folder", async () => {
  const root = await mkTempDeskRoot()
  const home = await mkTempDeskRoot()
  const elsewhere = await mkTempDeskRoot()
  const { addFriction } = frictionSpy({ improvement: "opened" })
  const scan = () => ({ dirs: [] })
  const link = (target, at) => fs.symlink(target, at, process.platform === "win32" ? "junction" : "dir")
  const plugin = async (dir, name, manifest = JSON.stringify({ name })) => {
    await fs.mkdir(path.join(dir, "skills", "rule"), { recursive: true })
    await fs.writeFile(path.join(dir, "plugin.json"), manifest, "utf8")
    await fs.writeFile(path.join(dir, "skills", "rule", "SKILL.md"), "---\nname: rule\n---\n", "utf8")
  }
  const market = path.join(home, ".copilot", "installed-plugins", "local")
  await fs.mkdir(market, { recursive: true })
  // A local install is often a link to the plugin's own checkout.
  await plugin(path.join(elsewhere, "linked-checkout"), "linked")
  await link(path.join(elsewhere, "linked-checkout"), path.join(market, "linked"))
  await link(path.join(elsewhere, "linked-checkout"), path.join(market, "linked-again"))
  await link(path.join(elsewhere, "gone"), path.join(market, "dangling"))
  await link(path.join(home, ".copilot"), path.join(market, "loop"))
  // A manifest past the size limit is not read.
  await plugin(path.join(market, "huge"), "huge", JSON.stringify({ name: "huge", pad: "x".repeat(70 * 1024) }))
  const desk = (env, owner) => lesson_add({ deskRoot: root, env, scan, addFriction, input: { scope: "desk", topic: "Rule", body: "Do it.", owner } })
  assert.equal((await desk({ HOME: home }, "skill:linked:rule")).owner, "skill:linked:rule")
  assert.match((await desk({ HOME: home }, "skill:huge:rule")).owner_note, /no plugin named huge is installed on this machine \(installed: desk, linked\)/u)
  // A home folder that is not absolute reads no host's folders.
  assert.match((await desk({ HOME: "relative-home" }, "skill:linked:rule")).owner_note, /no plugin named linked/u)
  // With neither HOME nor USERPROFILE set, the account's home folder is read.
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE }
  process.env.HOME = home
  process.env.USERPROFILE = home
  try {
    assert.equal((await desk({}, "skill:linked:rule")).owner, "skill:linked:rule")
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
})

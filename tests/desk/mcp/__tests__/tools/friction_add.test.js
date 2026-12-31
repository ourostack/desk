// friction_add — cross-cutting (no track) vs track-local; one file per entry.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { promises as fs } from "node:fs"
import { spawnSync } from "node:child_process"
import { friction_add as fileFriction } from "../../../../../plugins/desk/mcp/src/tools/friction.js"
import { withPublicationMode } from "../../../../../plugins/desk/mcp/src/runtime/publication-mode.js"
import { schedulePush } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { today } from "../../../../../plugins/desk/mcp/src/util/fm.js"
import { mkTempDeskRoot, exists, readFriction } from "./_helpers.js"
import { osEnv } from "../_os_env.js"
import { factoryStateRoot } from "../../../../../plugins/desk/mcp/src/factory/outbox.js"
import { fingerprintOf, isGeneric } from "../../../../../plugins/desk/mcp/src/factory/kaizen-file.js"
import { cardFile, claimNext, readCards, updateCard } from "../../../../../plugins/desk/mcp/src/desk/improvement-cards.js"
import { notCommitted } from "./_route_around.js"

// The older cases are about the entry and the card; none may reach GitHub, so they file no issue unless they say so.
const friction_add = (args) => fileFriction({ fileIssue: null, ...args })

function initGit(root) {
  const run = (args) => {
    const result = spawnSync("git", args, { cwd: root, encoding: "utf8" })
    assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`)
  }
  run(["init", "-q"])
  run(["config", "user.email", "test@example.com"])
  run(["config", "user.name", "Test"])
}

function gitStatus(root) {
  const result = spawnSync("git", ["-C", root, "status", "--short"], { encoding: "utf8" })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout
}

function lastCommitMessage(root) {
  const result = spawnSync("git", ["-C", root, "log", "-1", "--format=%s"], { encoding: "utf8" })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout.trim()
}

function lastCommitFiles(root) {
  const result = spawnSync("git", ["-C", root, "show", "--stat", "--format=", "--name-only", "HEAD"], { encoding: "utf8" })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout.split("\n").filter(Boolean).sort()
}

const CROSS_CUTTING = /^_meta\/_friction\/\d{4}-\d{2}-\d{2}-[^/]+\.[0-9a-f]{8}\.md$/u

test("friction_add (no track) writes the entry as a file of its own, named by its date, title and text", async () => {
  const root = await mkTempDeskRoot()
  const result = await friction_add({ deskRoot: root, input: { body: "## 2026-05-22 — onboarding hurts\n\nFoo.\n\n" } })
  assert.equal(result.status, "added")
  assert.match(result.path, CROSS_CUTTING)
  assert.ok(result.path.startsWith(`_meta/_friction/${today()}-onboarding-hurts.`), result.path)
  assert.equal(await fs.readFile(path.join(root, result.path), "utf8"), "## 2026-05-22 — onboarding hurts\n\nFoo.\n")
})

test("friction_add treats null, empty, undefined, and non-string track values as cross-cutting", async () => {
  for (const track of [null, "", undefined, 42]) {
    const root = await mkTempDeskRoot()
    const result = await friction_add({
      deskRoot: root,
      input: { track, body: `cross-cutting ${String(track)}` },
    })

    assert.match(result.path, CROSS_CUTTING)
    assert.match(await readFriction(root), /cross-cutting/)
  }
})

test("friction_add (with track) writes to <track>/_friction/, named by its theme", async () => {
  const root = await mkTempDeskRoot()
  const result = await friction_add({
    deskRoot: root,
    input: {
      track: "europe-trip",
      theme: "Visa Logistics",
      body: "## Visa friction\n\nDetails.",
    },
  })
  assert.equal(result.status, "added")
  assert.match(result.path, /^europe-trip\/_friction\/\d{4}-\d{2}-\d{2}-visa-logistics\.[0-9a-f]{8}\.md$/)

  const filePath = path.join(root, result.path)
  const content = await fs.readFile(filePath, "utf8")
  assert.match(content, /Visa friction/)
})

test("entries added at once are all kept, the same one twice is kept once, and older logs are never touched", async () => {
  const root = await mkTempDeskRoot()
  const old = path.join(root, "_meta", "friction.md")
  await fs.mkdir(path.dirname(old), { recursive: true })
  await fs.writeFile(old, "An older entry.\n", "utf8")
  const add = (body) => friction_add({ deskRoot: root, input: { theme: "tools", body } })
  const results = await Promise.all(["first note", "second note", "first note", "third note\n"].map(add))
  assert.equal(results[0].path, results[2].path)
  assert.equal(new Set(results.map((result) => result.path)).size, 3)
  const text = await readFriction(root)
  for (const note of ["first note", "second note", "third note"]) assert.equal(text.split(note).length, 2, note)
  assert.equal(await fs.readFile(old, "utf8"), "An older entry.\n")
})

test("an entry's file name takes the theme, else the title, else the first line, cut short, else untitled", async () => {
  const root = await mkTempDeskRoot()
  const env = await stateEnv()
  const named = async (input) => path.basename((await friction_add({ deskRoot: root, input, env })).path).slice("2026-01-01-".length).replace(/\.[0-9a-f]{8}\.md$/u, "")
  assert.equal(await named({ theme: "Tools", about: "system", title: "A title", body: "x" }), "tools")
  assert.equal(await named({ about: "system", title: "A title", body: "x" }), "a-title")
  assert.equal(await named({ body: "\nThe first line.\nThe second." }), "the-first-line")
  assert.equal(await named({ body: `${"word ".repeat(30)}` }), "word-word-word-word-word-word-word-word")
  assert.equal(await named({ body: "!!!" }), "untitled")
})

test("friction_add requires a body", async () => {
  const root = await mkTempDeskRoot()
  await assert.rejects(
    () => friction_add({ deskRoot: root }),
    /body.*required/,
  )
  await assert.rejects(
    () => friction_add({ deskRoot: root, input: {} }),
    /body.*required/,
  )
  await assert.rejects(
    () => friction_add({ deskRoot: root, input: { body: 123 } }),
    /body.*required/,
  )
})

// ── about: "system" — friction about the system becomes a kaizen card ────────

// An isolated factory state folder for each call, so no test reaches the real one.
async function stateEnv({ ready = true } = {}) {
  const base = await mkTempDeskRoot()
  const env = osEnv({ HOME: base, XDG_STATE_HOME: path.join(base, "state") })
  if (ready) await factoryStateRoot(env)
  return env
}

const URL = "https://github.com/ourostack/factory/issues/12"
const JOB = "9f2c4b1a7d3e5f60718293a4b5c6d7e8"

function cardFiler(answer) {
  const calls = []
  const fileCard = async (env, options) => {
    calls.push({ env, options })
    return answer
  }
  return { calls, fileCard }
}

test("friction_add about system records a kaizen candidate on the desk and files nothing", async () => {
  const root = await mkTempDeskRoot()
  const { calls, fileCard } = cardFiler({ result: "filed", url: URL })
  const env = await stateEnv()
  const result = await friction_add({
    deskRoot: root,
    input: { about: "system", title: "  Shell tool calls fail often ", body: "Most tool failures are shell calls.\n", friction_class: "mcp_tool", signal: "tool_failures", evidence_jobs: [JOB] },
    fileCard,
    env,
  })
  const fp = await fingerprintOf(env, { plugin: "desk", frictionClass: "mcp_tool", title: "Shell tool calls fail often" })
  assert.deepEqual(withoutCard(result), { status: "added", path: result.path, kaizen: "candidate", improvement: "opened", improvement_commit: "not_git" })
  assert.equal(calls.length, 0)
  const content = await readFriction(root)
  assert.equal(content, `Most tool failures are shell calls.\n\nSystem friction: "Shell tool calls fail often"; plugin \`desk\`, class \`mcp_tool\`, measure \`tool_failures\`, evidence jobs ${JOB}.\n\nImprovement card key: \`friction_candidate:${fp}\`.\n`)
  assert.equal(content.includes("curator"), false)
  await friction_add({ deskRoot: root, input: { about: "system", title: "Draft", body: "b", plugin: "superpowers", evidence_jobs: "not a list" }, fileCard, env: await stateEnv() })
  assert.match(await readFriction(root), /"Draft"; plugin `superpowers`, class `other`, measure not chosen, evidence jobs none yet\.\n\nImprovement card key: `friction_candidate:[0-9a-f]{32}`\.\n/u)
  assert.equal(calls.length, 0)
})

test("friction_add with file_card files the card after the desk write is ready and records the outcome", async () => {
  const root = await mkTempDeskRoot()
  const env = await stateEnv()
  const { calls, fileCard } = cardFiler({ result: "filed", store: "ourostack/factory", url: URL, visibility: "public" })
  const input = { about: "system", file_card: true, track: "t1", theme: "tools", title: "Shell tool calls fail often", body: "Most tool failures are shell calls.", plugin: "desk", friction_class: "mcp_tool", signal: "tool_failures", evidence_jobs: [JOB] }
  const result = await friction_add({ deskRoot: root, input, env, fileCard })
  assert.match(result.path, /^t1\/_friction\/\d{4}-\d{2}-\d{2}-tools\.[0-9a-f]{8}\.md$/u)
  assert.deepEqual(withoutCard(result), { status: "filed", path: result.path, url: URL, kaizen: "filed", improvement: "opened", improvement_commit: "not_git" })
  assert.equal(calls[0].env, env)
  assert.deepEqual(calls[0].options, { deskRoot: root, title: "Shell tool calls fail often", body: "Most tool failures are shell calls.", plugin: "desk", frictionClass: "mcp_tool", signal: "tool_failures", evidenceJobs: [JOB] })
  assert.match(await fs.readFile(path.join(root, result.path), "utf8"), /Kaizen card for "Shell tool calls fail often": filed at https:\/\/github\.com\/ourostack\/factory\/issues\/12\n\nImprovement card key: `friction_candidate:[0-9a-f]{32}`\.\n$/u)
  const again = cardFiler({ result: "duplicate", store: "ourostack/factory", url: URL, visibility: "public" })
  const second = await friction_add({ deskRoot: root, input, env, fileCard: again.fileCard })
  assert.deepEqual(withoutCard(second), { status: "filed", path: second.path, url: URL, kaizen: "duplicate", improvement: "duplicate", improvement_commit: "not_git" })
  assert.match(await fs.readFile(path.join(root, second.path), "utf8"), /already open at https:\/\/github\.com\/ourostack\/factory\/issues\/12\n\nImprovement card key: `friction_candidate:[0-9a-f]{32}`\.\n$/u)
})

test("friction_add with file_card keeps the candidate on the desk with the reason when the card is not filed", async () => {
  const root = await mkTempDeskRoot()
  const { calls, fileCard } = cardFiler({ result: "route_unknown" })
  const result = await friction_add({ deskRoot: root, input: { about: "system", file_card: true, title: "A generic title", body: "The friction." }, env: await stateEnv(), fileCard })
  assert.deepEqual(withoutCard(result), { status: "added", path: result.path, kaizen: "route_unknown", improvement: "opened", improvement_commit: "not_git" })
  assert.deepEqual(calls[0].options, { deskRoot: root, title: "A generic title", body: "The friction.", plugin: "desk", frictionClass: "other", signal: null, evidenceJobs: [] })
  assert.match(await readFriction(root), /^Kaizen card for "A generic title": not filed \(route_unknown\); it stays a candidate\.\n\nImprovement card key: `friction_candidate:[0-9a-f]{32}`\.\n$/u)
})

test("friction_add files nothing when the desk write target cannot be prepared", async () => {
  const root = await mkTempDeskRoot()
  await fs.writeFile(path.join(root, "t1"), "a file where the track folder should be", "utf8")
  const { calls, fileCard } = cardFiler({ result: "filed", url: URL })
  await assert.rejects(() => friction_add({ deskRoot: root, input: { about: "system", file_card: true, track: "t1", title: "A title", body: "b" }, fileCard }))
  assert.equal(calls.length, 0)
})

test("friction_add about setup, or with no about, stays on the desk and files nothing", async () => {
  const root = await mkTempDeskRoot()
  const { calls, fileCard } = cardFiler({ result: "filed", url: URL })
  const local = await friction_add({ deskRoot: root, input: { about: "setup", body: "Local setup." }, fileCard })
  assert.deepEqual(local, { status: "added", path: local.path })
  assert.equal((await friction_add({ deskRoot: root, input: { body: "Also local.", file_card: false }, fileCard })).status, "added")
  assert.equal(calls.length, 0)
})

test("friction_add rejects malformed system friction before writing anything", async () => {
  const root = await mkTempDeskRoot()
  await assert.rejects(() => friction_add({ deskRoot: root, input: { about: "other", body: "x" } }), /about/u)
  await assert.rejects(() => friction_add({ deskRoot: root, input: { about: "system", body: "x" } }), /title/u)
  await assert.rejects(() => friction_add({ deskRoot: root, input: { about: "system", title: "two\nlines", body: "x" } }), /title/u)
  await assert.rejects(() => friction_add({ deskRoot: root, input: { about: "system", title: "t", plugin: "Not A Plugin", body: "x" } }), /plugin/u)
  await assert.rejects(() => friction_add({ deskRoot: root, input: { about: "system", title: "t", plugin: 5, body: "x" } }), /plugin/u)
  await assert.rejects(() => friction_add({ deskRoot: root, input: { about: "system", title: "t", friction_class: "vibes", body: "x" } }), /friction_class/u)
  await assert.rejects(() => friction_add({ deskRoot: root, input: { about: "system", title: "t", file_card: "yes", body: "x" } }), /file_card/u)
  await assert.rejects(() => friction_add({ deskRoot: root, input: { file_card: true, body: "x" } }), /only for system/u)
  assert.equal(await exists(path.join(root, "_meta")), false)
})

test("friction_add with file_card uses the factory's filer by default, which files nothing without a known route", async () => {
  const root = await mkTempDeskRoot()
  const env = await stateEnv()
  const result = await friction_add({ deskRoot: root, input: { about: "system", file_card: true, title: "A generic title", body: "The friction." }, env })
  assert.equal(result.kaizen, "route_unknown")
})

// ── M4-6 Part 2: stage + commit ─────────────────────────────────────────────

test("friction_add stages and commits exactly the friction file it wrote", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  const result = await friction_add({
    deskRoot: root,
    input: { body: "## 2026-05-22 — onboarding hurts\n\nFoo." },
    schedulePush: () => {},
  })
  assert.equal(result.status, "added")
  assert.equal(result.commit, undefined, "no commit field on a normal, silent success")
  assert.equal(gitStatus(root), "")
  assert.equal(lastCommitMessage(root), "friction_add: desk-plugin")
  assert.deepEqual(lastCommitFiles(root), [result.path])
})

test("friction_add names the commit after the given plugin for system friction", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  const { calls, fileCard } = cardFiler({ result: "route_unknown" })
  const result = await friction_add({
    deskRoot: root,
    input: { about: "system", title: "A generic title", plugin: "desk-tidy", body: "The friction." },
    env: await stateEnv(),
    fileCard,
    schedulePush: () => {},
  })
  assert.equal(result.status, "added")
  assert.equal(calls.length, 0)
  const log = spawnSync("git", ["-C", root, "log", "--format=%s"], { encoding: "utf8" }).stdout.trim().split("\n")
  assert.equal(log[1], "friction_add: desk-tidy")
})

test("friction_add commits only its own file, leaving another process's staged, unrelated file untouched (TOCTOU)", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)

  // Simulates another process staging an unrelated path in the window
  // between friction_add's dirty check and its own stage/commit.
  await fs.writeFile(path.join(root, "unrelated.txt"), "another process's work\n")
  spawnSync("git", ["-C", root, "add", "--", "unrelated.txt"], { encoding: "utf8" })

  const result = await friction_add({
    deskRoot: root,
    input: { body: "## 2026-05-22 — onboarding hurts\n\nFoo." },
    schedulePush: () => {},
  })

  assert.equal(result.commit, undefined, "friction_add's own commit succeeded")
  assert.deepEqual(lastCommitFiles(root), [result.path])
  const status = gitStatus(root)
  assert.match(status, /^A  unrelated\.txt$/m, "the unrelated path is still staged, not swept into this commit")
})

test("friction_add reports a commit failure without losing the write", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("commit")) return { status: 1, stdout: "", stderr: "commit boom" }
    return spawnSync(cmd, args, opts)
  }
  const calls = []
  const schedulePush = (opts) => calls.push(opts)
  const result = await friction_add({
    deskRoot: root,
    input: { body: "## 2026-05-22 — onboarding hurts\n\nFoo." },
    spawnGit,
    schedulePush,
  })
  assert.equal(result.status, "added", "the write itself is never lost to a commit failure")
  assert.ok(await exists(path.join(root, result.path)))
  assert.deepEqual(notCommitted(result.commit), { status: "failed", reason: "commit boom" })
  assert.equal(calls.length, 0, "schedulePush is never called when the commit fails")
})

test("friction_add reports a staging failure without losing the write", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("add")) return { status: 1, stdout: "", stderr: "add boom" }
    return spawnSync(cmd, args, opts)
  }
  const result = await friction_add({
    deskRoot: root,
    input: { body: "## 2026-05-22 — onboarding hurts\n\nFoo." },
    spawnGit,
  })
  assert.equal(result.status, "added", "the write itself is never lost to a staging failure")
  assert.deepEqual(notCommitted(result.commit), { status: "failed", reason: "add boom" }, "a stage failure is reported, not swallowed as a silent success")
  assert.ok(await exists(path.join(root, result.path)))
})

test("friction_add commits a second entry, and says nothing new when the same one is added again", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  const add = (body) => friction_add({ deskRoot: root, input: { body }, schedulePush: () => {} })
  await add("First entry.")
  const second = await add("Second entry.")
  assert.equal(second.commit, undefined)
  assert.deepEqual(lastCommitFiles(root), [second.path])
  assert.deepEqual(await add("Second entry."), second)
  assert.equal(gitStatus(root), "")
})

test("friction_add skips staging and committing silently on a non-Git desk", async () => {
  const root = await mkTempDeskRoot()
  const calls = []
  const schedulePush = (opts) => calls.push(opts)
  const result = await friction_add({
    deskRoot: root,
    input: { body: "## 2026-05-22 — onboarding hurts\n\nFoo." },
    schedulePush,
  })
  assert.equal(result.status, "added")
  assert.equal(result.commit, undefined)
  assert.equal(calls.length, 0, "schedulePush is never called on a non-Git desk")
})

test("friction_add stages and commits a track-local friction file", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  const result = await friction_add({
    deskRoot: root,
    input: { track: "t1", theme: "tools", body: "Track-local friction." },
    schedulePush: () => {},
  })
  assert.equal(result.status, "added")
  assert.match(result.path, /^t1\/_friction\/\d{4}-\d{2}-\d{2}-tools\.[0-9a-f]{8}\.md$/u)
  assert.equal(gitStatus(root), "")
  assert.deepEqual(lastCommitFiles(root), [result.path.split(path.sep).join("/")])
})

// ── M4-6 Part 3: schedule push ──────────────────────────────────────────────

test("friction_add schedules a push exactly once with the desk root after a successful, silent commit", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  const calls = []
  const schedulePush = (opts) => calls.push(opts)
  const result = await friction_add({
    deskRoot: root,
    input: { body: "## 2026-05-22 — onboarding hurts\n\nFoo." },
    schedulePush,
  })
  assert.equal(result.commit, undefined, "no commit field on a normal, silent success")
  assert.deepEqual(calls, [{ root }])
})

// ── about: "system" — the improvement card ──────────────────────────────────

const NOTE = "Private sentinel body: the operator's api notes live at /Users/someone/secret.txt"
const sysInput = (extra = {}) => ({ about: "system", title: "Shell tool calls fail often", body: NOTE, friction_class: "mcp_tool", signal: "tool_failures", evidence_jobs: [JOB], ...extra })

// A result without the card's key and path, which the tests below check on their own.
const withoutCard = ({ improvement_key: _key, improvement_path: _path, ...rest }) => rest

async function cardsOf(root, prefix = "") {
  return (await readCards({ deskRoot: root, personPrefix: prefix })).cards
}

test("a system friction call names the card it opened or found: its key and its path in the desk", async () => {
  const root = await mkTempDeskRoot()
  const env = await stateEnv()
  const fingerprint = await fingerprintOf(env, { plugin: "desk", frictionClass: "mcp_tool", title: "Shell tool calls fail often" })
  const result = await friction_add({ deskRoot: root, input: sysInput(), env })
  assert.equal(result.improvement_key, `friction_candidate:${fingerprint}`)
  assert.equal(path.join(root, ...result.improvement_path.split("/")), cardFile(root, "", result.improvement_key))
  assert.match(result.improvement_path, /^_meta\/improvement\/friction_candidate--[0-9a-f]{12}\.md$/u)
  assert.equal(await exists(path.join(root, ...result.improvement_path.split("/"))), true)
  const again = await friction_add({ deskRoot: root, input: sysInput({ body: "other words" }), env })
  assert.deepEqual([again.improvement, again.improvement_key, again.improvement_path], ["duplicate", result.improvement_key, result.improvement_path])
  // No card, nothing named.
  const bare = await mkTempDeskRoot()
  const none = await friction_add({ deskRoot: await mkTempDeskRoot(), input: sysInput(), env: osEnv({ HOME: bare, XDG_STATE_HOME: path.join(bare, "state") }) })
  assert.deepEqual([none.improvement, none.improvement_key, none.improvement_path], ["factory_state_unavailable", undefined, undefined])
})

test("a lesson's system friction gives its card the lesson's owner and topic as the title", async () => {
  const root = await mkTempDeskRoot()
  const env = await stateEnv()
  const result = await friction_add({ deskRoot: root, input: sysInput({ title: "Lesson for skill:desk:interaction-style: credential gates need evidence" }), env, lesson: { owner: "skill:desk:interaction-style", topic: "credential gates need evidence" } })
  assert.equal(result.improvement, "opened")
  assert.equal((await cardsOf(root))[0].title, "Lesson for skill:desk:interaction-style: credential gates need evidence")
})

test("a system friction call opens exactly one card keyed by the fingerprint, holding none of the note's body", async () => {
  const root = await mkTempDeskRoot()
  const env = await stateEnv()
  const fingerprint = await fingerprintOf(env, { plugin: "desk", frictionClass: "mcp_tool", title: "Shell tool calls fail often" })
  assert.match(fingerprint, /^[0-9a-f]{32}$/u)
  const result = await friction_add({ deskRoot: root, input: sysInput(), env })
  assert.equal(result.kaizen, "candidate")
  assert.equal(result.improvement, "opened")
  const cards = await cardsOf(root)
  assert.equal(cards.length, 1)
  assert.equal(cards[0].key, `friction_candidate:${fingerprint}`)
  assert.equal(cards[0].source, "friction_candidate")
  assert.equal(cards[0].title, "System friction in the desk plugin moving tool_failures")
  assert.match(await readFriction(root), new RegExp(`Improvement card key: \`friction_candidate:${fingerprint}\`\\.`, "u"))
  assert.deepEqual(cards[0].evidence, [`job:${JOB}`])
  assert.equal(cards[0].plugin, "desk")
  assert.equal(cards[0].signal, "tool_failures")
  const raw = await fs.readFile(cardFile(root, "", cards[0].key), "utf8")
  assert.equal(raw.includes("sentinel"), false)
  assert.equal(raw.includes("/Users/"), false)
  assert.equal(raw.includes(root), false)
})

test("the same system friction call again reports a duplicate and writes no second card", async () => {
  const root = await mkTempDeskRoot()
  const env = await stateEnv()
  assert.equal((await friction_add({ deskRoot: root, input: sysInput(), env })).improvement, "opened")
  const before = await fs.readdir(path.join(root, "_meta", "improvement"))
  const again = await friction_add({ deskRoot: root, input: sysInput({ body: "other words" }), env })
  assert.equal(again.improvement, "duplicate")
  assert.deepEqual(await fs.readdir(path.join(root, "_meta", "improvement")), before)
  assert.equal((await cardsOf(root)).length, 1)
})

test("a system friction call about a closed card reopens it", async () => {
  const root = await mkTempDeskRoot()
  const env = await stateEnv()
  await friction_add({ deskRoot: root, input: sysInput(), env })
  const claimed = await claimNext({ env, deskRoot: root, personPrefix: "" })
  assert.equal(claimed.result, "claimed")
  const closed = await updateCard({ deskRoot: root, personPrefix: "", key: claimed.card.key, claim_id: claimed.claim_id, patch: { state: "closed_unverified", close_reason: "wont_fix" } })
  assert.equal(closed.result, "updated")
  assert.equal((await friction_add({ deskRoot: root, input: sysInput(), env })).improvement, "reopened")
  const [card] = await cardsOf(root)
  assert.equal(card.state, "open")
  assert.equal(card.recurrences, 1)
})

test("a setup friction call opens no card", async () => {
  const root = await mkTempDeskRoot()
  const env = await stateEnv()
  const result = await friction_add({ deskRoot: root, input: { body: "Local setup.", about: "setup" }, env })
  assert.equal(result.improvement, undefined)
  assert.equal(await exists(path.join(root, "_meta", "improvement")), false)
})

test("a title that carries a secret or a command line never reaches the card", async () => {
  const root = await mkTempDeskRoot()
  const env = await stateEnv()
  for (const title of ["Fails: password=hunter2", "curl -H Authorization:Bearer-abc123 fails", "git push --force origin main fails", "Fails in /Users/someone/project"]) {
    const result = await friction_add({ deskRoot: root, input: sysInput({ title }), env })
    assert.equal(result.status, "added")
    assert.equal(result.improvement === "opened" || result.improvement === "duplicate", true, title)
  }
  for (const card of await cardsOf(root)) {
    const raw = await fs.readFile(cardFile(root, "", card.key), "utf8")
    for (const word of ["hunter2", "Bearer", "git push", "/Users/", "password"]) assert.equal(raw.includes(word), false, word)
    assert.equal(card.title, "System friction in the desk plugin moving tool_failures")
  }
  assert.match(await readFriction(root), /Private sentinel body/u)
})

test("the library's other refusals come back as the improvement code", async () => {
  const root = await mkTempDeskRoot()
  const env = await stateEnv()
  assert.equal((await friction_add({ deskRoot: root, input: sysInput({ signal: "not_a_measure" }), env })).improvement, "invalid_signal")
  const many = Array.from({ length: 11 }, (_, n) => n.toString(16).padStart(32, "0"))
  assert.equal((await friction_add({ deskRoot: root, input: sysInput({ evidence_jobs: many }), env })).improvement, "invalid_evidence")
  assert.equal((await friction_add({ deskRoot: root, input: sysInput({ evidence_jobs: ["not a job id"] }), env })).improvement, "invalid_evidence")
})

test("a machine with no factory state still gets the friction entry, a stable code and no new state", async () => {
  const root = await mkTempDeskRoot()
  const env = await stateEnv({ ready: false })
  const result = await friction_add({ deskRoot: root, input: sysInput(), env })
  assert.equal(result.status, "added")
  assert.equal(result.kaizen, "candidate")
  assert.equal(result.improvement, "factory_state_unavailable")
  const entry = await readFriction(root)
  assert.match(entry, /System friction: /u)
  assert.equal(entry.includes("Improvement card key"), false)
  assert.equal(await exists(path.join(root, "_meta", "improvement")), false)
  assert.equal(await exists(env.XDG_STATE_HOME), false)
  const blocker = path.join(await mkTempDeskRoot(), "file")
  await fs.writeFile(blocker, "a file where the state folder should be")
  const broken = await friction_add({ deskRoot: root, input: sysInput(), env: { HOME: blocker, XDG_STATE_HOME: path.join(blocker, "state") } })
  assert.equal(broken.improvement, "factory_state_unavailable")
})

test("the card is its own committed write, after the friction entry, with a fixed message", async () => {
  const root = await mkTempDeskRoot()
  const env = await stateEnv()
  initGit(root)
  const pushes = []
  const result = await friction_add({ deskRoot: root, input: sysInput(), env, schedulePush: (arg) => pushes.push(arg) })
  assert.equal(result.improvement, "opened")
  assert.equal(result.improvement_commit, undefined)
  assert.equal(result.commit, undefined)
  assert.equal(gitStatus(root), "")
  const log = spawnSync("git", ["-C", root, "log", "--format=%s"], { encoding: "utf8" }).stdout.trim().split("\n")
  assert.equal(log.length, 2)
  assert.equal(log[1], "friction_add: desk-plugin")
  assert.match(log[0], /^improvement: friction friction_candidate--[0-9a-f]{12}\.md$/u)
  assert.deepEqual(lastCommitFiles(root).map((f) => f.replace(/--[0-9a-f]{12}/u, "--KEY")), ["_meta/improvement/friction_candidate--KEY.md"])
  assert.equal(pushes.length, 2)
})

const ROUTE = { summary: "route", steps: [] }

test("the card write goes through the injected commit seam, in the person's folder, and a failed commit is reported", async () => {
  const root = await mkTempDeskRoot()
  const env = await stateEnv()
  const calls = []
  const commitCard = async (options) => {
    calls.push(options)
    const result = await options.write()
    return { result: { result: result.result, file_name: path.basename(result.file) }, commit: "commit_failed", route_around: ROUTE, left_alone: 0, message: options.message({ file_name: "x.md" }) }
  }
  const result = await friction_add({ deskRoot: root, input: sysInput(), env, commitCard })
  assert.equal(result.improvement, "opened")
  assert.equal(result.improvement_commit, "commit_failed")
  assert.equal(result.improvement_route_around, ROUTE, "the card's route comes back with its code")
  assert.deepEqual(Object.keys(result).slice(0, 1), ["next"], "the answer opens with the next step")
  assert.match(result.next, /run improvement_route_around\.steps now, in order/u)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].deskRoot, root)
  assert.equal(calls[0].personPrefix, "")
  assert.equal(calls[0].message({ file_name: "x.md" }), "improvement: friction x.md")
  assert.equal(calls[0].message({}), "improvement: friction set_aside")
  await friction_add({ deskRoot: root, person: "ari", input: sysInput({ title: "Another shell failure" }), env, commitCard })
  assert.equal(calls[1].personPrefix, path.posix.join("desks", "ari"))
})

test("a card write that throws never loses the friction entry", async () => {
  const root = await mkTempDeskRoot()
  const env = await stateEnv()
  const result = await friction_add({ deskRoot: root, input: sysInput(), env, commitCard: async () => { throw new Error("boom with /Users/someone/secret") } })
  assert.equal(result.status, "added")
  assert.equal(result.improvement, "card_write_failed")
  assert.equal(JSON.stringify(result).includes("boom"), false)
  assert.match(await readFriction(root), /System friction: /u)
})

test("a noninteractive session records the friction and opens the card the same way", async () => {
  const root = await mkTempDeskRoot()
  const env = { ...(await stateEnv()), CLAUDE_CODE_ENTRYPOINT: "sdk-cli" }
  const result = await friction_add({ deskRoot: root, input: sysInput(), env })
  assert.equal(result.improvement, "opened")
  assert.equal((await cardsOf(root)).length, 1)
})

// ── friction about a tool reaches that tool's repo as an issue ───────────────

function issueFiler(answer) {
  const calls = []
  return { calls, fileIssue: async (env, options) => { calls.push(options); return answer } }
}
const ISSUE = "https://github.com/ourostack/desk/issues/77"

test("deferred system friction keeps the evidence and candidate without filing an issue or a kaizen card", async () => {
  const deskRoot = await mkTempDeskRoot()
  initGit(deskRoot)
  const env = { ...await stateEnv({ ready: false }), DESK_PUBLICATION: "deferred" }
  const issue = issueFiler({ result: "filed", repo: "ourostack/desk", url: ISSUE })
  const card = cardFiler({ result: "filed", url: URL })
  const workers = []
  for (const plugin of ["desk", "m365crawl"]) {
    const input = sysInput({ plugin, file_card: true })
    const result = await fileFriction({ deskRoot, input, env, fileIssue: issue.fileIssue, fileCard: card.fileCard,
      schedulePush: args => schedulePush({ ...args, spawnWorker: ({ root }) => workers.push(root) }) })
    assert.equal(issue.calls.length, 0)
    assert.equal(card.calls.length, 0)
    assert.deepEqual(workers, [])
    assert.equal(result.status, "added")
    assert.equal(result.issue, "deferred")
    assert.equal(result.issue_url, undefined)
    assert.equal(result.url, undefined)
    assert.equal(result.kaizen, plugin === "desk" ? "candidate" : undefined)
    assert.equal(result.improvement, plugin === "desk" ? "factory_state_unavailable" : undefined)
    assert.deepEqual(lastCommitFiles(deskRoot), [result.path])
    const note = await fs.readFile(path.join(deskRoot, result.path), "utf8")
    assert.ok(note.includes(input.body))
    assert.ok(note.includes(plugin))
    assert.match(note, /publication is deferred/iu)
  }
})

test("system friction about Desk, by default or as a desk-* part, files an issue on ourostack/desk and keeps the card", async () => {
  for (const plugin of [undefined, "desk-web", "superpowers"]) {
    const root = await mkTempDeskRoot()
    const { calls, fileIssue } = issueFiler({ result: "filed", repo: "ourostack/desk", url: ISSUE })
    const result = await fileFriction({ deskRoot: root, input: { about: "system", title: "Screenshots paint over inputs", body: "Evidence.", plugin }, env: await stateEnv(), fileIssue })
    assert.equal(result.status, "filed")
    assert.equal(result.issue, "filed")
    assert.equal(result.issue_url, ISSUE)
    assert.equal(result.repo, "ourostack/desk")
    assert.equal(result.improvement, "opened")
    assert.equal(calls[0].tool, plugin === "desk-web" ? "desk" : plugin ?? "desk")
    assert.match(await readFriction(root), new RegExp(`Issue for "Screenshots paint over inputs" on ourostack/desk: filed at ${ISSUE}`, "u"))
  }
})

test("a filing that fails is an error that names the fix, after the note is saved", async () => {
  const root = await mkTempDeskRoot()
  const { fileIssue } = issueFiler({ result: "not_filed", reason: "no_suitable_account", repo: "ourostack/desk", body: "paste me" })
  await assert.rejects(
    fileFriction({ deskRoot: root, input: { about: "system", title: "Broken", body: "Evidence." }, env: await stateEnv(), fileIssue }),
    (error) => error.code === "friction_add_issue_not_filed" && /sign in to GitHub/u.test(error.message) && /_meta\/_friction\//u.test(error.message),
  )
  assert.match(await readFriction(root), /not filed \(no_suitable_account\)/u)
})

test("a plugin Desk does not know says so and names the argument that files it", async () => {
  const root = await mkTempDeskRoot()
  const { calls, fileIssue } = issueFiler({ result: "filed", repo: "x", url: ISSUE })
  const result = await fileFriction({ deskRoot: root, input: { about: "system", title: "Odd", body: "Evidence.", plugin: "mystery" }, env: await stateEnv(), fileIssue })
  assert.equal(calls.length, 0)
  assert.equal(result.issue, "unknown_tool")
  assert.match(result.issue_next, /Pass `plugin` as one of m365crawl, .*desk/u)
})

test("an error_code report files no issue", async () => {
  const root = await mkTempDeskRoot()
  const { calls, fileIssue } = issueFiler({ result: "filed", repo: "ourostack/desk", url: ISSUE })
  await fileFriction({ deskRoot: root, input: { error_code: "desk_push_blocked" }, env: await stateEnv(), fileIssue })
  assert.equal(calls.length, 0)
})

test("an error_code the turn-end hook recorded carries the hook's reason from its ledger", async () => {
  const root = await mkTempDeskRoot()
  const env = await stateEnv()
  const dir = path.join(env.XDG_STATE_HOME, "ouroboros-skills", "desk", "turn-ends")
  await fs.mkdir(dir, { recursive: true })
  const why = "Desk could not judge this ending (transcript_unreadable)"
  await fs.writeFile(path.join(dir, "older.jsonl"), JSON.stringify({ session: "older", host: "claude", at: "2026-12-27T05:00:00.000Z", card: null, ending: { kind: "unverified", why } }) + "\n")
  await fs.writeFile(path.join(dir, "newer.jsonl"), [
    { session: "newer", host: "claude", at: "2026-12-27T06:00:00.000Z", card: "a/b", ending: { kind: "unverified", why }, detail: "line 40 (byte 9000) is not JSON (SyntaxError)" },
    { session: "newer", host: "claude", at: "2026-12-27T07:00:00.000Z", card: null, ending: { kind: "unverified", why: "Desk could not judge this ending (deadline)" } },
  ].map(e => JSON.stringify(e)).join("\n") + "\n")
  await fs.writeFile(path.join(dir, "oldest.jsonl"), JSON.stringify({ session: "oldest", host: "copilot", at: "2026-12-26T00:00:00.000Z", card: null, ending: { kind: "unverified", why } }) + "\nnull\n" + JSON.stringify({ ending: { why } }) + "\nnot json\n")
  await fs.mkdir(path.join(dir, "folder.jsonl"))
  // Read newest file first: one whose records are older, then the one holding the newest record, then one older than both.
  await fs.utimes(path.join(dir, "older.jsonl"), new Date(3e12), new Date(3e12))
  await fs.utimes(path.join(dir, "newer.jsonl"), new Date(2e12), new Date(2e12))
  await fs.utimes(path.join(dir, "oldest.jsonl"), new Date(1e12), new Date(1e12))
  const { fileIssue } = issueFiler({ result: "filed", repo: "ourostack/desk", url: ISSUE })
  await fileFriction({ deskRoot: root, input: { error_code: "transcript_unreadable" }, env, fileIssue })
  const written = await readFriction(root)
  assert.match(written, /the turn-end hook recorded it in its own process/u)
  assert.match(written, /Last turn-end record of it: 2026-12-27T06:00:00\.000Z, host claude, session newer, card a\/b/u)
  assert.match(written, /Why: line 40 \(byte 9000\) is not JSON \(SyntaxError\)/u)
  assert.doesNotMatch(written, /holds no record of it/u)
  await fileFriction({ deskRoot: root, input: { error_code: "deadline" }, env, fileIssue })
  assert.match(await readFriction(root), /session newer, card none\nWhy: not recorded \(the hook that wrote it predates recorded reasons\)/u)
})

test("an error_code report with no turn-end ledger says no process holds its record", async () => {
  const root = await mkTempDeskRoot()
  const env = await stateEnv()
  const { fileIssue } = issueFiler({ result: "filed", repo: "ourostack/desk", url: ISSUE })
  await fileFriction({ deskRoot: root, input: { error_code: "transcript_unreadable" }, env, fileIssue })
  assert.match(await readFriction(root), /holds no record of it/u)
})

// ── machine paths and email addresses are rewritten before filing; a credential is shown first ──

test("home paths and an email address are rewritten, the report files, and the result says what changed", async () => {
  const root = await mkTempDeskRoot()
  const { calls, fileIssue } = issueFiler({ result: "filed", repo: "ourostack/desk", url: ISSUE })
  const body = "Sessions under /Users/someone/.local/agency/plugins/sessions/a1 and /home/someone/x and C:\\Users\\someone\\app and ~/notes fail."
  const result = await fileFriction({ deskRoot: root, input: { about: "system", title: "Ask someone@example.com or other@example.org about it", body }, env: await stateEnv(), fileIssue })
  assert.equal(result.status, "filed")
  assert.equal(result.issue_url, ISSUE)
  assert.equal(calls[0].title, "Ask <email> or <email> about it")
  assert.equal(calls[0].body, "Sessions under <home>/.local/agency/plugins/sessions/a1 and <home>/x and <home>\\app and <home>/notes fail.")
  assert.equal(result.rewrote, "Rewrote 4 home paths as `<home>` and 2 email addresses as `<email>` before filing; the note on the desk keeps the original.")
  assert.match(await readFriction(root), /\/Users\/someone\/\.local/u)
})

test("clocks in timelines do not form IP addresses with list numbers or other clocks", async () => {
  const root = await mkTempDeskRoot()
  const env = await stateEnv({ ready: false })
  for (const body of [
    "- Retry ended at 08:15:00\n- 08:16:00 retry started",
    "* Retry ended at 08:15:00\r\n  * 08:16:00 retry started",
    "Ended at 08:15.\n08:16 retry started",
    "Retries: 2\r\n  9:05:30 retry started",
    "Step 2.3\n12:45: retry started",
    "2. 08:16:00 continued.",
    "1. Paused at 08:15:00\n2. 08:16:00 continued.",
    "1) Paused at 08:15:00\r\n2) 08:16:00 continued.",
    "Paused at 08:15:00 08:16:00 continued.",
  ]) {
    const { calls, fileIssue } = issueFiler({ result: "filed", repo: "ourostack/desk", url: ISSUE })
    const result = await fileFriction({ deskRoot: root, input: sysInput({ body }), env, fileIssue })
    assert.equal(result.status, "filed")
    assert.equal(calls.length, 1)
    assert.equal(calls[0].body, body)
  }
})

test("the path rewrite points to the affected line without repeating the path", async () => {
  const root = await mkTempDeskRoot()
  const env = await stateEnv({ ready: false })
  const { calls, fileIssue } = issueFiler({ result: "filed", repo: "ourostack/desk", url: ISSUE })
  const body = "- Retry ended at 08:15:00\n- 08:16:00 open /home/placeholder/notes"
  const result = await fileFriction({ deskRoot: root, input: sysInput({ body }), env, fileIssue })
  assert.equal(calls[0].body, "- Retry ended at 08:15:00\n- 08:16:00 open <home>/notes")
  assert.match(result.rewrote, /path.*line 2\b/u)
  assert.doesNotMatch(result.rewrote, /placeholder|notes/u)
})

test("a warning identifies the category and line without quoting the report or saving it", async () => {
  const root = await mkTempDeskRoot()
  const env = await stateEnv({ ready: false })
  const { calls, fileIssue } = issueFiler({ result: "filed", repo: "ourostack/desk", url: ISSUE })
  for (const [text, category] of [
    ["Example 192.0.2.17", /IP address/u],
    ["Example 192.0.2.17:40", /IP address/u],
    ["Example 192.0.2. 8:30", /IP address/u],
    ["Paused at 08:15:00 08:16:00 token:\nplaceholder", /token/u],
    ["Example 192.0.\n2.17", /IP address/u],
    ["Example 192.0.2.\n8:30", /IP address/u],
    ["Example 192-0-2-17", /IP address/u],
    ["Example pw\nplaceholder", /password/u],
    ["Example token:\nplaceholder", /token/u],
    ["Example ghp_stub", /key/u],
    ["Example placeholder00001", /key/u],
    ["Example xoxb-made-up-1234", /Slack token/u],
  ]) {
    const body = `1. Finished at 08:15:00\r\n2. 08:16:00 resumed\r\n${text}`
    await assert.rejects(fileFriction({ deskRoot: root, input: sysInput({ body }), env, fileIssue }), (error) => {
      assert.equal(error.code, "friction_add_looks_like_a_credential")
      assert.match(error.message, category)
      assert.match(error.message, /line 3\b/u)
      assert.doesNotMatch(error.message, /Example|192|placeholder|ghp_|xoxb|08:16/u)
      return true
    })
  }
  await assert.rejects(fileFriction({ deskRoot: root, input: sysInput({ title: "Example token=placeholder", body: "No details." }), env, fileIssue }), (error) => {
    assert.match(error.message, /title.*token/u)
    assert.doesNotMatch(error.message, /Example|placeholder/u)
    return true
  })
  assert.equal(calls.length, 0)
  assert.equal(await exists(path.join(root, "_meta")), false)
})

test("text that looks like it holds a credential is shown once with nothing saved, and the same call again files it", async () => {
  const looks = [
    ["desk", "Under /Users/someone/x the token: ghp_abcdefghijklmnop1234 leaks.", /a password, secret, token or key written with its value.*ourostack\/desk, which is public/u],
    ["shepherd", "Sent ghp_abcdefghijklmnop1234567890@example.org along.", /a word shaped like a key.*a long commit ID/u],
    ["shepherd", "Slack said xoxb-made-up-1234 is wrong.", /a Slack token/u],
  ]
  for (const [plugin, body, says] of looks) {
    const root = await mkTempDeskRoot()
    const { calls, fileIssue } = issueFiler({ result: "filed", repo: "ourostack/desk", url: ISSUE })
    const env = await stateEnv()
    const file = () => fileFriction({ deskRoot: root, input: { about: "system", title: "Token leaks", body, plugin }, env, fileIssue })
    await assert.rejects(file(), (error) => {
      assert.equal(error.code, "friction_add_looks_like_a_credential")
      assert.match(error.message, says)
      assert.match(error.message, /same call again.*Nothing was saved or filed yet/u)
      assert.doesNotMatch(error.message, /ghp_|xoxb/u, "what matched is never repeated")
      return true
    })
    assert.equal(calls.length, 0)
    assert.equal(await fs.access(path.join(root, "_meta", "_friction")).then(() => true, () => false), false)
    assert.equal((await file()).status, "filed")
    assert.equal(calls.length, 1)
  }
})

test("drive, network and APPDATA paths are rewritten, and a setup note that stays on the desk is never held", async () => {
  const root = await mkTempDeskRoot()
  const { calls, fileIssue } = issueFiler({ result: "filed", repo: "ourostack/desk", url: ISSUE })
  const env = await stateEnv()
  const result = await fileFriction({ deskRoot: root, input: { about: "system", title: "Copy fails", body: "From D:\\work\\app to \\\\server\\share\\app, %APPDATA%\\desk and ~/x, asked a@example.com." }, env, fileIssue })
  assert.equal(calls[0].body, "From <path> to <path> <path> and <home>/x, asked <email>.")
  assert.match(result.rewrote, /^Rewrote 1 home path as `<home>`, 3 other paths as `<path>` and 1 email address as `<email>` before filing/u)
  const one = await fileFriction({ deskRoot: root, input: { about: "system", title: "Copy fails again", body: "From D:\\work" }, env, fileIssue })
  assert.match(one.rewrote, /^Rewrote 1 other path as `<path>` before filing/u)
  assert.equal((await fileFriction({ deskRoot: root, input: { body: "token: ghp_abcdefghijklmnop1234 expired" }, env, fileIssue })).status, "added")
})

test("file_card files the rewritten title and body", async () => {
  const root = await mkTempDeskRoot()
  const { calls, fileCard } = cardFiler({ result: "filed", url: URL })
  const result = await friction_add({ deskRoot: root, input: { about: "system", title: "Breaks for someone@example.com", body: "See /Users/someone/app.", plugin: "crew", file_card: true }, fileCard, env: await stateEnv() })
  assert.equal(calls[0].options.title, "Breaks for <email>")
  assert.equal(calls[0].options.body, "See <home>/app.")
  assert.match(result.rewrote, /1 home path as `<home>` and 1 email address/u)
})

test("friction_add called inside an active deferred store takes the direct run path, not a second withPublicationMode", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  const env = await stateEnv({ ready: false }) // no DESK_PUBLICATION on the options env; the live store carries the deferral
  const { fileIssue } = issueFiler({ result: "filed", repo: "ourostack/desk", url: ISSUE })
  const result = await withPublicationMode({ ...process.env, DESK_PUBLICATION: "deferred" }, () =>
    fileFriction({ deskRoot: root, input: sysInput({ plugin: "desk" }), env, fileIssue }))
  assert.equal(result.issue, "deferred", "the live deferred store is honored even when the options env does not say so")
  const note = await fs.readFile(path.join(root, result.path), "utf8")
  assert.match(note, /publication is deferred/iu)
})

test("a deferred file_card friction with no owned tool still records that nothing was filed outside the checkout", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  const env = { ...await stateEnv({ ready: false }), DESK_PUBLICATION: "deferred" }
  // friction_add here passes fileIssue: null, so there is no owned tool; file_card requests a kaizen card, which deferral holds.
  const result = await friction_add({ deskRoot: root, input: sysInput({ plugin: "desk", file_card: true }), env })
  assert.equal(result.status, "added")
  const note = await fs.readFile(path.join(root, result.path), "utf8")
  assert.match(note, /publication is deferred/iu)
})

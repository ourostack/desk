// Safe owner-directed repair for task cards whose frontmatter repeats a key (#2140).

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, promises as fs, readFileSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import matter from "gray-matter"

import {
  CARD_FRONTMATTER_REPAIR,
  findRepeatedKeyCards,
  inspectCardFrontmatterRepair,
  repairRepeatedKeyCards,
} from "../../../../../plugins/desk/mcp/src/desk/card-frontmatter-repair.js"
import { mkTempRoot } from "../_temp_roots.js"

function git(root, ...args) {
  return execFileSync("git", ["-C", root, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim()
}

function initRepo(root) {
  git(root, "init", "-q", "-b", "main")
  git(root, "config", "user.name", "Test")
  git(root, "config", "user.email", "test@example.com")
}

test("inspectCardFrontmatterRepair deduplicates 41 repeated created: lines and mixed quoted/unquoted updated: preserving body bytes and EOL", () => {
  const repeatedCreated = Array.from({ length: 41 }, () => "created: 2026-11-30T10:00:00Z").join("\r\n")
  const body = "\r\n# Task\r\n\r\nExact body text.\r\n"
  const raw = [
    "---",
    "# leading comment",
    "schema_version: 1",
    "title: Repeated card",
    "status: processing",
    repeatedCreated,
    "updated: 2026-11-30T11:00:00Z",
    'updated: "2026-11-30T11:00:00Z"',
    "track: sample",
    "tags:",
    "- alpha",
    "- beta",
    "---",
  ].join("\r\n") + body

  const result = inspectCardFrontmatterRepair(raw)
  assert.equal(result.state, "repairable")
  assert.deepEqual(result.removedDuplicates, { created: 40, updated: 1 })
  assert.ok(result.repairedText.endsWith(body), "body bytes and CRLF preserved verbatim")
  assert.equal(result.repairedText.includes("# leading comment"), true)
  const parsed = matter(result.repairedText, {})
  assert.equal(parsed.data.title, "Repeated card")
  assert.equal(parsed.data.updated, "2026-11-30T11:00:00Z", "prefers quoted string spelling on tie")
  assert.deepEqual(parsed.data.tags, ["alpha", "beta"])
})

test("inspectCardFrontmatterRepair chooses earliest created and latest updated across differing timestamps and quoted keys", () => {
  const raw = [
    "---",
    'title: Timestamps',
    'status: validating',
    '"created": "2026-11-30T10:00:00Z"',
    "'created': 2026-11-29T08:00:00Z",
    "updated: 2026-11-30T09:00:00Z",
    'updated: "2026-11-30T15:30:00Z"',
    "updated: 2026-11-30T12:00:00Z",
    "track: t",
    "---",
    "",
    "Body.",
    "",
  ].join("\n")

  const result = inspectCardFrontmatterRepair(raw)
  assert.equal(result.state, "repairable")
  assert.deepEqual(result.removedDuplicates, { created: 1, updated: 2 })
  const parsed = matter(result.repairedText, {})
  assert.equal(parsed.data.created.toISOString(), "2026-11-29T08:00:00.000Z")
  assert.equal(parsed.data.updated, "2026-11-30T15:30:00Z")

  // Identical non-string scalar values (e.g. numbers) prefer the first entry without requiring a string spelling.
  const numericDup = "---\nschema_version: 1\nschema_version: 1\ntitle: Num\n---\nBody.\n"
  const numResult = inspectCardFrontmatterRepair(numericDup)
  assert.equal(numResult.state, "repairable")
  assert.deepEqual(numResult.removedDuplicates, { schema_version: 1 })
})

test("inspectCardFrontmatterRepair refuses conflicting values, unparseable timestamps, BOMs, syntax errors and post-repair mismatches", () => {
  const conflictingStatus = "---\ntitle: Conflict\nstatus: processing\nstatus: done\n---\nBody.\n"
  assert.deepEqual(inspectCardFrontmatterRepair(conflictingStatus), {
    state: "conflict",
    conflicts: [{ key: "status", count: 2 }],
  })

  const badTimestamp = '---\ncreated: "2026-99-99"\ncreated: "2026-11-30T00:00:00Z"\n---\nBody.\n'
  assert.deepEqual(inspectCardFrontmatterRepair(badTimestamp), {
    state: "conflict",
    conflicts: [{ key: "created", count: 2 }],
  })

  const nonTimestampCreated = "---\ncreated: earlier\ncreated: later\n---\nBody.\n"
  assert.deepEqual(inspectCardFrontmatterRepair(nonTimestampCreated), {
    state: "conflict",
    conflicts: [{ key: "created", count: 2 }],
  })

  assert.equal(inspectCardFrontmatterRepair("\uFEFF---\na: 1\na: 1\n---\n").state, "unrepairable")
  assert.equal(inspectCardFrontmatterRepair("No frontmatter.\n").state, "not_repeated")
  assert.equal(inspectCardFrontmatterRepair("---\na: 1\n").state, "not_repeated")
  assert.equal(inspectCardFrontmatterRepair("---\na: 1\n---\nBody.\n").state, "not_repeated")
  assert.equal(inspectCardFrontmatterRepair("---\na: [oops\n---\n").state, "unrepairable")

  // Unsupported syntax / non-block-mapping / standalone-parse-failure cases.
  const flowDup = '---\n{"a": 1, "a": 1}\n---\n'
  assert.equal(inspectCardFrontmatterRepair(flowDup).state, "unrepairable")
  const indentedBeforeKey = "---\n  - item\na: 1\na: 1\n---\n"
  assert.equal(inspectCardFrontmatterRepair(indentedBeforeKey, {
    matter: () => { throw Object.assign(new Error("dup"), { reason: "duplicated mapping key" }) },
  }).state, "unrepairable")
  const aliasDup = "---\nanchor: &x 1\nref: *x\nref: *x\n---\n"
  assert.equal(inspectCardFrontmatterRepair(aliasDup).state, "unrepairable")

  // Post-repair verification mismatch fails closed.
  let calls = 0
  const mismatched = inspectCardFrontmatterRepair("---\na: 1\na: 1\n---\nBody.\n", {
    matter: (text, options) => {
      calls += 1
      if (calls === 1) throw Object.assign(new Error("dup"), { reason: "duplicated mapping key" })
      if (calls === 4) return { data: { a: 999 }, content: "Body.\n" }
      return matter(text, options)
    },
  })
  assert.equal(mismatched.state, "unrepairable")
  assert.match(mismatched.reason, /did not verify cleanly/u)
})

test("repairRepeatedKeyCards reports a non-UTF-8 body instead of damaging it while fixing the header", async () => {
  const root = await mkTempRoot("desk-fm-repair-encoding-")
  const file = path.join(root, "track", "task", "task.md")
  mkdirSync(path.dirname(file), { recursive: true })
  const before = Buffer.from("---\nstatus: drafting\nstatus: drafting\n---\ncaf\xe9\n", "latin1")
  writeFileSync(file, before)
  const result = await repairRepeatedKeyCards({ deskRoot: root })
  assert.deepEqual(readFileSync(file), before)
  assert.match(result.skipped[0].reason, /UTF-8/u)
})

for (const timing of ["before", "during"]) {
  test(`frontmatter repair keeps a card pushed ${timing} publication`, async () => {
    const root = await mkTempRoot("desk-fm-repair-publication-")
    const origin = path.join(root, "origin.git")
    const writer = path.join(root, "writer")
    const mine = path.join(root, "mine")
    const rel = "track/card/task.md"
    mkdirSync(path.join(writer, "track/card"), { recursive: true })
    git(root, "init", "-q", "--bare", "-b", "main", origin)
    initRepo(writer)
    writeFileSync(path.join(writer, rel), "---\ntitle: Card\nstatus: drafting\nstatus: drafting\n---\n\nOriginal.\n")
    git(writer, "add", ".")
    git(writer, "commit", "-qm", "seed")
    git(writer, "remote", "add", "origin", origin)
    git(writer, "push", "-qu", "origin", "main")
    git(writer, "remote", "set-head", "origin", "main")
    git(writer, "worktree", "add", "-qb", "repair", mine)
    const publish = () => {
      writeFileSync(path.join(writer, rel), "---\ntitle: Card\nstatus: drafting\nstatus: drafting\n---\n\nPublished change.\n")
      git(writer, "commit", "-qam", "another writer")
      git(writer, "push", "-q", "origin", "main")
    }
    if (timing === "before") publish()
    let raced = false
    const spawnGit = (command, args, options) => {
      if (timing === "during" && !raced && args.includes("push")) {
        raced = true
        publish()
      }
      return spawnSync(command, args, options)
    }
    const result = await repairRepeatedKeyCards({ deskRoot: mine, spawnGit, schedulePush: () => {} })
    if (timing === "during") assert.equal(raced, true)
    assert.match(git(origin, "show", `main:${rel}`), /Published change\./u)
    assert.equal(result.commit?.status, "failed", JSON.stringify(result))
    assert.match(result.commit.reason, /task\.md/u)
    assert.match(readFileSync(path.join(mine, rel), "utf8"), /Original\./u)
  })
}

test("repairRepeatedKeyCards repairs only the owner's safe cards, commits on Git desks, skips peers and conflicts", async () => {
  const root = await mkTempRoot("desk-fm-repair-git-")
  initRepo(root)
  const write = (rel, content) => {
    const file = path.join(root, rel)
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, content, "utf8")
    return file
  }
  const safeCard = write(
    "desks/alice/track-a/safe/task.md",
    "---\ntitle: Safe\nstatus: processing\ncreated: '2026-11-30T10:00:00Z'\ncreated: '2026-11-30T10:00:00Z'\nupdated: '2026-11-30T11:00:00Z'\ntrack: track-a\n---\n\nBody.\n",
  )
  const conflictCard = write(
    "desks/alice/track-a/conflict/task.md",
    "---\ntitle: Conflict\nstatus: processing\nstatus: done\n---\n\nKeep me.\n",
  )
  const unrepairableCard = write(
    "desks/alice/track-a/bom/task.md",
    "\uFEFF---\ntitle: Bom\ncreated: 1\ncreated: 1\n---\n\nKeep me.\n",
  )
  const peerCard = write(
    "desks/bob/track-b/peer/task.md",
    "---\ntitle: Peer\ncreated: '2026-11-30T10:00:00Z'\ncreated: '2026-11-30T10:00:00Z'\n---\n\nPeer body.\n",
  )
  // An empty task folder without task.md, a non-duplicate syntax error card, and a healthy card are ignored cleanly.
  mkdirSync(path.join(root, "desks/alice/track-a/empty-dir"), { recursive: true })
  write("desks/alice/track-a/syntax-err/task.md", "---\ntitle: [unclosed\n---\n\nBody.\n")
  write("desks/alice/track-a/healthy/task.md", "---\ntitle: Healthy\nstatus: drafting\n---\n\nOk.\n")

  git(root, "add", ".")
  git(root, "commit", "-q", "-m", "seed")

  const noted = []
  const pushed = []
  const res = await repairRepeatedKeyCards({
    deskRoot: root,
    person: "alice",
    schedulePush: (opts) => pushed.push(opts.root),
    search: { noteChange: (rel) => noted.push(rel) },
  })
  assert.equal(res.status, "ok")
  assert.equal(res.repair, CARD_FRONTMATTER_REPAIR)
  assert.equal(res.repaired.length, 1)
  assert.equal(res.repaired[0].path, "desks/alice/track-a/safe/task.md")
  assert.deepEqual(res.repaired[0].removed_duplicates, { created: 1 })
  assert.equal(res.skipped.length, 2)
  assert.ok(res.skipped.some((item) => item.path.endsWith("/conflict/task.md") && /conflicting values.*status/u.test(item.reason)))
  assert.ok(res.skipped.some((item) => item.path.endsWith("/bom/task.md") && /byte-order mark/u.test(item.reason)))
  assert.equal(res.commit, undefined)
  assert.deepEqual(noted, ["desks/alice/track-a/safe/task.md"])
  assert.deepEqual(pushed, [root])
  assert.match(git(root, "log", "-1", "--format=%s"), /desk_doctor: repair repeated frontmatter \(1 card\)/u)

  // Peer card was never touched; Alice's conflict card was never touched; Alice's safe card parses cleanly now.
  assert.equal(matter(readFileSync(safeCard, "utf8"), {}).data.title, "Safe")
  assert.match(readFileSync(conflictCard, "utf8"), /status: processing\nstatus: done/u)
  assert.match(readFileSync(unrepairableCard, "utf8"), /^\uFEFF/u)
  assert.match(readFileSync(peerCard, "utf8"), /created: '2026-11-30T10:00:00Z'\ncreated: '2026-11-30T10:00:00Z'/u)

  // Running again with only conflicting/unrepairable cards left returns refused with a clear fix.
  const second = await repairRepeatedKeyCards({ deskRoot: root, person: "alice", schedulePush: () => {} })
  assert.equal(second.status, "refused")
  assert.equal(second.repaired.length, 0)
  assert.equal(second.skipped.length, 2)
  assert.match(second.fix, /Resolve the conflicting/u)

  // Solo root scan skips `desks/` and reports nothing when root itself has no repeated cards.
  assert.deepEqual(findRepeatedKeyCards(root), [])
  const solo = await repairRepeatedKeyCards({ deskRoot: root, person: null, schedulePush: () => {} })
  assert.equal(solo.status, "ok")
  assert.deepEqual(solo.repaired, [])
  assert.deepEqual(solo.skipped, [])

  // Missing person subtree returns empty cleanly.
  assert.deepEqual(findRepeatedKeyCards(root, { person: "nobody" }), [])

  // Plural git commit (2 cards repaired) + singular skipped (1 card skipped) wording.
  const pluralRepo = await mkTempRoot("desk-fm-repair-plural-git-")
  initRepo(pluralRepo)
  for (const slug of ["a", "b"]) {
    mkdirSync(path.join(pluralRepo, "t", slug), { recursive: true })
    writeFileSync(path.join(pluralRepo, "t", slug, "task.md"), "---\ntitle: T\ncreated: 1\ncreated: 1\n---\n\nBody.\n", "utf8")
  }
  mkdirSync(path.join(pluralRepo, "t", "c"), { recursive: true })
  writeFileSync(path.join(pluralRepo, "t", "c", "task.md"), "---\ntitle: C\nstatus: processing\nstatus: done\n---\n\nBody.\n", "utf8")
  git(pluralRepo, "add", ".")
  git(pluralRepo, "commit", "-q", "-m", "seed")
  const pluralRes = await repairRepeatedKeyCards({ deskRoot: pluralRepo, schedulePush: () => {} })
  assert.equal(pluralRes.status, "ok")
  assert.equal(pluralRes.repaired.length, 2)
  assert.equal(pluralRes.skipped.length, 1)
  assert.match(pluralRes.summary, /2 task cards\. Left 1 card unchanged/u)
  assert.match(git(pluralRepo, "log", "-1", "--format=%s"), /\(2 cards\)/u)
})

test("repairRepeatedKeyCards skips Git-unmerged cards and handles non-Git desks, multiple cards, and stage/commit failures", async () => {
  // Non-Git desk with two repairable cards exercises plural wording and no-Git path.
  const nonGit = await mkTempRoot("desk-fm-repair-nongit-")
  for (const slug of ["one", "two"]) {
    const dir = path.join(nonGit, "track", slug)
    mkdirSync(dir, { recursive: true })
    writeFileSync(path.join(dir, "task.md"), "---\ntitle: T\ncreated: 1\ncreated: 1\n---\n\nBody.\n", "utf8")
  }
  const plain = await repairRepeatedKeyCards({ deskRoot: nonGit })
  assert.equal(plain.status, "ok")
  assert.equal(plain.repaired.length, 2)
  assert.match(plain.summary, /2 task cards\./u)

  // Git desk with unmerged card and simulated stage/commit failures.
  const repo = await mkTempRoot("desk-fm-repair-gitfail-")
  initRepo(repo)
  const dir = path.join(repo, "track", "card")
  mkdirSync(dir, { recursive: true })
  const card = path.join(dir, "task.md")
  const dup = "---\ntitle: T\ncreated: 1\ncreated: 1\n---\n\nBody.\n"
  writeFileSync(card, dup, "utf8")
  git(repo, "add", ".")
  git(repo, "commit", "-q", "-m", "seed")

  // Simulated unmerged index path: card stays untouched and refused.
  const unmergedSpawn = (cmd, args, opts) => {
    if (args.includes("ls-files") && args.includes("-u")) return { status: 0, stdout: "100644 abc 1\ttask.md\n", stderr: "" }
    return spawnSync(cmd, args, opts)
  }
  const unmerged = await repairRepeatedKeyCards({ deskRoot: repo, spawnGit: unmergedSpawn, schedulePush: () => {} })
  assert.equal(unmerged.status, "refused")
  assert.match(unmerged.skipped[0].reason, /unresolved Git merge conflict/u)
  assert.equal(await fs.readFile(card, "utf8"), dup)

  // Simulated stage failure.
  const stageFailSpawn = (cmd, args, opts) => (args.includes("add") ? { status: 1, stdout: "", stderr: "index locked" } : spawnSync(cmd, args, opts))
  const stageFail = await repairRepeatedKeyCards({ deskRoot: repo, spawnGit: stageFailSpawn, schedulePush: () => {} })
  assert.equal(stageFail.status, "ok")
  assert.equal(stageFail.commit.status, "failed")

  // Reset card and simulate commit failure (absent readback) and commit timeout (unknown readback).
  for (const [mode, expectedStatus] of [["failed", "failed"], ["timeout", "unknown"]]) {
    writeFileSync(card, dup, "utf8")
    const commitFailSpawn = (cmd, args, opts) => {
      if (args.includes("commit")) return mode === "timeout" ? { status: null, stdout: "", stderr: "timed out" } : { status: 1, stdout: "", stderr: "hook refused" }
      if (mode === "timeout" && args.includes("rev-parse") && args.includes("HEAD")) return { status: 128, stdout: "", stderr: "fatal" }
      return spawnSync(cmd, args, opts)
    }
    const res = await repairRepeatedKeyCards({ deskRoot: repo, spawnGit: commitFailSpawn, schedulePush: () => {} })
    assert.equal(res.status, "ok")
    assert.equal(res.commit.status, expectedStatus)
  }
})

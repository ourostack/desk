// A Crew command that brings the clone up to date while a file Git ignores sits where a teammate's file would go. Git
// writes over such a file without a word, so the command names it and leaves it alone (#4284).

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { appendFileSync, readFileSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { CIT_SHAPED, bareGit, fakeGh, git, mainFiles, noWait, pushFromElsewhere, teamRepo } from "./_fixtures.js"
import { startWorkspace } from "../../../../../plugins/desk/mcp/src/crew/workspace.js"

const NOW = () => 1767225600000
const MINE = "my own settings\n"
const THEIRS = "a teammate's settings\n"

function ignoredFile(repo, content = MINE) {
  appendFileSync(path.join(repo.clone, ".git", "info", "exclude"), "local.env\n")
  writeFileSync(path.join(repo.clone, "local.env"), content)
  return () => readFileSync(path.join(repo.clone, "local.env"), "utf8")
}

const start = (repo, extra = {}) => startWorkspace({ repo: repo.clone, spawnGit: repo.spawnGit, gh: fakeGh(repo.bare).gh, wait: noWait, now: NOW, apply: true, tooling: { repo: "acme/team-tooling" }, ...extra })

test("an ignored file where a teammate's file would go stops the start, which names it and changes nothing", async () => {
  const repo = await teamRepo(CIT_SHAPED)
  const kept = ignoredFile(repo)
  await pushFromElsewhere(repo, { "local.env": THEIRS })
  const before = git(repo.clone, ["rev-parse", "HEAD"])
  const result = await start(repo)
  assert.equal(result.state, "failed", result.message)
  assert.match(result.message, /local\.env/u)
  assert.equal(kept(), MINE)
  assert.equal(git(repo.clone, ["rev-parse", "HEAD"]), before)
  assert.ok(!mainFiles(repo.bare).includes("_meta/crew.json"))
})

test("an ignored file that already is the teammate's file doesn't stop the start", async () => {
  const repo = await teamRepo(CIT_SHAPED)
  ignoredFile(repo, THEIRS)
  await pushFromElsewhere(repo, { "local.env": THEIRS })
  const result = await start(repo)
  assert.equal(result.state, "published", result.message)
})

test("when Git can't say what an update would replace, the start stops", async () => {
  const repo = await teamRepo(CIT_SHAPED)
  const kept = ignoredFile(repo)
  await pushFromElsewhere(repo, { "local.env": THEIRS })
  const spawnGit = (cmd, args, options) => (args.includes("diff-tree") || args.includes("diff") ? { status: 128, stdout: "", stderr: "fatal: no answer" } : repo.spawnGit(cmd, args, options))
  const result = await start(repo, { spawnGit })
  assert.equal(result.state, "failed", result.message)
  assert.match(result.message, /Git did not say whether the update would replace a file/u)
  assert.equal(kept(), MINE)
})

test("a teammate's file that lands with the merge leaves the ignored file alone, and the start still counts as published", async () => {
  const repo = await teamRepo(CIT_SHAPED)
  const kept = ignoredFile(repo)
  const fake = fakeGh(repo.bare)
  const gh = async (args, options) => {
    const answer = await fake.gh(args, options)
    if (args[0] === "pr" && args[1] === "merge" && answer.code === 0) await pushFromElsewhere(repo, { "local.env": THEIRS })
    return answer
  }
  const result = await start(repo, { gh })
  assert.equal(result.state, "published", result.message)
  assert.equal(result.confirmed, false)
  assert.match(result.message, /This computer's copy was not updated: .*local\.env/u)
  assert.doesNotMatch(result.message, /network/u)
  assert.equal(kept(), MINE)
  assert.ok(mainFiles(repo.bare).includes("_meta/crew.json"))
  assert.equal(bareGit(repo.bare, ["show", "main:local.env"]), THEIRS.trim())
})

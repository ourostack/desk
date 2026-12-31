// A Crew command that brings the clone up to date while a file Git ignores sits where a teammate's file would go. Git
// writes over such a file without a word, so the command names it and leaves it alone (#4284).

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { appendFileSync, mkdirSync, readFileSync, readlinkSync, renameSync, symlinkSync, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import * as path from "node:path"
import { CIT_SHAPED, bareGit, fakeGh, git, mainFiles, noWait, onMain, pushFromElsewhere, secondClone, startedTeamRepo, teamRepo } from "./_fixtures.js"
import { joinWorkspace, startWorkspace } from "../../../../../plugins/desk/mcp/src/crew/workspace.js"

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
  assert.match(result.message, /^Move local\.env out of this copy of the workspace, .*\. Then run the same command again to update this copy/u)
  assert.doesNotMatch(result.message, /network/u)
  assert.equal(kept(), MINE)
  assert.ok(mainFiles(repo.bare).includes("_meta/crew.json"))
  assert.equal(bareGit(repo.bare, ["show", "main:local.env"]), THEIRS.trim())
})

test("a merge this copy can't take in afterwards still counts as published, and says what stopped it", async () => {
  const repo = await teamRepo(CIT_SHAPED)
  const fake = fakeGh(repo.bare)
  let merged = false
  const gh = async (args, options) => {
    const answer = await fake.gh(args, options)
    if (args[0] === "pr" && args[1] === "merge" && answer.code === 0) merged = true
    return answer
  }
  const spawnGit = (cmd, args, options) => (merged && args.includes("--ff-only") ? { status: 1, stdout: "", stderr: "fatal: Unable to create '.git/index.lock': File exists." } : repo.spawnGit(cmd, args, options))
  const result = await start(repo, { gh, spawnGit })
  assert.equal(result.state, "published", result.message)
  assert.equal(result.confirmed, false)
  assert.match(result.message, /^Fix what stopped Git .*index\.lock.*so the change is in effect/u)
  assert.doesNotMatch(result.message, /network|Not in effect/u)
})

// The download that failed never said which files are in the way, so the next step has to look for them.
for (const [command, finished, landed] of [["start", "published", "already_crew"], ["join", "joined", "member"]]) {
  for (const [what, content] of [["another file", MINE], ["the same file", THEIRS], ["no file", null]]) {
    test(`${command}: when the download after the merge fails, the rerun its message asks for updates the copy, with ${what} where a teammate's goes`, async () => {
      const repo = command === "start" ? await teamRepo(CIT_SHAPED) : await startedTeamRepo()
      const kept = content === null ? () => null : ignoredFile(repo, content)
      const fake = fakeGh(repo.bare)
      let offline = false
      const gh = async (args, options) => {
        const answer = await fake.gh(args, options)
        if (args[0] === "pr" && args[1] === "merge" && answer.code === 0) {
          await pushFromElsewhere(repo, { "local.env": THEIRS })
          offline = true
        }
        return answer
      }
      const spawnGit = (cmd, args, options) => (offline && args.includes("fetch") ? { status: 128, stdout: "", stderr: "fatal: Could not resolve host" } : repo.spawnGit(cmd, args, options))
      const run = () => (command === "start" ? start(repo, { gh, spawnGit }) : joinWorkspace({ repo: repo.clone, spawnGit, gh, identity: "newbie_example", alias: "newbie", wait: noWait, now: NOW, apply: true }))
      const result = await run()
      assert.equal(result.state, finished, result.message)
      assert.match(result.message, /Then run the same command again to update this copy without replacing a file of yours\./u)
      // The change is in effect, so a rerun that is stopped too must not say otherwise.
      assert.match((await run()).message, /again\. This run sent nothing to GitHub: it stopped at /u)
      offline = false
      let again = await run()
      if (content === MINE) {
        assert.equal(again.state, "failed", again.message)
        assert.match(again.message, /again\. This run sent nothing to GitHub: it stopped at fetch \(updating this clone would replace local\.env, .*move what is named here out of this clone first/u)
        assert.equal(kept(), MINE)
        renameSync(path.join(repo.clone, "local.env"), path.join(repo.base, "kept"))
        again = await run()
      }
      assert.equal(again.state, landed, again.message)
      assert.equal(git(repo.clone, ["rev-parse", "HEAD"]), bareGit(repo.bare, ["rev-parse", "main"]))
    })
  }
}

// Git in which, before each of the run's pushes to main, a teammate pushes that content (null: the push is refused).
function racedGit(repo, pushes, put) {
  const waiting = [...pushes]
  return (cmd, args, options) => {
    if (args.includes("push") && args.includes("HEAD:refs/heads/main") && waiting.length > 0) {
      const next = waiting.shift()
      if (next === null) return { status: 1, stdout: "", stderr: "remote: Permission denied" }
      teammatePushes(repo, next, put)
    }
    return repo.spawnGit(cmd, args, options)
  }
}

function teammatePushes(repo, content, put = writeFileSync) {
  const other = path.join(repo.base, `teammate-${content.length}`)
  assert.equal(spawnSync("git", ["clone", "-q", repo.bare, other]).status, 0)
  git(other, ["config", "user.email", "other@example.com"])
  git(other, ["config", "user.name", "Other"])
  put(path.join(other, "local.env"), content)
  git(other, ["add", "local.env"])
  git(other, ["commit", "-q", "-m", "teammate change"])
  git(other, ["push", "-q", "origin", "main"])
}

const join = (repo, spawnGit) => joinWorkspace({ repo: repo.clone, spawnGit, gh: fakeGh(repo.bare).gh, identity: "newbie_example", alias: "newbie", wait: noWait, now: NOW, apply: true })

test("a teammate's file that arrives while a join pushes stops the retry before it replaces the ignored one", async () => {
  const repo = await startedTeamRepo()
  const kept = ignoredFile(repo)
  const result = await join(repo, racedGit(repo, [THEIRS]))
  assert.equal(result.state, "failed", result.message)
  assert.equal(result.stage, "reset")
  assert.match(result.message, /local\.env/u)
  assert.equal(kept(), MINE)
})

test("a join that fails after taking in a teammate's identical file leaves the ignored one where it was", async () => {
  const repo = await startedTeamRepo()
  const kept = ignoredFile(repo, THEIRS)
  const result = await join(repo, racedGit(repo, [THEIRS, null, null, null, null, null]))
  assert.equal(result.state, "failed", result.message)
  assert.equal(result.stage, "push")
  assert.equal(git(repo.clone, ["ls-files", "local.env"]), "")
  assert.equal(kept(), THEIRS)
})

// Making a link needs a right that Windows doesn't give every account.
test("a join that fails after taking in a teammate's identical link leaves the ignored link where it was", { skip: process.platform === "win32" }, async () => {
  const repo = await startedTeamRepo()
  appendFileSync(path.join(repo.clone, ".git", "info", "exclude"), "local.env\n")
  const link = path.join(repo.clone, "local.env")
  const makeLink = (file, target) => symlinkSync(target, file)
  makeLink(link, "shared.env")
  const result = await join(repo, racedGit(repo, ["shared.env", null, null, null, null, null], makeLink))
  assert.equal(result.state, "failed", result.message)
  assert.equal(result.stage, "push")
  assert.equal(git(repo.clone, ["ls-files", "local.env"]), "")
  assert.equal(readlinkSync(link), "shared.env")
})

test("a rebuilt pull request that takes in a teammate's file stops before it replaces the ignored one, and keeps an identical one when it stays open", async () => {
  for (const [mine, state] of [[MINE, "failed"], [THEIRS, "pr_open"]]) {
    const repo = await teamRepo(CIT_SHAPED)
    const kept = ignoredFile(repo, mine)
    const fake = fakeGh(repo.bare, { merge: () => ({ code: 1, stdout: "", stderr: "not mergeable" }), view: () => ({ code: 0, stdout: JSON.stringify({ state: "OPEN", mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" }), stderr: "" }) })
    let raced = false
    const gh = async (args, options) => {
      if (args[0] === "pr" && args[1] === "merge" && !raced) {
        raced = true
        teammatePushes(repo, THEIRS)
      }
      return fake.gh(args, options)
    }
    const result = await start(repo, { gh })
    assert.equal(result.state, state, result.message)
    assert.equal(kept(), mine)
  }
})

// Every place a Crew command moves the clone, with a teammate's `notes` file arriving just before that move.
async function runWithNotesArriving(place) {
  const joins = place === "push retry" || place === "merged desk"
  const repo = joins ? await startedTeamRepo() : await teamRepo(CIT_SHAPED)
  if (place === "merged desk") {
    await pushFromElsewhere(repo, { ".desk/publication.json": "{\"mode\":\"pull-request\"}\n" })
    git(repo.clone, ["fetch", "-q", repo.bare, "main"])
    git(repo.clone, ["merge", "-q", "--ff-only", "FETCH_HEAD"])
  }
  const other = await secondClone(repo)
  let arrived = false
  const arrive = () => {
    arrived = true
    git(other, ["pull", "-q", "--ff-only"])
    writeFileSync(path.join(other, "notes"), THEIRS)
    git(other, ["add", "notes"])
    git(other, ["commit", "-q", "-m", "teammate change"])
    git(other, ["push", "-q", "origin", "main"])
  }
  if (place === "before writing") arrive()
  const spawnGit = (cmd, args, options) => {
    if (place === "push retry" && !arrived && args.includes("push") && args.includes("HEAD:refs/heads/main")) arrive()
    return repo.spawnGit(cmd, args, options)
  }
  const fake = fakeGh(repo.bare)
  let conflicted = false
  const gh = async (args, options) => {
    const verb = args[0] === "pr" ? args[1] : ""
    if (place === "rebuild" && verb === "merge" && !arrived) {
      arrive()
      conflicted = true
      return { code: 1, stdout: "", stderr: "behind" }
    }
    if (conflicted && verb === "view") {
      conflicted = false
      return { code: 0, stdout: JSON.stringify({ state: "OPEN", mergeable: "CONFLICTING", mergeStateStatus: "BEHIND" }), stderr: "" }
    }
    const answer = await fake.gh(args, options)
    if (place.startsWith("merged") && verb === "merge" && answer.code === 0 && !arrived) {
      arrive()
    }
    return answer
  }
  const options = { spawnGit, gh }
  return { repo, run: () => (joins ? joinWorkspace({ repo: repo.clone, ...options, identity: "newbie_example", alias: "newbie", wait: noWait, now: NOW, apply: true }) : start(repo, options)) }
}

for (const [place, stopped, finished] of [
  ["before writing", "failed", "published"],
  ["push retry", "failed", "joined"],
  ["rebuild", "failed", "published"],
  ["merged", "published", "already_crew"],
  ["merged desk", "failed", "joined"],
]) {
  test(`${place}: an ignored folder where a teammate's file would go is kept and named, and the rerun finishes once it is moved`, async () => {
    const { repo, run } = await runWithNotesArriving(place)
    appendFileSync(path.join(repo.clone, ".git", "info", "exclude"), "notes/\n")
    const folder = path.join(repo.clone, "notes")
    mkdirSync(folder)
    writeFileSync(path.join(folder, "mine.txt"), MINE)
    const before = git(repo.clone, ["rev-parse", "HEAD"])
    const result = await run()
    assert.equal(result.state, stopped, result.message)
    assert.match(result.message, /notes/u)
    assert.equal(readFileSync(path.join(folder, "mine.txt"), "utf8"), MINE)
    assert.equal(git(repo.clone, ["rev-parse", "HEAD"]), before)
    assert.equal(git(repo.clone, ["status", "--porcelain"]), "")
    if (place === "merged desk") {
      assert.match(result.message, /^Move notes.* out of this copy.*\. Then run the same command again to add the roster row\. Not joined yet:/u)
      assert.doesNotMatch(onMain(repo.bare, "_meta/desks.md"), /newbie/u)
    }
    renameSync(folder, path.join(repo.base, "kept"))
    const again = await run()
    assert.equal(again.state, finished, again.message)
    assert.equal(readFileSync(folder, "utf8"), THEIRS)
    if (place === "merged desk") assert.match(onMain(repo.bare, "_meta/desks.md"), /\| newbie \| newbie_example \|/u)
  })
}

for (const [place, state] of [["merged", "published"], ["merged desk", "joined"]]) {
  test(`${place}: an ignored file that already is the teammate's file doesn't keep the clone behind`, async () => {
    const { repo, run } = await runWithNotesArriving(place)
    appendFileSync(path.join(repo.clone, ".git", "info", "exclude"), "notes\n")
    writeFileSync(path.join(repo.clone, "notes"), THEIRS)
    const result = await run()
    assert.equal(result.state, state, result.message)
    assert.equal(result.confirmed, undefined)
    assert.equal(git(repo.clone, ["ls-files", "notes"]), "notes")
  })
}

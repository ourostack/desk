// crew.js start when GitHub and the clone disagree about what happened: a first push GitHub took although its answer
// was lost, a local start whose origin GitHub created with a README, and a merge whose follow-up fetch failed. Each
// answer says what is true on GitHub. And a repository whose README or AGENTS.md is spelled in another case keeps that
// file instead of gaining a second one.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { appendFileSync, readFileSync, unlinkSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { spawnSync } from "node:child_process"
import { CIT_SHAPED, ORIGIN, bareGit, fakeGh, git, mainFiles, noWait, onMain, pushFromElsewhere, startedTeamRepo, teamRepo } from "./_fixtures.js"
import { crewStatus, joinWorkspace, startWorkspace } from "../../../../../plugins/desk/mcp/src/crew/workspace.js"

const NOW = () => 1767225600000
const LATER = () => 1767225600999
const TOOLING = { repo: "acme/team-tooling" }

// Hold the real index lock only after GitHub reports the PR state, not while Crew is writing its branch.
function lockedReturn(repo, fake, { brief, edit, state = "MERGED" } = {}) {
  const lock = path.join(repo.clone, ".git", "index.lock")
  let failed = false
  const gh = async (args, options) => {
    const answer = await fake.gh(args, options)
    if (!failed && args[0] === "pr" && args[1] === "view" && JSON.parse(answer.stdout).state === state) writeFileSync(lock, "busy", { flag: "wx" })
    return answer
  }
  const spawnGit = (cmd, args, options) => {
    const result = repo.spawnGit(cmd, args, options)
    if (!failed && args.includes("switch") && args.at(-1) === "main") {
      assert.notEqual(result.status, 0)
      assert.match(result.stderr, /index\.lock/u)
      failed = true
      edit?.()
      if (brief) unlinkSync(lock)
    }
    return result
  }
  return {
    options: { repo: repo.clone, spawnGit, gh, wait: noWait, now: NOW, apply: true },
    release(result) {
      assert.ok(failed)
      if (brief) return
      assert.equal(readFileSync(lock, "utf8"), "busy")
      assert.match(result.reason, /index\.lock/u)
      assert.match(result.message, /index\.lock.*`git switch --no-overwrite-ignore main`.*run the same command again/u)
      assert.doesNotMatch(result.message, /not in effect|is open|git pull|reset --hard/iu)
      assert.ok(result.message.includes(result.pr))
      assert.equal(result.commit, bareGit(repo.bare, ["rev-parse", "main"]))
      assert.equal(git(repo.clone, ["branch", "--show-current"]), fake.state.head)
      unlinkSync(lock)
    },
  }
}

test("a brief lock switching back after the start merged needs no second start", async () => {
  const repo = await teamRepo(CIT_SHAPED)
  const fake = fakeGh(repo.bare)
  const locked = lockedReturn(repo, fake, { brief: true })
  const result = await startWorkspace({ ...locked.options, tooling: TOOLING })
  assert.equal(result.state, "published", result.message)
  locked.release(result)
  assert.equal(git(repo.clone, ["branch", "--show-current"]), "main")
  assert.equal(git(repo.clone, ["rev-parse", "HEAD"]), bareGit(repo.bare, ["rev-parse", "main"]))
  assert.equal((await crewStatus({ repo: repo.clone })).state, "crew")
  assert.equal(fake.state.merges, 1)
})

test("a commit made during the wait stays on its local branch whether the pull request merged or stayed open", async () => {
  for (const [state, conflict] of [["MERGED", false], ["OPEN", false], ["OPEN", true]]) {
    const repo = await teamRepo(CIT_SHAPED)
    let blocked = state === "OPEN"
    const fake = fakeGh(repo.bare, { blocked: () => blocked ? "Review required" : null })
    const locked = lockedReturn(repo, fake, { brief: true, state })
    const file = path.join(repo.clone, "AGENTS.md")
    const wait = async () => {
      appendFileSync(path.join(repo.clone, "README.md"), "local only\n")
      git(repo.clone, ["commit", "-qam", "other writer"])
      if (conflict) appendFileSync(file, "another edit\n")
    }
    const result = await startWorkspace({ ...locked.options, wait })
    locked.release(result)
    assert.equal(result.state, state === "OPEN" ? "pr_open" : "published", result.message)
    if (conflict) {
      assert.match(result.message, /stash.*git switch --no-overwrite-ignore main/iu)
      assert.match(readFileSync(file, "utf8"), /another edit/u)
      git(repo.clone, ["stash", "push"])
      git(repo.clone, ["switch", "--no-overwrite-ignore", "main"])
    }
    if (blocked) {
      assert.match(result.message, /is open.*has not merged/u)
      blocked = false
      const done = await startWorkspace(locked.options)
      assert.equal(done.state, "published", done.message)
      assert.equal(done.pr, result.pr)
      assert.equal(fake.state.prs.length, 1)
    }
    if (conflict) {
      git(repo.clone, ["stash", "pop"])
      assert.match(readFileSync(file, "utf8"), /another edit/u)
    }
    assert.equal(git(repo.clone, ["log", "-1", "--format=%s", fake.state.head]), "other writer")
    assert.doesNotMatch(onMain(repo.bare, "README.md"), /local only/u)
  }
})

test("edits made during a brief desk lock stay local until the owner sets them aside and finishes joining", async () => {
  for (const adopting of [false, true]) {
    const repo = await startedTeamRepo()
    await pushFromElsewhere(repo, { ".desk/publication.json": '{"mode":"pull-request"}\n', ...(adopting ? { "desks/fay/notes.md": "mine\n" } : {}) })
    git(repo.clone, ["pull", "-q", "--ff-only", repo.bare, "main"])
    const fake = fakeGh(repo.bare, { accounts: ["fay_example"] })
    const local = adopting ? "README.md" : "_meta/desks.md"
    const file = path.join(repo.clone, local)
    const locked = lockedReturn(repo, fake, { brief: true, edit: () => writeFileSync(file, `private edit\n${readFileSync(file, "utf8")}`) })
    const options = { ...locked.options, identity: "fay_example", alias: "fay" }
    const join = () => joinWorkspace({ ...options, ...(adopting ? { adoptExisting: git(repo.clone, ["rev-parse", "HEAD"]) } : {}) })
    const result = await join()
    locked.release(result)
    assert.equal(result.state, "failed", result.message)
    assert.match(result.message, /Not joined yet: GitHub merged.*desks\/fay\/ is in.*stash.*restore/u)
    assert.doesNotMatch(result.message, /not in effect/iu)
    assert.match(readFileSync(file, "utf8"), /private edit/u)
    assert.equal(fake.state.prs.length, 1)
    git(repo.clone, ["stash", "push"])
    const done = await join()
    assert.equal(done.state, "joined", done.message)
    assert.doesNotMatch(onMain(repo.bare, local), /private edit/u)
    git(repo.clone, ["stash", "pop"])
    assert.match(readFileSync(file, "utf8"), /private edit/u)
  }
})

test("a lasting lock after a start keeps edits and gives a route back to the merged workspace", async () => {
  const repo = await teamRepo(CIT_SHAPED)
  const fake = fakeGh(repo.bare)
  const file = path.join(repo.clone, "AGENTS.md")
  const locked = lockedReturn(repo, fake, { edit: () => appendFileSync(file, "private edit\n") })
  const start = () => startWorkspace({ ...locked.options, tooling: TOOLING })
  const result = await start()
  assert.equal(result.state, "published", result.message)
  assert.equal(result.confirmed, false)
  assert.ok(mainFiles(repo.bare).includes("_meta/crew.json"))
  const edited = readFileSync(file, "utf8")
  assert.match(edited, /private edit/u)
  locked.release(result)
  assert.match(result.message, /stash.*restore/iu)
  git(repo.clone, ["stash", "push", "-u"])
  git(repo.clone, ["switch", "--no-overwrite-ignore", "main"])
  const done = await start()
  assert.equal(done.state, "already_crew", done.message)
  assert.equal(git(repo.clone, ["rev-parse", "HEAD"]), result.commit)
  git(repo.clone, ["stash", "pop"])
  assert.equal(readFileSync(file, "utf8").replaceAll("\r\n", "\n"), edited.replaceAll("\r\n", "\n"))
  assert.doesNotMatch(onMain(repo.bare, "AGENTS.md"), /private edit/u)
  assert.equal(fake.state.merges, 1)
})

test("a conflicting edit, not a lock, stops the local switch without rolling back anyone's work", async () => {
  const repo = await teamRepo(CIT_SHAPED)
  const fake = fakeGh(repo.bare)
  const file = path.join(repo.clone, "AGENTS.md")
  const gh = async (args, options) => {
    const answer = await fake.gh(args, options)
    if (args[0] === "pr" && args[1] === "view") appendFileSync(file, "private edit\n")
    return answer
  }
  const result = await startWorkspace({ repo: repo.clone, spawnGit: repo.spawnGit, gh, apply: true })
  assert.equal(result.state, "published", result.message)
  assert.match(result.message, /stash.*git switch --no-overwrite-ignore main.*in effect/iu)
  assert.doesNotMatch(result.message, /index\.lock|not in effect|is open/iu)
  assert.match(readFileSync(file, "utf8"), /private edit/u)
  assert.doesNotMatch(onMain(repo.bare, "AGENTS.md"), /private edit/u)
})

test("an adoption history read that fails after the roster merge cannot turn it into an open pull request", async () => {
  const repo = await startedTeamRepo()
  await pushFromElsewhere(repo, { "desks/fay/notes.md": "keep me\n" })
  git(repo.clone, ["pull", "-q", "--ff-only", repo.bare, "main"])
  const fake = fakeGh(repo.bare, { accounts: ["fay_example"] })
  const spawnGit = (cmd, args, options) => fake.state.merged && args.includes("log")
    ? { status: 128, stdout: "", stderr: "fatal: cannot read history" }
    : repo.spawnGit(cmd, args, options)
  const result = await joinWorkspace({ repo: repo.clone, spawnGit, gh: fake.gh, identity: "fay_example", alias: "fay", adoptExisting: git(repo.clone, ["rev-parse", "HEAD"]), apply: true })
  assert.equal(result.stage, "verify", result.message)
  assert.equal(result.confirmed, false)
  assert.match(result.message, /cannot read history.*roster row is in.*merged/u)
  assert.doesNotMatch(result.message, /not in effect|is open/iu)
  assert.match(onMain(repo.bare, "_meta/desks.md"), /\| fay \| fay_example \|/u)
})

for (const adopting of [false, true]) {
  test(`a lasting lock after the roster row merged: return to main and find the member${adopting ? " with the adopted desk" : ""}`, async () => {
    const repo = await startedTeamRepo()
    const fake = fakeGh(repo.bare, { accounts: ["fay_example"] })
    const locked = lockedReturn(repo, fake)
    const options = { ...locked.options, identity: "fay_example", alias: "fay" }
    if (adopting) {
      await pushFromElsewhere(repo, { "desks/fay/notes.md": "keep me\n" })
      git(repo.clone, ["pull", "-q", "--ff-only", repo.bare, "main"])
      options.adoptExisting = (await joinWorkspace({ ...options, apply: false })).adoption.revision
    }
    const result = await joinWorkspace(options)
    assert.equal(result.state, "joined", result.message)
    assert.equal(result.confirmed, false)
    assert.match(onMain(repo.bare, "_meta/desks.md"), /\| fay \| fay_example \|/u)
    locked.release(result)
    git(repo.clone, ["switch", "--no-overwrite-ignore", "main"])
    if (adopting) {
      assert.match(result.message, /fresh.*--adopt-existing/u)
      options.adoptExisting = (await joinWorkspace({ ...options, adoptExisting: undefined, apply: false })).adoption.revision
    }
    const done = await joinWorkspace(options)
    assert.equal(done.state, "member", done.message)
    assert.equal(git(repo.clone, ["rev-parse", "HEAD"]), result.commit)
    if (adopting) assert.equal(onMain(repo.bare, "desks/fay/notes.md"), "keep me\n")
    assert.equal(fake.state.merges, 1)
  })
}

for (const method of ["squash", "merge", "rebase"]) {
  test(`a lasting lock after only the desk merged (${method}): not joined until the rerun adds just the row`, async () => {
    const repo = await startedTeamRepo()
    const adopting = method === "squash"
    await pushFromElsewhere(repo, {
      ".desk/publication.json": '{"mode":"pull-request"}\n',
      ...(adopting ? { "desks/fay/notes.md": "keep me\n" } : {}),
    })
    git(repo.clone, ["pull", "-q", "--ff-only", repo.bare, "main"])
    const fake = fakeGh(repo.bare, { accounts: ["fay_example"], methods: { [method]: true } })
    const locked = lockedReturn(repo, fake)
    const options = { ...locked.options, identity: "fay_example", alias: "fay" }
    const preview = async () => (await joinWorkspace({ ...options, apply: false, adoptExisting: undefined })).adoption
    if (adopting) options.adoptExisting = (await preview()).revision
    const result = await joinWorkspace(options)
    assert.equal(result.state, "failed", result.message)
    assert.equal(result.stage, "branch")
    assert.match(result.message, /The desk is in.*Not joined yet.*roster row/u)
    assert.ok(mainFiles(repo.bare).includes("desks/fay/AGENTS.md"))
    assert.doesNotMatch(onMain(repo.bare, "_meta/desks.md"), /fay_example/u)
    locked.release(result)
    git(repo.clone, ["switch", "--no-overwrite-ignore", "main"])
    let done = await joinWorkspace(options)
    if (adopting) {
      assert.match(result.message, /fresh.*--adopt-existing/u)
      assert.match(done.message, /changed since the adoption preview/u)
      done = await joinWorkspace({ ...options, adoptExisting: (await preview()).revision })
      assert.equal(onMain(repo.bare, "desks/fay/notes.md"), "keep me\n")
    }
    assert.equal(done.state, "joined", done.message)
    assert.equal(fake.state.prs.length, 2)
    assert.equal(bareGit(repo.bare, ["diff", "--name-only", result.commit, "main"]), "_meta/desks.md")
    assert.equal(git(repo.clone, ["rev-parse", "HEAD"]), bareGit(repo.bare, ["rev-parse", "main"]))
    assert.equal((await crewStatus({ repo: repo.clone, identity: options.identity })).member.alias, "fay")
  })
}

test("a first push GitHub took although its answer was lost: the rerun finds the workspace on GitHub and brings the clone up to date", async () => {
  const repo = await teamRepo({})
  const lost = (cmd, args, options) => {
    if (!args.includes("push")) return repo.spawnGit(cmd, args, options)
    repo.spawnGit(cmd, args, options)
    return { status: 128, stdout: "", stderr: "fatal: the remote end hung up unexpectedly" }
  }
  const first = await startWorkspace({ repo: repo.clone, spawnGit: lost, gh: fakeGh(repo.bare).gh, wait: noWait, now: NOW, apply: true })
  assert.equal(first.state, "failed")
  assert.equal(first.stage, "push")
  assert.ok(mainFiles(repo.bare).includes("_meta/crew.json"))
  const again = await startWorkspace({ repo: repo.clone, spawnGit: repo.spawnGit, gh: fakeGh(repo.bare).gh, wait: noWait, now: LATER, apply: true })
  assert.equal(again.state, "already_crew", again.message)
  assert.equal(git(repo.clone, ["rev-parse", "HEAD"]), bareGit(repo.bare, ["rev-parse", "main"]))
  assert.equal((await crewStatus({ repo: repo.clone })).state, "crew")
})

test("a local start whose origin GitHub created with a README is not reported as on GitHub", async () => {
  const repo = await teamRepo({ "README.md": "# New repo\n" })
  const local = path.join(repo.base, "local")
  spawnSync("git", ["init", "-q", "-b", "main", local])
  git(local, ["config", "user.email", "a@example.com"])
  git(local, ["config", "user.name", "A"])
  assert.equal((await startWorkspace({ repo: local, spawnGit: repo.spawnGit, now: NOW, apply: true })).state, "committed")
  git(local, ["remote", "add", "origin", `${ORIGIN}.git`])
  for (const apply of [true, true, false]) {
    const rerun = await startWorkspace({ repo: local, spawnGit: repo.spawnGit, gh: fakeGh(repo.bare).gh, wait: noWait, now: NOW, apply })
    assert.equal(rerun.state, "refused", rerun.message)
    assert.match(rerun.message, /^Create the GitHub repository empty and run start again, or clone it and run start in that clone\. Nothing was pushed: this clone holds a Crew workspace that is not on GitHub, and acme\/team's main already has commits this clone does not share \(GitHub's "Add a README" option makes one\)\.$/u)
  }
  assert.deepEqual(mainFiles(repo.bare), ["README.md"])
  // Once GitHub holds this clone's start, the rerun has nothing to do.
  const pushed = path.join(repo.base, "pushed")
  spawnSync("git", ["clone", "-q", repo.bare, pushed])
  git(local, ["push", "-q", "--force", repo.bare, "HEAD:refs/heads/main"])
  assert.equal((await startWorkspace({ repo: local, spawnGit: repo.spawnGit, gh: fakeGh(repo.bare).gh, wait: noWait, now: NOW, apply: true })).state, "already_crew")
})

test("GitHub merged the start but the fetch after it failed: published, with a note to run it again, which finds it on GitHub", async () => {
  const repo = await teamRepo(CIT_SHAPED)
  let failNext = false
  const flaky = (cmd, args, options) => {
    if (failNext && args.includes("fetch")) {
      failNext = false
      return { status: 128, stdout: "", stderr: "fatal: unable to access: Could not resolve host" }
    }
    return repo.spawnGit(cmd, args, options)
  }
  const fake = fakeGh(repo.bare)
  const gh = async (args, options) => {
    const answer = await fake.gh(args, options)
    if (args[0] === "pr" && args[1] === "merge" && answer.code === 0) failNext = true
    return answer
  }
  const first = await startWorkspace({ repo: repo.clone, spawnGit: flaky, gh, wait: noWait, now: NOW, apply: true, tooling: TOOLING })
  assert.equal(first.state, "published", first.message)
  assert.equal(first.confirmed, false)
  assert.match(first.message, /^Put right what stopped Git from downloading the merged change, such as a lost connection or a locked file: `reason` has Git's own words\. Then run the same command again to update this copy without replacing a file of yours\. The start merged: GitHub merged the pull request https:\/\/github\.com\/acme\/team\/pull\/12, so the change is in effect\. This computer's copy was left as it was\. Teammates join it with crew:join-crew\.$/u)
  assert.doesNotMatch(first.message, /Started:/u)
  assert.equal(first.reason, "fatal: unable to access: Could not resolve host")
  assert.ok(mainFiles(repo.bare).includes("_meta/crew.json"))
  const again = await startWorkspace({ repo: repo.clone, spawnGit: repo.spawnGit, gh: fakeGh(repo.bare).gh, wait: noWait, now: LATER, apply: true, tooling: TOOLING })
  assert.equal(again.state, "already_crew", again.message)
})

test("GitHub merged the roster row but the fetch after it failed: joined, with a note to run it again", async () => {
  const repo = await teamRepo(CIT_SHAPED)
  assert.equal((await startWorkspace({ repo: repo.clone, spawnGit: repo.spawnGit, gh: fakeGh(repo.bare).gh, wait: noWait, now: NOW, apply: true, tooling: TOOLING })).state, "published")
  let failNext = false
  const flaky = (cmd, args, options) => {
    if (failNext && args.includes("fetch")) {
      failNext = false
      return { status: 128, stdout: "", stderr: "fatal: unable to access: Could not resolve host" }
    }
    return repo.spawnGit(cmd, args, options)
  }
  const fake = fakeGh(repo.bare)
  const gh = async (args, options) => {
    const answer = await fake.gh(args, options)
    if (args[0] === "pr" && args[1] === "merge" && answer.code === 0) failNext = true
    return answer
  }
  const result = await joinWorkspace({ repo: repo.clone, spawnGit: flaky, gh, identity: "fay_example", alias: "fay", wait: noWait, now: NOW, apply: true })
  assert.equal(result.state, "joined", result.message)
  assert.equal(result.confirmed, false)
  assert.match(result.message, /^Put right what stopped Git from downloading the merged change, such as a lost connection or a locked file: `reason` has Git's own words\. Then run the same command again to update this copy without replacing a file of yours\. Joined: GitHub merged the pull request https:\/\/github\.com\/acme\/team\/pull\/12, so the change is in effect\. This computer's copy was left as it was\. A Desk session started in this clone writes to desks\/fay\/ while gh is signed in as fay_example; Desk checks this before it reports the join as done\./u)
  assert.doesNotMatch(result.message, /fatal|git pull/u)
  assert.match(onMain(repo.bare, "_meta/desks.md"), /\| fay \| fay_example \|/u)
})

test("a README or AGENTS.md spelled in another case is kept and appended to, never joined by a second file", async () => {
  const repo = await teamRepo({ "readme.md": "# Lower-case readme\n", "Agents.md": "# Mixed-case agents\n", "notes.md": "x\n" })
  const plan = await startWorkspace({ repo: repo.clone, spawnGit: repo.spawnGit, gh: fakeGh(repo.bare).gh, now: NOW, tooling: TOOLING })
  assert.deepEqual(plan.changes.filter((change) => !change.path.includes("/")), [{ path: "Agents.md", change: "append" }])
  const result = await startWorkspace({ repo: repo.clone, spawnGit: repo.spawnGit, gh: fakeGh(repo.bare).gh, wait: noWait, now: NOW, apply: true, tooling: TOOLING })
  assert.equal(result.state, "published", result.message)
  const top = mainFiles(repo.bare).filter((file) => !file.includes("/")).sort()
  assert.deepEqual(top, ["Agents.md", "notes.md", "readme.md"])
  assert.match(onMain(repo.bare, "Agents.md"), /^# Mixed-case agents\n\n## Crew workspace\n/u)
})

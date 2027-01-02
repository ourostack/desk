import { strict as assert } from "node:assert"
import { execFile, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, promises as fsp, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { test } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { promisify } from "node:util"
import { git, makeGitDesk, writeFile } from "../runtime/_admission_fixtures.js"
import { task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { inspectStateBranch, inspectWriteBranch, repairStateBranch, runGit, stateBranchProblem, writeBranchProblem } from "../../../../../plugins/desk/mcp/src/runtime/state-branch.js"
import { catchUpBehind } from "../../../../../plugins/desk/mcp/src/runtime/deliver.js"
import { fastGitAnswer } from "../../../../../plugins/desk/mcp/src/runtime/fast-refs.js"
import { commitPaths, stagePaths } from "../../../../../plugins/desk/mcp/src/util/git-stage.js"

const card = "ops/harbor-lights/task.md"
const track = "ops/track.md"
const draft = "_meta/friction.md"
const update = deskRoot => task_update({
  deskRoot, input: { track: "ops", slug: "harbor-lights", status: "processing", body_append: "Pilot on board." }, schedulePush: () => {},
})
const read = (desk, file) => readFileSync(path.join(desk, file), "utf8")
const pull = ["pull", "--rebase", "--autostash", "-q"]

async function diverged({ conflict = false, unrelated = false } = {}) {
  const { desk, root } = await makeGitDesk()
  const peer = path.join(root, "seed")
  git(peer, "switch", "main")
  const row = "## Tasks\n\n| Slug | State |\n|---|---|\n| harbor-lights | active |\n"
  writeFile(path.join(desk, track), row)
  git(desk, "config", "user.name", "Desk Test")
  git(desk, "config", "user.email", "test@example.invalid")
  git(desk, "add", track)
  git(desk, "commit", "-m", "local work")
  writeFile(path.join(desk, draft), "peer draft\n")
  if (conflict) writeFile(path.join(peer, track), "different row\n")
  else if (unrelated) writeFile(path.join(peer, "incoming.md"), "Incoming edit.\n")
  else writeFile(path.join(peer, card), `${read(peer, card)}\nIncoming edit.\n`)
  git(peer, "add", "-A")
  git(peer, "commit", "-m", "incoming")
  git(peer, "push", "origin", "main")
  return desk
}

function safeAdvice(text) {
  assert.match(text, /rebase/iu)
  assert.match(text, /git status/u)
  assert.doesNotMatch(text, /switch|abort|--continue|git stash|git push/iu)
}

for (const hook of ["post-index-change", "pre-rebase"]) test(`#4748: a card and its track row give way to a real pull at ${hook}, while main is still attached`, async () => {
  const desk = await diverged()
  const before = git(desk, "rev-parse", "main")
  // The first hook runs after fetch but before the autostash, the second just after it.
  const ready = path.join(desk, ".git/ready")
  const release = () => writeFile(path.join(desk, ".git/go"), "")
  writeFileSync(path.join(desk, ".git/hooks", hook), `#!/bin/sh
test -e .git/ready && exit 0
touch .git/ready
i=0
while ! test -e .git/go; do
  i=$((i+1))
  test "$i" -lt 300 || exit 1
  sleep 0.1
done
`, { mode: 0o755 })
  const pulling = promisify(execFile)("git", pull, { cwd: desk, timeout: 45_000 }).catch(error => error)
  try {
    const until = Date.now() + 15_000
    while (!existsSync(ready) && Date.now() < until) await delay(20)
    assert.ok(existsSync(ready))
    assert.equal(git(desk, "branch", "--show-current"), "main")
    const early = hook === "post-index-change"
    if (early) assert.equal(existsSync(path.join(desk, ".git/rebase-merge")), false)
    else assert.equal(git(desk, "show", `${read(desk, ".git/rebase-merge/autostash").trim()}:${draft}`), "peer draft")
    await assert.rejects(update(desk), error => {
      if (early) assert.match(error.message, /pull.*retry.*rebase/u)
      else safeAdvice(error.message)
      return error.code === "write_rebase_in_progress"
    })
    assert.equal(git(desk, "rev-parse", "main"), before)
    assert.equal(git(desk, "status", "--porcelain"), early ? `M ${draft}` : "")
    const saving = early ? null : update(desk)
    release()
    if (early) await pulling
    assert.equal((await (saving ?? update(desk))).status, "updated")
  } finally {
    release()
    const result = await pulling
    if (result instanceof Error) throw result
  }
  assert.equal(git(desk, "branch", "--show-current"), "main")
  assert.equal(git(desk, "log", "-3", "--format=%s"), "task_update: ops/harbor-lights\nlocal work\nincoming")
  assert.equal(git(desk, "show", "--format=", "--name-only", "HEAD"), `${card}\n${track}`)
  assert.match(git(desk, "show", `HEAD:${track}`), /\| processing \|/u)
  assert.match(git(desk, "show", `HEAD:${card}`), /Incoming edit\.[\s\S]*Pilot on board\.$/u)
  assert.equal(read(desk, card).split("Pilot on board.").length, 2)
  assert.equal(git(desk, "stash", "list"), "")
  assert.equal(read(desk, draft).trim(), "peer draft")
  assert.equal(git(desk, "status", "--porcelain"), `M ${draft}`)
  git(desk, "fetch", "origin")
  assert.equal(stagePaths(desk, [card], spawnSync).ok, true, "a later fetch does not revive the completed pull")
})

test("#4748: a stopped rebase gets no write, switch or repair, with or without a configured branch", async () => {
  const desk = await diverged({ conflict: true })
  assert.notEqual(spawnSync("git", pull, { cwd: desk, timeout: 30_000 }).status, 0)
  const state = () => [
    git(desk, "rev-parse", "main", "HEAD"), git(desk, "ls-files", "--stage"), read(desk, card), read(desk, track),
    read(desk, ".git/rebase-merge/autostash"), read(desk, ".git/rebase-merge/orig-head"),
  ]
  const before = state()
  assert.equal(git(desk, "branch", "--show-current"), "")
  const alias = `${desk}-alias`
  symlinkSync(desk, alias, "junction")
  const configured = await inspectStateBranch({ root: desk, branch: "main" })
  assert.equal(configured.repairable, false)
  safeAdvice(stateBranchProblem(configured).fix)
  safeAdvice(writeBranchProblem(await inspectWriteBranch({ root: desk, git: runGit })).fix)
  safeAdvice(stagePaths(path.join(alias, "ops/harbor-lights"), ["task.md"], spawnSync).stderr)
  await assert.rejects(update(alias), error => {
    safeAdvice(error.message)
    return /wrote nothing/u.test(error.message)
  })
  assert.deepEqual(state(), before)
  assert.equal(git(desk, "show", `${before[4].trim()}:${draft}`), "peer draft")
})

for (const conflict of [true, false]) test(`#4748: a pull completing during the hook does not commit ${conflict ? "a conflicted autostash" : "an unstaged restoration"}`, async () => {
  const desk = await diverged({ unrelated: !conflict })
  writeFileSync(path.join(desk, ".git/hooks/pre-commit"), `#!/bin/sh
test -e .git/pulled && exit 0
touch .git/pulled
unset GIT_INDEX_FILE
git pull --rebase --autostash -q
`, { mode: 0o755 })
  const answer = await task_update({
    deskRoot: desk, input: { track: "ops", slug: "harbor-lights", status: "processing", body_append: "Our edit." },
    schedulePush: () => assert.fail("no push"),
  })
  assert.equal(answer.status, "commit_failed")
  assert.match(answer.commit.reason, /rebase/u)
  assert.equal(git(desk, "log", "-1", "--format=%s"), "local work")
  assert.doesNotMatch(git(desk, "show", `HEAD:${card}`), /<<<|Our edit/u)
  assert.match(read(desk, card), /Our edit/u)
  assert.equal(git(desk, "ls-files", "-u").length > 0, conflict)
  if (conflict) assert.match(git(desk, "stash", "list"), /autostash/u)
  else assert.equal(git(desk, "diff", "--cached", "--name-only"), "")
})

test("#4748: a pull while scheduling a log does not overwrite the new card with the earlier read", async () => {
  const desk = await diverged()
  await assert.rejects(task_update({
    deskRoot: desk, input: { track: "ops", slug: "harbor-lights", log: "Only once.", body_append: "Our edit." },
    schedulePush: () => git(desk, ...pull),
  }), /appended the log.*without `log`/u)
  assert.match(read(desk, card), /Incoming edit/u)
  assert.doesNotMatch(read(desk, card), /Our edit/u)
  assert.equal(read(desk, "ops/harbor-lights/log.md").split("Only once.").length, 2)
})

test("#4748: a rebase that begins during the track check leaves the row alone", async () => {
  const desk = await diverged()
  const row = read(desk, track)
  const spawnGit = (command, args, options) => {
    if (args[2] === "status" && args.at(-1) === "track.md") mkdirSync(path.join(desk, ".git/rebase-merge"))
    return spawnSync(command, args, options)
  }
  const result = await task_update({ deskRoot: desk, input: { track: "ops", slug: "harbor-lights", status: "processing" }, spawnGit })
  assert.match(result.track_row_note, /rebase/u)
  assert.equal(result.status, "commit_failed")
  assert.equal(read(desk, track), row)
})

for (const phase of ["track", "index probe", "staged", "replay conflict"]) test(`#4748: a pull at ${phase} cannot turn conflicted or restored bytes into a commit`, async () => {
  const desk = await diverged({ unrelated: phase === "staged" })
  if (phase === "replay conflict") {
    writeFile(path.join(desk, card), `${read(desk, card)}\nLocal edit.\n`)
    git(desk, "commit", "-m", "local work", "--", card)
  }
  let pulled = false
  const spawnGit = (command, args, options) => {
    const result = spawnSync(command, args, options)
    // At the index probe the card is written and its unmerged-path check has passed.
    const at = phase === "staged" ? args[2] === "add"
      : phase === "index probe" ? args.includes("index.lock") && read(desk, card).includes("Our edit.")
      : args[2] === "status" && args.at(-1) === "track.md"
    if (!pulled && at) {
      pulled = true
      if (phase === "replay conflict") assert.notEqual(spawnSync("git", pull, { cwd: desk, timeout: 30_000 }).status, 0)
      else git(desk, ...pull)
    }
    return result
  }
  const result = await task_update({
    deskRoot: desk, input: { track: "ops", slug: "harbor-lights", status: "processing", body_append: "Our edit." },
    spawnGit, schedulePush: () => assert.fail("no push"),
  })
  assert.ok(pulled)
  assert.equal(result.status, "commit_failed")
  if (phase === "replay conflict") {
    safeAdvice(result.commit.reason)
    assert.doesNotMatch(JSON.stringify(result), /git add|Resolve the conflict/u)
    assert.match(git(desk, "ls-files", "-u"), /task\.md/u)
    assert.match(git(desk, "show", `${read(desk, ".git/rebase-merge/autostash").trim()}:${card}`), /Our edit\./u)
    return
  }
  assert.equal(git(desk, "log", "-1", "--format=%s"), "local work")
  if (phase === "track" || phase === "index probe") {
    assert.match(git(desk, "ls-files", "-u"), /task\.md/u)
    assert.match(git(desk, "stash", "list"), /autostash/u)
  } else assert.equal(git(desk, "diff", "--cached", "--name-only"), "")
})

test("#4748: a fast-forward autostash blocks a late state-branch repair", async () => {
  const { desk } = await makeGitDesk()
  git(desk, "switch", "--detach")
  const inspection = await inspectStateBranch({ root: desk, branch: "main" })
  assert.equal(inspection.repairable, true)
  const repair = await repairStateBranch({ inspection, filesInWay: () => {
    writeFile(path.join(desk, ".git/MERGE_AUTOSTASH"), `${git(desk, "rev-parse", "HEAD")}\n`)
    return []
  } })
  safeAdvice(stateBranchProblem(inspection, { failedRepair: repair }).fix)
  assert.equal(git(desk, "branch", "--show-current"), "")
})

test("#4748: a rebase that starts in a card commit hook holds the branch and leaves the index intact", async () => {
  const desk = await diverged()
  const dir = path.join(desk, "ops/harbor-lights")
  writeFile(path.join(desk, card), "our edit\n")
  writeFile(path.join(desk, track), "new row\n")
  git(desk, "add", card, track)
  const before = git(desk, "rev-parse", "main")
  const staged = git(desk, "ls-files", "--stage")
  writeFileSync(path.join(desk, ".git/hooks/pre-commit"), "#!/bin/sh\nmkdir .git/rebase-apply\n", { mode: 0o755 })
  const answer = commitPaths(dir, ["task.md", "../track.md"], "update", spawnSync)
  assert.equal(answer.ok, false)
  safeAdvice(answer.stderr)
  assert.equal(git(desk, "rev-parse", "main"), before)
  assert.equal(git(desk, "ls-files", "--stage"), staged)
  assert.equal(read(desk, draft).trim(), "peer draft")
})

test("#4748: a linked checkout waits only for its own rebase and cannot resume onto another branch", async () => {
  const { desk, root } = await makeGitDesk()
  const linked = path.join(root, "linked")
  git(desk, "worktree", "add", "-b", "topic", linked)
  const dir = path.join(git(linked, "rev-parse", "--absolute-git-dir"), "rebase-apply")
  writeFile(path.join(dir, "head-name"), "refs/heads/topic\n")
  assert.ok((await inspectWriteBranch({ root: desk, git: runGit })).ok)
  assert.equal(stagePaths(linked, [card], spawnSync).ok, false)
  const saving = update(linked)
  renameSync(dir, `${dir}-finished`)
  git(linked, "switch", "-c", "elsewhere")
  await assert.rejects(saving, /original branch/u)
  assert.equal(git(linked, "status", "--porcelain"), "")
  mkdirSync(path.join(dir, "head-name"), { recursive: true })
  const unreadable = update(linked)
  renameSync(dir, `${dir}-unreadable`)
  await assert.rejects(unreadable, /original branch/u)
})

test("#4748: a rebase starting during a branch check takes precedence over the checkout name", async () => {
  const { desk } = await makeGitDesk()
  const marker = path.join(desk, ".git/rebase-merge")
  const starting = async options => {
    if (options.args[0] === "symbolic-ref") mkdirSync(marker)
    return runGit(options)
  }
  safeAdvice(writeBranchProblem(await inspectWriteBranch({ root: desk, git: starting })).fix)
  renameSync(marker, `${marker}-finished`)
  const configured = await inspectStateBranch({ root: desk, branch: "main", git: starting })
  assert.equal(configured.ok, false)
  safeAdvice(stateBranchProblem(configured).fix)
})

test("#4748: recheck a card just before writing, even if a pull has already finished", async () => {
  const desk = await diverged()
  const marker = path.join(desk, ".git/rebase-merge")
  const original = read(desk, card)
  for (const running of [true, false]) {
    const spawnGit = (command, args, options) => {
      if (args[2] === "ls-files" && args[3] === "-u") {
        if (running) mkdirSync(marker)
        else writeFile(path.join(desk, card), `${original}Peer edit.\n`)
      }
      return spawnSync(command, args, options)
    }
    await assert.rejects(task_update({ deskRoot: desk, input: { track: "ops", slug: "harbor-lights", body_append: "Our change." }, spawnGit }),
      running ? /rebase/u : /changed while Desk/u)
    assert.equal(read(desk, card), running ? original : `${original}Peer edit.\n`)
    if (running) renameSync(marker, `${marker}-finished`)
  }
})

test("#4748: bytes a pull installs while a rename waits are never replaced", async (t) => {
  const desk = await diverged({ unrelated: true })
  const rename = fsp.rename
  t.after(() => { fsp.rename = rename })
  // The first rename onto `name` finds the file held open, and a pull installs newer bytes meanwhile.
  const heldOnce = (name, bytes) => {
    let held = false
    fsp.rename = async (from, to) => {
      if (!held && path.basename(to) === path.basename(name) && path.dirname(to).endsWith(path.basename(path.dirname(path.join(desk, name))))) {
        held = true
        if (bytes === null) mkdirSync(path.join(desk, ".git/rebase-merge"))
        else writeFile(path.join(desk, name), bytes)
        throw Object.assign(new Error("busy"), { code: "EBUSY" })
      }
      return rename(from, to)
    }
  }
  const peerCard = `${read(desk, card)}Peer edit.\n`
  heldOnce(card, peerCard)
  await assert.rejects(task_update({ deskRoot: desk, input: { track: "ops", slug: "harbor-lights", step: { id: "pilot", evidence: "Our step." } }, schedulePush: () => {} }),
    /changed while Desk/u)
  assert.equal(read(desk, card), peerCard)
  const peerRow = `${read(desk, track)}Peer row.\n`
  heldOnce(track, peerRow)
  const answer = await update(desk)
  assert.match(answer.track_row_note, /changed while Desk was saving/u)
  assert.equal(read(desk, track), peerRow)
  assert.doesNotMatch(git(desk, "show", `HEAD:${track}`), /processing/u)
  git(desk, "checkout", "--", track)
  const row = read(desk, track)
  heldOnce(track, null)
  const rebasing = await task_update({ deskRoot: desk, input: { track: "ops", slug: "harbor-lights", status: "blocked" }, schedulePush: () => {} })
  assert.match(rebasing.track_row_note, /rebase started/u)
  assert.equal(read(desk, track), row)
})

for (const phase of ["index lock", "after staging", "commit"]) {
  test(`#4748: a rebase starting at ${phase} holds the written edit without replaying it`, async () => {
    const desk = await diverged()
    const before = git(desk, "rev-parse", "main")
    const spawnGit = (command, args, options) => {
      const result = spawnSync(command, args, options)
      const start = phase === "index lock" ? args.includes("index.lock")
        : phase === "after staging" ? args[2] === "add" : args[2] === "diff" && args[3] === "--quiet"
      if (start) mkdirSync(path.join(desk, ".git/rebase-merge"), { recursive: true })
      return result
    }
    const answer = await task_update({
      deskRoot: desk, input: { track: "ops", slug: "harbor-lights", body_append: "Our edit." }, spawnGit, schedulePush: () => assert.fail("no push"),
    })
    assert.equal(answer.status, "commit_failed")
    safeAdvice(answer.commit.reason)
    assert.match(answer.next, /Wait for the rebase/u)
    assert.equal(read(desk, card).split("Our edit.").length, 2)
    assert.equal(git(desk, "rev-parse", "main"), before)
    assert.equal(git(desk, "diff", "--cached", "--name-only"), phase === "index lock" ? "" : card)
  })
}

test("#4748: the save worker cannot advance a branch a rebase is preparing to replay", async () => {
  const { desk } = await makeGitDesk()
  git(desk, "update-ref", "refs/remotes/origin/main", "origin/feature")
  const before = git(desk, "rev-parse", "main")
  const dir = path.join(desk, ".git/rebase-merge")
  writeFile(path.join(dir, "orig-head"), `${before}\n`)
  assert.equal(catchUpBehind({ root: desk }).state, "behind")
  git(desk, "config", "user.name", "Desk Test")
  git(desk, "config", "user.email", "test@example.invalid")
  const commit = git(desk, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "save")
  safeAdvice(fastGitAnswer(desk, ["update-ref", "-m", "save", "refs/heads/main", commit, before]).stderr)
  assert.equal(existsSync(path.join(desk, ".git/refs/heads/main.lock")), false)
  assert.equal(git(desk, "rev-parse", "main"), before)
  assert.equal(git(desk, "status", "--porcelain"), "")
  renameSync(dir, `${dir}-finished`)
  assert.equal(catchUpBehind({ root: desk }).state, "caught_up")
  assert.equal(git(desk, "rev-parse", "main"), git(desk, "rev-parse", "origin/main"))
})

for (const phase of ["fetch", "read-tree", "commit-tree", ".desk/publication.json", "push"]) test(`#4748: a rebase during publication's ${phase} keeps the local branch and staged card`, async () => {
  const { desk, origin } = await makeGitDesk()
  git(desk, "switch", "-c", "topic")
  git(desk, "config", "user.name", "Desk Test")
  git(desk, "config", "user.email", "test@example.invalid")
  const before = git(desk, "rev-parse", "HEAD")
  const spawnGit = (command, args, options) => {
    const answer = spawnSync(command, args, options)
    if (args.includes(phase) && answer.status === 0) mkdirSync(path.join(desk, ".git/rebase-merge"))
    return answer
  }
  const result = await task_update({ deskRoot: desk, input: { track: "ops", slug: "harbor-lights", note: "Arrived." }, schedulePush: () => {}, spawnGit })
  assert.equal(result.status, phase === "push" ? "updated" : "commit_failed")
  assert.equal(git(origin, "show", `main:${card}`).includes("Arrived."), phase === "push")
  if (phase !== "push") {
    safeAdvice(result.commit.reason)
    assert.doesNotMatch(JSON.stringify(result), /restore --staged|merge origin/u)
  }
  assert.equal(git(desk, "rev-parse", "HEAD"), before)
  assert.equal(git(desk, "diff", "--cached", "--name-only"), card)
})

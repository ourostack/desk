// task_update from a worktree on a feature branch, in a repository whose published content-home policy needs HEAD to be the
// published commit: the card is published to the default branch, the worktree catches up, and the next write is admitted.

import { strict as assert } from "node:assert"
import * as path from "node:path"
import { promises as fs, renameSync, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { TOOL_IMPLS } from "../../../../../plugins/desk/mcp/src/server.js"
import { applyResource } from "../../../../../plugins/desk/mcp/src/desk/resources.js"
import { task_archive, task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { defaultBranchForPublication } from "../../../../../plugins/desk/mcp/src/util/main-publish.js"
import { mkTempDeskRoot } from "./_helpers.js"

const POLICY = {
  schema_version: 1,
  mode: "declared-purpose",
  repository: "sample/context",
  context_purposes: ["coordination"],
  product_purposes: ["product-contract"],
}
const CARD = "---\nschema_version: 1\ntitle: Existing work\nstatus: processing\ncreated: 2026-01-01\nupdated: 2026-01-01\n---\n\n# Existing work\n\n**Next step:** Keep the existing owner.\n"
const CONTEXT = { purpose: "coordination", lifecycle: "current" }

function git(cwd, args) {
  const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" })
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`)
  return result.stdout.trim()
}

async function fixture({ policy = true, track = false, prefix = "" } = {}) {
  const root = await mkTempDeskRoot()
  const origin = `${root}-origin.git`
  spawnSync("git", ["init", "-q", "--bare", "-b", "main", origin], { encoding: "utf8" })
  git(root, ["init", "-q", "-b", "main"])
  git(root, ["config", "user.email", "test@example.com"])
  git(root, ["config", "user.name", "Test"])
  const desk = path.join(root, prefix)
  await fs.mkdir(path.join(desk, "track/existing"), { recursive: true })
  await fs.mkdir(path.join(root, ".desk"))
  await fs.writeFile(path.join(desk, "track/existing/task.md"), CARD)
  if (track) {
    await fs.writeFile(path.join(desk, "track/track.md"), "---\ntitle: Track\n---\n\n# Track\n")
    await fs.mkdir(path.join(desk, "track/keeper"))
    await fs.writeFile(path.join(desk, "track/keeper/task.md"), CARD.replaceAll("Existing work", "Keep this"))
  }
  if (policy) await fs.writeFile(path.join(root, ".desk/content-home.json"), JSON.stringify(POLICY))
  git(root, ["add", "."])
  git(root, ["commit", "-q", "-m", "Published context"])
  git(root, ["remote", "add", "origin", origin])
  git(root, ["push", "-q", "-u", "origin", "main"])
  git(root, ["remote", "set-head", "origin", "main"])
  const worktree = `${root}-feature`
  git(root, ["worktree", "add", "-q", "-b", "feature-card", worktree, "origin/main"])
  return { origin, worktree, root }
}

const update = (deskRoot, input, spawnGit) => task_update({ deskRoot, input: { track: "track", slug: "existing", content_home: CONTEXT, ...input }, schedulePush() {}, ...(spawnGit ? { spawnGit } : {}) })
const remoteCard = (origin) => spawnSync("git", ["--git-dir", origin, "show", "main:track/existing/task.md"], { encoding: "utf8" }).stdout

export function tests(test) {
for (const kind of ["task", "track"]) {
  for (const diverged of [false, true]) test(`a ${kind} rename from a ${diverged ? "divergent" : "stale"} branch keeps both task texts`, async () => {
    const { origin, root, worktree } = await fixture({ policy: false, track: true })
    const source = "track/existing/task.md"
    const dest = kind === "task" ? "track/result/task.md" : "renamed/existing/task.md"
    if (diverged) {
      await fs.appendFile(path.join(worktree, source), "\nKeep this branch's paragraph.\n")
      git(worktree, ["commit", "-qam", "Local paragraph"])
    }
    const longEdit = " A longer explanation.".repeat(30) + " End of the explanation."
    await fs.appendFile(path.join(root, source), `\nAnother session's paragraph.${longEdit}\n`)
    git(root, ["commit", "-qam", "Published paragraph"])
    git(root, ["push", "-q", "origin", "main"])
    const before = git(origin, ["rev-parse", "main"])
    let queued = false
    const args = { deskRoot: worktree, schedulePush() { queued = true } }
    const result = kind === "task"
      ? await TOOL_IMPLS.task_update({ ...args, input: { track: "track", slug: "existing", to_slug: "result", ...(diverged && { note: "Next change." }) } })
      : await TOOL_IMPLS.track_update({ ...args, input: { slug: "track", rename_to: "renamed", ...(diverged && { body_append: "Next change." }) } })

    assert.match(remoteCard(origin) || git(origin, ["show", `main:${dest}`]), /Another session's paragraph/u)
    assert.equal(git(origin, ["rev-parse", "main"]), before)
    assert.equal(queued, false)
    assert.equal(result.desk_push, undefined)
    assert.equal(result.update, undefined)
    assert.equal(result.commit.status, "failed")
    assert.match(result.commit.reason, /task\.md.*Another session's paragraph/su)
    assert.doesNotMatch(result.commit.reason, /End of the explanation/u)
    const staged = git(worktree, ["show", `:${dest}`])
    const [command, ...compare] = result.commit.route_around.steps[0].argv
    assert.equal(command, "git")
    const diff = spawnSync(command, compare, { encoding: "utf8" })
    assert.equal(diff.status, 1, diff.stderr)
    assert.match(diff.stdout, /-Another session's paragraph/u)
    assert.match(diff.stdout, /End of the explanation/u)
    if (diverged) {
      assert.match(result.commit.reason, /Keep this branch's paragraph/u)
      assert.match(staged, /Keep this branch's paragraph/u)
      assert.match(diff.stdout, /\+Keep this branch's paragraph/u)
    }
  })
}

test("a rejected track rename rechecks even a task added only on main", async () => {
  const { origin, root, worktree } = await fixture({ policy: false, track: true })
  const added = "track/added/task.md"
  await fs.mkdir(path.join(root, "track/added"))
  await fs.writeFile(path.join(root, added), CARD + "\nLate addition.\n")
  git(root, ["add", added])
  git(root, ["commit", "-qm", "Add a task"])
  let pushes = 0
  const spawnGit = (command, args, options) => {
    if (args.includes("push") && ++pushes === 1) git(root, ["push", "-q", "origin", "main"])
    return spawnSync(command, args, options)
  }
  const result = await TOOL_IMPLS.track_update({ deskRoot: worktree, input: { slug: "track", rename_to: "renamed" }, spawnGit, schedulePush() {} })
  assert.equal(pushes, 1)
  assert.equal(git(origin, ["rev-parse", "main"]), git(root, ["rev-parse", "HEAD"]))
  assert.match(result.commit.reason, /track\/added\/task\.md/u)
})

const mergeInput = { track: "track", slug: "existing", into_task: "keeper" }
const history = "track/keeper/_iterations/2026-01-01-existing/merged-task.md"

test("a merge cannot start on an unreadable revision or publish after the edit fails to stage", async () => {
  const { origin, worktree } = await fixture({ policy: false, track: true })
  const merge = spawnGit => TOOL_IMPLS.task_update({ deskRoot: worktree, input: { ...mergeInput, note: "One note." }, spawnGit, schedulePush() {} })
  for (const refusal of [{ status: 1, stderr: "missing revision" }, { status: 0, stdout: "" }]) {
    await assert.rejects(merge((command, args, options) => args[2] === "rev-parse" && args.includes("HEAD^{commit}")
      ? refusal : spawnSync(command, args, options)), /reading HEAD before the merge/u)
  }
  assert.equal(await fs.readFile(path.join(worktree, "track/existing/task.md"), "utf8"), CARD)
  const result = await merge((command, args, options) => args[2] === "add"
    ? { status: 1, stderr: "stage rejected" } : spawnSync(command, args, options))
  assert.equal(result.status, "commit_failed")
  assert.match(result.next, /merge has not run/u)
  assert.match(await fs.readFile(path.join(worktree, "track/existing/task.md"), "utf8"), /One note/u)
  assert.equal(remoteCard(origin), CARD)
})

test("a merge of an archived plain-text card carries its resource disposition", async () => {
  const { origin, root, worktree } = await fixture({ policy: false, track: true })
  const identity = "branch:sample/widgets#flowers"
  await fs.mkdir(path.join(root, "track/_archive"))
  git(root, ["mv", "track/existing", "track/_archive/existing"])
  await fs.writeFile(path.join(root, "track/_archive/existing/task.md"), applyResource("Original notes.\n", { identity }, "task_update", "track/existing").body)
  git(root, ["commit", "-qam", "Archive a legacy card"])
  git(root, ["push", "-q", "origin", "main"])
  git(worktree, ["merge", "-q", "--ff-only", "origin/main"])
  const input = { ...mergeInput, resource: { identity, disposition: "removed-and-absent", details: "Branch gone." } }
  const result = await TOOL_IMPLS.task_update({ deskRoot: worktree, input, schedulePush() {} })
  assert.equal(result.desk_push, "published", JSON.stringify(result))
  assert.match(git(origin, ["show", `main:${result.to}/merged-task.md`]), /Original notes\.[\s\S]*Branch gone\./u)
})

test("a merge on the default branch reports that the edit was saved before the folder move failed", async () => {
  const { root } = await fixture({ policy: false, track: true })
  const spawnGit = (command, args, options) => args[2] === "mv" ? { status: 1, stderr: "busy" } : spawnSync(command, args, options)
  await assert.rejects(TOOL_IMPLS.task_update({ deskRoot: root, input: { ...mergeInput, note: "Saved note." }, spawnGit, schedulePush() {} }), /Send only the merge again: the update is saved/u)
  assert.match(git(root, ["show", "HEAD:track/existing/task.md"]), /Saved note/u)
})

for (const failure of ["index read", "rollback", "prefix", "blob", "replacement", "relocation"]) {
  test(`an interrupted merge preserves the note and does not publish after ${failure}`, async () => {
    const { origin, worktree } = await fixture({ policy: false, track: true })
    const target = path.dirname(history)
    let moves = 0
    const refused = { status: 1, stderr: "busy" }
    const spawnGit = (command, args, options) => {
      if (args[2] === "mv") {
        moves++
        if (failure === "rollback" && moves >= 2) return refused
        const result = spawnSync(command, args, options)
        if (failure === "replacement" && moves === 2) writeFileSync(path.join(worktree, history), "Replacement.\n")
        if (failure === "relocation" && moves === 1) {
          renameSync(path.join(worktree, target), path.join(worktree, "relocated"))
          return refused
        }
        return result
      }
      if (failure === "index read" && moves === 1 && args[2] === "ls-files") return refused
      if (failure === "prefix" && moves === 2 && args.includes("--show-prefix")) return refused
      if (failure === "blob" && moves === 2 && args[2] === "hash-object") return refused
      return spawnSync(command, args, options)
    }
    await assert.rejects(TOOL_IMPLS.task_update({ deskRoot: worktree, input: { ...mergeInput, note: "Saved locally." }, spawnGit, schedulePush() {} }),
      error => error.code === "task_update_merge_interrupted" && error.message.includes(target) && !error.message.includes("Send only the merge again"))
    const staged = ["index read", "rollback", "relocation"].includes(failure) ? `${target}/task.md` : history
    assert.match(git(worktree, ["show", `:${staged}`]), /Saved locally/u)
    assert.equal(remoteCard(origin), CARD)
  })
}

for (const unreadable of ["source tree", "comparison"]) test(`a failed ${unreadable} read never lets a stale move publish`, async () => {
  const { origin, root, worktree } = await fixture({ policy: false, track: true })
  await fs.appendFile(path.join(root, "track/existing/task.md"), "\nNew on main.\n")
  git(root, ["commit", "-qam", "New text"])
  git(root, ["push", "-q", "origin", "main"])
  const source = git(worktree, ["rev-parse", "HEAD"])
  let refused = false
  const spawnGit = (command, args, options) => {
    if (unreadable === "source tree" ? args[2] === "ls-tree" && args.includes(source) : args[2] === "diff" && args.includes("-U0")) {
      refused = true
      return { status: 1, stderr: "unreadable" }
    }
    return spawnSync(command, args, options)
  }
  const result = await TOOL_IMPLS.task_update({ deskRoot: worktree, input: { track: "track", slug: "existing", to_slug: "result" }, spawnGit, schedulePush() {} })
  assert.equal(refused, true, `the ${unreadable} read was exercised`)
  assert.equal(result.commit.status, "failed")
  assert.match(result.commit.reason, unreadable === "source tree" ? /ls-tree/u : /full comparison/u)
  assert.match(remoteCard(origin), /New on main/u)
  assert.match(git(worktree, ["show", ":track/result/task.md"]), /Existing work/u)
})

test("merging the same task twice keeps the other writer's merged card", async () => {
  const { origin, root, worktree } = await fixture({ policy: false, track: true })
  await fs.appendFile(path.join(root, "track/existing/task.md"), "\nPublished edit.\n")
  git(root, ["commit", "-qam", "Edit before merging"])
  const merged = await TOOL_IMPLS.task_update({ deskRoot: root, input: { ...mergeInput, next_step: "Theirs." }, schedulePush() {} })
  assert.equal(merged.commit, undefined, JSON.stringify(merged))
  assert.equal(`${merged.to}/merged-task.md`, history)
  git(root, ["push", "-q", "origin", "main"])
  assert.match(git(origin, ["show", `main:${history}`]), /Published edit/u)
  const before = git(origin, ["rev-parse", "main"])
  const result = await TOOL_IMPLS.task_update({ deskRoot: worktree, input: mergeInput, schedulePush() {} })
  assert.match(git(origin, ["show", `main:${history}`]), /Published edit/u)
  assert.equal(git(origin, ["rev-parse", "main"]), before)
  assert.match(result.commit.reason, /origin\/main has a change to track\/keeper\/task\.md/u)
})

test("a fold sent again after the older card's save was refused still puts the steps and the sentence on it", async () => {
  const { origin, root, worktree } = await fixture({ policy: false, track: true })
  const keeper = "track/keeper/task.md"
  await fs.appendFile(path.join(root, "track/existing/task.md"), "\n## Steps\n\n| Step | Depends on | Repo | State | Evidence |\n|---|---|---|---|---|\n| valve | - | - | pending | - |\n")
  git(root, ["commit", "-qam", "Add a step"])
  git(root, ["push", "-q", "origin", "main"])
  git(worktree, ["fetch", "-q", "origin"])
  git(worktree, ["reset", "-q", "--hard", "origin/main"])
  await fs.appendFile(path.join(root, keeper), "\nTheirs.\n")
  git(root, ["commit", "-qam", "Change the keeper"])
  git(root, ["push", "-q", "origin", "main"])
  const fold = () => TOOL_IMPLS.task_update({ deskRoot: worktree, input: mergeInput, schedulePush() {} })
  assert.ok((await fold()).commit?.status)
  git(worktree, ["restore", "--staged", "--worktree", "--", keeper])
  git(worktree, ["fetch", "-q", "origin"])
  git(worktree, ["merge", "-q", "--no-edit", "origin/main"])
  const again = await fold()
  assert.equal(again.desk_push, "published", JSON.stringify(again))
  const kept = git(origin, ["show", `main:${keeper}`])
  for (const part of [/\*\*Next step:\*\* Asked for again on /u, /^Theirs\.$/mu, /^\| valve \|.*\| pending \|/mu]) assert.match(kept, part)
  assert.equal((await fs.readFile(path.join(worktree, "track/keeper/log.md"), "utf8")).match(/was folded into this task/gu).length, 1)
})

for (const refused of ["save", "move"]) for (const own of ["bleed", "valve"]) test(`a fold sent again after a refused ${refused} names the steps it didn't add, and the log has them, when the older card's own step is ${own}`, async () => {
  const { root, worktree } = await fixture({ policy: false, track: true })
  const steps = (id, state, evidence) => `\n## Steps\n\n| Step | Depends on | Repo | State | Evidence |\n|---|---|---|---|---|\n| ${id} | - | - | ${state} | ${evidence} |\n`
  const publish = async (file, text) => {
    await fs.appendFile(path.join(root, file), text)
    git(root, ["commit", "-qam", `Change ${file}`])
    git(root, ["push", "-q", "origin", "main"])
  }
  const sync = () => { git(worktree, ["fetch", "-q", "origin"]); git(worktree, ["merge", "-q", "--no-edit", "origin/main"]) }
  const keeper = "track/keeper/task.md"
  await publish("track/existing/task.md", steps("valve", "blocked", "still leaks"))
  if (refused === "move") await publish(keeper, steps(own, "in progress", "new seal"))
  sync()
  const fold = (spawnGit = spawnSync) => TOOL_IMPLS.task_update({ deskRoot: worktree, input: mergeInput, spawnGit, schedulePush() {} })
  if (refused === "move") await assert.rejects(fold((command, args, options) => args[2] === "mv" ? { status: 1, stderr: "busy" } : spawnSync(command, args, options)))
  else {
    await publish(keeper, steps(own, "in progress", "new seal"))
    assert.ok((await fold()).commit?.status)
    git(worktree, ["restore", "--staged", "--worktree", "--", keeper])
    sync()
  }
  const again = await fold()
  const differs = refused === "save" && own === "valve"
  assert.match(again.kept_task[differs ? "steps_differ" : "steps_not_added"], differs ? /valve \(blocked; still leaks\) on the folded card, valve \(in progress; new seal\) here/u : /^valve: /u)
  const log = await fs.readFile(path.join(worktree, "track/keeper/log.md"), "utf8")
  assert.equal(log.match(/(?:not added to this task's own|Steps that differ): valve \(blocked; still leaks\)/gu).length, 1)
  assert.equal(log.match(/was folded into this task/gu).length, 1)
})

for (const [state, evidence, differs] of [["blocked", "-", /valve \(blocked\) on the folded card, valve \(blocked; no reason given\) here/u], ["pending", "new seal"]]) test(`a fold sent again after a refused move doesn't call a carried ${state} step left out`, async () => {
  const { root, worktree } = await fixture({ policy: false, track: true })
  await fs.appendFile(path.join(root, "track/existing/task.md"), `\n## Steps\n\n| Step | Depends on | Repo | State | Evidence |\n|---|---|---|---|---|\n| valve | - | - | ${state} | ${evidence} |\n`)
  git(root, ["commit", "-qam", "Block the valve"])
  git(root, ["push", "-q", "origin", "main"])
  git(worktree, ["fetch", "-q", "origin"])
  git(worktree, ["merge", "-q", "--no-edit", "origin/main"])
  const fold = (spawnGit = spawnSync) => TOOL_IMPLS.task_update({ deskRoot: worktree, input: { ...mergeInput, next_step: "Ring Bob.\nThen fit it." }, spawnGit, schedulePush() {} })
  await assert.rejects(fold((command, args, options) => args[2] === "mv" ? { status: 1, stderr: "busy" } : spawnSync(command, args, options)))
  const { kept_task: kept } = await fold()
  assert.equal(kept?.steps_not_added, undefined)
  if (differs) assert.match(kept.steps_differ, differs)
  else assert.equal(kept?.steps_differ, undefined)
  assert.doesNotMatch(await fs.readFile(path.join(worktree, "track/keeper/log.md"), "utf8"), /not added to this task's own/u)
})

test("an occupied merge destination cannot publish just the accompanying update, even on a push retry", async () => {
  const { origin, root, worktree } = await fixture({ policy: false, track: true })
  await fs.mkdir(path.dirname(path.join(root, history)), { recursive: true })
  await fs.writeFile(path.join(root, history), CARD + "\nTheir merge.\n")
  git(root, ["add", history])
  git(root, ["commit", "-qm", "Take the destination"])
  let raced = false
  let pushes = 0
  const spawnGit = (command, args, options) => {
    if (args.includes("push") && ++pushes === 2) {
      raced = true
      git(root, ["pull", "-q", "--no-edit", "--no-rebase", "origin", "main"])
      git(root, ["push", "-q", "origin", "main"])
    }
    return spawnSync(command, args, options)
  }
  const result = await TOOL_IMPLS.task_update({ deskRoot: worktree, input: { ...mergeInput, note: "Local update." }, spawnGit, schedulePush() {} })
  assert.ok(raced)
  assert.equal(git(origin, ["rev-parse", "main"]), git(root, ["rev-parse", "HEAD"]))
  assert.equal(remoteCard(origin), CARD)
  assert.match(git(worktree, ["show", `:${history}`]), /Local update/u)
  assert.match(result.commit.reason, /Their merge.*Local update/su)
  assert.notEqual(result.update?.desk_pushed, true)
})

test("a merge in a member desk publishes the older card, then its own edit and move in a single push", async () => {
  const { origin, worktree } = await fixture({ policy: false, track: true, prefix: "desks/tester" })
  let pushes = 0
  const spawnGit = (command, args, options) => {
    if (args.includes("push")) pushes++
    return spawnSync(command, args, options)
  }
  const result = await TOOL_IMPLS.task_update({ deskRoot: worktree, person: "tester", input: { ...mergeInput, note: "Same trip." }, spawnGit, schedulePush() {} })
  assert.equal(result.desk_push, "published", JSON.stringify(result))
  assert.match(git(origin, ["show", `main:desks/tester/${history}`]), /Same trip\./u)
  assert.match(git(origin, ["show", "main:desks/tester/track/keeper/task.md"]), /Asked for again on/u)
  assert.equal(pushes, 2)
  // The older card's entry is a log like any other: the push worker publishes it.
  assert.equal(git(worktree, ["status", "--porcelain"]), "?? desks/tester/track/keeper/log.md")
})

for (const archived of [false, true]) test(`a task folded into ${archived ? "an archived" : "a finished"} one publishes that one's return and the move from a worktree`, async () => {
  const { origin, root, worktree } = await fixture({ policy: false, track: true })
  const steps = "\n## Steps\n\n| Step | Depends on | Repo | State | Evidence |\n|---|---|---|---|---|\n| labels | - | - | delivered | - |\n| shelf | - | - | delivered | - |\n"
  const keeper = path.join(root, "track/keeper/task.md")
  await fs.writeFile(keeper, (await fs.readFile(keeper, "utf8")).replace(/^status: .*$/mu, "status: done") + steps)
  if (archived) {
    await fs.mkdir(path.join(root, "track/_archive"))
    git(root, ["add", "."])
    git(root, ["mv", "track/keeper", "track/_archive/keeper"])
  }
  git(root, ["add", "."])
  git(root, ["commit", "-qm", "Finish the keeper"])
  git(root, ["push", "-q", "origin", "main"])
  git(worktree, ["fetch", "-q", "origin"])
  git(worktree, ["reset", "-q", "--hard", "origin/main"])
  const result = await TOOL_IMPLS.task_update({ deskRoot: worktree, schedulePush() {},
    input: { ...mergeInput, return_reason: "The labels fell off", step: { id: "labels", state: "pending" } } })
  assert.equal(result.desk_push, "published", JSON.stringify(result))
  const kept = git(origin, ["show", "main:track/keeper/task.md"])
  assert.match(kept, /^status: processing$/mu)
  assert.match(kept, /\| labels \|.*\| pending \|/u)
  assert.match(kept, /\| shelf \|.*\| delivered \|/u)
  assert.match(await fs.readFile(path.join(worktree, "track/keeper/log.md"), "utf8"), /was folded into this task/u)
  assert.match(git(origin, ["show", `main:${history}`]), /merged_into: keeper/u)
  assert.equal(git(origin, ["ls-tree", "main", "--", "track/existing/task.md", "track/_archive/keeper/task.md"]), "")
  assert.equal(git(worktree, ["status", "--porcelain", "--", "track/keeper/task.md", "track/existing"]), "")
})

test("a merge takes in a newer source from main with the older card, so both edits are in the history", async () => {
  const { origin, root, worktree } = await fixture({ policy: false, track: true })
  await fs.appendFile(path.join(root, "track/existing/task.md"), "\nTheir source edit.\n")
  git(root, ["commit", "-qam", "Change the source"])
  git(root, ["push", "-q", "origin", "main"])
  const result = await TOOL_IMPLS.task_update({
    deskRoot: worktree, input: { ...mergeInput, note: "Our note." },
    schedulePush() {},
  })
  assert.equal(result.desk_push, "published", JSON.stringify(result))
  assert.match(git(origin, ["show", `main:${history}`]), /Their source edit[\s\S]*Our note/u)
})

for (const [failAt, changed] of [[1, false], [1, true], [2, false]]) test(`a merge-only retry after git mv ${failAt} failed keeps the note once (main changed: ${changed})`, async () => {
  const { origin, root, worktree } = await fixture({ policy: false, track: true })
  let moves = 0
  const spawnGit = (command, args, options) => args[2] === "mv" && ++moves === failAt
    ? { status: 1, stderr: "busy" } : spawnSync(command, args, options)
  const merge = (extra = {}) => TOOL_IMPLS.task_update({ deskRoot: worktree, input: mergeInput, schedulePush() {}, ...extra })
  await assert.rejects(merge({ spawnGit, input: { ...mergeInput, note: "Once only." } }), /Send only the merge again/u)
  assert.equal(remoteCard(origin), CARD)
  assert.doesNotMatch(git(worktree, ["show", "HEAD:track/existing/task.md"]), /Once only/u)
  assert.match(git(worktree, ["show", ":track/existing/task.md"]), /Once only/u)
  if (changed) {
    git(root, ["pull", "-q", "origin", "main"])
    await fs.appendFile(path.join(root, "track/existing/task.md"), "\nLater edit.\n")
    git(root, ["commit", "-qam", "Edit between attempts"])
    git(root, ["push", "-q", "origin", "main"])
  }
  const result = await merge()
  if (changed) {
    assert.match(remoteCard(origin), /Later edit/u)
    assert.match(result.commit.reason, /Later edit.*Once only/su)
  } else {
    assert.equal(result.desk_push, "published", JSON.stringify(result))
    assert.equal(git(origin, ["show", `main:${history}`]).match(/Once only\./gu)?.length, 1)
  }
})

test("a lost reply to the second git mv names the moved card instead of advising an impossible retry", async () => {
  const { origin, worktree } = await fixture({ policy: false, track: true })
  let moves = 0
  const spawnGit = (command, args, options) => {
    const result = spawnSync(command, args, options)
    return args[2] === "mv" && ++moves === 2 ? { status: null, stderr: "timeout" } : result
  }
  await assert.rejects(TOOL_IMPLS.task_update({ deskRoot: worktree, input: { ...mergeInput, note: "Once only." }, spawnGit, schedulePush() {} }), error => {
    assert.doesNotMatch(error.message, /Send only the merge again/u)
    assert.ok(error.message.includes(history), error.message)
    assert.match(error.message, /Do not resend/u)
    return true
  })
  assert.match(git(worktree, ["show", `:${history}`]), /Once only/u)
  assert.equal(remoteCard(origin), CARD)
})

test("a replacement during Git staging cannot displace the merge-only retry's saved note", async () => {
  const { origin, worktree } = await fixture({ policy: false, track: true })
  const merge = (spawnGit, extra = {}) => TOOL_IMPLS.task_update({ deskRoot: worktree, input: { ...mergeInput, ...extra }, spawnGit, schedulePush() {} })
  await assert.rejects(merge((command, args, options) => args[2] === "mv"
    ? { status: 1, stderr: "busy" } : spawnSync(command, args, options), { note: "Preserve me." }), /Send only the merge again/u)
  const file = path.join(worktree, history)
  let raced = false
  await assert.rejects(merge((command, args, options) => {
    if (!raced && ["add", "update-index"].includes(args[2]) && args.includes(history)) {
      raced = true
      writeFileSync(file, "New working copy.\n")
    }
    return spawnSync(command, args, options)
  }), /Do not resend/u)
  assert.ok(raced)
  assert.equal(remoteCard(origin), CARD)
  assert.match(git(worktree, ["show", `:${history}`]), /Preserve me/u)
  assert.equal(await fs.readFile(file, "utf8"), "New working copy.\n")
})

test("a staged deletion does not release a task name still occupied on main", async () => {
  const { origin, worktree } = await fixture({ policy: false, track: true })
  const before = git(origin, ["rev-parse", "main"])
  git(worktree, ["rm", "-qr", "--", "track/keeper"])
  const result = await TOOL_IMPLS.task_update({ deskRoot: worktree, input: { track: "track", slug: "existing", to_slug: "keeper" }, schedulePush() {} })
  assert.equal(git(origin, ["rev-parse", "main"]), before)
  assert.match(result.commit.reason, /Keep this/u)
})

test("a task_update from a worktree is published, leaves nothing staged, and does not block the next one", async () => {
  const { origin, worktree } = await fixture()

  const first = await update(worktree, { note: "First update." })

  assert.equal(first.status, "updated")
  assert.equal(first.desk_pushed, true, "the card is already on the remote")
  assert.equal(first.desk_push, "published")
  assert.match(first.desk_note, /already on the remote/u)
  assert.equal(first.desk_commit, git(worktree, ["rev-parse", "--short", "origin/main"]))
  assert.equal(first.commit, undefined)
  assert.match(remoteCard(origin), /First update\./u)
  assert.equal(git(worktree, ["status", "--porcelain"]), "", "no staged or modified file is left behind")
  assert.equal(git(worktree, ["rev-parse", "HEAD"]), git(worktree, ["rev-parse", "@{upstream}"]), "HEAD is the published commit, which the content-home check needs")

  const second = await update(worktree, { note: "Second update." })

  assert.equal(second.status, "updated")
  const remote = remoteCard(origin)
  assert.match(remote, /First update\./u)
  assert.match(remote, /Second update\./u)
  assert.equal(git(worktree, ["status", "--porcelain"]), "")
})

test("a push cut off after the remote took the card is reported as published", async () => {
  const { origin, worktree } = await fixture()
  const cutOff = (command, args, options) => {
    const result = spawnSync(command, args, options)
    return command === "git" && args.includes("push") ? { status: null, stdout: "", stderr: "" } : result
  }

  const answer = await update(worktree, { note: "Cut off." }, cutOff)

  assert.equal(answer.status, "updated")
  assert.equal(answer.commit, undefined, `a landed write has no failure: ${JSON.stringify(answer.commit)}`)
  assert.equal(answer.desk_pushed, true)
  assert.match(remoteCard(origin), /Cut off\./u)
  assert.equal(git(worktree, ["status", "--porcelain"]), "")
})

test("a stale worktree's archive names readers declared on the published branch, and stays pending because the card there changed", async () => {
  const { root, origin, worktree } = await fixture()
  await fs.writeFile(path.join(root, "track/existing/task.md"), CARD.replace("status: processing", "status: done\nlive_readers: [importer]"))
  git(root, ["commit", "-qam", "register importer"])
  git(root, ["push", "-q", "origin", "main"])
  const before = git(worktree, ["rev-parse", "HEAD"])
  const archive = () => task_archive({
    deskRoot: worktree,
    input: { track: "track", slug: "existing", outcome: "cancelled" },
    schedulePush() { assert.fail("an unpublished archive must not push") },
  })
  const answer = await archive()
  assert.equal(answer.status, "archive_pending")
  assert.match(answer.live_readers_note, /importer.*finish the archive, then call task_update/u)
  assert.equal(git(worktree, ["rev-parse", "HEAD"]), before)
  assert.match(remoteCard(origin), /live_readers: \[importer\]/u)
})

test("a stale default-branch checkout also names a fetched reader, in the answer and in its commit", async () => {
  const { root, worktree } = await fixture()
  await fs.writeFile(path.join(worktree, "track/existing/task.md"), CARD.replace("status: processing", "status: done\nlive_readers: [importer]"))
  git(worktree, ["commit", "-qam", "register importer"])
  git(worktree, ["push", "-q", "origin", "HEAD:main"])
  const config = path.join(root, ".git/config")
  await fs.writeFile(config, (await fs.readFile(config, "utf8")).replace("merge = refs/heads/main", 'merge = "refs/heads/main"'))
  git(root, ["remote", "set-head", "origin", "--delete"])
  const answer = await task_archive({ deskRoot: root, input: { track: "track", slug: "existing", outcome: "cancelled" }, schedulePush() {} })
  assert.equal(answer.status, "archived")
  assert.match(answer.live_readers_note, /importer/u)
  assert.match(git(root, ["log", "-1", "--format=%B"]), /^task_archive: track\/existing\n\nDesk-Archive-Readers: \["importer"\]$/u)
})

for (const advance of [false, true]) test(`a note from a stale worktree never drops new readers unsaid (checkout advances: ${advance})`, async t => {
  const { root, origin, worktree } = await fixture()
  await fs.writeFile(path.join(root, "track/existing/task.md"), CARD.replace("status: processing", "status: processing\nlive_readers: [importer]"))
  git(root, ["commit", "-qam", "register importer"])
  git(root, ["push", "-q", "origin", "main"])
  git(worktree, ["update-ref", "refs/remotes/origin/main", "HEAD"])
  if (advance) {
    const file = await fs.realpath(path.join(worktree, "track/existing/task.md"))
    const rename = fs.rename
    t.mock.method(fs, "rename", async (from, to) => {
      if (to === file) {
        git(worktree, ["fetch", "-q", "origin", "main"])
        git(worktree, ["merge", "-q", "--ff-only", "origin/main"])
      }
      return rename(from, to)
    })
  }
  const result = await update(worktree, { note: "Unrelated" })
  if (!advance) {
    assert.equal(result.status, "commit_failed")
    assert.match(result.commit.reason, /that this branch doesn't.*nothing was published/su)
    assert.match(remoteCard(origin), /importer/u, "main keeps the reader")
    return
  }
  assert.equal(result.status, "updated", result.commit?.reason)
  assert.match(result.live_readers_note, /importer/u)
  const back = JSON.parse(/call task_update (\{.*\})\./u.exec(result.live_readers_note)[1])
  assert.deepEqual(back, { track: "track", slug: "existing", frontmatter: { live_readers: ["importer"] } })
  assert.equal((await update(worktree, { frontmatter: back.frontmatter })).status, "updated")
  assert.match(remoteCard(origin), /live_readers:\n\s+- importer/u)
})

test("a worktree publishes a sibling move and names a reader that appeared on main", async () => {
  const { root, origin, worktree } = await fixture()
  await fs.writeFile(path.join(root, "track/existing/source.txt"), "source")
  git(root, ["add", "track/existing/source.txt"])
  git(root, ["commit", "-qm", "source"])
  git(root, ["push", "-q", "origin", "main"])
  git(worktree, ["merge", "-q", "--ff-only", "origin/main"])
  await fs.writeFile(path.join(root, "track/existing/task.md"), CARD.replace("status: processing", "status: done\nlive_readers: [importer]"))
  git(root, ["commit", "-qam", "register importer"])
  git(root, ["push", "-q", "origin", "main"])
  git(worktree, ["update-ref", "refs/remotes/origin/main", "HEAD"])
  const result = await task_archive({ deskRoot: worktree, input: { track: "track", slug: "existing", file: "source.txt" }, schedulePush() {} })
  assert.equal(result.status, "archived")
  assert.match(result.live_readers_note, /importer/u)
  assert.equal(git(worktree, ["show", "origin/main:track/existing/_archive/source.txt"]), "source")
  assert.match(remoteCard(origin), /importer/u)
})

test("an exact archive that reached main before confirmation can be retried", async () => {
  const { root, worktree } = await fixture()
  const input = { track: "track", slug: "existing" }
  await fs.writeFile(path.join(root, "track/existing/task.md"), CARD.replace("status: processing", "status: done"))
  git(root, ["commit", "-qam", "done"])
  git(root, ["push", "-q", "origin", "main"])
  git(worktree, ["merge", "-q", "--ff-only", "origin/main"])
  await fs.mkdir(path.join(worktree, "track/_archive"))
  git(worktree, ["mv", "track/existing", "track/_archive/existing"])
  await fs.mkdir(path.join(root, "track/_archive"))
  git(root, ["mv", "track/existing", "track/_archive/existing"])
  git(root, ["commit", "-qm", "previously published archive"])
  git(root, ["push", "-q", "origin", "main"])
  const published = git(root, ["rev-parse", "HEAD"])
  const result = await task_archive({ deskRoot: worktree, input, schedulePush() {} })
  assert.equal(result.status, "archived", JSON.stringify(result))
  assert.equal(git(worktree, ["rev-parse", "origin/main"]), published)
})

for (const when of ["before", "after"]) test(`a worktree archive preserves a competing log stage ${when} the publisher reads the index`, async () => {
  const { origin, worktree } = await fixture()
  const old = "track/existing", archived = "track/_archive/existing", log = `${archived}/log.md`
  await fs.writeFile(path.join(worktree, old, "task.md"), CARD.replace("status: processing", "status: done"))
  await fs.writeFile(path.join(worktree, old, "log.md"), "original log\n")
  git(worktree, ["add", "--", old])
  git(worktree, ["commit", "-qm", "complete the task"])
  await fs.mkdir(path.join(worktree, "track/_archive"))
  await fs.rename(path.join(worktree, old), path.join(worktree, archived))
  git(worktree, ["add", "--", log])
  git(worktree, ["commit", "-qm", "save only the archived log"])
  git(worktree, ["push", "-q", "origin", "HEAD:refs/heads/main"])
  const before = git(origin, ["rev-parse", "main"])
  const original = git(origin, ["rev-parse", `main:${old}`])
  const other = git(worktree, ["rev-parse", `HEAD:${old}/task.md`])
  const archive = spawnGit => task_archive({ deskRoot: worktree, input: { track: "track", slug: "existing" }, schedulePush() {}, spawnGit })
  let staged
  const result = await archive((command, args, options) => {
    if (staged || args[2] !== "ls-files" || !args.includes("--full-name") || !args.includes(archived)) return spawnSync(command, args, options)
    const read = when === "after" ? spawnSync(command, args, options) : null
    git(worktree, ["update-index", "--cacheinfo", `100644,${other},${log}`])
    staged = git(worktree, ["ls-files", "-s"])
    return read ?? spawnSync(command, args, options)
  })
  assert.ok(staged)
  assert.equal(git(worktree, ["ls-files", "-s"]), staged)
  assert.equal(git(origin, ["show", `main:${log}`]), "original log")
  if (when === "before") {
    assert.equal(result.status, "archive_pending")
    assert.equal(git(origin, ["rev-parse", "main"]), before)
    assert.equal(git(worktree, ["rev-parse", "HEAD"]), before)
    git(worktree, ["restore", "--staged", "--", log])
    assert.equal((await archive()).status, "archived")
    assert.equal((await archive()).status, "already_archived")
  } else {
    assert.equal(result.status, "archived")
    assert.equal(git(worktree, ["rev-parse", `:${log}`]), other)
  }
  assert.equal(git(origin, ["rev-parse", `main:${archived}`]), original)
  assert.equal(git(origin, ["ls-tree", "main", "--", old]), "")
})

test("a worktree archive stays pending if the publish fetch first reveals a changed card", async () => {
  const { root, origin, worktree } = await fixture()
  await fs.writeFile(path.join(root, "track/existing/task.md"), CARD.replace("status: processing", "status: done\nlive_readers: [importer]"))
  git(root, ["commit", "-qam", "register importer"])
  git(root, ["push", "-q", "origin", "main"])
  // Simulate a writer in another clone: this checkout has not fetched the declaration yet.
  git(worktree, ["update-ref", "refs/remotes/origin/main", "HEAD"])
  assert.equal(git(worktree, ["show", "origin/main:track/existing/task.md"]), CARD.trim())
  const result = await task_archive({ deskRoot: worktree, input: { track: "track", slug: "existing", outcome: "cancelled" }, schedulePush() {} })
  assert.equal(result.status, "archive_pending")
  assert.match(result.commit.reason, /remote files differ/u)
  assert.match(remoteCard(origin), /live_readers: \[importer\]/u)
})

test("#2682: task_archive from a worktree publishes to origin/main, fast-forwards HEAD, and unblocks follow-up archives and updates", async () => {
  const { origin, worktree } = await fixture()
  const doneCard = (title) => `---\nschema_version: 1\ntitle: ${title}\nstatus: done\ncreated: 2026-01-01\nupdated: 2026-01-01\n---\n\n# ${title}\n`
  const trackCard = "# Track\n\n## Tasks\n\n| Slug | State | Doing doc |\n|---|---|---|\n| `existing` | processing | [card](existing/task.md) |\n| `first` | done | [card](first/task.md) |\n| `second` | done | [card](second/task.md) |\n"
  await fs.mkdir(path.join(worktree, "track/first"), { recursive: true })
  await fs.mkdir(path.join(worktree, "track/second"), { recursive: true })
  await fs.writeFile(path.join(worktree, "track/first/task.md"), doneCard("First"))
  await fs.writeFile(path.join(worktree, "track/second/task.md"), doneCard("Second"))
  await fs.writeFile(path.join(worktree, "track/track.md"), trackCard)
  git(worktree, ["add", "."])
  git(worktree, ["commit", "-q", "-m", "Seed track and tasks"])
  git(worktree, ["push", "-q", "origin", "HEAD:refs/heads/main"])
  git(worktree, ["fetch", "-q", "origin", "main"])
  git(worktree, ["merge", "--ff-only", "-q", "origin/main"])

  let scheduled = 0
  const first = await task_archive({
    deskRoot: worktree,
    input: { track: "track", slug: "first" },
    schedulePush() { scheduled += 1 },
  })
  assert.equal(first.status, "archived", JSON.stringify(first))
  assert.equal(first.desk_pushed, true)
  assert.match(first.desk_note, /already on the remote/u)
  assert.equal(first.desk_commit, git(worktree, ["rev-parse", "--short", "origin/main"]))
  assert.equal(scheduled, 0, "an already-published archive must not schedule a background push")
  assert.equal(git(worktree, ["status", "--porcelain"]), "")
  assert.equal(git(worktree, ["rev-parse", "HEAD"]), git(worktree, ["rev-parse", "origin/main"]))
  assert.match(spawnSync("git", ["--git-dir", origin, "show", "main:track/_archive/first/task.md"], { encoding: "utf8" }).stdout, /# First/u)
  assert.equal(spawnSync("git", ["--git-dir", origin, "cat-file", "-e", "main:track/first/task.md"], { encoding: "utf8" }).status, 128, "old source path removed on origin/main")
  assert.match(spawnSync("git", ["--git-dir", origin, "show", "main:track/track.md"], { encoding: "utf8" }).stdout, /_archive\/first\/task\.md/u)

  // Follow-up archive of another task sharing track.md and a task_update both succeed cleanly.
  const second = await task_archive({
    deskRoot: worktree,
    input: { track: "track", slug: "second" },
    schedulePush() { scheduled += 1 },
  })
  assert.equal(second.status, "archived", JSON.stringify(second))
  assert.equal(second.desk_pushed, true)
  assert.equal(scheduled, 0)
  assert.equal(git(worktree, ["status", "--porcelain"]), "")
  assert.equal(git(worktree, ["rev-parse", "HEAD"]), git(worktree, ["rev-parse", "origin/main"]))
  assert.match(spawnSync("git", ["--git-dir", origin, "show", "main:track/_archive/second/task.md"], { encoding: "utf8" }).stdout, /# Second/u)

  // Re-archiving is cleanly idempotent (`already_archived`).
  const again = await task_archive({ deskRoot: worktree, input: { track: "track", slug: "first" }, schedulePush() { scheduled += 1 } })
  assert.equal(again.status, "already_archived")
  assert.equal(scheduled, 0)

  const updated = await update(worktree, { note: "After two archives." })
  assert.equal(updated.status, "updated")
  assert.equal(updated.desk_pushed, true)
  assert.equal(git(worktree, ["status", "--porcelain"]), "")
})

test("#2682: task_archive from a diverged worktree publishes to origin/main and keeps local history intact, and a push failure reports archive_pending", async () => {
  const { origin, worktree } = await fixture()
  await fs.mkdir(path.join(worktree, "track/div"), { recursive: true })
  await fs.mkdir(path.join(worktree, "track/fail"), { recursive: true })
  await fs.mkdir(path.join(worktree, "track/_archive/refill"), { recursive: true })
  const cardText = (title, extra = "") => `---\nschema_version: 1\ntitle: ${title}\nstatus: done\ncreated: 2026-01-01\nupdated: 2026-01-01\n${extra}---\n\n# ${title}\n`
  await fs.writeFile(path.join(worktree, "track/div/task.md"), cardText("Div"))
  await fs.writeFile(path.join(worktree, "track/fail/task.md"), cardText("Fail"))
  await fs.writeFile(path.join(worktree, "track/_archive/refill/task.md"), cardText("Refill", "factory_report_unavailable: stale_reason\n"))
  git(worktree, ["add", "."])
  git(worktree, ["commit", "-q", "-m", "Add tasks"])
  git(worktree, ["push", "-q", "origin", "HEAD:refs/heads/main"])
  git(worktree, ["fetch", "-q", "origin", "main"])
  git(worktree, ["merge", "--ff-only", "-q", "origin/main"])
  // Diverge the worktree branch with its own local commit.
  await fs.writeFile(path.join(worktree, "feature-only.md"), "keep me\n")
  git(worktree, ["add", "feature-only.md"])
  git(worktree, ["commit", "-q", "-m", "Feature-only local commit"])

  let scheduled = 0
  const archived = await task_archive({
    deskRoot: worktree,
    input: { track: "track", slug: "div" },
    schedulePush() { scheduled += 1 },
  })
  assert.equal(archived.status, "archived", JSON.stringify(archived))
  assert.equal(archived.desk_pushed, true)
  assert.equal(archived.checkout.state, "saved_locally")
  assert.equal(archived.checkout.reason, "diverged")
  assert.match(archived.checkout_note, /published and also committed on this checkout's branch/u)
  assert.equal(scheduled, 0)
  assert.equal(git(worktree, ["status", "--porcelain"]), "")
  assert.equal(git(worktree, ["show", "HEAD:feature-only.md"]), "keep me")
  assert.match(spawnSync("git", ["--git-dir", origin, "show", "main:track/_archive/div/task.md"], { encoding: "utf8" }).stdout, /# Div/u)

  // Refilling an archived report link from a worktree publishes the updated card to origin/main without scheduling a background push.
  const refilled = await task_archive({
    deskRoot: worktree,
    input: { track: "track", slug: "refill" },
    env: { ...process.env, HOME: worktree },
    schedulePush() { scheduled += 1 },
  })
  assert.equal(refilled.status, "already_archived")
  assert.equal(scheduled, 0)
  assert.doesNotMatch(spawnSync("git", ["--git-dir", origin, "show", "main:track/_archive/refill/task.md"], { encoding: "utf8" }).stdout, /stale_reason/u)

  // When the remote rejects/fails push, task_archive reports archive_pending rather than falsely succeeding.
  const refusePush = (cmd, args, opts) => (cmd === "git" && args.includes("push")
    ? { status: 128, stdout: "", stderr: "fatal: remote refused push\n" }
    : spawnSync(cmd, args, opts))
  const pending = await task_archive({
    deskRoot: worktree,
    input: { track: "track", slug: "fail" },
    spawnGit: refusePush,
    schedulePush() { scheduled += 1 },
  })
  assert.equal(pending.status, "archive_pending")
  assert.equal(pending.commit.status, "failed")
  assert.ok(pending.route_around)
  assert.equal(scheduled, 0)

  // With GIT_DIR set (non-plain checkout where fastGitAnswer defers to Git), defaultBranchForPublication still resolves via Git.
  const prevGitDir = process.env.GIT_DIR
  process.env.GIT_DIR = git(worktree, ["rev-parse", "--absolute-git-dir"])
  try {
    assert.equal(defaultBranchForPublication(worktree, spawnSync), "main")
  } finally {
    if (prevGitDir === undefined) delete process.env.GIT_DIR
    else process.env.GIT_DIR = prevGitDir
  }
})

test("a branch with its own commits publishes one update after another, and names dropped readers once", async () => {
  const { origin, worktree } = await fixture({ policy: false })
  const change = (input) => task_update({ deskRoot: worktree, input: { track: "track", slug: "existing", ...input }, schedulePush() {} })
  await fs.writeFile(path.join(worktree, "own.md"), "own work\n")
  git(worktree, ["add", "own.md"])
  git(worktree, ["commit", "-qm", "own work"])
  assert.equal((await change({ frontmatter: { live_readers: ["importer"] } })).live_readers_note, undefined)
  const card = path.join(worktree, "track/existing/task.md")
  await fs.writeFile(card, (await fs.readFile(card, "utf8")).replace(/live_readers:\n\s+- importer\n/u, ""))
  assert.match((await change({ note: "Readers gone" })).live_readers_note, /importer/u)
  for (const note of ["One", "Two"]) {
    const result = await change({ note })
    assert.equal(result.status, "updated", JSON.stringify(result))
    assert.equal(result.live_readers_note, undefined)
  }
  assert.match(remoteCard(origin), /One[\s\S]*Two/u)
})
}

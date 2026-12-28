import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { promises as fs, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { desk_save } from "../../../../../plugins/desk/mcp/src/tools/desk-save.js"
import { task_archive } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { publishCardCommit } from "../../../../../plugins/desk/mcp/src/util/main-publish.js"
import { mkTempDeskRoot } from "./_helpers.js"
import { assertRoute } from "./_route_around.js"

function git(root, args) {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" })
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`)
  return result.stdout.trim()
}

async function fixture({ diverged = false, pullRequest = false } = {}) {
  const base = await mkTempDeskRoot()
  const root = path.join(base, "desk")
  const origin = path.join(base, "origin.git")
  const worktree = path.join(base, "worktree")
  await fs.mkdir(root)
  git(base, ["init", "-q", "--bare", "-b", "main", origin])
  git(root, ["init", "-q", "-b", "main"])
  git(root, ["config", "user.email", "test@example.com"])
  git(root, ["config", "user.name", "Test"])
  await fs.mkdir(path.join(root, "track/outcome"), { recursive: true })
  await fs.writeFile(path.join(root, "track/outcome/task.md"), "---\nschema_version: 1\ntitle: Outcome\nstatus: cancelled\ncreated: 2026-01-01\nupdated: 2026-01-01\n---\n\n# Outcome\n")
  await fs.writeFile(path.join(root, "unrelated.md"), "original\n")
  await fs.mkdir(path.join(root, "notes"))
  await fs.writeFile(path.join(root, "notes/old.md"), "old\n")
  if (pullRequest) {
    await fs.mkdir(path.join(root, ".desk"))
    await fs.writeFile(path.join(root, ".desk/publication.json"), JSON.stringify({ schema_version: 1, mode: "pull-request", required_checks: ["ci"] }))
  }
  git(root, ["add", "."])
  git(root, ["commit", "-qm", "Seed"])
  git(root, ["remote", "add", "origin", origin])
  git(root, ["push", "-q", "-u", "origin", "main"])
  git(root, ["remote", "set-head", "origin", "main"])
  git(root, ["worktree", "add", "-q", "-b", "save-lane", worktree, "origin/main"])
  if (diverged) {
    await fs.writeFile(path.join(worktree, "lane.md"), "Earlier local archive work\n")
    git(worktree, ["add", "lane.md"])
    git(worktree, ["commit", "-qm", "Earlier local work"])
  }
  for (let i = 0; i < 31; i += 1) git(root, ["commit", "--allow-empty", "-qm", `Other work ${i}`])
  git(root, ["push", "-q", "origin", "main"])
  return { root, worktree }
}

const save = (deskRoot, name, extra = {}) => desk_save({
  deskRoot,
  input: { files: [{ path: `track/outcome/${name}.md`, content: `${name}\n` }], message: `Save ${name}` },
  schedulePush() { throw new Error("An already published save needs no background push") },
  ...extra,
})

test("two saves from a stale worktree return the commits containing their own files", async () => {
  const { root, worktree } = await fixture({ diverged: true })
  const first = await save(worktree, "first", { schedulePush() {} })
  const second = await save(worktree, "second", { env: { ...process.env, DESK_HOSTED: "1" }, schedulePush() {} })
  assert.equal(first.status, "committed")
  assert.equal(second.status, "committed")
  assert.notEqual(first.desk_commit, second.desk_commit)
  assert.equal(git(worktree, ["show", `${first.desk_commit}:track/outcome/first.md`]), "first")
  assert.equal(git(worktree, ["show", `${second.desk_commit}:track/outcome/second.md`]), "second")
  assert.equal(git(root, ["show", "origin/main:track/outcome/second.md"]), "second")
  assert.equal(second.desk_pushed, true)
})

test("a published new companion is tracked locally and can be archived without adopting dirty files", async () => {
  const { worktree } = await fixture({ diverged: true })
  const result = await save(worktree, "proof", { schedulePush() {} })
  assert.equal(result.status, "committed")
  assert.equal(git(worktree, ["status", "--porcelain"]), "")
  assert.equal(git(worktree, ["show", "HEAD:track/outcome/proof.md"]), "proof")
  assert.equal(git(worktree, ["show", "HEAD:lane.md"]), "Earlier local archive work")
  const archived = await task_archive({ deskRoot: worktree, input: { track: "track", slug: "outcome" }, schedulePush() {} })
  assert.equal(archived.status, "archived", JSON.stringify(archived))
  assert.equal(git(worktree, ["show", "HEAD:track/_archive/outcome/proof.md"]), "proof")
  assert.equal(git(worktree, ["status", "--porcelain"]), "")
})

test("published saves preserve unrelated staged and unstaged work", async () => {
  const { root, worktree } = await fixture({ diverged: true })
  await fs.writeFile(path.join(worktree, "unrelated.md"), "local edit\n")
  await fs.writeFile(path.join(worktree, "other.md"), "staged work\n")
  git(worktree, ["add", "other.md"])
  const result = await save(worktree, "proof", { schedulePush() {} })
  assert.equal(result.status, "committed")
  assert.equal(git(worktree, ["status", "--porcelain"]), "A  other.md\n M unrelated.md")
  assert.equal(await fs.readFile(path.join(worktree, "unrelated.md"), "utf8"), "local edit\n")
  assert.equal(git(root, ["show", "origin/main:unrelated.md"]), "original")
  assert.equal(git(worktree, ["show", "HEAD:track/outcome/proof.md"]), "proof")
  assert.equal(git(worktree, ["show", "HEAD:lane.md"]), "Earlier local archive work")
})

test("a refused fast-forward commits the published save locally without overwriting conflicting work", async () => {
  const { root, worktree } = await fixture()
  await fs.writeFile(path.join(root, "unrelated.md"), "remote edit\n")
  git(root, ["add", "unrelated.md"])
  git(root, ["commit", "-qm", "Remote edit"])
  git(root, ["push", "-q", "origin", "main"])
  await fs.writeFile(path.join(worktree, "unrelated.md"), "local edit\n")
  const result = await save(worktree, "proof", { schedulePush() {} })
  assert.equal(result.status, "committed")
  assert.equal(result.desk_pushed, true)
  assert.equal(result.checkout.state, "saved_locally")
  assert.equal(result.checkout.reason, "local_changes")
  assert.equal(git(worktree, ["show", `${result.desk_commit}:track/outcome/proof.md`]), "proof")
  assert.equal(git(worktree, ["show", "HEAD:track/outcome/proof.md"]), "proof")
  assert.equal(await fs.readFile(path.join(worktree, "unrelated.md"), "utf8"), "local edit\n")
})

test("a refused local commit reports publication separately and keeps the captured save staged", async () => {
  const { worktree } = await fixture({ diverged: true })
  const refuseCommit = (command, args, options) => args.includes("write-tree") && options.env?.GIT_INDEX_FILE?.includes("desk-finish-")
    ? { status: 1, stdout: "", stderr: "local index write refused" }
    : spawnSync(command, args, options)
  const result = await save(worktree, "proof", { spawnGit: refuseCommit, schedulePush() {} })
  assert.equal(result.status, "committed")
  assert.equal(result.desk_pushed, true)
  assert.equal(result.checkout.state, "behind")
  assert.equal(result.checkout.local_commit.status, "failed")
  assert.match(result.checkout.local_commit.reason, /local index write refused/)
  assert.equal(git(worktree, ["show", `${result.desk_commit}:track/outcome/proof.md`]), "proof")
  assert.equal(git(worktree, ["show", ":track/outcome/proof.md"]), "proof")
})

test("a folder save publishes its captured children and removes deleted children", async () => {
  const { root, worktree } = await fixture({ diverged: true })
  await fs.unlink(path.join(worktree, "notes/old.md"))
  await fs.writeFile(path.join(worktree, "notes/proof.md"), "folder proof\n")
  const result = await desk_save({
    deskRoot: worktree,
    input: { paths: ["notes/"], message: "Save folder" },
    schedulePush() {},
  })
  assert.equal(result.status, "committed")
  assert.equal(git(root, ["show", "origin/main:notes/proof.md"]), "folder proof")
  assert.equal(git(root, ["ls-tree", "-r", "--name-only", "origin/main", "--", "notes/"]), "notes/proof.md")
  assert.equal(git(worktree, ["show", `${result.desk_commit}:notes/proof.md`]), "folder proof")
  assert.equal(result.checkout.state, "saved_locally", JSON.stringify(result.checkout))
  assert.equal(git(worktree, ["status", "--porcelain"]), "")
})

test("a timed-out push names the save commit even when a later remote commit replaces its bytes", async () => {
  const { root, worktree } = await fixture({ diverged: true })
  let replaced = false
  const cutAfterPush = (command, args, options) => {
    const result = spawnSync(command, args, options)
    if (!replaced && args.includes("push") && result.status === 0) {
      replaced = true
      git(root, ["fetch", "-q", "origin", "main"])
      git(root, ["merge", "--ff-only", "-q", "origin/main"])
      writeFileSync(path.join(root, "track/outcome/proof.md"), "later writer\n")
      git(root, ["add", "track/outcome/proof.md"])
      git(root, ["commit", "-qm", "Later writer"])
      git(root, ["push", "-q", "origin", "main"])
      return { status: null, stdout: "", stderr: "" }
    }
    return result
  }
  const result = await save(worktree, "proof", { spawnGit: cutAfterPush, schedulePush() {} })
  assert.equal(result.status, "committed")
  assert.equal(result.desk_pushed, true)
  assert.equal(git(root, ["show", "origin/main:track/outcome/proof.md"]), "later writer")
  assert.equal(git(worktree, ["show", `${result.desk_commit}:track/outcome/proof.md`]), "proof")
  git(worktree, ["merge-base", "--is-ancestor", result.desk_commit, "origin/main"])
})

for (const cutOff of [false, true]) {
  test(`a merged publication PR ${cutOff ? "with a cut-off reply" : "with a normal reply"} names the save before a later writer replaces its bytes`, async () => {
    const { root, worktree } = await fixture({ diverged: true, pullRequest: true })
    let pr
    const mergeThenReplace = (command, args, options) => {
      if (command === "git" && args.includes("get-url")) return { status: 0, stdout: "https://github.com/sample/context.git\n", stderr: "" }
      if (command !== "gh") return spawnSync(command, args, options)
      if (pr === undefined) {
        const branch = args.find((word) => word.startsWith("desk/publish/"))
        const candidate = branch.slice("desk/publish/".length)
        git(root, ["fetch", "-q", "origin", branch])
        git(root, ["merge", "--ff-only", "-q", "FETCH_HEAD"])
        git(root, ["push", "-q", "origin", "main"])
        pr = { number: 1, url: "https://github.com/sample/context/pull/1", state: "MERGED", isDraft: false, headRefOid: candidate, baseRefName: "main", mergeCommit: { oid: candidate } }
        writeFileSync(path.join(root, "track/outcome/proof.md"), "later writer\n")
        git(root, ["commit", "-qam", "Later writer"])
        git(root, ["push", "-q", "origin", "main"])
        if (cutOff) return { status: null, stdout: "", stderr: "" }
      }
      return { status: 0, stdout: JSON.stringify(args.includes("list") ? [pr] : pr), stderr: "" }
    }
    const result = await save(worktree, "proof", { spawnGit: mergeThenReplace, schedulePush() {} })
    assert.equal(result.status, "committed", JSON.stringify(result))
    assert.equal(result.desk_pushed, true)
    assert.equal(git(root, ["show", "origin/main:track/outcome/proof.md"]), "later writer")
    assert.equal(git(worktree, ["show", `${result.desk_commit}:track/outcome/proof.md`]), "proof")
    git(worktree, ["merge-base", "--is-ancestor", result.desk_commit, "origin/main"])
    assert.equal(result.checkout.state, "saved_locally")
    assert.equal(git(worktree, ["show", "HEAD:track/outcome/proof.md"]), "proof")
    assert.equal(git(worktree, ["status", "--porcelain"]), "")
  })
}

for (const [treeRead, unread, published] of [[1, true, false], [2, false, false], [3, true, true]]) {
  test(`publication refuses ${["", "an unreadable remote capture", "a built tree missing saved bytes", "an unreadable published receipt"][treeRead]} without inventing success`, async () => {
    const { root, worktree } = await fixture()
    await fs.writeFile(path.join(worktree, "track/outcome/proof.md"), "proof\n")
    git(worktree, ["add", "track/outcome/proof.md"])
    let reads = 0
    const refuseTree = (command, args, options) => args.includes("ls-tree") && args.includes("-r") && ++reads === treeRead
      ? { status: unread ? 1 : 0, stdout: "", stderr: "tree unreadable" }
      : spawnSync(command, args, options)
    const result = publishCardCommit({ root: worktree, relPaths: ["track/outcome/proof.md"], message: "Save proof", defaultBranch: "main", spawnGit: refuseTree })
    assert.equal(result.ok, false)
    assert.equal(result.readback, published ? "unknown" : "absent")
    const remote = spawnSync("git", ["-C", root, "show", "origin/main:track/outcome/proof.md"], { encoding: "utf8" })
    assert.equal(remote.status === 0, published)
    assert.equal(git(worktree, ["show", ":track/outcome/proof.md"]), "proof")
  })
}

for (const reason of ["head_unread", "ancestry_unread"]) {
  test(`a published save with ${reason} preserves local history through a scoped capture commit`, async () => {
    const { worktree } = await fixture({ diverged: true })
    const earlier = git(worktree, ["rev-parse", "HEAD"])
    const unreadCheckout = (command, args, options) => (reason === "head_unread" && args.includes("HEAD^{commit}")) || (reason === "ancestry_unread" && args.includes("merge-base"))
      ? { status: 2, stdout: "", stderr: "checkout read refused" }
      : spawnSync(command, args, options)
    const result = await save(worktree, "proof", { spawnGit: unreadCheckout, schedulePush() {} })
    assert.equal(result.status, "committed")
    assert.equal(result.desk_pushed, true)
    assert.deepEqual(result.checkout, { state: "saved_locally", reason })
    git(worktree, ["merge-base", "--is-ancestor", earlier, "HEAD"])
    assert.equal(git(worktree, ["show", "HEAD:track/outcome/proof.md"]), "proof")
  })
}

for (const status of [1, 0]) {
  test(`an unreadable local branch (exit ${status}) leaves a published save staged and reports the separate checkout failure`, async () => {
    const { worktree } = await fixture({ diverged: true })
    let published = false
    const unreadBranch = (command, args, options) => {
      if (published && args.includes("symbolic-ref")) return { status, stdout: "", stderr: "branch unreadable" }
      const result = spawnSync(command, args, options)
      if (args.includes("push") && result.status === 0) published = true
      return result
    }
    const result = await save(worktree, "proof", { spawnGit: unreadBranch, schedulePush() {} })
    assert.equal(result.status, "committed")
    assert.equal(result.desk_pushed, true)
    assert.equal(result.checkout.local_commit.status, "failed")
    assert.match(result.checkout.local_commit.reason, /branch could not be read/)
    assert.equal(git(worktree, ["show", `${result.desk_commit}:track/outcome/proof.md`]), "proof")
    assert.equal(git(worktree, ["show", ":track/outcome/proof.md"]), "proof")
  })
}

test("a cut-off local branch update with unreadable readback reports unknown local state without losing the published receipt", async () => {
  const { worktree } = await fixture({ diverged: true })
  let cut = false
  const cutLocalUpdate = (command, args, options) => {
    if (args.includes("update-ref") && args.includes("refs/heads/save-lane")) cut = true
    return cut && (args.includes("update-ref") || (args.includes("rev-parse") && (args.includes("HEAD") || args.includes("refs/heads/save-lane"))))
      ? { status: null, stdout: "", stderr: "" }
      : spawnSync(command, args, options)
  }
  const result = await save(worktree, "proof", { spawnGit: cutLocalUpdate, schedulePush() {} })
  assert.equal(result.status, "committed")
  assert.equal(result.desk_pushed, true)
  assert.equal(result.checkout.local_commit.status, "unknown")
  assert.equal(git(worktree, ["show", `${result.desk_commit}:track/outcome/proof.md`]), "proof")
  assert.equal(git(worktree, ["show", ":track/outcome/proof.md"]), "proof")
})

for (const change of ["edited", "archived"]) test(`a card saved from a stale worktree does not undo what main did to it: ${change}`, async () => {
  const { root, worktree } = await fixture({ diverged: true })
  const file = "track/outcome/task.md"
  if (change === "edited") await fs.appendFile(path.join(root, file), "\nAnother session's progress\n")
  else {
    await fs.mkdir(path.join(root, "track/_archive"))
    git(root, ["mv", "track/outcome", "track/_archive/outcome"])
  }
  git(root, ["commit", "-qam", "Another session"])
  git(root, ["push", "-q", "origin", "main"])
  const theirs = git(root, ["rev-parse", "HEAD"])
  const mine = `${await fs.readFile(path.join(worktree, file), "utf8")}\nMine\n`
  const saveCard = async () => {
    await fs.writeFile(path.join(worktree, file), mine)
    return desk_save({ deskRoot: worktree, input: { paths: [file], message: "Save the card" }, schedulePush() {} })
  }
  const held = await saveCard()
  assert.equal(git(root, ["ls-remote", "origin", "refs/heads/main"]).slice(0, 40), theirs, "main keeps the other session's change")
  assert.match(held.commit.reason, /that this branch doesn't.*nothing was published/su)
  assert.equal(await fs.readFile(path.join(worktree, file), "utf8"), mine, "this session's text stays in the file")
  if (change === "archived") return
  // The commands it gives work as written.
  assertRoute(held.commit.route_around)
  const [{ argv }, { step }] = held.commit.route_around.steps
  assert.match(spawnSync(argv[0], argv.slice(1), { encoding: "utf8" }).stdout, /Another session's progress/u)
  const [, restore, merge] = /run git (.+?) and then git (.+?), and make/u.exec(step)
  for (const command of [restore, merge]) assert.equal(spawnSync("git", command.split(" "), { encoding: "utf8" }).status, 0, command)
  await fs.appendFile(path.join(worktree, file), "\nMine\n")
  const again = await desk_save({ deskRoot: worktree, input: { paths: [file], message: "Save the card" }, schedulePush() {} })
  assert.equal(again.status, "committed", JSON.stringify(again))
  assert.match(git(root, ["--git-dir", path.join(path.dirname(root), "origin.git"), "show", `main:${file}`]), /Another session's progress[\s\S]*Mine/u)
})

// A path someone types into desk_save stays a Git pattern through staging and the commit, but the worktree publication read the staged
// entries with a literal pathspec, so `notes/*.md` matched no file and its matches never reached the remote. Publication must capture the
// files the pattern staged, under their real names (#3460).
test("a typed desk_save pattern publishes every file it matches, not the literal pattern", async () => {
  const { root, worktree } = await fixture({ diverged: true })
  await fs.writeFile(path.join(worktree, "notes/a.md"), "alpha\n")
  await fs.writeFile(path.join(worktree, "notes/b.md"), "beta\n")
  const result = await desk_save({ deskRoot: worktree, input: { paths: ["notes/*.md"], message: "Save notes" }, schedulePush() {} })
  assert.equal(result.status, "committed", JSON.stringify(result))
  assert.equal(git(root, ["show", "origin/main:notes/a.md"]), "alpha")
  assert.equal(git(root, ["show", "origin/main:notes/b.md"]), "beta")
})

test("a typed desk_save path that starts at the repository's top folder is published", async () => {
  const { root, worktree } = await fixture({ diverged: true })
  await fs.writeFile(path.join(worktree, "notes/a.md"), "alpha\n")
  const result = await desk_save({ deskRoot: worktree, input: { paths: [":/notes/a.md"], message: "Save notes" }, schedulePush() {} })
  assert.equal(result.status, "committed", JSON.stringify(result))
  assert.equal(git(root, ["show", "origin/main:notes/a.md"]), "alpha")
})

// A fresh bare remote and a worktree on its default branch, seeded with the given files. Simpler than fixture() for deletion cases.
async function remoteFixture(files) {
  const base = await mkTempDeskRoot()
  const root = path.join(base, "desk")
  const origin = path.join(base, "origin.git")
  const worktree = path.join(base, "worktree")
  await fs.mkdir(root)
  git(base, ["init", "-q", "--bare", "-b", "main", origin])
  git(root, ["init", "-q", "-b", "main"])
  git(root, ["config", "user.email", "test@example.com"])
  git(root, ["config", "user.name", "Test"])
  for (const [rel, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true })
    await fs.writeFile(path.join(root, rel), content)
  }
  git(root, ["add", "."])
  git(root, ["commit", "-qm", "Seed"])
  git(root, ["remote", "add", "origin", origin])
  git(root, ["push", "-q", "-u", "origin", "main"])
  git(root, ["remote", "set-head", "origin", "main"])
  git(root, ["worktree", "add", "-q", "-b", "lane", worktree, "origin/main"])
  return { root, worktree }
}

const onRemote = (root, rel) => spawnSync("git", ["-C", root, "show", `origin/main:${rel}`], { encoding: "utf8" })

// `ls-files` leaves a staged deletion out, so a removed glob match would stay on the remote while the save read as fine. The staged diff
// names it, so an edited match is republished and a deleted one is removed (#3460).
test("a typed desk_save pattern carries a staged deletion to the remote, not only edits", async () => {
  const { root, worktree } = await remoteFixture({ "notes/edit.md": "before\n", "notes/gone.md": "doomed\n" })
  await fs.writeFile(path.join(worktree, "notes/edit.md"), "after\n")
  await fs.rm(path.join(worktree, "notes/gone.md"))
  const result = await desk_save({ deskRoot: worktree, input: { paths: ["notes/*.md"], message: "Save notes" }, schedulePush() {} })
  assert.equal(result.status, "committed", JSON.stringify(result))
  assert.equal(git(root, ["show", "origin/main:notes/edit.md"]), "after")
  assert.notEqual(onRemote(root, "notes/gone.md").status, 0, "the staged deletion must reach the remote")
})

test("a typed desk_save pattern whose every match is deleted removes them on the remote", async () => {
  const { root, worktree } = await remoteFixture({ "notes/only.md": "doomed\n" })
  await fs.rm(path.join(worktree, "notes/only.md"))
  const result = await desk_save({ deskRoot: worktree, input: { paths: ["notes/*.md"], message: "Remove notes" }, schedulePush() {} })
  assert.equal(result.status, "committed", JSON.stringify(result))
  assert.notEqual(onRemote(root, "notes/only.md").status, 0, "an all-deletion glob must remove the match on the remote")
})

const cardsHeld = (root, ref = "HEAD") => git(root, ["ls-tree", "-r", "--name-only", ref, "--", "notes"]).split("\n").filter(Boolean)
const reads = (args) => args.includes("diff") && args.includes("--cached") && !args.includes("--quiet")

// #3460, the Desk drain's read of ecc56b841: a second look at the pattern that failed, was cut short or saw another index still said "published".
for (const [kind, broken] of [
  ["fails", () => ({ status: 128, stdout: "", stderr: "boom" })],
  ["is cut short", (run) => ({ ...run, stdout: run.stdout.slice(0, run.stdout.length / 2), error: Object.assign(new Error("maxBuffer"), { code: "ENOBUFS" }) })],
]) for (const nth of [1, 2, 3]) test(`a pattern save whose staged read ${nth} ${kind} never reports a publication that left files out`, async () => {
  const { root, worktree } = await remoteFixture({ "notes/a.md": "before\n", "notes/b.md": "before\n" })
  const before = git(root, ["rev-parse", "origin/main"])
  for (const name of ["a", "b"]) await fs.writeFile(path.join(worktree, `notes/${name}.md`), "after\n")
  let seen = 0
  const spawnGit = (command, args, options) => {
    const run = spawnSync(command, args, options)
    return reads(args) && ++seen === nth ? broken(run) : run
  }
  const result = await desk_save({ deskRoot: worktree, input: { paths: ["notes/*.md"], message: "Save notes" }, schedulePush() {}, spawnGit })
  assert.ok(seen >= nth, "the read under test ran")
  assert.notEqual(result.status, "committed", JSON.stringify(result))
  assert.equal(git(root, ["ls-remote", "origin", "refs/heads/main"]).slice(0, 40), before)
})

for (const [when, pattern, at] of [
  ["before Desk lists what is staged", /another Git process unstaged notes\/b\.md/u, (args) => reads(args)],
  // Publication's own first read: every staged read desk_save makes has happened by then.
  ["before publication", /staged files changed before publication/u, (args) => args.includes("--full-name")],
]) for (const paths of [["notes/*.md"], ["notes/a.md", "notes/b.md"]]) test(`saving ${JSON.stringify(paths)} refuses when one file leaves the index ${when}`, async () => {
  const { root, worktree } = await remoteFixture({ "notes/a.md": "before\n", "notes/b.md": "before\n" })
  const before = git(root, ["rev-parse", "origin/main"])
  for (const name of ["a", "b"]) await fs.writeFile(path.join(worktree, `notes/${name}.md`), "after\n")
  let done = false
  const spawnGit = (command, args, options) => {
    if (!done && at(args)) {
      done = true
      git(worktree, ["reset", "-q", "--", "notes/b.md"])
    }
    return spawnSync(command, args, options)
  }
  const result = await desk_save({ deskRoot: worktree, input: { paths, message: "Save notes" }, schedulePush() {}, spawnGit })
  assert.equal(done, true)
  assert.match(result.commit?.reason ?? "", pattern, JSON.stringify(result))
  assert.equal(git(root, ["ls-remote", "origin", "refs/heads/main"]).slice(0, 40), before)
})

for (const linked of [true, false]) for (const paths of [["notes/*.md"], ["notes", "notes/*.md"], ["notes/add.md", "notes/edit.md", "notes/gone.md"]]) for (const only of ["add", "edit", "gone", "all"])
  test(`desk_save ${JSON.stringify(paths)} commits a change that was already staged (${only}${linked ? ", worktree" : ""})`, async () => {
    const { root, worktree } = await remoteFixture({ "notes/edit.md": "before\n", "notes/gone.md": "doomed\n", "keep.md": "keep\n" })
    const desk = linked ? worktree : root
    const doing = (name) => only === name || only === "all"
    if (doing("add")) await fs.writeFile(path.join(desk, "notes/add.md"), "new\n")
    if (doing("edit")) await fs.writeFile(path.join(desk, "notes/edit.md"), "after\n")
    if (doing("gone")) await fs.rm(path.join(desk, "notes/gone.md"))
    git(desk, ["add", "-A"])
    const result = await desk_save({ deskRoot: desk, input: { paths, message: "Save notes" }, schedulePush() {} })
    assert.equal(result.status, "committed", JSON.stringify(result))
    const ref = linked ? "origin/main" : "HEAD"
    assert.deepEqual(cardsHeld(root, ref), [...(doing("add") ? ["notes/add.md"] : []), "notes/edit.md", ...(doing("gone") ? [] : ["notes/gone.md"])])
    assert.equal(git(root, ["show", `${ref}:notes/edit.md`]), doing("edit") ? "after" : "before")
    assert.equal(git(root, ["show", `${ref}:keep.md`]), "keep")
  })

test("a save that cannot check what is still waiting commits nothing", async () => {
  const { root, worktree } = await remoteFixture({ "notes/a.md": "before\n" })
  const before = git(root, ["rev-parse", "origin/main"])
  await fs.writeFile(path.join(worktree, "notes/a.md"), "after\n")
  let checks = 0
  const spawnGit = (command, args, options) => args.includes("--ignore-submodules=dirty") && ++checks
    ? { status: 128, stdout: "", stderr: "boom" } : spawnSync(command, args, options)
  const result = await desk_save({ deskRoot: worktree, input: { paths: ["notes/*.md"], message: "Save notes" }, schedulePush() {}, spawnGit })
  assert.ok(checks > 0)
  assert.match(result.commit?.reason ?? "", /could not list the staged changes/u, JSON.stringify(result))
  assert.equal(git(root, ["ls-remote", "origin", "refs/heads/main"]).slice(0, 40), before)
})

test("a pattern that covers one side of a staged move is refused, and one that covers both saves it", async () => {
  const { root, worktree } = await remoteFixture({ "notes/old.md": "moved text\n" })
  await fs.mkdir(path.join(worktree, "other"))
  git(worktree, ["mv", "notes/old.md", "other/new.md"])
  const save = (paths) => desk_save({ deskRoot: worktree, input: { paths, message: "Move" }, schedulePush() {} })
  await assert.rejects(save(["notes/*.md"]), /add other\/new\.md to `paths`/u)
  const result = await save(["notes/*.md", "other/*.md"])
  assert.equal(result.status, "committed", JSON.stringify(result))
  assert.equal(git(root, ["show", "origin/main:other/new.md"]), "moved text")
  assert.notEqual(onRemote(root, "notes/old.md").status, 0)
})

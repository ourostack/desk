import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { promises as fs, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { desk_save } from "../../../../../plugins/desk/mcp/src/tools/desk-save.js"
import { task_archive } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { publishCardCommit } from "../../../../../plugins/desk/mcp/src/util/main-publish.js"
import { fitsCommandLine } from "../../../../../plugins/desk/mcp/src/util/git-stage.js"
import { removeTree } from "../_remove_tree.js"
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

test("#4284: a published save leaves an ignored file where the branch would bring in another", async () => {
  const { root, worktree } = await fixture()
  await fs.writeFile(path.join(root, "clash.md"), "incoming\n")
  git(root, ["add", "clash.md"])
  git(root, ["commit", "-qm", "Incoming file"])
  git(root, ["push", "-q", "origin", "main"])
  await fs.writeFile(path.join(root, ".git/info/exclude"), "/clash.md\n")
  await fs.writeFile(path.join(worktree, "clash.md"), "personal\n")
  const result = await save(worktree, "proof", { schedulePush() {} })
  assert.equal(result.desk_pushed, true)
  assert.equal(result.checkout.reason, "local_changes")
  assert.deepEqual(result.checkout.paths, ["clash.md"])
  assert.equal(await fs.readFile(path.join(worktree, "clash.md"), "utf8"), "personal\n")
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

// A linked worktree whose desk is at `desk` in the repository ("" for its top), with `files` on the default branch.
async function remoteFixture(files, desk = "") {
  const base = await mkTempDeskRoot()
  const [root, origin, worktree] = ["desk", "origin.git", "worktree"].map((name) => path.join(base, name))
  git(base, ["init", "-q", "--bare", "-b", "main", origin])
  git(base, ["init", "-q", "-b", "main", root])
  git(root, ["config", "user.email", "test@example.com"])
  git(root, ["config", "user.name", "Test"])
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(root, desk, name)
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, text)
  }
  git(root, ["add", "."])
  git(root, ["commit", "-qm", "Seed"])
  git(root, ["remote", "add", "origin", origin])
  git(root, ["push", "-q", "-u", "origin", "main"])
  git(root, ["remote", "set-head", "origin", "main"])
  git(root, ["worktree", "add", "-q", "-b", "save-lane", worktree, "origin/main"])
  const at = (name) => path.join(worktree, desk, name)
  return {
    root, worktree, deskRoot: path.join(worktree, desk), at,
    write: (name, text) => fs.writeFile(at(name), text),
    published: () => git(origin, ["ls-tree", "-r", "--name-only", "main"]).split("\n").map((name) => path.posix.relative(desk, name)),
    show: (name) => git(origin, ["show", `main:${path.posix.join(desk, name)}`]),
    save: (paths, extra = {}) => desk_save({ deskRoot: path.join(worktree, desk), input: { paths, message: "Save notes" }, schedulePush() {}, ...extra }),
  }
}

test("a folder saved from a worktree that is behind leaves what others published in it", async () => {
  const { root, write, published, show, save } = await remoteFixture({ "notes/a.md": "a\n", "notes/c.md": "c\n" })
  await fs.writeFile(path.join(root, "notes/theirs.md"), "theirs\n")
  await fs.writeFile(path.join(root, "notes/c.md"), "c2\n")
  git(root, ["add", "."])
  git(root, ["commit", "-qm", "Theirs"])
  git(root, ["push", "-q"])
  await write("notes/a.md", "a2\n")
  const answer = await save(["notes"])
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.deepEqual(published(), ["notes/a.md", "notes/c.md", "notes/theirs.md"])
  assert.deepEqual([show("notes/a.md"), show("notes/c.md")], ["a2", "c2"])
})

test("a folder save goes on when another session creates a file in the folder meanwhile", async () => {
  const { write, at, published, save } = await remoteFixture({ "notes/a.md": "a\n" })
  await write("notes/a.md", "a2\n")
  const spawnGit = (command, args, options) => {
    const result = spawnSync(command, args, options)
    if (args.includes("add")) writeFileSync(at("notes/later.md"), "later\n")
    return result
  }
  const answer = await save(["notes"], { spawnGit })
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.deepEqual(published(), ["notes/a.md"])
})

test("a submodule Git is told to ignore doesn't stop a folder save", async () => {
  const { root, worktree, write, show, save } = await remoteFixture({ "notes/a.md": "a\n" })
  const commit = git(root, ["rev-parse", "HEAD"])
  const sub = path.join(worktree, "notes/sub")
  git(root, ["clone", "-q", root, sub])
  git(worktree, ["config", "submodule.sub.ignore", "all"])
  await write(".gitmodules", '[submodule "sub"]\n\tpath = notes/sub\n\turl = ../sub\n\tignore = all\n')
  git(worktree, ["update-index", "--add", "--cacheinfo", `160000,${commit},notes/sub`])
  git(worktree, ["add", ".gitmodules"])
  git(worktree, ["commit", "-qm", "Add a submodule"])
  git(sub, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "--allow-empty", "-m", "Newer"])
  await write("notes/a.md", "a2\n")
  const answer = await save(["notes"])
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.equal(show("notes/a.md"), "a2")
})

test("a save from a subfolder desk works when Git prints relative paths", async () => {
  const { worktree, write, show, save } = await remoteFixture({ "notes/a.md": "a\n" }, "team/desk")
  git(worktree, ["config", "diff.relative", "true"])
  await write("notes/a.md", "a2\n")
  const answer = await save(["notes/a.md"])
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.equal(show("notes/a.md"), "a2")
})

test("a save refuses when a file that was already staged is unstaged by another process", async () => {
  const { worktree, write, show, save } = await remoteFixture({ "notes/a.md": "a\n", "notes/b.md": "b\n" })
  await write("notes/a.md", "a2\n")
  await write("notes/b.md", "b2\n")
  git(worktree, ["add", "notes/b.md"])
  let done = false
  const spawnGit = (command, args, options) => {
    if (!done && args.includes("add")) {
      done = true
      git(worktree, ["reset", "-q", "--", "notes/b.md"])
    }
    return spawnSync(command, args, options)
  }
  const answer = await save(["notes/a.md", "notes/b.md"], { spawnGit })
  assert.equal(done, true)
  assert.notEqual(answer.status, "committed", JSON.stringify(answer))
  assert.match(JSON.stringify(answer), /unstaged notes\/b\.md/u)
  assert.equal(show("notes/a.md"), "a")
})

test("on the default branch, a folder save refuses when another process unstages one of its files before the commit", async () => {
  const { root } = await remoteFixture({ "notes/old.md": "old\n" })
  await fs.writeFile(path.join(root, "notes/a.md"), "a\n")
  await fs.writeFile(path.join(root, "notes/b.md"), "b\n")
  const head = git(root, ["rev-parse", "HEAD"])
  let done = false
  const spawnGit = (command, args, options) => {
    if (!done && args.includes("ls-files") && args.includes("-s")) {
      done = true
      git(root, ["reset", "-q", "--", "notes/b.md"])
    }
    return spawnSync(command, args, options)
  }
  const answer = await desk_save({ deskRoot: root, input: { paths: ["notes"], message: "Save notes" }, schedulePush() {}, spawnGit })
  assert.equal(done, true)
  assert.notEqual(answer.status, "committed", JSON.stringify(answer))
  assert.match(JSON.stringify(answer), /changed what is staged for notes\/b\.md/u)
  assert.equal(git(root, ["rev-parse", "HEAD"]), head)
  const again = await desk_save({ deskRoot: root, input: { paths: ["notes"], message: "Save notes" }, schedulePush() {} })
  assert.equal(again.status, "committed", JSON.stringify(again))
  assert.deepEqual(git(root, ["ls-tree", "-r", "--name-only", "HEAD"]).split("\n"), ["notes/a.md", "notes/b.md", "notes/old.md"])
})

test("excluding an ignored file saves the rest", async () => {
  const { write, published, save } = await remoteFixture({ ".gitignore": "*.log\n", "notes/a.md": "a\n" })
  await write("notes/b.md", "b\n")
  await write("notes/x.log", "x\n")
  const answer = await save(["notes", ":!notes/x.log"])
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.deepEqual(published(), [".gitignore", "notes/a.md", "notes/b.md"])
})

for (const when of ["before Desk lists what it saves", "before publication"]) {
  test(`a save refuses when another process unstages one of its files ${when}`, async () => {
    const { worktree, write, published, save } = await remoteFixture({ "notes/old.md": "old\n" })
    await write("notes/a.md", "a\n")
    await write("notes/b.md", "b\n")
    let done = false
    let added = false
    const spawnGit = (command, args, options) => {
      added ||= args.includes("add")
      const now = when === "before publication" ? args.includes("--full-name") : added && args.includes("--raw")
      if (!done && now) {
        done = true
        git(worktree, ["reset", "-q", "--", "notes/b.md"])
      }
      return spawnSync(command, args, options)
    }
    const answer = await save(["notes/a.md", "notes/b.md"], { spawnGit })
    assert.equal(done, true)
    assert.notEqual(answer.status, "committed", JSON.stringify(answer))
    assert.match(JSON.stringify(answer), when === "before publication" ? /changed before publication/u : /unstaged notes\/b\.md/u)
    assert.deepEqual(published(), ["notes/old.md"])
  })
}

for (const desk of ["", "team/desk"]) {
  const where = desk === "" ? "the repository's top" : "a subfolder"
  test(`a pattern that covers one side of a staged move is refused, and one that covers both saves it, on a desk at ${where}`, async () => {
    const { deskRoot, published, save } = await remoteFixture({ "notes/old.md": "one\ntwo\nthree\n", "notes/keep.md": "keep\n" }, desk)
    git(deskRoot, ["mv", "notes/old.md", "notes/new.md"])
    await assert.rejects(save(["notes/n*.md"]), /add notes\/old\.md to `paths`/u)
    await assert.rejects(save(["notes/o*.md"]), /add notes\/new\.md to `paths`/u)
    assert.deepEqual(published(), ["notes/keep.md", "notes/old.md"])
    assert.equal((await save(["notes/*.md"])).status, "committed")
    assert.deepEqual(published(), ["notes/keep.md", "notes/new.md"])
  })

  test(`an excluded file is neither staged nor published, on a desk at ${where}`, async () => {
    const { deskRoot, write, published, show, save } = await remoteFixture({ "notes/a.md": "a\n", "notes/b.md": "b\n", "other.md": "other\n" }, desk)
    await write("notes/a.md", "a2\n")
    await write("notes/b.md", "b2\n")
    await write("other.md", "other2\n")
    const answer = await save(["notes", ":!notes/b.md"])
    assert.equal(answer.status, "committed", JSON.stringify(answer))
    assert.equal(answer.unsaved_paths, undefined)
    assert.deepEqual([show("notes/a.md"), show("notes/b.md"), show("other.md")], ["a2", "b", "other"])
    assert.deepEqual(published(), ["notes/a.md", "notes/b.md", "other.md"])
    assert.equal(git(deskRoot, ["diff", "--name-only", "--relative"]), "notes/b.md\nother.md")
    // Nothing under notes is left to save, so the exclusion must not reach out to the rest of the desk.
    assert.equal((await save(["notes", ":!notes/b.md"])).status, "nothing_to_commit")
    assert.equal(git(deskRoot, ["diff", "--cached", "--name-only", "--relative", "--", "other.md", "notes/b.md"]), "")
  })
}

test("a pattern publishes a change that was already staged, and a file whose own name is a pattern publishes only itself", { skip: process.platform === "win32" && "Windows has no `*` or `?` in names" }, async () => {
  const { deskRoot, write, show, save } = await remoteFixture({ "notes/a.md": "a\n", "notes/[ab]?.md": "odd\n", "notes/ax.md": "ax\n" })
  await write("notes/[ab]?.md", "odd2\n")
  git(deskRoot, ["add", "--", ":(literal)notes/[ab]?.md"])
  await write("notes/ax.md", "ax2\n")
  const answer = await save([":(literal)notes/[ab]?.md"])
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.deepEqual([show("notes/[ab]?.md"), show("notes/ax.md")], ["odd2", "ax"])
})

test("an exclusion on its own saves everything else", async () => {
  const { write, show, save } = await remoteFixture({ "notes/a.md": "a\n", "notes/b.md": "b\n" })
  await write("notes/a.md", "a2\n")
  await write("notes/b.md", "b2\n")
  const answer = await save([":!notes/b.md"])
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.deepEqual([show("notes/a.md"), show("notes/b.md")], ["a2", "b"])
})

test("half of a move into the desk from elsewhere in the repository is refused, and the answer says to commit it with git", async () => {
  const { worktree, published, save } = await remoteFixture({ "notes/a.md": "a\n", "../outside.md": "one\ntwo\nthree\n" }, "team")
  git(worktree, ["mv", "outside.md", "team/notes/new.md"])
  await assert.rejects(save(["notes/new.md"]), /Commit this move with git: its other side, outside\.md, is outside this desk/u)
  assert.deepEqual(published(), ["../outside.md", "notes/a.md"])
})

// Each Git call a save makes that can fail, and what the answer says then.
const reads = (args, name) => args.includes(name)
for (const [name, paths, fails, reason] of [
  ["place the desk in its repository", ["notes"], (args) => reads(args, "--show-prefix"), /git could not place the desk in its repository/u],
  ["list the files an exclusion leaves", ["notes", ":!notes/b.md"], (args) => reads(args, "--ignore-submodules=dirty"), /git could not list the files to stage/u],
  ["list what it staged", ["notes"], (args, added) => added && reads(args, "--raw"), /git could not list the staged changes/u],
  ["look again for files left unstaged", ["notes"], (args, added) => added && reads(args, "--ignore-submodules=all"), /git could not list the files to stage/u],
  ["compare the folder with the default branch", ["notes"], (args) => reads(args, "--diff-filter=D"), /git diff gave no comparison of the saved folders with origin\/main/u],
]) test(`a save publishes nothing and says why when Git can't ${name}`, async () => {
  const { write, show, save } = await remoteFixture({ "notes/a.md": "a\n", "notes/b.md": "b\n" })
  await write("notes/a.md", "a2\n")
  let added = false
  let failed = false
  const spawnGit = (command, args, options) => {
    if (fails(args, added)) {
      failed = true
      return { status: 1, stdout: "", stderr: "refused" }
    }
    added ||= args.includes("add")
    return spawnSync(command, args, options)
  }
  const answer = await save(paths, { spawnGit })
  assert.equal(failed, true)
  assert.notEqual(answer.status, "committed", JSON.stringify(answer))
  assert.match(answer.commit.reason, reason)
  assert.equal(show("notes/a.md"), "a")
  assert.equal((await save(paths)).status, "committed")
  assert.equal(show("notes/a.md"), "a2")
})

test("a submodule with only its own edits stages nothing beside an exclusion", async () => {
  const { root, worktree, save } = await remoteFixture({ "notes/a.md": "a\n" })
  const sub = path.join(worktree, "notes/sub")
  git(root, ["clone", "-q", root, sub])
  git(worktree, ["update-index", "--add", "--cacheinfo", `160000,${git(sub, ["rev-parse", "HEAD"])},notes/sub`])
  git(worktree, ["commit", "-qm", "Add a submodule"])
  await fs.writeFile(path.join(sub, "notes/a.md"), "edited in the submodule\n")
  const calls = []
  const answer = await save(["notes", ":!notes/b.md"], { spawnGit: (command, args, options) => { calls.push(args); return spawnSync(command, args, options) } })
  assert.equal(answer.status, "nothing_to_commit", JSON.stringify(answer))
  assert.equal(calls.some((args) => args.includes("add")), false)
})

test("a command line holds fewer files on Windows", () => {
  const files = Array(300).fill("n".repeat(100))
  assert.equal(fitsCommandLine(files, "linux"), true)
  assert.equal(fitsCommandLine(files, "win32"), false)
})

test("more files than one command line holds are saved together on the default branch, and refused from a worktree", async () => {
  const { root, write, published, save } = await remoteFixture({ "notes/a.md": "a\n", "notes/b.md": "b\n" })
  const [count, length] = process.platform === "win32" ? [300, 80] : [2000, 200]
  const names = Array.from({ length: count }, (_, i) => `notes/${String(i).padStart(length, "n")}.md`)
  for (const name of names) {
    await write(name, "new\n")
    await fs.writeFile(path.join(root, name), "new\n")
  }
  await fs.writeFile(path.join(root, "notes/b.md"), "b2\n")
  const refused = await save(["notes"])
  assert.notEqual(refused.status, "committed", JSON.stringify(refused))
  assert.match(refused.commit.reason, new RegExp(`these ${count} files are too many for one save from a worktree`, "u"))
  assert.deepEqual(published(), ["notes/a.md", "notes/b.md"])
  const answer = await desk_save({ deskRoot: root, input: { paths: ["notes", ":!notes/b.md"], message: "Save notes" }, schedulePush() {} })
  assert.equal(answer.status, "committed", JSON.stringify(answer).slice(0, 2000))
  assert.equal(git(root, ["ls-tree", "-r", "--name-only", "HEAD"]).split("\n").length, count + 2)
  assert.equal(git(root, ["show", "HEAD:notes/b.md"]), "b")
})

// Pushes to the default branch as another session would: `change` edits the main checkout.
async function push(root, change) {
  await change((name, text) => fs.mkdir(path.dirname(path.join(root, name)), { recursive: true }).then(() => fs.writeFile(path.join(root, name), text)))
  git(root, ["add", "-A"])
  git(root, ["commit", "-qm", "Another session"])
  git(root, ["push", "-q", "origin", "main"])
}

// Runs the commands an answer gives, as its reader would.
const follow = (step) => {
  const commands = [...step.matchAll(/run (git .+?)(?: and then (git .+?))?(?:, make |, then |, and )/gu)].flatMap((found) => found.slice(1).filter(Boolean))
  assert.ok(commands.length > 0, step)
  for (const command of commands) {
    const ran = spawnSync("sh", ["-c", command], { encoding: "utf8" })
    assert.equal(ran.status, 0, `${command}: ${ran.stderr}`)
  }
}

const refused = (answer, name) => {
  assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
  assert.match(answer.commit.reason, /nothing was published/u)
  assert.ok(answer.commit.reason.includes(name), answer.commit.reason)
  assertRoute(answer.commit.route_around)
  return answer.commit.route_around.steps[1].step
}

const pushedChanges = [
  { what: "an edit", paths: ["notes/a.md"], mine: ({ write }) => write("notes/a.md", "mine\n"), again: ({ write }) => write("notes/a.md", "theirs\nmine\n"), after: "theirs\nmine" },
  { what: "a folder", paths: ["notes"], mine: ({ write }) => write("notes/a.md", "mine\n"), again: ({ write }) => write("notes/a.md", "theirs\nmine\n"), after: "theirs\nmine" },
  { what: "a deletion", paths: ["notes/a.md"], mine: ({ at }) => fs.rm(at("notes/a.md")), again: ({ at }) => fs.rm(at("notes/a.md")), after: null },
  { what: "the old side of a move", paths: ["notes/a.md", "notes/b.md"], mine: ({ at }) => fs.rename(at("notes/a.md"), at("notes/b.md")), again: ({ at }) => fs.rename(at("notes/a.md"), at("notes/b.md")), after: null, moved: "theirs" },
]
for (const during of [false, true]) for (const { what, paths, mine, again, after, moved } of pushedChanges) {
  test(`${what} saved from a worktree keeps what another session pushed ${during ? "during" : "before"} the save, and the steps finish it`, { skip: process.platform === "win32" && "the steps are run with sh" }, async () => {
    const fixture = await remoteFixture({ "notes/a.md": "a\n", "other.md": "other\n" })
    const { root, worktree, write, show, published, save } = fixture
    // A branch with its own commit, and other work staged: the steps have to finish there too.
    await write("lane.md", "lane\n")
    git(worktree, ["add", "lane.md"])
    git(worktree, ["commit", "-qm", "Lane"])
    await write("other.md", "staged\n")
    git(worktree, ["add", "other.md"])
    const theirs = () => {
      writeFileSync(path.join(root, "notes/a.md"), "theirs\n")
      git(root, ["commit", "-qam", "Another session"])
      git(root, ["push", "-q", "origin", "main"])
    }
    let pending = during
    const spawnGit = (command, args, options) => {
      if (pending && args.includes("push")) {
        pending = false
        theirs()
      }
      return spawnSync(command, args, options)
    }
    if (!during) theirs()
    await mine(fixture)
    const step = refused(await save(paths, { spawnGit }), "notes/a.md")
    assert.equal(pending, false)
    assert.equal(show("notes/a.md"), "theirs")
    follow(step)
    assert.equal(await fs.readFile(fixture.at("notes/a.md"), "utf8"), "theirs\n")
    await again(fixture)
    const answer = await save(paths)
    assert.equal(answer.status, "committed", JSON.stringify(answer))
    if (after === null) assert.ok(!published().includes("notes/a.md"))
    else assert.equal(show("notes/a.md"), after)
    if (moved) assert.equal(show("notes/b.md"), moved)
    assert.equal(show("other.md"), "other")
  })
}

test("a save with `files` and the new side of a move keep what another session pushed there", async () => {
  const { root, deskRoot, at, show, save } = await remoteFixture({ "my note.md": "a\n", "b.md": "b\n" })
  await push(root, async (write) => { await write("my note.md", "theirs\n"); await write("new.md", "theirs\n") })
  const written = await desk_save({ deskRoot, input: { files: [{ path: "my note.md", content: "mine\n" }], message: "Save" }, schedulePush() {} })
  refused(written, "my note.md")
  const [{ argv }] = written.commit.route_around.steps
  assert.match(spawnSync(argv[0], argv.slice(1), { encoding: "utf8" }).stdout, /-theirs\n\+mine/u)
  await fs.rename(at("b.md"), at("new.md"))
  refused(await save(["b.md", "new.md"]), "new.md")
  assert.deepEqual([show("my note.md"), show("new.md"), show("b.md")], ["theirs", "theirs", "b"])
})

test("an edit to a file another session removed doesn't bring it back unasked", { skip: process.platform === "win32" && "the steps are run with sh" }, async () => {
  const { root, write, published, show, save } = await remoteFixture({ "a.md": "a\n", "b.md": "b\n" })
  await push(root, () => fs.rm(path.join(root, "a.md")))
  await write("a.md", "mine\n")
  follow(refused(await save(["a.md"]), "a.md"))
  assert.deepEqual(published(), ["b.md"])
  await write("a.md", "wanted after all\n")
  assert.equal((await save(["a.md"])).status, "committed")
  assert.equal(show("a.md"), "wanted after all")
})

test("a file this branch committed, or Desk published from here, is saved when nobody else pushed to it", async () => {
  const { root, worktree, write, show, save } = await remoteFixture({ "a.md": "a\n", "b.md": "b\n" })
  await write("a.md", "one\n")
  git(worktree, ["commit", "-qam", "One"])
  await push(root, (theirs) => theirs("b.md", "theirs\n"))
  await write("a.md", "two\n")
  assert.equal((await save(["a.md"])).status, "committed")
  // The branch's own commit reaches the default branch another way, as a merged pull request does, and the branch goes on.
  await write("a.md", "three\n")
  git(worktree, ["commit", "-qam", "Three"])
  git(root, ["pull", "-q", "origin", "main"])
  await push(root, (theirs) => theirs("a.md", "three\n"))
  await write("a.md", "four\n")
  git(worktree, ["commit", "-qam", "Four"])
  await write("a.md", "five\n")
  const answer = await save(["a.md"])
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  await write("a.md", "six\n")
  assert.equal((await save(["a.md"])).status, "committed")
  assert.deepEqual([show("a.md"), show("b.md")], ["six", "theirs"])
})

// A worktree branch with a commit of its own can't fast-forward to what Desk publishes from it.
async function diverged(files) {
  const fixture = await remoteFixture(files)
  await fixture.write("lane.md", "lane\n")
  git(fixture.worktree, ["add", "lane.md"])
  git(fixture.worktree, ["commit", "-qm", "Lane"])
  return { ...fixture, pushLatest: (change) => { git(fixture.root, ["pull", "-q", "origin", "main"]); return push(fixture.root, change) } }
}
const posix = { skip: process.platform === "win32" && "the steps are run with sh" }

test("a push that undoes, removes or puts back an older version of what was saved here stands", posix, async () => {
  const { root, write, show, published, save, pushLatest } = await diverged({ "a.md": "a\n", "b.md": "b\n" })
  for (const text of ["one\n", "two\n"]) {
    await write("a.md", text)
    assert.equal((await save(["a.md"])).status, "committed")
  }
  await write("n.md", "new\n")
  assert.equal((await save(["n.md"])).status, "committed")
  for (const [name, back] of [["a.md", "a\n"], ["n.md", null], ["a.md", "one\n"]]) {
    await pushLatest((theirs) => back === null ? fs.rm(path.join(root, name)) : theirs(name, back))
    await write(name, "more\n")
    const step = refused(await save([name]), name)
    if (back === null) assert.ok(!published().includes(name))
    else assert.equal(show(name), back.trim())
    follow(step)
    await write(name, "two\n")
    const answer = await save([name])
    assert.equal(answer.status, "committed", JSON.stringify(answer))
    assert.equal(show(name), "two")
  }
})

test("a version this branch merged past doesn't hide a push that puts it back", async () => {
  const { root, worktree, write, show, save, pushLatest } = await diverged({ "a.md": "a\n" })
  for (const text of ["one\n", "two\n"]) {
    await write("a.md", text)
    git(worktree, ["commit", "-qam", text.trim()])
  }
  await pushLatest((theirs) => theirs("a.md", "two\n"))
  git(worktree, ["fetch", "-q", "origin"])
  git(worktree, ["merge", "-q", "--no-edit", "origin/main"])
  await push(root, (theirs) => theirs("a.md", "one\n"))
  await write("a.md", "two\nmore\n")
  refused(await save(["a.md"]), "a.md")
  assert.equal(show("a.md"), "one")
})

test("another branch in the same worktree doesn't publish over what the first one saved", posix, async () => {
  const { worktree, write, show, save } = await diverged({ "a.md": "a\n" })
  await write("a.md", "a\nfirst\n")
  assert.equal((await save(["a.md"])).status, "committed")
  git(worktree, ["switch", "-qc", "second", "HEAD~2"])
  await write("a.md", "a\nsecond\n")
  follow(refused(await save(["a.md"]), "a.md"))
  assert.equal(show("a.md"), "a\nfirst")
  await write("a.md", "a\nfirst\nsecond\n")
  assert.equal((await save(["a.md"])).status, "committed")
  assert.equal(show("a.md"), "a\nfirst\nsecond")
})

test("a version taken in as told stays taken in through a failed save, git add, git rm, git mv and a refusal for another file", posix, async () => {
  const { root, worktree, at, write, show, published, save, pushLatest } = await diverged({ "a.md": "a\n", "b.md": "b\n", "c.md": "c\n", "d.md": "d\n" })
  await push(root, async (theirs) => { for (const name of ["a.md", "b.md", "c.md", "d.md"]) await theirs(name, "theirs\n") })
  for (const name of ["a.md", "b.md"]) await write(name, "mine\n")
  follow(refused(await save(["a.md", "b.md"]), "a.md, b.md"))
  for (const name of ["a.md", "b.md"]) await write(name, "theirs\nmine\n")
  git(worktree, ["add", "a.md"])
  const offline = (command, args, options) => args.includes("fetch") ? { status: 1, stdout: "", stderr: "offline" } : spawnSync(command, args, options)
  assert.equal((await save(["a.md", "b.md"], { spawnGit: offline })).status, "commit_failed")
  await write("c.md", "mine\n")
  follow(refused(await save(["a.md", "b.md", "c.md"]), "c.md"))
  git(worktree, ["mv", "c.md", "moved.md"])
  await write("d.md", "mine\n")
  follow(refused(await save(["d.md"]), "d.md"))
  git(worktree, ["rm", "-q", "d.md"])
  await pushLatest((theirs) => theirs("b.md", "newer\n"))
  const names = ["a.md", "b.md", "c.md", "moved.md", "d.md"]
  follow(refused(await save(names), "b.md"))
  assert.equal(await fs.readFile(at("a.md"), "utf8"), "theirs\nmine\n")
  await write("b.md", "newer\nmine\n")
  const answer = await save(names)
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.deepEqual(published(), ["a.md", "b.md", "moved.md"])
  assert.deepEqual([show("a.md"), show("b.md"), show("moved.md")], ["theirs\nmine", "newer\nmine", "theirs"])
})

for (const conflict of [false, true]) test(`a version this branch made by merging ${conflict ? "with a resolved conflict" : "cleanly"} is its own once it reaches the default branch`, async () => {
  const lines = (first, last) => `${first}\n2\n3\n4\n5\n6\n7\n8\n${last}\n`
  const { root, worktree, write, show, save, pushLatest } = await diverged({ "a.md": lines("1", "9") })
  await write("a.md", lines("mine", "9"))
  git(worktree, ["commit", "-qam", "Mine"])
  await push(root, (theirs) => theirs("a.md", conflict ? lines("theirs", "9") : lines("1", "theirs")))
  git(worktree, ["fetch", "-q", "origin"])
  const merged = conflict ? lines("both", "9") : lines("mine", "theirs")
  if (conflict) {
    assert.notEqual(spawnSync("git", ["-C", worktree, "merge", "-q", "origin/main"]).status, 0)
    await write("a.md", merged)
    git(worktree, ["commit", "-qam", "Resolve"])
  } else git(worktree, ["merge", "-q", "--no-edit", "origin/main"])
  await push(root, (theirs) => theirs("a.md", merged))
  await write("a.md", `${merged}next\n`)
  git(worktree, ["commit", "-qam", "Next"])
  await write("a.md", `${merged}next\nsaved\n`)
  const answer = await save(["a.md"])
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  await pushLatest((theirs) => theirs("a.md", "theirs\n"))
  await write("a.md", "mine again\n")
  refused(await save(["a.md"]), "a.md")
  assert.equal(show("a.md"), "theirs")
})

test("a version that a merge of the default branch left alone is still this branch's own when it arrives later", async () => {
  const { root, worktree, write, show, save } = await diverged({ "a.md": "a\n", "b.md": "b\n" })
  await write("a.md", "mine\n")
  git(worktree, ["commit", "-qam", "Mine"])
  await push(root, (theirs) => theirs("b.md", "theirs\n"))
  git(worktree, ["fetch", "-q", "origin"])
  git(worktree, ["merge", "-q", "--no-edit", "origin/main"])
  await push(root, (theirs) => theirs("a.md", "mine\n"))
  await write("a.md", "mine\nnext\n")
  git(worktree, ["commit", "-qam", "Next"])
  await write("a.md", "mine\nnext\nsaved\n")
  const answer = await save(["a.md"])
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.equal(show("a.md"), "mine\nnext\nsaved")
})

test("a save is published again after its commit on this branch failed", async () => {
  const { root, write, show, save } = await diverged({ "a.md": "a\n" })
  const hook = path.join(root, ".git", "hooks", "pre-commit")
  await fs.mkdir(path.dirname(hook), { recursive: true })
  await fs.writeFile(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 })
  for (const text of ["one", "two"]) {
    await write("a.md", `${text}\n`)
    const answer = await save(["a.md"])
    assert.equal(show("a.md"), text, JSON.stringify(answer))
    assert.match(JSON.stringify(answer), /local_commit/u)
  }
})

for (const had of [false, true]) test(`a branch that shares no history with the default branch ${had ? "publishes over a version it had itself" : "doesn't publish over its files"}`, async () => {
  const { worktree, write, show, save } = await remoteFixture({ "a.md": "a\n" })
  git(worktree, ["switch", "-q", "--orphan", "apart"])
  for (const text of had ? ["a\n", "first\n"] : ["first\n"]) {
    await write("a.md", text)
    git(worktree, ["add", "a.md"])
    git(worktree, ["commit", "-qm", "Apart"])
  }
  await write("a.md", "mine\n")
  const answer = await save(["a.md"])
  if (!had) refused(answer, "a.md")
  assert.equal(show("a.md"), had ? "mine" : "a", JSON.stringify(answer))
})

for (const tracked of [false, true]) for (const { what, theirs, mine, other } of [
  { what: "a file here and a folder there", theirs: "spot/x.md", mine: "spot", other: "mine" },
  { what: "a folder here and a file there", theirs: "spot", mine: "spot/y.md", other: "mine/y.md" },
]) test(`one name for ${what} keeps the pushed one, and the steps finish the save${tracked ? " of a file Git already had" : ""}`, posix, async () => {
  const { root, at, write, published, show, save } = await remoteFixture({ "a.md": "a\n", ...(tracked ? { [mine]: "1\n2\n3\n4\n" } : {}) })
  await push(root, async (write) => { await removeTree(path.join(root, "spot")); await write(theirs, "theirs\n") })
  await fs.mkdir(path.dirname(at(mine)), { recursive: true })
  await write(mine, "1\n2\n3\nmine\n")
  const step = refused(await save([mine]), "spot")
  assert.deepEqual(published(), ["a.md", theirs])
  await fs.rename(at("spot"), at("mine"))
  follow(step)
  const answer = await save([other])
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.deepEqual(published(), ["a.md", other, theirs].sort())
  assert.equal(show(other), "1\n2\n3\nmine")
})

test("deleting or moving a file that another session made a folder keeps the folder", posix, async () => {
  const { root, at, published, show, save } = await remoteFixture({ "a.md": "a\n", spot: "1\n2\n3\n" })
  await push(root, async (write) => { await fs.rm(path.join(root, "spot")); await write("spot/x.md", "theirs\n") })
  await fs.rename(at("spot"), at("new.md"))
  const step = refused(await save(["spot", "new.md"]), "spot/x.md")
  assert.match(step, /leave spot out of `paths`/u)
  assert.deepEqual(published(), ["a.md", "spot/x.md"])
  follow(step)
  const answer = await save(["new.md"])
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.deepEqual(published(), ["a.md", "new.md", "spot/x.md"])
  assert.equal(show("new.md"), "1\n2\n3")
})

for (const verb of ["merge-base", "--raw", "ls-tree"]) test(`a save that can't compare with the default branch (${verb}) publishes nothing and says so`, async () => {
  const { root, worktree, write, show, save } = await remoteFixture({ "a.md": "a\n" })
  await push(root, (theirs) => theirs("a.md", "theirs\n"))
  await write("a.md", "mine\n")
  const also = { "--raw": "log", "ls-tree": git(worktree, ["rev-parse", "HEAD"]) }[verb] ?? verb
  const spawnGit = (command, args, options) => args.includes(verb) && args.includes(also) ? { status: null, stdout: "", stderr: "" } : spawnSync(command, args, options)
  const answer = await save(["a.md"], { spawnGit })
  assert.match(answer.commit.reason, /gave no history of these files/u)
  assert.equal(show("a.md"), "theirs")
})

for (const how of ["merge commit", "squash", "push"]) test(`a branch goes on after its work reached the default branch by ${how}, and a later push still stands`, async () => {
  const { root, worktree, write, show, save, pushLatest } = await diverged({ "a.md": "a\n", "b.md": "b\n" })
  await write("a.md", "one\n")
  git(worktree, ["commit", "-qam", "One"])
  if (how === "push") git(worktree, ["push", "-q", "origin", "HEAD:main"])
  else {
    await push(root, (theirs) => theirs("b.md", "theirs\n"))
    git(root, how === "squash" ? ["merge", "-q", "--squash", "save-lane"] : ["merge", "-q", "--no-ff", "--no-edit", "save-lane"])
    if (how === "squash") git(root, ["commit", "-qm", "Squashed"])
    git(root, ["push", "-q", "origin", "main"])
  }
  await write("a.md", "two\n")
  git(worktree, ["commit", "-qam", "Two"])
  for (const text of ["three", "four"]) {
    await write("a.md", `${text}\n`)
    const answer = await save(["a.md"])
    assert.equal(answer.status, "committed", JSON.stringify(answer))
    assert.equal(show("a.md"), text)
  }
  await pushLatest((theirs) => theirs("a.md", "theirs\n"))
  await write("a.md", "five\n")
  refused(await save(["a.md"]), "a.md")
  assert.equal(show("a.md"), "theirs")
})

for (const touched of [false, true]) test(`a merged pull request older than the branch ${touched ? "stops a save of a file its merge changed" : "doesn't stop a save of a file it never touched"}`, async () => {
  const { root, worktree, write, show, save } = await diverged({ "a.md": "a\n", "b.md": "b\n" })
  git(root, ["branch", "older"])
  await push(root, (theirs) => theirs("a.md", "changed\n"))
  git(worktree, ["fetch", "-q", "origin"])
  git(worktree, ["merge", "-q", "--no-edit", "origin/main"])
  await write("a.md", "changed\nmine\n")
  git(worktree, ["commit", "-qam", "Mine"])
  git(root, ["switch", "-q", "older"])
  await fs.writeFile(path.join(root, "b.md"), "theirs\n")
  git(root, ["commit", "-qam", "Older work"])
  git(root, ["switch", "-q", "main"])
  git(root, ["merge", "-q", "--no-ff", "--no-commit", "older"])
  if (touched) await fs.writeFile(path.join(root, "a.md"), "changed in the merge\n")
  git(root, ["commit", "-qam", "Merge older work"])
  git(root, ["push", "-q", "origin", "main"])
  await write("a.md", "changed\nmine\nmore\n")
  const answer = await save(["a.md"])
  if (touched) refused(answer, "a.md")
  else assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.deepEqual([show("a.md"), show("b.md")], [touched ? "changed in the merge" : "changed\nmine\nmore", "theirs"])
})

test("a branch goes back to its own earlier version, and brings back a file it deleted", async () => {
  const { worktree, at, write, show, save } = await diverged({ "a.md": "a\n", "b.md": "b\n" })
  for (const text of ["one\n", "two\n"]) {
    await write("a.md", text)
    assert.equal((await save(["a.md"])).status, "committed")
  }
  git(worktree, ["revert", "--no-edit", "HEAD"])
  await write("a.md", "one\nmore\n")
  await fs.rm(at("b.md"))
  assert.equal((await save(["b.md"])).status, "committed")
  await write("b.md", "b\n")
  const answer = await save(["a.md", "b.md"])
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.deepEqual([show("a.md"), show("b.md")], ["one\nmore", "b"])
})

test("a push that was undone before this branch ever had it doesn't stop a save", async () => {
  const { root, worktree, write, show, save } = await diverged({ "a.md": "a\n" })
  await write("a.md", "a\nmine\n")
  git(worktree, ["commit", "-qam", "Mine"])
  await push(root, (theirs) => theirs("a.md", "oops\n"))
  await push(root, (theirs) => theirs("a.md", "a\n"))
  await write("a.md", "a\nmine\nmore\n")
  const answer = await save(["a.md"])
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.equal(show("a.md"), "a\nmine\nmore")
})

const refusingHook = async (root) => {
  const hook = path.join(root, ".git", "hooks", "pre-commit")
  await fs.mkdir(path.dirname(hook), { recursive: true })
  await fs.writeFile(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 })
  return hook
}

test("a push that undoes a save stands even when the save's commit on this branch failed", posix, async () => {
  const { root, write, published, show, save, pushLatest } = await diverged({ "a.md": "a\n" })
  const hook = await refusingHook(root)
  await write("a.md", "secret\n")
  await write("n.md", "secret\n")
  assert.match(JSON.stringify(await save(["a.md", "n.md"])), /local_commit/u)
  await fs.rm(hook)
  await pushLatest(async (theirs) => { await theirs("a.md", "a\n"); await fs.rm(path.join(root, "n.md")) })
  for (const name of ["a.md", "n.md"]) await write(name, "secret\nmore\n")
  const step = refused(await save(["a.md", "n.md"]), "a.md, n.md")
  assert.equal(show("a.md"), "a")
  assert.deepEqual(published(), ["a.md"])
  follow(step)
  await write("a.md", "a\nmore\n")
  await write("n.md", "more\n")
  const answer = await save(["a.md", "n.md"])
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.deepEqual([show("a.md"), show("n.md")], ["a\nmore", "more"])
})

test("a save goes through after its commit on this branch failed and one save never reached the remote", async () => {
  const { root, write, show, save } = await diverged({ "a.md": "a\n" })
  await refusingHook(root)
  await write("a.md", "one\n")
  await save(["a.md"])
  await write("a.md", "two\n")
  const offline = (command, args, options) => args.includes("fetch") ? { status: 1, stdout: "", stderr: "offline" } : spawnSync(command, args, options)
  assert.equal((await save(["a.md"], { spawnGit: offline })).status, "commit_failed")
  const answer = await save(["a.md"])
  assert.equal(show("a.md"), "two", JSON.stringify(answer))
})

test("a save still says it is published when this worktree's record of it can't be written", async () => {
  const { worktree, write, show, save } = await diverged({ "a.md": "a\n" })
  await fs.writeFile(path.join(git(worktree, ["rev-parse", "--absolute-git-dir"]), "desk-published"), "in the way\n")
  await write("a.md", "one\n")
  assert.equal((await save(["a.md"])).status, "committed")
  assert.equal(show("a.md"), "one")
})

test("a save during a merge of the default branch publishes the resolution, and a push after that merge still stands", posix, async () => {
  const { worktree, write, show, save, pushLatest } = await diverged({ "a.md": "a\n" })
  await write("a.md", "mine\n")
  git(worktree, ["commit", "-qam", "Mine"])
  await pushLatest((theirs) => theirs("a.md", "theirs\n"))
  git(worktree, ["fetch", "-q", "origin"])
  assert.notEqual(spawnSync("git", ["-C", worktree, "merge", "-q", "origin/main"]).status, 0)
  await write("a.md", "theirs\nmine\n")
  git(worktree, ["add", "a.md"])
  const answer = await save(["a.md"])
  assert.equal(show("a.md"), "theirs\nmine", JSON.stringify(answer))
  await pushLatest((theirs) => theirs("a.md", "newer\n"))
  await write("a.md", "theirs\nmine\nmore\n")
  git(worktree, ["add", "a.md"])
  const step = refused(await save(["a.md"]), "a.md")
  assert.match(step, /A merge is under way here/u)
  assert.equal(show("a.md"), "newer")
  follow(step)
  await write("a.md", "newer\nmine\n")
  assert.equal((await save(["a.md"])).status, "committed")
  assert.equal(show("a.md"), "newer\nmine")
})

for (const how of ["cherry-pick", "merge"]) test(`a save during a ${how} of another branch keeps a push the branch never took in, and says how to finish both`, posix, async () => {
  const { root, worktree, write, show, save } = await diverged({ "a.md": "a\n" })
  git(worktree, ["switch", "-qc", "side"])
  await write("a.md", "side\n")
  git(worktree, ["commit", "-qam", "Side"])
  git(worktree, ["switch", "-q", "save-lane"])
  await write("a.md", "mine\n")
  git(worktree, ["commit", "-qam", "Mine"])
  await push(root, (theirs) => theirs("a.md", "theirs\n"))
  assert.notEqual(spawnSync("git", ["-C", worktree, how, "side"]).status, 0)
  await write("a.md", "side\nmine\n")
  git(worktree, ["add", "a.md"])
  const step = refused(await save(["a.md"]), "a.md")
  assert.ok(step.includes(`A ${how} is under way here`), step)
  follow(step)
  await write("a.md", "theirs\nside\nmine\n")
  assert.equal((await save(["a.md"])).status, "committed")
  assert.equal(show("a.md"), "theirs\nside\nmine")
})

test("a save goes through after its commit was amended, and a push after it still stands", async () => {
  const { worktree, write, show, save, pushLatest } = await diverged({ "a.md": "a\n" })
  await write("a.md", "one\n")
  assert.equal((await save(["a.md"])).status, "committed")
  await write("a.md", "one, better\n")
  git(worktree, ["commit", "-qa", "--amend", "-m", "Amended"])
  await write("a.md", "one, better\nmore\n")
  const answer = await save(["a.md"])
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.equal(show("a.md"), "one, better\nmore")
  await pushLatest((theirs) => theirs("a.md", "one\n"))
  await write("a.md", "last\n")
  git(worktree, ["commit", "-qa", "--amend", "-m", "Amended again"])
  await write("a.md", "last\nmore\n")
  refused(await save(["a.md"]), "a.md")
  assert.equal(show("a.md"), "one")
})

test("a branch reset to before its published save doesn't publish over it", async () => {
  const { worktree, write, show, save } = await diverged({ "a.md": "a\n" })
  await write("a.md", "a\nsaved\n")
  assert.equal((await save(["a.md"])).status, "committed")
  git(worktree, ["reset", "-q", "--hard", "HEAD~1"])
  await write("a.md", "a\nother\n")
  refused(await save(["a.md"]), "a.md")
  assert.equal(show("a.md"), "a\nsaved")
})

test("a branch can go back to an earlier pushed version once it took in the newest, and a later push still stands", posix, async () => {
  const { root, write, show, save, pushLatest } = await diverged({ "a.md": "a\n" })
  for (const text of ["t1\n", "t2\n"]) {
    await push(root, (theirs) => theirs("a.md", text))
    await write("a.md", "mine\n")
    follow(refused(await save(["a.md"]), "a.md"))
  }
  await write("a.md", "t1\n")
  const answer = await save(["a.md"])
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.equal(show("a.md"), "t1")
  await pushLatest((theirs) => theirs("a.md", "t2\n"))
  await write("a.md", "t1\nmore\n")
  refused(await save(["a.md"]), "a.md")
  assert.equal(show("a.md"), "t2")
})

test("a push that undoes a save stands after another clone merged it by pulling", async () => {
  const { root, write, show, save, pushLatest } = await diverged({ "a.md": "a\n", "b.md": "b\n" })
  await write("a.md", "one\n")
  assert.equal((await save(["a.md"])).status, "committed")
  git(root, ["branch", "clone"])
  await pushLatest((theirs) => theirs("a.md", "a\n"))
  git(root, ["switch", "-q", "clone"])
  await fs.writeFile(path.join(root, "b.md"), "clone\n")
  git(root, ["commit", "-qam", "Clone"])
  git(root, ["merge", "-q", "--no-edit", "main"])
  git(root, ["push", "-q", "origin", "clone:main"])
  await write("a.md", "one\nmore\n")
  refused(await save(["a.md"]), "a.md")
  assert.deepEqual([show("a.md"), show("b.md")], ["a", "clone"])
})

for (const back of [false, true]) test(`a push that puts the original back ${back ? "doesn't stop a branch that went back too" : "stands after the branch reverted its save and reverted that"}`, async () => {
  const { worktree, write, show, save, pushLatest } = await diverged({ "a.md": "a\n" })
  await write("a.md", "one\n")
  assert.equal((await save(["a.md"])).status, "committed")
  git(worktree, ["revert", "--no-edit", "HEAD"])
  if (!back) git(worktree, ["revert", "--no-edit", "HEAD"])
  await pushLatest((theirs) => theirs("a.md", "a\n"))
  await write("a.md", "more\n")
  const answer = await save(["a.md"])
  if (back) assert.equal(answer.status, "committed", JSON.stringify(answer))
  else refused(answer, "a.md")
  assert.equal(show("a.md"), back ? "more" : "a")
})

test("a save goes through once the branch has merged what was pushed after its own published save", async () => {
  const { root, worktree, write, show, save } = await remoteFixture({ "a.md": "a\n" })
  await write("lane.md", "lane\n")
  git(worktree, ["add", "lane.md"])
  git(worktree, ["commit", "-qm", "Lane"])
  await write("a.md", "mine\n")
  assert.equal((await save(["a.md"])).status, "committed")
  git(root, ["pull", "-q", "origin", "main"])
  await push(root, (theirs) => theirs("a.md", "theirs\n"))
  git(worktree, ["fetch", "-q", "origin"])
  git(worktree, ["merge", "-q", "-X", "theirs", "-m", "Merge", "origin/main"])
  await write("a.md", "theirs\nmine\n")
  assert.equal((await save(["a.md"])).status, "committed")
  assert.equal(show("a.md"), "theirs\nmine")
})

// Publishes, and then cuts off the answer to the push and the look at the remote that follows it.
const cutOffAnswer = (lands) => {
  let sent = false
  return (command, args, options) => {
    if (sent && args.includes("fetch")) return { status: null, stdout: "", stderr: "" }
    if (!args.includes("push")) return spawnSync(command, args, options)
    sent = true
    if (lands) assert.equal(spawnSync(command, args, options).status, 0)
    return { status: null, stdout: "", stderr: "" }
  }
}

for (const answered of [true, false]) test(`a save${answered ? "" : " without an answer"} during a merge that is then aborted doesn't hide the push that merge had brought in`, posix, async () => {
  const { worktree, write, show, save, pushLatest } = await diverged({ "a.md": "a\n" })
  await write("a.md", "mine\n")
  git(worktree, ["commit", "-qam", "Mine"])
  await pushLatest((theirs) => theirs("a.md", "theirs\n"))
  git(worktree, ["fetch", "-q", "origin"])
  assert.notEqual(spawnSync("git", ["-C", worktree, "merge", "-q", "origin/main"]).status, 0)
  await write("a.md", "theirs\nmine\n")
  git(worktree, ["add", "a.md"])
  await save(["a.md"], answered ? {} : { spawnGit: cutOffAnswer(true) })
  assert.equal(show("a.md"), "theirs\nmine")
  git(worktree, ["merge", "--abort"])
  await write("a.md", "mine\nmore\n")
  follow(refused(await save(["a.md"]), "a.md"))
  assert.equal(show("a.md"), "theirs\nmine")
  await write("a.md", "theirs\nmine\nmore\n")
  assert.equal((await save(["a.md"])).status, "committed")
  assert.equal(show("a.md"), "theirs\nmine\nmore")
})

for (const undone of [false, true]) test(`work of this branch that landed as squashed pull requests ${undone ? "stays undone once somebody undid the last one" : "doesn't stop its next save"}`, async () => {
  const { root, worktree, write, show, save } = await diverged({ "a.md": "a\n" })
  for (const text of ["one\n", "two\n"]) {
    await write("a.md", text)
    git(worktree, ["commit", "-qam", text.trim()])
    await push(root, (theirs) => theirs("a.md", text))
  }
  if (undone) await push(root, (theirs) => theirs("a.md", "one\n"))
  await write("a.md", "two\nmore\n")
  const answer = await save(["a.md"])
  if (undone) {
    refused(answer, "a.md")
    // Saving again without taking the newer version in changes nothing.
    refused(await save(["a.md"]), "a.md")
  } else assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.equal(show("a.md"), undone ? "one" : "two\nmore")
})

test("a push that undoes a save stands when the branch is checked out in a new worktree", async () => {
  const { root, worktree, at, write, show, save, pushLatest } = await diverged({ "a.md": "a\n" })
  await write("a.md", "one\n")
  assert.equal((await save(["a.md"])).status, "committed")
  await pushLatest((theirs) => theirs("a.md", "a\n"))
  git(root, ["worktree", "remove", "--force", worktree])
  git(root, ["worktree", "add", "-q", worktree, "save-lane"])
  await fs.writeFile(at("a.md"), "one\nmore\n")
  refused(await save(["a.md"]), "a.md")
  assert.equal(show("a.md"), "a")
})

for (const undone of [false, true]) test(`a deletion of this branch that landed as a squashed pull request ${undone ? "stays undone once somebody put the file back" : "doesn't stop a new file of that name"}`, async () => {
  const { root, worktree, write, show, save } = await diverged({ "a.md": "a\n" })
  git(worktree, ["rm", "-q", "a.md"])
  git(worktree, ["commit", "-qm", "Remove"])
  await push(root, () => fs.rm(path.join(root, "a.md")))
  if (undone) await push(root, (theirs) => theirs("a.md", "a\n"))
  await write("a.md", "new\n")
  const answer = await save(["a.md"])
  if (undone) refused(answer, "a.md")
  else assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.equal(show("a.md"), undone ? "a" : "new")
})

for (const then of ["", "somebody changes it", "somebody undoes it"]) test(`an earlier commit's pull request that lands after this branch merged main${then === "" ? " doesn't stop a save" : ` doesn't hide that ${then}`}`, async () => {
  const { root, worktree, write, show, save } = await diverged({ "a.md": "a\n", "b.md": "b\n" })
  for (const text of ["one\n", "two\n"]) {
    await write("a.md", text)
    git(worktree, ["commit", "-qam", text.trim()])
  }
  await push(root, (theirs) => theirs("b.md", "theirs\n"))
  git(worktree, ["fetch", "-q", "origin"])
  git(worktree, ["merge", "-q", "--no-edit", "origin/main"])
  await push(root, (theirs) => theirs("a.md", "one\n"))
  const last = { "": "", "somebody changes it": "one\ntheirs\n", "somebody undoes it": "a\n" }[then]
  if (last) await push(root, (theirs) => theirs("a.md", last))
  await write("a.md", "two\nmore\n")
  const answer = await save(["a.md"])
  if (last) refused(answer, "a.md")
  else assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.equal(show("a.md"), last ? last.trim() : "two\nmore")
})

for (const then of ["", "a push that changes it", "a push that undoes it"]) test(`a save that landed without an answer ${then === "" ? "doesn't stop the next ones" : `doesn't hide ${then}`}`, async () => {
  const { write, show, save, pushLatest } = await diverged({ "a.md": "a\n" })
  await write("a.md", "one\n")
  assert.notEqual((await save(["a.md"], { spawnGit: cutOffAnswer(true) })).status, "committed")
  assert.equal(show("a.md"), "one")
  const last = { "": "", "a push that changes it": "one\ntheirs\n", "a push that undoes it": "a\n" }[then]
  if (last) await pushLatest((theirs) => theirs("a.md", last))
  await write("a.md", "two\n")
  if (last) refused(await save(["a.md"]), "a.md")
  else {
    // This one doesn't land, and the one before it still counts.
    assert.notEqual((await save(["a.md"], { spawnGit: cutOffAnswer(false) })).status, "committed")
    await write("a.md", "three\n")
    const answer = await save(["a.md"])
    assert.equal(answer.status, "committed", JSON.stringify(answer))
  }
  assert.equal(show("a.md"), last ? last.trim() : "three")
})

for (const restored of [false, true]) test(`a change this branch landed and then reverted ${restored ? "stays once somebody restored it" : "doesn't stop its next save"}`, async () => {
  const { root, worktree, write, show, save } = await diverged({ "a.md": "a\n" })
  for (const text of ["a\nfeature\n", "a\n"]) {
    await write("a.md", text)
    git(worktree, ["commit", "-qam", "Mine"])
    await push(root, (theirs) => theirs("a.md", text))
  }
  if (restored) await push(root, (theirs) => theirs("a.md", "a\nfeature\n"))
  await write("a.md", "a\nmore\n")
  const answer = await save(["a.md"])
  if (restored) refused(answer, "a.md")
  else assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.equal(show("a.md"), restored ? "a\nfeature" : "a\nmore")
})

for (const how of ["the steps of a refused save", "a merge"]) for (const then of ["is reset to before it", "is reset to before it and goes on", "amends its save"]) test(`what this branch took in by ${how} stands when the branch ${then}`, posix, async () => {
  const { worktree, write, show, save, pushLatest } = await diverged({ "a.md": "a\n" })
  await write("a.md", "mine\n")
  git(worktree, ["commit", "-qam", "Mine"])
  const mine = git(worktree, ["rev-parse", "HEAD"])
  await pushLatest((theirs) => theirs("a.md", "theirs\n"))
  if (how === "a merge") {
    git(worktree, ["fetch", "-q", "origin"])
    git(worktree, ["merge", "-q", "-X", "theirs", "-m", "Merge", "origin/main"])
  } else {
    await write("a.md", "mine\nmore\n")
    follow(refused(await save(["a.md"]), "a.md"))
  }
  await write("a.md", "theirs\nmine\n")
  assert.equal((await save(["a.md"])).status, "committed")
  const amended = then === "amends its save"
  if (amended) {
    await write("a.md", "theirs\nmine\namended\n")
    git(worktree, ["commit", "-qa", "--amend", "-m", "Amended"])
  } else git(worktree, ["reset", "-q", "--hard", mine])
  if (then.endsWith("goes on")) {
    await write("a.md", "mine\nagain\n")
    git(worktree, ["commit", "-qam", "Again"])
  }
  const next = amended ? "theirs\nmine\namended\nmore\n" : "mine\nmore\n"
  await write("a.md", next)
  const answer = await save(["a.md"])
  if (amended) assert.equal(answer.status, "committed", JSON.stringify(answer))
  else refused(answer, "a.md")
  assert.equal(show("a.md"), amended ? next.trim() : "theirs\nmine")
})

// Starts the branch again from the newest default branch. The function it gives then pushes the merge that a clone which was behind makes when it pulls: that changes only b.md.
async function pullerBehind({ root, worktree, write }) {
  git(root, ["branch", "behind"])
  await push(root, (theirs) => theirs("a.md", "started\n"))
  git(worktree, ["fetch", "-q", "origin"])
  git(worktree, ["reset", "-q", "--hard", "origin/main"])
  await write("lane.md", "lane\n")
  git(worktree, ["add", "lane.md"])
  git(worktree, ["commit", "-qm", "Lane"])
  return async () => {
    git(root, ["switch", "-q", "behind"])
    await fs.writeFile(path.join(root, "b.md"), "theirs\n")
    git(root, ["add", "b.md"])
    git(root, ["commit", "-qm", "Another session"])
    git(root, ["merge", "-q", "--no-edit", "main"])
    git(root, ["push", "-q", "origin", "HEAD:main"])
    git(root, ["switch", "-q", "main"])
    git(root, ["merge", "-q", "--ff-only", "behind"])
  }
}

test("amending on a branch that follows its own saves doesn't stop them, and a push after one still stands", async () => {
  const { root, worktree, write, show, save } = await remoteFixture({ "a.md": "a\n" })
  const amend = async (text) => {
    await write("a.md", text)
    git(worktree, ["commit", "-qa", "--amend", "-m", "Amended"])
  }
  for (const text of ["1", "2", "3"]) {
    await write("a.md", `${text}\n`)
    const answer = await save(["a.md"])
    assert.equal(answer.status, "committed", JSON.stringify(answer))
    await amend(`${text} amended\n`)
  }
  git(root, ["pull", "-q", "origin", "main"])
  await push(root, (theirs) => theirs("a.md", "2\n"))
  await write("a.md", "4\n")
  refused(await save(["a.md"]), "a.md")
  assert.equal(show("a.md"), "2")
})

test("a file this branch deleted and put back stays removed when somebody else removed it", async () => {
  const { root, worktree, write, published, save } = await diverged({ "a.md": "a\n", "b.md": "b\n" })
  git(worktree, ["rm", "-q", "a.md"])
  git(worktree, ["commit", "-qm", "Remove"])
  await write("a.md", "a\n")
  git(worktree, ["add", "a.md"])
  git(worktree, ["commit", "-qm", "Put back"])
  await push(root, () => fs.rm(path.join(root, "a.md")))
  await write("a.md", "a\nmore\n")
  refused(await save(["a.md"]), "a.md")
  assert.ok(!published().includes("a.md"))
})

for (const merged of [false, true]) test(`amending between saves doesn't stop them${merged ? " when somebody's merge left the file alone" : ""}`, async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  const { worktree, write, show, save } = fixture
  if (merged) await (await pullerBehind(fixture))()
  for (const text of ["1", "2", "3", "4"]) {
    await write("a.md", `${text}\n`)
    const answer = await save(["a.md"])
    assert.equal(answer.status, "committed", JSON.stringify(answer))
    await write("a.md", `${text} amended\n`)
    git(worktree, ["commit", "-qa", "--amend", "-m", "Amended"])
  }
  assert.equal(show("a.md"), "4")
})

test("amending a save that took in several pushes at once doesn't stop the next one", posix, async () => {
  const { worktree, write, show, save, pushLatest } = await diverged({ "a.md": "a\n" })
  await pushLatest((theirs) => theirs("a.md", "t1\n"))
  await pushLatest((theirs) => theirs("a.md", "t1\nt2\n"))
  await write("a.md", "mine\n")
  follow(refused(await save(["a.md"]), "a.md"))
  await write("a.md", "t1\nt2\nmine\n")
  assert.equal((await save(["a.md"])).status, "committed")
  await write("a.md", "t1\nt2\nmine\namended\n")
  git(worktree, ["commit", "-qa", "--amend", "-m", "Amended"])
  await write("a.md", "t1\nt2\nmine\nmore\n")
  const answer = await save(["a.md"])
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.equal(show("a.md"), "t1\nt2\nmine\nmore")
})

test("a landed pull request that somebody reverted stays reverted after this branch merged main and redid it", async () => {
  const { root, worktree, write, show, save } = await diverged({ "a.md": "a\n" })
  for (const text of ["a\nT\n", "a\n", "a\nT fixed\n"]) {
    await write("a.md", text)
    git(worktree, ["commit", "-qam", "Mine"])
  }
  await push(root, (theirs) => theirs("a.md", "a\nT\n"))
  git(worktree, ["fetch", "-q", "origin"])
  git(worktree, ["merge", "-q", "-X", "ours", "-m", "Merge", "origin/main"])
  await write("a.md", "a\nT fixed\n")
  git(worktree, ["commit", "-qa", "--allow-empty", "-m", "Keep mine"])
  await push(root, (theirs) => theirs("a.md", "a\n"))
  await write("a.md", "a\nT fixed\nmore\n")
  refused(await save(["a.md"]), "a.md")
  assert.equal(show("a.md"), "a")
})

test("stacked pull requests don't stop a save when somebody's merge between them left the file alone", async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  const { root, worktree, write, show, save } = fixture
  const pull = await pullerBehind(fixture)
  for (const text of ["1\n", "2\n", "3\n"]) {
    await write("a.md", text)
    git(worktree, ["commit", "-qam", text.trim()])
  }
  await pull()
  await push(root, (theirs) => theirs("a.md", "1\n"))
  git(worktree, ["fetch", "-q", "origin"])
  git(worktree, ["merge", "-q", "-X", "ours", "-m", "Merge", "origin/main"])
  await push(root, (theirs) => theirs("a.md", "2\n"))
  await write("a.md", "3\nmore\n")
  const answer = await save(["a.md"])
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.equal(show("a.md"), "3\nmore")
})

for (const between of [false, true]) test(`stacked pull requests of this branch that land one by one, with a merge of main between them, ${between ? "don't hide what somebody pushed between them" : "don't stop a save"}`, async () => {
  const lines = (...changed) => ["one", "x", "x", "x", "two", "x", "x", "x", "three"].map((line) => `${line}${changed.includes(line) ? " changed" : ""}\n`).join("")
  const { root, worktree, write, show, save } = await diverged({ "a.md": lines() })
  for (const changed of [["one"], ["one", "two"], ["one", "two", "three"]]) {
    await write("a.md", lines(...changed))
    git(worktree, ["commit", "-qam", changed.at(-1)])
  }
  await push(root, (theirs) => theirs("a.md", lines("one")))
  if (between) await push(root, (theirs) => theirs("a.md", `${lines("one")}theirs\n`))
  git(worktree, ["fetch", "-q", "origin"])
  git(worktree, ["merge", "-q", ...(between ? ["-X", "theirs"] : []), "-m", "Merge", "origin/main"])
  await push(root, (theirs) => theirs("a.md", lines("one", "two")))
  await write("a.md", `${lines("one", "two", "three")}more\n`)
  const answer = await save(["a.md"])
  if (between) refused(answer, "a.md")
  else assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.equal(show("a.md"), between ? lines("one", "two").trim() : `${lines("one", "two", "three")}more`)
})

const published = async ({ write, save, show }, text) => {
  await write("a.md", text)
  const answer = await save(["a.md"])
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.equal(show("a.md"), text.trim())
}
const takeIn = (worktree) => {
  git(worktree, ["fetch", "-q", "origin"])
  git(worktree, ["merge", "-q", "-X", "theirs", "-m", "Merge", "origin/main"])
}
const amend = async ({ worktree, write }, text) => {
  await write("a.md", text)
  git(worktree, ["commit", "-qa", "--amend", "-m", "Amended"])
}
const kinds = [["a branch with a commit of its own", diverged], ["a branch that follows its saves", remoteFixture]]

for (const [kind, start] of kinds) for (const how of ["a merge", "the steps of a refused save"]) for (const byHand of [false, true]) test(`on ${kind}, an undo it took in by ${how} stands after a reset to before that${byHand ? " and a commit" : ""}`, posix, async () => {
  const fixture = await start({ "a.md": "a\n" })
  const { root, worktree, write, show, save } = fixture
  await published(fixture, "1\n")
  await published(fixture, "1\nbad\n")
  const bad = git(worktree, ["rev-parse", "HEAD"])
  git(root, ["pull", "-q", "origin", "main"])
  await push(root, (theirs) => theirs("a.md", "1\n"))
  if (how === "a merge") takeIn(worktree)
  else {
    await write("a.md", "1\nbad\nmore\n")
    follow(refused(await save(["a.md"]), "a.md"))
  }
  await published(fixture, "1\nok\n")
  git(worktree, ["reset", "-q", "--hard", bad])
  if (byHand) {
    await write("a.md", "1\nbad\nb\n")
    git(worktree, ["commit", "-qam", "By hand"])
  }
  await write("a.md", "1\nbad\nb\nc\n")
  refused(await save(["a.md"]), "a.md")
  assert.equal(show("a.md"), "1\nok")
})

test("an undo of an amended save stands after a reset to the amended commit", async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  const { worktree, write, show, save, pushLatest } = fixture
  await published(fixture, "1\n")
  await published(fixture, "1\nbad\n")
  await amend(fixture, "1\nbad, amended\n")
  const amended = git(worktree, ["rev-parse", "HEAD"])
  await pushLatest((theirs) => theirs("a.md", "1\n"))
  takeIn(worktree)
  await published(fixture, "1\nok\n")
  git(worktree, ["reset", "-q", "--hard", amended])
  await write("a.md", "1\nbad, amended\nmore\n")
  refused(await save(["a.md"]), "a.md")
  assert.equal(show("a.md"), "1\nok")
})

for (const [kind, start] of kinds) test(`on ${kind}, a merge that undid its save stands after a reset to that save`, async () => {
  const fixture = await start({ "a.md": "a\n" })
  const { root, worktree, write, show, save } = fixture
  git(root, ["branch", "behind"])
  await published(fixture, "1\n")
  const saved = git(worktree, ["rev-parse", "HEAD"])
  git(root, ["pull", "-q", "origin", "main"])
  git(root, ["switch", "-q", "behind"])
  await fs.writeFile(path.join(root, "b.md"), "theirs\n")
  git(root, ["add", "b.md"])
  git(root, ["commit", "-qm", "Another session"])
  git(root, ["merge", "-q", "-s", "ours", "-m", "Keep ours", "main"])
  git(root, ["push", "-q", "origin", "HEAD:main"])
  assert.equal(show("a.md"), "a")
  takeIn(worktree)
  await published(fixture, "a\nok\n")
  git(worktree, ["reset", "-q", "--hard", saved])
  await write("a.md", "1\nc\n")
  refused(await save(["a.md"]), "a.md")
  assert.equal(show("a.md"), "a\nok")
})

for (const [kind, start] of kinds) for (const undone of [false, true]) test(`on ${kind}, ${undone ? "a push that undoes a save stands" : "the next save goes through"} after \`git reset --soft\` undid the save's commit`, async () => {
  const fixture = await start({ "a.md": "a\nkept\n" })
  const { root, worktree, write, show, save } = fixture
  await published(fixture, "1\nkept\n")
  git(worktree, ["reset", "-q", "--soft", "HEAD~1"])
  if (!undone) return published(fixture, "1\nkept\n2\n")
  git(root, ["pull", "-q", "origin", "main"])
  await push(root, (theirs) => theirs("a.md", "a\nkept\n"))
  await write("a.md", "1\nkept\n2\n")
  refused(await save(["a.md"]), "a.md")
  assert.equal(show("a.md"), "a\nkept")
})

test("a save that deleted a file and was undone with `git reset --soft` doesn't stop a new file of that name", async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  await fs.rm(fixture.at("a.md"))
  assert.equal((await fixture.save(["a.md"])).status, "committed")
  git(fixture.worktree, ["reset", "-q", "--soft", "HEAD~1"])
  await published(fixture, "new\n")
})

for (const [kind, start] of kinds) test(`from ${kind}, a new branch amends its save and goes on, and a push after that still stands`, async () => {
  const fixture = await start({ "a.md": "a\n" })
  const { root, worktree, write, show, save } = fixture
  await published(fixture, "1\n")
  for (const name of ["next", "last"]) {
    git(worktree, ["switch", "-qc", name])
    for (const text of ["2", "3"]) {
      await amend(fixture, `${name} ${text} amended\n`)
      await published(fixture, `${name} ${text}\n`)
    }
  }
  await amend(fixture, "amended last\n")
  git(root, ["pull", "-q", "origin", "main"])
  await push(root, (theirs) => theirs("a.md", "1\n"))
  await write("a.md", "4\n")
  refused(await save(["a.md"]), "a.md")
  assert.equal(show("a.md"), "1")
})

for (const back of [false, true]) test(`an edit, a deletion and a new file of one name whose pull requests land in order ${back ? "don't hide that somebody put the file back" : "don't stop a save"}`, async () => {
  const { root, worktree, write, show, save } = await diverged({ "a.md": "a\n" })
  await write("a.md", "edited\n")
  git(worktree, ["commit", "-qam", "Edit"])
  git(worktree, ["rm", "-q", "a.md"])
  git(worktree, ["commit", "-qm", "Delete"])
  await write("a.md", "new\n")
  git(worktree, ["add", "a.md"])
  git(worktree, ["commit", "-qm", "New"])
  await push(root, (theirs) => theirs("a.md", "edited\n"))
  git(worktree, ["fetch", "-q", "origin"])
  spawnSync("git", ["-C", worktree, "merge", "-q", "-X", "ours", "-m", "Merge", "origin/main"])
  await write("a.md", "new\n")
  git(worktree, ["add", "a.md"])
  git(worktree, ["commit", "-q", "--allow-empty", "-m", "Keep the new file"])
  await push(root, () => fs.rm(path.join(root, "a.md")))
  if (back) await push(root, (theirs) => theirs("a.md", "edited\n"))
  await write("a.md", "new\nmore\n")
  const answer = await save(["a.md"])
  if (back) refused(answer, "a.md")
  else assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.equal(show("a.md"), back ? "edited" : "new\nmore")
})

test("somebody's edit that their own merge dropped doesn't stop a save after an amend", async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  const { root } = fixture
  git(root, ["branch", "behind"])
  await push(root, (theirs) => theirs("b.md", "b\n"))
  git(root, ["switch", "-q", "behind"])
  await fs.writeFile(path.join(root, "a.md"), "dropped\n")
  git(root, ["commit", "-qam", "An edit"])
  git(root, ["merge", "-q", "--no-commit", "main"])
  git(root, ["checkout", "main", "--", "a.md"])
  git(root, ["commit", "-qm", "Merge without the edit"])
  git(root, ["push", "-q", "origin", "HEAD:main"])
  for (const text of ["1\n", "2\n", "3\n"]) {
    await published(fixture, text)
    await amend(fixture, `${text}amended\n`)
  }
})

test("an amend after a save whose answer was cut off doesn't stop the next save", async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  const { worktree, write, show, save } = fixture
  await write("a.md", "1\n")
  git(worktree, ["commit", "-qam", "Mine"])
  await write("a.md", "2\n")
  assert.notEqual((await save(["a.md"], { spawnGit: cutOffAnswer(true) })).status, "committed")
  assert.equal(show("a.md"), "2")
  await amend(fixture, "2 amended\n")
  await published(fixture, "3\n")
})

// Makes the last save's note what an earlier Desk left: only the last one, without the commits it made.
const asEarlierDesk = async (worktree) => {
  const folder = path.join(git(worktree, ["rev-parse", "--absolute-git-dir"]), "desk-published")
  for (const name of await fs.readdir(folder)) {
    const { published: [last] } = JSON.parse(await fs.readFile(path.join(folder, name), "utf8"))
    delete last.made
    await fs.writeFile(path.join(folder, name), JSON.stringify({ published: last }))
  }
}

test("a note that an earlier Desk left doesn't stop a save from a new branch", async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  const { worktree } = fixture
  await published(fixture, "1\n")
  await asEarlierDesk(worktree)
  git(worktree, ["switch", "-qc", "next"])
  await published(fixture, "2\n")
  await published(fixture, "3\n")
})

const byHand = async ({ worktree, write }, text) => {
  await write("a.md", text)
  git(worktree, ["commit", "-qam", "By hand"])
}
const stands = async ({ write, save, show }, text, theirs) => {
  await write("a.md", text)
  refused(await save(["a.md"]), "a.md")
  assert.equal(show("a.md"), theirs)
}

for (const [kind, start] of kinds) for (const whose of ["its own", "somebody's"]) for (const reset of [true, false]) test(`on ${kind}, a revert of ${whose} edit ${reset ? "stands after a reset to before that" : "it took in doesn't stop a save"}`, posix, async () => {
  const fixture = await start({ "a.md": "a\n" })
  const { root, worktree, write, save } = fixture
  const pushText = async (text) => { git(root, ["pull", "-q", "origin", "main"]); await push(root, (theirs) => theirs("a.md", text)) }
  if (whose === "its own") {
    await byHand(fixture, "a\nX\n")
    await pushText("a\nX\n")
  } else {
    await pushText("a\nX\n")
    await write("a.md", "a\nmine\n")
    follow(refused(await save(["a.md"]), "a.md"))
  }
  const edited = git(worktree, ["rev-parse", "HEAD"])
  await pushText("a\n")
  takeIn(worktree)
  await published(fixture, "a\nok\n")
  if (!reset) return published(fixture, "a\nok\nmore\n")
  git(worktree, ["reset", "-q", "--hard", edited])
  await stands(fixture, "a\nX\nb\n", "a\nok")
})

for (const first of [published, byHand]) for (const then of [amend, byHand]) for (const reset of [true, false]) test(`${then === amend ? "an amend" : "a commit"} ${reset ? "after a reset to before an undo doesn't hide it" : "on top of an undo doesn't stop a save"}, with the first text ${first === published ? "saved" : "committed by hand"}`, async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  const { worktree, pushLatest } = fixture
  await first(fixture, "1\n")
  await published(fixture, "1\nbad\n")
  const bad = git(worktree, ["rev-parse", "HEAD"])
  await pushLatest((theirs) => theirs("a.md", "1\n"))
  takeIn(worktree)
  await published(fixture, "1\nok\n")
  if (reset) git(worktree, ["reset", "-q", "--hard", bad])
  await then(fixture, reset ? "1\nbad\nb\n" : "1\nok\nb\n")
  if (reset) await stands(fixture, "1\nbad\nb\nc\n", "1\nok")
  else await published(fixture, "1\nok\nb\nc\n")
})

for (const how of ["an amend", "an amend of another file", "a reset"]) test(`${how} after this branch put its own text back over an undo ${how === "a reset" ? "to before that doesn't hide the undo" : "doesn't stop a save"}`, posix, async () => {
  const fixture = await diverged({ "a.md": "a\n", "b.md": "b\n" })
  const { worktree, write, save, pushLatest } = fixture
  await published(fixture, "1\n")
  const first = git(worktree, ["rev-parse", "HEAD"])
  await pushLatest((theirs) => theirs("a.md", "a\n"))
  await write("a.md", "1\nmine\n")
  follow(refused(await save(["a.md"]), "a.md"))
  await published(fixture, "1\n")
  if (how === "an amend of another file") {
    await write("b.md", "forgotten\n")
    git(worktree, ["commit", "-qa", "--amend", "-m", "Amended"])
    return published(fixture, "1\n3\n")
  }
  await published(fixture, "1\n2\n")
  if (how === "an amend") {
    await amend(fixture, "1\n2 amended\n")
    return published(fixture, "1\n2 amended\n3\n")
  }
  git(worktree, ["reset", "-q", "--hard", first])
  await stands(fixture, "1\n3\n", "1\n2")
})

for (const [kind, start] of kinds) for (const [what, text] of [["reworded", "title\nstatus: final\nowner\n"], ["partly removed", "title\nstatus: draft\n"], ["added to", "title\nstatus: draft\nowner\nmore\n"]]) for (const theirs of [false, true]) test(`on ${kind}, text ${what} after \`git reset --soft\` undid its save ${theirs ? "doesn't hide a push" : "is saved"}`, async () => {
  const fixture = await start({ "a.md": "title\nstatus: a\n" })
  const { root, worktree } = fixture
  await published(fixture, "title\nstatus: draft\nowner\n")
  git(worktree, ["reset", "-q", "--soft", "HEAD~1"])
  if (!theirs) return published(fixture, text)
  git(root, ["pull", "-q", "origin", "main"])
  await push(root, (write) => write("a.md", "title\nstatus: a\n"))
  await stands(fixture, text, "title\nstatus: a")
})

for (const squashed of [true, false]) test(`two saves undone one by one with \`git reset --soft\`${squashed ? " and committed as one" : ""} don't stop the next save`, async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  const { worktree } = fixture
  await published(fixture, "1\n")
  await published(fixture, "2\n")
  for (const _ of [1, 2]) git(worktree, ["reset", "-q", "--soft", "HEAD~1"])
  if (squashed) git(worktree, ["commit", "-qm", "Both"])
  await published(fixture, "3\n")
})

test("a rebase of this branch's saves doesn't stop the next one", async () => {
  const fixture = await diverged({ "a.md": "a\n", "b.md": "b\n" })
  const { worktree, pushLatest } = fixture
  await pushLatest((theirs) => theirs("b.md", "theirs\n"))
  await published(fixture, "1\n")
  git(worktree, ["commit", "-q", "--allow-empty", "-m", "Later"])
  git(worktree, ["fetch", "-q", "origin"])
  git(worktree, ["rebase", "-q", "--reapply-cherry-picks", "origin/main~1"])
  await published(fixture, "2\n")
})

for (const undone of [false, true]) test(`a rebase that folds a save into later work ${undone ? "doesn't hide a push that undoes it" : "doesn't stop the next save"}`, posix, async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  const { worktree, pushLatest } = fixture
  await published(fixture, "1\n")
  await byHand(fixture, "2\n")
  git(worktree, ["-c", "sequence.editor=sed -i.bak '2s/^pick/fixup/'", "rebase", "-q", "-i", "HEAD~2"])
  if (undone) await pushLatest((theirs) => theirs("a.md", "a\n"))
  await (undone ? stands(fixture, "3\n", "a") : published(fixture, "3\n"))
})

for (const [what, name] of [["a new file", "n.md"], ["text that replaced a line", "a.md"]]) test(`${what}, added to and committed by hand after \`git reset --soft\` undid its save, is saved`, async () => {
  const { worktree, write, save, show } = await diverged({ "a.md": "a\n" })
  await write(name, "1\n")
  assert.equal((await save([name])).status, "committed")
  git(worktree, ["reset", "-q", "--soft", "HEAD~1"])
  await write(name, "1\nmore\n")
  git(worktree, ["add", name])
  git(worktree, ["commit", "-qm", "By hand"])
  await write(name, "1\nmore\nagain\n")
  const answer = await save([name])
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.equal(show(name), "1\nmore\nagain")
})

for (const keep of ["1\n", "dropped\n"]) test(`somebody's edit that their merge ${keep === "1\n" ? "dropped doesn't stop" : "kept stops"} a save of work that lands in order`, async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  const { root, worktree, write, save } = fixture
  git(root, ["branch", "older"])
  for (const text of ["1\n", "2\n", "3\n"]) await byHand(fixture, text)
  await push(root, (theirs) => theirs("a.md", "1\n"))
  git(root, ["switch", "-q", "older"])
  await fs.writeFile(path.join(root, "a.md"), "dropped\n")
  git(root, ["commit", "-qam", "Dropped"])
  spawnSync("git", ["-C", root, "merge", "-q", "main"])
  await fs.writeFile(path.join(root, "a.md"), keep)
  git(root, ["commit", "-qam", "Merge"])
  git(root, ["push", "-q", "origin", "HEAD:main"])
  git(worktree, ["fetch", "-q", "origin"])
  git(worktree, ["merge", "-q", "-X", "ours", "-m", "Merge", "origin/main"])
  git(root, ["switch", "-q", "main"])
  git(root, ["pull", "-q", "origin", "main"])
  await push(root, (theirs) => theirs("a.md", "2\n"))
  if (keep === "1\n") return published(fixture, "3\nmore\n")
  await write("a.md", "3\nmore\n")
  refused(await save(["a.md"]), "a.md")
})

for (const reset of [true, false]) test(`a new branch ${reset ? "reset to before a save doesn't publish over it" : "that amends a save goes on from it"}`, async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  const { worktree } = fixture
  await published(fixture, "a\nsaved\n")
  git(worktree, ["switch", "-qc", "next"])
  if (!reset) {
    await amend(fixture, "a\nsaved, amended\n")
    return published(fixture, "a\nsaved, amended\nb\n")
  }
  git(worktree, ["reset", "-q", "--hard", "HEAD~1"])
  await fixture.write("a.md", "a\nb\n")
  git(worktree, ["commit", "-qam", "By hand", "--date", "2020-01-01T00:00:00Z"])
  await stands(fixture, "a\nb\nc\n", "a\nsaved")
})

const editing = (sequence, message = "") => ["-c", `sequence.editor=sed -i.bak '${sequence}'`, "-c", `core.editor=sed -i.bak '1s/.*/${message}/'`]

const waysBack = {
  "a squash and a hard reset": (worktree, bad) => {
    git(worktree, ["reset", "-q", "--soft", bad])
    git(worktree, ["commit", "-qm", "Squashed"])
    git(worktree, ["reset", "-q", "--hard", "HEAD~1"])
  },
  "a rebase that drops it": (worktree, bad) => git(worktree, [...editing("s/^pick/drop/"), "rebase", "-q", "-i", bad]),
  "a squash amended to the older text": (worktree, bad) => {
    git(worktree, ["reset", "-q", "--soft", bad])
    git(worktree, ["commit", "-qm", "Squashed"])
    git(worktree, ["checkout", "-q", bad, "--", "a.md"])
    git(worktree, ["commit", "-q", "--amend", "--allow-empty", "-m", "Older text"])
  },
}
for (const theirs of ["1\n", "1\ntheirs\n"]) for (const how of ["a merge", "the steps of a refused save"]) for (const [way, back] of Object.entries(waysBack)) test(`${theirs === "1\n" ? "an undo" : "new text"} it took in by ${how} stands after ${way}`, posix, async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  const { worktree, write, save, pushLatest } = fixture
  await published(fixture, "1\n")
  await published(fixture, "1\nbad\n")
  const bad = git(worktree, ["rev-parse", "HEAD"])
  await pushLatest((change) => change("a.md", theirs))
  if (how === "a merge") takeIn(worktree)
  else {
    await write("a.md", "1\nbad\nmore\n")
    follow(refused(await save(["a.md"]), "a.md"))
  }
  await published(fixture, `${theirs}ok\n`)
  back(worktree, bad)
  await stands(fixture, "1\nbad\nc\n", `${theirs}ok`)
})

test("an undo that only a newer branch took in stands after a rebase of the older one", async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  const { worktree, pushLatest } = fixture
  const [start, work] = [git(worktree, ["rev-parse", "HEAD"]), git(worktree, ["branch", "--show-current"])]
  await published(fixture, "1\n")
  await published(fixture, "1\nbad\n")
  git(worktree, ["switch", "-qc", "next"])
  await pushLatest((theirs) => theirs("a.md", "1\n"))
  takeIn(worktree)
  await published(fixture, "1\nok\n")
  git(worktree, ["switch", "-qc", "newbase", start])
  git(worktree, ["commit", "-q", "--allow-empty", "-m", "New base"])
  git(worktree, ["rebase", "-q", "newbase", work])
  await stands(fixture, "1\nbad\nc\n", "1\nok")
})

const smallChanges = [
  ["reordered lines", "title\none\ntwo\n", "title\ntwo\none\n"],
  ["added a blank line", "title\none\ntwo\n", "title\n\none\ntwo\n"],
  ["removed one of two equal lines", "title\none\none\n", "title\none\n"],
  ["repeated a line", "title\none\ntwo\n", "title\none\none\ntwo\n"],
]
for (const [what, first, then] of [...smallChanges, ["changed the mode", "title\none\n", "title\none\n"]]) test(`a push that only ${what} stands after a reset to before it`, posix, async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  const { root, worktree, pushLatest } = fixture
  await published(fixture, first)
  const saved = git(worktree, ["rev-parse", "HEAD"])
  await pushLatest(async (theirs) => { await theirs("a.md", then); if (first === then) await fs.chmod(path.join(root, "a.md"), 0o755) })
  takeIn(worktree)
  git(worktree, ["reset", "-q", "--hard", saved])
  await stands(fixture, `${first}more\n`, then.trim())
})

for (const [what, first, then] of smallChanges) for (const how of ["--soft", "--mixed"]) for (const undone of [false, true]) test(`a save that only ${what}, undone with \`git reset ${how}\` and added to, ${undone ? "doesn't hide a push that undoes it" : "is saved again"}`, async () => {
  const fixture = await diverged({ "a.md": first })
  const { worktree, pushLatest } = fixture
  await published(fixture, then)
  git(worktree, ["reset", "-q", how, "HEAD~1"])
  if (undone) await pushLatest((theirs) => theirs("a.md", first))
  if (how === "--soft") await byHand(fixture, `${then}more\n`)
  await (undone ? stands(fixture, `${then}more\nagain\n`, first.trim()) : published(fixture, `${then}more\nagain\n`))
})

for (const steps of ["never", "before", "after"]) test(`an undo of a save stands when an older commit with its text is reworded${steps === "never" ? "" : `, and the steps followed ${steps} that finish the save`}`, posix, async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  const { worktree, write, save, pushLatest } = fixture
  const start = git(worktree, ["rev-parse", "HEAD"])
  await published(fixture, "1\n")
  await published(fixture, "1\nbad\n")
  await pushLatest((theirs) => theirs("a.md", "1\n"))
  await write("a.md", "1\nbad\nmore\n")
  const step = refused(await save(["a.md"]), "a.md")
  if (steps === "before") follow(step)
  else git(worktree, ["checkout", "-q", "HEAD", "--", "a.md"])
  git(worktree, [...editing("1s/^pick/reword/", "Reworded"), "rebase", "-q", "-i", start])
  if (steps !== "before") {
    await write("a.md", "1\nbad\nmore\n")
    const again = refused(await save(["a.md"]), "a.md")
    assert.equal(fixture.show("a.md"), "1")
    if (steps === "never") return
    follow(again)
  }
  await published(fixture, "1\nok\n")
})

for (const how of ["a rebase from another branch", "an expired reflog"]) for (const undone of [false, true]) test(`an amended save ${undone ? "doesn't hide a push that undoes it" : "doesn't stop the next one"} after ${how}`, async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  const { worktree, pushLatest } = fixture
  const [start, work] = [git(worktree, ["rev-parse", "HEAD"]), git(worktree, ["branch", "--show-current"])]
  await published(fixture, "1\n")
  await amend(fixture, "1\namended\n")
  if (how === "an expired reflog") git(worktree, ["reflog", "expire", "--expire=now", "--all"])
  else {
    git(worktree, ["switch", "-qc", "other", start])
    git(worktree, ["commit", "-q", "--allow-empty", "-m", "Other"])
    git(worktree, ["rebase", "-q", "other", work])
  }
  if (undone) await pushLatest((theirs) => theirs("a.md", "a\n"))
  await (undone ? stands(fixture, "1\namended\n2\n", "a") : published(fixture, "1\namended\n2\n"))
})

for (const first of [published, byHand]) test(`a push that puts back text this branch ${first === published ? "saved" : "only committed by hand"} stands after an amend of the save on top`, async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  await first(fixture, "1\n")
  await published(fixture, "1\nbad\n")
  await fixture.pushLatest((theirs) => theirs("a.md", "1\n"))
  await amend(fixture, "1\nbad, amended\n")
  await stands(fixture, "1\nbad, amended\nmore\n", "1")
})

test("a branch that went back to the old text itself goes on after somebody pushed that too", async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  await published(fixture, "1\n")
  await published(fixture, "2\n")
  git(fixture.worktree, ["reset", "-q", "--soft", "HEAD~1"])
  await byHand(fixture, "a\n")
  await fixture.pushLatest((theirs) => theirs("a.md", "a\n"))
  await published(fixture, "a\nmore\n")
})

test("work committed on top of an amended save goes on after it landed as a pull request", async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  await published(fixture, "1\n")
  await amend(fixture, "1 amended\n")
  await byHand(fixture, "2\n")
  await fixture.pushLatest((theirs) => theirs("a.md", "2\n"))
  await published(fixture, "2\n3\n")
})

test("a save whose commit on its branch failed stands against another branch that never had it", posix, async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  const { root, worktree, write, save } = fixture
  const hook = await refusingHook(root)
  await write("a.md", "a\nsaved\n")
  assert.match(JSON.stringify(await save(["a.md"])), /local_commit/u)
  await fs.rm(hook)
  git(worktree, ["reset", "-q", "--hard"])
  git(worktree, ["switch", "-qc", "next"])
  await byHand(fixture, "a\nb\n")
  await stands(fixture, "a\nb\nc\n", "a\nsaved")
})

for (const how of ["on a new branch", "with a note from an earlier Desk"]) test(`the steps of a refused save finish it ${how}`, posix, async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  const { worktree, write, save, pushLatest } = fixture
  await published(fixture, "1\n")
  await pushLatest((theirs) => theirs("a.md", "theirs\n"))
  await write("a.md", "mine\n")
  follow(refused(await save(["a.md"]), "a.md"))
  if (how === "on a new branch") git(worktree, ["switch", "-qc", "next"])
  else {
    const folder = path.join(git(worktree, ["rev-parse", "--absolute-git-dir"]), "desk-published")
    for (const name of await fs.readdir(folder)) {
      const record = JSON.parse(await fs.readFile(path.join(folder, name), "utf8"))
      delete record.offered.had
      await fs.writeFile(path.join(folder, name), JSON.stringify(record))
    }
  }
  await published(fixture, "theirs\nmine\n")
})

for (const deleted of ["then", "first"]) test(`${deleted === "then" ? "a deletion after" : "a new file after a deletion was saved and"} \`git reset\` undid it is refused with steps that finish it`, posix, async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  const { at, worktree, write, save, published: names } = fixture
  if (deleted === "then") await published(fixture, "1\n")
  else {
    await fs.rm(at("a.md"))
    assert.equal((await save(["a.md"])).status, "committed")
  }
  git(worktree, ["reset", "-q", "HEAD~1"])
  const change = () => deleted === "then" ? fs.rm(at("a.md"), { force: true }) : write("a.md", "new\n")
  await change()
  follow(refused(await save(["a.md"]), "a.md"))
  await change()
  const answer = await save(["a.md"])
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.equal(names().includes("a.md"), deleted === "first")
})

test("a save that Git can't answer about publishes nothing, and one whose note can't be written still counts", async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  const { write, save, show } = fixture
  const failing = (arg) => (command, args, options) => args.includes(arg) ? { status: null, stdout: null, stderr: null } : spawnSync(command, args, options)
  await write("a.md", "1\n")
  assert.equal((await save(["a.md"], { spawnGit: failing("-20") })).status, "committed")
  await write("a.md", "2\n")
  const answer = await save(["a.md"], { spawnGit: failing("--ignore-missing") })
  assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
  assert.match(answer.commit.reason, /Git gave no history of these files/u)
  assert.equal(show("a.md"), "1")
  await published(fixture, "2\n")
  await amend(fixture, "2\namended\n")
  await write("a.md", "2\namended\nmore\n")
  assert.match((await save(["a.md"], { spawnGit: failing("--batch") })).commit.reason, /Git gave no history of these files/u)
  assert.equal(show("a.md"), "2")
  await published(fixture, "2\namended\nmore\n")
})

test("a save asks Git no more often after many rebases, amends and resets than after one", async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  const { worktree, write, save } = fixture
  const start = git(worktree, ["rev-parse", "HEAD"])
  const asked = []
  for (let i = 0; i < 8; i += 1) {
    await write("a.md", `${i}\n`)
    let calls = 0
    const answer = await save(["a.md"], { spawnGit: (...args) => { calls += 1; return spawnSync(...args) } })
    assert.equal(answer.status, "committed", JSON.stringify(answer))
    asked.push(calls)
    await amend(fixture, `${i} amended\n`)
    git(worktree, ["rebase", "-q", "--force-rebase", start])
    git(worktree, ["reset", "-q", "--soft", "HEAD~1"])
    git(worktree, ["commit", "-qm", "Again"])
  }
  assert.ok(asked.at(-1) <= asked[1] + 2, asked.join(" "))
})

for (const text of ["typed", "checked out", "typed in an earlier Desk"]) for (const drop of ["a reset", "a branch started over", null]) test(`somebody's push that this branch saved again, ${text}, ${drop ? `stands after ${drop}` : "doesn't stop the next save"}`, posix, async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  const { root, worktree, show, pushLatest } = fixture
  const start = git(worktree, ["rev-parse", "HEAD"])
  await pushLatest((theirs) => theirs("a.md", "a\ntheirs\n"))
  if (text === "checked out") {
    git(root, ["fetch", "-q", "origin"])
    git(worktree, ["checkout", "-q", "origin/main", "--", "a.md"])
  }
  await published(fixture, "a\ntheirs\n")
  if (text === "typed in an earlier Desk") await asEarlierDesk(worktree)
  if (!drop) return published(fixture, "a\nmine\n")
  git(worktree, drop === "a reset" ? ["reset", "-q", "--hard", start] : ["switch", "-q", "-C", "save-lane", start])
  await byHand(fixture, "a\nmine\n")
  await fixture.write("a.md", "a\nmine\nmore\n")
  follow(refused(await fixture.save(["a.md"]), "a.md"))
  assert.equal(show("a.md"), "a\ntheirs")
  await published(fixture, "a\ntheirs\nmine\n")
})

// A desk whose saves land through pull requests, each with a merge commit, as GitHub makes them.
const throughPullRequests = async (files) => {
  const fixture = await diverged({ ...files, ".desk/publication.json": JSON.stringify({ schema_version: 1, mode: "pull-request", required_checks: ["ci"] }) })
  const { root } = fixture
  let pr
  const spawnGit = (command, args, options) => {
    if (command === "git" && args.includes("get-url")) return { status: 0, stdout: "https://github.com/sample/context.git\n", stderr: "" }
    if (command !== "gh") return spawnSync(command, args, options)
    const branch = args.find((word) => word.startsWith("desk/publish/"))
    if (branch !== undefined && pr?.headRefName !== branch) {
      git(root, ["pull", "-q", "origin", "main"])
      git(root, ["fetch", "-q", "origin", branch])
      git(root, ["merge", "-q", "--no-ff", "-m", "Merge pull request", "FETCH_HEAD"])
      git(root, ["push", "-q", "origin", "main"])
      pr = { number: 1, url: "https://github.com/sample/context/pull/1", state: "MERGED", isDraft: false, headRefName: branch, headRefOid: branch.slice("desk/publish/".length), baseRefName: "main", mergeCommit: { oid: git(root, ["rev-parse", "HEAD"]) } }
    }
    return { status: 0, stdout: JSON.stringify(args.includes("list") ? [pr] : pr), stderr: "" }
  }
  return { ...fixture, save: (paths) => fixture.save(paths, { spawnGit }) }
}

const undone = {
  "an amend that extends it": [(fixture) => amend(fixture, "1\n2\n"), "1\n2\n3\n"],
  "an amend that rewrites it": [(fixture) => amend(fixture, "1 amended\n"), "2\n"],
  "a mixed reset": [({ worktree }) => git(worktree, ["reset", "-q", "HEAD~1"]), "1\n2\n"],
  "a mixed reset on a new branch": [({ worktree }) => { git(worktree, ["switch", "-qc", "next"]); git(worktree, ["reset", "-q", "HEAD~1"]) }, "1\n2\n"],
  "a mixed reset on a renamed branch": [({ worktree }) => { git(worktree, ["branch", "-m", "renamed"]); git(worktree, ["reset", "-q", "HEAD~1"]) }, "1\n2\n"],
}
for (const [where, start] of [["pull requests", throughPullRequests], ["pushes", diverged]]) for (const [how, [undo, next]] of Object.entries(undone)) for (const meanwhile of [false, true]) test(`with ${where}, ${how} ${meanwhile ? "of a save doesn't publish over a push after it" : "of a save doesn't stop the next one"}`, async () => {
  const fixture = await start({ "a.md": "a\n" })
  await published(fixture, "1\n")
  await undo(fixture)
  if (!meanwhile) return published(fixture, next)
  await fixture.pushLatest((theirs) => theirs("a.md", "1\ntheirs\n"))
  await stands(fixture, next, "1\ntheirs")
})

for (const branch of ["the same branch", "a new branch"]) for (const how of ["--mixed", "--soft"]) test(`an undo of a save stands after \`git reset ${how}\` on ${branch}`, posix, async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  const { worktree, write, save, show, pushLatest } = fixture
  await published(fixture, "1\n")
  await published(fixture, "1\nbad\n")
  if (branch === "a new branch") git(worktree, ["switch", "-qc", "next"])
  git(worktree, ["reset", "-q", how, "HEAD~1"])
  await pushLatest((theirs) => theirs("a.md", "1\n"))
  await write("a.md", "1\nbad\nmore\n")
  follow(refused(await save(["a.md"]), "a.md"))
  assert.equal(show("a.md"), "1")
  await published(fixture, "1\nbad\nmore\n")
})

for (const [how, texts, change, next] of [
  ["an amend", ["a\nbad\n"], (fixture) => amend(fixture, "a\nbad\nx\n"), "a\nbad\nx\nmore\n"],
  ["an amend of the second commit", ["1\n", "1\nbad\n"], (fixture) => amend(fixture, "1\nbad\nx\n"), "1\nbad\nx\nmore\n"],
]) test(`an undo of work committed by hand stands after ${how}`, posix, async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  const { write, save, show, pushLatest } = fixture
  for (const text of texts) await byHand(fixture, text)
  for (const text of [...texts, texts.at(-2) ?? "a\n"]) await pushLatest((theirs) => theirs("a.md", text))
  await change(fixture)
  await write("a.md", next)
  follow(refused(await save(["a.md"]), "a.md"))
  assert.equal(show("a.md"), (texts.at(-2) ?? "a\n").trim())
  await published(fixture, next)
})

for (const [first, second, squashed, next] of [["a\nb\n", "a\n", "a\n3\n", "a\n3\n4\n"], ["1\n2\n", "1\n", "1\n3\n", "1\n2\n3\n"]]) for (const changes of [false, true]) test(`somebody's merge that ${changes ? "changed the file stands" : "left the file alone doesn't stop a save"} after two saves were squashed to ${JSON.stringify(squashed)}`, async () => {
  const fixture = await diverged({ "a.md": "a\n", "b.md": "b\n" })
  const { root, worktree, write } = fixture
  if (first !== "a\nb\n") git(root, ["switch", "-qc", "side"])
  await published(fixture, first)
  if (first === "a\nb\n") {
    git(root, ["pull", "-q", "origin", "main"])
    git(root, ["switch", "-qc", "side"])
  }
  await fs.writeFile(path.join(root, "b.md"), "theirs\n")
  git(root, ["commit", "-qam", "Another session"])
  await published(fixture, second)
  git(root, ["switch", "-q", "main"])
  git(root, ["pull", "-q", "origin", "main"])
  git(root, ["merge", "-q", "--no-ff", "--no-commit", "side"])
  if (changes) await fs.writeFile(path.join(root, "a.md"), `${second}theirs\n`)
  git(root, ["commit", "-qam", "Merge side"])
  git(root, ["push", "-q", "origin", "main"])
  git(worktree, ["reset", "-q", "--soft", "HEAD~2"])
  await write("a.md", squashed)
  git(worktree, ["commit", "-qam", "Both"])
  if (changes) await stands(fixture, next, `${second}theirs`)
  else await published(fixture, next)
})

test("a branch that took an undo in by hand can put the text back", async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  await published(fixture, "1\n")
  await byHand(fixture, "1\nbad\n")
  for (const text of ["1\nbad\n", "1\n"]) await fixture.pushLatest((theirs) => theirs("a.md", text))
  for (const text of ["1\n", "1\n2\n"]) await byHand(fixture, text)
  await published(fixture, "1\nbad\nmore\n")
})

for (const elsewhere of [false, true]) test(`going back to older commits ${elsewhere ? "on another branch " : ""}doesn't count as following a refusal's steps`, posix, async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  const { worktree, write, save, show, pushLatest } = fixture
  const start = git(worktree, ["rev-parse", "HEAD"])
  await published(fixture, "1\n")
  await published(fixture, "1\nbad\n")
  await pushLatest((theirs) => theirs("a.md", "1\n"))
  git(worktree, elsewhere ? ["switch", "-qc", "other", start] : ["reset", "-q", "--hard", start])
  await write("a.md", "x\n")
  refused(await save(["a.md"]), "a.md")
  git(worktree, ["reset", "-q", "--hard", ...(elsewhere ? [] : ["ORIG_HEAD"])])
  if (elsewhere) git(worktree, ["switch", "-q", "save-lane"])
  await write("a.md", "1\nbad\nmore\n")
  follow(refused(await save(["a.md"]), "a.md"))
  assert.equal(show("a.md"), "1")
  await published(fixture, "1\nok\n")
})

test("an undo stands when this desk no longer has the older notes of what it undid", async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  const { worktree, pushLatest } = fixture
  await published(fixture, "1\n")
  git(worktree, ["fetch", "-q", "origin"])
  git(worktree, ["switch", "-qc", "other", "origin/main"])
  await published(fixture, "1\n2\n")
  await pushLatest((theirs) => theirs("a.md", "a\n"))
  git(worktree, ["switch", "-q", "save-lane"])
  git(worktree, ["reset", "-q", "HEAD~1"])
  const folder = path.join(git(worktree, ["rev-parse", "--absolute-git-dir"]), "desk-published")
  for (const name of await fs.readdir(folder)) {
    const record = JSON.parse(await fs.readFile(path.join(folder, name), "utf8"))
    await fs.writeFile(path.join(folder, name), JSON.stringify({ ...record, published: record.published.slice(0, 1) }))
  }
  await stands(fixture, "1\n3\n", "a")
})

test("a save whose answer was cut off doesn't stop the next one after the default branch was rewritten without it", async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  const { root, write, save, pushLatest } = fixture
  await pushLatest((theirs) => theirs("b.md", "theirs\n"))
  await write("a.md", "1\n")
  assert.notEqual((await save(["a.md"], { spawnGit: cutOffAnswer(true) })).status, "committed")
  git(root, ["fetch", "-q", "origin"])
  git(root, ["reset", "-q", "--hard", "origin/main~2"])
  git(root, ["push", "-q", "--force", "origin", "HEAD:main"])
  await published(fixture, "2\n")
})

test("a save that finds no history of what was pushed publishes nothing", async () => {
  const { root, write, show, save } = await diverged({ "a.md": "a\n" })
  await push(root, (theirs) => theirs("a.md", "theirs\n"))
  await write("a.md", "mine\n")
  let logs = 0
  const cutOff = (command, args, options) => args.includes("--topo-order") && (logs += 1) === 2 ? { status: null, stdout: "", stderr: "" } : spawnSync(command, args, options)
  const answer = await save(["a.md"], { spawnGit: cutOff })
  assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
  assert.match(answer.commit.reason, /Git gave no history of these files/u)
  assert.equal(show("a.md"), "theirs")
})

test("the steps for a name that became a folder keep the other files of the save in it", async () => {
  const { root, write, save } = await remoteFixture({ "b.md": "b\n" })
  await push(root, async (theirs) => { await fs.mkdir(path.join(root, "spot")); await theirs("spot/x.md", "theirs\n") })
  await write("spot", "mine\n")
  await write("b.md", "mine\n")
  assert.match(refused(await save(["spot", "b.md"]), "spot"), /in place of spot, along with everything else you were saving/u)
})

test("the steps leave a desk with a content policy able to save", posix, async () => {
  const policy = { schema_version: 1, mode: "declared-purpose", repository: "sample/context", context_purposes: ["coordination"], product_purposes: ["product-tool"] }
  const { root, worktree, write, show } = await remoteFixture({ "a.md": "a\n", "b.md": "b\n", ".desk/content-home.json": JSON.stringify(policy) })
  const save = (name) => desk_save({ deskRoot: worktree, input: { paths: [name], message: "Save notes", content_home: { purpose: "coordination", lifecycle: "current" } }, schedulePush() {} })
  await write("b.md", "mine\n")
  assert.equal((await save("b.md")).status, "committed")
  git(root, ["pull", "-q", "origin", "main"])
  await push(root, async (theirs) => { await theirs("a.md", "theirs\n"); await theirs("b.md", "theirs\n") })
  await write("a.md", "mine\n")
  follow(refused(await save("a.md"), "a.md"))
  for (const name of ["a.md", "n.md"]) {
    await write(name, "theirs\nmine\n")
    const answer = await save(name)
    assert.equal(answer.status, "committed", JSON.stringify(answer))
    assert.equal(show(name), "theirs\nmine")
  }
  await write("hand.md", "unpublished\n")
  git(worktree, ["add", "hand.md"])
  git(worktree, ["commit", "-qm", "By hand"])
  await write("a.md", "again\n")
  await assert.rejects(save("a.md"), /content_home_unpublished_base/u)
})

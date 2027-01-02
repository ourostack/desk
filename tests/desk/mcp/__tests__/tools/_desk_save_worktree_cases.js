import { strict as assert } from "node:assert"
import * as path from "node:path"
import { promises as fs, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { desk_save } from "../../../../../plugins/desk/mcp/src/tools/desk-save.js"
import { task_archive } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { moveTask } from "../../../../../plugins/desk/mcp/src/tools/move.js"
import { publishCardCommit } from "../../../../../plugins/desk/mcp/src/util/main-publish.js"
import { fitsCommandLine } from "../../../../../plugins/desk/mcp/src/util/git-stage.js"
import { removeTree } from "../_remove_tree.js"
import { addEmptyCommits } from "../runtime/_admission_isolation_helpers.js"
import { mkTempDeskRoot } from "./_helpers.js"
import { assertRoute } from "./_route_around.js"
import { git, remoteFixture, push, follow, refused, diverged, posix, cutOffAnswer, refusingHook } from "./_desk_save_worktree.js"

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
  addEmptyCommits(root, 31)
  git(root, ["push", "-q", "origin", "main"])
  return { root, worktree }
}

const save = (deskRoot, name, extra = {}) => desk_save({
  deskRoot,
  input: { files: [{ path: `track/outcome/${name}.md`, content: `${name}\n` }], message: `Save ${name}` },
  schedulePush() { throw new Error("An already published save needs no background push") },
  ...extra,
})

export function tests(test) {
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

for (const lands of [false, true]) test(`#4811: exit zero with a timed-out worktree push earns credit only after read-back (lands: ${lands})`, async () => {
  const { root, worktree } = await fixture()
  let pushes = 0
  const interrupted = (command, args, options) => {
    if (!args.includes("push")) return spawnSync(command, args, options)
    pushes++
    if (lands) assert.equal(spawnSync(command, args, options).status, 0)
    return { status: 0, error: { code: "ETIMEDOUT" }, stdout: "", stderr: "" }
  }
  const result = await save(worktree, "proof", { spawnGit: interrupted, schedulePush() {} })
  assert.equal(pushes, 1)
  assert.equal(result.status, lands ? "committed" : "commit_unknown", JSON.stringify(result))
  assert.equal(result.desk_pushed === true, lands)
  git(root, ["fetch", "-q", "origin", "main"])
  assert.equal(git(root, ["ls-tree", "-r", "--name-only", "origin/main", "--", "track/outcome/proof.md"]), lands ? "track/outcome/proof.md" : "")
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

for (const [after, unread, fault] of [
  ["fetch", true, "an unreadable remote capture"],
  ["write-tree", false, "a built tree missing saved bytes"],
  ["write-tree", true, "an unreadable built tree"],
  ["push", true, "an unreadable published receipt"],
  ["push", false, "a published receipt missing saved bytes"],
]) {
  test(`publication refuses ${fault} without inventing success`, async () => {
    const { root, worktree } = await fixture()
    await fs.writeFile(path.join(worktree, "track/outcome/proof.md"), "proof\n")
    git(worktree, ["add", "track/outcome/proof.md"])
    const published = after === "push"
    let reached = false
    const refuseTree = (command, args, options) => {
      if (reached && args.includes("ls-tree") && args.includes("-r")) {
        reached = false
        return unread ? { status: null, stdout: "", stderr: "", error: { code: "ETIMEDOUT" } } : { status: 0, stdout: "", stderr: "" }
      }
      if (args.includes(after)) reached = true
      return spawnSync(command, args, options)
    }
    const result = publishCardCommit({ root: worktree, relPaths: ["track/outcome/proof.md"], message: "Save proof", defaultBranch: "main", spawnGit: refuseTree })
    assert.equal(result.ok, false)
    assert.equal(result.readback, published ? "unknown" : "absent")
    if (unread) assert.doesNotMatch(result.stderr, /differs|does not hold/u)
    else assert.match(result.stderr, published ? /does not hold/u : /differs/u)
    const remote = spawnSync("git", ["-C", root, "show", "origin/main:track/outcome/proof.md"], { encoding: "utf8" })
    assert.equal(remote.status === 0, published)
    assert.equal(git(worktree, ["show", ":track/outcome/proof.md"]), "proof")
  })
}

test("#4811: a timed-out card read in a feature worktree cannot prove a newer card", async () => {
  const { worktree } = await fixture()
  const file = "track/outcome/task.md"
  await fs.writeFile(path.join(worktree, file), "change\n")
  git(worktree, ["add", file])
  const spawnGit = (cmd, args, opts) => args.includes("ls-tree") && args.includes("HEAD")
    ? { status: null, error: { code: "ETIMEDOUT" } } : spawnSync(cmd, args, opts)
  const result = publishCardCommit({ root: worktree, relPaths: [file], keepNewer: [file], message: "Save card", defaultBranch: "main", spawnGit })
  assert.equal(result.readback, "absent")
  assert.match(result.stderr, /no readable entries for the cards/u)
  assert.equal(result.newer, undefined)
})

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
  ["list the caller's unstaged files", ["notes"], (args) => reads(args, "--ignore-submodules=dirty"), /git could not list the files to stage/u],
  ["list the files an exclusion leaves", ["notes", ":!notes/b.md"], (args, added, listed) => listed && reads(args, "--ignore-submodules=dirty"), /git could not list the files to stage/u],
  ["list what it staged", ["notes"], (args, added) => added && reads(args, "--raw"), /git could not list the staged changes/u],
  ["look again for files left unstaged", ["notes"], (args, added) => added && reads(args, "--ignore-submodules=all"), /git could not list the files to stage/u],
  ["compare the folder with the default branch", ["notes"], (args) => reads(args, "--diff-filter=D"), /git diff gave no comparison of the saved folders with origin\/main/u],
]) test(`a save publishes nothing and says why when Git can't ${name}`, async () => {
  const { write, show, save } = await remoteFixture({ "notes/a.md": "a\n", "notes/b.md": "b\n" })
  await write("notes/a.md", "a2\n")
  let added = false
  let failed = false
  let listed = false
  const spawnGit = (command, args, options) => {
    if (fails(args, added, listed)) {
      failed = true
      return { status: 1, stdout: "", stderr: "refused" }
    }
    listed ||= args.includes("--raw") && args.includes("--cached")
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

for (const desk of ["", "desk"]) test(`a two-level task companion save after a move keeps neighboring files on a diverged worktree${desk ? " with a nested desk" : ""}`, async () => {
  const card = "---\nschema_version: 1\ntitle: Job\nstatus: processing\ncreated: 2026-01-01\nupdated: 2026-01-01\n---\n\n# Job\n"
  const { root, worktree, deskRoot, write, show, published, save } = await remoteFixture({
    "t/track.md": "---\ntitle: Track\n---\n\n# Track\n",
    "t/job/task.md": card,
    "t/job/notes.md": "before\n",
    "t/job/other.md": "neighbor\n",
  }, desk)
  await write("lane.md", "earlier local work\n")
  git(worktree, ["add", "."])
  git(worktree, ["commit", "-qm", "Earlier local work"])
  const moved = await moveTask({ deskRoot, input: { track: "t", slug: "job", to_slug: "work" }, schedulePush() {} })
  assert.equal(moved.status, "updated", JSON.stringify(moved))
  assert.equal(moved.desk_pushed, true, JSON.stringify(moved))
  await write("t/work/notes.md", "after\n")
  const answer = await save(["t/work/notes.md"])
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.equal(answer.desk_pushed, true)
  assert.equal(show("t/work/notes.md"), "after")
  assert.equal(show("t/work/other.md"), "neighbor")
  assert.equal(show("t/track.md"), "---\ntitle: Track\n---\n\n# Track")
  assert.ok(!published().some((file) => file.startsWith("t/job/")))
  assert.equal(git(worktree, ["show", `HEAD:${path.posix.join(desk, "lane.md")}`]), "earlier local work")
  assert.equal(git(worktree, ["show", `HEAD:${path.posix.join(desk, "t/work/notes.md")}`]), "after")
  git(root, ["pull", "-q", "origin", "main"])
  await push(root, (write) => write(path.posix.join(desk, "t/work/other.md"), "later writer\n"))
  const before = git(root, ["rev-parse", "origin/main"])
  await write("t/work/other.md", "my next edit\n")
  refused(await save(["t/work/other.md"]), "t/work/other.md")
  assert.equal(show("t/work/other.md"), "later writer")
  assert.equal(git(root, ["rev-parse", "origin/main"]), before)
})

for (const place of ["t", "t/work"]) test(`a two-level companion save refuses a real file at ${place}`, async () => {
  const { root, worktree, write, show, save } = await diverged({ "t/work/notes.md": "before\n" })
  await push(root, async (write) => {
    await removeTree(path.join(root, place))
    await write(place, "another session's file\n")
  })
  const before = git(root, ["rev-parse", "origin/main"])
  await write("t/work/notes.md", "after\n")
  const answer = await save(["t/work/notes.md"])
  refused(answer, place)
  assert.ok(answer.commit.reason.includes(`a file named ${place}, where this save needs a folder`), answer.commit.reason)
  assert.equal(git(root, ["rev-parse", "origin/main"]), before)
  assert.equal(show(place), "another session's file")
  assert.equal(git(worktree, ["show", ":t/work/notes.md"]), "after")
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

// #4521. Work committed by hand reaches the default branch as the same commit, or as a commit another clone made with the same text.
const landings = {
  "its own commits": ({ worktree }) => git(worktree, ["push", "-q", "origin", "HEAD:main"]),
  "another clone's commits": ({ root }, text) => push(root, (theirs) => theirs("a.md", text)),
}

// The steps finish a refused save, and what they leave behind doesn't stop the next one.
async function finishes({ write, show, save }, step) {
  follow(step)
  const kept = `${show("a.md")}\n`
  await write("a.md", `${kept}after\n`)
  const answer = await save(["a.md"])
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.equal(show("a.md"), `${kept}after`)
}

for (const [by, land] of Object.entries(landings)) {
  test(`#4521: an undo of work committed by hand and landed as ${by} stands after the commit is amended`, async () => {
    const fixture = await diverged({ "a.md": "a\n" })
    const { worktree, write, show, save, pushLatest } = fixture
    await write("a.md", "a\nbad\n")
    git(worktree, ["commit", "-qam", "Bad"])
    await land(fixture, "a\nbad\n")
    await pushLatest((theirs) => theirs("a.md", "a\n"))
    await write("a.md", "a2\nbad\n")
    git(worktree, ["commit", "-qa", "--amend", "-m", "Amended"])
    await write("a.md", "a2\nbad\nmore\n")
    const step = refused(await save(["a.md"]), "a.md")
    assert.equal(show("a.md"), "a")
    await finishes(fixture, step)
  })

  test(`#4521: an undo of work committed by hand and landed as ${by} stands after a mixed reset`, async () => {
    const fixture = await diverged({ "a.md": "a\n" })
    const { worktree, write, show, save, pushLatest } = fixture
    for (const text of ["1\n", "1\nbad\n"]) {
      await write("a.md", text)
      git(worktree, ["commit", "-qam", "Mine"])
      await land(fixture, text)
    }
    await pushLatest((theirs) => theirs("a.md", "1\n"))
    const dropped = git(worktree, ["rev-parse", "HEAD"])
    git(worktree, ["reset", "-q", "HEAD~1"])
    await write("a.md", "1\nbad\nmore\n")
    if (by === "another clone's commits") {
      const held = git(worktree, ["rev-parse", "HEAD"])
      const unknownAncestry = (command, args, options) => args.includes("--is-ancestor") && args.at(-2) === held && args.at(-1) === dropped
        ? { status: null, stdout: "", stderr: "" }
        : spawnSync(command, args, options)
      const unknown = await save(["a.md"], { spawnGit: unknownAncestry })
      assert.equal(unknown.status, "commit_failed", JSON.stringify(unknown))
      assert.match(unknown.commit.reason, /Git gave no history/u)
      assert.equal(show("a.md"), "1")
    }
    const step = refused(await save(["a.md"]), "a.md")
    assert.equal(show("a.md"), "1")
    await finishes(fixture, step)
  })
}

test("#4521: staging the other clone's undo after an amend takes it in before saving", async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  const { worktree, write, show, save, pushLatest } = fixture
  await write("a.md", "a\nbad\n")
  git(worktree, ["commit", "-qam", "Bad"])
  await landings["its own commits"](fixture)
  await pushLatest((theirs) => theirs("a.md", "a\n"))
  await write("a.md", "a2\nbad\n")
  git(worktree, ["commit", "-qa", "--amend", "-m", "Amended"])
  git(worktree, ["fetch", "-q", "origin"])
  git(worktree, ["restore", "--source=origin/main", "--staged", "--worktree", "--", "a.md"])
  await write("a.md", "a\nmore\n")
  const answer = await save(["a.md"])
  assert.equal(answer.status, "committed", JSON.stringify(answer))
  assert.equal(show("a.md"), "a\nmore")
})

for (const missing of ["HEAD reflog", "branch reflog", "dropped history"]) test(`#4521: an unreadable ${missing} refuses a save after an amend and preserves the other clone's undo`, async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  const { worktree, write, show, save, pushLatest } = fixture
  await write("a.md", "a\nbad\n")
  git(worktree, ["commit", "-qam", "Bad"])
  await landings["its own commits"](fixture)
  await pushLatest((theirs) => theirs("a.md", "a\n"))
  await write("a.md", "a2\nbad\n")
  git(worktree, ["commit", "-qa", "--amend", "-m", "Amended"])
  await write("a.md", "a2\nbad\nmore\n")
  let refusedReads = 0
  const unreadable = (command, args, options) => {
    const fails = missing === "dropped history"
      ? args.includes("--ignore-missing") && args.includes("-c")
      : args.includes("--walk-reflogs") && args.includes(missing === "HEAD reflog" ? "HEAD" : "refs/heads/save-lane")
    if (fails) {
      refusedReads += 1
      return { status: null, stdout: "", stderr: "History unavailable" }
    }
    return spawnSync(command, args, options)
  }
  const answer = await save(["a.md"], { spawnGit: unreadable })
  assert.ok(refusedReads > 0)
  assert.equal(answer.status, "commit_failed", JSON.stringify(answer))
  assert.match(answer.commit.reason, /Git gave no history/u)
  assert.equal(show("a.md"), "a")
  assert.equal(await fs.readFile(path.join(worktree, "a.md"), "utf8"), "a2\nbad\nmore\n")
})

test("#4521: a save that was cut off before it landed doesn't take in the same text somebody else pushes", async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  const { worktree, write, show, save, pushLatest } = fixture
  await write("a.md", "a\ntheirs\n")
  assert.notEqual((await save(["a.md"], { spawnGit: cutOffAnswer(false) })).status, "committed")
  assert.equal(show("a.md"), "a")
  await pushLatest((theirs) => theirs("a.md", "a\ntheirs\n"))
  git(worktree, ["reset", "-q", "--hard"])
  await write("a.md", "a\nmine\n")
  git(worktree, ["commit", "-qam", "Mine"])
  await write("a.md", "a\nmine\nmore\n")
  const step = refused(await save(["a.md"]), "a.md")
  assert.equal(show("a.md"), "a\ntheirs")
  await finishes(fixture, step)
})

for (const [kind, fixtureOf] of Object.entries({ "with commits of its own": diverged, "that follows its saves": remoteFixture })) {
  for (const [mode, next] of [["--mixed", "2\n"], ["--hard", "a\n2\n"]]) {
    test(`#4521: after git reset ${mode} of a save on a branch ${kind}, it saves or says that only this branch's own save is newer`, async () => {
      const fixture = await fixtureOf({ "a.md": "a\n" })
      const { worktree, write, show, save } = fixture
      await write("a.md", "1\n")
      assert.equal((await save(["a.md"])).status, "committed")
      git(worktree, ["reset", "-q", mode, "HEAD~1"])
      await write("a.md", next)
      const answer = await save(["a.md"])
      if (answer.status === "committed") {
        assert.equal(show("a.md"), next.trim())
        return
      }
      const step = refused(answer, "a.md")
      assert.match(answer.commit.reason, /only this branch's own save is newer/u)
      assert.doesNotMatch(answer.commit.reason, /another session|somebody/u)
      assert.equal(show("a.md"), "1")
      await finishes(fixture, step)
    })
  }
}

const moves = {
  "amended, then left for a new branch": async ({ worktree, write }) => {
    await write("a.md", "a2\nbad\n")
    git(worktree, ["commit", "-qa", "--amend", "-m", "Amended"])
    git(worktree, ["switch", "-q", "-c", "next"])
    return worktree
  },
  "reset, and the branch is checked out in a new worktree": async ({ root, worktree }) => {
    git(worktree, ["reset", "-q", "--hard", "HEAD~1"])
    git(root, ["worktree", "remove", worktree])
    git(root, ["worktree", "add", "-q", worktree, "save-lane"])
    return worktree
  },
  "rebased away": async ({ worktree }) => {
    git(worktree, ["rebase", "-q", "--onto", "HEAD~1", "HEAD"])
    git(worktree, ["reset", "-q", "--keep", "HEAD"])
    return worktree
  },
}
for (const [how, move] of Object.entries(moves)) test(`#4521: an undo of work committed by hand stands after the commit is ${how}`, async () => {
  const fixture = await diverged({ "a.md": "a\n" })
  const { worktree, write, show, save, pushLatest } = fixture
  await write("a.md", "a\nbad\n")
  git(worktree, ["commit", "-qam", "Bad"])
  git(worktree, ["push", "-q", "origin", "HEAD:main"])
  await pushLatest((theirs) => theirs("a.md", "a\n"))
  await move(fixture)
  await write("a.md", "a2\nbad\nmore\n")
  refused(await save(["a.md"]), "a.md")
  assert.equal(show("a.md"), "a")
})

test("#4521: a save where nothing was reset or amended searches no history", async () => {
  const { root, worktree, write, save } = await remoteFixture({ "a.md": "a\n", "b.md": "b\n" })
  const searches = []
  const spawnGit = (command, args, options) => {
    if (args.includes("--topo-order") || (args.includes("merge-base") && !args.includes("--is-ancestor"))) searches.push(args.join(" "))
    return spawnSync(command, args, options)
  }
  const saves = async (text) => {
    await write("a.md", text)
    const answer = await save(["a.md"], { spawnGit })
    assert.equal(answer.status, "committed", JSON.stringify(answer))
  }
  await saves("1\n")
  await saves("2\n")
  await write("b.md", "mine\n")
  git(worktree, ["commit", "-qam", "By hand"])
  await saves("3\n")
  git(root, ["pull", "-q", "origin", "main"])
  await push(root, (theirs) => theirs("b.md", "theirs\n"))
  git(worktree, ["fetch", "-q", "origin"])
  git(worktree, ["merge", "-q", "--no-edit", "-X", "theirs", "origin/main"])
  await saves("4\n")
  assert.deepEqual(searches, [])
})
}

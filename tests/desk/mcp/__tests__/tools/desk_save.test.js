import { existsSync } from "node:fs"
import { createHash } from "node:crypto"
// desk_save — commits files written directly with Write/Edit, not through a
// structured Desk tool.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { promises as fs } from "node:fs"
import { spawnSync } from "node:child_process"
import { desk_save } from "../../../../../plugins/desk/mcp/src/tools/desk-save.js"
import { whyNotSaved, ignoredUnder } from "../../../../../plugins/desk/mcp/src/util/git-stage.js"
import { mkTempDeskRoot } from "./_helpers.js"
import { notCommitted, routedPaths } from "./_route_around.js"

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

function commitCount(root) {
  const result = spawnSync("git", ["-C", root, "log", "--oneline"], { encoding: "utf8" })
  if (result.status !== 0) return 0 // no commits yet at all
  return result.stdout.trim() === "" ? 0 : result.stdout.trim().split("\n").length
}

test("desk_save stages and commits exactly the given path", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  await fs.writeFile(path.join(root, "notes.md"), "Hand-written notes.\n", "utf8")

  const result = await desk_save({
    deskRoot: root,
    input: { paths: ["notes.md"], message: "save planning notes" },
    schedulePush: () => {},
  })

  assert.equal(result.status, "committed", JSON.stringify(result))
  assert.equal(result.commit, undefined, "no commit field on a normal, silent success")
  assert.equal(gitStatus(root), "")
  assert.equal(lastCommitMessage(root), "save planning notes")
  assert.deepEqual(lastCommitFiles(root), ["notes.md"])
})

test("desk_save names the files it wrote to the search, so the next search reads them", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  const named = []
  await desk_save({
    deskRoot: root,
    input: { files: [{ path: "planning/spec.md", content: "Spec.\n" }], message: "save a spec" },
    search: { noteChange: (changed) => named.push(changed) },
    schedulePush: () => {},
  })
  assert.deepEqual(named, [path.join("planning", "spec.md")])
})

test("desk_save commits several paths together as one commit", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  await fs.mkdir(path.join(root, "planning"), { recursive: true })
  await fs.writeFile(path.join(root, "planning", "spec.md"), "Spec.\n", "utf8")
  await fs.writeFile(path.join(root, "planning", "plan.md"), "Plan.\n", "utf8")

  const result = await desk_save({
    deskRoot: root,
    input: { paths: ["planning/spec.md", "planning/plan.md"], message: "save spec and plan" },
    schedulePush: () => {},
  })

  assert.equal(result.status, "committed", JSON.stringify(result))
  assert.equal(commitCount(root), 1)
  assert.deepEqual(
    lastCommitFiles(root),
    ["planning/plan.md", "planning/spec.md"],
  )
})

test("desk_save reports nothing_to_commit for a path that was never written, and creates no commit", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  await fs.writeFile(path.join(root, "seed.md"), "seed\n", "utf8")
  await spawnSync("git", ["-C", root, "add", "--", "seed.md"], { encoding: "utf8" })
  await spawnSync("git", ["-C", root, "commit", "-q", "-m", "seed"], { encoding: "utf8" })
  const before = commitCount(root)
  const calls = []
  const schedulePush = (opts) => calls.push(opts)

  const result = await desk_save({
    deskRoot: root,
    input: { paths: ["never-written.md"], message: "save nothing" },
    schedulePush,
  })

  assert.equal(result.status, "nothing_to_commit", JSON.stringify(result))
  assert.equal(result.commit, undefined, JSON.stringify(result))
  assert.equal(commitCount(root), before, "no empty commit was created")
  assert.equal(gitStatus(root), "")
  assert.equal(calls.length, 0, "schedulePush is never called when there is nothing to commit")
})

test("desk_save reports nothing_to_commit for a path that is already committed and unchanged", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  await fs.writeFile(path.join(root, "notes.md"), "Hand-written notes.\n", "utf8")
  const first = await desk_save({ deskRoot: root, input: { paths: ["notes.md"], message: "save notes" }, schedulePush: () => {} })
  assert.equal(first.status, "committed", JSON.stringify(first))
  const before = commitCount(root)

  const result = await desk_save({
    deskRoot: root,
    input: { paths: ["notes.md"], message: "save notes again" },
  })

  assert.equal(result.status, "nothing_to_commit", JSON.stringify(result))
  assert.equal(commitCount(root), before, "no empty commit was created")
})

test("desk_save refuses a path outside the resolved --person write prefix", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  await fs.mkdir(path.join(root, "desks", "bob"), { recursive: true })
  await fs.writeFile(path.join(root, "desks", "bob", "x.md"), "bob's file\n", "utf8")

  await assert.rejects(
    () => desk_save({
      deskRoot: root,
      person: "alex",
      input: { paths: ["desks/bob/x.md"], message: "m" },
    }),
    /outside the resolved write prefix/,
  )
  assert.equal(gitStatus(root).trim(), "?? desks/", "nothing was staged or committed by the refused call")
})

test("desk_save commits a path inside the resolved --person write prefix", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  await fs.mkdir(path.join(root, "desks", "alex"), { recursive: true })
  await fs.writeFile(path.join(root, "desks", "alex", "notes.md"), "alex's notes\n", "utf8")

  const result = await desk_save({
    deskRoot: root,
    person: "alex",
    input: { paths: ["desks/alex/notes.md"], message: "save alex's notes" },
    schedulePush: () => {},
  })

  assert.equal(result.status, "committed", JSON.stringify(result))
  assert.deepEqual(lastCommitFiles(root), ["desks/alex/notes.md"])
})

test("desk_save commits only its own paths, leaving another process's staged, unrelated file untouched (TOCTOU)", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  await fs.writeFile(path.join(root, "notes.md"), "Hand-written notes.\n", "utf8")

  // Simulates another process staging an unrelated path in the window
  // between desk_save's own check and its stage/commit.
  await fs.writeFile(path.join(root, "unrelated.txt"), "another process's work\n")
  spawnSync("git", ["-C", root, "add", "--", "unrelated.txt"], { encoding: "utf8" })

  const result = await desk_save({
    deskRoot: root,
    input: { paths: ["notes.md"], message: "save notes" },
    schedulePush: () => {},
  })

  assert.equal(result.status, "committed", JSON.stringify(result))
  assert.deepEqual(lastCommitFiles(root), ["notes.md"])
  const status = gitStatus(root)
  assert.match(status, /^A  unrelated\.txt$/m, "the unrelated path is still staged, not swept into this commit")
})

// https://github.com/ourostack/desk/issues/414: a deletion or rename already staged with `git rm` or `git mv` was "nothing to commit".
test("desk_save commits a staged deletion and a staged rename at listed paths", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  const git = (args) => {
    const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" })
    assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`)
  }
  for (const name of ["gone.md", "old.md", "edited.md", "other.md"]) await fs.writeFile(path.join(root, name), `${name}\n`, "utf8")
  git(["add", "--", "gone.md", "old.md", "edited.md", "other.md"])
  git(["commit", "-q", "-m", "seed"])
  git(["rm", "-q", "--", "gone.md"])
  git(["mv", "old.md", "new.md"])
  await fs.writeFile(path.join(root, "edited.md"), "edited\n", "utf8")
  // Another session's staged work, at a path this call does not list.
  await fs.writeFile(path.join(root, "other.md"), "another session\n", "utf8")
  git(["add", "--", "other.md"])

  const result = await desk_save({
    deskRoot: root,
    input: { paths: ["gone.md", "old.md", "new.md", "edited.md"], message: "remove and rename" },
    schedulePush: () => {},
  })

  assert.equal(result.status, "committed", JSON.stringify(result))
  const shown = spawnSync("git", ["-C", root, "show", "--name-status", "--no-renames", "--format=", "HEAD"], { encoding: "utf8" })
  assert.deepEqual(shown.stdout.trim().split("\n").sort(), ["A\tnew.md", "D\tgone.md", "D\told.md", "M\tedited.md"])
  assert.equal(gitStatus(root), "M  other.md\n", "the path the call did not list stays staged")

  // Only a staged change at the listed paths, with nothing unstaged anywhere among them.
  git(["rm", "-q", "--", "edited.md"])
  const deletion = await desk_save({ deskRoot: root, input: { paths: ["edited.md"], message: "remove edited" }, schedulePush: () => {} })
  assert.equal(deletion.status, "committed", JSON.stringify(deletion))
  assert.deepEqual(lastCommitFiles(root), ["edited.md"])
})

// A staged rename committed by one side only either keeps both files (new name listed) or deletes the file on the remote while
// its content stays behind, staged and unpushed (old name listed). Like a tidy, desk_save refuses and names the other side.
for (const [listed, missing] of [["new.md", "old.md"], ["old.md", "new.md"]]) {
  test(`desk_save refuses a staged rename when only ${listed} is listed, and names ${missing}`, async () => {
    const root = await mkTempDeskRoot()
    initGit(root)
    await fs.writeFile(path.join(root, "old.md"), "content\n", "utf8")
    spawnSync("git", ["-C", root, "add", "--", "old.md"], { encoding: "utf8" })
    spawnSync("git", ["-C", root, "commit", "-q", "-m", "seed"], { encoding: "utf8" })
    spawnSync("git", ["-C", root, "mv", "old.md", "new.md"], { encoding: "utf8" })

    await assert.rejects(
      desk_save({ deskRoot: root, input: { paths: [listed], message: "half a move" }, schedulePush: () => { throw new Error("must not push") } }),
      new RegExp(`add ${missing.replace(".", "\\.")} to \`paths\`: a move is committed with both its old and its new path`, "u"),
    )
    assert.equal(commitCount(root), 1, "nothing was committed")
    assert.equal(gitStatus(root), "R  old.md -> new.md\n", "the staged move is left as it was")
  })
}

test("desk_save commits a staged rename listed by both paths, inside a listed folder", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  await fs.mkdir(path.join(root, "notes"), { recursive: true })
  await fs.writeFile(path.join(root, "notes", "old.md"), "content\n", "utf8")
  spawnSync("git", ["-C", root, "add", "--", "notes"], { encoding: "utf8" })
  spawnSync("git", ["-C", root, "commit", "-q", "-m", "seed"], { encoding: "utf8" })
  spawnSync("git", ["-C", root, "mv", "notes/old.md", "notes/new.md"], { encoding: "utf8" })

  const both = await desk_save({ deskRoot: root, input: { paths: ["notes/old.md", "./notes/new.md"], message: "rename" }, schedulePush: () => {} })
  assert.equal(both.status, "committed", JSON.stringify(both))
  assert.equal(gitStatus(root), "")

  spawnSync("git", ["-C", root, "mv", "notes/new.md", "notes/newer.md"], { encoding: "utf8" })
  const folder = await desk_save({ deskRoot: root, input: { paths: ["notes/"], message: "rename again" }, schedulePush: () => {} })
  assert.equal(folder.status, "committed", JSON.stringify(folder))
  assert.equal(gitStatus(root), "")

  spawnSync("git", ["-C", root, "mv", "notes/newer.md", "notes/newest.md"], { encoding: "utf8" })
  const whole = await desk_save({ deskRoot: root, input: { paths: ["."], message: "rename once more" }, schedulePush: () => {} })
  assert.equal(whole.status, "committed", JSON.stringify(whole))
  assert.equal(gitStatus(root), "")
  assert.equal(commitCount(root), 4)
})

test("desk_save reports a failure when git cannot list the staged changes before committing", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  await fs.writeFile(path.join(root, "notes.md"), "notes\n", "utf8")
  const spawnGit = (cmd, args, opts) => (args.includes("-M") ? { status: 1, stdout: "", stderr: "diff boom" } : spawnSync(cmd, args, opts))
  const result = await desk_save({ deskRoot: root, input: { paths: ["notes.md"], message: "save" }, spawnGit, schedulePush: () => {} })
  const { next, ...answer } = result
  assert.match(next, /^The change is on disk but not committed, and Desk will not finish it from here: read back with commit\.route_around\.steps step 1/u)
  assert.deepEqual({ ...answer, commit: notCommitted(answer.commit) }, { status: "nothing_to_commit", commit: { status: "failed", reason: "git could not list the staged changes: its call failed or was cut off" } })
  assert.equal(commitCount(root), 0)
})

test("desk_save says why it saved nothing when nothing is unstaged at the paths and git cannot list what is staged", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  await fs.writeFile(path.join(root, "notes.md"), "notes\n", "utf8")
  spawnSync("git", ["-C", root, "add", "--", "notes.md"], { encoding: "utf8" })
  spawnSync("git", ["-C", root, "commit", "-q", "-m", "seed"], { encoding: "utf8" })
  const spawnGit = (cmd, args, opts) => (args.includes("--cached") ? { status: 1, stdout: "", stderr: "diff boom" } : spawnSync(cmd, args, opts))
  const result = await desk_save({ deskRoot: root, input: { paths: ["notes.md"], message: "save" }, spawnGit, schedulePush: () => {} })
  assert.equal(result.status, "nothing_to_commit")
  assert.equal(result.commit.reason, "git could not list the staged changes: its call failed or was cut off")
  assert.equal(commitCount(root), 1)
})

test("desk_save reports a commit failure as commit_failed with the reason, and creates no commit", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  await fs.writeFile(path.join(root, "notes.md"), "Hand-written notes.\n", "utf8")
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("commit")) return { status: 1, stdout: "", stderr: "commit boom" }
    return spawnSync(cmd, args, opts)
  }
  const calls = []
  const schedulePush = (opts) => calls.push(opts)

  const result = await desk_save({
    deskRoot: root,
    input: { paths: ["notes.md"], message: "save notes" },
    spawnGit,
    schedulePush,
  })

  assert.equal(result.status, "commit_failed")
  assert.deepEqual(notCommitted(result.commit), { status: "failed", reason: "commit boom" })
  assert.deepEqual(routedPaths(result.commit.route_around), ["notes.md"])
  assert.equal(commitCount(root), 0)
  assert.equal(calls.length, 0, "schedulePush is never called after a commit failure")
})

test("desk_save reports a staging failure as nothing_to_commit with the reason", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  await fs.writeFile(path.join(root, "notes.md"), "Hand-written notes.\n", "utf8")
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("add")) return { status: 1, stdout: "", stderr: "add boom" }
    return spawnSync(cmd, args, opts)
  }
  const calls = []
  const schedulePush = (opts) => calls.push(opts)

  const result = await desk_save({
    deskRoot: root,
    input: { paths: ["notes.md"], message: "save notes" },
    spawnGit,
    schedulePush,
  })

  assert.equal(result.status, "nothing_to_commit")
  assert.deepEqual(notCommitted(result.commit), { status: "failed", reason: "add boom" })
  assert.equal(calls.length, 0, "schedulePush is never called after a staging failure")
})

test("desk_save reports nothing_to_commit on a non-Git desk", async () => {
  const root = await mkTempDeskRoot()
  await fs.writeFile(path.join(root, "notes.md"), "Hand-written notes.\n", "utf8")
  const calls = []
  const schedulePush = (opts) => calls.push(opts)

  const result = await desk_save({
    deskRoot: root,
    input: { paths: ["notes.md"], message: "save notes" },
    schedulePush,
  })

  assert.equal(result.status, "nothing_to_commit")
  assert.equal(result.commit, undefined)
  assert.equal(calls.length, 0, "schedulePush is never called on a non-Git desk")
})

for (const [name, failure, cause] of [
  ["a Git error", () => ({ status: 128, stdout: "", stderr: "fatal: detected dubious ownership" }), /dubious ownership/u],
  ["an exit without stderr", () => ({ status: 1, stdout: "", stderr: "" }), /status 1/u],
  ["a timeout", () => ({ status: null, stdout: "", stderr: "", error: Object.assign(new Error("query timed out"), { code: "ETIMEDOUT" }) }), /ETIMEDOUT/u],
  ["missing Git", () => ({ status: null, stdout: "", stderr: "", error: Object.assign(new Error("spawn git ENOENT"), { code: "ENOENT" }) }), /ENOENT/u],
  ["a signal", () => ({ status: null, stdout: "", stderr: "", signal: "SIGTERM" }), /SIGTERM/u],
  ["an unexpected answer", () => ({ status: 0, stdout: "maybe\n", stderr: "" }), /unexpected.*maybe/u],
  ["a thrown error", () => { throw new Error("query failed to start") }, /query failed to start/u],
]) {
  test(`desk_save reports a failed repository query caused by ${name}`, async () => {
    const root = await mkTempDeskRoot()
    initGit(root)
    await fs.writeFile(path.join(root, "notes.md"), "Hand-written notes.\n")
    const calls = []
    let queried = 0
    const spawnGit = (cmd, args, opts) => {
      calls.push(args)
      if (args.includes("--is-inside-work-tree")) {
        queried += 1
        return failure()
      }
      return spawnSync(cmd, args, opts)
    }
    const pushes = []
    const result = await desk_save({
      deskRoot: root,
      input: { paths: ["notes.md"], message: "save notes" },
      spawnGit,
      schedulePush: (opts) => pushes.push(opts),
    })
    assert.ok(queried > 0)
    assert.equal(result.status, "commit_failed", JSON.stringify(result))
    assert.equal(result.commit.status, "failed")
    assert.match(result.commit.reason, /repository/u)
    assert.match(result.commit.reason, cause)
    assert.ok(result.next, "the failure gives recovery guidance")
    assert.equal(calls.some((args) => args.includes("add") || args.includes("commit")), false)
    assert.equal(commitCount(root), 0)
    assert.equal(gitStatus(root).trim(), "?? notes.md")
    assert.equal(await fs.readFile(path.join(root, "notes.md"), "utf8"), "Hand-written notes.\n")
    assert.equal(pushes.length, 0)
  })
}

for (const input of [
  { files: [{ path: "notes.md", content: "Hand-written notes.\n" }] },
  { paths: ["notes.md"], tidy: true },
]) {
  test(`desk_save keeps ${input.files ? "supplied files" : "tidy changes"} on disk when the repository query fails`, async () => {
    const root = await mkTempDeskRoot()
    initGit(root)
    if (!input.files) await fs.writeFile(path.join(root, "notes.md"), "Hand-written notes.\n")
    const result = await desk_save({
      deskRoot: root,
      input: { ...input, message: "save notes" },
      spawnGit: (cmd, args, opts) => args.includes("--is-inside-work-tree")
        ? { status: 128, stdout: "", stderr: "fatal: bad config" }
        : spawnSync(cmd, args, opts),
      schedulePush: () => assert.fail("a failed save must not push"),
    })
    assert.equal(result.status, "commit_failed", JSON.stringify(result))
    assert.match(result.commit.reason, /bad config/u)
    assert.equal(commitCount(root), 0)
    assert.equal(gitStatus(root).trim(), "?? notes.md")
    assert.equal(await fs.readFile(path.join(root, "notes.md"), "utf8"), "Hand-written notes.\n")
  })
}

test("desk_save still writes supplied files on a non-Git desk", async () => {
  const root = await mkTempDeskRoot()
  const result = await desk_save({
    deskRoot: root,
    input: { files: [{ path: "notes.md", content: "Hand-written notes.\n" }], message: "save notes" },
    schedulePush: () => assert.fail("a non-Git save must not push"),
  })
  assert.deepEqual(result, { status: "nothing_to_commit" })
  assert.equal(await fs.readFile(path.join(root, "notes.md"), "utf8"), "Hand-written notes.\n")
})

test("desk_save keeps the non-Git answer when Git discovery stops at a filesystem boundary", async () => {
  const root = await mkTempDeskRoot()
  const result = await desk_save({
    deskRoot: root,
    input: { paths: ["notes.md"], message: "save notes" },
    spawnGit: (cmd, args, opts) => args.includes("--is-inside-work-tree")
      ? { status: 128, stdout: "", stderr: "fatal: not a git repository (or any parent up to mount point /mount)\nStopping at filesystem boundary (GIT_DISCOVERY_ACROSS_FILESYSTEM not set).\n" }
      : spawnSync(cmd, args, opts),
    schedulePush: () => assert.fail("a non-Git save must not push"),
  })
  assert.deepEqual(result, { status: "nothing_to_commit" })
})

test("desk_save leaves a staged tidy move intact when the repository query fails", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  await desk_save({ deskRoot: root, input: { files: [{ path: "notes.md", content: "notes\n" }], message: "seed" }, schedulePush: () => {} })
  assert.equal(spawnSync("git", ["-C", root, "mv", "notes.md", "moved.md"]).status, 0)
  const before = gitStatus(root)
  const result = await desk_save({
    deskRoot: root,
    input: { paths: ["notes.md", "moved.md"], tidy: true, message: "move notes" },
    spawnGit: (cmd, args, opts) => args.includes("--is-inside-work-tree")
      ? { status: 128, stdout: "", stderr: "fatal: bad config" }
      : spawnSync(cmd, args, opts),
    schedulePush: () => assert.fail("a failed save must not push"),
  })
  assert.equal(result.status, "commit_failed", JSON.stringify(result))
  assert.equal(gitStatus(root), before)
  assert.equal(commitCount(root), 1)
  assert.equal(await fs.readFile(path.join(root, "moved.md"), "utf8"), "notes\n")
})

test("desk_save reports an actual repository query failure instead of trusting cached Git metadata", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  const config = await fs.readFile(path.join(root, ".git", "config"))
  await fs.writeFile(path.join(root, ".git", "config"), "[broken\n")
  const result = await desk_save({
    deskRoot: root,
    input: { files: [{ path: "notes.md", content: "Hand-written notes.\n" }], message: "save notes" },
    schedulePush: () => assert.fail("a failed save must not push"),
  })
  assert.equal(result.status, "commit_failed", JSON.stringify(result))
  assert.match(result.commit.reason, /bad config/u)
  assert.ok(result.next)
  assert.equal(await fs.readFile(path.join(root, "notes.md"), "utf8"), "Hand-written notes.\n")
  assert.equal(existsSync(path.join(root, ".git", "index")), false, "nothing was staged")
  await fs.writeFile(path.join(root, ".git", "config"), config)
  assert.equal(commitCount(root), 0)
  assert.equal(gitStatus(root).trim(), "?? notes.md")
})

for (const damage of ["HEAD", "gitfile"]) {
  test(`desk_save does not call a damaged ${damage} a non-Git desk`, async () => {
    const root = await mkTempDeskRoot()
    initGit(root)
    if (damage === "HEAD") await fs.writeFile(path.join(root, ".git", "HEAD"), "broken\n")
    else {
      await fs.rename(path.join(root, ".git"), path.join(root, "git-metadata"))
      await fs.writeFile(path.join(root, ".git"), "gitdir: missing-metadata\n")
    }
    await fs.writeFile(path.join(root, "notes.md"), "Hand-written notes.\n")
    const result = await desk_save({
      deskRoot: root,
      input: { paths: ["notes.md"], message: "save notes" },
      schedulePush: () => assert.fail("a failed save must not push"),
    })
    assert.equal(result.status, "commit_failed", JSON.stringify(result))
    assert.match(result.commit.reason, damage === "HEAD" ? /not a git repository/u : /valid repository/u)
    assert.ok(result.next)
    assert.equal(await fs.readFile(path.join(root, "notes.md"), "utf8"), "Hand-written notes.\n")
  })
}

test("desk_save schedules a push after a successful commit", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  await fs.writeFile(path.join(root, "notes.md"), "Hand-written notes.\n", "utf8")
  const calls = []
  const schedulePush = (opts) => calls.push(opts)

  const result = await desk_save({
    deskRoot: root,
    input: { paths: ["notes.md"], message: "save notes" },
    schedulePush,
  })

  assert.equal(result.status, "committed", JSON.stringify(result))
  assert.equal(calls.length, 1, "schedulePush is called exactly once")
  assert.deepEqual(calls[0], { root })
})

test("desk_save accepts `paths` sent as a JSON-encoded array string", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  await fs.writeFile(path.join(root, "notes.md"), "Hand-written notes.\n", "utf8")

  const result = await desk_save({
    deskRoot: root,
    input: { paths: JSON.stringify(["notes.md"]), message: "save notes" },
    schedulePush: () => {},
  })

  assert.equal(result.status, "committed", JSON.stringify(result))
  assert.deepEqual(lastCommitFiles(root), ["notes.md"])
})

test("desk_save rejects malformed input without touching the working tree", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  await fs.writeFile(path.join(root, "notes.md"), "Hand-written notes.\n", "utf8")

  await assert.rejects(() => desk_save({ deskRoot: root }), /paths.*non-empty array/)
  await assert.rejects(() => desk_save({ deskRoot: root, input: {} }), /paths.*non-empty array/)
  await assert.rejects(() => desk_save({ deskRoot: root, input: { paths: [] } }), /paths.*non-empty array/)
  await assert.rejects(() => desk_save({ deskRoot: root, input: { paths: [""] } }), /paths.*non-empty array/)
  await assert.rejects(() => desk_save({ deskRoot: root, input: { paths: [123] } }), /paths.*non-empty array/)
  await assert.rejects(() => desk_save({ deskRoot: root, input: { paths: "not json" } }), /paths.*non-empty array/)
  await assert.rejects(() => desk_save({ deskRoot: root, input: { paths: ["notes.md"] } }), /message.*required/)
  await assert.rejects(() => desk_save({ deskRoot: root, input: { paths: ["notes.md"], message: 5 } }), /message.*required/)

  assert.equal(gitStatus(root).trim(), "?? notes.md", "no rejected call staged or committed anything")
})

test("desk_save commits the listed paths that changed and reports an ignored generated path as unsaved, not unchanged", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  await fs.writeFile(path.join(root, ".gitignore"), "*.log\n", "utf8")
  spawnSync("git", ["-C", root, "add", ".gitignore"])
  spawnSync("git", ["-C", root, "commit", "-q", "-m", "init"])
  await fs.writeFile(path.join(root, "notes.md"), "Notes.\n", "utf8")
  await fs.writeFile(path.join(root, "report.log"), "generated\n", "utf8")
  const result = await desk_save({ deskRoot: root, input: { paths: ["notes.md", "report.log"], message: "save notes" }, schedulePush: () => {} })
  assert.equal(result.status, "committed", JSON.stringify(result))
  assert.deepEqual(lastCommitFiles(root), ["notes.md"])
  assert.equal(result.unchanged_paths, undefined)
  assert.equal(result.partial, true)
  assert.deepEqual(result.unsaved_paths, [{ path: "report.log", reason: "ignored" }])
  assert.match(result.desk_note, /did not commit the paths in unsaved_paths/)
  assert.doesNotMatch(result.desk_note, /is not on the remote/)
})

test("desk_save tells a genuinely unchanged tracked file from an ignored or missing path", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  await fs.writeFile(path.join(root, ".gitignore"), "*.log\n", "utf8")
  await fs.writeFile(path.join(root, "kept.md"), "Kept.\n", "utf8")
  spawnSync("git", ["-C", root, "add", ".gitignore", "kept.md"])
  spawnSync("git", ["-C", root, "commit", "-q", "-m", "init"])
  await fs.writeFile(path.join(root, "notes.md"), "Notes.\n", "utf8")
  await fs.writeFile(path.join(root, "a.log"), "generated\n", "utf8")
  const mixed = await desk_save({ deskRoot: root, input: { paths: ["notes.md", "kept.md", "a.log", "typo.md"], message: "mixed" }, schedulePush: () => {} })
  assert.equal(mixed.status, "committed", JSON.stringify(mixed))
  assert.deepEqual(lastCommitFiles(root), ["notes.md"])
  assert.deepEqual(mixed.unchanged_paths, ["kept.md"])
  assert.deepEqual(mixed.unsaved_paths, [{ path: "a.log", reason: "ignored" }, { path: "typo.md", reason: "not_in_git" }])

  const only = await desk_save({ deskRoot: root, input: { paths: ["a.log"], message: "only ignored" }, schedulePush: () => {} })
  assert.equal(only.status, "nothing_to_commit", JSON.stringify(only))
  assert.deepEqual(only.unsaved_paths, [{ path: "a.log", reason: "ignored" }])

  const glob = await desk_save({ deskRoot: root, input: { paths: ["ke*.md"], message: "glob" }, schedulePush: () => {} })
  assert.equal(glob.status, "nothing_to_commit", JSON.stringify(glob))
  assert.equal(glob.unchanged_paths, undefined, "a glob is not the tracked file it matches")
  assert.deepEqual(glob.unsaved_paths, [{ path: "ke*.md", reason: "not_in_git" }])

  const clean = await desk_save({ deskRoot: root, input: { paths: ["kept.md"], message: "clean" }, schedulePush: () => {} })
  assert.deepEqual(clean, { status: "nothing_to_commit" })
})

test("whyNotSaved reads a glob lookalike literally and never calls an unexpected Git outcome a confident answer", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  await fs.writeFile(path.join(root, "kept.md"), "Kept.\n", "utf8")
  spawnSync("git", ["-C", root, "add", "kept.md"])
  spawnSync("git", ["-C", root, "commit", "-q", "-m", "init"])
  assert.equal(whyNotSaved(root, "kept.md", spawnSync), null)
  assert.equal(whyNotSaved(root, "ke*.md", spawnSync), "not_in_git", "a glob is not the tracked file it matches")

  const outcome = (subcommand, result) => (_git, args, options) => (args.includes(subcommand) ? result : spawnSync("git", args, options))
  for (const result of [{ status: 128, stdout: "", stderr: "fatal" }, { status: null, signal: "SIGKILL", stdout: "", stderr: "" }, { status: null, error: Object.assign(new Error("spawn"), { code: "ETIMEDOUT" }), stdout: "", stderr: "" }]) {
    assert.equal(whyNotSaved(root, "kept.md", outcome("ls-files", result)), "unknown")
    assert.equal(whyNotSaved(root, "nope.md", outcome("check-ignore", result)), "unknown")
  }
})

test("desk_save commits nothing and says so when Git cannot tell whether a path is tracked or ignored", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  await fs.writeFile(path.join(root, ".gitignore"), "*.log\n", "utf8")
  spawnSync("git", ["-C", root, "add", ".gitignore"])
  spawnSync("git", ["-C", root, "commit", "-q", "-m", "init"])
  await fs.writeFile(path.join(root, "notes.md"), "Notes.\n", "utf8")
  await fs.writeFile(path.join(root, "a.log"), "generated\n", "utf8")
  const before = spawnSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout
  const broken = (_git, args, options) => (args.includes("check-ignore") ? { status: 128, stdout: "", stderr: "fatal: boom" } : spawnSync("git", args, options))
  const mixed = await desk_save({ deskRoot: root, input: { paths: ["notes.md", "a.log"], message: "mixed" }, spawnGit: broken, schedulePush: () => {} })
  assert.equal(mixed.status, "commit_failed")
  assert.match(mixed.commit.reason, /could not tell whether a\.log/)
  assert.equal(mixed.unchanged_paths, undefined)
  assert.equal(mixed.unsaved_paths, undefined)
  assert.equal(spawnSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout, before, "nothing was committed")

  const only = await desk_save({ deskRoot: root, input: { paths: ["a.log"], message: "only" }, spawnGit: broken, schedulePush: () => {} })
  assert.equal(only.status, "commit_failed")
  assert.match(only.commit.reason, /could not tell whether a\.log/)
})

test("desk_save reports ignored files inside directory paths instead of calling the directory unchanged or wholly saved", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  await fs.writeFile(path.join(root, ".gitignore"), "*.log\nignored-sub/\nignored-dir/\n", "utf8")
  await fs.writeFile(path.join(root, ".git", "info", "exclude"), "*.secret\n", "utf8")
  await fs.writeFile(path.join(root, "kept.md"), "Kept.\n", "utf8")
  await fs.mkdir(path.join(root, "evidence", "nested"), { recursive: true })
  await fs.mkdir(path.join(root, "evidence", "ignored-sub"), { recursive: true })
  await fs.mkdir(path.join(root, "clean-dir"), { recursive: true })
  await fs.writeFile(path.join(root, "evidence", "tracked.md"), "Tracked.\n", "utf8")
  await fs.writeFile(path.join(root, "clean-dir", "kept.md"), "Clean.\n", "utf8")
  spawnSync("git", ["-C", root, "add", ".gitignore", "kept.md", "evidence/tracked.md", "clean-dir/kept.md"])
  spawnSync("git", ["-C", root, "commit", "-q", "-m", "init"])

  await fs.writeFile(path.join(root, "evidence", "run.log"), "log\n", "utf8")
  await fs.writeFile(path.join(root, "evidence", "nested", "a.secret"), "secret\n", "utf8")
  await fs.writeFile(path.join(root, "evidence", "ignored-sub", "deep.txt"), "deep\n", "utf8")
  await fs.mkdir(path.join(root, "only-ignored", "sub"), { recursive: true })
  await fs.writeFile(path.join(root, "only-ignored", "sub", "a.log"), "log\n", "utf8")
  await fs.mkdir(path.join(root, "ignored-dir"), { recursive: true })
  await fs.writeFile(path.join(root, "ignored-dir", "x.txt"), "x\n", "utf8")
  await fs.mkdir(path.join(root, "empty-dir"), { recursive: true })

  const expectedEvidence = [
    { path: "evidence/ignored-sub/", reason: "ignored" },
    { path: "evidence/nested/a.secret", reason: "ignored" },
    { path: "evidence/run.log", reason: "ignored" },
  ]

  // Directory with tracked unchanged + ignored files alone
  const dirAlone = await desk_save({ deskRoot: root, input: { paths: ["evidence"], message: "dir alone" }, schedulePush: () => {} })
  assert.equal(dirAlone.status, "nothing_to_commit")
  assert.equal(dirAlone.unchanged_paths, undefined)
  assert.deepEqual(dirAlone.unsaved_paths, expectedEvidence)
  assert.match(dirAlone.desk_note, /did not commit the paths in unsaved_paths/)

  // Tracked unchanged file + ignored file (nothing changed) separates both explicitly
  const unchangedAndIgnored = await desk_save({ deskRoot: root, input: { paths: ["kept.md", "evidence/run.log"], message: "unchanged and ignored" }, schedulePush: () => {} })
  assert.equal(unchangedAndIgnored.status, "nothing_to_commit")
  assert.deepEqual(unchangedAndIgnored.unchanged_paths, ["kept.md"])
  assert.deepEqual(unchangedAndIgnored.unsaved_paths, [{ path: "evidence/run.log", reason: "ignored" }])

  // Mixed save: changed file + directory containing tracked unchanged + ignored files
  await fs.writeFile(path.join(root, "notes.md"), "Notes.\n", "utf8")
  const dirMixed = await desk_save({ deskRoot: root, input: { paths: ["notes.md", "evidence", "clean-dir"], message: "mixed dir" }, schedulePush: () => {} })
  assert.equal(dirMixed.status, "committed", JSON.stringify(dirMixed))
  assert.deepEqual(lastCommitFiles(root), ["notes.md"])
  assert.equal(dirMixed.partial, true)
  assert.deepEqual(dirMixed.unchanged_paths, ["clean-dir"])
  assert.deepEqual(dirMixed.unsaved_paths, expectedEvidence)

  // Changed directory containing both a new file and ignored files
  await fs.writeFile(path.join(root, "evidence", "summary.md"), "Summary.\n", "utf8")
  const dirChanged = await desk_save({ deskRoot: root, input: { paths: ["evidence"], message: "save evidence" }, schedulePush: () => {} })
  assert.equal(dirChanged.status, "committed", JSON.stringify(dirChanged))
  assert.deepEqual(lastCommitFiles(root), ["evidence/summary.md"])
  assert.equal(dirChanged.partial, true)
  assert.equal(dirChanged.unchanged_paths, undefined)
  assert.deepEqual(dirChanged.unsaved_paths, expectedEvidence)

  // Deduplicates expanded ignored entries when a directory is repeated or an ignored child is also listed explicitly
  const deduped = await desk_save({ deskRoot: root, input: { paths: ["evidence", "evidence/", "evidence/run.log"], message: "dedup" }, schedulePush: () => {} })
  assert.equal(deduped.status, "nothing_to_commit")
  assert.deepEqual(deduped.unsaved_paths, [
    { path: "evidence/ignored-sub/", reason: "ignored" },
    { path: "evidence/nested/a.secret", reason: "ignored" },
    { path: "evidence/run.log", reason: "ignored" },
  ])

  // Untracked non-ignored folder holding only ignored files surfaces the ignored child
  const onlyIgnoredDir = await desk_save({ deskRoot: root, input: { paths: ["only-ignored"], message: "only ignored dir" }, schedulePush: () => {} })
  assert.equal(onlyIgnoredDir.status, "nothing_to_commit")
  assert.deepEqual(onlyIgnoredDir.unsaved_paths, [{ path: "only-ignored/sub/a.log", reason: "ignored" }])

  // Ignored directory itself, empty directory, and clean tracked directory
  const ignoredDir = await desk_save({ deskRoot: root, input: { paths: ["ignored-dir"], message: "ignored dir" }, schedulePush: () => {} })
  assert.equal(ignoredDir.status, "nothing_to_commit")
  assert.deepEqual(ignoredDir.unsaved_paths, [{ path: "ignored-dir", reason: "ignored" }])

  const emptyDir = await desk_save({ deskRoot: root, input: { paths: ["empty-dir"], message: "empty dir" }, schedulePush: () => {} })
  assert.equal(emptyDir.status, "nothing_to_commit")
  assert.deepEqual(emptyDir.unsaved_paths, [{ path: "empty-dir", reason: "not_in_git" }])

  const cleanDir = await desk_save({ deskRoot: root, input: { paths: ["clean-dir"], message: "clean dir" }, schedulePush: () => {} })
  assert.deepEqual(cleanDir, { status: "nothing_to_commit" })
})

test("desk_save classifies `.` without failing on an empty repo and skips internal `.state/` when scanning `.`", async () => {
  const empty = await mkTempDeskRoot()
  initGit(empty)
  await fs.writeFile(path.join(empty, ".git", "info", "exclude"), "*.log\n", "utf8")
  assert.equal(whyNotSaved(empty, "", spawnSync), "not_in_git")
  const emptyDot = await desk_save({ deskRoot: empty, input: { paths: ["."], message: "empty dot" }, schedulePush: () => {} })
  assert.equal(emptyDot.status, "nothing_to_commit")
  assert.deepEqual(emptyDot.unsaved_paths, [{ path: ".", reason: "not_in_git" }])

  await fs.writeFile(path.join(empty, "a.log"), "ignored\n", "utf8")
  const emptyWithIgnored = await desk_save({ deskRoot: empty, input: { paths: ["."], message: "empty ignored" }, schedulePush: () => {} })
  assert.equal(emptyWithIgnored.status, "nothing_to_commit")
  assert.deepEqual(emptyWithIgnored.unsaved_paths, [{ path: "a.log", reason: "ignored" }])

  const desk = await mkTempDeskRoot()
  initGit(desk)
  await fs.writeFile(path.join(desk, ".gitignore"), ".state/\n*.log\n", "utf8")
  await fs.writeFile(path.join(desk, "kept.md"), "Kept.\n", "utf8")
  spawnSync("git", ["-C", desk, "add", ".gitignore", "kept.md"])
  spawnSync("git", ["-C", desk, "commit", "-q", "-m", "init"])
  await fs.mkdir(path.join(desk, ".state"), { recursive: true })
  await fs.writeFile(path.join(desk, ".state", "db.sqlite"), "db\n", "utf8")
  await fs.writeFile(path.join(desk, "notes.md"), "Notes.\n", "utf8")

  const rootSave = await desk_save({ deskRoot: desk, input: { paths: ["."], message: "save root" }, schedulePush: () => {} })
  assert.equal(rootSave.status, "committed", JSON.stringify(rootSave))
  assert.equal(rootSave.partial, undefined)
  assert.equal(rootSave.unsaved_paths, undefined)

  await fs.writeFile(path.join(desk, "report.log"), "log\n", "utf8")
  const rootWithIgnored = await desk_save({ deskRoot: desk, input: { paths: ["."], message: "save root again" }, schedulePush: () => {} })
  assert.equal(rootWithIgnored.status, "nothing_to_commit")
  assert.deepEqual(rootWithIgnored.unsaved_paths, [{ path: "report.log", reason: "ignored" }])

  const explicitState = await desk_save({ deskRoot: desk, input: { paths: [".state"], message: "save state" }, schedulePush: () => {} })
  assert.equal(explicitState.status, "nothing_to_commit")
  assert.deepEqual(explicitState.unsaved_paths, [{ path: ".state", reason: "ignored" }])
})

test("ignoredUnder and desk_save commit nothing when Git cannot list ignored paths under a directory", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  await fs.mkdir(path.join(root, "evidence"), { recursive: true })
  await fs.writeFile(path.join(root, "evidence", "kept.md"), "Kept.\n", "utf8")
  spawnSync("git", ["-C", root, "add", "evidence/kept.md"])
  spawnSync("git", ["-C", root, "commit", "-q", "-m", "init"])
  const before = spawnSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout

  const failIgnored = (result) => (_git, args, options) => (args.includes("--ignored") ? result : spawnSync("git", args, options))
  for (const result of [
    { status: 128, stdout: "", stderr: "fatal" },
    { status: null, signal: "SIGKILL", stdout: "", stderr: "" },
    { status: null, error: Object.assign(new Error("spawn"), { code: "ETIMEDOUT" }), stdout: "", stderr: "" },
  ]) {
    assert.equal(ignoredUnder(root, "evidence", failIgnored(result)), null)
  }

  const broken = failIgnored({ status: 128, stdout: "", stderr: "fatal: boom" })
  const unchangedDir = await desk_save({ deskRoot: root, input: { paths: ["evidence"], message: "unchanged" }, spawnGit: broken, schedulePush: () => {} })
  assert.equal(unchangedDir.status, "commit_failed")
  assert.match(unchangedDir.commit.reason, /could not tell whether evidence/)
  assert.equal(spawnSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout, before)

  await fs.writeFile(path.join(root, "evidence", "new.md"), "New.\n", "utf8")
  const changedDir = await desk_save({ deskRoot: root, input: { paths: ["evidence"], message: "changed" }, spawnGit: broken, schedulePush: () => {} })
  assert.equal(changedDir.status, "commit_failed")
  assert.match(changedDir.commit.reason, /could not tell whether evidence/)
  assert.equal(spawnSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout, before, "nothing was committed")
})

test("a Crew member saves a shared file with `files`, and replaces one only after reading it", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  await fs.mkdir(path.join(root, "desks", "bob"), { recursive: true })
  const save = (file, person = "alex") => desk_save({ deskRoot: root, person, schedulePush() {}, input: { files: [file], message: "m" } })
  const list = "_shared/home/list.md"
  assert.equal((await save({ path: list, content: "- tea\n" })).status, "committed")
  assert.equal((await save({ path: list, content: "- tea\n" })).status, "nothing_to_commit", "the same text loses nothing")
  await assert.rejects(save({ path: list, content: "- milk\n" }), (error) => {
    assert.equal(error.code, "desk_save_shared_file_unread")
    assert.match(error.message, /desk_search \{"path":"_shared\/home\/list\.md"\}/u)
    return true
  })
  const expected_hash = createHash("sha256").update("- tea\n").digest("hex")
  assert.equal((await save({ path: list, content: "- tea\n- milk\n", expected_hash })).status, "committed")
  await assert.rejects(save({ path: list, content: "- rice\n", expected_hash }), { code: "revision_conflict" })
  assert.equal(await fs.readFile(path.join(root, list), "utf8"), "- tea\n- milk\n")
  for (const bad of ["_shared", "_meta/desks.md", "desks/bob/x.md", "AGENTS.md"]) {
    await assert.rejects(save({ path: bad, content: "x" }), { code: "desk_save_path_outside_prefix" })
  }
  for (const bad of ["_shared/home/secret-santa.md", "_shared/private/gifts.md", "_shared/home/list.txt"]) {
    const saved = await save({ path: bad, content: "x" })
    assert.equal(saved.status, "committed")
    assert.ok(saved.name_note.startsWith(`Rename ${bad} if others`), "the reply says search will skip it")
    await assert.rejects(save({ path: bad, content: "y" }), (error) => error.code === "desk_save_shared_file_unread" && /in the repository, since desk_search skips its name/u.test(error.message))
    assert.equal(await fs.readFile(path.join(root, bad), "utf8"), "x", "text the agent hasn't read is kept")
    const seen = createHash("sha256").update("x").digest("hex")
    assert.equal((await save({ path: bad, content: "y", expected_hash: seen })).status, "committed")
  }
  assert.equal((await save({ path: "_shared/home/plain.md", content: "x" })).name_note, undefined)
  const top = createHash("sha256").update("- tea\n- milk\n").digest("hex")
  const once = await desk_save({ deskRoot: root, person: "alex", schedulePush() {}, input: { files: [{ path: list, content: "- rice\n" }], expected_hash: top, message: "m" } })
  assert.equal(once.status, "committed", "a hash given for the one file counts")
  await fs.link(path.join(root, "_shared/home/plain.md"), path.join(root, "_shared/home/twin.md"))
  await assert.rejects(save({ path: "_shared/home/twin.md", content: "y" }), { code: "desk_save_shared_file_unreadable" })
  assert.equal(await fs.readFile(path.join(root, "_shared/home/plain.md"), "utf8"), "x", "a file linked from two places is left alone")
  if (existsSync(path.join(root, "_shared/home/LIST.md"))) await assert.rejects(save({ path: "_shared/home/LIST.md", content: "x" }), { code: "desk_save_shared_file_unreadable" })
  await fs.symlink(path.join(root, "desks", "bob"), path.join(root, "_shared", "link"), "junction")
  await assert.rejects(save({ path: "_shared/link/x.md", content: "x" }), /desk_save/u)
  assert.deepEqual(await fs.readdir(path.join(root, "desks", "bob")), [])
})

test("of two saves of one shared file at the same moment, one lands and the other is told to read again", async () => {
  const root = await mkTempDeskRoot()
  initGit(root)
  const save = (content, expected_hash) => desk_save({ deskRoot: root, person: "alex", schedulePush() {}, input: { files: [{ path: "_shared/list.md", content, ...(expected_hash ? { expected_hash } : {}) }], message: "m" } })
  const both = async (...args) => (await Promise.allSettled([save(`- a${args.length}\n`, ...args), save(`- b${args.length}\n`, ...args)]))
  for (const outcomes of [await both(), await both(createHash("sha256").update(await fs.readFile(path.join(root, "_shared/list.md"))).digest("hex"))]) {
    const lost = outcomes.filter((each) => each.status === "rejected")
    assert.equal(lost.length, 1)
    for (const each of lost) assert.match(each.reason.code, /desk_save_shared_file_unread|revision_conflict/u)
  }
})

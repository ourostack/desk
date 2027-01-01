// move — a task.md that is a symbolic link (#4314), or is in a task folder that is one (#4325): a move either keeps it leading to the same card, or is refused before anything changes.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { promises as fs } from "node:fs"
import { appendFileSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { moveTask, moveTaskWith, renameTrack, renameTrackWith } from "../../../../../plugins/desk/mcp/src/tools/move.js"
import { task_create, task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { track_update } from "../../../../../plugins/desk/mcp/src/tools/track.js"
import { mkTempDeskRoot, readFront, exists } from "./_helpers.js"
import { commitAll, gitLog, gitStatus, initGit, mkTrack, trackBody } from "./_move_fixture.js"

// A desk with `t/job`, whose task.md is a link with the text `link(root)` to the card, kept at `kept`.
async function linkedCard({ git, kept = "t/shared.md", link }) {
  const root = await mkTempDeskRoot()
  if (git) initGit(root)
  await mkTrack(root, "t", { rows: ["job", "keeper"] })
  await mkTrack(root, "u")
  for (const slug of ["job", "keeper"]) await task_create({ deskRoot: root, input: { track: "t", slug, title: "T" } })
  const card = path.join(root, "t", "job", "task.md")
  await fs.mkdir(path.dirname(path.join(root, kept)), { recursive: true })
  await fs.rename(card, path.join(root, kept))
  await fs.symlink(link(root), card)
  if (git) commitAll(root)
  return { root, kept: path.join(root, kept) }
}

// The same desk, with the whole folder `t/<at>` kept at `kept` and a link with the text `link(root)` in its place.
async function linkedFolder({ git, kept = "kept", at = "job", link }) {
  const root = await mkTempDeskRoot()
  if (git) initGit(root)
  await mkTrack(root, "t", { rows: ["job", "keeper"] })
  await mkTrack(root, "u")
  for (const slug of ["job", "keeper"]) await task_create({ deskRoot: root, input: { track: "t", slug, title: "T" } })
  await fs.rename(path.join(root, "t", "job"), path.join(root, kept))
  await fs.mkdir(path.dirname(path.join(root, "t", at)), { recursive: true })
  await fs.symlink(link(root), path.join(root, "t", at), "dir")
  if (git) commitAll(root)
  return { root, kept: path.join(root, kept, "task.md") }
}

const gitIn = (root) => (...args) => {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8" })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout
}

// Puts the desk on a branch of its own beside a remote whose default branch is main, as a worktree is. Returns Git there.
async function onFeatureBranch(root) {
  const git = gitIn(root), origin = path.join(await mkTempDeskRoot(), "origin.git")
  git("init", "-q", "--bare", "-b", "main", origin)
  git("branch", "-M", "main")
  git("remote", "add", "origin", origin)
  git("push", "-q", "-u", "origin", "main")
  git("remote", "set-head", "origin", "main")
  git("switch", "-q", "-c", "feature")
  return git
}

// Does what the answer says, as its reader would: the linked card is as Desk left it, so it is staged and the move committed.
function followSteps(result, premove) {
  assert.equal(result.commit?.status, "failed")
  assert.notEqual(result.commit.route_around.held, true)
  const [look, stage, check, finish] = result.commit.route_around.steps
  const go = ({ argv }) => spawnSync(argv[0], argv.slice(1), { encoding: "utf8" })
  assert.ok(look.step.includes(`shared.md: 100644 ${premove}`), look.step)
  assert.ok(go(look).stdout.startsWith(`100644 ${premove}`))
  const staged = go(stage)
  assert.equal(staged.status, 0, staged.stderr)
  assert.match(check.step, /skip to|go straight/u)
  assert.equal(go(check).status, 3)
  assert.match(finish.step, /^Only if step 3 exited 3/u)
  const finished = go(finish)
  assert.equal(finished.status, 0, `${finished.stdout}${finished.stderr}`)
}

const snapshot = async (root, git) => ({
  files: (await fs.readdir(root, { recursive: true })).filter((name) => !name.startsWith(".git")).sort(),
  t: await trackBody(root, "t"),
  u: await trackBody(root, "u"),
  git: git ? [gitStatus(root), gitLog(root)] : null,
})

async function assertRefused({ root, kept, git, run, code }) {
  const before = await snapshot(root, git), text = await fs.readFile(kept, "utf8")
  await assert.rejects(run(), (error) => {
    assert.equal(error.code, code, error.message)
    assert.match(error.message, /Nothing was (moved|renamed)/u)
    return true
  })
  assert.deepEqual(await snapshot(root, git), before)
  assert.equal(await fs.readFile(kept, "utf8"), text)
}

async function assertSameCard(root, folder, kept, track) {
  assert.equal(await fs.realpath(path.join(root, folder, "task.md")), await fs.realpath(kept))
  assert.equal((await readFront(kept)).data.track, track)
}

const MOVE_REFUSED = "task_update_move_task_md_link_would_change"

// The rest of the move also uses a private index now. Interrupt only the linked target's write.
const linkedUpdate = (args, options) => args.includes("--index-info") && options.input.includes("\tshared.md\0")
const storingTarget = (args) => args.includes("hash-object") && args.includes("-w") && args.includes("--path=shared.md")

for (const kind of ["task", "track"]) {
  const run = (root, extra = {}, spawnGit = spawnSync) => kind === "task"
    ? moveTaskWith(task_update, { deskRoot: root, input: { track: "t", slug: "job", to_slug: "work", ...extra }, schedulePush: () => {}, spawnGit })
    : renameTrackWith(track_update, { deskRoot: root, input: { slug: "t", rename_to: "v", ...extra }, schedulePush: () => {}, spawnGit })

  test(`${kind} rename commits the linked card's new bytes and leaves unrelated edits alone`, async () => {
    const f = await linkedCard({ git: true, link: () => "../shared.md" })
    await fs.writeFile(path.join(f.root, "unrelated.md"), "other work\n")
    const result = await run(f.root)
    assert.equal(result.commit, undefined)
    const target = kind === "task" ? "t/shared.md" : "v/shared.md"
    const saved = spawnSync("git", ["show", `HEAD:${target}`], { cwd: f.root, encoding: "utf8" })
    assert.equal(saved.status, 0, saved.stderr)
    assert.equal(saved.stdout, await fs.readFile(path.join(f.root, target), "utf8"))
    assert.match(gitStatus(f.root), /^\?\? unrelated\.md\s*$/u)
  })

  for (const staged of [false, true]) {
    test(`${kind} rename refuses a ${staged ? "staged" : "dirty"} linked target even with allow_dirty`, async () => {
      const f = await linkedCard({ git: true, kept: "shared.md", link: () => "../../shared.md" })
      await fs.appendFile(f.kept, "\nother work\n")
      if (staged) {
        const add = spawnSync("git", ["add", "shared.md"], { cwd: f.root, encoding: "utf8" })
        assert.equal(add.status, 0, add.stderr)
      }
      await assert.rejects(run(f.root, { allow_dirty: true }), /linked.*(commit|work)|(?:commit|work).*linked/iu)
      assert.match(await fs.readFile(f.kept, "utf8"), /other work/u)
      assert.ok(gitStatus(f.root).includes("shared.md"))
    })
  }

  test(`${kind} rename refuses a linked card outside the repository`, async () => {
    const f = await linkedCard({ git: true, link: () => "../shared.md" })
    const outside = path.join(await mkTempDeskRoot(), "card.md")
    await fs.copyFile(f.kept, outside)
    await fs.unlink(path.join(f.root, "t", "job", "task.md"))
    await fs.symlink(outside, path.join(f.root, "t", "job", "task.md"))
    await fs.unlink(f.kept)
    commitAll(f.root)
    const before = await fs.readFile(outside, "utf8")
    await assert.rejects(run(f.root), /(?:linked|symbolic link).*(?:repository|commit|outside|write root)/iu)
    assert.equal(await fs.readFile(outside, "utf8"), before)
    assert.equal(gitStatus(f.root), "")
  })

  test(`${kind} rename refuses an ignored linked target`, async () => {
    const f = await linkedCard({ git: true, kept: "shared.md", link: () => "../../shared.md" })
    const remove = spawnSync("git", ["rm", "--cached", "shared.md"], { cwd: f.root, encoding: "utf8" })
    assert.equal(remove.status, 0, remove.stderr)
    await fs.writeFile(path.join(f.root, ".gitignore"), "shared.md\n")
    commitAll(f.root)
    const before = await fs.readFile(f.kept, "utf8")
    await assert.rejects(run(f.root), /linked target.*clean tracked/iu)
    assert.equal(await fs.readFile(f.kept, "utf8"), before)
    assert.equal(gitStatus(f.root), "")
  })

  test(`${kind} rename refuses a linked card whose edit Git was told to overlook`, async () => {
    const f = await linkedCard({ git: true, kept: "shared.md", link: () => "../../shared.md" })
    const overlook = spawnSync("git", ["update-index", "--assume-unchanged", "shared.md"], { cwd: f.root, encoding: "utf8" })
    assert.equal(overlook.status, 0, overlook.stderr)
    await fs.appendFile(f.kept, "\nother work\n")
    assert.equal(gitStatus(f.root), "")
    await assertRefused({ root: f.root, kept: f.kept, git: true, run: () => run(f.root), code: "move_linked_card_not_clean_or_tracked" })
  })

  test(`${kind} rename refuses a draft staged just after Git reported the target clean`, async () => {
    const f = await linkedCard({ git: true, kept: "shared.md", link: () => "../../shared.md" })
    const git = gitIn(f.root)
    const head = git("rev-parse", "HEAD")
    let added = false
    const spawnGit = (cmd, args, options) => {
      const result = spawnSync(cmd, args, options)
      if (!added && args.includes("status") && args.includes("shared.md")) {
        appendFileSync(f.kept, "concurrent work\n")
        git("add", "shared.md")
        added = true
      }
      return result
    }
    await assert.rejects(run(f.root, {}, spawnGit), /linked card.*Nothing was/iu)
    assert.equal(git("rev-parse", "HEAD"), head)
    assert.match(git("show", ":shared.md"), /concurrent work/u)
    assert.equal(gitStatus(f.root), "M  shared.md\n")
  })

  test(`${kind} rename preserves a competing track edit while the folder moves`, async () => {
    const f = await linkedCard({ git: true, kept: "shared.md", link: () => "../../shared.md" })
    const head = gitIn(f.root)("rev-parse", "HEAD")
    const other = readFileSync(f.kept, "utf8").replace(/^track: .*$/mu, "track: other")
    const spawnGit = (cmd, args, options) => {
      const result = spawnSync(cmd, args, options)
      if (args.includes("mv") && result.status === 0) writeFileSync(f.kept, other)
      return result
    }
    await assert.rejects(run(f.root, {}, spawnGit), /changed.*during this move/u)
    assert.equal(await fs.readFile(f.kept, "utf8"), other)
    assert.equal(gitIn(f.root)("rev-parse", "HEAD"), head)
    assert.equal(gitStatus(f.root), " M shared.md\n")
  })

  test(`${kind} rename refuses when Git cannot identify the linked card's repository`, async () => {
    const f = await linkedCard({ git: true, kept: "shared.md", link: () => "../../shared.md" })
    const spawnGit = (cmd, args, options) => args.includes("--is-inside-work-tree") && options.env?.LC_ALL === "C"
      ? { status: null, stdout: "", stderr: "cut off" } : spawnSync(cmd, args, options)
    await assertRefused({ ...f, git: true, code: "move_linked_card_not_clean_or_tracked", run: () => run(f.root, {}, spawnGit) })
  })

  for (const [when, now] of [
    ["while the folder moves", (args) => args.includes("mv")],
    ["while Desk stages the linked card", linkedUpdate],
  ]) {
    test(`${kind} rename commits only its own change when somebody edits the linked card ${when}`, async () => {
      const f = await linkedCard({ git: true, kept: "shared.md", link: () => "../../shared.md" })
      let injected = false
      const spawnGit = (cmd, args, options) => {
        const result = spawnSync(cmd, args, options)
        if (!injected && now(args, options) && result.status === 0) {
          appendFileSync(f.kept, "\nother work during move\n")
          injected = true
        }
        return result
      }
      const result = await run(f.root, {}, spawnGit)
      assert.equal(injected, true)
      assert.equal(result.commit, undefined)
      const mine = kind === "task" ? /^updated: "/mu : /^track: v$/mu
      const committed = gitIn(f.root)("show", "HEAD:shared.md"), text = await fs.readFile(f.kept, "utf8")
      assert.match(committed, mine)
      assert.doesNotMatch(committed, /other work during move/u)
      assert.match(text, mine)
      assert.match(text, /other work during move/u)
      assert.match(gitStatus(f.root), /^ ?M shared\.md\s*$/u)
    })
  }

  test(`${kind} rename does not commit a linked card somebody stages just before the commit`, async () => {
    const f = await linkedCard({ git: true, kept: "shared.md", link: () => "../../shared.md" })
    let stagedTarget = false, injected = false
    const spawnGit = (cmd, args, options) => {
      // The first look at the whole move in the index: Desk has staged the card and let go of Git's lock.
      if (linkedUpdate(args, options)) stagedTarget = true
      if (stagedTarget && !injected && args.includes("ls-files") && args.includes("-s")) {
        const blob = spawnSync("git", ["hash-object", "-w", "--stdin"], { cwd: f.root, input: "other staged work\n", encoding: "utf8" })
        const staged = spawnSync("git", ["update-index", "--cacheinfo", `100644,${blob.stdout.trim()},shared.md`], { cwd: f.root, encoding: "utf8" })
        assert.equal(staged.status, 0, staged.stderr)
        injected = true
      }
      return spawnSync(cmd, args, options)
    }
    const result = await run(f.root, {}, spawnGit)
    assert.equal(injected, true)
    assert.equal(result.commit?.status, "failed")
    assert.match(result.commit.reason, /another writer staged/u)
    assert.equal(spawnSync("git", ["show", ":shared.md"], { cwd: f.root, encoding: "utf8" }).stdout, "other staged work\n")
    assert.notEqual(spawnSync("git", ["show", "HEAD:shared.md"], { cwd: f.root, encoding: "utf8" }).stdout, "other staged work\n")
  })

  for (const [what, fails, answer] of [
    ["find its index", (args) => args.includes("--git-path") && args.includes("index"), { status: 128, stdout: "", stderr: "fatal: no" }],
    ["stage the linked card", linkedUpdate, { status: 128, stdout: "", stderr: "fatal: no" }],
    ["stage the linked card in time", linkedUpdate, { status: null, stdout: "", stderr: "" }],
  ]) {
    test(`${kind} rename gives steps that finish it when Git can't ${what}`, async () => {
      const f = await linkedCard({ git: true, kept: "shared.md", link: () => "../../shared.md" })
      const premove = gitIn(f.root)("rev-parse", "HEAD:shared.md").trim()
      const result = await run(f.root, {}, (cmd, args, options) => fails(args, options) ? answer : spawnSync(cmd, args, options))
      assert.equal(await exists(path.join(f.root, ".git", "index.lock")), false)
      assert.deepEqual((await fs.readdir(path.join(f.root, ".git"))).filter((name) => name.startsWith("index.")), [])
      followSteps(result, premove)
      assert.equal(gitStatus(f.root), "")
      assert.equal(gitIn(f.root)("show", "HEAD:shared.md"), await fs.readFile(f.kept, "utf8"))
    })
  }

  test(`${kind} rename stops before moving if Git cannot locate the desk in its repository`, async () => {
    const f = await linkedCard({ git: true, kept: "shared.md", link: () => "../../shared.md" })
    const spawnGit = (cmd, args, options) => args.includes("--show-prefix")
      ? { status: 128, stdout: "", stderr: "fatal: no" } : spawnSync(cmd, args, options)
    await assertRefused({ ...f, git: true, code: "move_commit_or_finish_that_work", run: () => run(f.root, {}, spawnGit) })
  })

  for (const [what, fails] of [
    ["store the linked card's text", storingTarget],
    ["make the recovery trees", (args, options) => linkedUpdate(args, options) || args.includes("mktree")],
  ]) {
    test(`${kind} rename says to stop when Git can't ${what}`, async () => {
      const f = await linkedCard({ git: true, kept: "shared.md", link: () => "../../shared.md" })
      const result = await run(f.root, {}, (cmd, args, options) => fails(args, options) ? { status: 128, stdout: "", stderr: "fatal: no" } : spawnSync(cmd, args, options))
      assert.equal(result.commit?.status, "failed")
      assert.equal(result.commit.route_around.held, true)
      assert.match(result.commit.route_around.steps.at(-1).step, /same call can't be made again/u)
    })
  }

  test(`${kind} rename includes a linked card that Git holds with Windows line endings`, async () => {
    const f = await linkedCard({ git: true, kept: "shared.md", link: () => "../../shared.md" })
    const git = gitIn(f.root)
    git("config", "core.autocrlf", "false")
    await fs.writeFile(f.kept, (await fs.readFile(f.kept, "utf8")).replace(/\r?\n/gu, "\r\n"))
    commitAll(f.root)
    git("config", "core.autocrlf", "true")
    assert.equal(gitStatus(f.root), "")
    const result = await run(f.root)
    assert.equal(result.commit, undefined)
    assert.equal(gitStatus(f.root), "")
    assert.equal(git("show", "HEAD:shared.md"), await fs.readFile(f.kept, "utf8"))
    assert.match(git("show", "HEAD:shared.md"), /\r\n/u)
  })

  for (const kept of ["shared.md", "u/other/task.md"]) {
    test(`${kind} rename in a worktree publishes the card linked at ${kept} with the move`, async () => {
      const f = await linkedCard({ git: true, kept, link: () => `../../${kept}` })
      const git = await onFeatureBranch(f.root)
      const result = await run(f.root)
      assert.equal(result.commit, undefined)
      git("fetch", "-q", "origin")
      assert.equal(git("show", `origin/main:${kept}`), await fs.readFile(f.kept, "utf8"))
    })
  }

  test(`${kind} rename in a worktree never publishes over a newer linked card`, async () => {
    const f = await linkedCard({ git: true, kept: "shared.md", link: () => "../../shared.md" })
    const git = await onFeatureBranch(f.root)
    git("switch", "-q", "main")
    await fs.appendFile(f.kept, "\npublished by somebody else\n")
    commitAll(f.root)
    git("push", "-q", "origin", "main")
    git("switch", "-q", "feature")
    const result = await run(f.root)
    assert.equal(result.commit?.status, "failed")
    assert.match(result.commit.reason, /shared\.md on the default branch differs/u)
    git("fetch", "-q", "origin")
    assert.match(git("show", "origin/main:shared.md"), /published by somebody else/u)
  })

  for (const [what, change] of [["deleted", ["rm", "-q", "shared.md"]], ["renamed", ["mv", "shared.md", "kept.md"]]]) {
    test(`${kind} rename in a worktree never brings back a linked card ${what} on the default branch`, async () => {
      const f = await linkedCard({ git: true, kept: "shared.md", link: () => "../../shared.md" })
      const git = await onFeatureBranch(f.root)
      git("switch", "-q", "main")
      git(...change)
      commitAll(f.root)
      git("push", "-q", "origin", "main")
      const there = git("rev-parse", "main")
      git("switch", "-q", "feature")
      const result = await run(f.root)
      assert.equal(result.commit?.status, "failed")
      assert.match(result.commit.reason, /shared\.md was deleted or moved on the default branch/u)
      git("fetch", "-q", "origin")
      assert.equal(git("rev-parse", "origin/main"), there)
    })
  }

  test(`${kind} rename in a worktree says that its finished commit waits for the branch`, async () => {
    const f = await linkedCard({ git: true, kept: "shared.md", link: () => "../../shared.md" })
    const premove = gitIn(f.root)("rev-parse", "HEAD:shared.md").trim()
    const git = await onFeatureBranch(f.root)
    let refused = false
    const result = await run(f.root, {}, (cmd, args, options) => {
      if (refused || !linkedUpdate(args, options)) return spawnSync(cmd, args, options)
      refused = true
      return { status: 128, stdout: "", stderr: "fatal: no" }
    })
    followSteps(result, premove)
    const { steps, published_when } = result.commit.route_around
    assert.match(steps[4].step, /branch feature only\. It reaches main when/u)
    const statuses = () => published_when.argv.map(([cmd, ...args]) => spawnSync(cmd, args).status)
    assert.deepEqual(statuses(), [0, 1])
    // Somebody edits the track's note on the default branch before this branch is merged there.
    git("switch", "-q", "main")
    const note = path.join(f.root, "t", "track.md")
    await fs.writeFile(note, (await fs.readFile(note, "utf8")).replace("Fixture body.", "Fixture body, edited."))
    commitAll(f.root)
    git("merge", "-q", "-m", "merge", "feature")
    git("push", "-q", "origin", "main")
    git("switch", "-q", "feature")
    assert.deepEqual(statuses(), [0, 0])
    git("switch", "-q", "main")
    git("rm", "-qr", kind === "task" ? "t/work" : "v/keeper")
    commitAll(f.root)
    git("push", "-q", "origin", "main")
    git("switch", "-q", "feature")
    assert.deepEqual(statuses(), [0, 1])
  })

  test(`${kind} rename preserves a different linked-card version staged during the move`, async () => {
    const f = await linkedCard({ git: true, kept: "shared.md", link: () => "../../shared.md" })
    let injected = false
    const spawnGit = (cmd, args, options) => {
      const result = spawnSync(cmd, args, options)
      if (!injected && args.includes("mv") && result.status === 0) {
        const blob = spawnSync("git", ["hash-object", "-w", "--stdin"], { cwd: f.root, input: "other staged work\n", encoding: "utf8" })
        assert.equal(blob.status, 0, blob.stderr)
        const staged = spawnSync("git", ["update-index", "--cacheinfo", `100644,${blob.stdout.trim()},shared.md`], { cwd: f.root, encoding: "utf8" })
        assert.equal(staged.status, 0, staged.stderr)
        injected = true
      }
      return result
    }
    const result = await run(f.root, {}, spawnGit)
    assert.equal(injected, true)
    assert.equal(result.commit?.status, "failed")
    const staged = spawnSync("git", ["show", ":shared.md"], { cwd: f.root, encoding: "utf8" })
    assert.equal(staged.stdout, "other staged work\n")
    const committed = spawnSync("git", ["show", "HEAD:shared.md"], { cwd: f.root, encoding: "utf8" })
    assert.notEqual(committed.stdout, staged.stdout)
  })
}

test("task rename commits a linked card that has no frontmatter yet", async () => {
  const f = await linkedCard({ git: true, kept: "shared.md", link: () => "../../shared.md" })
  await fs.writeFile(f.kept, "only a body\n")
  commitAll(f.root)
  const result = await moveTaskWith(task_update, { deskRoot: f.root, input: { track: "t", slug: "job", to_slug: "work" }, schedulePush: () => {} })
  assert.equal(result.commit, undefined)
  assert.equal(gitStatus(f.root), "")
  assert.match(spawnSync("git", ["show", "HEAD:shared.md"], { cwd: f.root, encoding: "utf8" }).stdout, /^track: t$[^]*only a body/mu)
})

test("task rename commits a linked target inside the moved folder", async () => {
  const f = await linkedCard({ git: true, kept: "t/job/card.md", link: () => "card.md" })
  const result = await moveTaskWith(task_update, { deskRoot: f.root, input: { track: "t", slug: "job", to_slug: "work" }, schedulePush: () => {} })
  assert.equal(result.commit, undefined)
  assert.equal(gitStatus(f.root), "")
  const saved = spawnSync("git", ["show", "HEAD:t/work/card.md"], { cwd: f.root, encoding: "utf8" })
  assert.equal(saved.stdout, await fs.readFile(path.join(f.root, "t", "work", "card.md"), "utf8"))
})

test("task rename refuses a card that doubles as the track table it would rewrite", async () => {
  const f = await linkedCard({ git: true, link: () => "../shared.md" })
  const file = path.join(f.root, "t/job/task.md")
  await fs.unlink(file)
  await fs.symlink("../track.md", file)
  commitAll(f.root)
  await assertRefused({ ...f, git: true, code: "move_linked_card_not_clean_or_tracked",
    run: () => moveTask({ deskRoot: f.root, input: { track: "t", slug: "job", to_slug: "work" }, schedulePush: () => {} }) })
})

test("task rename does not patch a different file selected after the index check", async () => {
  const f = await linkedCard({ git: true, kept: "shared.md", link: () => "../../shared.md" })
  const before = await fs.readFile(f.kept, "utf8")
  const other = path.join(f.root, "other.md")
  await fs.copyFile(f.kept, other)
  commitAll(f.root)
  const head = gitIn(f.root)("rev-parse", "HEAD")
  let changed = false
  const spawnGit = (cmd, args, options) => {
    const result = spawnSync(cmd, args, options)
    if (!changed && args.includes("ls-files") && args.includes("-s") && args.some(arg => arg.endsWith("t/work/task.md"))) {
      const file = path.join(f.root, "t/work/task.md")
      unlinkSync(file)
      symlinkSync("../../other.md", file)
      changed = true
    }
    return result
  }
  await assert.rejects(moveTask({ deskRoot: f.root, input: { track: "t", slug: "job", to_slug: "work" }, spawnGit, schedulePush: () => {} }), /changed.*during this move/u)
  assert.equal(changed, true)
  assert.equal(gitIn(f.root)("rev-parse", "HEAD"), head)
  assert.equal(await fs.readFile(f.kept, "utf8"), before)
  assert.equal(await fs.readFile(other, "utf8"), before)
  assert.equal(await fs.realpath(path.join(f.root, "t/job/task.md")), await fs.realpath(other))
})

test("finishing a stopped linked move leaves a target staged after the read-back alone", async () => {
  const f = await linkedCard({ git: true, kept: "shared.md", link: () => "../../shared.md" })
  const git = gitIn(f.root)
  const spawnGit = (cmd, args, options) => linkedUpdate(args, options) ? { status: 128, stdout: "", stderr: "fatal: no" } : spawnSync(cmd, args, options)
  const result = await moveTask({ deskRoot: f.root, input: { track: "t", slug: "job", to_slug: "work" }, spawnGit, schedulePush: () => {} })
  const [look, stage] = result.commit.route_around.steps
  const go = ({ argv }) => spawnSync(argv[0], argv.slice(1), { encoding: "utf8" })
  assert.equal(go(look).status, 0)
  await fs.appendFile(f.kept, "new draft\n")
  git("add", "shared.md")
  assert.notEqual(go(stage).status, 0)
  assert.match(git("show", ":shared.md"), /new draft/u)
})

test("finishing a stopped linked move does not take a new draft staged inside the moved folder", async () => {
  const f = await linkedCard({ git: true, kept: "shared.md", link: () => "../../shared.md" })
  const git = gitIn(f.root)
  const head = git("rev-parse", "HEAD")
  const spawnGit = (cmd, args, options) => {
    if (storingTarget(args)) {
      writeFileSync(path.join(f.root, "t/work/draft.md"), "another session\n")
      git("add", "t/work/draft.md")
    }
    if (linkedUpdate(args, options)) return { status: 128, stdout: "", stderr: "fatal: no" }
    return spawnSync(cmd, args, options)
  }
  const result = await moveTask({ deskRoot: f.root, input: { track: "t", slug: "job", to_slug: "work" }, spawnGit, schedulePush: () => {} })
  assert.equal(result.commit.status, "failed")
  const [, stage, check, finish] = result.commit.route_around.steps
  const go = ({ argv }) => spawnSync(argv[0], argv.slice(1), { encoding: "utf8" })
  assert.equal(go(stage).status, 0)
  assert.notEqual(go(check).status, 3)
  assert.notEqual(go(finish).status, 0)
  assert.equal(git("rev-parse", "HEAD"), head)
  assert.equal(git("show", ":t/work/draft.md"), "another session\n")
})

for (const stays of [false, true]) {
  test(`task rename ${stays ? "leaves another writer's index lock alone and says how to finish" : "waits for another writer's index lock"}`, async () => {
    const f = await linkedCard({ git: true, kept: "shared.md", link: () => "../../shared.md" })
    const premove = gitIn(f.root)("rev-parse", "HEAD:shared.md").trim()
    const lock = path.join(f.root, ".git", "index.lock")
    let injected = false
    const spawnGit = (cmd, args, options) => {
      const result = spawnSync(cmd, args, options)
      if (!injected && storingTarget(args) && result.status === 0) {
        writeFileSync(lock, "other writer")
        if (!stays) setTimeout(() => unlinkSync(lock), 200)
        injected = true
      }
      return result
    }
    const result = await moveTaskWith(task_update, { deskRoot: f.root, input: { track: "t", slug: "job", to_slug: "work" }, spawnGit, schedulePush: () => {} })
    assert.equal(injected, true)
    if (stays) {
      assert.match(result.commit.reason, /index\.lock/u)
      assert.equal(await fs.readFile(lock, "utf8"), "other writer")
      await fs.unlink(lock)
      followSteps(result, premove)
    } else assert.equal(result.commit, undefined)
    assert.equal(gitStatus(f.root), "")
    assert.equal(gitIn(f.root)("show", "HEAD:shared.md"), await fs.readFile(f.kept, "utf8"))
  })
}

for (const wait of [false, true]) test(`task rename stops when the branch changes ${wait ? "while waiting for the index lock" : "without a lock wait"}`, async () => {
  const f = await linkedCard({ git: true, kept: "shared.md", link: () => "../../shared.md" })
  const git = gitIn(f.root), lock = path.join(f.root, ".git", "index.lock")
  const branch = git("branch", "--show-current").trim(), before = git("rev-parse", "HEAD")
  git("branch", "side")
  let injected = false
  const spawnGit = (cmd, args, options) => {
    const result = spawnSync(cmd, args, options)
    if (!injected && storingTarget(args) && result.status === 0) {
      injected = true
      const switchBranch = () => git("symbolic-ref", "HEAD", "refs/heads/side")
      if (wait) {
        writeFileSync(lock, "other writer")
        setTimeout(() => { switchBranch(); unlinkSync(lock) }, 200)
      } else switchBranch()
    }
    return result
  }
  const result = await moveTaskWith(task_update, { deskRoot: f.root, input: { track: "t", slug: "job", to_slug: "work" }, spawnGit, schedulePush: () => {} })
  assert.match(result.commit?.reason ?? "", /changed branch/u)
  assert.equal(result.commit.route_around.steps.length, 2)
  assert.ok(result.commit.route_around.steps[1].step.includes(`(${branch})`))
  assert.equal(git("rev-parse", "side"), before)
  assert.equal(git("rev-parse", branch), before)
})

for (const phase of ["symbolic-ref", "--refresh", "commit-tree", "policy read", "push", "ancestry check"]) test(`a branch switch after ${phase} never updates the new branch`, async () => {
  const feature = phase !== "symbolic-ref"
  const f = await linkedCard({ git: true, kept: "shared.md", link: () => "../../shared.md" })
  const git = feature ? await onFeatureBranch(f.root) : gitIn(f.root)
  const head = git("rev-parse", "HEAD"), branch = git("branch", "--show-current").trim()
  git("branch", "side")
  let staged = false, changed = false, pushed = false
  const spawnGit = (cmd, args, options) => {
    const result = spawnSync(cmd, args, options)
    if (args.includes("--refresh")) staged = true
    if (args.includes("push") && result.status === 0) pushed = true
    const atPhase = phase === "policy read" ? args.includes("ls-tree") && args.includes(".desk/publication.json")
      : phase === "ancestry check" ? pushed && args.includes("--is-ancestor") : args.includes(phase)
    if (staged && !changed && atPhase) {
      git("symbolic-ref", "HEAD", "refs/heads/side")
      changed = true
    }
    return result
  }
  const result = await moveTask({ deskRoot: f.root, input: { track: "t", slug: "job", to_slug: "work" }, spawnGit, schedulePush: () => {} })
  assert.ok(changed)
  const landed = phase === "push" || phase === "ancestry check"
  assert.equal(pushed, landed)
  assert.equal(result.commit?.status, landed ? undefined : "failed")
  for (const name of [branch, "side"]) assert.equal(git("rev-parse", name), head)
  if (feature) {
    git("fetch", "-q", "origin")
    if (landed) assert.equal(git("show", "origin/main:shared.md"), await fs.readFile(f.kept, "utf8"))
    else assert.equal(git("rev-parse", "origin/main"), head)
  }
})

for (const conflict of [true, false]) test(`a feature commit after building the move ${conflict ? "protects the edited target" : "allows publication outside its paths"}`, async () => {
  const f = await linkedCard({ git: true, kept: "shared.md", link: () => "../../shared.md" })
  const git = await onFeatureBranch(f.root)
  const before = git("rev-parse", "origin/main")
  const file = conflict ? "shared.md" : "other.md"
  if (!conflict) {
    await fs.writeFile(path.join(f.root, file), "unrelated\n")
    commitAll(f.root)
  }
  let changed = false
  const spawnGit = (cmd, args, options) => {
    const result = spawnSync(cmd, args, options)
    if (!changed && args.includes("commit-tree") && result.status === 0) {
      appendFileSync(path.join(f.root, file), "other commit\n")
      git("commit", "-qm", "concurrent edit", "--", file)
      changed = true
    }
    return result
  }
  const result = await moveTask({ deskRoot: f.root, input: { track: "t", slug: "job", to_slug: "work" }, spawnGit, schedulePush: () => {} })
  assert.ok(changed)
  assert.match(git("show", `HEAD:${file}`), /other commit/u)
  git("fetch", "-q", "origin")
  if (conflict) {
    assert.equal(result.commit?.status, "failed")
    assert.equal(git("rev-parse", "origin/main"), before)
  } else {
    assert.equal(result.commit, undefined)
    assert.equal(git("show", "origin/main:shared.md"), await fs.readFile(f.kept, "utf8"))
  }
})

for (const draft of [true, false]) test(`a divergent branch keeps ${draft ? "a last-minute staged draft" : "the staged move when Git cannot read the original tree"}`, async () => {
  const f = await linkedCard({ git: true, kept: "shared.md", link: () => "../../shared.md" })
  const git = await onFeatureBranch(f.root)
  await fs.writeFile(path.join(f.root, "feature.md"), "feature\n")
  commitAll(f.root)
  let pushed = false, injected = false
  const spawnGit = (cmd, args, options) => {
    if (pushed && !draft && args.includes("ls-tree") && args.includes("HEAD")) {
      injected = true
      return { status: 128, stdout: "", stderr: "cannot read the tree" }
    }
    if (pushed && draft && !injected && (args.includes("reset") || args.includes("read-tree") && args.includes("-m"))) {
      const blob = spawnSync("git", ["hash-object", "-w", "--stdin"], { cwd: f.root, input: "another draft\n", encoding: "utf8" })
      git("update-index", "--cacheinfo", `100644,${blob.stdout.trim()},shared.md`)
      injected = true
    }
    const result = spawnSync(cmd, args, options)
    if (args.includes("push") && result.status === 0) pushed = true
    return result
  }
  const result = await moveTask({ deskRoot: f.root, input: { track: "t", slug: "job", to_slug: "work" }, spawnGit, schedulePush: () => {} })
  assert.equal(result.commit, undefined)
  assert.ok(injected)
  assert.equal(git("show", ":shared.md"), draft ? "another draft\n" : await fs.readFile(f.kept, "utf8"))
  git("fetch", "-q", "origin")
  assert.equal(git("show", "origin/main:shared.md"), await fs.readFile(f.kept, "utf8"))
})

test("a link replaced before the private add stays outside the linked move commit", async () => {
  const f = await linkedCard({ git: true, link: () => "../shared.md" })
  const file = path.join(f.root, "t/work/task.md")
  let changed = false
  const spawnGit = (cmd, args, options) => {
    if (!changed && args.includes("add") && options.env?.GIT_INDEX_FILE) {
      unlinkSync(file)
      symlinkSync("../keeper/task.md", file)
      changed = true
    }
    return spawnSync(cmd, args, options)
  }
  const result = await moveTask({ deskRoot: f.root, input: { track: "t", slug: "job", to_slug: "work" }, spawnGit, schedulePush: () => {} })
  assert.ok(changed)
  assert.equal(result.commit, undefined)
  assert.equal(gitIn(f.root)("show", "HEAD:t/work/task.md"), "../shared.md")
  assert.equal(await fs.realpath(file), await fs.realpath(path.join(f.root, "t/keeper/task.md")))
})

test("a regular card replaced by a link during a mixed track rename stays regular in the commit", async () => {
  const f = await linkedCard({ git: true, link: () => "../shared.md" })
  const git = gitIn(f.root)
  const file = path.join(f.root, "v/keeper/task.md")
  let changed = false
  const spawnGit = (cmd, args, options) => {
    if (!changed && args.includes("add") && options.env?.GIT_INDEX_FILE) {
      unlinkSync(file)
      symlinkSync("../shared.md", file)
      changed = true
    }
    return spawnSync(cmd, args, options)
  }
  const result = await renameTrack({ deskRoot: f.root, input: { track: "t", to: "v" }, spawnGit, schedulePush: () => {} })
  assert.equal(result.commit, undefined)
  assert.match(git("ls-tree", "HEAD", "v/keeper/task.md"), /^100644 /u)
  assert.match(git("show", "HEAD:v/keeper/task.md"), /^track: v$/mu)
  assert.ok((await fs.lstat(file)).isSymbolicLink())
})

test("allow_dirty does not stage a new draft in a linked target inside the track", async () => {
  const f = await linkedCard({ git: true, link: () => "../shared.md" })
  const git = gitIn(f.root)
  const before = git("show", ":t/shared.md")
  let changed = false
  const spawnGit = (cmd, args, options) => {
    if (!changed && args.includes("--modified")) {
      appendFileSync(f.kept, "\nnew draft\n")
      changed = true
    }
    return spawnSync(cmd, args, options)
  }
  await assert.rejects(renameTrack({ deskRoot: f.root, input: { track: "t", to: "v", allow_dirty: true }, spawnGit, schedulePush: () => {} }), /linked card.*Nothing was/u)
  assert.equal(git("show", ":t/shared.md"), before)
  assert.match(await fs.readFile(f.kept, "utf8"), /new draft/u)
  assert.equal(gitStatus(f.root), " M t/shared.md\n")
})

for (const phase of ["add", "locked read", "read-back"]) test(`a failed linked move ${phase} reports what happened without promising a retry`, async () => {
  const f = await linkedCard({ git: true, kept: "shared.md", link: () => "../../shared.md" })
  const git = gitIn(f.root)
  const before = git("rev-parse", "HEAD")
  let staging = false, staged = false
  const spawnGit = (cmd, args, options) => {
    if (storingTarget(args)) staging = true
    if (linkedUpdate(args, options)) staged = true
    const failRead = phase === "locked read" ? staging : staged
    if (phase === "add" ? args.includes("add") : failRead && args.includes("ls-files") && args.includes("-s")) {
      return { status: 128, stdout: "", stderr: "fatal: failed" }
    }
    return spawnSync(cmd, args, options)
  }
  const result = await moveTask({ deskRoot: f.root, input: { track: "t", slug: "job", to_slug: "work" }, spawnGit, schedulePush: () => {} })
  assert.equal(result.commit.status, "failed")
  assert.match(result.commit.reason, phase === "add" ? /git add/i : /ls-files/i)
  assert.doesNotMatch(JSON.stringify(result), /another writer|call the move tool again|the same write commits/i)
  assert.equal(git("rev-parse", "HEAD"), before)
  assert.equal(await exists(path.join(f.root, "t/work/task.md")), true)
})

test("track rename in a worktree publishes a linked card the default branch never had", async () => {
  const f = await linkedCard({ git: true, kept: "shared.md", link: () => "../../shared.md" })
  const git = await onFeatureBranch(f.root)
  await fs.copyFile(f.kept, path.join(f.root, "new.md"))
  await fs.mkdir(path.join(f.root, "t", "new"))
  await fs.symlink("../../new.md", path.join(f.root, "t", "new", "task.md"))
  commitAll(f.root)
  const result = await renameTrack({ deskRoot: f.root, input: { track: "t", to: "v" }, schedulePush: () => {} })
  assert.equal(result.commit, undefined)
  git("fetch", "-q", "origin")
  assert.equal(git("show", "origin/main:new.md"), await fs.readFile(path.join(f.root, "new.md"), "utf8"))
})

test("task rename in a worktree publishes a linked card made anew where the default branch had taken one out", async () => {
  const f = await linkedCard({ git: true, kept: "shared.md", link: () => "../../shared.md" })
  const text = await fs.readFile(f.kept, "utf8")
  const git = await onFeatureBranch(f.root)
  git("rm", "-q", "shared.md")
  commitAll(f.root)
  git("push", "-q", "origin", "feature:main")
  await fs.writeFile(f.kept, `${text}\nmade anew\n`)
  commitAll(f.root)
  const result = await moveTask({ deskRoot: f.root, input: { track: "t", slug: "job", to_slug: "work" }, schedulePush: () => {} })
  assert.equal(result.commit, undefined)
  git("fetch", "-q", "origin")
  assert.match(git("show", "origin/main:shared.md"), /made anew/u)
})

test("task rename in a worktree stops when Git can't say why the default branch lacks the linked card", async () => {
  const f = await linkedCard({ git: true, kept: "shared.md", link: () => "../../shared.md" })
  const git = await onFeatureBranch(f.root)
  git("switch", "-q", "main")
  git("rm", "-q", "shared.md")
  commitAll(f.root)
  git("push", "-q", "origin", "main")
  const there = git("rev-parse", "main")
  git("switch", "-q", "feature")
  const spawnGit = (cmd, args, options) => args.includes("log") && args.includes("--name-status") && args.includes("shared.md")
    ? { status: null, stdout: "", stderr: "" } : spawnSync(cmd, args, options)
  const result = await moveTaskWith(task_update, { deskRoot: f.root, input: { track: "t", slug: "job", to_slug: "work" }, spawnGit, schedulePush: () => {} })
  assert.match(result.commit?.reason ?? "", /Git returned no history or comparison/u)
  git("fetch", "-q", "origin")
  assert.equal(git("rev-parse", "origin/main"), there)
})

test("task rename in a worktree knows its own move when the push landed but was answered as rejected", async () => {
  const f = await linkedCard({ git: true, kept: "t/job/card.md", link: () => "card.md" })
  const git = await onFeatureBranch(f.root)
  const other = path.join(await mkTempDeskRoot(), "other")
  let landed = false
  const spawnGit = (cmd, args, options) => {
    const result = spawnSync(cmd, args, options)
    if (landed || !args.includes("push") || result.status !== 0) return result
    landed = true
    git("clone", "-q", git("remote", "get-url", "origin").trim(), other)
    const there = gitIn(other)
    there("config", "user.email", "test@example.com")
    there("config", "user.name", "Test")
    appendFileSync(path.join(other, "t", "track.md"), "\nsomebody else's note\n")
    commitAll(other)
    there("push", "-q", "origin", "main")
    return { ...result, status: 1, stderr: "! [rejected] main -> main (fetch first)" }
  }
  const result = await moveTaskWith(task_update, { deskRoot: f.root, input: { track: "t", slug: "job", to_slug: "work" }, spawnGit, schedulePush: () => {} })
  assert.equal(landed, true)
  assert.equal(result.commit, undefined)
  git("fetch", "-q", "origin")
  assert.match(git("show", "origin/main:t/track.md"), /somebody else's note/u)
  assert.equal(git("show", "origin/main:t/work/card.md"), await fs.readFile(path.join(f.root, "t", "work", "card.md"), "utf8"))
})

for (const git of [true, false]) test(`track rename updates two cards sharing one linked target (${git ? "Git" : "non-Git"})`, async () => {
  const f = await linkedCard({ git, link: () => "../shared.md" })
  await fs.unlink(path.join(f.root, "t", "keeper", "task.md"))
  await fs.symlink("../shared.md", path.join(f.root, "t", "keeper", "task.md"))
  if (git) commitAll(f.root)
  const result = await renameTrackWith(track_update, { deskRoot: f.root, input: { slug: "t", rename_to: "v" }, schedulePush: () => {} })
  assert.equal(result.commit, undefined)
  for (const task of ["job", "keeper"]) await assertSameCard(f.root, `v/${task}`, path.join(f.root, "v/shared.md"), "v")
  if (!git) return
  assert.equal(gitStatus(f.root), "")
  const saved = spawnSync("git", ["show", "HEAD:v/shared.md"], { cwd: f.root, encoding: "utf8" })
  assert.equal(saved.stdout, await fs.readFile(path.join(f.root, "v", "shared.md"), "utf8"))
})

for (const [link, target] of [["job", "keeper"], ["keeper", "job"]]) {
  test(`track rename commits a real card and a link to it (${link} links to ${target})`, async () => {
    const root = await mkTempDeskRoot()
    initGit(root)
    await mkTrack(root, "t", { rows: ["job", "keeper"] })
    for (const slug of ["job", "keeper"]) await task_create({ deskRoot: root, input: { track: "t", slug, title: "T" } })
    await fs.unlink(path.join(root, "t", link, "task.md"))
    await fs.symlink(`../${target}/task.md`, path.join(root, "t", link, "task.md"))
    commitAll(root)
    const result = await renameTrackWith(track_update, { deskRoot: root, input: { slug: "t", rename_to: "v" }, schedulePush: () => {} })
    assert.equal(result.commit, undefined)
    assert.equal(gitStatus(root), "")
    const saved = spawnSync("git", ["show", `HEAD:v/${target}/task.md`], { cwd: root, encoding: "utf8" })
    assert.equal(saved.stdout, await fs.readFile(path.join(root, "v", target, "task.md"), "utf8"))
  })
}

for (const git of [true, false]) {
  const desk = git ? "Git desk" : "non-Git desk"

  test(`task_update refuses to_track before anything changes when a relative task.md link would break (${desk})`, async () => {
    const f = await linkedCard({ git, link: () => "../shared.md" })
    for (const extra of [{}, { status: "processing" }]) {
      await assertRefused({ ...f, git, code: MOVE_REFUSED,
        run: () => moveTaskWith(task_update, { deskRoot: f.root, input: { track: "t", slug: "job", to_track: "u", ...extra }, schedulePush: () => {} }) })
    }
  })

  // Windows collapses `..` before it follows a link, so there the missing folder doesn't matter and the card stays linked.
  test(`task_update ${process.platform === "win32" ? "allows" : "refuses"} to_track when task.md links out through a folder that only the old track has (${desk})`, async () => {
    const f = await linkedCard({ git, kept: "shared.md", link: () => "../keeper/../../shared.md" })
    const run = () => moveTask({ deskRoot: f.root, input: { track: "t", slug: "job", to_track: "u" }, schedulePush: () => {} })
    if (process.platform !== "win32") return assertRefused({ ...f, git, code: MOVE_REFUSED, run })
    await run()
    await assertSameCard(f.root, "u/job", f.kept, "u")
  })

  for (const [name, options] of [
    ["a relative link that leads to the same card from the new track", { kept: "shared.md", link: () => "../../shared.md" }],
    ["an absolute link", { link: (root) => path.join(root, "t", "shared.md") }],
  ]) {
    test(`task_update moves ${name} to another track (${desk})`, async () => {
      const f = await linkedCard({ git, ...options })
      const result = await moveTask({ deskRoot: f.root, input: { track: "t", slug: "job", to_track: "u" }, schedulePush: () => {} })
      assert.equal(result.to, "u/job")
      await assertSameCard(f.root, "u/job", f.kept, "u")
    })
  }

  test(`a task rename in the same track and a track rename keep a relative task.md link (${desk})`, async () => {
    const f = await linkedCard({ git, link: () => "../shared.md" })
    await moveTask({ deskRoot: f.root, input: { track: "t", slug: "job", to_slug: "work" }, schedulePush: () => {} })
    await assertSameCard(f.root, "t/work", f.kept, "t")
    if (git) commitAll(f.root)
    await renameTrack({ deskRoot: f.root, input: { track: "t", to: "v" }, schedulePush: () => {} })
    await assertSameCard(f.root, "v/work", path.join(f.root, "v", "shared.md"), "v")
  })

  test(`a move or rename that a link names the old folder for is refused before anything changes (${desk})`, async () => {
    const f = await linkedCard({ git, link: () => "../../t/shared.md" })
    await assertRefused({ ...f, git, code: "track_update_rename_task_md_link_would_change",
      run: () => renameTrack({ deskRoot: f.root, input: { track: "t", to: "v" }, schedulePush: () => {} }) })
    assert.equal(await exists(path.join(f.root, "v")), false)
  })

  test(`task_update refuses to merge a task whose relative task.md link would break (${desk})`, async () => {
    const f = await linkedCard({ git, link: () => "../shared.md" })
    await assertRefused({ ...f, git, code: MOVE_REFUSED,
      run: () => moveTask({ deskRoot: f.root, input: { track: "t", slug: "job", into_task: "keeper" }, schedulePush: () => {} }) })
  })

  // A move to another track keeps the folder's name, so only a rename breaks a link that goes through it.
  for (const [name, options, moves] of [
    ["inside its folder by absolute path", { kept: "t/job/card.md", link: (root) => path.join(root, "t", "job", "card.md") }, [{ to_track: "u" }, { to_slug: "work" }]],
    ["inside its folder through the folder's name", { kept: "t/job/card.md", link: () => "../job/card.md" }, [{ to_slug: "work" }]],
  ]) {
    test(`task_update refuses a move when task.md links ${name} (${desk})`, async () => {
      const f = await linkedCard({ git, ...options })
      for (const to of moves) {
        await assertRefused({ ...f, git, code: MOVE_REFUSED,
          run: () => moveTask({ deskRoot: f.root, input: { track: "t", slug: "job", ...to }, schedulePush: () => {} }) })
      }
    })
  }

  test(`merging a task whose task.md is an absolute link ${git ? "is refused before anything changes" : "works"} (${desk})`, async () => {
    const f = await linkedCard({ git, link: (root) => path.join(root, "t", "shared.md") })
    const run = () => moveTask({ deskRoot: f.root, input: { track: "t", slug: "job", into_task: "keeper" }, schedulePush: () => {} })
    if (git) return assertRefused({ ...f, git, code: "task_update_move_linked_card_cannot_be_merged", run })
    await run()
    assert.equal((await readFront(f.kept)).data.merged_into, "keeper")
  })
}

const FOLDER_REFUSED = "task_update_move_linked_task_folder"

for (const git of [true, false]) {
  const desk = git ? "Git desk" : "non-Git desk"
  const move = (f, to) => moveTask({ deskRoot: f.root, input: { track: "t", slug: "job", ...to }, schedulePush: () => {} })
  const rename = (f) => renameTrack({ deskRoot: f.root, input: { track: "t", to: "v" }, schedulePush: () => {} })

  for (const [name, options, to] of [
    ["to another track when its folder is a relative link that would break", { kept: "t/_kept", link: () => "_kept" }, { to_track: "u" }],
    ["into another task when its folder is a relative link that would break", { link: () => "../kept" }, { into_task: "keeper" }],
  ]) {
    test(`task_update refuses to move a task ${name} (${desk})`, async () => {
      const f = await linkedFolder({ git, ...options })
      await assertRefused({ ...f, git, code: FOLDER_REFUSED, run: () => move(f, to) })
    })
  }

  test(`task_update refuses to merge a linked task folder into the task it leads to (${desk})`, async () => {
    const f = await linkedFolder({ git, kept: "t/kept", link: (root) => path.join(root, "t", "kept") })
    await assertRefused({ ...f, git, code: "task_update_move_a_task_cannot_be_merged", run: () => move(f, { into_task: "kept" }) })
  })

  test(`task_update ${git ? "refuses to merge" : "merges"} a task into one whose folder is a link (${desk})`, async () => {
    const f = await linkedFolder({ git, link: () => "../kept" })
    const run = () => moveTask({ deskRoot: f.root, input: { track: "t", slug: "keeper", into_task: "job" }, schedulePush: () => {} })
    if (git) return assertRefused({ ...f, git, code: "task_update_move_into_linked_folder", run })
    const { to } = await run()
    assert.equal((await readFront(path.join(f.root, to, "merged-task.md"))).data.merged_into, "job")
  })

  // Git stages nothing behind a link, so on a Git desk these are refused although the link would still work.
  for (const [name, options, to, folder] of [
    ["to another track by a relative link that still works", { link: () => "../kept" }, { to_track: "u" }, "u/job"],
    ["to a new name by a relative link that still works", { kept: "t/_kept", link: () => "_kept" }, { to_slug: "work" }, "t/work"],
    ["to another track by an absolute link", { link: (root) => path.join(root, "kept") }, { to_track: "u" }, "u/job"],
  ]) {
    test(`task_update ${git ? "refuses to move" : "moves"} a linked task folder ${name} (${desk})`, async () => {
      const f = await linkedFolder({ git, ...options })
      if (git) return assertRefused({ ...f, git, code: FOLDER_REFUSED, run: () => move(f, to) })
      await move(f, to)
      await assertSameCard(f.root, folder, f.kept, folder.split("/")[0])
    })
  }

  for (const [name, options] of [
    ["a task folder", { kept: "t/_kept", link: () => "../t/_kept" }],
    ["an archived task folder", { at: "_archive/job", link: () => "../../t/../kept" }],
  ]) {
    // Windows collapses `..` before it follows a link, so there the second link doesn't go through the old name.
    const refused = process.platform !== "win32" || !name.includes("archived")
    test(`a track rename ${refused ? "refuses" : "keeps"} ${name} linked through the track's old name (${desk})`, async () => {
      const f = await linkedFolder({ git, ...options })
      if (refused) return assertRefused({ ...f, git, code: "track_update_rename_linked_task_folder", run: () => rename(f) })
      await rename(f)
      assert.equal(await fs.realpath(path.join(f.root, "v", "_archive", "job", "task.md")), await fs.realpath(f.kept))
    })
  }

  test(`a track rename keeps a linked task folder that still leads to the same place (${desk})`, async () => {
    const f = await linkedFolder({ git, link: () => "../kept" })
    await fs.symlink("track.md", path.join(f.root, "t", "notes.md"))
    if (git) commitAll(f.root)
    await rename(f)
    assert.equal(await fs.realpath(path.join(f.root, "v", "job", "task.md")), await fs.realpath(f.kept))
  })
}

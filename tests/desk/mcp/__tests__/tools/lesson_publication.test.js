import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { mkTempRoot } from "../_temp_roots.js"
import { lesson_add } from "../../../../../plugins/desk/mcp/src/tools/lesson.js"
import { desk_save } from "../../../../../plugins/desk/mcp/src/tools/desk-save.js"
import { SHELF_HEADER } from "../../../../../plugins/desk/mcp/src/runtime/lessons-shelf.js"
import { today } from "../../../../../plugins/desk/mcp/src/util/fm.js"
import { diverged, push, refused, remoteFixture } from "./_desk_save_worktree.js"
import { assertRoute } from "./_route_around.js"

function git(root, ...args) {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8", windowsHide: true, timeout: 10_000 })
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`)
  return result.stdout.trim()
}

const line = (topic, body) => `- **${topic}.** ${body} (2026-01-01)\n`
const shelf = (lessons) => `${SHELF_HEADER}\n## Lessons\n\n${lessons}`
const noop = () => {}

for (const failure of ["dirty", "stage"]) test(`a lesson rewrite left by ${failure} does not make a later restored shelf look intentional`, async () => {
  const { mine, publish, remoteShelf } = await fixture(true)
  publish("Theirs", "Their published wording.")
  const args = { deskRoot: mine, env: {}, personOf: async () => ({ status: "ok", personPrefix: "" }), schedulePush: noop }
  const first = await lesson_add({ ...args, input: { scope: "personal", topic: "Mine", body: "My wording." } })
  assert.equal(first.in_effect, true, JSON.stringify(first))
  const before = remoteShelf()
  if (failure === "dirty") {
    const file = path.join(mine, "LESSONS.md")
    writeFileSync(file, `${readFileSync(file, "utf8")}\nAnother session's edit.\n`)
  }
  const failing = (command, gitArgs, options) => {
    if (failure === "stage" && gitArgs.includes("add")) return { status: 1, stdout: "", stderr: "stage failed" }
    return spawnSync(command, gitArgs, options)
  }
  const held = await lesson_add({ ...args, spawnGit: failing, input: { scope: "personal", topic: "Held", body: "Held locally." } })
  assert.equal(held.in_effect, false, JSON.stringify(held))
  if (failure === "stage") assert.match(held.commit?.reason ?? "", /stage failed/u, JSON.stringify(held))
  git(mine, "restore", "--source=HEAD", "--staged", "--worktree", "--", "LESSONS.md")
  writeFileSync(path.join(mine, "LESSONS.md"), `${readFileSync(path.join(mine, "LESSONS.md"), "utf8")}\nManual edit.\n`)
  const saved = await desk_save({ deskRoot: mine, input: { paths: ["LESSONS.md"], message: "Save" }, schedulePush: noop })
  assert.equal(saved.status, "commit_failed", JSON.stringify(saved))
  assert.match(saved.commit.reason, /can't tell whether you took/u)
  assert.equal(remoteShelf(), before)
})

async function fixture(diverged, { emptyShelf = false, trackedEmpty = false } = {}) {
  const root = await mkTempRoot("desk-lesson-publication-")
  const origin = path.join(root, "origin.git")
  const writer = path.join(root, "writer")
  const mine = path.join(root, "mine")
  mkdirSync(writer)
  git(root, "init", "-q", "--bare", "-b", "main", origin)
  git(writer, "init", "-q", "-b", "main")
  git(writer, "config", "user.email", "test@example.com")
  git(writer, "config", "user.name", "Test")
  writeFileSync(path.join(writer, "AGENTS.md"), "# Invented desk\n")
  if (!emptyShelf) writeFileSync(path.join(writer, "LESSONS.md"), shelf(line("Seed", "Keep this rule.")))
  if (trackedEmpty) writeFileSync(path.join(writer, "LESSONS.md"), "")
  git(writer, "add", ".")
  git(writer, "commit", "-qm", "seed")
  git(writer, "remote", "add", "origin", origin)
  git(writer, "push", "-qu", "origin", "main")
  git(writer, "remote", "set-head", "origin", "main")
  git(writer, "worktree", "add", "-qb", "lesson-worker", mine)
  if (diverged) {
    writeFileSync(path.join(mine, "branch-only.md"), "Unrelated local work.\n")
    git(mine, "add", "branch-only.md")
    git(mine, "commit", "-qm", "branch-only work")
  }
  const publish = (topic, body) => {
    writeFileSync(path.join(writer, "LESSONS.md"), shelf((emptyShelf ? "" : line("Seed", "Keep this rule.")) + line(topic, body)))
    git(writer, "add", "LESSONS.md")
    git(writer, "commit", "-qm", "another writer records a lesson")
    git(writer, "push", "-q", "origin", "main")
  }
  const remoteShelf = () => git(origin, "show", "main:LESSONS.md")
  return { origin, writer, mine, publish, remoteShelf }
}

test("a stale shelf deletion keeps the folder that another session published in its place", async () => {
  const { root, worktree, show, save } = await remoteFixture({ "LESSONS.md": shelf(line("Seed", "Original")) })
  await push(root, async (write) => {
    git(root, "rm", "-q", "LESSONS.md")
    await write("LESSONS.md/keep.md", "Published child.\n")
  })
  git(worktree, "rm", "-q", "LESSONS.md")
  refused(await save(["LESSONS.md"]), "LESSONS.md/keep.md")
  assert.equal(show("LESSONS.md/keep.md"), "Published child.")
})

test("a return to HEAD's lesson wording still reports a conflict with a later push", async () => {
  const initial = shelf(`- **Same.** Initial. (${today()})\n`)
  const { deskRoot, pushLatest, show, at } = await diverged({ "LESSONS.md": initial, "AGENTS.md": "# Desk\n" })
  const add = (body) => lesson_add({
    deskRoot, env: {}, personOf: async () => ({ status: "ok", personPrefix: "" }),
    input: { scope: "personal", topic: "Same", body }, schedulePush: noop,
  })
  assert.equal((await add("Intermediate.")).in_effect, true)
  await pushLatest((write) => write("LESSONS.md", shelf(line("Same", "Their wording."))))
  const result = await add("Initial.")
  assert.equal(result.in_effect, false, JSON.stringify(result))
  assert.match(result.commit.reason, /Their wording.*Initial/u)
  assertRoute(result.route_around)
  const again = await add("Initial.")
  assert.equal(again.in_effect, false, JSON.stringify(again))
  assertRoute(again.route_around)
  assert.match(show("LESSONS.md"), /Their wording/u)
  assert.match(readFileSync(at("LESSONS.md"), "utf8"), /Initial/u)
})

test("a mixed reset cannot republish a lesson another session took out", async () => {
  const a = line("A", "First.")
  const b = line("B", "Removed.")
  const { worktree, pushLatest, write, save, show } = await diverged({ "LESSONS.md": shelf(a) })
  await write("LESSONS.md", shelf(a + b))
  git(worktree, "commit", "-qam", "Add B")
  git(worktree, "push", "-q", "origin", "HEAD:main")
  await pushLatest((write) => write("LESSONS.md", shelf(a)))
  git(worktree, "reset", "-q", "HEAD~1")
  await write("LESSONS.md", shelf(a + b + line("C", "Third.")))
  refused(await save(["LESSONS.md"]), "LESSONS.md")
  assert.equal(show("LESSONS.md"), shelf(a).trim())
})

for (const [apart, undo] of [[false, false], [true, false], [true, true]]) test(`a new lesson keeps a mode change pushed on the shelf${apart ? " from a diverged worktree" : ""}${undo ? " after a remote undo during the push" : ""}`, async () => {
  const { mine, writer, origin, remoteShelf } = await fixture(apart)
  git(writer, "update-index", "--chmod=+x", "LESSONS.md")
  git(writer, "commit", "-qm", "Change shelf mode")
  git(writer, "push", "-q", "origin", "main")
  let restored = false
  const spawnGit = (command, args, options) => {
    if (undo && !restored && args.includes("push")) {
      restored = true
      git(writer, "update-index", "--chmod=-x", "LESSONS.md")
      git(writer, "commit", "-qm", "Restore shelf mode")
      git(writer, "push", "-q", "origin", "main")
    }
    return spawnSync(command, args, options)
  }
  const add = () => lesson_add({
    deskRoot: mine, env: {}, spawnGit, personOf: async () => ({ status: "ok", personPrefix: "" }),
    input: { scope: "personal", topic: "Mine", body: "My wording." }, schedulePush: noop,
  })
  const result = await add()
  assert.equal(result.in_effect, true, JSON.stringify(result))
  assert.equal(restored, undo)
  const expected = undo ? /^100644 /u : /^100755 /u
  assert.match(remoteShelf(), /Seed[\s\S]*My wording/u)
  assert.match(git(origin, "ls-tree", "main", "--", "LESSONS.md"), expected)
  const retry = await add()
  assert.equal(retry.in_effect, true, JSON.stringify(retry))
  await desk_save({ deskRoot: mine, input: { paths: ["LESSONS.md"], message: "Save shelf" }, schedulePush: noop })
  assert.match(git(origin, "ls-tree", "main", "--", "LESSONS.md"), expected)
})

test("repeating a refused lesson does not report the staged wording as in effect", async () => {
  const { mine, publish, remoteShelf } = await fixture(false)
  publish("Mine", "Their published wording.")
  const add = () => lesson_add({
    deskRoot: mine, env: {}, personOf: async () => ({ status: "ok", personPrefix: "" }),
    input: { scope: "personal", topic: "Mine", body: "My new wording." }, schedulePush: noop,
  })
  assert.equal((await add()).in_effect, false)
  const again = await add()
  assert.equal(again.in_effect, false, JSON.stringify(again))
  assertRoute(again.route_around)
  assert.match(remoteShelf(), /Their published wording\./u)
})

test("the next lesson from a diverged worktree starts from the shelf just published", async () => {
  const { mine, publish, remoteShelf } = await fixture(true)
  publish("Theirs", "Their published wording.")
  for (const topic of ["First", "Second", "Second"]) {
    const result = await lesson_add({
      deskRoot: mine, env: {}, personOf: async () => ({ status: "ok", personPrefix: "" }),
      input: { scope: "personal", topic, body: "My wording." }, schedulePush: noop,
    })
    assert.equal(result.in_effect, true, JSON.stringify(result))
  }
  assert.match(remoteShelf(), /Their published wording\.[\s\S]*First[\s\S]*Second/u)
})

for (const [sameTopic, trackedEmpty] of [[false, false], [true, false], [false, true]]) {
  test(`lesson_add keeps ${sameTopic ? "both first wordings visible" : "both first lessons"} when a shelf is ${trackedEmpty ? "empty" : "created"} during publication`, async () => {
    const { mine, publish, remoteShelf } = await fixture(false, { emptyShelf: true, trackedEmpty })
    let raced = false
    const spawnGit = (command, args, options) => {
      if (!raced && args.includes("push")) {
        raced = true
        publish(sameTopic ? "Mine" : "Theirs", "Their published wording.")
      }
      return spawnSync(command, args, options)
    }
    const result = await lesson_add({
      deskRoot: mine, env: {}, personOf: async () => ({ status: "ok", personPrefix: "" }),
      input: { scope: "personal", topic: "Mine", body: "My new wording." },
      spawnGit, schedulePush: noop,
    })
    assert.equal(raced, true)
    assert.match(remoteShelf(), /Their published wording\./u)
    if (sameTopic) {
      assert.equal(result.in_effect, false, JSON.stringify(result))
      assert.match(result.commit.reason, /Their published wording.*My new wording/u)
      assert.match(result.route_around.steps[1].step, /lesson_add/u)
      assert.match(readFileSync(path.join(mine, "LESSONS.md"), "utf8"), /My new wording\./u)
    } else {
      assert.equal(result.in_effect, true, JSON.stringify(result))
      assert.match(remoteShelf(), /My new wording\./u)
    }
  })
}

for (const diverged of [false, true]) {
  for (const timing of ["before", "during"]) {
    for (const sameTopic of [false, true]) {
      test(`lesson_add keeps a pushed ${sameTopic ? "same-topic wording" : "different lesson"} ${timing} publication${diverged ? " from a diverged worktree" : ""}`, async () => {
        const { mine, publish, remoteShelf } = await fixture(diverged)
        const topic = sameTopic ? "Mine" : "Theirs"
        let raced = false
        if (timing === "before") publish(topic, "Their published wording.")
        const racing = (command, args, options) => {
          if (timing === "during" && !raced && args.includes("push")) {
            raced = true
            publish(topic, "Their published wording.")
          }
          return spawnSync(command, args, options)
        }
        const result = await lesson_add({
          deskRoot: mine, env: {}, personOf: async () => ({ status: "ok", personPrefix: "" }),
          input: { scope: "personal", topic: "Mine", body: "My new wording." },
          spawnGit: racing, schedulePush: noop,
        })
        if (timing === "during") assert.equal(raced, true, "the push actually raced")
        assert.match(remoteShelf(), /Their published wording\./u, "the published lesson never disappears")
        assert.match(remoteShelf(), /Keep this rule\./u)
        if (sameTopic) {
          assert.equal(result.in_effect, false, JSON.stringify(result))
          assert.match(result.commit.reason, /LESSONS\.md/u)
          assertRoute(result.route_around)
          assert.match(readFileSync(path.join(mine, "LESSONS.md"), "utf8"), /My new wording\./u, "the refused wording stays local")
        } else {
          assert.equal(result.in_effect, true, JSON.stringify(result))
          assert.match(remoteShelf(), /My new wording\./u)
          assert.match(readFileSync(path.join(mine, "LESSONS.md"), "utf8"), /Their published wording\./u, "the next write starts from both lessons")
        }
        if (diverged) assert.match(git(mine, "show", "HEAD:branch-only.md"), /Unrelated local work\./u)
      })
    }
  }
}

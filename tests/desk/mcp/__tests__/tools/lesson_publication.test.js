import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { mkTempRoot } from "../_temp_roots.js"
import { lesson_add } from "../../../../../plugins/desk/mcp/src/tools/lesson.js"
import { SHELF_HEADER } from "../../../../../plugins/desk/mcp/src/runtime/lessons-shelf.js"
import { assertRoute } from "./_route_around.js"

function git(root, ...args) {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8", windowsHide: true, timeout: 10_000 })
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`)
  return result.stdout.trim()
}

const line = (topic, body) => `- **${topic}.** ${body} (2026-01-01)\n`
const shelf = (lessons) => `${SHELF_HEADER}\n## Lessons\n\n${lessons}`
const noop = () => {}

async function fixture(diverged, { emptyShelf = false } = {}) {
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

for (const sameTopic of [false, true]) {
  test(`lesson_add keeps ${sameTopic ? "both first wordings visible" : "both first lessons"} when a shelf is created during publication`, async () => {
    const { mine, publish, remoteShelf } = await fixture(false, { emptyShelf: true })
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

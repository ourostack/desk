import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { mkTempRoot } from "../_temp_roots.js"
import { renderNote } from "../../../../../plugins/desk/mcp/src/runtime/inbox.js"
import { ackNote } from "../../../../../plugins/desk/mcp/src/tools/note.js"
import { improvement_open, improvement_update } from "../../../../../plugins/desk/mcp/src/tools/improvement.js"
import { task_archive } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { track_update } from "../../../../../plugins/desk/mcp/src/tools/track.js"

function git(root, ...args) {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8", windowsHide: true })
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`)
  return result.stdout.trim()
}

const noop = () => {}
const note = "desks/reader/_inbox/note.md"
const archive = "track/card/notes.md"
const track = "track/track.md"
const files = {
  "_meta/desks.md": "| alias | identity | path |\n| --- | --- | --- |\n| reader | reader@example.com | desks/reader |\n",
  [note]: renderNote({ from: "sender", to: "reader", created: "2026-01-01T00:00:00Z", subject: "Example", related: [], body: "Original note." }),
  [archive]: "Original notes.\n",
  "track/card/task.md": "---\ntitle: Card\nstatus: processing\n---\n\nCard.\n",
  [track]: "---\nschema_version: 1\ntitle: Track\nstatus: active\nscope: garden work; not house work\n---\n\nOriginal track.\n",
}

async function fixture() {
  const root = await mkTempRoot("desk-writer-publication-")
  const origin = path.join(root, "origin.git")
  const writer = path.join(root, "writer")
  const mine = path.join(root, "mine")
  mkdirSync(writer)
  git(root, "init", "-q", "--bare", "-b", "main", origin)
  git(writer, "init", "-q", "-b", "main")
  git(writer, "config", "user.email", "test@example.com")
  git(writer, "config", "user.name", "Test")
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(writer, file)), { recursive: true })
    writeFileSync(path.join(writer, file), text)
  }
  git(writer, "add", ".")
  git(writer, "commit", "-qm", "seed")
  const input = { source: "andon", id: "example/project#1", evidence: ["job:0123456789abcdef0123456789abcdef"] }
  const opened = await improvement_open({ deskRoot: writer, input, schedulePush: noop })
  assert.equal(opened.result, "opened", JSON.stringify(opened))
  const improvement = `_meta/improvement/${opened.file_name}`
  git(writer, "remote", "add", "origin", origin)
  git(writer, "push", "-qu", "origin", "main")
  git(writer, "remote", "set-head", "origin", "main")
  git(writer, "worktree", "add", "-qb", "worker", mine)
  return { origin, writer, mine, improvement, key: `andon:example/project#1` }
}

test("an improvement writer does not undo a published restore of the old card", async () => {
  const { origin, writer, mine, improvement, key } = await fixture()
  writeFileSync(path.join(mine, "branch-only.md"), "Unrelated work.\n")
  git(mine, "add", "branch-only.md")
  git(mine, "commit", "-qm", "branch work")
  const seed = git(origin, "show", `main:${improvement}`)
  const closed = await improvement_update({
    deskRoot: mine, input: { key, state: "closed_unverified", close_reason: "wont_fix" }, schedulePush: noop,
  })
  assert.equal(closed.status, "updated", JSON.stringify(closed))
  git(writer, "pull", "-q", "--ff-only")
  writeFileSync(path.join(writer, improvement), `${seed}\n`)
  git(writer, "commit", "-qam", "restore old card")
  git(writer, "push", "-q", "origin", "main")
  const before = git(origin, "show", `main:${improvement}`)
  const reopened = await improvement_open({
    deskRoot: mine,
    input: { source: "andon", id: "example/project#1", evidence: ["job:0123456789abcdef0123456789abcdef"] },
    schedulePush: noop,
  })
  assert.equal(reopened.commit, "commit_failed", JSON.stringify(reopened))
  assert.equal(git(origin, "show", `main:${improvement}`), before)
})

test("an unreadable archive index leaves the source in place and publishes nothing", async () => {
  const { origin, writer, mine } = await fixture()
  git(writer, "rm", "-q", archive)
  git(writer, "commit", "-qm", "Remove the source")
  git(writer, "push", "-q", "origin", "main")
  const before = git(origin, "rev-parse", "main")
  const spawnGit = (command, args, options) => args.includes("ls-files") && args.includes("-s") && args.at(-1) === archive
    ? { status: 1, stderr: "index unavailable", stdout: "" } : spawnSync(command, args, options)
  await assert.rejects(task_archive({
    deskRoot: mine, spawnGit, schedulePush: noop, input: { track: "track", slug: "card", file: "notes.md" },
  }), { code: "task_archive_file_index_unreadable" })
  assert.equal(git(origin, "rev-parse", "main"), before)
  assert.match(readFileSync(path.join(mine, archive), "utf8"), /Original notes/u)
})

for (const timing of ["before", "during"]) {
  for (const kind of ["acknowledgement", "improvement", "archive source", "archive deletion", "archive destination", "track"]) {
    test(`${kind} keeps another writer's change ${timing} publication`, async () => {
      const { origin, writer, mine, improvement, key } = await fixture()
      const destination = "track/card/_archive/notes.md"
      const changed = { acknowledgement: note, improvement, "archive source": archive, "archive deletion": archive, "archive destination": destination, track }[kind]
      const publish = () => {
        if (kind === "archive deletion") git(writer, "rm", "-q", changed)
        else {
          mkdirSync(path.dirname(path.join(writer, changed)), { recursive: true })
          appendFileSync(path.join(writer, changed), "\nPublished change.\n")
          git(writer, "add", changed)
        }
        git(writer, "commit", "-qm", "another writer")
        git(writer, "push", "-q", "origin", "main")
      }
      if (timing === "before") publish()
      let raced = false
      const spawnGit = (command, args, options) => {
        if (timing === "during" && !raced && args.includes("push")) {
          raced = true
          publish()
        }
        return spawnSync(command, args, options)
      }
      const args = { deskRoot: mine, spawnGit, schedulePush: noop }
      const result = kind === "acknowledgement"
        ? await ackNote({ ...args, person: "reader", input: { ack: note } })
        : kind === "improvement"
          ? await improvement_update({ ...args, input: { key, state: "closed_unverified", close_reason: "wont_fix" } })
          : kind.startsWith("archive")
            ? await task_archive({ ...args, input: { track: "track", slug: "card", file: "notes.md" } })
            : await track_update({ ...args, input: { slug: "track", body_append: "My track change." } })
      if (timing === "during") assert.equal(raced, true, JSON.stringify(result))
      if (kind === "archive deletion") assert.equal(git(origin, "ls-tree", "-r", "main", "--", archive, destination), "", JSON.stringify(result))
      else assert.match(git(origin, "show", `main:${changed}`), /Published change\./u, JSON.stringify(result))
      if (kind === "acknowledgement") {
        const again = await ackNote({ ...args, person: "reader", input: { ack: note } })
        assert.equal(again.committed, false, JSON.stringify(again))
        assert.ok(again.route_around?.steps.length)
        assert.match(git(origin, "show", `main:${note}`), /status: open/u)
      }
      if (kind === "track") {
        assert.match(git(origin, "show", `main:${track}`), /My track change\./u, JSON.stringify(result))
      } else {
        assert.ok(result.commit, JSON.stringify(result))
        const local = readFileSync(path.join(mine, kind.startsWith("archive") ? destination : changed), "utf8")
        assert.match(local, kind === "improvement" ? /state: "closed_unverified"/u : /Original/u)
      }
    })
  }
}

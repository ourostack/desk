// task_update moves a task's row in the track card's Tasks table when its status changes, in the documented format only.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { promises as fs, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { task_create, task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { callTool } from "../../../../../plugins/desk/mcp/src/server.js"
import { setTaskState, setTaskArchiveLinks } from "../../../../../plugins/desk/mcp/src/tools/track-row.js"
import { mkTempDeskRoot } from "./_helpers.js"
import { interruptCard } from "./_interrupt_card.js"

const TABLE = [
  "## Tasks",
  "",
  "| Slug | State | Repos | Tracker link | Doing doc |",
  "|------|-------|-------|--------------|-----------|",
  "| `api-validation-layer` | drafting | OrderService (local) | | `x/doing.md` |",
  "| `other-task` | processing | | | |",
  "",
  "## Ordering",
].join("\n")

test("setTaskState rewrites only the State cell of the task's row", () => {
  const next = setTaskState(TABLE, "api-validation-layer", "validating")
  assert.equal(next, TABLE.replace("| `api-validation-layer` | drafting |", "| `api-validation-layer` | validating |"))
  assert.equal(setTaskState(TABLE, "other-task", "done"), TABLE.replace("| `other-task` | processing |", "| `other-task` | done |"))
})

test("setTaskState leaves a card alone when there is no documented table, row, change or usable line", () => {
  assert.equal(setTaskState("no table here\n", "a", "done"), null)
  assert.equal(setTaskState(TABLE, "missing-task", "done"), null, "no row for the slug")
  assert.equal(setTaskState(TABLE, "api-validation-layer", "drafting"), null, "already says it")
  assert.equal(setTaskState("| Slug | State |\n| a | b |\n", "a", "done"), null, "a header with no separator row is not a table")
  assert.equal(setTaskState("| Name | Status |\n|---|---|\n| a | b |\n", "a", "done"), null, "other column names are not the documented table")
  assert.equal(setTaskState("```\n| Slug | State |\n|---|---|\n| a | b |\n```\n", "a", "done"), null, "a table inside a code fence is an example")
  assert.equal(setTaskState("| Slug | State |\n|---|---|\n| a |\n", "a", "done"), null, "a short row has no State cell")
  assert.equal(setTaskState("| Slug | State |\n|---|---|\n\n| a | b |\n", "a", "done"), null, "a table ends at a blank line")
  assert.equal(setTaskState("| Slug | State |", "a", "done"), null, "a header on the last line has no separator after it")
})

test("setTaskState handles bare slugs, indented rows, no trailing pipe, a second column order and CRLF", () => {
  assert.equal(setTaskState("| State | Slug |\n|---|---|\n| drafting | a |\n", "a", "done"), "| State | Slug |\n|---|---|\n| done | a |\n")
  assert.equal(setTaskState("  | Slug | State\n  |---|---\n  | a | drafting\n", "a", "done"), "  | Slug | State\n  |---|---\n  | a | done \n")
  assert.equal(setTaskState("| Slug | State |\r\n|---|---|\r\n| a | b |\r\n", "a", "done"), "| Slug | State |\r\n|---|---|\r\n| a | done |\r\n")
})

test("archive links change only the matching task row and preserve every other byte", () => {
  const links = "[task](api-validation-layer/task.md#proof) [dot](./api-validation-layer/doing.md) " +
    "[web](https://example.test/api-validation-layer/doing.md) [peer](api-validation-layer-other/task.md) " +
    "[past](_archive/api-validation-layer/task.md)"
  const before = TABLE.replace("`x/doing.md`",links).replace("\n","\r\n")
  const expected = before.replace("[task](api-validation-layer/","[task](_archive/api-validation-layer/")
    .replace("[dot](./api-validation-layer/","[dot](./_archive/api-validation-layer/")
  assert.equal(setTaskArchiveLinks(before,"api-validation-layer"),expected)
  const angle = TABLE.replace("`x/doing.md`",'[task](<api-validation-layer/report (final).md> "proof")')
  assert.equal(setTaskArchiveLinks(angle,"api-validation-layer"),
    angle.replace("<api-validation-layer/","<_archive/api-validation-layer/"))
  const reordered = "| State | Slug | Link |\r\n|---|---|---|\r\n  | done | api-validation-layer | [task](./api-validation-layer/task.md)\r\n"
  assert.equal(setTaskArchiveLinks(reordered,"api-validation-layer"),
    reordered.replace("(./api-validation-layer/","(./_archive/api-validation-layer/"))
})

test("archive links leave examples, unrelated tables, absent rows and unchanged targets alone", () => {
  for (const before of [
    "", TABLE, "| Slug | State |", "| Slug | State |\n| a | b |\n",
    "| Slug | Link |\n|---|---|\n| api-validation-layer | [task](api-validation-layer/task.md) |\n",
    "~~~\n"+TABLE.replace("`x/doing.md`","[task](api-validation-layer/task.md)")+"\n~~~\n",
    "| State | Slug |\n|---|---|\n| done |\n",
    TABLE.replace("api-validation-layer","another-task").replace("`x/doing.md`","[task](api-validation-layer/task.md)"),
    TABLE.replace("`x/doing.md`","[task](_archive/api-validation-layer/task.md)"),
  ]) assert.equal(setTaskArchiveLinks(before,"api-validation-layer"),null)
})

function git(dir, ...args) {
  const result = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout.trim()
}

async function trackDesk({ useGit = false } = {}) {
  const root = await mkTempDeskRoot()
  await fs.mkdir(path.join(root, "t"), { recursive: true })
  await fs.writeFile(path.join(root, "t", "track.md"), `---\ntitle: T\nscope: "x; not y"\nstatus: active\n---\n\n${TABLE.replace("api-validation-layer", "ship-it")}\n`)
  if (useGit) {
    git(root, "init", "-q", "-b", "main")
    git(root, "config", "user.email", "t@example.com")
    git(root, "config", "user.name", "T")
    git(root, "config", "core.autocrlf", "false")
  }
  await task_create({ deskRoot: root, input: { track: "t", slug: "ship-it", title: "Ship it", status: "drafting" } })
  if (useGit) {
    git(root, "add", ".")
    git(root, "commit", "-q", "-m", "seed")
  }
  return root
}

const moveTo = (root, status, extra = {}) => task_update({ deskRoot: root, input: { track: "t", slug: "ship-it", frontmatter: { status }, ...extra } })
const trackText = (root) => fs.readFile(path.join(root, "t", "track.md"), "utf8")

test("a sibling's status update finishes a staged track row with its own card", { skip: process.platform === "win32" }, async t => {
  const root = await trackDesk({ useGit: true })
  const quiet = { deskRoot: root, schedulePush() {} }
  await task_create({ ...quiet, input: { track: "t", slug: "other-task", title: "Other", status: "processing" } })
  await interruptCard(t, root, process.env, { track: "t", slug: "ship-it", status: "processing" })
  const result = await task_update({ ...quiet, input: { track: "t", slug: "other-task", status: "validating" } })
  assert.equal(result.recovered_track_save.commit, git(root, "rev-parse", "HEAD^"))
  assert.match(git(root, "show", "HEAD^:t/track.md"), /`ship-it` \| processing/u)
  assert.match(git(root, "show", "HEAD^:t/ship-it/task.md"), /status: processing/u)
  assert.match(git(root, "show", "HEAD:t/track.md"), /`other-task` \| validating/u)
  assert.equal(git(root, "status", "--porcelain"), "")
})

test("task_update reports a skipped non-UTF-8 track row and commits only the task", async () => {
  const root = await trackDesk({ useGit: true })
  const file = path.join(root, "t", "track.md")
  await fs.appendFile(file, Buffer.from("caf\xe9\n", "latin1"))
  git(root, "commit", "-qam", "legacy text")
  const before = await fs.readFile(file)
  const result = await moveTo(root, "processing")
  assert.equal(result.status, "updated")
  assert.deepEqual(await fs.readFile(file), before)
  assert.deepEqual(spawnSync("git", ["-C", root, "show", "HEAD:t/track.md"]).stdout, before)
  assert.match(git(root, "show", "HEAD:t/ship-it/task.md"), /status: processing/u)
  assert.match(result.track_row_note, /row.*track\.md.*not .*UTF-8/iu)
  assert.equal(git(root, "status", "--porcelain"), "")
})

test("a staged card edit during track replacement survives the refused status change", async t => {
  const root = await trackDesk({ useGit: true })
  const card = "t/ship-it/task.md"
  const file = path.join(root, card)
  const before = git(root, "rev-parse", "HEAD")
  const chmod = fs.chmod
  let calls = 0
  t.mock.method(fs, "chmod", async (name, mode) => {
    await chmod(name, mode)
    if (++calls !== 2) return
    const written = await fs.readFile(file)
    await fs.writeFile(file, "Another writer's staged version\n")
    git(root, "add", card)
    await fs.writeFile(file, written)
  })
  await assert.rejects(moveTo(root, "processing"), { code: "task_update_interrupted_save_unresolved" })
  assert.equal(git(root, "rev-parse", "HEAD"), before)
  assert.equal(git(root, "show", `:${card}`), "Another writer's staged version")
  assert.match(await trackText(root), /`ship-it` \| drafting/u)
})

test("a failed track replacement keeps the old bytes and reports why only the task changed", async (t) => {
  const root = await trackDesk()
  const file = path.join(root, "t", "track.md")
  const before = await fs.readFile(file)
  const target = await fs.realpath(file)
  const rename = fs.rename
  const errors = [Object.assign(new Error("write failed"), { code: "EIO" }), new Error("volume disconnected")]
  t.mock.method(fs, "rename", async (from, to) => {
    if (to === target) throw errors.shift()
    return rename(from, to)
  })
  for (const [status, reason] of [["processing", "EIO"], ["validating", "volume disconnected"]]) {
    const result = await moveTo(root, status)
    assert.equal(result.status, "updated")
    assert.ok(result.track_row_note.includes(reason))
    assert.deepEqual(await fs.readFile(file), before)
    assert.match(await fs.readFile(path.join(root, "t", "ship-it", "task.md"), "utf8"), new RegExp(`status: ${status}`, "u"))
  }
})

test("task_update preserves mixed line endings, literal replacement characters and padding outside State", async () => {
  const root = await trackDesk({ useGit: true })
  const file = path.join(root, "t", "track.md")
  const before = "## Tasks\r\n\n| Slug | Notes | State | Link |\n|---|---|---|---|\r\n  | ship-it | café \\| \uFFFD | drafting | [link](here)  | \t\r\nNo newline"
  await fs.writeFile(file, before)
  git(root, "commit", "-qam", "mixed endings")
  const result = await moveTo(root, "processing")
  assert.equal(result.status, "updated")
  const expected = Buffer.from(before.replace(" drafting ", " processing "))
  assert.deepEqual(await fs.readFile(file), expected)
  assert.deepEqual(spawnSync("git", ["-C", root, "show", "HEAD:t/track.md"]).stdout, expected)
})

for (const valid of [true, false]) {
  test(`task_update keeps a ${valid ? "UTF-8" : "non-UTF-8"} edit committed during the track's Git check`, async () => {
    const root = await trackDesk({ useGit: true })
    const file = path.join(root, "t", "track.md")
    const peer = (await trackText(root)).replace("`other-task` | processing", "`other-task` | done") + "Peer: café\r\n"
    const bytes = Buffer.from(peer, valid ? "utf8" : "latin1")
    let changed = false
    const spawnGit = (command, args, options) => {
      if (!changed && args.includes("status") && args.at(-1) === "track.md") {
        writeFileSync(file, bytes)
        git(root, "commit", "-qm", "peer edit", "--", "t/track.md")
        changed = true
      }
      return spawnSync(command, args, options)
    }
    const result = await task_update({ deskRoot: root, input: { track: "t", slug: "ship-it", status: "processing" }, spawnGit })
    assert.ok(changed)
    assert.equal(result.status, "updated")
    const expected = valid ? Buffer.from(peer.replace("`ship-it` | drafting", "`ship-it` | processing")) : bytes
    assert.deepEqual(await fs.readFile(file), expected)
    assert.deepEqual(spawnSync("git", ["-C", root, "show", "HEAD:t/track.md"]).stdout, expected)
    if (!valid) assert.match(result.track_row_note, /row.*track\.md.*not .*UTF-8/iu)
  })
}

for (const [name, relative, input] of [
  ["task_update", "t/ship-it/task.md", { track: "t", slug: "ship-it", status: "processing", log: "Starting" }],
  ["track_update", "t/track.md", { slug: "t", body_append: "More" }],
  ["task_update", "t/track.md", { track: "t", slug: "ship-it", to_slug: "new-name" }],
  ["track_update", "t/ship-it/task.md", { slug: "t", rename_to: "new-track" }],
  ["track_update", "t/track.md", { slug: "t", rename_to: "new-track", body_append: "More" }],
]) {
  test(`${name} refuses to rewrite non-UTF-8 ${relative}${input.rename_to ? " during a rename" : ""} before saving, logging or moving`, async () => {
    const root = await trackDesk({ useGit: true })
    const file = path.join(root, relative)
    await fs.appendFile(file, Buffer.from([0xc3]))
    git(root, "commit", "-qam", "truncated character")
    const before = await fs.readFile(file)
    const head = git(root, "rev-parse", "HEAD")
    const reply = await callTool({ deskRoot: root, name, input })
    assert.equal(reply.isError, true, reply.content[0].text)
    const { message } = JSON.parse(reply.content[0].text)
    assert.ok(message.includes(path.basename(file)), message)
    assert.match(message, /save.*UTF-8.*unchanged/iu)
    assert.deepEqual(await fs.readFile(file), before)
    assert.equal(git(root, "rev-parse", "HEAD"), head)
    assert.equal(git(root, "status", "--porcelain"), "")
  })
}

test("task_update moves the task's row in the track card when its status changes, and not when it does not", async () => {
  const root = await trackDesk()
  await moveTo(root, "processing")
  assert.match(await trackText(root), /\| `ship-it` \| processing \|/u)
  await task_update({ deskRoot: root, input: { track: "t", slug: "ship-it", note: "progress" } })
  assert.match(await trackText(root), /\| `ship-it` \| processing \|/u)
})

test("on a git desk the row change is committed with the card, and a track card with unstaged edits is left alone", async () => {
  const root = await trackDesk({ useGit: true })
  await moveTo(root, "processing")
  assert.match(await trackText(root), /\| `ship-it` \| processing \|/u)
  assert.equal(git(root, "status", "--porcelain"), "", "both files committed")
  assert.match(git(root, "show", "--stat", "--format=%s", "HEAD"), /task_update: t\/ship-it[\s\S]*t\/ship-it\/task\.md[\s\S]*t\/track\.md/u)
  await fs.appendFile(path.join(root, "t", "track.md"), "\nhand edit\n")
  await moveTo(root, "validating")
  assert.match(await trackText(root), /\| `ship-it` \| processing \|/u, "someone's unstaged edit of the track card is not touched")
})

test("a task with no track card, or a track card with no table, still updates", async () => {
  const root = await trackDesk()
  await fs.writeFile(path.join(root, "t", "track.md"), "---\ntitle: T\n---\n\nNo table.\n")
  assert.equal((await moveTo(root, "processing")).status, "updated")
  await fs.rm(path.join(root, "t", "track.md"))
  assert.equal((await moveTo(root, "validating")).status, "updated")
})

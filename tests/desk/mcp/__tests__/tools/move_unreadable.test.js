// #4224: a move or rename that has happened says so, whatever in the desk can't be read afterwards.
import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import { promises as fs } from "node:fs"
import { moveTask, renameTrack } from "../../../../../plugins/desk/mcp/src/tools/move.js"
import { task_archive, task_create } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { mkTempDeskRoot, exists } from "./_helpers.js"
import { commitAll, gitLog, initGit, mkTrack } from "./_move_fixture.js"

const unreadable = { skip: process.platform === "win32" || process.getuid?.() === 0 }
const RECORD = '{"doing":"t/job/task.md"}\n'

// A desk with a finished task, a note and a record that name it, and things of each kind that are about to be made unreadable.
async function fixture({ onGit }) {
  const root = await mkTempDeskRoot()
  if (onGit) initGit(root)
  await mkTrack(root, "t", { rows: ["job"] })
  await mkTrack(root, "u")
  await task_create({ deskRoot: root, input: { track: "t", slug: "job", title: "Job" } })
  const write = async (file, text) => {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true })
    await fs.writeFile(path.join(root, file), text)
  }
  await write("note.md", "See t/job/task.md\n")
  await write("_shared/cites.json", RECORD)
  if (onGit) {
    await write(".gitignore", "docs/\nlocked.md\n_shared/locked.json\n_shared/private/\n")
    commitAll(root)
  }
  await write("docs/inside.md", "See t/job/task.md\n")
  await write("locked.md", "See t/job/task.md\n")
  await write("_shared/locked.json", RECORD)
  await write("_shared/private/record.json", RECORD)
  return root
}

async function locked(root, names, run) {
  for (const name of names) await fs.chmod(path.join(root, name), 0o000)
  try {
    return await run()
  } finally {
    for (const name of names) await fs.chmod(path.join(root, name), 0o755)
  }
}

const LOCKED = ["_shared/locked.json", "_shared/private", "docs", "locked.md"]

for (const onGit of [true, false]) {
  const desk = onGit ? "on a Git desk" : "without Git"

  test(`#4224: ${desk}, a task move says it happened and names what it couldn't read, once`, unreadable, async () => {
    const root = await fixture({ onGit })
    const result = await locked(root, LOCKED, () => moveTask({ deskRoot: root, input: { track: "t", slug: "job", to_track: "u" }, schedulePush: () => {} }))
    assert.equal(result.status, "updated")
    assert.equal(result.to, "u/job")
    assert.equal(await exists(path.join(root, "u", "job", "task.md")), true)
    assert.deepEqual(result.not_checked, LOCKED)
    assert.match(result.not_checked_note, /move is done/u)
    assert.deepEqual(result.mentions, ["note.md"])
    assert.ok(result.updated_files.includes("_shared/cites.json"), result.updated_files.join())
    assert.equal(await fs.readFile(path.join(root, "_shared/cites.json"), "utf8"), RECORD.replace("t/job", "u/job"))
    if (onGit) assert.match(gitLog(root), /task_update: job/u)
  })

  test(`#4224: ${desk}, a track rename says it happened and names what it couldn't read, once`, unreadable, async () => {
    const root = await fixture({ onGit })
    await fs.writeFile(path.join(root, "note.md"), "See t\n")
    const result = await locked(root, ["docs", "locked.md"], () => renameTrack({ deskRoot: root, input: { track: "t", to: "renamed" }, schedulePush: () => {} }))
    assert.equal(result.to, "renamed")
    assert.equal(await exists(path.join(root, "renamed", "job", "task.md")), true)
    assert.deepEqual(result.not_checked, ["docs", "locked.md"])
    assert.match(result.not_checked_note, /rename is done/u)
    assert.ok(result.mentions.includes("note.md"), result.mentions.join())
  })
}

test("#4224: a move and a rename that read everything answer without `not_checked`", async () => {
  const root = await fixture({ onGit: false })
  const moved = await moveTask({ deskRoot: root, input: { track: "t", slug: "job", to_track: "u" } })
  const renamed = await renameTrack({ deskRoot: root, input: { track: "u", to: "renamed" } })
  for (const result of [moved, renamed]) {
    assert.equal(Object.hasOwn(result, "not_checked"), false)
    assert.equal(Object.hasOwn(result, "not_checked_note"), false)
  }
})

test("#4224: a move that happened names a record it can't write, instead of failing", unreadable, async () => {
  const root = await fixture({ onGit: false })
  await fs.chmod(path.join(root, "_shared/locked.json"), 0o444)
  const result = await moveTask({ deskRoot: root, input: { track: "t", slug: "job", to_track: "u" } })
  assert.equal(result.to, "u/job")
  assert.deepEqual(result.citations_not_repointed.map((entry) => entry.file), ["_shared/locked.json"])
  assert.match(result.citations_not_repointed[0].reason, /refused the write \(EACCES\)/u)
  assert.equal(Object.hasOwn(result, "not_checked"), false)
})

test("#4224: a move keeps naming a record that isn't UTF-8 as one to repoint, because it was read", async () => {
  const root = await fixture({ onGit: false })
  await fs.writeFile(path.join(root, "_shared/locked.json"), Buffer.concat([Buffer.from(RECORD), Buffer.from([0xff])]))
  const result = await moveTask({ deskRoot: root, input: { track: "t", slug: "job", to_track: "u" } })
  assert.deepEqual(result.citations_not_repointed.map((entry) => entry.file), ["_shared/locked.json"])
  assert.match(result.citations_not_repointed[0].reason, /not UTF-8/u)
  assert.equal(Object.hasOwn(result, "not_checked"), false)
})

test("#4224: a note or record that goes away while Desk looks through the desk isn't named", async (t) => {
  const root = await fixture({ onGit: false }), gone = [path.join(root, "note.md"), path.join(root, "_shared/cites.json")], { readFile } = fs
  t.mock.method(fs, "readFile", async (file, ...rest) => {
    if (gone.includes(file)) await fs.rm(file, { force: true })
    return readFile(file, ...rest)
  })
  const result = await moveTask({ deskRoot: root, input: { track: "t", slug: "job", to_track: "u" } })
  assert.equal(result.to, "u/job")
  assert.equal(result.mentions.includes("note.md"), false)
  assert.equal(Object.hasOwn(result, "not_checked"), false)
  assert.equal(Object.hasOwn(result, "citations_not_repointed"), false)
})

// An archive on a desk without Git that stops just after moving the folder. `outside.md` stands beside the desk, and another inside it.
test("#4224: without Git, running a stopped archive again names the links that led out of the desk", async () => {
  const around = await mkTempDeskRoot()
  const root = path.join(around, "desk")
  await fs.mkdir(root)
  await mkTrack(root, "t", { rows: ["job"] })
  await task_create({ deskRoot: root, input: { track: "t", slug: "job", title: "Job" } })
  for (const file of [path.join(around, "outside.md"), path.join(root, "outside.md"), path.join(root, "note.md")]) await fs.writeFile(file, "x\n")
  await fs.appendFile(path.join(root, "t/job/task.md"), "\n[Out](../../../outside.md) [Gone](../../../gone.md)\n")
  await fs.writeFile(path.join(root, "t/job/log.md"), "[Out](../../../outside.md#top)\n")
  await fs.writeFile(path.join(root, "t/job/right.md"), "x\n")
  const archive = (extra) => task_archive({ deskRoot: root, input: { track: "t", slug: "job", outcome: "cancelled" }, ...extra })
  await assert.rejects(archive({ search: { noteChange() { throw new Error("stopped") } } }), /stopped/u)
  // This one is right from the new folder, so it is not named.
  await fs.writeFile(path.join(root, "t/_archive/job/right.md"), "[In](../../../note.md)\n")

  const result = await archive()
  assert.equal(result.status, "already_archived")
  assert.deepEqual(result.links.not_rewritten.filter(({ destination }) => destination).map(({ file, destination }) => `${file} ${destination}`).sort(), [
    "t/_archive/job/log.md ../../../outside.md#top",
    "t/_archive/job/task.md ../../../gone.md",
    "t/_archive/job/task.md ../../../outside.md",
  ])
  // Without Git nothing shows whether an outside link was already put right, so the reply mustn't call it wrong.
  for (const { destination, reason } of result.links.not_rewritten) if (destination?.includes("outside.md")) assert.match(reason, /can't tell which it should open/u)
  assert.match(result.next, /links\.not_rewritten/u)
})

// The links out of the desk have to be told from right ones: a link to the desk's own root is right, though from the old folder it would lead out.
test("#4224: without Git, a stopped archive's retry doesn't name a right link to the desk's root", async () => {
  const root = path.join(await mkTempDeskRoot(), "desk")
  await fs.mkdir(root)
  await mkTrack(root, "t", { rows: ["job"] })
  await task_create({ deskRoot: root, input: { track: "t", slug: "job", title: "Job" } })
  await fs.writeFile(path.join(root, "t/job/log.md"), "[Desk](../../)\n")
  const archive = (extra) => task_archive({ deskRoot: root, input: { track: "t", slug: "job", outcome: "cancelled" }, ...extra })
  await assert.rejects(archive({ search: { noteChange() { throw new Error("stopped") } } }), /stopped/u)
  // Already put right by hand.
  await fs.writeFile(path.join(root, "t/_archive/job/log.md"), "[Desk](../../../)\n")
  const result = await archive()
  assert.equal(result.status, "already_archived")
  assert.deepEqual((result.links?.not_rewritten ?? []).filter(({ destination }) => destination), [])
})

test("#4193: without Git, a stopped archive's retry names the file outside the folder that holds the card, while its links are old", async () => {
  const root = await mkTempDeskRoot(), shared = path.join(root, "t/shared.md"), card = path.join(root, "t/job/task.md")
  await mkTrack(root, "t", { rows: ["job"] })
  await task_create({ deskRoot: root, input: { track: "t", slug: "job", title: "Job" } })
  await fs.writeFile(path.join(root, "t/job/log.md"), "x\n")
  await fs.appendFile(card, "\n[Log](job/log.md)\n")
  await fs.rename(card, shared)
  await fs.symlink(shared, card)
  await fs.mkdir(path.join(root, "t/_archive"), { recursive: true })
  await fs.rename(path.join(root, "t/job"), path.join(root, "t/_archive/job"))
  const again = async () => (await task_archive({ deskRoot: root, input: { track: "t", slug: "job" } })).links?.not_rewritten.map(({ file }) => file) ?? []
  assert.ok((await again()).includes("t/shared.md"))
  await fs.writeFile(shared, (await fs.readFile(shared, "utf8")).replace("(job/log.md)", "(_archive/job/log.md)"))
  assert.equal((await again()).includes("t/shared.md"), false)
})

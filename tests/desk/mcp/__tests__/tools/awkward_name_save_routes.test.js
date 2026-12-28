import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"

import { task_create, task_update, task_archive } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { taskSignoff } from "../../../../../plugins/desk/mcp/src/tools/task-signoff.js"
import { desk_save } from "../../../../../plugins/desk/mcp/src/tools/desk-save.js"

// #3460: every save route commits exactly the card it captured, even when a track or task name holds a character Git treats
// specially. A leading space must survive `git rev-parse --show-prefix` (not be trimmed); a tab must not split the path in two
// (Git delimits `ls-files`/`ls-tree` metadata from the path with the FIRST tab only); and a glob character such as `[ab]` must be
// read literally, never matching a sibling file. The table runs each shape through update, sign-off, single-file save and archive
// (and through create where the name is one task_create accepts), asserting the change lands under the right path and never
// touches the decoy sibling `a`, which `[ab]` would glob-match. A kebab-case slug can't hold a glob, so that shape is seeded by
// hand, the way such a folder would already exist on disk.
const NAMES = [
  { label: "a plain name", track: "work", slug: "one" },
  { label: "a track name with a leading space", track: " work", slug: "one" },
  { label: "a track name with a tab", track: "wo\trk", slug: "one", winInvalid: true },
  { label: "a track named [ab] beside a sibling a", track: "[ab]", slug: "one", decoy: "a/one/task.md" },
  { label: "a task named [ab] beside a sibling a", track: "work", slug: "[ab]", decoy: "work/a/task.md", handBuilt: true },
]

const PR = { kind: "pr", ref: "https://github.com/ourostack/desk/pull/1" }
const noPush = () => {}

function repo() {
  const root = mkdtempSync(path.join(realpathSync(os.tmpdir()), "awkname-"))
  const git = (...a) => spawnSync("git", ["-C", root, ...a], { encoding: "utf8" })
  git("init", "-q", "-b", "main")
  git("config", "user.email", "a@example.com")
  git("config", "user.name", "a")
  git("commit", "-q", "--allow-empty", "-m", "init")
  return { root, git }
}

const head = (git) => git("rev-parse", "HEAD").stdout.trim()
// `-z` keeps each path raw (no octal/quote escaping), so an awkward name compares byte for byte.
const changedSince = (git, before) =>
  git("log", "-z", "--format=", "--name-only", `${before}..HEAD`).stdout.split("\0").filter(Boolean)
const atHead = (git, rel) => git("show", `HEAD:${rel}`).stdout

const write = (root, rel, text) => {
  mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
  writeFileSync(path.join(root, rel), text)
}
const card = (track, status) =>
  `---\nschema_version: 1\ntitle: T\nstatus: ${status}\ncreated: 2026-12-27T00:00:00Z\nupdated: 2026-12-27T00:00:00Z\ntrack: ${JSON.stringify(track)}\n---\n\nbody\n`

// Assert the save committed something, every changed path sits under the right track, and the decoy sibling was left alone.
function landedOnly(git, before, { track, decoy }, label) {
  const changed = changedSince(git, before)
  assert.notEqual(changed.length, 0, `${label}: nothing was committed`)
  for (const p of changed) assert.ok(p.startsWith(`${track}/`), `${label}: committed a path outside ${JSON.stringify(track)}: ${JSON.stringify(p)}`)
  if (decoy) assert.ok(!changed.includes(decoy), `${label}: the glob matched the decoy sibling ${decoy}`)
}

for (const row of NAMES) {
  test(`every save route keeps ${row.label}`, async (t) => {
    if (row.winInvalid && process.platform === "win32") return t.skip("Windows filenames cannot contain a tab")
    const { track, slug, decoy, handBuilt } = row
    const { root, git } = repo()
    const taskMd = `${track}/${slug}/task.md`

    if (decoy) {
      write(root, decoy, card("a", "processing"))
      git("add", "-A")
      git("commit", "-q", "-m", "decoy")
    }

    if (handBuilt) {
      // A kebab-case slug can't hold `[ab]`, so seed the folder the way it would already exist, then exercise the other routes.
      write(root, taskMd, card(track, "processing"))
      write(root, `${track}/track.md`, `---\ntitle: W\nstatus: active\n---\n\n## Tasks\n\n| Slug | State |\n|---|---|\n| \`${slug}\` | processing |\n`)
      git("add", "-A")
      git("commit", "-q", "-m", "seed")
    } else {
      const before = head(git)
      await task_create({ deskRoot: root, input: { track, slug, title: "T", status: "processing" }, schedulePush: noPush })
      landedOnly(git, before, row, "create")
      assert.match(atHead(git, taskMd), /status: processing/, "create: the card was not committed at its path")
    }

    // update (status change)
    let before = head(git)
    await task_update({ deskRoot: root, input: { track, slug, status: "validating" }, schedulePush: noPush })
    landedOnly(git, before, row, "update")
    assert.match(atHead(git, taskMd), /status: validating/, "update: the status change was not committed at its path")

    // update to done (so it can be signed)
    before = head(git)
    await task_update({ deskRoot: root, input: { track, slug, frontmatter: { status: "done" }, evidence: PR }, schedulePush: noPush, finalize: async () => {} })
    landedOnly(git, before, row, "done")
    assert.match(atHead(git, taskMd), /status: done/, "done: the status change was not committed at its path")

    // sign-off
    before = head(git)
    await taskSignoff({ deskRoot: root, input: { track, slug, outcome: "accepted" }, schedulePush: noPush, now: () => Date.parse("2026-12-27T00:00:00Z"), finalize: () => {}, refreshSignoff: () => {} })
    landedOnly(git, before, row, "signoff")
    assert.match(atHead(git, taskMd), /accepted/, "signoff: the sign-off was not committed at its path")

    // single-file save of a sibling under the awkward task folder
    const note = `${track}/${slug}/note.md`
    writeFileSync(path.join(root, note), "a note\n")
    before = head(git)
    await desk_save({ deskRoot: root, input: { paths: [note], message: "save note" }, schedulePush: noPush })
    landedOnly(git, before, row, "desk_save")
    assert.equal(atHead(git, note), "a note\n", "desk_save: the file was not committed at its path")

    // archive that sibling
    before = head(git)
    await task_archive({ deskRoot: root, input: { track, slug, file: "note.md" }, schedulePush: noPush })
    landedOnly(git, before, row, "archive")
    assert.equal(atHead(git, `${track}/${slug}/_archive/note.md`), "a note\n", "archive: the file was not committed at its archived path")
  })
}

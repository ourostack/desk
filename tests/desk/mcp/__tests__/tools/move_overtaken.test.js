// #4234: a move checks that nobody else is writing in the folder, then moves, stages and commits. What another session writes or commits
// after that check is never committed by the move and never dropped by it: the text stays in the file, or the move is refused with nothing moved.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import * as path from "node:path"
import fs, { appendFileSync, existsSync, linkSync, mkdirSync, promises, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { spawnSync } from "node:child_process"
import { moveTask, moveTaskWith, renameTrack } from "../../../../../plugins/desk/mcp/src/tools/move.js"
import { task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { readCleanupIndex } from "../../../../../plugins/desk/mcp/src/desk/cleanup-index.js"
import { mkTempDeskRoot } from "./_helpers.js"
import { removeTreeSync } from "../_remove_tree.js"

const card = (title) => `---\nschema_version: 1\ntitle: ${title}\nstatus: doing\ncreated: 2026-01-01\nupdated: 2026-01-01\n---\n\n# ${title}\n`
const track = (rows) => `---\nschema_version: 1\ntitle: Track\nstatus: active\n---\n\n# Track\n\n## Tasks\n\n| Slug | State |\n|---|---|\n${rows.map((row) => `| \`${row}\` | doing |\n`).join("")}`
const LOG = "# Log\n\nseed\n"

function git(root, args, extra = {}) {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8", ...extra })
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`)
  return result.stdout.trim()
}

// `inside` puts the desk in a subfolder of the repository, as a member's desk is.
async function desk({ inside = "" } = {}) {
  const top = path.join(await mkTempDeskRoot(), "desk")
  const root = path.join(top, inside)
  const files = {
    "from/track.md": track(["job", "keeper"]), "from/job/task.md": card("Job"), "from/job/log.md": LOG, "from/job/notes/deep/a.md": "Notes\n",
    "from/keeper/task.md": card("Keeper"), "from/_archive/old/task.md": card("Old").replace("doing", "done"), "from/_archive/old/log.md": LOG, "from/_archive/old/notes/deep/a.md": "Notes\n",
    "to/track.md": track([]), "_shared/record.json": '{"cites": ["from/job/task.md"]}\n',
  }
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
    writeFileSync(path.join(root, rel), text)
  }
  git(top, ["init", "-q", "-b", "main"])
  for (const [key, value] of [["user.email", "test@example.com"], ["user.name", "Test"], ["core.autocrlf", "false"]]) git(top, ["config", key, value])
  git(top, ["add", "."])
  git(top, ["commit", "-qm", "start"])
  return { root, files }
}

// Commits a line to `rel` as another session does, leaving this checkout's own index and files alone.
function commitLine(root, rel, before = readFileSync(path.join(root, rel), "utf8")) {
  const env = { ...process.env, GIT_INDEX_FILE: path.join(git(root, ["rev-parse", "--absolute-git-dir"]), "outside-index") }
  const blob = git(root, ["hash-object", "-w", "--stdin"], { input: `${before}\nTHEIRS\n` })
  git(root, ["read-tree", "HEAD"], { env })
  git(root, ["update-index", "--add", "--cacheinfo", `100644,${blob},${git(root, ["rev-parse", "--show-prefix"])}${rel}`], { env })
  git(root, ["update-ref", "HEAD", git(root, ["commit-tree", git(root, ["write-tree"], { env }), "-p", "HEAD", "-m", "Theirs"])])
}

const subcommand = (args) => args[args.indexOf("-C") + 2]
// The first Git call that changes anything after the check.
const checked = (args) => subcommand(args) === "mv" || (subcommand(args) === "add" && args.includes("-A"))
// Desk staging the files it wrote.
const written = (args) => subcommand(args) === "add" && !args.includes("-A")

// Git, with `act` run once: before the first call that `when` names, or after it.
function racing(when, act, { after = false } = {}) {
  const spawnGit = (command, args, options) => {
    const now = !spawnGit.raced && when(args)
    if (now) spawnGit.raced = true
    if (now && !after) act()
    const result = spawnSync(command, args, options)
    if (now && after) act()
    return result
  }
  return spawnGit
}

const OPERATIONS = {
  "a track rename": { from: "from/job", to: "renamed/job", run: (deskRoot, spawnGit, extra) => renameTrack({ deskRoot, input: { track: "from", to: "renamed", ...extra }, schedulePush() {}, spawnGit }) },
  "a task move": { from: "from/job", to: "to/moved", run: (deskRoot, spawnGit, extra) => moveTask({ deskRoot, input: { track: "from", slug: "job", to_track: "to", to_slug: "moved", ...extra }, schedulePush() {}, spawnGit }) },
}
const MORE = {
  "a merge": { from: "from/job", to: "from/keeper/_iterations/2026-01-01-job", run: (deskRoot, spawnGit) => moveTask({ deskRoot, input: { track: "from", slug: "job", into_task: "keeper" }, schedulePush() {}, spawnGit }) },
  "an unarchive": { from: "from/_archive/old", to: "from/old", run: (deskRoot, spawnGit) => moveTask({ deskRoot, input: { track: "from", slug: "old", unarchive: true }, schedulePush() {}, spawnGit }) },
}
// The live folder already holds a file Git ignores, so the archive's files are moved into it one by one.
MORE["an unarchive into a folder with local files"] = { ...MORE["an unarchive"], prepare(root) {
  mkdirSync(path.join(root, "from/old"))
  writeFileSync(path.join(root, ".git/info/exclude"), "local.txt\n")
  writeFileSync(path.join(root, "from/old/local.txt"), "mine\n")
  return { "from/old/local.txt": "mine\n" }
} }

const committed = (root, rel) => git(root, ["show", `HEAD:./${rel}`])
const everyFile = (root, dir = "") => readdirSync(path.join(root, dir), { withFileTypes: true }).filter((entry) => entry.name !== ".git")
  .flatMap((entry) => entry.isDirectory() ? everyFile(root, `${dir}${entry.name}/`) : [`${dir}${entry.name}`])

// Every file is where it was with the text it had, except as `changed` says, and Git has nothing staged beyond what the other session left.
function assertNothingMoved(root, files, changed = {}) {
  const now = Object.fromEntries(everyFile(root).map((rel) => [rel, readFileSync(path.join(root, rel), "utf8")]))
  assert.deepEqual(now, { ...files, ...changed })
  assert.deepEqual(git(root, ["ls-files"]).split("\n").sort(), Object.keys(files).sort(), "the index names the same files")
}
const REFUSED = { code: "move_commit_or_finish_that_work", message: /[Rr]un the move again.*Nothing was moved/u }

for (const [name, { from, to, run, prepare = () => ({}) }] of Object.entries({ ...OPERATIONS, ...MORE })) {
  test(`${name} leaves a draft that landed after its check in the file, uncommitted`, async () => {
    const { root } = await desk()
    prepare(root)
    const spawnGit = racing(checked, () => appendFileSync(path.join(root, from, "log.md"), "\nDRAFT\n"))
    const result = await run(root, spawnGit)
    assert.ok(spawnGit.raced)
    assert.equal(result.commit, undefined)
    assert.equal(readFileSync(path.join(root, to, "log.md"), "utf8"), `${LOG}\nDRAFT\n`)
    assert.equal(committed(root, `${to}/log.md`), LOG.trim())
    assert.equal(git(root, ["status", "--porcelain"]), `M ${to}/log.md`)
  })

  test(`${name} is refused, with nothing moved, when somebody commits a line after its check`, async () => {
    const { root, files } = await desk()
    const local = prepare(root)
    const spawnGit = racing(checked, () => commitLine(root, `${from}/log.md`))
    await assert.rejects(run(root, spawnGit), REFUSED)
    assert.match(committed(root, `${from}/log.md`), /THEIRS/u)
    assertNothingMoved(root, files, local)
    assert.equal(existsSync(path.join(root, to)), Object.keys(local).length > 0, "no empty folder is left")
  })
}

for (const [name, { from, run }] of Object.entries(OPERATIONS)) {
  test(`${name} with allow_dirty is refused too when somebody commits a line after its check`, async () => {
    const { root, files } = await desk()
    await assert.rejects(run(root, racing(checked, () => commitLine(root, `${from}/log.md`)), { allow_dirty: true }), REFUSED)
    assert.match(committed(root, `${from}/log.md`), /THEIRS/u)
    assertNothingMoved(root, files)
  })

  test(`${name} is refused, with nothing moved, when somebody edits the card it would rewrite`, async () => {
    const { root, files } = await desk()
    const spawnGit = racing(checked, () => appendFileSync(path.join(root, from, "task.md"), "\nDRAFT\n"))
    await assert.rejects(run(root, spawnGit), (error) => REFUSED.message.test(error.message) && error.code === REFUSED.code && error.message.includes(`somebody changed ${from}/task.md`))
    assertNothingMoved(root, files, { [`${from}/task.md`]: `${files[`${from}/task.md`]}\nDRAFT\n` })
  })
}

test("a commit elsewhere on the desk doesn't stop a move", async () => {
  const { root } = await desk()
  const result = await OPERATIONS["a task move"].run(root, racing(checked, () => commitLine(root, "from/keeper/task.md")))
  assert.equal(result.commit, undefined)
  assert.match(committed(root, "from/keeper/task.md"), /THEIRS/u)
  assert.equal(committed(root, "to/moved/log.md"), LOG.trim())
})

for (const inside of ["", "member"]) test(`text added to a card right after Desk wrote it stays out of the commit${inside && ", in a desk below the repository's top"}`, async () => {
  const { root } = await desk({ inside })
  const result = await OPERATIONS["a task move"].run(root, racing(written, () => appendFileSync(path.join(root, "to/moved/task.md"), "\nDRAFT\n")))
  assert.equal(result.commit, undefined)
  assert.match(readFileSync(path.join(root, "to/moved/task.md"), "utf8"), /^track: to$[\s\S]*DRAFT/mu)
  assert.match(committed(root, "to/moved/task.md"), /^track: to$/mu)
  assert.doesNotMatch(committed(root, "to/moved/task.md"), /DRAFT/u)
})

test("a move that can't store the text it wrote says so and commits nothing", async () => {
  const { root } = await desk()
  const head = git(root, ["rev-parse", "HEAD"])
  const race = racing(written, () => appendFileSync(path.join(root, "to/moved/task.md"), "\nDRAFT\n"))
  const spawnGit = (command, args, options) => subcommand(args) === "hash-object" ? { status: 1, stdout: "", stderr: "boom" } : race(command, args, options)
  await assert.rejects(OPERATIONS["a task move"].run(root, spawnGit), /git add/u)
  assert.equal(git(root, ["rev-parse", "HEAD"]), head)
})

// Undoing it would throw away one of the two texts, so the move stays, uncommitted, and the reply says to read back before anything is committed again.
test("a move somebody has since written in isn't undone, and the committed line stays", async () => {
  const { root } = await desk()
  const result = await OPERATIONS["a task move"].run(root, racing(written, () => {
    commitLine(root, "from/keeper/task.md")
    const env = { ...process.env, GIT_INDEX_FILE: path.join(root, ".git", "outside-index") }
    const blob = git(root, ["hash-object", "-w", "--stdin"], { input: `${LOG}\nTHEIRS\n` })
    git(root, ["update-index", "--cacheinfo", `100644,${blob},from/job/log.md`], { env })
    git(root, ["update-ref", "HEAD", git(root, ["commit-tree", git(root, ["write-tree"], { env }), "-p", "HEAD", "-m", "Theirs"])])
    appendFileSync(path.join(root, "to/moved/task.md"), "\nDRAFT\n")
  }))
  assert.equal(result.status, "commit_unknown")
  assert.match(result.commit.reason, /another commit changed these paths first/u)
  assert.match(committed(root, "from/job/log.md"), /THEIRS/u)
  assert.match(readFileSync(path.join(root, "to/moved/task.md"), "utf8"), /DRAFT/u)
})

test("a refused move that Git won't put back says where the folder is", async () => {
  const { root } = await desk()
  const race = racing(checked, () => appendFileSync(path.join(root, "from/job/task.md"), "\nDRAFT\n"))
  const spawnGit = (command, args, options) => subcommand(args) === "mv" && args.at(-1) === "from/job" ? { status: 1, stdout: "", stderr: "boom" } : race(command, args, options)
  await assert.rejects(OPERATIONS["a task move"].run(root, spawnGit), { code: "move_commit_or_finish_that_work", message: /to\/moved.*[Nn]othing was committed/u })
  assert.match(readFileSync(path.join(root, "to/moved/task.md"), "utf8"), /DRAFT/u)
})

test("a merge that comes with an update can be sent again after a line was committed meanwhile", async () => {
  const { root } = await desk()
  const spawnGit = racing(checked, () => commitLine(root, "from/job/log.md"))
  const update = async () => ({ status: "updated" })
  await assert.rejects(moveTaskWith(update, { deskRoot: root, input: { track: "from", slug: "job", into_task: "keeper", log: "Merging." }, schedulePush() {}, spawnGit }), /Send only the merge again.*Nothing was moved/u)
  assert.equal(existsSync(path.join(root, "from/job/task.md")), true)
})

// Another session writes in a file Desk is about to rewrite, after Desk read it.
const rereads = (to, root) => (args) => args.includes("--modified") && existsSync(path.join(root, to))
for (const [name, where, original] of [["a track rename", "renamed/keeper/task.md", "from/keeper/task.md"], ["a task move", "to/track.md", "to/track.md"]]) {
  test(`${name} keeps a draft that lands in ${original} just before Desk would write it, and is refused`, async () => {
    const { root, files } = await desk()
    const { to, run } = OPERATIONS[name]
    const spawnGit = racing(rereads(to, root), () => appendFileSync(path.join(root, where), "\nDRAFT\n"), { after: true })
    await assert.rejects(run(root, spawnGit), (error) => REFUSED.message.test(error.message) && error.message.includes(`somebody changed ${original} during this move`))
    assertNothingMoved(root, files, { [original]: `${files[original]}\nDRAFT\n` })
    assert.equal(git(root, ["status", "--porcelain"]), `M ${original}`)
  })
}

test("a track rename with allow_dirty refuses a later edit just before Desk writes the card", async (t) => {
  const { root } = await desk()
  const read = promises.readFile
  const keeper = path.join(root, "renamed/keeper/task.md")
  let raced = false
  t.mock.method(promises, "readFile", async (file, ...rest) => {
    const text = await read.call(promises, file, ...rest)
    if (file === keeper && !raced) {
      raced = true
      appendFileSync(keeper, "\nDRAFT\n")
    }
    return text
  })
  await assert.rejects(OPERATIONS["a track rename"].run(root, spawnSync, { allow_dirty: true }), REFUSED)
  assert.ok(raced)
  assert.match(readFileSync(path.join(root, "from/keeper/task.md"), "utf8"), /DRAFT/u)
  assert.doesNotMatch(committed(root, "from/keeper/task.md"), /DRAFT/u)
})

test("a citation somebody changes just before Desk repoints it is left alone and named", async () => {
  const { root, files } = await desk()
  const record = "_shared/record.json"
  const spawnGit = racing((args) => args.includes("--others") && args.includes(record), () => appendFileSync(path.join(root, record), "\n"), { after: true })
  const result = await OPERATIONS["a task move"].run(root, spawnGit)
  assert.deepEqual(result.citations_not_repointed, [{ file: record, reason: "somebody changed it during this move" }])
  assert.equal(readFileSync(path.join(root, record), "utf8"), `${files[record]}\n`)
})

for (const [name, { from, to, run }] of Object.entries(OPERATIONS)) test(`${name} to a folder Git still holds files in is refused, and those files stay`, async () => {
  const { root } = await desk()
  mkdirSync(path.join(root, to, "media"), { recursive: true })
  writeFileSync(path.join(root, to, "media/shot.png"), "png\n")
  git(root, ["add", "."])
  git(root, ["commit", "-qm", "A picture"])
  // As a sparse checkout leaves it: in Git, not on disk.
  git(root, ["update-index", "--skip-worktree", `${to}/media/shot.png`])
  removeTreeSync(path.join(root, to.split("/")[0] === "renamed" ? "renamed" : to))
  await assert.rejects(run(root, spawnSync), /Choose another name.*Git holds files that aren't on disk/u)
  assert.equal(committed(root, `${to}/media/shot.png`), "png")
  assert.ok(existsSync(path.join(root, from, "task.md")))
})

const failing = (args) => args.includes("--modified") || (subcommand(args) === "ls-files" && args.includes("-s"))
test("a move is refused, with nothing moved, when Git can't say what it holds", async () => {
  const { root, files } = await desk()
  const spawnGit = (command, args, options) => failing(args) && args.some((arg) => arg.endsWith("from/job")) ? { status: 128, stdout: "", stderr: "boom" } : spawnSync(command, args, options)
  await assert.rejects(OPERATIONS["a task move"].run(root, spawnGit), { code: REFUSED.code, message: /Git call failed.*Nothing was moved/u })
  assertNothingMoved(root, files)
})

for (const stuck of [false, true]) test(`a move whose second look fails blames nobody${stuck ? ", and says where the folder is when Git won't put it back" : ", and nothing is moved"}`, async () => {
  const { root, files } = await desk()
  const spawnGit = (command, args, options) => rereads("to/moved", root)(args) || (stuck && subcommand(args) === "mv" && args.at(-1) === "from/job")
    ? { status: 128, stdout: "", stderr: "boom" } : spawnSync(command, args, options)
  await assert.rejects(OPERATIONS["a task move"].run(root, spawnGit), (error) => error.code === REFUSED.code && /can't tell whether somebody changed a card/u.test(error.message) &&
    (stuck ? /to\/moved.*Nothing was committed/u : /Run the move again.*Nothing was moved/u).test(error.message))
  if (!stuck) assertNothingMoved(root, files)
})

test("a move Git won't put back after another commit keeps Desk's edits with it, and somebody's new text", async () => {
  const { root } = await desk()
  const race = racing(checked, () => commitLine(root, "from/job/log.md"))
  const spawnGit = (command, args, options) => {
    if (subcommand(args) !== "mv" || args.at(-1) !== "from/job") return race(command, args, options)
    appendFileSync(path.join(root, "to/track.md"), "\nDRAFT\n")
    return { status: 1, stdout: "", stderr: "boom" }
  }
  const result = await OPERATIONS["a task move"].run(root, spawnGit)
  assert.equal(result.status, "commit_unknown")
  assert.match(readFileSync(path.join(root, "to/moved/task.md"), "utf8"), /^track: to$/mu)
  assert.match(readFileSync(path.join(root, "to/track.md"), "utf8"), /DRAFT/u)
  assert.match(committed(root, "from/job/log.md"), /THEIRS/u)
})

for (const [name, { to, run }] of Object.entries(OPERATIONS)) test(`${name} that is refused leaves the task's cleanup reminder at its old place`, async () => {
  const { root } = await desk()
  writeFileSync(path.join(root, "from/job/task.md"), card("Job").replace("doing", "processing"))
  git(root, ["commit", "-qam", "Processing"])
  await task_update({ deskRoot: root, input: { track: "from", slug: "job", resource: { identity: "branch:o/widgets#feat/more" } }, schedulePush() {} })
  assert.deepEqual(await readCleanupIndex(root), ["from/job"])
  await assert.rejects(run(root, racing(checked, () => commitLine(root, "from/job/log.md"))), REFUSED)
  assert.deepEqual(await readCleanupIndex(root), ["from/job"])
  git(root, ["reset", "-q", "--hard"])
  await run(root, spawnSync)
  assert.deepEqual(await readCleanupIndex(root), [to])
})

// `job` and `keeper` are both links to `from/shared.md`.
async function linkedDesk() {
  const { root } = await desk()
  git(root, ["config", "core.symlinks", "true"])
  writeFileSync(path.join(root, "from/shared.md"), card("Shared"))
  for (const slug of ["job", "keeper"]) {
    rmSync(path.join(root, "from", slug, "task.md"))
    symlinkSync("../shared.md", path.join(root, "from", slug, "task.md"))
  }
  git(root, ["add", "."])
  git(root, ["commit", "-qm", "Link both cards"])
  return root
}

test("a track rename of two cards linked to one file keeps the links, and a draft that lands in that file", async () => {
  const root = await linkedDesk()
  const spawnGit = racing(written, () => appendFileSync(path.join(root, "renamed/shared.md"), "\nDRAFT\n"))
  const result = await OPERATIONS["a track rename"].run(root, spawnGit)
  assert.equal(result.commit, undefined)
  assert.match(readFileSync(path.join(root, "renamed/shared.md"), "utf8"), /^track: renamed$[\s\S]*DRAFT/mu)
  for (const slug of ["job", "keeper"]) {
    assert.equal(committed(root, `renamed/${slug}/task.md`), "../shared.md")
    assert.equal(readlinkSync(path.join(root, `renamed/${slug}/task.md`)).replaceAll("\\", "/"), "../shared.md")
  }
})

test("a track rename of two cards linked to one file puts that file back when it is refused", async () => {
  const root = await linkedDesk()
  await assert.rejects(OPERATIONS["a track rename"].run(root, racing(checked, () => commitLine(root, "from/job/log.md"))), REFUSED)
  assert.equal(readFileSync(path.join(root, "from/shared.md"), "utf8"), card("Shared"))
  assert.equal(existsSync(path.join(root, "renamed")), false)
})

async function worktreeDesk({ executable = false } = {}) {
  const { root, files } = await desk()
  if (executable) makeExecutable(root)
  const origin = `${root}-origin.git`
  spawnSync("git", ["init", "-q", "--bare", "-b", "main", origin])
  git(root, ["remote", "add", "origin", origin])
  git(root, ["push", "-q", "-u", "origin", "main"])
  git(root, ["remote", "set-head", "origin", "main"])
  const worktree = `${root}-feature`
  git(root, ["worktree", "add", "-q", "-b", "feature", worktree, "origin/main"])
  return { worktree, files, origin, published: git(origin, ["rev-parse", "main"]) }
}

test("a move from a worktree on another branch is refused when somebody commits a line there after its check", async () => {
  const { worktree, files, origin, published } = await worktreeDesk()
  await assert.rejects(OPERATIONS["a task move"].run(worktree, racing(checked, () => commitLine(worktree, "from/job/log.md"))), REFUSED)
  assertNothingMoved(worktree, files)
  assert.equal(git(origin, ["rev-parse", "main"]), published)
})

test("a move from a worktree on another branch is refused when somebody stages a draft there after its check", async () => {
  const { worktree, files, origin, published } = await worktreeDesk()
  const spawnGit = racing(checked, () => {
    appendFileSync(path.join(worktree, "to/moved/log.md"), "\nDRAFT\n")
    git(worktree, ["add", "to/moved/log.md"])
  }, { after: true })
  await assert.rejects(OPERATIONS["a task move"].run(worktree, spawnGit), REFUSED)
  assertNothingMoved(worktree, files, { "from/job/log.md": `${LOG}\nDRAFT\n` })
  assert.equal(git(origin, ["rev-parse", "main"]), published)
})

const BOOM = { status: 128, stdout: "", stderr: "boom" }
const DRAFT = "\nDRAFT\n"
// Writes a draft and stages it, so nothing in the checkout is unstaged.
function stageDraft(root, rel) {
  appendFileSync(path.join(root, rel), DRAFT)
  git(root, ["add", rel])
}
const PLACES = {
  "an ordinary checkout": async () => {
    const { root, files } = await desk()
    const head = git(root, ["rev-parse", "HEAD"])
    return { root, files, untouched: () => assert.equal(git(root, ["rev-parse", "HEAD"]), head), result: (rel) => committed(root, rel) }
  },
  "a worktree": async (options) => {
    const { worktree, files, origin, published } = await worktreeDesk(options)
    return { root: worktree, files, untouched: () => assert.equal(git(origin, ["rev-parse", "main"]), published), result: (rel) => git(origin, ["show", `main:${rel}`]) }
  },
}
const REWRITTEN = [["a track rename", "from/job/task.md", "renamed/job/task.md"], ["a track rename", "from/keeper/task.md", "renamed/keeper/task.md"],
  ["a task move", "from/job/task.md", "to/moved/task.md"], ["a task move", "to/track.md", "to/track.md"], ["a merge", "from/track.md", "from/track.md"]]

for (const [place, open] of Object.entries(PLACES)) {
  for (const [name, original, moved] of REWRITTEN) {
    test(`${name} in ${place} is refused when somebody stages a draft in ${original} after its check`, async () => {
      const { root, files, untouched } = await open()
      const { run } = { ...OPERATIONS, ...MORE }[name]
      await assert.rejects(run(root, racing(checked, () => stageDraft(root, original))), (error) => REFUSED.message.test(error.message) && error.message.includes(`somebody changed ${original} during this move`))
      assertNothingMoved(root, files, { [original]: `${files[original]}${DRAFT}` })
      assert.equal(git(root, ["status", "--porcelain"]), `M  ${original}`, "their draft is still staged")
      untouched()
    })

    test(`${name} in ${place} leaves out a draft staged in ${original} after Desk staged its own text`, async () => {
      const { root, result } = await open()
      const { run } = { ...OPERATIONS, ...MORE }[name]
      const answer = await run(root, racing(written, () => stageDraft(root, moved), { after: true }))
      assert.equal(answer.commit, undefined)
      assert.match(readFileSync(path.join(root, moved), "utf8"), /DRAFT/u)
      assert.doesNotMatch(result(moved), /DRAFT/u)
    })
  }

  test(`a task move in ${place} commits its card when somebody unstages it after Desk staged it`, async () => {
    const { root, result } = await open()
    const answer = await OPERATIONS["a task move"].run(root, racing(written, () => git(root, ["update-index", "--force-remove", "to/moved/task.md"]), { after: true }))
    assert.equal(answer.commit, undefined)
    assert.match(result("to/moved/task.md"), /^track: to$/mu)
  })

  test(`a task move in ${place} publishes nothing when Git can't read the index Desk staged`, async () => {
    const { root, untouched } = await open()
    let staged = false
    const spawnGit = (command, args, options) => {
      if (staged && subcommand(args) === "ls-files" && args.includes("-s")) return BOOM
      if (written(args)) {
        staged = true
        stageDraft(root, "to/moved/log.md")
      }
      return spawnSync(command, args, options)
    }
    const answer = await OPERATIONS["a task move"].run(root, spawnGit)
    assert.match(answer.commit.reason, /git ls-files.*reading the index/u)
    untouched()
  })
}

// Count reads of the moved card, independently of citation checks.
function unreadable(root, nths, inner = spawnSync) {
  let reads = 0
  let moved = false
  return (command, args, options) => {
    moved ||= existsSync(path.join(root, "to/moved"))
    if (moved && subcommand(args) === "ls-files" && args.includes("-s") && args.some((arg) => arg.endsWith("to/moved/task.md")) && nths.includes(reads += 1)) return BOOM
    return inner(command, args, options)
  }
}

for (const [when, nth] of [["before Desk edits a card", 1], ["before Desk stages its edits", 2]]) {
  test(`a move is put back, blaming nobody, when the index can't be read ${when}`, async () => {
    const { root, files } = await desk()
    await assert.rejects(OPERATIONS["a task move"].run(root, unreadable(root, [nth])), (error) => error.code === REFUSED.code && /can't tell whether somebody.*Nothing was moved/u.test(error.message))
    assertNothingMoved(root, files)
    assert.equal(git(root, ["status", "--porcelain"]), "")
  })
}

test("a move that can't read the index and can't be put back stays, uncommitted", async () => {
  const { root } = await desk()
  const head = git(root, ["rev-parse", "HEAD"])
  const stuck = (command, args, options) => subcommand(args) === "mv" && args.at(-1) === "from/job" ? BOOM : spawnSync(command, args, options)
  const result = await OPERATIONS["a task move"].run(root, unreadable(root, [2], stuck))
  assert.match(result.commit.reason, /git ls-files.*reading the index/u)
  assert.match(readFileSync(path.join(root, "to/moved/task.md"), "utf8"), /^track: to$/mu)
  assert.equal(git(root, ["rev-parse", "HEAD"]), head)
})

test("a refused move whose staged edits Git won't take back says they are still staged", async () => {
  const { root } = await desk()
  const race = racing(checked, () => commitLine(root, "from/job/log.md"))
  const spawnGit = (command, args, options) => race.raced && existsSync(path.join(root, "from/job")) && args.includes("--index-info") ? BOOM : race(command, args, options)
  await assert.rejects(OPERATIONS["a task move"].run(root, spawnGit), { code: REFUSED.code, message: /files are back where they were.*git diff --cached/u })
  assert.equal(readFileSync(path.join(root, "from/job/task.md"), "utf8"), card("Job"))
  assert.match(git(root, ["diff", "--cached", "--name-only"]), /from\/job\/task\.md/u)
})

test("a move from a worktree that can't be put back after another commit is not published", async () => {
  const { root, untouched } = await PLACES["a worktree"]()
  const race = racing(checked, () => commitLine(root, "from/job/log.md"))
  const result = await OPERATIONS["a task move"].run(root, (command, args, options) => subcommand(args) === "mv" && args.at(-1) === "from/job" ? BOOM : race(command, args, options))
  assert.equal(result.status, "commit_unknown")
  assert.match(result.commit.reason, /nothing was published: somebody committed a change in from\/job/u)
  assert.match(committed(root, "from/job/log.md"), /THEIRS/u)
  untouched()
})

for (const [place, open] of Object.entries(PLACES)) test(`a move in ${place} blames nobody when Git can't say what another commit changed`, async () => {
  const { root, files } = await open()
  let theirs
  const race = racing(checked, () => {
    commitLine(root, "from/keeper/task.md")
    theirs = git(root, ["rev-parse", "HEAD"])
  })
  const spawnGit = (command, args, options) => theirs !== undefined && args.includes("ls-tree") && args.includes(theirs) ? BOOM : race(command, args, options)
  await assert.rejects(OPERATIONS["a task move"].run(root, spawnGit), (error) => error.code === REFUSED.code && /can't tell whether somebody saved.*Nothing was moved/u.test(error.message))
  assertNothingMoved(root, files)
})

for (const [name, { from, to, run }] of Object.entries(OPERATIONS)) test(`${name} is refused, with nothing moved, when somebody makes the new folder at the last moment`, async () => {
  const { root, files } = await desk()
  // The folder a rename moves is the track, and a task move's is the task.
  const [source, target] = to.startsWith("renamed") ? ["from", "renamed"] : [from, to]
  const theirs = `${target}/theirs.md`
  const spawnGit = racing(checked, () => {
    mkdirSync(path.join(root, target))
    writeFileSync(path.join(root, theirs), "Theirs\n")
  })
  await assert.rejects(run(root, spawnGit), (error) => error.message.includes(`Choose another name: somebody made a folder at ${target} during this move. Nothing was moved`))
  assertNothingMoved(root, files, { [theirs]: "Theirs\n" })
  assert.ok(existsSync(path.join(root, source)))
})

test("a move that ended up inside somebody's new folder, and is stuck there, says where it is", async () => {
  const { root } = await desk()
  const race = racing(checked, () => mkdirSync(path.join(root, "to/moved")))
  const spawnGit = (command, args, options) => subcommand(args) === "mv" && args.at(-1) === "from/job" ? BOOM : race(command, args, options)
  await assert.rejects(OPERATIONS["a task move"].run(root, spawnGit), { code: REFUSED.code, message: /Look at to\/moved\/job.*Nothing was committed/u })
  assert.ok(existsSync(path.join(root, "to/moved/job/task.md")))
})

for (const [how, spoil] of [
  ["is refused", (root) => racing(checked, () => commitLine(root, "from/job/log.md"))],
  ["can't read the index", (root) => unreadable(root, [1])],
  ["fails", () => (command, args, options) => subcommand(args) === "mv" ? BOOM : spawnSync(command, args, options)],
]) test(`a move with allow_dirty that ${how} leaves the caller's own drafts unstaged`, async () => {
  const { root } = await desk()
  appendFileSync(path.join(root, "from/job/task.md"), DRAFT)
  writeFileSync(path.join(root, "from/job/new.md"), "New\n")
  const before = git(root, ["ls-files", "-s"])
  await assert.rejects(OPERATIONS["a task move"].run(root, spoil(root), { allow_dirty: true }))
  assert.equal(git(root, ["ls-files", "-s"]), before)
  assert.equal(readFileSync(path.join(root, "from/job/task.md"), "utf8"), `${card("Job")}${DRAFT}`)
  assert.equal(readFileSync(path.join(root, "from/job/new.md"), "utf8"), "New\n")
})

for (const when of ["before the move", "after the check"]) test(`a citation record staged ${when} is left out of the move and named`, async () => {
  const { root } = await desk()
  const record = "_shared/record.json"
  const draft = '{"cites": ["from/job/task.md"], "draft": true}\n'
  const stage = () => {
    writeFileSync(path.join(root, record), draft)
    git(root, ["add", record])
  }
  if (when === "before the move") stage()
  const result = await OPERATIONS["a task move"].run(root, when === "before the move" ? spawnSync : racing(checked, stage))
  assert.equal(result.commit, undefined)
  assert.equal(result.citations_not_repointed[0].file, record)
  assert.match(result.citations_not_repointed[0].reason, /staged changes/u)
  assert.doesNotMatch(committed(root, record), /draft/u)
  assert.equal(git(root, ["show", `:${record}`]), draft.trim())
  assert.equal(readFileSync(path.join(root, record), "utf8"), draft)
  assert.equal(git(root, ["status", "--porcelain"]), `M  ${record}`)
})

test("a line committed between Desk's reads of HEAD and the index is kept", async () => {
  const { root, files } = await desk()
  const atHead = (args) => args.includes("rev-parse") && args.includes("HEAD")
  // The other session commits in this same checkout, so the index agrees with HEAD again, as soon as Desk has read either of them.
  const commitHere = () => {
    appendFileSync(path.join(root, "from/job/log.md"), "\nTHEIRS\n")
    git(root, ["add", "from/job/log.md"])
    git(root, ["commit", "-qm", "Theirs"])
    files["from/job/log.md"] = readFileSync(path.join(root, "from/job/log.md"), "utf8")
  }
  const spawnGit = racing((args) => atHead(args) || (subcommand(args) === "ls-files" && args.includes("-s")), commitHere, { after: true })
  await assert.rejects(OPERATIONS["a task move"].run(root, spawnGit), REFUSED)
  assert.match(committed(root, "from/job/log.md"), /THEIRS/u)
  assertNothingMoved(root, files)
})

for (const [how, spoil] of [
  ["is refused", (root) => racing(checked, () => commitLine(root, "from/keeper/log.md"))],
  ["fails", () => (command, args, options) => subcommand(args) === "mv" ? BOOM : spawnSync(command, args, options)],
]) test(`a rename with allow_dirty that ${how} keeps a file the checkout leaves out`, async () => {
  const { root } = await desk()
  writeFileSync(path.join(root, "from/job/shot.png"), "png\n")
  writeFileSync(path.join(root, "from/keeper/log.md"), LOG)
  git(root, ["add", "."])
  git(root, ["commit", "-qm", "A picture"])
  git(root, ["sparse-checkout", "set", "--no-cone", "/*", "!*.png"])
  assert.equal(existsSync(path.join(root, "from/job/shot.png")), false)
  await assert.rejects(OPERATIONS["a track rename"].run(root, spoil(root), { allow_dirty: true }))
  assert.equal(git(root, ["ls-files", "-v", "from/job/shot.png"]), "S from/job/shot.png")
  git(root, ["reset", "-q", "HEAD", "--", "from/keeper/log.md"])
  assert.equal((await OPERATIONS["a track rename"].run(root, spawnSync, { allow_dirty: true })).commit, undefined)
  assert.equal(committed(root, "renamed/job/shot.png"), "png")
})

test("a move with allow_dirty that fails keeps a card's conflict", async () => {
  const { root } = await desk()
  const [one, two] = ["Ours\n", "Theirs\n"].map((input) => git(root, ["hash-object", "-w", "--stdin"], { input }))
  const zero = "0".repeat(40)
  git(root, ["update-index", "--index-info"], { input: `0 ${zero}\tfrom/job/notes/deep/a.md\n100644 ${one} 2\tfrom/job/notes/deep/a.md\n100644 ${two} 3\tfrom/job/notes/deep/a.md\n` })
  const before = git(root, ["ls-files", "-s"])
  await assert.rejects(OPERATIONS["a task move"].run(root, (command, args, options) => subcommand(args) === "mv" ? BOOM : spawnSync(command, args, options), { allow_dirty: true }))
  assert.equal(git(root, ["ls-files", "-s"]), before)
})

test("a failed move with allow_dirty says when Git still holds what Desk staged", async () => {
  const { root } = await desk()
  writeFileSync(path.join(root, "from/job/new.md"), "New\n")
  let failed = false
  const spawnGit = (command, args, options) => {
    if (failed && subcommand(args) === "ls-files") return BOOM
    if (subcommand(args) !== "mv") return spawnSync(command, args, options)
    failed = true
    return BOOM
  }
  await assert.rejects(OPERATIONS["a task move"].run(root, spawnGit, { allow_dirty: true }), /still holds what Desk staged in from\/job.*git diff --cached/u)
})

// Git's name for a folder and the disk's can differ in case, or in how an accent is written, on a disk that treats the two as one.
for (const [how, inGit, onDisk] of [["in case", "Big", "big"], ["in how an accent is written", "caf\u00e9", "cafe\u0301"]]) {
  async function spelledTwoWays(t) {
    const { root } = await desk()
    mkdirSync(path.join(root, "from", inGit))
    if (!existsSync(path.join(root, "from", onDisk))) return void t.skip("this disk keeps the two names apart")
    writeFileSync(path.join(root, "from", inGit, "task.md"), card("Big"))
    git(root, ["add", "."])
    git(root, ["commit", "-qm", "Big"])
    renameSync(path.join(root, "from", inGit), path.join(root, "from/between"))
    renameSync(path.join(root, "from/between"), path.join(root, "from", onDisk))
    return root
  }
  const names = (root) => git(root, ["-c", "core.quotePath=false", "ls-tree", "-r", "--name-only", "HEAD"]).split("\n").filter((name) => name.endsWith("task.md") && name.normalize("NFC").toLowerCase().includes(inGit.toLowerCase()))

  for (const allow_dirty of [false, true]) test(`a track rename${allow_dirty ? " with allow_dirty" : ""} commits a card once when Git and the disk spell its folder differently ${how}`, async (t) => {
    const root = await spelledTwoWays(t)
    if (root === undefined) return
    assert.equal((await OPERATIONS["a track rename"].run(root, spawnSync, { allow_dirty })).commit, undefined)
    assert.deepEqual(names(root), [`renamed/${inGit}/task.md`])
    assert.match(committed(root, `renamed/${inGit}/task.md`), /^track: renamed$/mu)
    assert.equal(git(root, ["status", "--porcelain"]), "")
  })

  test(`a track rename is refused for a draft staged in a card whose folder is spelled differently ${how}`, async (t) => {
    const root = await spelledTwoWays(t)
    if (root === undefined) return
    await assert.rejects(OPERATIONS["a track rename"].run(root, racing(checked, () => stageDraft(root, `from/${inGit}/task.md`))), REFUSED)
    assert.deepEqual(names(root), [`from/${inGit}/task.md`])
    assert.doesNotMatch(committed(root, `from/${inGit}/task.md`), /DRAFT/u)
  })
}

test("a rename cannot stage a second copy of one card under another accented spelling", async (t) => {
  const { root } = await desk()
  const tracked = "from/\u00c9cole", local = "from/\u00e9cole"
  mkdirSync(path.join(root, tracked))
  writeFileSync(path.join(root, tracked, "task.md"), card("School"))
  git(root, ["add", "."])
  git(root, ["commit", "-qm", "School"])
  if (existsSync(path.join(root, local))) respell(t, root, tracked, local)
  else {
    // A case-sensitive disk needs a hard link to give one card both names.
    mkdirSync(path.join(root, local))
    linkSync(path.join(root, tracked, "task.md"), path.join(root, local, "task.md"))
  }
  if (!git(root, ["ls-files", "--others", "--exclude-standard", "--", "from"])) return t.skip("Git recognizes the alias")
  const head = git(root, ["rev-parse", "HEAD"])
  const before = git(root, ["ls-files", "-s"])
  for (const allow_dirty of [false, true]) {
    await assert.rejects(OPERATIONS["a track rename"].run(root, spawnSync, { allow_dirty }), (error) =>
      error.code === REFUSED.code && error.message.normalize("NFC").includes(tracked) && /Nothing was moved/u.test(error.message))
    assert.equal(git(root, ["rev-parse", "HEAD"]), head)
    assert.equal(git(root, ["ls-files", "-s"]), before)
    assert.equal(readFileSync(path.join(root, local, "task.md"), "utf8"), card("School"))
    assert.equal(existsSync(path.join(root, "renamed")), false)
  }
})

// Git holds `from` and the disk `to`, the same name in another case. Undefined where the disk keeps the two apart.
function respell(t, root, from, to) {
  if (!existsSync(path.join(root, to))) return void t.skip("this disk keeps the two names apart")
  renameSync(path.join(root, from), path.join(root, "between"))
  renameSync(path.join(root, "between"), path.join(root, to))
  return true
}
async function capitalised(...folders) {
  const { root } = await desk()
  for (const folder of folders) {
    const capital = folder.replace(/[^/]+$/u, (name) => `${name[0].toUpperCase()}${name.slice(1)}`)
    git(root, ["mv", folder, "between"])
    git(root, ["mv", "between", capital])
  }
  git(root, ["commit", "-qm", "Capitals"])
  return root
}

test("a merge goes through when Git spells the task it goes into with a capital", async (t) => {
  const root = await capitalised("from/keeper")
  if (!existsSync(path.join(root, "from/keeper"))) return t.skip("this disk keeps the two names apart")
  assert.equal((await MORE["a merge"].run(root, spawnSync)).commit, undefined)
  const held = git(root, ["ls-tree", "-r", "--name-only", "HEAD", "from"])
  assert.match(held, /^from\/Keeper\/_iterations\/[^/]+\/merged-task\.md$/mu)
  assert.doesNotMatch(held, /^from\/keeper\//mu)
  assert.equal(git(root, ["status", "--porcelain"]), "")
})

test("a merge goes through when Git spells both tasks with a capital and the disk doesn't", async (t) => {
  const root = await capitalised("from/keeper", "from/job")
  if (!respell(t, root, "from/Keeper", "from/keeper") || !respell(t, root, "from/Job", "from/job")) return
  assert.equal((await MORE["a merge"].run(root, spawnSync)).commit, undefined)
  const held = git(root, ["ls-tree", "-r", "--name-only", "HEAD", "from"])
  assert.match(held, /^from\/Keeper\/_iterations\/[^/]+\/merged-task\.md$/mu)
  assert.doesNotMatch(held, /^from\/(?:keeper|[Jj]ob)\//mu)
  assert.equal(git(root, ["status", "--porcelain"]), "")
})

test("an unarchive is refused, with nothing moved, when Git holds files in the live folder under another case", async (t) => {
  const { root } = await desk()
  mkdirSync(path.join(root, "from/Old"))
  writeFileSync(path.join(root, "from/Old/later.md"), "Later\n")
  if (!existsSync(path.join(root, "from/old"))) return t.skip("this disk keeps the two names apart")
  git(root, ["add", "."])
  git(root, ["commit", "-qm", "Later"])
  const before = git(root, ["ls-files", "-s"])
  await assert.rejects(MORE["an unarchive"].run(root, spawnSync), { code: "task_update_move_target_already_exists_at", message: /later\.md blocks the restore/u })
  assert.equal(git(root, ["ls-files", "-s"]), before)
  assert.equal(git(root, ["status", "--porcelain"]), "")
})

test("an unarchive leaves another folder alone whose name differs only in case, on a disk that keeps them apart", async (t) => {
  const { root } = await desk()
  mkdirSync(path.join(root, "from/Old"))
  writeFileSync(path.join(root, "from/Old/later.md"), "Later\n")
  if (existsSync(path.join(root, "from/old"))) return t.skip("this disk treats the two names as one")
  git(root, ["add", "."])
  git(root, ["commit", "-qm", "Later"])
  assert.equal((await MORE["an unarchive"].run(root, spawnSync)).commit, undefined)
  assert.equal(committed(root, "from/Old/later.md"), "Later")
  assert.equal(committed(root, "from/old/log.md"), LOG.trim())
})

test("two folders whose names differ only in case stay two after a rename, on a disk that keeps them apart", async (t) => {
  const { root } = await desk()
  if (existsSync(path.join(root, "from/Keeper"))) return t.skip("this disk treats the two names as one")
  mkdirSync(path.join(root, "from/Keeper"))
  writeFileSync(path.join(root, "from/Keeper/task.md"), card("Other"))
  const result = await OPERATIONS["a track rename"].run(root, spawnSync, { allow_dirty: true })
  assert.equal(result.commit, undefined)
  assert.match(committed(root, "renamed/keeper/task.md"), /title: Keeper/u)
  assert.match(committed(root, "renamed/Keeper/task.md"), /title: Other/u)
})

for (const [name, { from, to, run }] of Object.entries(OPERATIONS)) {
  test(`${name} with allow_dirty commits earlier work but leaves a later log draft unstaged`, async () => {
    const { root } = await desk()
    appendFileSync(path.join(root, from, "notes/deep/a.md"), "EARLIER\n")
    const race = racing(checked, () => appendFileSync(path.join(root, from, "log.md"), DRAFT))
    assert.equal((await run(root, race, { allow_dirty: true })).commit, undefined)
    assert.match(committed(root, `${to}/notes/deep/a.md`), /EARLIER/u)
    assert.equal(committed(root, `${to}/log.md`), LOG.trim())
    assert.equal(git(root, ["show", `:${to}/log.md`]), LOG.trim())
    assert.equal(readFileSync(path.join(root, to, "log.md"), "utf8"), LOG + DRAFT)
  })

  for (const first of [false, true]) test(`${name} retry keeps a private commit to ${first ? "a first" : "an existing"} log`, async () => {
    const { root } = await desk()
    const log = `${from}/log.md`
    if (first) {
      git(root, ["rm", "-q", log])
      git(root, ["commit", "-qm", "No log yet"])
    }
    await assert.rejects(run(root, racing(checked, () => commitLine(root, log, first ? "" : LOG))), REFUSED)
    const winner = git(root, ["rev-parse", "HEAD"])
    for (const allow_dirty of [false, true]) {
      await assert.rejects(run(root, spawnSync, { allow_dirty }), (error) => error.code === REFUSED.code && /log\.md/u.test(error.message) && !error.message.includes("allow_dirty"))
      assert.equal(git(root, ["rev-parse", "HEAD"]), winner)
      assert.match(committed(root, log), /THEIRS/u)
    }
    git(root, ["restore", "--source=HEAD", "--staged", "--worktree", "--", log])
    assert.equal((await run(root, spawnSync)).commit, undefined)
    assert.match(committed(root, `${to}/log.md`), /THEIRS/u)
  })

  test(`${name} notices a recreated source during rollback and never nests the moved folder`, async () => {
    const { root } = await desk()
    const [source, dest] = name === "a track rename" ? ["from", "renamed"] : [from, to]
    const race = racing(checked, () => appendFileSync(path.join(root, from, "task.md"), DRAFT))
    const spawnGit = (command, args, options) => {
      if (subcommand(args) === "mv" && args.at(-1) === source) {
        mkdirSync(path.join(root, source))
        writeFileSync(path.join(root, source, "other.md"), "OTHER\n")
      }
      return race(command, args, options)
    }
    await assert.rejects(run(root, spawnGit), (error) => error.code === REFUSED.code && error.message.includes(dest) && /Restoring .* stopped/u.test(error.message))
    assert.equal(readFileSync(path.join(root, source, "other.md"), "utf8"), "OTHER\n")
    assert.equal(existsSync(path.join(root, source, path.basename(dest))), false)
    assert.match(readFileSync(path.join(root, to, "task.md"), "utf8"), /DRAFT/u)
    assert.ok(git(root, ["ls-files", `${to}/task.md`]))
    assert.equal(committed(root, `${from}/task.md`), card("Job").trim())
  })
}

for (const file of ["to/moved/task.md", "to/track.md", "_shared/record.json"]) test(`a staged-only edit to ${file} survives Desk's staging`, async () => {
  const { root } = await desk()
  const blob = git(root, ["hash-object", "-w", "--stdin"], { input: DRAFT })
  const race = racing(written, () => git(root, ["update-index", "--cacheinfo", `100644,${blob},${file}`]), { after: true })
  assert.equal((await OPERATIONS["a task move"].run(root, race)).commit, undefined)
  assert.equal(git(root, ["show", `:${file}`]), DRAFT.trim())
  assert.equal(committed(root, file), readFileSync(path.join(root, file), "utf8").trim())
  assert.doesNotMatch(committed(root, file), /DRAFT/u)
})

test("a track rename checks unstaged card edits under Git's spelling", async (t) => {
  const root = await capitalised("from/job")
  if (!respell(t, root, "from/Job", "from/job")) return
  const race = racing(checked, () => appendFileSync(path.join(root, "from/job/task.md"), DRAFT))
  await assert.rejects(OPERATIONS["a track rename"].run(root, race), REFUSED)
  assert.match(readFileSync(path.join(root, "from/Job/task.md"), "utf8"), /DRAFT/u)
  assert.doesNotMatch(committed(root, "from/Job/task.md"), /DRAFT/u)
})

for (const [when, raceAt] of [["after planning", checked], ["before the index snapshot", (args) => args.includes("--name-status") && args.includes("--cached")]]) test(`unarchiving beside ignored files covers the first log added ${when}`, async () => {
  const { root } = await desk()
  const restore = MORE["an unarchive into a folder with local files"]
  restore.prepare(root)
  const log = `${restore.from}/log.md`
  git(root, ["rm", "-q", log])
  git(root, ["commit", "-qm", "No log yet"])
  const race = racing(raceAt, () => {
    if (raceAt === checked) return commitLine(root, log, "")
    writeFileSync(path.join(root, log), "THEIRS\n")
    git(root, ["add", log])
    git(root, ["commit", "-qm", "First log"])
  }, { after: raceAt !== checked })
  await assert.rejects(restore.run(root, race), { code: REFUSED.code })
  assert.match(committed(root, log), /THEIRS/u)
  assert.ok(existsSync(path.join(root, restore.from, "task.md")))
  assert.equal(readFileSync(path.join(root, restore.to, "local.txt"), "utf8"), "mine\n")
})

test("a failed initial repository probe cannot authorize an unchecked rename", async () => {
  const { root } = await desk()
  let failed = false
  const race = racing(checked, () => commitLine(root, "from/job/log.md"))
  const spawnGit = (cmd, args, opts) => {
    if (!failed && args.includes("--is-inside-work-tree")) {
      failed = true
      return BOOM
    }
    return race(cmd, args, opts)
  }
  await assert.rejects(OPERATIONS["a track rename"].run(root, spawnGit), REFUSED)
  assert.ok(failed)
  assert.ok(existsSync(path.join(root, "from/job/log.md")))
  if (race.raced) assert.match(committed(root, "from/job/log.md"), /THEIRS/u)
})

for (const rollback of [false, true]) test(`an edit at the last file replacement survives ${rollback ? "rollback" : "a move"}`, async (t) => {
  const { root } = await desk()
  const target = path.join(root, "to/moved/task.md")
  let hit = false
  const intervene = (file) => {
    if (!hit && file === target && readFileSync(file, "utf8").includes("track: to") === rollback) {
      hit = true
      appendFileSync(file, DRAFT)
    }
  }
  for (const method of ["writeFileSync", "renameSync"]) {
    const original = fs[method]
    t.mock.method(fs, method, (file, ...args) => {
      intervene(file)
      return original(file, ...args)
    })
  }
  syncBuiltinESMExports()
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
  const race = rollback ? racing(checked, () => commitLine(root, "from/job/log.md")) : spawnSync
  const call = OPERATIONS["a task move"].run(root, race)
  if (rollback) assert.equal((await call).status, "commit_unknown")
  else await assert.rejects(call, REFUSED)
  assert.ok(hit)
  assert.match(readFileSync(rollback ? target : path.join(root, "from/job/task.md"), "utf8"), /DRAFT/u)
})

for (const [name, { from, to, run }] of Object.entries(OPERATIONS)) {
  test(`${name} keeps a staged-only draft in a previously dirty note`, async () => {
    const { root } = await desk()
    const note = `${from}/notes/deep/a.md`
    appendFileSync(path.join(root, note), "EARLIER\n")
    const blob = git(root, ["hash-object", "-w", "--stdin"], { input: DRAFT })
    const race = racing(checked, () => git(root, ["update-index", "--cacheinfo", `100644,${blob},${note}`]), { after: true })
    assert.equal((await run(root, race, { allow_dirty: true })).commit, undefined)
    const moved = `${to}/notes/deep/a.md`
    assert.equal(committed(root, moved), "Notes\nEARLIER")
    assert.equal(git(root, ["show", `:${moved}`]), "DRAFT")
    assert.equal(readFileSync(path.join(root, moved), "utf8"), "Notes\nEARLIER\n")
  })
}

for (const name of ["log.md", "task.md"]) test(`an edited stale ${name} cannot drop a private commit on retry`, async () => {
  const { root } = await desk()
  const file = `from/job/${name}`
  const { run } = OPERATIONS["a task move"]
  await assert.rejects(run(root, racing(checked, () => commitLine(root, file))), REFUSED)
  appendFileSync(path.join(root, file), DRAFT)
  await assert.rejects(run(root, spawnSync, { allow_dirty: true }), { code: REFUSED.code })
  assert.match(committed(root, file), /THEIRS/u)
  assert.match(readFileSync(path.join(root, file), "utf8"), /DRAFT/u)
  git(root, ["restore", "--staged", "--", file])
  writeFileSync(path.join(root, file), `${committed(root, file)}\n${DRAFT}`)
  assert.equal((await run(root, spawnSync, { allow_dirty: true })).commit, undefined)
  assert.match(committed(root, `to/moved/${name}`), /THEIRS[\s\S]*DRAFT/u)
})

for (const after of [false, true]) test(`staged and working edits stay distinct ${after ? "after" : "before"} Desk stages written files`, async () => {
  const { root } = await desk()
  const files = ["to/moved/task.md", "to/track.md", "_shared/record.json"]
  const blob = git(root, ["hash-object", "-w", "--stdin"], { input: "STAGED\n" })
  const race = racing(written, () => {
    for (const file of files) {
      git(root, ["update-index", "--cacheinfo", `100644,${blob},${file}`])
      appendFileSync(path.join(root, file), DRAFT)
    }
  }, { after })
  assert.equal((await OPERATIONS["a task move"].run(root, race)).commit, undefined)
  for (const file of files) {
    assert.equal(git(root, ["show", `:${file}`]), "STAGED")
    assert.match(readFileSync(path.join(root, file), "utf8"), /DRAFT/u)
    assert.doesNotMatch(committed(root, file), /STAGED|DRAFT/u)
  }
})

test("a later failed Git probe never authorizes a staged log", async () => {
  const { root } = await desk()
  stageDraft(root, "from/job/log.md")
  let probes = 0
  const spawnGit = (cmd, args, opts) => args.includes("--is-inside-work-tree") && ++probes === 2 ? BOOM : spawnSync(cmd, args, opts)
  await assert.rejects(OPERATIONS["a track rename"].run(root, spawnGit), { code: REFUSED.code })
  assert.match(git(root, ["show", ":from/job/log.md"]), /DRAFT/u)
  assert.doesNotMatch(committed(root, "from/job/log.md"), /DRAFT/u)
})

test("a failed corrective move names the actual nested task", async () => {
  const { root } = await desk()
  const race = racing(checked, () => appendFileSync(path.join(root, "from/job/task.md"), DRAFT))
  const spawnGit = (cmd, args, opts) => {
    if (subcommand(args) === "mv" && args.at(-1) === "from/job") mkdirSync(path.join(root, "from/job"))
    if (args.includes("from/job/moved")) return BOOM
    return race(cmd, args, opts)
  }
  await assert.rejects(OPERATIONS["a task move"].run(root, spawnGit), /from\/job\/moved/u)
  assert.match(readFileSync(path.join(root, "from/job/moved/task.md"), "utf8"), /DRAFT/u)
  assert.equal(git(root, ["ls-files", "from/job/moved/task.md"]), "from/job/moved/task.md")
})

test("a dirty rollback reports work still staged after a failed index restore", async () => {
  const { root } = await desk()
  appendFileSync(path.join(root, "from/job/notes/deep/a.md"), "EARLIER\n")
  const race = racing((args) => subcommand(args) === "mv", () => appendFileSync(path.join(root, "from/job/task.md"), DRAFT))
  const spawnGit = (cmd, args, opts) => args.includes("--index-info") && race.raced ? BOOM : race(cmd, args, opts)
  await assert.rejects(OPERATIONS["a task move"].run(root, spawnGit, { allow_dirty: true }), /git diff --cached/u)
  assert.match(git(root, ["diff", "--cached"]), /EARLIER/u)
})

test("a citation replacement that loses its name reports the retained original", async (t) => {
  const { root, files } = await desk()
  const record = "_shared/record.json"
  const link = fs.linkSync
  t.mock.method(fs, "linkSync", (from, to) => {
    if (to === path.join(root, record)) writeFileSync(to, "ANOTHER\n")
    return link(from, to)
  })
  syncBuiltinESMExports()
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
  const result = await OPERATIONS["a task move"].run(root, spawnSync)
  const folder = readdirSync(path.join(root, "_shared")).find((name) => name.startsWith(".move-"))
  assert.ok(result.citations_not_repointed[0].reason.includes(`${folder}/original`))
  assert.equal(readFileSync(path.join(root, "_shared", folder, "original"), "utf8"), files[record])
  assert.equal(readFileSync(path.join(root, record), "utf8"), "ANOTHER\n")
})

for (const rollback of [false, true]) test(`an open writer retains its edit during ${rollback ? "rollback" : "replacement"}`, async (t) => {
  const { root } = await desk()
  const target = path.join(root, "to/moved/task.md")
  let fd, saved
  const rename = fs.renameSync, unlink = fs.unlinkSync
  t.mock.method(fs, "renameSync", (from, to) => {
    if (from === target && readFileSync(from, "utf8").includes("track: to") === rollback) {
      fd = fs.openSync(from, "a")
      saved = to
    }
    return rename(from, to)
  })
  t.mock.method(fs, "unlinkSync", (file) => {
    if (file === saved) {
      fs.writeSync(fd, DRAFT)
      fs.closeSync(fd)
      fd = undefined
    }
    return unlink(file)
  })
  syncBuiltinESMExports()
  t.after(() => { if (fd !== undefined) fs.closeSync(fd); t.mock.restoreAll(); syncBuiltinESMExports() })
  const race = rollback ? racing(checked, () => commitLine(root, "from/job/log.md")) : spawnSync
  await assert.rejects(OPERATIONS["a task move"].run(root, race), /original/u)
  assert.match(readFileSync(saved, "utf8"), /DRAFT/u)
  assert.doesNotMatch(committed(root, "from/job/task.md"), /DRAFT/u)
})

for (const [operation, { from, to, run }] of Object.entries(OPERATIONS)) {
  test(`${operation} retry protects a new file in a nested folder`, async () => {
    const { root } = await desk()
    const file = `${from}/notes/new.md`
    await assert.rejects(run(root, racing(checked, () => commitLine(root, file, ""))), REFUSED)
    await assert.rejects(run(root, spawnSync, { allow_dirty: true }), /notes\/new\.md/u)
    assert.match(committed(root, file), /THEIRS/u)
    git(root, ["restore", "--staged", "--worktree", "--source=HEAD", "--", file])
    assert.equal((await run(root, spawnSync)).commit, undefined)
    assert.match(committed(root, `${to}/notes/new.md`), /THEIRS/u)
  })

  test(`${operation} respects a staged file removal and rename`, async () => {
    const { root } = await desk()
    writeFileSync(path.join(root, from, "obsolete.md"), "Old\n")
    git(root, ["add", "."])
    git(root, ["commit", "-qm", "Add obsolete file"])
    git(root, ["rm", "-q", `${from}/obsolete.md`])
    git(root, ["mv", `${from}/notes/deep/a.md`, `${from}/notes.md`])
    assert.equal((await run(root, spawnSync)).commit, undefined)
    assert.equal(committed(root, `${to}/notes.md`), "Notes")
    assert.doesNotMatch(git(root, ["ls-files"]), /obsolete\.md/u)
  })

  test(`${operation} can make the first commit from a new repository without an index`, async () => {
    const root = path.join(await mkTempDeskRoot(), "new")
    for (const [file, text] of Object.entries({ "from/job/task.md": card("Job"), "from/track.md": track(["job"]), "to/track.md": track([]) })) {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
      writeFileSync(path.join(root, file), text)
    }
    git(root, ["init", "-q", "-b", "main"])
    git(root, ["config", "user.name", "Test"])
    git(root, ["config", "user.email", "test@example.invalid"])
    assert.equal((await run(root, spawnSync, { allow_dirty: true })).commit, undefined)
    assert.match(committed(root, `${to}/task.md`), /title: Job/u)
    assert.equal(git(root, ["rev-list", "--count", "HEAD"]), "1")
  })
}

for (const when of ["before the staging snapshot", "before rollback"]) test(`a card staged ${when} keeps its independent bytes`, async () => {
  const { root } = await desk()
  const blob = git(root, ["hash-object", "-w", "--stdin"], { input: "STAGED\n" })
  const rollback = when === "before rollback"
  let staged = false
  const spawnGit = (cmd, args, options) => {
    if (rollback && args[2] === "mv" && args.at(-1) === "to/moved") commitLine(root, "from/job/log.md")
    if (!staged && (rollback ? args[2] === "mv" && args.at(-1) === "from/job" : args.includes("--cached") && args.some((arg) => arg.endsWith("_shared/record.json")))) {
      staged = true
      git(root, ["update-index", "--cacheinfo", `100644,${blob},to/moved/task.md`])
    }
    return spawnSync(cmd, args, options)
  }
  const result = OPERATIONS["a task move"].run(root, spawnGit)
  if (rollback) await assert.rejects(result, REFUSED)
  else assert.equal((await result).commit, undefined)
  assert.ok(staged)
  const file = rollback ? "from/job/task.md" : "to/moved/task.md"
  assert.equal(git(root, ["show", `:${file}`]), "STAGED")
  assert.equal(committed(root, file), readFileSync(path.join(root, file), "utf8").trim())
  if (rollback) assert.match(committed(root, "from/job/log.md"), /THEIRS/u)
})

for (const staged of [true, false]) test(`a failed citation probe cannot publish a ${staged ? "staged" : "working"} draft`, async () => {
  const { root } = await desk()
  const file = "_shared/record.json"
  const draft = '{"cites":["from/job/task.md"],"draft":true}\n'
  writeFileSync(path.join(root, file), draft)
  if (staged) git(root, ["add", file])
  const spawnGit = (cmd, args, options) => args.includes("--is-inside-work-tree") && existsSync(path.join(root, "to/moved")) ? BOOM : spawnSync(cmd, args, options)
  const result = await OPERATIONS["a task move"].run(root, spawnGit)
  assert.equal(result.citations_not_repointed[0].file, file)
  assert.doesNotMatch(committed(root, file), /draft/u)
  assert.equal(readFileSync(path.join(root, file), "utf8"), draft)
  assert.equal(git(root, ["show", `:${file}`]).includes("draft"), staged)
})

function makeExecutable(root) {
  fs.chmodSync(path.join(root, "from/job/task.md"), 0o755)
  git(root, ["add", "--chmod=+x", "from/job/task.md"])
  git(root, ["commit", "-qm", "Executable card"])
}

for (const [place, open] of Object.entries(PLACES)) test(`a merge in ${place} preserves an executable card`, async () => {
  const { root, result } = await open({ executable: true })
  if (place === "an ordinary checkout") makeExecutable(root)
  const merge = MORE["a merge"]
  const file = `${merge.to}/merged-task.md`
  const answer = await merge.run(root, spawnSync)
  assert.equal(answer.commit, undefined)
  assert.match(result(file), /merged_into: keeper/u)
  assert.match(git(root, ["ls-tree", "HEAD", file]), /^100755 /u)
  assert.equal(git(root, ["status", "--porcelain"]), "")
})

for (const [operation, { from, to, run }] of Object.entries(OPERATIONS)) {
  test(`${operation} retry never commits earlier staging over a winning log`, async () => {
    const { root } = await desk()
    const log = `${from}/log.md`
    appendFileSync(path.join(root, log), "LOCAL\n")
    git(root, ["add", log])
    await assert.rejects(run(root, racing(checked, () => commitLine(root, log)), { allow_dirty: true }), REFUSED)
    assert.equal(git(root, ["show", `:${log}`]), `${LOG}LOCAL`)
    await assert.rejects(run(root, spawnSync, { allow_dirty: true }), /log\.md/u)
    assert.match(committed(root, log), /LOCAL[\s\S]*THEIRS/u)
    git(root, ["restore", "--staged", "--worktree", "--source=HEAD", "--", log])
    assert.equal((await run(root, spawnSync)).commit, undefined)
    assert.match(committed(root, `${to}/log.md`), /LOCAL[\s\S]*THEIRS/u)
  })
}

test("retry after a failed comparison protects a first committed log", async () => {
  const { root } = await desk()
  const { run } = OPERATIONS["a task move"]
  const log = "from/job/log.md"
  git(root, ["rm", "-q", log])
  git(root, ["commit", "-qm", "No log"])
  let winner
  const race = racing(checked, () => {
    commitLine(root, log, "")
    winner = git(root, ["rev-parse", "HEAD"])
  })
  const fail = (cmd, args, opts) => winner && args.includes("ls-tree") && args.includes(winner) ? BOOM : race(cmd, args, opts)
  await assert.rejects(run(root, fail), REFUSED)
  await assert.rejects(run(root, spawnSync), /log\.md/u)
  assert.equal(git(root, ["rev-parse", "HEAD"]), winner)
  assert.match(committed(root, log), /THEIRS/u)
})

test("a writer cannot slip a staged edit between rollback's last index read and write", async () => {
  const { root } = await desk()
  const file = "from/job/task.md"
  const blob = git(root, ["hash-object", "-w", "--stdin"], { input: "STAGED\n" })
  const race = racing(checked, () => commitLine(root, "from/job/log.md"))
  let attempt
  const stage = ["update-index", "--cacheinfo", `100644,${blob},${file}`]
  const spawnGit = (cmd, args, opts) => {
    if (!attempt && args.includes("--index-info") && existsSync(path.join(root, file))) {
      attempt = spawnSync("git", ["-C", root, ...stage], { encoding: "utf8" })
    }
    return race(cmd, args, opts)
  }
  await assert.rejects(OPERATIONS["a task move"].run(root, spawnGit), REFUSED)
  if (attempt.status !== 0) {
    assert.match(attempt.stderr, /index\.lock/u)
    git(root, stage)
  }
  assert.equal(git(root, ["show", `:${file}`]), "STAGED")
  assert.equal(committed(root, file), card("Job").trim())
  assert.equal(readFileSync(path.join(root, file), "utf8"), card("Job"))
})

test("a retry whose saved comparison is unreadable never publishes the stale checkout", async () => {
  const { root } = await desk()
  const { run } = OPERATIONS["a task move"]
  const log = "from/job/log.md"
  await assert.rejects(run(root, racing(checked, () => commitLine(root, log))), REFUSED)
  const winner = git(root, ["rev-parse", "HEAD"])
  for (const fail of [
    (args) => args.some((arg) => arg.startsWith("refs/worktree/desk-move-from/")),
    (args) => args.includes("cat-file") && args.includes("blob"),
    (args) => args.includes("ls-tree") && args.includes(winner),
  ]) {
    const spawnGit = (cmd, args, opts) => fail(args) ? BOOM : spawnSync(cmd, args, opts)
    await assert.rejects(run(root, spawnGit, { allow_dirty: true }), /Git call failed.*Nothing was moved/u)
    assert.equal(git(root, ["rev-parse", "HEAD"]), winner)
    assert.match(committed(root, log), /THEIRS/u)
  }
  git(root, ["restore", "--staged", "--worktree", "--source=HEAD", "--", log])
  const refuseClear = (cmd, args, opts) => args.includes("update-ref") && args.includes("-d") ? BOOM : spawnSync(cmd, args, opts)
  await assert.rejects(run(root, refuseClear), REFUSED)
  assert.equal(git(root, ["status", "--porcelain"]), "")
  assert.equal((await run(root, spawnSync)).commit, undefined)
  assert.match(committed(root, "to/moved/log.md"), /THEIRS/u)
})

test("a move names the new folder when Git refuses its retry record", async () => {
  const { root } = await desk()
  const race = racing(checked, () => commitLine(root, "from/job/log.md"))
  const spawnGit = (cmd, args, opts) => args.includes("update-ref") && args.some((arg) => arg.startsWith("refs/worktree/desk-move-from/")) ? BOOM : race(cmd, args, opts)
  await assert.rejects(OPERATIONS["a task move"].run(root, spawnGit), /to\/moved.*Git refused to record/u)
  assert.ok(existsSync(path.join(root, "to/moved/task.md")))
  assert.match(committed(root, "from/job/log.md"), /THEIRS/u)
})

test("an edit to the very file allow_dirty is staging leaves both versions uncommitted", async () => {
  const { root } = await desk()
  const note = "from/job/notes/deep/a.md"
  appendFileSync(path.join(root, note), "EARLIER\n")
  await assert.rejects(OPERATIONS["a task move"].run(root, racing(checked, () => appendFileSync(path.join(root, note), DRAFT)), { allow_dirty: true }), REFUSED)
  assert.equal(readFileSync(path.join(root, note), "utf8"), `Notes\nEARLIER\n${DRAFT}`)
  assert.equal(git(root, ["show", `:${note}`]), "Notes")
  assert.equal(committed(root, note), "Notes")
})

test("rollback keeps an earlier unstaged deletion unstaged", async () => {
  const { root } = await desk()
  const note = "from/job/notes/deep/a.md"
  rmSync(path.join(root, note))
  await assert.rejects(OPERATIONS["a task move"].run(root, racing(checked, () => commitLine(root, "from/job/log.md")), { allow_dirty: true }), REFUSED)
  assert.equal(git(root, ["show", `:${note}`]), "Notes")
  assert.equal(existsSync(path.join(root, note)), false)
})

test("a writer that already recreated the original path keeps it and the move stays visible", async () => {
  const { root } = await desk()
  const race = racing(checked, () => {
    mkdirSync(path.join(root, "from/job"))
    writeFileSync(path.join(root, "from/job/new.md"), "New\n")
    appendFileSync(path.join(root, "to/moved/task.md"), DRAFT)
  }, { after: true })
  await assert.rejects(OPERATIONS["a task move"].run(root, race), /to\/moved.*Nothing was committed/u)
  assert.equal(readFileSync(path.join(root, "from/job/new.md"), "utf8"), "New\n")
  assert.match(readFileSync(path.join(root, "to/moved/task.md"), "utf8"), /DRAFT/u)
})

test("a citation removed after the final check stays deleted", async () => {
  const { root } = await desk()
  const record = "_shared/record.json"
  const race = racing((args) => args.includes("--cached") && args.some((arg) => arg.endsWith(record)), () => rmSync(path.join(root, record)), { after: true })
  const result = await OPERATIONS["a task move"].run(root, race)
  assert.equal(result.citations_not_repointed[0].file, record)
  assert.equal(existsSync(path.join(root, record)), false)
  assert.match(committed(root, record), /from\/job/u)
})

test("a competing index lock survives a refused staging", async () => {
  const { root } = await desk()
  const lock = path.join(root, ".git/index.lock")
  const race = racing(written, () => writeFileSync(lock, "Another Git\n"), { after: true })
  await assert.rejects(OPERATIONS["a task move"].run(root, race), /Git refused the index update/u)
  assert.equal(readFileSync(lock, "utf8"), "Another Git\n")
  assert.equal(committed(root, "from/job/log.md"), LOG.trim())
})

test("the move commits nothing when its final index read fails", async () => {
  const { root } = await desk()
  const head = git(root, ["rev-parse", "HEAD"])
  const spawnGit = (cmd, args, opts) => args.includes("ls-files") && args.includes("-s") &&
    args.some((arg) => arg.endsWith("to/moved")) && existsSync(path.join(root, "to/moved")) ? BOOM : spawnSync(cmd, args, opts)
  const result = await OPERATIONS["a task move"].run(root, spawnGit)
  assert.match(result.commit.reason, /git ls-files/u)
  assert.equal(git(root, ["rev-parse", "HEAD"]), head)
})

test("an unrelated local commit in a worktree never goes with the move", async () => {
  const { worktree, origin } = await worktreeDesk()
  const result = await OPERATIONS["a task move"].run(worktree, racing(checked, () => commitLine(worktree, "from/keeper/task.md")))
  assert.equal(result.commit, undefined)
  assert.match(committed(worktree, "from/keeper/task.md"), /THEIRS/u)
  assert.doesNotMatch(git(origin, ["show", "main:from/keeper/task.md"]), /THEIRS/u)
  assert.equal(git(origin, ["show", "main:to/moved/log.md"]), LOG.trim())
})

test("a failed retry record cleanup never replaces a newer record when rollback is unsafe", async () => {
  const { root } = await desk()
  const { run } = OPERATIONS["a task move"]
  const log = "from/job/log.md"
  await assert.rejects(run(root, racing(checked, () => commitLine(root, log))), REFUSED)
  git(root, ["restore", "--source=HEAD", "--staged", "--worktree", "--", log])
  const newer = git(root, ["hash-object", "-w", "--stdin"], { input: "another writer's comparison" })
  let ref
  const race = racing((args) => args.includes("update-ref") && args.includes("-d"), () => {
    ref = git(root, ["for-each-ref", "--format=%(refname)", "refs/worktree/desk-move-from"])
    git(root, ["update-ref", ref, newer])
    appendFileSync(path.join(root, "to/moved/task.md"), DRAFT)
  })
  const result = await run(root, race)
  assert.match(result.commit.reason, /comparison point/u)
  assert.equal(git(root, ["rev-parse", ref]), newer)
  assert.match(readFileSync(path.join(root, "to/moved/task.md"), "utf8"), /DRAFT/u)
  assert.match(committed(root, log), /THEIRS/u)
})

test("rollback notices when somebody moved the folder on again after Git put it back", async () => {
  const { root } = await desk()
  const race = racing(checked, () => appendFileSync(path.join(root, "from/job/task.md"), DRAFT))
  const spawnGit = (cmd, args, opts) => {
    const result = race(cmd, args, opts)
    if (args[2] === "mv" && args.at(-1) === "from/job") git(root, ["mv", "from/job", "to/moved"])
    return result
  }
  await assert.rejects(OPERATIONS["a task move"].run(root, spawnGit), /to\/moved.*Nothing was committed/u)
  assert.match(readFileSync(path.join(root, "to/moved/task.md"), "utf8"), /DRAFT/u)
  assert.equal(git(root, ["ls-files", "to/moved/task.md"]), "to/moved/task.md")
})

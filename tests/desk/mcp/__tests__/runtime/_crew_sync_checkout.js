import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import fs, { readFileSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { join } from "node:path"
import { mine, shared, other, pushCli, git, write, save, crew, mixedSquash, publishedCrew } from "./_crew_sync_fixtures.js"
import { callTool } from "../../../../../plugins/desk/mcp/src/server.js"
import { catchUpBehind, deliver } from "../../../../../plugins/desk/mcp/src/runtime/deliver.js"
import { syncWorkspace } from "../../../../../plugins/desk/mcp/src/runtime/session-sync.js"
import { readSyncStatus, runPushWorker, updateSyncStatus } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { readGitTimestampContextAsync } from "../../../../../plugins/desk/mcp/src/desk/freshness.js"

export function tests(test) {
test("a default recall and search report Crew lag and distinguish the fetched answer from the checkout (#3229, #4812)", async () => {
  const { root, env, read } = await crew()
  const history = await readGitTimestampContextAsync(root, [shared], { person: "red" })
  assert.deepEqual([...history.commitTimes.keys()].sort(), ["_meta/desks.md", shared, mine])
  const current = await callTool({ deskRoot: root, env, person: "red", name: "desk_search", input: { query: "Cobalt", desks: "current" } })
  assert.deepEqual(JSON.parse(current.content[0].text).desk_freshness, [{ desk: "team", behind: 2 }])
  for (const [name, input] of [["desk_recall", { topic: "Cobalt" }], ["desk_search", { query: "Cobalt" }], ["desk_search", { newest: true }], ["desk_search", { path: shared }], ["desk_search", { query: "absent" }]]) {
    const page = await read(name, input)
    if (input.path) {
      assert.equal(page.content, "Cobalt: waiting")
      assert.equal(page.fetched.content, "Cobalt: ready")
      assert.ok(page.hash)
    } else if (input.query !== "absent") {
      assert.match(JSON.stringify(page.results), /Cobalt: ready/u)
      assert.doesNotMatch(JSON.stringify(page.results), /Cobalt: waiting/u)
    }
    assert.equal(page.desk_freshness.find(item => item.desk === "team").behind, 2)
    assert.match(page.note, /team.*2 commits behind.*fetch/u)
  }
  const outsider = await read("desk_search", { query: "Cobalt" }, "outsider")
  assert.ok(!outsider.desk_freshness?.some(item => item.desk === "team"))
  assert.equal(outsider.results.length, 0)
  const head = git(root, "rev-parse", "HEAD")
  write(root, ".git/refs/remotes/origin/main", "broken\n")
  for (const [name, key] of [["desk_search", "query"], ["desk_recall", "topic"]]) {
    const page = await read(name, { [key]: "Cobalt", desks: ["team"] })
    assert.equal(page.desk_freshness[0].behind, null)
    assert.ok(page.note.includes(head))
    assert.equal(page.results[0].source, "local")
  }
  write(root, ".git/refs/remotes/origin/main", `${"f".repeat(40)}\n`)
  const failed = await read("desk_search", { query: "Cobalt" })
  assert.equal(failed.desk_freshness[0].behind, null)
  assert.ok(failed.note.includes(head))
  assert.equal(failed.results[0].source, "local")
  write(root, ".git/refs/heads/main", `${"f".repeat(40)}\n`)
  assert.equal((await read("desk_recall", { topic: "Cobalt" })).desk_freshness[0].behind, null)
  git(root, "branch", "--unset-upstream")
  const unknown = await read("desk_recall", { topic: "Cobalt", desks: ["team"] })
  assert.equal(unknown.desk_freshness[0].behind, null)
  assert.match(unknown.note, /team.*unknown/u)
})

test("session sync follows a squash and later teammate edits; the next pull fast-forwards (#3229)", async () => {
  const { root, peer, env, read } = await crew()
  const sync = () => syncWorkspace({ root, env, scheduleDelivery: () => assert.fail("do not publish the squash again") })
  assert.equal(git(root, "rev-list", "--left-right", "--count", "HEAD...origin/main"), "2\t2")
  write(root, shared, "Unfinished local edit")
  assert.equal((await syncWorkspace({ root, env, scheduleDelivery: () => {} })).state, "unresolved")
  assert.equal(readFileSync(join(root, shared), "utf8"), "Unfinished local edit")
  write(root, shared, "Cobalt: waiting")
  await sync()
  assert.equal(git(root, "rev-parse", "HEAD"), git(peer, "rev-parse", "HEAD"))
  assert.equal(git(root, "status", "--porcelain"), "")
  for (const [name, input] of [["desk_recall", { topic: "Cobalt" }], ["desk_search", { query: "Cobalt" }]]) {
    const page = await read(name, input)
    assert.equal(page.desk_freshness.find(item => item.desk === "team").behind, 0)
    assert.match(page.results[0].snippet, /Cobalt: ready/u)
  }
  save(peer, shared, "Cobalt: shipped")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  const missing = await callTool({ deskRoot: root, env, person: "red", name: "desk_search", input: { path: "_shared/missing.md" } })
  assert.ok(missing.isError)
  assert.match(missing.content[0].text, /1 commit behind/u)
  await sync()
  assert.equal(readFileSync(join(root, shared), "utf8"), "Cobalt: shipped")
  const current = await callTool({ deskRoot: root, env, person: "red", name: "desk_search", input: { path: "_shared/missing.md" } })
  assert.ok(current.isError)
  assert.doesNotMatch(current.content[0].text, /behind|unknown/u)
})

test("an overridden or unreadable Git comparison leaves the permitted file readable with unknown lag", async t => {
  const { root, read } = await crew()
  const check = async () => {
    const answer = await read("desk_search", { path: shared, desks: ["team"] })
    assert.equal(answer.content, "Cobalt: waiting")
    assert.equal(answer.desk_freshness[0].behind, null)
  }
  const saved = process.env.GIT_DIR
  process.env.GIT_DIR = join(root, ".git")
  try { await check() } finally {
    if (saved === undefined) delete process.env.GIT_DIR
    else process.env.GIT_DIR = saved
  }
  const lstat = fs.lstatSync
  const failure = t.mock.method(fs, "lstatSync", (file, options) => {
    if (file === join(root, ".git", "shallow")) throw new Error("Unreadable shallow history")
    return lstat(file, options)
  })
  syncBuiltinESMExports()
  try { await check() } finally { failure.mock.restore(); syncBuiltinESMExports() }
  write(root, ".git/shallow", `${git(root, "rev-parse", "HEAD")}\n`)
  await check()
})

test("a Crew file read while its last save is pushed, or another is made, still says how far behind it is", async t => {
  const { root, env, read } = await crew()
  await syncWorkspace({ root, env, scheduleDelivery: () => {} })
  const lstat = fs.lstatSync
  // Runs `during` when the reader looks at the Crew's refs for the second time, after the file read.
  const readDuring = async during => {
    let looks = 0
    const looking = t.mock.method(fs, "lstatSync", (file, options) => {
      if (file === join(root, ".git", "shallow") && ++looks === 2) during()
      return lstat(file, options)
    })
    syncBuiltinESMExports()
    try { return (await read("desk_search", { path: shared, desks: ["team"] })).desk_freshness[0].behind } finally { looking.mock.restore(); syncBuiltinESMExports() }
  }
  save(root, mine, "First")
  assert.equal(await readDuring(() => git(root, "push", "-q")), 0)
  assert.equal(await readDuring(() => save(root, mine, "Second")), 0)
  // Commits that landed after the read began are ones the answer may lack.
  assert.equal(await readDuring(() => { save(root, mine, "Third"); git(root, "push", "-q") }), 1)
})

test("the worker recognizes the published batch instead of replaying intermediate card drafts (#3229)", async () => {
  const { root, peer, env } = await crew()
  const before = git(peer, "rev-parse", "HEAD")
  const result = await runPushWorker({ root, env, clock: { sleep: async () => {} }, fileProblem: () => assert.fail("should not file") })
  assert.equal(result.result, "ok")
  assert.equal(git(root, "rev-parse", "HEAD"), before)
  assert.equal(git(root, "rev-parse", "origin/main"), before)
  assert.equal(readFileSync(join(root, mine), "utf8"), "Reviewed")
})

test("after a squash, search sees the published result and an unrelated draft stays untracked (#3254)", async () => {
  const { root, peer, env, read } = await crew()
  const draft = process.platform === "win32" ? "scratch/[draft].bin" : "scratch/[draft]\n.bin"
  const bytes = Buffer.from([0, 255, 13, 10, 42])
  write(root, draft, bytes)
  write(root, ".git/info/exclude", "/scratch/cache\n")
  write(root, "scratch/cache", bytes)
  save(peer, "scratch/incoming", "Published")
  git(peer, "push", "-q")
  const cli = await pushCli(root, env)
  assert.equal(cli.code, 0, cli.output)
  assert.match(cli.output, /up to date/iu)
  assert.doesNotMatch(cli.output, /scratch|draft/iu)
  assert.equal(git(root, "rev-parse", "HEAD"), git(root, "rev-parse", "origin/main"))
  assert.equal(git(root, "ls-files", "--others", "-z"), `${draft}\0scratch/cache\0`)
  assert.deepEqual(readFileSync(join(root, draft)), bytes)
  assert.deepEqual(readFileSync(join(root, "scratch/cache")), bytes)
  assert.equal(readFileSync(join(root, "scratch/incoming"), "utf8"), "Published")
  for (const [name, input] of [["desk_recall", { topic: "Cobalt" }], ["desk_search", { query: "Cobalt" }]]) {
    const page = await read(name, input)
    assert.equal(page.desk_freshness.find(item => item.desk === "team").behind, 0)
    assert.match(page.results[0].snippet, /Cobalt: ready/u)
  }
})

test("an untracked draft in the way after a squash keeps both the worker and CLI from saying up to date (#3229)", async () => {
  const { root, env, peer, read } = await crew()
  const head = git(root, "rev-parse", "HEAD")
  save(peer, "draft.md", "Published")
  git(peer, "push", "-q")
  write(root, "draft.md", "Unfinished")
  const worker = await runPushWorker({ root, env, clock: { sleep: async () => {} }, fileProblem: () => assert.fail("should not file") })
  const cli = await pushCli(root, env)
  assert.doesNotMatch(cli.output, /up to date|someone changed the same files/iu)
  assert.match(cli.output, /uncommitted changes to draft\.md/u)
  assert.match(cli.output, /behind.*local changes|behind.*uncommitted/isu)
  assert.equal(cli.code, 1)
  assert.equal(worker.result, "behind")
  assert.equal(worker.reason, "local_changes")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(git(root, "status", "--porcelain"), "?? draft.md")
  assert.equal(readFileSync(join(root, "draft.md"), "utf8"), "Unfinished")
  const page = await read("desk_search", { query: "Cobalt" })
  assert.equal(page.desk_freshness.find(item => item.desk === "team").behind, 3)
  assert.match(page.results[0].snippet, /Cobalt: ready/u)
  updateSyncStatus(root, env, { blocked: true, reason: "auth_failed", unpushed: null })
  const held = await runPushWorker({ root, env, clock: { sleep: async () => {} }, fileProblem: () => assert.fail("should not file") })
  assert.equal(held.result, "blocked")
  assert.equal(held.reason, "auth_failed")
  assert.equal(held.unpushed, null)
})

for (const [draft, incoming, text = "Same bytes"] of [
  ["draft", "draft", "Unfinished"],
  ["draft", "draft"],
  ["draft", "draft/file"],
  ["draft/file", "draft"],
]) test(`following a squash preserves an ignored ${draft} (${text}) in the way of ${incoming} (#3254, #4284)`, async () => {
  const { root, env, peer } = await crew()
  const head = git(root, "rev-parse", "HEAD")
  write(root, ".git/info/exclude", "/draft\n")
  write(root, draft, text)
  save(peer, incoming, "Same bytes")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  const result = catchUpBehind({ root, env })
  // Only a file that already is the incoming one lets the checkout move.
  if (draft === incoming && text === "Same bytes") {
    assert.equal(result.state, "caught_up", JSON.stringify(result))
    assert.equal(git(root, "rev-parse", "HEAD"), git(peer, "rev-parse", "HEAD"))
  } else {
    assert.deepEqual(result, { state: "behind", reason: "local_changes", paths: [draft] })
    assert.equal(git(root, "rev-parse", "HEAD"), head)
  }
  assert.equal(git(root, "status", "--porcelain"), "")
  assert.equal(readFileSync(join(root, draft), "utf8"), text)
})

test("a named pipe in the way of a squash stays a pipe and blocks earlier additions (#3254)", async t => {
  if (process.platform === "win32") return t.skip("mkfifo requires POSIX")
  const { root, env, peer } = await crew()
  const head = git(root, "rev-parse", "HEAD")
  save(peer, "first", "First")
  save(peer, "pipe", "Published")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  execFileSync("mkfifo", [join(root, "pipe")])
  assert.deepEqual(catchUpBehind({ root, env }), { state: "behind", reason: "local_changes", paths: ["pipe"] })
  assert.ok(fs.lstatSync(join(root, "pipe")).isFIFO())
  assert.equal(fs.existsSync(join(root, "first")), false)
  assert.equal(git(root, "rev-parse", "HEAD"), head)
})

for (const scenario of ["late", "late parent", "nested Crew", "case alias", "Unicode alias"]) test(`an ignored draft survives checkout: ${scenario} (#3254)`, async () => {
  const { root, env, peer } = await crew()
  const head = git(root, "rev-parse", "HEAD")
  const draft = scenario === "Unicode alias" ? "ß" : "draft"
  const late = scenario.startsWith("late")
  const incoming = { "Unicode alias": "ẞ", "case alias": "DRAFT", "late parent": "draft/file" }[scenario] ?? draft
  const desk = scenario === "nested Crew" ? join(root, "_shared") : root
  if (desk !== root) write(desk, "_meta/crew.json", "{}")
  write(root, ".git/info/exclude", `/${draft}\n/${incoming}\n`)
  if (!late) write(root, draft, "Unfinished")
  const distinct = !late && incoming !== draft && !fs.existsSync(join(root, incoming))
  if (scenario === "case alias") git(root, "config", "core.ignoreCase", "false")
  save(peer, incoming, "Published")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  const spawnGit = (cmd, args, opts) => {
    const read = spawnSync(cmd, args, opts)
    if (late && args.includes("read-tree") && args.includes("-u")) writeFileSync(join(root, draft), "Unfinished", { flag: "wx" })
    return read
  }
  const result = catchUpBehind({ root: desk, env, spawnGit })
  assert.equal(readFileSync(join(root, draft), "utf8"), "Unfinished", JSON.stringify(result))
  if (distinct) {
    assert.equal(result.state, "caught_up")
    assert.equal(readFileSync(join(root, incoming), "utf8"), "Published")
  } else {
    assert.deepEqual(result, { state: "behind", reason: "local_changes", paths: late ? [] : [draft] })
    assert.equal(git(root, "rev-parse", "HEAD"), head)
  }
  assert.equal(git(root, "status", "--porcelain", "--untracked-files=no"), "")
})

test("a squash cannot guess the shared index or assume it is complete (#3254)", async () => {
  const { root, env } = await crew()
  const head = git(root, "rev-parse", "HEAD")
  for (const read of [{ status: 0, stdout: "truncated" }, { status: 0, stdout: "/bad\uFFFD\0path\n" }, { status: null, error: { code: "ENOBUFS" } }]) {
    const spawnGit = (cmd, args, opts) => args.includes("--absolute-git-dir") ? read : spawnSync(cmd, args, opts)
    assert.equal(catchUpBehind({ root, env, spawnGit }).reason, "publication_unverified")
  }
  git(root, "config", "core.sparseCheckout", "true")
  assert.equal(catchUpBehind({ root, env }).reason, "publication_unverified")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(git(root, "status", "--porcelain"), "")
})

test("a lost addition record or another writer's index lock stops the update before any writes (#3254)", async () => {
  const { root, peer, env } = await crew()
  const head = git(root, "rev-parse", "HEAD")
  save(peer, "first", "New file")
  save(peer, "second", "Different bytes")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  for (const failure of ["incomplete", "invalid", "overflow", "outside checkout", "malformed entry", "short object id"]) {
    const spawnGit = (cmd, args, opts) => {
      const read = spawnSync(cmd, args, opts)
      if (!args.includes("--raw") || !args.includes("diff-index")) return read
      if (failure === "overflow") return { ...read, error: { code: "ENOBUFS" } }
      if (failure === "outside checkout") return { ...read, stdout: read.stdout.replace("first\0", "../outside\0") }
      if (failure === "malformed entry") return { ...read, stdout: read.stdout.replace(/^:[^\0]+/u, "unknown") }
      if (failure === "short object id") return { ...read, stdout: read.stdout.replace(/ [0-9a-f]+ A\0first\0/u, " abcd A\0first\0") }
      return { ...read, stdout: failure === "incomplete" ? read.stdout.split("first\0")[0] + "first\0" : read.stdout.slice(0, -1) }
    }
    assert.equal(catchUpBehind({ root, env, spawnGit }).state, "behind")
    assert.equal(fs.existsSync(join(root, "first")), false)
    assert.equal(fs.existsSync(join(env.HOME, "outside")), false)
    assert.equal(fs.existsSync(join(root, ".git/index.lock")), false)
  }
  write(root, ".git/index.lock", "Another writer")
  assert.equal(catchUpBehind({ root, env }).state, "behind")
  assert.equal(readFileSync(join(root, ".git/index.lock"), "utf8"), "Another writer")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
})

test("a failed private index build leaves the original checkout ready to retry (#3254)", async () => {
  const { root, peer, env } = await crew()
  const head = git(root, "rev-parse", "HEAD")
  const index = git(root, "write-tree")
  save(peer, "incoming", "New file")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  for (const failure of ["drop", "retained tree", "install"]) {
    const spawnGit = (cmd, args, opts) => {
      if (failure === "retained tree" && args.includes("write-tree")) return { status: 0, stdout: "truncated\n" }
      if (args.includes("--index-info") && failure === (opts.input.startsWith("0 ") ? "drop" : "install"))
        return { status: 128, stderr: "cannot write private index" }
      return spawnSync(cmd, args, opts)
    }
    assert.equal(catchUpBehind({ root, env, spawnGit }).state, "behind", failure)
    assert.equal(git(root, "rev-parse", "HEAD"), head)
    assert.equal(git(root, "write-tree"), index)
    assert.equal(git(root, "status", "--porcelain"), "")
    assert.equal(readFileSync(join(root, shared), "utf8"), "Cobalt: waiting")
  }
  assert.equal(catchUpBehind({ root, env }).state, "caught_up")
  assert.equal(readFileSync(join(root, "incoming"), "utf8"), "New file")
})

for (const late of [false, true]) test(`a branch lock ${late ? "at the branch update" : "before checkout"} allows a clean retry (#3254)`, async () => {
  const { root, peer, env } = await crew()
  const head = git(root, "rev-parse", "HEAD")
  save(peer, "incoming", "Published")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  const lock = ".git/refs/heads/main.lock"
  if (!late) write(root, lock, "Busy")
  const spawnGit = (cmd, args, opts) => {
    if (late && args.includes("update-ref")) write(root, lock, "Busy")
    return spawnSync(cmd, args, opts)
  }
  assert.equal(catchUpBehind({ root, env, spawnGit }).state, "behind")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(readFileSync(join(root, lock), "utf8"), "Busy")
  fs.renameSync(join(root, lock), join(env.HOME, "released"))
  assert.equal(git(root, "status", "--porcelain"), "")
  assert.equal(catchUpBehind({ root, env }).state, "caught_up")
  assert.equal(readFileSync(join(root, "incoming"), "utf8"), "Published")
})

for (const missing of ["hard links", "attribute source", "reverse smudge", "filter lost at update-ref"]) test(`a deletion-only squash keeps rollback possible: ${missing} (#3254)`, async t => {
  const { root, peer, env } = await crew({ seed: ["obsolete"], updateShared: false })
  const head = git(root, "rev-parse", "HEAD")
  git(peer, "update-index", "--force-remove", "--", "obsolete")
  git(peer, "commit", "-qm", "Retire obsolete")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  assert.equal(git(root, "diff", "--name-status", "HEAD", "origin/main"), "D\tobsolete")
  const late = missing === "filter lost at update-ref"
  if (missing === "reverse smudge" || late) {
    write(root, ".git/info/attributes", "obsolete filter=stop\n")
    git(root, "config", "filter.stop.required", "true")
    git(root, "config", "filter.stop.clean", "cat")
    git(root, "config", "filter.stop.smudge", late ? "cat" : "false")
  }
  const lock = join(root, ".git/refs/heads/main.lock")
  let moved = false
  const spawnGit = (cmd, args, opts) => {
    if (missing === "attribute source" && args.some(arg => arg.startsWith("--attr-source="))) return { status: 129, stderr: "unsupported" }
    if (args.includes("read-tree") && args.includes("-u")) moved = true
    if (args.includes("update-ref")) {
      if (late) git(root, "config", "filter.stop.smudge", "false")
      writeFileSync(lock, "Busy", { flag: "wx" })
    }
    return spawnSync(cmd, args, opts)
  }
  const refused = missing === "hard links" && t.mock.method(fs, "linkSync", () => { throw new Error("unsupported") })
  syncBuiltinESMExports()
  let result
  try { result = catchUpBehind({ root, env, spawnGit }) } finally {
    if (refused) refused.mock.restore()
    syncBuiltinESMExports()
  }
  assert.equal(result.state, "behind")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(git(root, "status", "--porcelain"), "")
  assert.equal(readFileSync(join(root, "obsolete"), "utf8"), "Original obsolete")
  assert.equal(moved, late)
  if (late) fs.renameSync(lock, join(env.HOME, "released"))
  if (missing === "reverse smudge" || late) git(root, "config", "filter.stop.smudge", "cat")
  assert.equal(catchUpBehind({ root, env }).state, "caught_up")
  assert.equal(fs.existsSync(join(root, "obsolete")), false)
})

for (const tracked of [true, false]) test(`a ${tracked ? "tracked" : "local"} link stays separate from its targets during a squash (#3254)`, async t => {
  if (process.platform === "win32") return t.skip("creating file symlinks requires Windows privileges")
  const { root, peer, env } = await crew({ seedLink: tracked, updateShared: false })
  write(env.HOME, "before", "Original target")
  write(env.HOME, "after", "New target")
  if (tracked) fs.renameSync(join(peer, "pointer"), join(env.HOME, "old-peer-link"))
  else fs.symlinkSync("../before", join(root, "pointer"))
  fs.symlinkSync("../after", join(peer, "pointer"))
  git(peer, "add", "--", "pointer")
  git(peer, "commit", "-qm", "Point to after")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  const lock = join(root, ".git/refs/heads/main.lock")
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("update-ref")) writeFileSync(lock, "Busy", { flag: "wx" })
    return spawnSync(cmd, args, opts)
  }
  assert.equal(catchUpBehind({ root, env, spawnGit }).state, "behind")
  assert.equal(fs.readlinkSync(join(root, "pointer")), "../before")
  assert.equal(fs.existsSync(lock), tracked)
  if (tracked) fs.renameSync(lock, join(env.HOME, "released"))
  else fs.renameSync(join(root, "pointer"), join(env.HOME, "saved-link"))
  assert.equal(catchUpBehind({ root, env }).state, "caught_up")
  assert.equal(fs.readlinkSync(join(root, "pointer")), "../after")
  assert.equal(readFileSync(join(env.HOME, "before"), "utf8"), "Original target")
  assert.equal(readFileSync(join(env.HOME, "after"), "utf8"), "New target")
  assert.equal(git(root, "status", "--porcelain"), "")
})

test("rollback after a refused branch update leaves a replaced addition alone, even with identical bytes", async () => {
  const { root, peer, env } = await crew()
  const head = git(root, "rev-parse", "HEAD")
  save(peer, "incoming", "Published")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("update-ref")) {
      fs.renameSync(join(root, "incoming"), join(env.HOME, "first-copy"))
      write(root, "incoming", "Published")
      return { status: 1, stderr: "branch busy" }
    }
    return spawnSync(cmd, args, opts)
  }
  assert.equal(catchUpBehind({ root, env, spawnGit }).state, "behind")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(readFileSync(join(root, "incoming"), "utf8"), "Published")
})

test("#4284: undoing a refused update keeps an ignored file that already held the incoming bytes", async () => {
  const { root, peer, env } = await crew()
  const head = git(root, "rev-parse", "HEAD")
  save(peer, "added", "Added")
  save(peer, "kept", "Published")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  write(root, ".git/info/exclude", "/kept\n")
  write(root, "kept", "Published")
  const spawnGit = (cmd, args, opts) => args.includes("update-ref") ? { status: 1, stderr: "branch busy" } : spawnSync(cmd, args, opts)
  assert.equal(catchUpBehind({ root, env, spawnGit }).state, "behind")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(git(root, "status", "--porcelain"), "")
  assert.equal(fs.existsSync(join(root, "added")), false, "the update's own file is taken back")
  assert.equal(readFileSync(join(root, "kept"), "utf8"), "Published")
})

test("#4284: an ignored file with the line endings Git would write doesn't hold a Crew checkout back", async () => {
  const { root, peer, env } = await crew()
  save(peer, ".gitattributes", "*.txt text eol=crlf\n")
  save(peer, "note.txt", "Published\n")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  write(root, ".git/info/exclude", "/note.txt\n")
  write(root, "note.txt", "Mine\r\n")
  assert.deepEqual(catchUpBehind({ root, env }).paths, ["note.txt"])
  assert.equal(readFileSync(join(root, "note.txt"), "utf8"), "Mine\r\n")
  write(root, "note.txt", "Published\r\n")
  const spawnGit = (cmd, args, opts) => args.includes("update-ref") ? { status: 1, stderr: "branch busy" } : spawnSync(cmd, args, opts)
  assert.equal(catchUpBehind({ root, env, spawnGit }).state, "behind")
  assert.equal(readFileSync(join(root, "note.txt"), "utf8"), "Published\r\n", "undoing the update leaves it")
  assert.equal(catchUpBehind({ root, env }).state, "caught_up")
  assert.equal(readFileSync(join(root, "note.txt"), "utf8"), "Published\r\n")
  assert.equal(git(root, "status", "--porcelain"), "")
})

test("#4284: an ignored script holds a Crew checkout back only where Git records permissions", { skip: process.platform === "win32" }, async () => {
  const { root, peer, env } = await crew()
  save(peer, "run.sh", "Published")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  write(root, ".git/info/exclude", "/run.sh\n")
  write(root, "run.sh", "Published")
  fs.chmodSync(join(root, "run.sh"), 0o755)
  assert.deepEqual(catchUpBehind({ root, env }).paths, ["run.sh"])
  git(root, "config", "core.fileMode", "false")
  assert.equal(catchUpBehind({ root, env }).state, "caught_up")
  assert.equal(fs.statSync(join(root, "run.sh")).mode & 0o777, 0o755)
  assert.equal(git(root, "status", "--porcelain"), "")
})

test("#4284: ignored links and an empty folder in a Crew checkout's way are kept or named", { skip: process.platform === "win32" }, async () => {
  const { root, peer, env } = await crew()
  fs.symlinkSync("target", join(peer, "same"))
  git(peer, "add", "same")
  git(peer, "commit", "-qm", "Save link", "--", "same")
  for (const name of ["folder", "file"]) save(peer, name, "Published")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  write(root, ".git/info/exclude", "/same\n/file\n")
  fs.symlinkSync("target", join(root, "same"))
  fs.symlinkSync("elsewhere", join(root, "file"))
  fs.mkdirSync(join(root, "folder"))
  assert.deepEqual(catchUpBehind({ root, env }).paths, ["file", "folder"])
  assert.equal(fs.readlinkSync(join(root, "file")), "elsewhere")
  fs.unlinkSync(join(root, "file"))
  fs.rmdirSync(join(root, "folder"))
  assert.equal(catchUpBehind({ root, env }).state, "caught_up")
  assert.equal(fs.readlinkSync(join(root, "same")), "target")
  assert.equal(git(root, "status", "--porcelain"), "")
})

test("#4284: any one Git call failing while a Crew update is undone leaves an ignored file as it was", async () => {
  const { root, peer, env } = await crew()
  save(peer, ".gitattributes", "*.txt text eol=crlf\n")
  save(peer, "note.txt", "Published\n")
  save(peer, "folder", "Published")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  write(root, ".git/info/exclude", "/note.txt\n/folder/\n")
  write(root, "note.txt", "Published\r\n")
  const head = git(root, "rev-parse", "HEAD")
  for (const inWay of [false, true]) {
    if (inWay) write(root, "folder/own", "Mine")
    let calls = Infinity
    // Windows starts processes slowly, so it tries every sixth call.
    for (let failing = 0; failing <= calls; failing += process.platform === "win32" ? 6 : 1) {
      let call = 0
      let failed = ""
      const result = catchUpBehind({ root, env, spawnGit: (cmd, args, opts) => {
        if (args.includes("update-ref")) return { status: 1, stderr: "branch busy" }
        call += 1
        if (call !== failing) return spawnSync(cmd, args, opts)
        failed = args.slice(2).join(" ")
        return { status: 128, signal: null, stdout: "", stderr: "fatal: this call failed" }
      } })
      if (failing === 0) calls = call
      const at = `call ${failing}: ${failed} -> ${JSON.stringify(result)}`
      assert.equal(readFileSync(join(root, "note.txt"), "utf8"), "Published\r\n", at)
      if (inWay) assert.equal(readFileSync(join(root, "folder/own"), "utf8"), "Mine", at)
      assert.equal(git(root, "rev-parse", "HEAD"), head, at)
      // An undo that failed leaves what the update wrote, so start again from the same place.
      git(root, "read-tree", head)
      for (const name of [".gitattributes", ...(inWay ? [] : ["folder"])]) fs.rmSync(join(root, name), { force: true })
      git(root, "checkout", "-q", "--", ".")
    }
    assert.ok(calls > 10)
  }
})

test("rollback cannot discard a staged card and a later edit on the same card (#3254)", async () => {
  const { root, env } = await crew()
  const head = git(root, "rev-parse", "HEAD")
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("update-ref")) {
      write(root, mine, "Staged by another writer")
      git(root, "add", "--", mine)
      write(root, mine, "Still editing")
      return { status: 1, stderr: "branch busy" }
    }
    return spawnSync(cmd, args, opts)
  }
  assert.equal(catchUpBehind({ root, env, spawnGit }).reason, "moved")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(git(root, "show", `:${mine}`), "Staged by another writer")
  assert.equal(readFileSync(join(root, mine), "utf8"), "Still editing")
  assert.equal(fs.existsSync(join(root, ".git/index.lock")), false)
})

for (const to of [`${shared}/today`, "_shared", "_SHARED", "_shared/RESULTS.md"]) test(`a clean tracked move from ${shared} to ${to} follows a squash (#3254)`, async () => {
  const { root, peer, env } = await crew()
  const blob = git(peer, "rev-parse", `HEAD:${shared}`)
  git(peer, "update-index", "--force-remove", "--", shared)
  git(peer, "update-index", "--add", "--cacheinfo", "100644", blob, to)
  git(peer, "commit", "-qm", "Move the result")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  assert.equal(catchUpBehind({ root, env }).state, "caught_up")
  assert.equal(readFileSync(join(root, to), "utf8"), "Cobalt: ready")
  assert.equal(git(root, "write-tree"), git(peer, "rev-parse", "HEAD^{tree}"))
  assert.equal(git(root, "status", "--porcelain"), "")
})

for (const step of ["update-ref", "displacement", "private refusal", "checkout-index", "required smudge"]) test(`mixed tracked moves recover from a lock or refusal at ${step} (#3254)`, async () => {
  const moves = [["flat", "flat/child"], ["folder/child", "folder"], ["label", "LABEL"]]
  const { root, peer, env } = await crew({ seed: ["obsolete", ...moves.map(([from]) => from)] })
  const head = git(root, "rev-parse", "HEAD")
  git(peer, "update-index", "--force-remove", "--", "obsolete")
  for (const [from, to] of moves) {
    const blob = git(peer, "rev-parse", `HEAD:${from}`)
    git(peer, "update-index", "--force-remove", "--", from)
    git(peer, "update-index", "--add", "--cacheinfo", "100644", blob, to)
  }
  git(peer, "commit", "-qm", "Reshape files")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  if (step === "required smudge") {
    write(root, ".git/info/attributes", "folder filter=stop\n")
    git(root, "config", "filter.stop.required", "true")
    git(root, "config", "filter.stop.clean", "cat")
    git(root, "config", "filter.stop.smudge", "false")
  }
  const lock = step === "update-ref" ? ".git/refs/heads/main.lock" : ".git/index.lock.lock"
  let injected = false
  const spawnGit = (cmd, args, opts) => {
    const atStep = step === "update-ref" ? args.includes(step)
      : ["checkout-index", "required smudge"].includes(step) ? args.includes("checkout-index")
      : args.includes("read-tree") && args.includes("-u")
    if (!injected && atStep) {
      injected = true
      if (step === "required smudge") return spawnSync(cmd, args, opts)
      if (step === "private refusal" || step === "checkout-index") return { status: 1, stderr: "index busy" }
      writeFileSync(join(root, lock), "Busy", { flag: "wx" })
    }
    return spawnSync(cmd, args, opts)
  }
  const first = catchUpBehind({ root, env, spawnGit })
  assert.ok(injected)
  if (step === "required smudge") git(root, "config", "filter.stop.smudge", "cat")
  if (!["private refusal", "checkout-index", "required smudge"].includes(step)) {
    assert.equal(readFileSync(join(root, lock), "utf8"), "Busy")
    fs.renameSync(join(root, lock), join(env.HOME, "released"))
  }
  assert.equal(git(root, "status", "--porcelain"), "")
  assert.equal(first.state, "behind")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(readFileSync(join(root, shared), "utf8"), "Cobalt: waiting")
  assert.equal(readFileSync(join(root, "obsolete"), "utf8"), "Original obsolete")
  for (const [from] of moves) assert.equal(readFileSync(join(root, from), "utf8"), `Original ${from}`)
  assert.equal(catchUpBehind({ root, env }).state, "caught_up")
  assert.equal(git(root, "rev-parse", "HEAD"), git(peer, "rev-parse", "HEAD"))
  for (const [from, to] of moves) assert.equal(readFileSync(join(root, to), "utf8"), `Original ${from}`)
  assert.equal(git(root, "status", "--porcelain"), "")
})

// A Git that is killed outright leaves the lock it took on the index it was using.
const killGit = (root, step, seen) => (cmd, args, opts) => {
  const result = spawnSync(cmd, args, opts)
  if (seen.killed || !args.includes(step) || !opts.env.GIT_INDEX_FILE?.endsWith("index.lock")) return result
  seen.killed = true
  writeFileSync(join(root, ".git/index.lock.lock"), "")
  return { ...result, status: null, signal: "SIGKILL" }
}

test("a Crew update goes through after an earlier one's Git was killed (#4117)", async () => {
  const { root, peer, env } = await crew()
  const head = git(root, "rev-parse", "HEAD"), seen = {}
  assert.equal(catchUpBehind({ root, env, spawnGit: killGit(root, "read-tree", seen) }).state, "behind")
  assert.ok(seen.killed)
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(readFileSync(join(root, shared), "utf8"), "Cobalt: waiting")
  assert.equal(git(root, "status", "--porcelain"), "")
  assert.equal(catchUpBehind({ root, env }).state, "caught_up")
  assert.equal(git(root, "rev-parse", "HEAD"), git(peer, "rev-parse", "HEAD"))
  assert.equal(git(root, "status", "--porcelain"), "")
})

test("explicit Crew recovery goes through after an earlier one's Git was killed (#4117)", async () => {
  const { root, env, head, target, recover } = await mixedSquash()
  const seen = {}
  assert.equal((await pushCli(root, env, { recover, spawnGit: killGit(root, "update-index", seen) })).code, 1)
  assert.ok(seen.killed)
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  const again = await pushCli(root, env, { recover })
  assert.equal(again.code, 0, again.output)
  assert.equal(git(root, "rev-parse", "HEAD"), target)
  assert.equal(git(root, "status", "--porcelain"), "")
})

test("a leftover Crew lock stays while another writer holds the index (#4117)", async () => {
  const { root, env } = await crew()
  for (const name of ["index.lock", "index.lock.lock"]) write(root, `.git/${name}`, "Another writer")
  assert.equal(catchUpBehind({ root, env }).state, "behind")
  for (const name of ["index.lock", "index.lock.lock"]) assert.equal(readFileSync(join(root, `.git/${name}`), "utf8"), "Another writer")
})

for (const conversion of ["required filter", "existing file filter", "clean filter", "CRLF"]) test(`a new file uses the target's changed attributes: ${conversion} (#3254)`, async () => {
  const { root, peer, env } = await crew({ seed: [".gitattributes", "old.bin"] })
  const head = git(root, "rev-parse", "HEAD")
  const filter = conversion !== "CRLF"
  write(peer, ".gitattributes", filter ? "*.bin filter=stop\n" : "*.bin text eol=crlf\n")
  write(peer, "fresh.bin", filter ? "Fresh\n" : "Fresh\r\n")
  write(peer, "old.bin", filter ? "Updated\n" : "Updated\r\n")
  git(peer, "add", "--", ".gitattributes", "fresh.bin", "old.bin")
  git(peer, "commit", "-qm", "Update attributes and add file")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  if (filter) {
    git(root, "config", "filter.stop.required", "true")
    git(root, "config", "filter.stop.clean", conversion === "clean filter" ? "false" : "cat")
    git(root, "config", "filter.stop.smudge", conversion === "clean filter" ? "cat" : conversion === "required filter" ? "false" : "test %f != old.bin && cat")
    assert.equal(catchUpBehind({ root, env }).state, "behind")
    git(root, "config", "filter.stop.clean", "cat")
    assert.equal(git(root, "rev-parse", "HEAD"), head)
    assert.equal(git(root, "status", "--porcelain"), "")
    assert.equal(readFileSync(join(root, ".gitattributes"), "utf8"), "# Original\n")
    assert.equal(readFileSync(join(root, "old.bin"), "utf8"), "Original old.bin")
    git(root, "config", "filter.stop.smudge", "cat")
  }
  assert.equal(catchUpBehind({ root, env }).state, "caught_up")
  assert.equal(readFileSync(join(root, "fresh.bin"), "utf8"), filter ? "Fresh\n" : "Fresh\r\n")
  assert.equal(readFileSync(join(root, "old.bin"), "utf8"), filter ? "Updated\n" : "Updated\r\n")
  assert.equal(git(root, "status", "--porcelain"), "")
})

test("a link blocking a later addition stops the first write and permits retry (#3254)", async () => {
  const { root, peer, env } = await crew()
  save(peer, "aa", "First")
  save(peer, "zz/late", "Last")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  fs.symlinkSync(peer, join(root, "zz"), process.platform === "win32" ? "junction" : "dir")
  assert.equal(catchUpBehind({ root, env }).reason, "local_changes")
  assert.equal(fs.existsSync(join(root, "aa")), false)
  assert.equal(fs.existsSync(join(peer, "late")), false)
  fs.renameSync(join(root, "zz"), join(env.HOME, "saved-link"))
  assert.equal(catchUpBehind({ root, env }).state, "caught_up")
  assert.equal(readFileSync(join(root, "zz/late"), "utf8"), "Last")
})

for (const ignored of [false, true]) test(`a tracked folder with an ${ignored ? "ignored" : "untracked"} draft cannot be replaced through a case alias (#3254)`, async () => {
  const { root, peer, env } = await crew()
  const to = fs.existsSync(join(root, "_SHARED")) ? "_SHARED" : "_shared"
  const blob = git(peer, "rev-parse", `HEAD:${shared}`)
  git(peer, "update-index", "--force-remove", "--", shared)
  git(peer, "update-index", "--add", "--cacheinfo", "100644", blob, to)
  git(peer, "commit", "-qm", "Replace folder")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  if (ignored) write(root, ".git/info/exclude", "/_shared/draft\n")
  write(root, "_shared/draft", "Unfinished")
  assert.equal(catchUpBehind({ root, env }).state, "behind")
  assert.equal(readFileSync(join(root, shared), "utf8"), "Cobalt: waiting")
  assert.equal(readFileSync(join(root, "_shared/draft"), "utf8"), "Unfinished")
})

test("both unstaged and staged edits outside the incoming change block a squash (#3254)", async () => {
  const { root, env } = await crew()
  const head = git(root, "rev-parse", "HEAD")
  write(root, mine, "In progress")
  assert.equal(catchUpBehind({ root, env }).reason, "local_changes")
  assert.equal(readFileSync(join(root, mine), "utf8"), "In progress")
  git(root, "add", "--", mine)
  assert.equal(catchUpBehind({ root, env }).reason, "local_changes")
  assert.equal(git(root, "show", `:${mine}`), "In progress")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
})

test("a competing commit and an ignored draft survive a refused branch update (#3254)", async () => {
  const { root, env, peer } = await crew()
  git(peer, "update-index", "--force-remove", "--", shared)
  git(peer, "commit", "-qm", "Retire result")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  write(root, ".git/info/exclude", `/${shared}\n`)
  let winner
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("update-ref")) {
      winner = save(root, "other", "Another writer")
      write(root, shared, "New draft")
    }
    return spawnSync(cmd, args, opts)
  }
  assert.equal(catchUpBehind({ root, env, spawnGit }).reason, "moved")
  assert.equal(git(root, "rev-parse", "HEAD"), winner)
  assert.equal(readFileSync(join(root, shared), "utf8"), "New draft")
})

test("a refused branch update brings the files to the commit that won, even when only their times changed since (#4101)", async () => {
  const { root, env } = await crew()
  const target = git(root, "rev-parse", "@{upstream}")
  let winner
  const spawnGit = (cmd, args, opts) => {
    if (!winner && args.includes("update-ref")) {
      assert.equal(readFileSync(join(root, shared), "utf8"), git(root, "show", `${target}:${shared}`))
      winner = save(root, "other", "Another writer")
      fs.utimesSync(join(root, shared), 1e9, 1e9)
    }
    return spawnSync(cmd, args, opts)
  }
  assert.equal(catchUpBehind({ root, env, spawnGit }).reason, "moved")
  assert.equal(git(root, "rev-parse", "HEAD"), winner)
  assert.equal(readFileSync(join(root, shared), "utf8"), "Cobalt: waiting")
  assert.equal(git(root, "status", "--porcelain", "--untracked-files=no"), "")
})

for (const [action, draft, edit] of [
  ["writes beside the update", "scratch", false],
  ["takes an incoming path", "z", true],
  ["edits an installed file", null, true],
]) test(`a concurrent writer ${action} during checkout (#3254)`, async t => {
  const { root, peer, env } = await crew({ updateShared: draft !== null })
  const head = git(root, "rev-parse", "HEAD")
  const index = git(root, "write-tree")
  for (const file of ["a", "b", "z"]) write(peer, file, `Incoming ${file}`)
  git(peer, "add", "--", "a", "b", "z")
  git(peer, "commit", "-qm", "Publish three files")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  write(root, ".git/info/exclude", "/z\n/scratch\n")
  // Pause the actual install of b until the other process has written its draft.
  const link = fs.linkSync
  const barrier = t.mock.method(fs, "linkSync", (src, dest) => {
    if (dest === join(root, "b")) execFileSync(process.execPath, ["-e", `
      const fs = require("node:fs")
      if (!fs.existsSync(".git/index.lock") || fs.readFileSync("a", "utf8") !== "Incoming a") process.exit(1)
      const draft = ${JSON.stringify(draft)}
      if (draft) fs.writeFileSync(draft, "Late draft", { flag: "wx" })
      if (${edit}) fs.writeFileSync("a", "Edited after checkout started")
    `], { cwd: root })
    return link(src, dest)
  })
  syncBuiltinESMExports()
  let result
  try { result = catchUpBehind({ root, env }) } finally { barrier.mock.restore(); syncBuiltinESMExports() }
  if (draft) assert.equal(readFileSync(join(root, draft), "utf8"), "Late draft", JSON.stringify(result))
  if (draft !== "z") assert.equal(readFileSync(join(root, "z"), "utf8"), "Incoming z")
  if (edit) {
    assert.equal(result.state, "behind")
    assert.equal(git(root, "rev-parse", "HEAD"), head)
    assert.equal(git(root, "write-tree"), index)
    assert.equal(readFileSync(join(root, "a"), "utf8"), "Edited after checkout started")
    assert.equal(git(root, "ls-files", "--others", "-z"), "a\0b\0z\0")
    assert.equal(readFileSync(join(root, shared), "utf8"), "Cobalt: waiting")
  } else {
    assert.equal(result.state, "caught_up")
    assert.equal(git(root, "rev-parse", "HEAD"), git(peer, "rev-parse", "HEAD"))
  }
  assert.equal(fs.existsSync(join(root, ".git/index.lock")), false)
})

test("#4057: a Crew checkout names the Git command that never answered, and drops that once Git answers", async () => {
  const timeout = { status: null, signal: "SIGTERM", error: Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }), stdout: "", stderr: "" }
  const slow = match => (cmd, args, opts) => (match(args) ? timeout : spawnSync(cmd, args, opts))
  const { root, env } = await crew()
  for (const [match, command] of [
    [args => args.includes("merge-base"), /merge-base/u],
    [args => args.includes("status") && args.includes("--untracked-files=no"), /status --porcelain/u],
  ]) {
    const result = catchUpBehind({ root, env, spawnGit: slow(match) })
    assert.equal(result.reason, "git_timed_out")
    assert.match(result.detail, command)
    assert.equal(result.fix, undefined)
  }

  const published = await publishedCrew()
  const head = published.local(other, "A later save")
  let pushed = false
  const outcome = deliver({ root: published.root, env: published.env, spawnGit: (cmd, args, opts) => {
    if (pushed && args.includes("--is-ancestor") && args.at(-2) === head) return timeout
    if (args.includes("push")) pushed = true
    return spawnSync(cmd, args, opts)
  } })
  assert.equal(outcome.state, "delivered", outcome.error)
  assert.equal(outcome.checkout.reason, "git_timed_out", JSON.stringify(outcome))

  const later = await publishedCrew()
  later.local(other, "A later save")
  updateSyncStatus(later.root, later.env, { checkout: outcome.checkout })
  const sync = await syncWorkspace({ root: later.root, env: later.env, scheduleDelivery: () => {} })
  assert.equal(sync.state, "synced", sync.diagnostic)
  assert.equal(readSyncStatus({ root: later.root, env: later.env }).checkout, null)
})
}

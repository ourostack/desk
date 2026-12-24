import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import fs, { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { dirname, join } from "node:path"
import { test } from "node:test"
import { mkTempRoot } from "../_temp_roots.js"
import { callTool } from "../../../../../plugins/desk/mcp/src/server.js"
import { recordToolCommit } from "../../../../../plugins/desk/mcp/src/util/tool-commits.js"
import { catchUpBehind, deliver, runner } from "../../../../../plugins/desk/mcp/src/runtime/deliver.js"
import { fetchAhead, runSessionSyncCli, syncWorkspace } from "../../../../../plugins/desk/mcp/src/runtime/session-sync.js"
import { deskPushNote, finalUnpushedCheck, readSyncStatus, runPushWorker, runSyncPushCli, syncStatusPath, updateSyncStatus } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { publishedChangesMatch, publishPullRequest } from "../../../../../plugins/desk/mcp/src/runtime/pr-publication.js"
import { pinCrewReplay, publishedCrewBatch, settleSaves } from "../../../../../plugins/desk/mcp/src/runtime/unmerged-saves.js"
import { readGitTimestampContextAsync } from "../../../../../plugins/desk/mcp/src/desk/freshness.js"

const mine = "desks/red/work/plan/task.md"
const shared = "_shared/results.md"
async function statusOf(root, env) {
  const reply = await callTool({ deskRoot: root, env, person: "red", name: "desk_status", input: { detail: true } })
  assert.ok(!reply.isError, reply.content[0].text)
  return JSON.parse(reply.content[0].text).sync
}

async function pushCli(root, env, { recover, spawnGit, extra = [] } = {}) {
  let output = ""
  const stream = { write(text) { output += text } }
  const argv = ["--root", root, ...(recover === undefined ? ["--debounce-ms", "0"] : ["--recover-crew", recover])]
  const code = await runSyncPushCli({ argv: [...argv, ...extra], env, spawnGit, io: { stdout: stream, stderr: stream } })
  return { code, output }
}

function git(root, ...args) {
  return execFileSync("git", ["-C", root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], { encoding: "utf8" }).trimEnd()
}
function write(root, file, text) {
  mkdirSync(dirname(join(root, file)), { recursive: true })
  writeFileSync(join(root, file), text)
}
function save(root, file, text) {
  write(root, file, text)
  git(root, "add", "--", file)
  git(root, "commit", "-qm", "Save card", "--", file)
  return git(root, "rev-parse", "HEAD")
}

async function crew({ drafts = ["Draft", "Reviewed"], changeShared = false, seed = [], seedLink = false, updateShared = true, record = true } = {}) {
  const home = await mkTempRoot("desk-crew-sync-")
  const root = join(home, "team")
  const peer = join(home, "peer")
  const env = { ...process.env, HOME: home, DESK_IDENTITY: "example-red" }
  write(home, ".config/desk/registry-path", "~/registry.md\n")
  write(home, "registry.md", "| desk | local path | repo |\n|---|---|---|\n| studio | ~/here | example/one |\n\n| crew | local path | repo |\n|---|---|---|\n| team | ~/team | example/team |\n")
  write(home, "here/work/plan/task.md", "Local notes")
  write(root, "_meta/desks.md", "| alias | identity |\n|---|---|\n| red | example-red |\n| blue | example-blue |\n")
  write(root, "desks/blue/work/plan/task.md", "Cobalt: hidden from red")
  write(root, shared, "Cobalt: waiting")
  for (const file of seed) write(root, file, file === ".gitattributes" ? "# Original\n" : `Original ${file}`)
  if (seedLink) fs.symlinkSync("../before", join(root, "pointer"))
  git(home, "init", "-q", "--bare", "--initial-branch=main", "origin")
  git(root, "init", "-q", "--initial-branch=main")
  git(root, "add", ".")
  git(root, "commit", "-qm", "Seed")
  git(root, "remote", "add", "origin", join(home, "origin"))
  git(root, "push", "-qu", "origin", "main")
  git(home, "clone", "-q", "origin", peer)
  const onto = git(root, "rev-parse", "HEAD")
  if (changeShared) recordToolCommit(root, env, save(root, shared, "A change"))
  for (const text of drafts) {
    const id = save(root, mine, text)
    if (record) recordToolCommit(root, env, id)
  }
  git(peer, "fetch", "-q", root, "main")
  git(peer, "merge", "-q", "--squash", "FETCH_HEAD")
  git(peer, "commit", "-qm", "Update Desk cards (#1)")
  const merge = git(peer, "rev-parse", "HEAD")
  if (updateShared) save(peer, shared, "Cobalt: ready")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  const read = async (name, input, identity = env.DESK_IDENTITY) => {
    const reply = await callTool({ deskRoot: join(home, "here"), env: { ...env, DESK_IDENTITY: identity }, name, input })
    assert.ok(!reply.isError, reply.content[0].text)
    assert.doesNotMatch(reply.content[0].text, /hidden from red/u)
    return JSON.parse(reply.content[0].text)
  }
  return { root, peer, env, read, onto, merge }
}

test("a default recall and search warn about the old Crew result, even with no hits or a whole-file read (#3229)", async () => {
  const { root, env, read } = await crew()
  const history = await readGitTimestampContextAsync(root, [shared], { person: "red" })
  assert.deepEqual([...history.commitTimes.keys()].sort(), ["_meta/desks.md", shared, mine])
  const current = await callTool({ deskRoot: root, env, person: "red", name: "desk_search", input: { query: "Cobalt", desks: "current" } })
  assert.deepEqual(JSON.parse(current.content[0].text).desk_freshness, [{ desk: "team", behind: 2 }])
  for (const [name, input] of [["desk_recall", { topic: "Cobalt" }], ["desk_search", { query: "Cobalt" }], ["desk_search", { newest: true }], ["desk_search", { path: shared }], ["desk_search", { query: "absent" }]]) {
    const page = await read(name, input)
    if (input.query !== "absent") assert.match(JSON.stringify(page), /Cobalt: waiting/u)
    assert.equal(page.desk_freshness.find(item => item.desk === "team").behind, 2)
    assert.match(page.note, /team.*2 commits behind.*fetch/u)
  }
  const outsider = await read("desk_search", { query: "Cobalt" }, "outsider")
  assert.ok(!outsider.desk_freshness?.some(item => item.desk === "team"))
  assert.equal(outsider.results.length, 0)
  write(root, ".git/refs/remotes/origin/main", `${"f".repeat(40)}\n`)
  const failed = await read("desk_search", { query: "Cobalt" })
  assert.equal(failed.desk_freshness[0].behind, null)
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
  assert.doesNotMatch(cli.output, /up to date|someone changed the same files|draft\.md/iu)
  assert.match(cli.output, /behind.*local changes|behind.*uncommitted/isu)
  assert.equal(cli.code, 1)
  assert.equal(worker.result, "behind")
  assert.equal(worker.reason, "local_changes")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(git(root, "status", "--porcelain"), "?? draft.md")
  assert.equal(readFileSync(join(root, "draft.md"), "utf8"), "Unfinished")
  const page = await read("desk_search", { query: "Cobalt" })
  assert.equal(page.desk_freshness.find(item => item.desk === "team").behind, 3)
  assert.match(page.results[0].snippet, /Cobalt: waiting/u)
  updateSyncStatus(root, env, { blocked: true, reason: "auth_failed", unpushed: null })
  const held = await runPushWorker({ root, env, clock: { sleep: async () => {} }, fileProblem: () => assert.fail("should not file") })
  assert.equal(held.result, "blocked")
  assert.equal(held.reason, "auth_failed")
  assert.equal(held.unpushed, null)
})

for (const [draft, incoming] of [
  ["draft", "draft"],
  ["draft", "draft/file"],
  ["draft/file", "draft"],
]) test(`following a squash preserves an ignored ${draft} in the way of ${incoming} (#3254)`, async () => {
  const { root, env, peer } = await crew()
  const head = git(root, "rev-parse", "HEAD")
  write(root, ".git/info/exclude", "/draft\n")
  write(root, draft, "Same bytes")
  save(peer, incoming, "Same bytes")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  assert.deepEqual(catchUpBehind({ root, env }), { state: "behind", reason: "local_changes", paths: [] })
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(git(root, "status", "--porcelain"), "")
  assert.equal(readFileSync(join(root, draft), "utf8"), "Same bytes")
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
  assert.deepEqual(catchUpBehind({ root, env }), { state: "behind", reason: "local_changes", paths: [] })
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
    assert.deepEqual(result, { state: "behind", reason: "local_changes", paths: [] })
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

for (const overlap of [false, true]) test(`a late squash follows the published cards${overlap ? " and a later edit" : ""} without another push (#3229, #3274)`, async () => {
  const { root, env, merge, peer } = await crew()
  if (overlap) {
    save(peer, mine, "Updated elsewhere")
    git(peer, "push", "-q")
  }
  const head = git(root, "rev-parse", "HEAD")
  const receipt = { head, branch: `desk/publish/${head}`, base: "main", url: "https://github.example/example/team/pull/1" }
  updateSyncStatus(root, env, {
    publication: { ...receipt, source_head: head, pending_checks: true },
    unmerged_saves: [{ ...receipt, local: true, since: "2026-12-01T00:00:00Z" }],
  })
  const spawnGit = (cmd, args, opts) => {
    if (cmd === "gh") {
      assert.equal(args[1], "view")
      return { status: 0, stdout: JSON.stringify({ state: "MERGED", baseRefName: "main", headRefOid: head, mergeCommit: { oid: merge } }) }
    }
    assert.ok(!args.includes("push") && !args.includes("cherry-pick"))
    return spawnSync(cmd, args, opts)
  }
  const result = await runPushWorker({ root, env, spawnGit, clock: { sleep: async () => {} }, fileProblem: () => assert.fail("should not file") })
  const cli = await pushCli(root, env)
  assert.equal(result.result, "ok")
  assert.equal(cli.code, 0, cli.output)
  assert.match(cli.output, /up to date/iu)
  assert.equal(git(root, "rev-parse", "HEAD"), git(peer, "rev-parse", "HEAD"))
  assert.equal(readFileSync(join(root, mine), "utf8"), overlap ? "Updated elsewhere" : "Reviewed")
})

test("a byte-identical published change stands in for a lost tool record (#3274)", async () => {
  const { root, env, peer, merge } = await crew({ drafts: ["Reviewed"], record: false })
  const head = git(root, "rev-parse", "HEAD")
  const target = save(peer, mine, "Next revision")
  git(peer, "push", "-q")
  updateSyncStatus(root, env, { publication: { head, source_head: head, merge, base: "main" } })
  const result = await syncWorkspace({ root, env, scheduleDelivery: () => assert.fail("do not replay") })
  assert.equal(result.state, "synced", result.diagnostic)
  assert.equal(git(root, "rev-parse", "HEAD"), target)
  assert.equal(readFileSync(join(root, mine), "utf8"), "Next revision")
})

for (const pending_checks of [false, true]) test(`legacy receipt cannot hide an unrecorded intermediate save (pending: ${pending_checks}) (#3274 review)`, async () => {
  const { root, env } = await crew({ drafts: ["Unpublished", "Final"], record: false })
  const head = git(root, "rev-parse", "HEAD")
  recordToolCommit(root, env, head)
  const publication = { source_head: head, head, base: "main", pending_checks }
  updateSyncStatus(root, env, { publication })
  const result = await syncWorkspace({ root, env, scheduleDelivery: () => assert.fail("do not replay") })
  assert.equal(result.state, "unresolved")
  assert.match(result.diagnostic, /tool record.*identical/u)
  assert.doesNotMatch(result.diagnostic, /--recover-crew/u)
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.deepEqual(readSyncStatus({ root, env }).publication, publication)
})

test("a truncated list of upstream changes cannot make a repeated change unique (#3274 review)", async () => {
  const { root, peer, env } = await crew({ drafts: ["Published"], record: false, updateShared: false })
  const head = git(root, "rev-parse", "HEAD")
  git(peer, "rm", "-q", "--", mine)
  git(peer, "commit", "-qm", "Remove")
  const merge = save(peer, mine, "Published")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  updateSyncStatus(root, env, { publication: { source_head: head, head, base: "main", merge } })
  assert.equal(catchUpBehind({ root, env }).reason, "publication_unverified")
  // Stop once after the newest complete commit, then after all ids but
  // before the oldest commit's change.
  for (const fields of [3, 7]) {
    const spawnGit = (cmd, args, opts) => {
      const read = spawnSync(cmd, args, opts)
      if (args.includes("--raw") && args.includes("log") && args.at(-1).endsWith(`..${merge}`)) {
        read.stdout = read.stdout.split("\0").slice(0, fields).join("\0") + "\0"
      }
      return read
    }
    const held = catchUpBehind({ root, env, spawnGit })
    assert.equal(held.reason, "publication_unverified")
    assert.match(held.detail, /list|range/u)
    assert.equal(held.recovery, undefined)
    assert.equal(git(root, "rev-parse", "HEAD"), head)
  }
})

test("a legacy graft cannot turn a local save into an ancestor of the fetched branch (#3274 review)", async () => {
  const { root, env } = await crew()
  const head = save(root, mine, "Only here")
  const target = git(root, "rev-parse", "origin/main")
  git(root, "config", "advice.graftFileDeprecated", "false")
  write(root, ".git/info/grafts", `${target} ${head}\n`)
  const sync = await syncWorkspace({ root, env, scheduleDelivery: () => assert.fail("do not publish") })
  assert.equal(sync.state, "unresolved")
  assert.match(sync.diagnostic, /graft/iu)
  fs.renameSync(join(root, ".git/info/grafts"), join(env.HOME, "saved-grafts"))
  updateSyncStatus(root, env, { ffReady: { head, target, original: true } })
  assert.equal((await syncWorkspace({ root, env, scheduleDelivery: () => assert.fail("stale ancestry") })).state, "unresolved")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(readFileSync(join(root, mine), "utf8"), "Only here")
})

test("an unreadable graft path cannot authorize a checkout (#3274 review)", async t => {
  const { root, env } = await crew()
  const head = git(root, "rev-parse", "HEAD")
  const spawnGit = (cmd, args, opts) => args.includes("info/grafts") ? { status: 0, stdout: "unfinished" } : spawnSync(cmd, args, opts)
  assert.equal(catchUpBehind({ root, env, spawnGit }).reason, "publication_unverified")
  const lstat = fs.lstatSync
  const failure = t.mock.method(fs, "lstatSync", (file, options) => {
    if (file === join(root, ".git/info/grafts")) throw new Error("Unreadable history")
    return lstat(file, options)
  })
  syncBuiltinESMExports()
  try { assert.equal(catchUpBehind({ root, env }).reason, "publication_unverified") }
  finally { failure.mock.restore(); syncBuiltinESMExports() }
  assert.equal(git(root, "rev-parse", "HEAD"), head)
})

test("session sync reports incomplete Git tip reads even when Git exits successfully (#3274 review)", async () => {
  const { root, env } = await crew({ drafts: ["Published"] })
  const head = git(root, "rev-parse", "HEAD")
  for (const [ref, reason, status] of [["refs/remotes/origin/main^{commit}", /fetched.*tip/iu, 0], ["HEAD", /local.*tip/iu, 0], ["HEAD", /local.*tip/iu, 128]]) {
    const spawnGit = (cmd, args, opts) => args.includes("rev-parse") && args.at(-1) === ref && !args.includes("--symbolic-full-name")
      ? { status, stdout: status ? `${head}\n` : "truncated", stderr: "" } : spawnSync(cmd, args, opts)
    let output = ""
    const stream = { write(text) { output += text } }
    const syncFn = options => syncWorkspace({ ...options, spawnGit, scheduleDelivery: () => assert.fail("do not publish") })
    const code = await runSessionSyncCli({ argv: ["--root", root], env, io: { stdout: stream, stderr: stream }, syncFn })
    assert.equal(code, 0, "a session hook must not block startup")
    assert.match(output, reason)
    assert.match(output, /no usable commit ID/u)
    assert.match(output, /Fix:.*git/iu)
    assert.equal(readSyncStatus({ root, env }).last_pull.state, "unresolved")
    assert.equal(git(root, "rev-parse", "HEAD"), head)
  }
})

test("a lost record needs exact bytes even if a later squash matches the tip (#3274)", async () => {
  const { root, env, peer } = await crew({ drafts: ["One space"], record: false })
  const first = git(root, "rev-parse", "HEAD")
  const head = save(root, mine, "Published")
  recordToolCommit(root, env, head)
  git(peer, "switch", "-q", "-c", "other", "HEAD~2")
  save(peer, mine, "One  space")
  const merge = save(peer, mine, "Published")
  git(root, "fetch", "-q", peer, "other")
  git(root, "update-ref", "refs/remotes/origin/main", merge)
  assert.ok(git(root, "cherry", "origin/main").includes(`- ${first}`))
  updateSyncStatus(root, env, { publication: { head, source_head: head, merge, base: "main" } })
  const held = catchUpBehind({ root, env })
  assert.equal(held.reason, "publication_unverified")
  assert.deepEqual(held.recovery.commits, [first])
  assert.equal(git(root, "rev-parse", "HEAD"), head)
})

test("an unpublished edit and restoration cannot disappear behind a matching squash (#3274)", async () => {
  const { root, env } = await crew()
  recordToolCommit(root, env, save(root, mine, "Unpublished"))
  const head = save(root, mine, "Reviewed")
  recordToolCommit(root, env, head)
  assert.equal(catchUpBehind({ root, env }).reason, "publication_unverified")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
})

test("a receipt for a rebased candidate covers the original tip only for explicit recovery of later edits (#3274)", async () => {
  const { root, env, peer, merge } = await crew()
  const head = git(root, "rev-parse", "HEAD")
  const target = save(peer, mine, "Changed after publication")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  updateSyncStatus(root, env, { publication: { source_head: head, head: merge, merge, base: "main" } })
  const held = catchUpBehind({ root, env })
  assert.equal(held.reason, "publication_unverified")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.deepEqual(held.recovery.files, [mine])
  assert.equal((await pushCli(root, env, { recover: held.recovery.token })).code, 0)
  assert.equal(git(root, "rev-parse", `refs/desk/crew-recovery/${head}`), head)
  assert.equal(git(root, "rev-parse", "HEAD"), target)
})

async function mixedSquash() {
  const fixture = await crew({ drafts: ["Reviewed"], record: false })
  const { root, env, peer } = fixture
  const head = save(root, shared, "Cobalt: old decision")
  recordToolCommit(root, env, head)
  const merge = save(peer, shared, "Cobalt: decision from another machine")
  const target = save(peer, mine, "Newer decision")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  const publication = { head, source_head: head, merge, base: "main" }
  updateSyncStatus(root, env, { publication })
  return { ...fixture, head, target, publication, recover: `${head}:${target}`, ref: `refs/desk/crew-recovery/${head}` }
}

for (const mode of ["automatic", "explicit"]) test(`${mode} catch-up resolves its merged publication block for the next worker (#3274 review)`, async () => {
  const { root, env, recover, merge, publication: mixed } = mode === "automatic" ? await crew() : await mixedSquash()
  const head = git(root, "rev-parse", "HEAD")
  const publication = mixed ?? { head, source_head: head, base: "main", merge }
  updateSyncStatus(root, env, { blocked: true, reason: "publication_blocked", unpushed: 1, error: "Pending PR", publication })
  if (mode === "explicit") assert.equal((await pushCli(root, env, { recover })).code, 0)
  else assert.equal((await syncWorkspace({ root, env, scheduleDelivery: () => assert.fail("do not publish") })).state, "synced")
  assert.equal(git(root, "rev-parse", "HEAD"), git(root, "rev-parse", "origin/main"))
  const status = readSyncStatus({ root, env })
  assert.equal(status.blocked, false)
  assert.equal(status.unpushed, 0)
  assert.equal(status.error, null)
  assert.equal((await pushCli(root, env)).code, 0)
})

test("recovery explains whether Git is merging or a tracked file has local edits (#3274 review)", async () => {
  const { root, env, recover, head, target } = await mixedSquash()
  for (const [arg, detail] of [["MERGE_HEAD", /could not say.*in progress/iu], ["status", /git status.*tracked files.*Fix:.*git status --porcelain/iu]]) {
    const spawnGit = (cmd, args, opts) => args.includes(arg) ? { status: 1 } : spawnSync(cmd, args, opts)
    const failed = await pushCli(root, env, { recover, spawnGit })
    assert.equal(failed.code, 1)
    assert.match(failed.output, detail)
  }
  write(root, shared, "Keep my draft")
  const edits = await pushCli(root, env, { recover })
  assert.equal(edits.code, 1)
  assert.match(edits.output, /tracked.*edit|edit.*tracked/iu)
  assert.match(edits.output, /Fix:.*save|Fix:.*preserve/iu)
  write(root, ".git/MERGE_HEAD", `${target}\n`)
  const active = await pushCli(root, env, { recover })
  assert.equal(active.code, 1)
  assert.match(active.output, /merge is in progress.*Fix:.*finish/iu)
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(readFileSync(join(root, shared), "utf8"), "Keep my draft")
})

test("the worker can catch up without clearing an unrelated blocked push (#3274 review)", async () => {
  const { root, env, merge } = await crew()
  const head = git(root, "rev-parse", "HEAD")
  updateSyncStatus(root, env, {
    blocked: true, reason: "auth_failed", unpushed: 1, error: "Other push",
    publication: { source_head: head, head, merge, base: "main" },
  })
  const result = await runPushWorker({ root, env, clock: { sleep: async () => {} }, fileProblem: () => assert.fail("should not file") })
  assert.equal(git(root, "rev-parse", "HEAD"), git(root, "rev-parse", "origin/main"))
  assert.equal(result.reason, "auth_failed")
  assert.equal(readSyncStatus({ root, env }).unpushed, 1)
  assert.equal(readSyncStatus({ root, env }).error, "Other push")
})

test("sync explains the ambiguous merge and the local recovery keeps the old tip and names the uncertain work (#3274)", async () => {
  const { root, env, read, head, target, recover, ref } = await mixedSquash()
  const result = await syncWorkspace({ root, env, scheduleDelivery: () => assert.fail("do not replay") })
  assert.equal(result.state, "unresolved")
  for (const diagnostic of [result.diagnostic, (await pushCli(root, env)).output]) {
    assert.match(diagnostic, /differ.*merge|merge.*differ/iu)
    assert.ok(diagnostic.includes(`--recover-crew ${recover}`), diagnostic)
    assert.doesNotMatch(diagnostic, /old decision|_shared\/results|desks\/red/u)
  }
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  const search = () => read("desk_search", { query: "Cobalt", desks: ["team"] })
  assert.ok((await search()).desk_freshness[0].behind > 0)
  const { code, output } = await pushCli(root, env, { recover })
  assert.equal(code, 0, output)
  assert.ok(output.includes(ref) && output.includes(shared) && output.includes(head), output)
  assert.doesNotMatch(output, /old decision|desks\/red/u)
  assert.equal(git(root, "rev-parse", ref), head)
  assert.equal(git(root, "rev-parse", "HEAD"), target)
  assert.equal(git(root, "status", "--porcelain"), "")
  assert.equal(readSyncStatus({ root, env }).blocked, false)
  const page = await search()
  assert.equal(page.desk_freshness[0].behind, 0)
  assert.match(page.results[0].snippet, /decision from another machine/u)
})

test("a failed backup or interrupted update leaves the old Crew checkout usable for a retry (#3274)", async () => {
  const { root, env, head, target, recover, ref } = await mixedSquash()
  const original = git(root, "write-tree")
  const check = () => {
    assert.equal(git(root, "rev-parse", "HEAD"), head)
    assert.equal(git(root, "write-tree"), original)
    assert.equal(git(root, "status", "--porcelain"), "")
  }
  const refuse = match => (cmd, args, opts) => {
    assert.equal(cmd, "git")
    assert.ok(!["push", "fetch", "cherry-pick"].some(arg => args.includes(arg)))
    return args.includes("update-ref") && args.includes(match) ? { status: 1 } : spawnSync(cmd, args, opts)
  }
  const blocked = await pushCli(root, env, { recover, spawnGit: refuse(ref) })
  assert.equal(blocked.code, 1)
  assert.match(blocked.output, /backup at refs\/desk.*old Crew tip.*Fix:.*git for-each-ref/u)
  assert.equal(git(root, "for-each-ref", ref), "")
  check()
  const interrupted = await pushCli(root, env, { recover, spawnGit: refuse("--stdin") })
  assert.equal(interrupted.code, 1)
  assert.ok(interrupted.output.includes(ref))
  check()
  assert.equal(git(root, "rev-parse", ref), head)
  assert.equal((await pushCli(root, env, { recover })).code, 0)
  assert.equal(git(root, "rev-parse", "HEAD"), target)
  assert.equal(git(root, "rev-parse", ref), head)
})

for (const change of ["publication record", "tracked file"]) test(`recovery stops when a ${change} changes after index installation (#3274)`, async () => {
  const { root, env, head, target, recover, ref } = await mixedSquash()
  const incoming = git(root, "rev-parse", `${target}:${shared}`)
  let intervened = false
  const spawnGit = (cmd, args, opts) => {
    // Intervene at the branch check only once the live index holds the incoming card.
    if (!intervened && args.includes("symbolic-ref") && args.at(-1) === "HEAD" && git(root, "rev-parse", `:${shared}`) === incoming) {
      assert.equal(git(root, "rev-parse", "HEAD"), head)
      intervened = true
      if (change === "publication record") updateSyncStatus(root, env, { partial_delivery: true })
      else write(root, shared, "Another writer's draft")
    }
    return spawnSync(cmd, args, opts)
  }
  const result = await pushCli(root, env, { recover, spawnGit })
  assert.equal(result.code, 1, result.output)
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(git(root, "rev-parse", ref), head)
  if (change === "publication record") {
    assert.equal(readSyncStatus({ root, env }).partial_delivery, true)
    assert.equal(git(root, "status", "--porcelain"), "")
    assert.equal(readFileSync(join(root, shared), "utf8"), "Cobalt: old decision")
  } else {
    assert.equal(readFileSync(join(root, shared), "utf8"), "Another writer's draft")
  }
})

test("recovery refuses stale tips, incomplete publication, the wrong branch, unreadable evidence and active Git operations (#3274)", async () => {
  const { root, env, head, target, recover, ref, publication, onto } = await mixedSquash()
  const stop = async (match, options = {}) => {
    const { code, output } = await pushCli(root, env, { recover, ...options })
    assert.equal(code, 1, output)
    assert.match(output, match)
    assert.equal(git(root, "rev-parse", "HEAD"), head)
    assert.equal(git(root, "for-each-ref", ref), "")
  }
  await stop(/changed/u, { recover: `${head}:${onto}` })
  await stop(/only one/u, { extra: ["--recover-publication", head] })
  for (const patch of [{ base: "other" }, { merge: onto }, { merge: head }, { source_head: target }, { pending_checks: true }, { head: git(root, "rev-parse", "HEAD^") }]) {
    updateSyncStatus(root, env, { publication: { ...publication, ...patch } })
    await stop(/branch|merge|receipt|[Pp]ending checks/u)
  }
  for (const [field, held] of [["pending_isolations", [{}]], ["unmerged_saves", [{}]], ["quarantine", {}], ["partial_delivery", true]]) {
    updateSyncStatus(root, env, { publication, [field]: held })
    await stop(/partial|pending/u)
    updateSyncStatus(root, env, { [field]: null })
  }
  for (const stdout of ["short", `${head}\0:bad\0file\0`, `${head}\0`, `${head}\0${head}\0`]) {
    const spawnGit = (cmd, args, opts) => args.includes("--raw") && args.includes("log") ? { status: 0, stdout } : spawnSync(cmd, args, opts)
    await stop(/list.*changes/u, { spawnGit })
  }
  const unreadable = (cmd, args, opts) => args.includes("diff-tree") ? { status: 1 } : spawnSync(cmd, args, opts)
  await stop(/compare/u, { spawnGit: unreadable })
  updateSyncStatus(root, env, { publication: null })
  await stop(/differ|qualify/u)
  updateSyncStatus(root, env, { publication: { ...publication, pending_checks: true, merge: null } })
  await stop(/pending publication/u)
  updateSyncStatus(root, env, { publication })
  write(root, ".git/MERGE_HEAD", `${target}\n`)
  await stop(/Git operation/u)
  writeFileSync(syncStatusPath({ root, env }), "{")
  await stop(/could not read.*record/u)
})

test("a newer block after recovery survives, and this flag cannot fast-forward a different pair (#3274)", async () => {
  const { root, env, peer, target, recover } = await mixedSquash()
  const spawnGit = (cmd, args, opts) => {
    const result = spawnSync(cmd, args, opts)
    if (args.includes("update-ref") && args.includes("--stdin")) updateSyncStatus(root, env, { blocked: true, reason: "auth_failed", unpushed: 3 })
    return result
  }
  assert.equal((await pushCli(root, env, { recover, spawnGit })).code, 0)
  assert.equal(readSyncStatus({ root, env }).reason, "auth_failed")
  assert.equal(deskPushNote({ root, env, hasPendingLocal: true, note: "queued" }).desk_push_blocked, "auth_failed")
  const next = save(peer, mine, "New work")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  assert.equal((await pushCli(root, env, { recover: `${target}:${next}` })).code, 1)
  assert.equal(git(root, "rev-parse", "HEAD"), target)
})

test("an explicit catch-up preserves tracked edits and a competing publication record (#3274)", async () => {
  const { root, env, head, target, recover, ref } = await mixedSquash()
  const spawnGit = (cmd, args, opts) => {
    const result = spawnSync(cmd, args, opts)
    if (args.includes("update-ref") && args.includes(ref)) updateSyncStatus(root, env, { partial_delivery: true })
    return result
  }
  assert.equal((await pushCli(root, env, { recover, spawnGit })).code, 1)
  assert.equal(git(root, "rev-parse", ref), head)
  assert.equal(readSyncStatus({ root, env }).partial_delivery, true)
  updateSyncStatus(root, env, { partial_delivery: false })
  write(root, shared, "Staged")
  assert.equal((await pushCli(root, env, { recover })).code, 1)
  git(root, "add", "--", shared)
  write(root, shared, "Working draft")
  assert.equal((await pushCli(root, env, { recover })).code, 1)
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(git(root, "rev-parse", "origin/main"), target)
  assert.equal(git(root, "show", `:${shared}`), "Staged")
  assert.equal(readFileSync(join(root, shared), "utf8"), "Working draft")
})

test("a tracked edit made while saving the old tip stops recovery before branch movement (#3274)", async () => {
  const { root, env, head, recover, ref } = await mixedSquash()
  const roster = "_meta/desks.md"
  const spawnGit = (cmd, args, opts) => {
    const result = spawnSync(cmd, args, opts)
    if (args.includes("update-ref") && args.includes(ref)) write(root, roster, "Work in progress")
    return result
  }
  assert.equal((await pushCli(root, env, { recover, spawnGit })).code, 1)
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(readFileSync(join(root, roster), "utf8"), "Work in progress")
})

test("an ignored collision blocks the recovery and an unrelated draft survives retry (#3274)", async () => {
  const { root, peer, env, head, recover, ref } = await mixedSquash()
  const target = save(peer, "incoming", "Published")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  assert.equal((await pushCli(root, env, { recover })).code, 1)
  write(root, ".git/info/exclude", "/incoming\n")
  write(root, "incoming", "Draft")
  const retry = () => pushCli(root, env, { recover: `${head}:${target}` })
  const blocked = await retry()
  assert.equal(blocked.code, 1)
  assert.match(blocked.output, /local changes/iu)
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  fs.renameSync(join(root, "incoming"), join(root, "unrelated"))
  assert.equal((await retry()).code, 0)
  assert.equal(git(root, "rev-parse", ref), head)
  assert.equal(readFileSync(join(root, "unrelated"), "utf8"), "Draft")
  assert.equal(readFileSync(join(root, "incoming"), "utf8"), "Published")
})

test("a repeated upstream patch or a missing draft in a squash is not a unique publication witness (#3274)", async () => {
  for (const repeated of [false, true]) {
    const { root, env, peer, merge } = await crew({ drafts: repeated ? ["Reviewed"] : ["Unpublished", "Reviewed"], record: false })
    const head = git(root, "rev-parse", "HEAD")
    let tip = merge
    if (repeated) {
      git(peer, "rm", "-q", "--", mine)
      git(peer, "commit", "-qm", "Remove")
      tip = save(peer, mine, "Reviewed")
      git(peer, "push", "-q")
      git(root, "fetch", "-q")
    }
    updateSyncStatus(root, env, { publication: { head, source_head: head, merge: tip, base: "main" } })
    const cli = await pushCli(root, env)
    assert.equal(cli.code, 1)
    assert.match(cli.output, /tool record.*identical.*--recover-crew/u)
    assert.equal(git(root, "rev-parse", "HEAD"), head)
  }
})

test("a long-lived Crew can keep its 2,194 saves and review just the files that differ at the merge (#3274)", async () => {
  const { root, env, peer } = await crew({ drafts: ["Reviewed"] })
  const file = i => `_shared/card-${i % 34}.md`
  const addHistory = (repo, count) => {
    const rows = []
    for (let i = 1; i <= count; i++) {
      rows.push("commit refs/heads/history", `committer Test <test@example.invalid> ${1700000000 + i} +0000`, "data 4", "Save")
      if (i === 1) rows.push(`from ${git(repo, "rev-parse", "HEAD")}`)
      rows.push(`M 100644 inline ${file(i)}`, `data ${String(i).length}`, `${i}`, "")
    }
    execFileSync("git", ["-C", repo, "fast-import", "--quiet"], { input: rows.join("\n") + "\n", timeout: 30000 })
    git(repo, "merge", "-q", "--ff-only", "history")
  }
  addHistory(root, 2193)
  addHistory(peer, 67)
  const head = git(root, "rev-parse", "HEAD")
  const delivered = git(root, "rev-list", "-2126", "HEAD").split("\n")
  for (let i = 0; i < 34; i++) write(peer, file(i), i < 10 ? "Teammate" : readFileSync(join(root, file(i))))
  git(peer, "commit", "-qam", "Publish remaining saves together")
  const merge = git(peer, "rev-parse", "HEAD")
  const target = save(peer, file(0), "Newest")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  updateSyncStatus(root, env, { delivered, publication: { head, source_head: head, base: "main", merge } })
  let calls = 0
  const spawnGit = (cmd, args, opts) => {
    assert.ok(++calls < 80, "history must be read in batches")
    return spawnSync(cmd, args, opts)
  }
  const held = catchUpBehind({ root, env, delivered, spawnGit })
  assert.equal(held.reason, "publication_unverified")
  assert.deepEqual(held.recovery.files.sort(), Array.from({ length: 10 }, (_, i) => file(i)).sort())
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  const cli = await pushCli(root, env, { recover: held.recovery.token })
  assert.equal(cli.code, 0)
  assert.equal(git(root, "rev-parse", `refs/desk/crew-recovery/${head}`), head)
  assert.equal(git(root, "rev-parse", "HEAD"), target)
  assert.equal(readFileSync(join(root, file(0)), "utf8"), "Newest")
})

test("the merge relay's squash must match the exact PR at its merge and the fetched tip (#3229)", async () => {
  const { root, peer, onto, merge } = await crew()
  const head = git(root, "rev-parse", "HEAD")
  let reported = onto
  const spawnGit = (cmd, args, opts) => {
    if (cmd === "git") {
      if (args.includes("get-url")) return { status: 0, stdout: "https://github.example/example/team.git" }
      return spawnSync(cmd, args, opts)
    }
    assert.equal(cmd, "gh")
    const receipt = { number: 1, url: "https://github.example/example/team/pull/1", headRefOid: head, baseRefName: "main", state: "MERGED", mergeCommit: { oid: reported } }
    if (args.includes("list")) return { status: 0, stdout: JSON.stringify([receipt]) }
    if (args.includes("view")) return { status: 0, stdout: JSON.stringify(receipt) }
    assert.ok(args.includes("DELETE"))
    return { status: 0 }
  }
  const verify = () => publishPullRequest({ root, git: runner(spawnGit, root), spawnGit, head, onto,
    upstream: { remote: "origin", merge: "refs/heads/main", tracking: "refs/remotes/origin/main" }, policy: { required_checks: ["test"] } })
  assert.throws(verify, /upstream/u)
  reported = merge
  assert.equal(verify().head, git(peer, "rev-parse", "HEAD"))
  save(peer, mine, "Changed by someone else")
  git(peer, "push", "-q")
  assert.throws(verify, /upstream/u)
  assert.equal(catchUpBehind({ root, delivered: git(root, "rev-list", "origin/main..HEAD").split("\n") }).state, "diverged")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
})

test("staged edits, unstaged edits, untracked files and a held publication survive catch-up (#3229)", async () => {
  const { root, env, onto, merge } = await crew()
  const head = git(root, "rev-parse", "HEAD")
  const delivered = git(root, "rev-list", "origin/main..HEAD").split("\n")
  updateSyncStatus(root, env, { delivered, partial_delivery: true })
  await syncWorkspace({ root, env, scheduleDelivery: () => {} })
  const held = await runPushWorker({ root, env, clock: { sleep: async () => {} }, fileProblem: () => assert.fail("should not file") })
  assert.equal(held.result, "blocked")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  updateSyncStatus(root, env, { partial_delivery: false, publication: { source_head: head, merge: onto } })
  assert.equal(catchUpBehind({ root, env, delivered }).state, "diverged")
  updateSyncStatus(root, env, { publication: { source_head: head, merge } })
  write(root, shared, "Another writer staged this")
  git(root, "add", "--", shared)
  write(root, shared, "Another writer is editing this")
  write(root, "draft", "Not committed")
  assert.equal(catchUpBehind({ root, env, delivered }).state, "behind")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(git(root, "show", `:${shared}`), "Another writer staged this")
  assert.equal(readFileSync(join(root, shared), "utf8"), "Another writer is editing this")
  assert.equal(readFileSync(join(root, "draft"), "utf8"), "Not committed")
})

test("a local-only commit and a linked checkout never follow the squash (#3229)", async () => {
  const { root, env } = await crew()
  const linked = join(env.HOME, "linked")
  git(root, "worktree", "add", "-q", "-b", "topic", linked, "HEAD")
  git(linked, "branch", "--set-upstream-to=origin/main")
  const tip = git(linked, "rev-parse", "HEAD")
  assert.equal((await syncWorkspace({ root: linked, env })).nothingToSync, "worktree")
  const local = save(root, "untouched", "Local only")
  assert.equal(catchUpBehind({ root, delivered: git(root, "rev-list", "origin/main..HEAD").split("\n") }).state, "diverged")
  assert.equal(git(root, "rev-parse", "HEAD"), local)
  assert.equal(git(linked, "rev-parse", "HEAD"), tip)
})

test("an equivalent patch with different bytes is not delivery proof (#3229)", async () => {
  const { root, peer, env } = await crew()
  assert.equal(catchUpBehind({ root, env }).state, "caught_up")
  const local = save(root, mine, "Keep  both spaces\n")
  recordToolCommit(root, env, local)
  save(peer, mine, "Keep both spaces\n")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  assert.equal(git(root, "cherry", "origin/main"), `- ${local}`)
  assert.equal(catchUpBehind({ root, env }).state, "diverged")
  assert.equal(git(root, "rev-parse", "HEAD"), local)
  assert.equal(readFileSync(join(root, mine), "utf8"), "Keep  both spaces\n")
  const sync = await syncWorkspace({ root, env, scheduleDelivery: () => assert.fail("cannot replay an unknown save") })
  const worker = await runPushWorker({ root, env, clock: { sleep: async () => {} }, fileProblem: () => assert.fail("should not file") })
  assert.equal(sync.state, "unresolved")
  assert.equal(worker.result, "blocked")
  assert.equal(worker.unpushed, null)
  assert.equal(readSyncStatus({ root, env }).blocked, true)
  assert.equal(readSyncStatus({ root, env }).unpushed, null)
  assert.equal(deskPushNote({ root, env, note: "queued" }).desk_push_blocked, "publication_unverified")
})

test("an unreadable range, extra parent or truncated path list never authorizes replacing a checkout", async () => {
  const { root, env, onto } = await crew()
  const head = git(root, "rev-parse", "HEAD")
  const failures = [
    [args => args.join(" ") === "rev-parse HEAD", "invalid\n"],
    [args => args.includes("refs/remotes/origin/HEAD"), "refs/remotes/origin/other\n"],
    [args => args[0] === "merge-base" && !args.includes("--is-ancestor"), ""],
    [args => args.includes("--parents"), head],
    [args => args.includes("--parents"), `${head} ${onto} ${onto}\n`],
    [args => args.includes("--parents"), `${head} ${head}\n`],
    [args => args.includes("--name-only"), "truncated"],
    [args => args.includes("--name-only"), "invalid\uFFFD\0"],
    [args => args.join(" ") === "rev-parse --verify refs/remotes/origin/main", `${onto}\n`],
  ]
  for (const [match, stdout] of failures) {
    const spawnGit = (cmd, args, opts) => {
      assert.ok(!args.includes("checkout-index") && !args.includes("read-tree") && !args.includes("update-ref"))
      return match(args.slice(2)) ? { status: 0, stdout } : spawnSync(cmd, args, opts)
    }
    assert.notEqual(catchUpBehind({ root, env, spawnGit }).state, "caught_up")
  }
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(git(root, "status", "--porcelain"), "")
})

test("only a matching legacy tree or reachable merge permits recovery, even with an empty pending queue", async () => {
  const { root, env, peer, onto } = await crew({ drafts: ["Reviewed"] })
  const head = git(root, "rev-parse", "HEAD")
  const receipt = { head, source_head: head, base: "main" }
  for (const merge of [head, "unreadable"]) {
    updateSyncStatus(root, env, { publication: { ...receipt, merge } })
    assert.equal(catchUpBehind({ root, env }).reason, "publication_unverified")
  }
  updateSyncStatus(root, env, { blocked: true, reason: "publication_blocked", publication: receipt })
  const missingTree = (cmd, args, opts) => args.includes("--format=%T") ? { status: 0, stdout: `${onto}\n` } : spawnSync(cmd, args, opts)
  assert.equal(catchUpBehind({ root, env, spawnGit: missingTree }).reason, "publication_unverified")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  const withoutDefault = (cmd, args, opts) => args.includes("refs/remotes/origin/HEAD") ? { status: 1, stdout: "" } : spawnSync(cmd, args, opts)
  await runPushWorker({ root, env, spawnGit: withoutDefault, clock: { sleep: async () => {} }, fileProblem: () => assert.fail("should not file") })
  assert.equal(git(root, "rev-parse", "HEAD"), git(peer, "rev-parse", "HEAD"))
  assert.equal(readSyncStatus({ root, env }).blocked, false)
})

test("ordinary disjoint Crew saves can still publish after another member advances main", async () => {
  const { root, env, peer } = await crew()
  assert.equal(catchUpBehind({ root, env }).state, "caught_up")
  git(root, "config", "user.name", "Test")
  git(root, "config", "user.email", "test@example.invalid")
  const local = save(root, mine, "Ready to publish")
  recordToolCommit(root, env, local)
  assert.equal(catchUpBehind({ root, env }).state, "diverged")
  save(peer, shared, "Other member's update")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  assert.equal(catchUpBehind({ root, env }).state, "diverged")
  const worker = await runPushWorker({ root, env, clock: { sleep: async () => {} }, fileProblem: () => assert.fail("should not file") })
  assert.equal(worker.result, "ok")
  assert.equal(git(root, "show", `origin/main:${mine}`), "Ready to publish")
  assert.equal(git(root, "show", `origin/main:${shared}`), "Other member's update")
})

test("a branch switch after the index update leaves both branches alone and a stale checkout is not CLI success", async () => {
  const { root, env } = await crew()
  const head = git(root, "rev-parse", "HEAD")
  git(root, "branch", "other", "origin/main")
  const spawnGit = (cmd, args, opts) => {
    const answer = spawnSync(cmd, args, opts)
    if (args.includes("read-tree")) {
      assert.equal(git(root, "symbolic-ref", "HEAD"), "refs/heads/main")
      assert.equal(git(root, "rev-parse", "HEAD"), head)
      git(root, "symbolic-ref", "HEAD", "refs/heads/other")
    }
    return answer
  }
  const checkout = catchUpBehind({ root, env, spawnGit })
  assert.equal(checkout.reason, "moved")
  assert.equal(git(root, "rev-parse", "main"), head)
  assert.equal(git(root, "status", "--porcelain"), "")
  updateSyncStatus(root, env, { checkout })
  let text = ""
  const io = { stdout: { write: line => { text += line } }, stderr: { write: line => { text += line } } }
  const code = await runSyncPushCli({ argv: ["--root", root], env, io, runWorker: async () => ({ result: "ok" }) })
  assert.equal(code, 1)
  assert.match(text, /checkout changed during sync/u)
  // An older worker can still have left a behind record while another worker finishes.
  updateSyncStatus(root, env, { checkout: { state: "behind", reason: "upstream_changed" } })
  text = ""
  assert.equal(await runSyncPushCli({ argv: ["--root", root], env, io, runWorker: async () => ({ result: "ok" }) }), 1)
  assert.match(text, /published.*changed.*upstream/u)
})

test("an empty, unreadable or fully restored range cannot prove publication (#3274)", async () => {
  const { root, onto, merge } = await crew({ drafts: ["Published"] })
  const head = git(root, "rev-parse", "HEAD")
  const read = runner(spawnSync, root)
  assert.equal(publishedChangesMatch(read, onto, head, merge), true)
  assert.equal(publishedChangesMatch(read, head, head, merge), false)
  const unreadable = (cmd, args, opts) => args.includes("log") ? { status: 1 } : spawnSync(cmd, args, opts)
  assert.equal(publishedChangesMatch(runner(unreadable, root), onto, head, merge), false)
  save(root, mine, "Only here")
  const restored = save(root, mine, "Published")
  assert.equal(publishedChangesMatch(read, head, restored, merge), false)
})

test("an unpublished restoration is visible even when absent from the local net diff (#3229)", async () => {
  const { root, env, onto, merge } = await crew({ changeShared: true })
  const head = save(root, shared, "Cobalt: waiting")
  recordToolCommit(root, env, head)
  assert.equal(git(root, "diff", "--name-only", onto, head), mine)
  const match = publishedChangesMatch(runner(spawnSync, root), onto, head, merge)
  const result = catchUpBehind({ root, env })
  assert.equal(match, false)
  assert.equal(result.state, "diverged")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(readFileSync(join(root, shared), "utf8"), "Cobalt: waiting")
})

test("Git pathspec settings cannot hide a changed published card (#3229)", async () => {
  const { root, peer, onto, env } = await crew()
  save(peer, mine, "Different bytes")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  const head = git(root, "rev-parse", "HEAD")
  for (const key of ["GIT_LITERAL_PATHSPECS", "GIT_GLOB_PATHSPECS", "GIT_NOGLOB_PATHSPECS", "GIT_ICASE_PATHSPECS"]) {
    const spawnGit = (cmd, args, opts) => spawnSync(cmd, args, { ...opts, env: { ...opts.env, [key]: "1" } })
    assert.equal(publishedChangesMatch(runner(spawnGit, root), onto, head, "origin/main"), false, key)
    assert.equal(catchUpBehind({ root, env, spawnGit }).state, "diverged")
    assert.equal(git(root, "rev-parse", "HEAD"), head)
  }
})

test("a newer fetch during checkout cannot strand the old target in the index (#3229)", async () => {
  const { root, peer, env } = await crew()
  const pinned = git(root, "rev-parse", "origin/main")
  save(peer, shared, "Latest result")
  let raced = false
  const spawnGit = (cmd, args, opts) => {
    if (!raced && args.includes("update-ref")) {
      raced = true
      git(peer, "push", "-q")
      git(root, "fetch", "-q")
    }
    return spawnSync(cmd, args, opts)
  }
  const sync = await syncWorkspace({ root, env, spawnGit, scheduleDelivery: () => assert.fail("nothing to publish") })
  assert.ok(raced)
  assert.equal(sync.state, "unresolved")
  assert.equal(git(root, "status", "--porcelain"), "")
  assert.equal(git(root, "rev-parse", "HEAD"), pinned)
  assert.equal(catchUpBehind({ root, env }).state, "caught_up")
  assert.equal(readFileSync(join(root, shared), "utf8"), "Latest result")
})

test("a merged single-save PR with an obsolete pending flag and no remaining save catches up (#3229)", async () => {
  const { root, env, peer } = await crew({ drafts: ["Reviewed"] })
  const head = git(root, "rev-parse", "HEAD")
  assert.equal(git(root, "cherry", "origin/main"), `- ${head}`)
  const sync = () => syncWorkspace({ root, env, scheduleDelivery: () => assert.fail("do not republish the save") })
  const publication = { head, source_head: head, base: "main", pending_checks: true }
  updateSyncStatus(root, env, { publication: { ...publication, base: "other" }, unmerged_saves: [] })
  assert.equal((await sync()).state, "unresolved")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  updateSyncStatus(root, env, { publication })
  const result = await sync()
  assert.equal(git(root, "rev-parse", "HEAD"), git(peer, "rev-parse", "HEAD"))
  assert.equal(result.state, "synced")
  assert.ok(!readSyncStatus({ root, env }).publication?.pending_checks)
})

for (const reason of ["publication_blocked", "auth_failed"]) test(`legacy recovery without a pending flag updates desk_status only for its own block: ${reason} (#3229)`, async () => {
  const { root, env } = await crew({ drafts: ["Reviewed"] })
  const head = git(root, "rev-parse", "HEAD")
  updateSyncStatus(root, env, {
    blocked: true, reason, error: "Earlier block", unpushed: 1, unmerged_saves: [],
    publication: { head, source_head: head, base: "main", url: "https://github.example/example/team/pull/1" },
  })
  assert.equal((await statusOf(root, env)).blocked, true)
  await syncWorkspace({ root, env, scheduleDelivery: () => assert.fail("no new save") })
  assert.equal(git(root, "rev-parse", "HEAD"), git(root, "rev-parse", "origin/main"))
  const status = await statusOf(root, env)
  if (reason === "publication_blocked") {
    assert.equal(status.blocked, false)
    assert.equal(status.behind, 0)
    assert.ok(!status.publication)
  } else {
    assert.equal(status.blocked, true)
    assert.equal(status.reason, reason)
    assert.equal(status.unpushed, 1)
  }
})

test("a newer publication block survives a legacy receipt recovery (#3229)", async () => {
  const { root, env } = await crew({ drafts: ["Reviewed"] })
  const head = git(root, "rev-parse", "HEAD")
  const publication = { head, source_head: head, base: "main", url: "https://github.example/example/team/pull/1" }
  const newer = { ...publication, url: "https://github.example/example/team/pull/2" }
  updateSyncStatus(root, env, { blocked: true, reason: "publication_blocked", publication })
  const spawnGit = (cmd, args, opts) => {
    if (args.includes("update-ref")) updateSyncStatus(root, env, { publication: newer, error: "Newer block" })
    return spawnSync(cmd, args, opts)
  }
  await syncWorkspace({ root, env, spawnGit, scheduleDelivery: () => assert.fail("no new save") })
  const status = await statusOf(root, env)
  assert.equal(status.blocked, true)
  assert.equal(status.publication.url, newer.url)
  assert.equal(status.error, "Newer block")
})

for (const [drafts, fetched] of [[["Reviewed"], true], [["Draft", "Reviewed"], true], [["Reviewed"], false]]) test(`a newer publication block survives ${drafts.length}-save worker recovery and subsequent sync (fetched: ${fetched}) (#3229)`, async () => {
  const { root, env, onto } = await crew({ drafts })
  if (!fetched) git(root, "update-ref", "refs/remotes/origin/main", onto)
  const head = git(root, "rev-parse", "HEAD")
  const publication = { head, source_head: head, base: "main", url: "https://github.example/example/team/pull/1" }
  const newer = { ...publication, url: "https://github.example/example/team/pull/2" }
  updateSyncStatus(root, env, { blocked: true, reason: "publication_blocked", publication })
  let raced = false
  const spawnGit = (cmd, args, opts) => {
    if (!raced && args.includes("update-ref")) {
      raced = true
      updateSyncStatus(root, env, { publication: newer, error: "Newer block", unpushed: 3 })
    }
    return spawnSync(cmd, args, opts)
  }
  const run = () => runPushWorker({ root, env, spawnGit, clock: { sleep: async () => {} }, fileProblem: () => assert.fail("should not file") })
  const first = await run()
  assert.ok(raced)
  assert.equal(git(root, "rev-parse", "HEAD"), git(root, "rev-parse", "origin/main"))
  const after = await statusOf(root, env)
  await syncWorkspace({ root, env, scheduleDelivery: () => assert.fail("no new save") })
  const next = await run()
  for (const status of [after, await statusOf(root, env)]) {
    assert.equal(status.blocked, true)
    assert.equal(status.publication.url, newer.url)
    assert.equal(status.error, "Newer block")
    assert.equal(status.unpushed, 3)
  }
  assert.equal(first.result, "blocked")
  assert.equal(next.result, "blocked")
})

for (const replacement of ["graft", "content", "mid-view"]) test(`settlement leaves the open PR and its receipt alone with a ${replacement} replacement (#3229)`, async () => {
  const { root, env, onto } = await crew()
  const head = save(root, "desks/red/work/other/task.md", "Only in the open PR")
  const target = git(root, "rev-parse", "origin/main")
  const replaceContent = () => git(root, "replace", target, git(root, "commit-tree", `${head}^{tree}`, "-p", onto, "-m", "Different view"))
  if (replacement === "graft") git(root, "replace", "--graft", target, head)
  if (replacement === "content") replaceContent()
  const receipt = { head, branch: `desk/publish/${head}`, base: "main", url: "https://github.example/example/team/pull/1", local: true, since: "2026-12-01T00:00:00Z" }
  updateSyncStatus(root, env, { unmerged_saves: [receipt] })
  const effects = []
  let viewed = false
  const spawnGit = (cmd, args, opts) => {
    if (cmd === "gh") {
      if (args[1] === "view") {
        if (!viewed && replacement === "mid-view") replaceContent()
        viewed = true
        return { status: 0, stdout: JSON.stringify({ state: "OPEN", headRefOid: head, baseRefOid: onto }) }
      }
      effects.push(args.slice(0, 2))
      return { status: 0, stdout: "[]" }
    }
    if (args.includes("push")) effects.push("push")
    return spawnSync(cmd, args, opts)
  }
  const worker = await runPushWorker({ root, env, spawnGit, clock: { sleep: async () => {} }, fileProblem: () => assert.fail("should not file") })
  const settlement = settleSaves({ root, env, spawnGit })
  assert.deepEqual(effects, [])
  assert.equal(viewed, replacement === "mid-view")
  assert.equal(worker.result, "blocked")
  const [remaining] = readSyncStatus({ root, env }).unmerged_saves
  assert.equal(remaining?.head, head)
  assert.equal(remaining.url, receipt.url)
  assert.deepEqual(settlement.waiting, [receipt.url])
  assert.equal(git(root, "--no-replace-objects", "rev-parse", "HEAD"), head)
  assert.equal(git(root, "rev-parse", "origin/main"), target)
})

test("a replacement graft cannot qualify an unpublished Crew HEAD for fast-forward (#3229)", async () => {
  const { root, env } = await crew()
  const local = save(root, "desks/red/work/other/task.md", "Not published")
  const target = git(root, "rev-parse", "origin/main")
  git(root, "replace", "--graft", target, local)
  git(root, "merge-base", "--is-ancestor", local, target)
  assert.equal(spawnSync("git", ["-C", root, "--no-replace-objects", "merge-base", "--is-ancestor", local, target]).status, 1)
  assert.equal(await fetchAhead({ root, env }), "fetched")
  const prepared = readSyncStatus({ root, env }).ffReady
  const sync = () => syncWorkspace({ root, env, scheduleDelivery: () => assert.fail("hold the graft") })
  const first = await sync()
  assert.equal(git(root, "rev-parse", "HEAD"), local)
  assert.equal(prepared, null)
  assert.equal(first.state, "unresolved")
  // A process from an older installation may have left a false positive in the shared state.
  updateSyncStatus(root, env, { ffReady: { head: local, target } })
  assert.equal((await sync()).state, "unresolved")
  assert.equal(git(root, "rev-parse", "HEAD"), local)
  assert.equal(readFileSync(join(root, "desks/red/work/other/task.md"), "utf8"), "Not published")
  assert.equal(git(root, "--no-replace-objects", "status", "--porcelain"), "")
  const status = await statusOf(root, env)
  assert.equal(status.ahead, 3)
  assert.equal(status.behind, 2)
  const worker = await runPushWorker({ root, env, clock: { sleep: async () => {} }, fileProblem: () => assert.fail("should not file") })
  assert.equal(worker.result, "blocked")
  assert.equal(git(root, "rev-parse", "HEAD"), local)
  assert.equal(git(root, "rev-parse", "origin/main"), target)
  assert.equal(git(root, "--no-replace-objects", "status", "--porcelain"), "")
})

const other = "desks/red/work/other/task.md"
const heldFile = "desks/red/work/held/task.md"

async function publishedCrew(options) {
  const fixture = await crew({ seed: [heldFile], ...options })
  const { root, env, merge } = fixture
  git(root, "config", "user.name", "Test")
  git(root, "config", "user.email", "test@example.invalid")
  const head = git(root, "rev-parse", "HEAD")
  const publication = { head, source_head: head, base: "main", merge, url: "https://github.example/example/team/pull/1" }
  updateSyncStatus(root, env, { publication })
  const work = spawnGit => runPushWorker({ root, env, spawnGit, clock: { sleep: async () => {} }, fileProblem: () => assert.fail("should not file") })
  const local = (file, text) => {
    const id = save(root, file, text)
    recordToolCommit(root, env, id)
    return id
  }
  const remote = (...args) => git(root, `--git-dir=${join(env.HOME, "origin")}`, ...args)
  return { ...fixture, publication, work, local, remote }
}

for (const mode of ["caught up first", "clean before catch-up", "staged and unstaged edits"]) test(`new Crew saves reach the remote: ${mode} (#3287)`, async () => {
  const { root, work, local, remote, env } = await publishedCrew()
  const dirty = mode.startsWith("staged")
  if (dirty) {
    write(root, heldFile, "Another writer staged this")
    git(root, "add", "--", heldFile)
    write(root, heldFile, "Another writer is editing this")
    assert.equal((await work()).result, "behind")
  } else if (mode.startsWith("caught")) assert.equal((await work()).result, "ok")
  for (const text of ["New card", "Changed again"]) {
    const head = local(other, text)
    const result = await work()
    assert.equal(result.result, dirty ? "behind" : "ok", JSON.stringify(result))
    assert.equal(remote("show", `main:${other}`), text)
    assert.equal(readSyncStatus({ root, env }).unpushed, 0)
    if (dirty) {
      assert.equal(git(root, "rev-parse", "HEAD"), head)
      assert.equal(git(root, "show", `:${heldFile}`), "Another writer staged this")
      assert.equal(readFileSync(join(root, heldFile), "utf8"), "Another writer is editing this")
      assert.equal(finalUnpushedCheck({ root, env }).state, "clean")
      const sync = await syncWorkspace({ root, env, scheduleDelivery: () => assert.fail("already delivered") })
      assert.equal(sync.cause, "local_changes")
      assert.equal(sync.unpushed, undefined)
    } else assert.equal(git(root, "rev-parse", "HEAD"), remote("rev-parse", "main"))
  }
})

test("the next sync sends only waiting saves after a squash, even if a teammate edited a hand-published save (#3287)", async () => {
  const { root, env, peer, local, remote, work } = await publishedCrew()
  local(other, "Hand-published")
  save(peer, other, "Hand-published")
  save(peer, other, "Teammate's revision")
  const before = save(peer, mine, "Later edit")
  git(peer, "push", "-q")
  const waiting = local("new.md", "Waiting")
  updateSyncStatus(root, env, { blocked: true, reason: "publication_unverified", error: "The publication receipt ends before the last local save" })
  let scheduled
  const sync = await syncWorkspace({ root, env, scheduleDelivery: options => { scheduled = options } })
  assert.equal(sync.unpushed?.count, 1, JSON.stringify(sync))
  assert.equal(scheduled.root, root)
  assert.equal(scheduled.debounceMs, 0)
  const picks = []
  const result = await work((cmd, args, opts) => {
    if (args.includes("--allow-empty-message")) picks.push(args.at(-1))
    return spawnSync(cmd, args, opts)
  })
  assert.equal(result.result, "ok")
  assert.deepEqual(picks, [waiting])
  assert.equal(remote("show", "main:new.md"), "Waiting")
  assert.equal(remote("show", `main:${mine}`), "Later edit")
  assert.equal(remote("show", `main:${other}`), "Teammate's revision")
  assert.equal(remote("rev-list", "--count", `${before}..main`), "1")
  assert.equal(readSyncStatus({ root, env }).blocked, false)
  assert.equal(git(root, "rev-parse", "HEAD"), remote("rev-parse", "main"))
})

test("a conflicting save stays local, counts exclude the squash, and recovery keeps only unpublished work on the review list (#3287)", async () => {
  const { root, env, peer, local, remote, work } = await publishedCrew()
  const before = save(peer, "notes.txt", "Peer")
  git(peer, "push", "-q")
  const conflict = local("notes.txt", "Local")
  local(other, "Independent")
  const result = await work()
  assert.equal(result.reason, "conflict")
  assert.equal(result.unpushed, 1)
  assert.equal((await statusOf(root, env)).unpushed, 1)
  assert.equal(result.recover, `${git(root, "rev-parse", "HEAD")}:${remote("rev-parse", "main")}`)
  assert.equal(remote("show", `main:${other}`), "Independent")
  assert.equal(remote("show", "main:notes.txt"), "Peer")
  const retry = await pushCli(root, env)
  assert.equal(retry.code, 1)
  assert.ok(retry.output.includes(`--recover-crew ${result.recover}`), retry.output)
  assert.equal(remote("rev-list", "--count", `${before}..main`), "1")
  const next = local("later.md", "New")
  const reply = deskPushNote({ root, env, note: "queued" })
  assert.equal(reply.desk_unpushed, 2)
  assert.match(reply.desk_note, /only on this machine/u)
  const token = `${next}:${remote("rev-parse", "main")}`
  const recovered = await pushCli(root, env, { recover: token })
  assert.equal(recovered.code, 0, recovered.output)
  assert.match(recovered.output, /unpublished/iu)
  assert.match(recovered.output, new RegExp(conflict))
  assert.doesNotMatch(recovered.output, /other\/task|plan\/task/u)
  assert.equal(git(root, "show", `refs/desk/crew-recovery/${next}:notes.txt`), "Local")
  assert.equal(git(root, "rev-parse", "HEAD"), remote("rev-parse", "main"))
  assert.equal(readSyncStatus({ root, env }).blocked, false)
  assert.equal(readSyncStatus({ root, env }).unpushed, 0)
})

test("a failed Crew push keeps its proof, leaves both drafts alone and retries just the new save (#3287)", async () => {
  const { root, env, work, remote, local, publication } = await publishedCrew()
  const head = local(other, "New")
  write(root, heldFile, "Staged")
  git(root, "add", heldFile)
  write(root, heldFile, "Editing")
  const before = remote("rev-parse", "main")
  let reserved
  const blocked = await work((cmd, args, opts) => {
    if (!args.includes("push")) return spawnSync(cmd, args, opts)
    reserved = readSyncStatus({ root, env }).crew_delivery?.candidate
    return { status: 128, stderr: "Authentication failed", stdout: "" }
  })
  assert.deepEqual(reserved.commits, [head])
  assert.equal(git(root, "for-each-ref", "refs/desk/crew-replays"), "")
  assert.equal(blocked.reason, "auth_failed")
  assert.equal(blocked.unpushed, 1)
  assert.equal((await statusOf(root, env)).unpushed, 1)
  assert.equal(remote("rev-parse", "main"), before)
  assert.equal(readSyncStatus({ root, env }).publication.merge, publication.merge)
  assert.equal(deskPushNote({ root, env, note: "queued" }).desk_unpushed, 1)
  assert.equal(blocked.recover, `${head}:${before}`)
  assert.equal((await pushCli(root, env, { recover: blocked.recover })).code, 1)
  assert.equal(deliver({ root, env }).state, "delivered")
  assert.equal((await statusOf(root, env)).unpushed, null)
  assert.equal((await work()).result, "behind")
  assert.equal((await statusOf(root, env)).unpushed, 0)
  assert.equal(remote("show", `main:${other}`), "New")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(git(root, "show", `:${heldFile}`), "Staged")
  assert.equal(readFileSync(join(root, heldFile), "utf8"), "Editing")
})

test("a new save cannot turn an unverified Crew prefix into permission to publish (#3287)", async () => {
  const { root, env, publication, work, remote, local, onto } = await publishedCrew()
  const head = local(other, "New")
  const before = remote("rev-parse", "main")
  for (const change of [{ pending_checks: true }, { base: "other" }, { merge: onto }, { merge: head }, { head }, { head: "f".repeat(40) }, { source_head: null }]) {
    updateSyncStatus(root, env, { publication: { ...publication, ...change } })
    if (change.pending_checks) assert.match(deskPushNote({ root, env, note: "queued" }).desk_note, /only on this machine/u)
    const result = await work((cmd, args, opts) => {
      assert.ok(!args.includes("push") && !args.includes("cherry-pick"))
      return spawnSync(cmd, args, opts)
    })
    assert.equal(result.reason, "publication_unverified")
    assert.equal(result.recover, undefined)
  }
  updateSyncStatus(root, env, { publication })
  const partial = (cmd, args, opts) => args.includes(`${publication.head}..${head}`) && args.includes("--raw")
    ? { status: 0, stdout: "" } : spawnSync(cmd, args, opts)
  assert.equal(catchUpBehind({ root, env, spawnGit: partial }).reason, "publication_unverified")
  updateSyncStatus(root, env, { crew_delivery: { prefix: publication, head, target: head, commits: [head] } })
  assert.equal(catchUpBehind({ root, env }).reason, "publication_unverified")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(remote("rev-parse", "main"), before)
})

test("a new edit to a published Crew card goes through the ordinary card merge without replaying the drafts (#3287)", async () => {
  const { root, env, peer, work, local, remote } = await publishedCrew()
  save(peer, mine, "Reviewed\nPeer edit\n")
  git(peer, "push", "-q")
  write(root, heldFile, "Other writer")
  const head = local(mine, "Reviewed\nMy edit\n")
  assert.equal((await work()).result, "behind")
  const merged = remote("show", `main:${mine}`)
  assert.match(merged, /Peer edit/u)
  assert.match(merged, /My edit/u)
  assert.doesNotMatch(merged, /Draft/u)
  const published = remote("rev-parse", "main")
  assert.equal((await work()).result, "behind")
  assert.equal(remote("rev-parse", "main"), published)
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(readSyncStatus({ root, env }).unpushed, 0)
})

for (const stop of ["after acceptance", "with a lost response", "before sending"]) test(`a direct Crew replay can restart ${stop} without restoring an older card (#3287 R3c)`, async () => {
  const { root, env, peer, local, work, remote } = await publishedCrew()
  const before = save(peer, mine, "Reviewed\nPeer edit\n")
  git(peer, "push", "-q")
  write(root, heldFile, "Someone staged this")
  git(root, "add", heldFile)
  write(root, heldFile, "Someone edited this")
  const first = local(mine, "Reviewed\nMy edit\n")
  let prepared
  let sent
  const stopWorker = () => deliver({ root, env, spawnGit(cmd, args, opts) {
    if (!args.includes("push")) return spawnSync(cmd, args, opts)
    prepared = readSyncStatus({ root, env }).crew_delivery
    sent = args.at(-1).split(":")[0]
    if (stop !== "before sending") assert.equal(spawnSync(cmd, args, opts).status, 0)
    if (stop === "with a lost response") return { status: null, signal: "SIGTERM", stdout: "", stderr: "connection lost" }
    throw new Error("worker interrupted")
  } })
  if (stop === "with a lost response") assert.equal(stopWorker().state, "failed")
  else assert.throws(stopWorker, /worker interrupted/u)
  assert.equal(git(root, "rev-parse", "HEAD"), first)
  if (stop !== "before sending") {
    assert.equal(remote("rev-parse", "main"), sent)
    const combined = remote("show", `main:${mine}`)
    assert.match(combined, /Peer edit/u)
    assert.match(combined, /My edit/u)
    git(peer, "pull", "--ff-only", "-q")
    save(peer, mine, "Newer than both edits")
    git(peer, "push", "-q")
  } else {
    assert.equal(remote("rev-parse", "main"), before)
    save(peer, "elsewhere.md", "Changed before restart")
    git(peer, "push", "-q")
    git(root, "fetch", "-q")
    const unreadable = (cmd, args, opts) => args.includes("merge-base") && args.includes(sent)
      ? { status: 128, stdout: "", stderr: "history unreadable" } : spawnSync(cmd, args, opts)
    assert.equal(catchUpBehind({ root, env, spawnGit: unreadable }).reason, "publication_unverified")
  }
  const next = local(other, "Later save")
  const picks = []
  const resumed = await work((cmd, args, opts) => {
    if (args.includes("--allow-empty-message")) picks.push(args.at(-1))
    return spawnSync(cmd, args, opts)
  })
  assert.equal(resumed.result, "behind", JSON.stringify(resumed))
  if (stop !== "before sending") {
    assert.equal(remote("show", `main:${mine}`), "Newer than both edits")
    assert.deepEqual(picks, [next])
  } else {
    assert.match(remote("show", `main:${mine}`), /My edit/u)
    assert.match(remote("show", `main:${mine}`), /Peer edit/u)
    assert.equal(remote("show", "main:elsewhere.md"), "Changed before restart")
  }
  assert.equal(prepared?.candidate?.head, sent)
  assert.deepEqual(prepared.candidate.commits, [first])
  assert.equal(remote("show", `main:${other}`), "Later save")
  assert.equal(git(root, "rev-parse", "HEAD"), next)
  assert.equal(git(root, "show", `:${heldFile}`), "Someone staged this")
  assert.equal(readFileSync(join(root, heldFile), "utf8"), "Someone edited this")
  assert.equal(readSyncStatus({ root, env }).unpushed, 0)
  write(root, heldFile, `Original ${heldFile}`)
  git(root, "add", heldFile)
  assert.equal((await work()).result, "ok")
  assert.equal(git(root, "rev-parse", "HEAD"), remote("rev-parse", "main"))
  assert.equal(git(root, "for-each-ref", "refs/desk/crew-replays"), "")
})

test("a worker verifies a direct push with a lost reply and desk_status never reuses its count for the next reservation (#3287 R3c R7d)", async () => {
  const { root, env, peer, work, local, remote } = await publishedCrew()
  write(root, heldFile, "Draft")
  save(peer, mine, "Peer")
  git(peer, "push", "-q")
  local(mine, "Local")
  let accepted
  const interrupted = deliver({ root, env, spawnGit(cmd, args, opts) {
    const result = spawnSync(cmd, args, opts)
    if (!args.includes("push")) return result
    assert.equal(result.status, 0)
    accepted = remote("rev-parse", "main")
    return { ...result, error: { code: "ETIMEDOUT" } }
  } })
  assert.equal(interrupted.state, "failed")
  assert.equal(readSyncStatus({ root, env }).crew_delivery.candidate.merge, undefined)
  git(peer, "pull", "--ff-only", "-q")
  const later = save(peer, mine, "Newest teammate edit")
  git(peer, "push", "-q")
  const resumed = await work((cmd, args, opts) => {
    assert.ok(!args.includes("push") && !args.includes("cherry-pick"))
    return spawnSync(cmd, args, opts)
  })
  assert.equal(resumed.result, "behind")
  assert.equal(remote("rev-parse", "main"), later)
  assert.equal(readSyncStatus({ root, env }).crew_delivery.candidate.merge, accepted)
  assert.equal(readSyncStatus({ root, env }).unpushed, 0)
  assert.equal((await statusOf(root, env)).unpushed, 0)
  const { crew_delivery, checkout } = readSyncStatus({ root, env })
  updateSyncStatus(root, env, { crew_delivery: { ...crew_delivery, candidate: { ...crew_delivery.candidate, head: later } } })
  assert.equal((await statusOf(root, env)).unpushed, null)
  updateSyncStatus(root, env, { crew_delivery: { ...crew_delivery, candidate: { ...crew_delivery.candidate, merge: later } } })
  assert.equal(catchUpBehind({ root, env }).reason, "publication_unverified")
  assert.equal((await statusOf(root, env)).unpushed, null)
  updateSyncStatus(root, env, { crew_delivery })

  const next = local(other, "New save")
  assert.equal((await statusOf(root, env)).unpushed ?? null, null)
  assert.throws(() => deliver({ root, env, spawnGit(cmd, args, opts) {
    if (args.includes("push")) throw new Error("Stopped after reservation")
    return spawnSync(cmd, args, opts)
  } }), /Stopped after reservation/u)
  assert.equal(readSyncStatus({ root, env }).crew_delivery.head, next)
  assert.equal(remote("ls-tree", "main", other), "")
  const reserved = await statusOf(root, env)
  assert.equal(reserved.unpushed, null, JSON.stringify(reserved))
  assert.equal((await work()).result, "behind")
  assert.equal(remote("show", `main:${other}`), "New save")
  assert.equal(remote("show", `main:${mine}`), "Newest teammate edit")
  assert.equal(readFileSync(join(root, heldFile), "utf8"), "Draft")
  assert.equal((await statusOf(root, env)).unpushed, 0)
  // A stale checkout or the interval before a partial push records its block
  // cannot vouch for this candidate's count either.
  for (const previous of [checkout, { state: "behind", reason: "skipped_commits" }]) {
    updateSyncStatus(root, env, { checkout: previous })
    assert.equal((await statusOf(root, env)).unpushed, null)
  }
})

test("an uncertain direct send stays pinned until a fresh fetch checks it (#3287 R3c)", async () => {
  const { root, env, work, local, remote } = await publishedCrew()
  const head = local(other, "Waiting")
  const before = remote("rev-parse", "main")
  const blocked = await runPushWorker({ root, env, retryDelaysMs: [], debounceMs: 0, fileProblem: () => assert.fail("do not file"),
    spawnGit: (cmd, args, opts) => args.includes("push")
      ? { status: null, stdout: "", stderr: "lost reply", signal: "SIGTERM" } : spawnSync(cmd, args, opts) })
  assert.equal(blocked.result, "blocked")
  assert.equal(blocked.unpushed, null)
  assert.equal((await statusOf(root, env)).unpushed, null)
  assert.equal(blocked.recover, undefined)
  const candidate = readSyncStatus({ root, env }).crew_delivery.candidate
  assert.deepEqual(candidate.commits, [head])
  assert.equal(candidate.merge, undefined)
  assert.equal(git(root, "for-each-ref", "--format=%(objectname)", "refs/desk/crew-replays"), candidate.head)
  assert.equal(remote("rev-parse", "main"), before)
  const premature = await pushCli(root, env, { recover: `${head}:${before}` })
  assert.equal(premature.code, 1, premature.output)
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  local("later.md", "Queued after interruption")
  const attempts = []
  const resumed = await work((cmd, args, opts) => {
    if (args.includes("push")) attempts.push(readSyncStatus({ root, env }).crew_delivery.candidate)
    return spawnSync(cmd, args, opts)
  })
  assert.equal(resumed.result, "ok")
  assert.deepEqual(attempts[0], candidate, "the original send may still be in flight")
  assert.equal(attempts.length, 2)
  assert.equal(remote("show", `main:${other}`), "Waiting")
  assert.equal(remote("show", "main:later.md"), "Queued after interruption")
  assert.equal(git(root, "for-each-ref", "refs/desk/crew-replays"), "")
})

test("a stale direct retry keeps the other worker's pin, and a missing pin stops the next retry (#3287)", async () => {
  const { root, env, local, remote } = await publishedCrew()
  const head = local(other, "Waiting")
  assert.throws(() => deliver({ root, env, spawnGit(cmd, args, opts) {
    if (args.includes("push")) throw new Error("Interrupted")
    return spawnSync(cmd, args, opts)
  } }), /Interrupted/u)
  const { crew_delivery } = readSyncStatus({ root, env })
  const { candidate } = crew_delivery
  const winner = { ...crew_delivery, attempt: "another worker" }
  const retry = () => deliver({ root, env, spawnGit(cmd, args, opts) {
    if (args.includes("merge-base") && args.includes(candidate.head)) updateSyncStatus(root, env, { crew_delivery: winner })
    assert.ok(!args.includes("push"))
    return spawnSync(cmd, args, opts)
  } })
  assert.equal(retry().reason, "publication_unverified")
  assert.deepEqual(readSyncStatus({ root, env }).crew_delivery, winner)
  const pin = git(root, "for-each-ref", "--format=%(refname)", "refs/desk/crew-replays")
  assert.match(pin, /^refs\/desk\/crew-replays\/[a-f0-9]+$/u)
  git(root, "update-ref", "-d", pin, candidate.head)
  assert.equal(retry().reason, "publication_unverified")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(remote("ls-tree", "main", other), "")
})

test("a newer partial publication prevents a stale direct reservation and push (#3287 R3c)", async () => {
  const { root, env, work, local, remote } = await publishedCrew()
  const before = remote("rev-parse", "main")
  local(other, "Waiting")
  const winner = { blocked: true, reason: "admission_blocked", unpushed: 3, partial_delivery: true, quarantine: { paths: ["held"] } }
  const result = await work((cmd, args, opts) => {
    if (args.includes("--allow-empty-message")) updateSyncStatus(root, env, winner)
    return spawnSync(cmd, args, opts)
  })
  assert.equal(remote("rev-parse", "main"), before)
  assert.equal(result.reason, winner.reason)
  assert.equal(result.unpushed, 3)
  assert.equal(readSyncStatus({ root, env }).crew_delivery, undefined)
  assert.deepEqual(readSyncStatus({ root, env }).quarantine, winner.quarantine)
  assert.equal(git(root, "for-each-ref", "refs/desk/crew-replays"), "")
})

test("a changed branch can already contain part of an unsent direct batch (#3287 R3c)", async () => {
  const { root, env, peer, work, local, remote } = await publishedCrew()
  const first = local(other, "Manual")
  const pending = local("later.md", "Waiting")
  assert.throws(() => deliver({ root, env, spawnGit(cmd, args, opts) {
    if (args.includes("push")) throw new Error("before push")
    return spawnSync(cmd, args, opts)
  } }), /before push/u)
  const { crew_delivery } = readSyncStatus({ root, env })
  updateSyncStatus(root, env, { crew_delivery: { ...crew_delivery, head: first } })
  assert.equal(catchUpBehind({ root, env }).reason, "publication_unverified")
  updateSyncStatus(root, env, { crew_delivery })
  write(peer, other, "Manual")
  git(peer, "add", other)
  git(peer, "commit", "-qm", "Publish the first change by hand")
  save(peer, other, "Updated by teammate")
  git(peer, "push", "-q")
  const picks = []
  const resumed = await work((cmd, args, opts) => {
    if (args.includes("--allow-empty-message")) picks.push(args.at(-1))
    return spawnSync(cmd, args, opts)
  })
  assert.equal(resumed.result, "ok")
  assert.deepEqual(picks, [pending])
  assert.equal(remote("show", `main:${other}`), "Updated by teammate")
  assert.equal(remote("show", "main:later.md"), "Waiting")
  assert.equal(git(root, "for-each-ref", "refs/desk/crew-replays"), "")
})

test("a lost direct push race rechecks the latest branch before retrying (#3287 R3c)", async () => {
  const { root, peer, local, work, remote } = await publishedCrew()
  local(other, "New")
  let pushes = 0
  const result = await work((cmd, args, opts) => {
    if (args.includes("push") && ++pushes === 1) {
      save(peer, mine, "Teammate won")
      git(peer, "push", "-q")
    }
    return spawnSync(cmd, args, opts)
  })
  assert.equal(result.result, "ok", JSON.stringify(result))
  assert.equal(pushes, 2)
  assert.equal(remote("show", `main:${mine}`), "Teammate won")
  assert.equal(remote("show", `main:${other}`), "New")
  assert.equal(git(root, "for-each-ref", "refs/desk/crew-replays"), "")
})

test("a refused retry cannot disprove a direct send whose reply was lost (#3287 R3c)", async () => {
  const { peer, work, local, remote } = await publishedCrew()
  save(peer, mine, "Peer")
  git(peer, "push", "-q")
  local(mine, "Local")
  let sent = false
  const result = await work((cmd, args, opts) => {
    const pushed = spawnSync(cmd, args, opts)
    if (!args.includes("push") || sent) return pushed
    assert.equal(pushed.status, 0)
    sent = true
    git(peer, "pull", "--ff-only", "-q")
    save(peer, mine, "Newest")
    git(peer, "push", "-q")
    return { status: 128, stdout: "", stderr: "unexpected disconnect" }
  })
  assert.equal(result.result, "ok")
  assert.equal(remote("show", `main:${mine}`), "Newest")
})

test("a stale refusal cannot release the proof another direct attempt still needs (#3287 R3c)", async () => {
  const { root, env, work, local, remote, peer } = await publishedCrew()
  save(peer, mine, "Teammate")
  git(peer, "push", "-q")
  local(mine, "New edit")
  let accepted
  const second = () => deliver({ root, env, spawnGit(cmd, args, opts) {
    const result = spawnSync(cmd, args, opts)
    if (!args.includes("push")) return result
    assert.equal(result.status, 0)
    accepted = remote("rev-parse", "main")
    throw new Error("second reply lost")
  } })
  deliver({ root, env, spawnGit(cmd, args, opts) {
    if (!args.includes("push")) return spawnSync(cmd, args, opts)
    assert.throws(second, /second reply lost/u)
    return { status: 128, stdout: "", stderr: "Authentication failed" }
  } })
  assert.ok(accepted)
  assert.equal(readSyncStatus({ root, env }).crew_delivery.candidate?.head, accepted)
  git(peer, "pull", "--ff-only", "-q")
  save(peer, mine, "Newest")
  git(peer, "push", "-q")
  assert.equal((await work()).result, "ok")
  assert.equal(remote("show", `main:${mine}`), "Newest")
  assert.equal(git(root, "for-each-ref", "refs/desk/crew-replays"), "")
})

test("a missing record in the squash never authorizes publishing the tail or recovering a different tip (#3287)", async () => {
  const { root, env, work, local, remote } = await publishedCrew({ record: false })
  const head = local(other, "Waiting")
  const before = remote("rev-parse", "main")
  const result = await work()
  assert.equal(result.reason, "publication_unverified")
  assert.equal(result.recover, `${head}:${before}`)
  const held = catchUpBehind({ root, env })
  assert.ok(held.recovery.commits.includes(head))
  assert.ok(held.recovery.files.includes(other))
  assert.equal(remote("rev-parse", "main"), before)
})

test("patch equivalence cannot hide a different Crew save or authorize replay (#3287)", async () => {
  const { root, env, peer, work, local, remote } = await publishedCrew({ drafts: ["Reviewed"] })
  const head = local(other, "Different  spaces")
  const before = save(peer, other, "Different spaces")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  const held = await work()
  assert.equal(held.reason, "publication_unverified")
  assert.equal(held.unpushed, null)
  assert.deepEqual(catchUpBehind({ root, env }).recovery.commits, [head])
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(remote("rev-parse", "main"), before)
  const final = finalUnpushedCheck({ root, env })
  assert.equal(final.state, "unpushed")
  assert.match(final.diagnostic, /could not verify/u)
  assert.equal(readSyncStatus({ root, env }).unpushed, null)
  assert.equal((await statusOf(root, env)).error, held.detail)
})

test("a reachable checkpoint alone cannot erase a local save (#3287 R1)", async () => {
  const { root, env, publication, local, remote, peer } = await publishedCrew()
  const head = local(other, "Only local")
  updateSyncStatus(root, env, { crew_delivery: { prefix: publication, head, target: publication.merge, commits: [head] } })
  const held = catchUpBehind({ root, env })
  assert.equal(held.reason, "publication_unverified")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(git(root, "show", `HEAD:${other}`), "Only local")
  assert.equal(remote("ls-tree", "main", other), "")
  const onto = remote("rev-parse", "main")
  write(peer, other, "Different bytes")
  git(peer, "add", other)
  git(peer, "commit", "-qm", `Other edit\n\n(cherry picked from commit ${head})`)
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  const merge = remote("rev-parse", "main")
  const candidate = { head: merge, onto, merge, commits: [head] }
  updateSyncStatus(root, env, { crew_delivery: { prefix: publication, head, target: onto, batches: [], candidate } })
  assert.equal(catchUpBehind({ root, env }).reason, "publication_unverified")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  for (const invalid of [{ commits: [] }, { head: "f".repeat(40) }, { commits: [publication.head] }]) {
    updateSyncStatus(root, env, { crew_delivery: { prefix: publication, head, target: onto, batches: [], candidate: { ...candidate, ...invalid } } })
    assert.equal(catchUpBehind({ root, env }).reason, "publication_unverified")
    assert.equal(git(root, "rev-parse", "HEAD"), head)
  }
})

test("a repeated upstream edit cannot identify which Crew save reached main after a squash (#3287)", async () => {
  const { root, env, peer, local } = await publishedCrew()
  const head = local(other, "Same")
  save(peer, other, "Same")
  git(peer, "rm", "-q", other)
  git(peer, "commit", "-qm", "Undo")
  const target = save(peer, other, "Same")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  const result = publishedCrewBatch({ root, env, git: runner(spawnSync, root), head, target, branch: "main", delivered: [] })
  assert.equal(result.reason, "publication_unverified")
  assert.deepEqual(result.recovery.commits, [head])
})

test("a hand-published change undone before a later delivery cannot prove the next local save (#3287 R2)", async () => {
  const { root, env, peer, local, remote, work } = await publishedCrew()
  save(peer, "x", "New X")
  git(peer, "rm", "-q", "x")
  git(peer, "commit", "-qm", "Remove X")
  git(peer, "push", "-q")
  write(root, heldFile, "Hold")
  local(other, "B")
  assert.equal((await work()).result, "behind")
  const head = local("x", "New X")
  write(root, heldFile, `Original ${heldFile}`)
  const result = await work()
  assert.equal(result.reason, "publication_unverified")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(remote("ls-tree", "main", "x"), "")
  assert.deepEqual(catchUpBehind({ root, env }).recovery.commits, [head])
})

test("a source trailer cannot turn a conflicting non-card into an allowed resolution (#3287 R1b)", async () => {
  const { root, peer, env, local, publication } = await publishedCrew()
  const head = local("x.txt", "My version")
  const onto = save(peer, "x.txt", "Peer version")
  write(peer, "x.txt", "Unrelated edit")
  git(peer, "commit", "-qam", `Edit\n\n(cherry picked from commit ${head})`)
  const merge = git(peer, "rev-parse", "HEAD")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  updateSyncStatus(root, env, { crew_delivery: { prefix: publication, head, target: onto, batches: [],
    candidate: { head: merge, onto, merge, commits: [head] } } })
  assert.equal(catchUpBehind({ root, env }).reason, "publication_unverified")
  assert.equal(git(root, "show", "HEAD:x.txt"), "My version")
})

test("a replay missing a pick cannot reserve both Crew saves (#3287)", async () => {
  const { root, local, publication } = await publishedCrew()
  const first = local(other, "First")
  const second = local("later.md", "Second")
  const replay = { head: first, replayed: [first, second], empty: [] }
  assert.equal(pinCrewReplay(runner(spawnSync, root), publication.head, replay), null)
  assert.equal(git(root, "for-each-ref", "refs/desk/crew-replays"), "")
})

test("a Crew replay that Git cannot pin stays local without any branch push (#3287 R3b)", async () => {
  const { root, work, local, remote } = await publishedCrew()
  const head = local(other, "Only local")
  const before = remote("rev-parse", "main")
  const result = await work((cmd, args, opts) => {
    if (args.includes("update-ref") && args.some(arg => arg.startsWith("refs/desk/crew-replays/")))
      return { status: 1, stdout: "", stderr: "ref write failed" }
    assert.ok(!args.includes("push"))
    return spawnSync(cmd, args, opts)
  })
  assert.equal(result.reason, "publication_unverified")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(remote("rev-parse", "main"), before)
})

function bundle(peer, file, bytes) {
  write(peer, file, bytes)
  write(peer, "bundle.txt", "Also published")
  git(peer, "add", file, "bundle.txt")
  git(peer, "commit", "-qm", "Publish several files")
}

test("a newer hand-published edit keeps a bundled draft out of replay (#3287 R2b)", async () => {
  const { root, env, peer, local, work, remote } = await publishedCrew()
  const draft = local(mine, "Draft again")
  local(mine, "Reviewed again")
  const unrelated = local(other, "Independent")
  bundle(peer, mine, "Draft again")
  save(peer, mine, "Reviewed again")
  git(peer, "push", "-q")
  const sync = await syncWorkspace({ root, env, scheduleDelivery: () => {} })
  assert.equal(sync.unpushed.count, 2)
  const picks = []
  const result = await work((cmd, args, opts) => {
    if (args.includes("--allow-empty-message")) picks.push(args.at(-1))
    return spawnSync(cmd, args, opts)
  })
  assert.deepEqual(picks, [unrelated])
  assert.equal(result.reason, "publication_unverified")
  assert.equal(remote("show", `main:${mine}`), "Reviewed again")
  assert.equal(remote("show", `main:${other}`), "Independent")
  assert.deepEqual(catchUpBehind({ root, env }).recovery.commits, [draft])
})

test("a bundled save and a real pick leave later Crew saves deliverable (#3287 R6b)", async () => {
  const { root, env, peer, local, work, remote } = await publishedCrew()
  write(root, heldFile, "Hold")
  local(other, "Hand-published")
  local("new.md", "New")
  bundle(peer, other, "Hand-published")
  git(peer, "push", "-q")
  const before = remote("rev-parse", "main")
  const result = await work()
  assert.equal(result.result, "behind", JSON.stringify(result))
  assert.equal(finalUnpushedCheck({ root, env }).state, "clean")
  local("later.md", "Later")
  assert.equal((await work()).result, "behind")
  assert.equal(remote("show", "main:later.md"), "Later")
  assert.equal(remote("show", "main:new.md"), "New")
  assert.equal(remote("show", `main:${other}`), "Hand-published")
  assert.equal(remote("rev-list", "--count", `${before}..main`), "2")
  assert.equal(readFileSync(join(root, heldFile), "utf8"), "Hold")
})

test("an empty pick cannot be acknowledged if its files cannot be compared (#3287 R6b)", async () => {
  const { root, peer, local, work, remote } = await publishedCrew()
  const head = local(other, "Same")
  bundle(peer, other, "Same")
  git(peer, "push", "-q")
  const before = remote("rev-parse", "main")
  const result = await work((cmd, args, opts) => args.includes("diff-tree") && args.includes("-t") && args.at(-1) === "HEAD"
    ? { status: 1, stdout: "", stderr: "missing tree" } : spawnSync(cmd, args, opts))
  assert.equal(result.result, "blocked")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(remote("rev-parse", "main"), before)
})

test("a bundled no-op alone is verified before a later save, even if the peer edits it again (#3287 R6b)", async () => {
  const { root, env, peer, local, work, remote } = await publishedCrew()
  write(root, heldFile, "Hold")
  local(other, "Same")
  bundle(peer, other, "Same")
  git(peer, "push", "-q")
  const before = remote("rev-parse", "main")
  assert.equal((await work()).result, "behind")
  assert.equal(remote("rev-parse", "main"), before)
  save(peer, other, "Peer changed this")
  git(peer, "push", "-q")
  local("later.md", "Also publish this")
  assert.equal((await work()).result, "behind")
  assert.equal(remote("show", `main:${other}`), "Peer changed this")
  assert.equal(remote("show", "main:later.md"), "Also publish this")
  assert.equal(finalUnpushedCheck({ root, env }).state, "clean")
})

test("checking a dirty Crew with many published batches takes a bounded number of Git calls (#3287 R3b)", async t => {
  const { root, env, local, work, remote } = await publishedCrew()
  write(root, heldFile, "Hold")
  const calls = []
  for (let n = 1; n <= 6; n++) {
    local(other, `Save ${n}`)
    assert.equal((await work()).result, "behind")
    if (n === 1 || n === 6) {
      let reads = 0
      const queue = catchUpBehind({ root, env, inspectOnly: true, spawnGit(cmd, args, opts) {
        reads++
        return spawnSync(cmd, args, opts)
      } })
      assert.equal(queue, "published")
      calls.push(reads)
    }
  }
  t.diagnostic(`Git calls for one and six batches: ${calls}`)
  assert.ok(calls[1] <= calls[0] + 1)
  assert.equal(remote("show", `main:${other}`), "Save 6")
  write(root, heldFile, `Original ${heldFile}`)
  assert.equal((await work()).result, "ok")
  assert.equal(git(root, "for-each-ref", "refs/desk/crew-replays"), "")
})

test("a conflict posted while counting a failed push cannot replace another worker's newer block (#3287 R5)", async () => {
  const { root, env, local, work } = await publishedCrew()
  local(other, "Waiting")
  let refused = false
  let raced = false
  const newer = { blocked: true, reason: "conflict", paths: ["late"], unpushed: 3, error: "Another worker",
    publication: { head: "other" }, quarantine: { paths: ["late"] }, partial_delivery: true }
  const result = await work((cmd, args, opts) => {
    if (args.includes("push")) {
      refused = true
      return { status: 128, stdout: "", stderr: "Authentication failed" }
    }
    if (refused && !raced && args.includes("--raw")) {
      raced = true
      updateSyncStatus(root, env, newer)
    }
    return spawnSync(cmd, args, opts)
  })
  assert.ok(raced)
  const after = readSyncStatus({ root, env })
  for (const [key, value] of Object.entries(newer)) assert.deepEqual(after[key], value, key)
  assert.equal(result.reason, "conflict")
})

test("a later recovery hold does not replace a newer block or offer its obsolete pair (#3287 R5)", async () => {
  const { root, env, work, local } = await publishedCrew({ record: false })
  local(other, "New")
  let raced = false
  const result = await work((cmd, args, opts) => {
    if (!raced && args.includes("--raw")) {
      raced = true
      updateSyncStatus(root, env, { blocked: true, reason: "auth_failed", unpushed: 4, error: "Another worker" })
    }
    return spawnSync(cmd, args, opts)
  })
  assert.ok(raced)
  assert.equal(result.reason, "auth_failed")
  assert.equal(result.recover, undefined)
  assert.equal(readSyncStatus({ root, env }).error, "Another worker")
})

test("recovery and session end count only the undo after a verified delivery (#3287 R6)", async () => {
  const { root, env, local, work, remote } = await publishedCrew()
  write(root, heldFile, "Hold")
  local(other, "Added")
  assert.equal((await work()).result, "behind")
  git(root, "rm", "-q", other)
  git(root, "commit", "-qm", "Undo")
  const undo = git(root, "rev-parse", "HEAD")
  recordToolCommit(root, env, undo)
  const queue = catchUpBehind({ root, env })
  assert.deepEqual(queue.recovery.commits, [undo])
  assert.equal(deskPushNote({ root, env, note: "queued" }).desk_unpushed, 1)
  assert.match(finalUnpushedCheck({ root, env }).diagnostic, /1 local commit/u)
  assert.equal((await work()).result, "behind")
  assert.equal(remote("ls-tree", "main", other), "")
  assert.equal(finalUnpushedCheck({ root, env }).state, "clean")
  const { crew_delivery } = readSyncStatus({ root, env })
  for (const command of ["for-each-ref", "--diff-merges=first-parent"]) {
    const missing = (cmd, args, opts) => args.includes(command) ? { status: 1, stdout: "", stderr: "missing proof" } : spawnSync(cmd, args, opts)
    assert.equal(catchUpBehind({ root, env, spawnGit: missing }).reason, "publication_unverified")
  }
  updateSyncStatus(root, env, { crew_delivery: { ...crew_delivery, head: crew_delivery.batches[0].commits[0] } })
  assert.equal(catchUpBehind({ root, env }).reason, "publication_unverified")
})

test("the CLI distinguishes verified publication from an unchanged checkout and a save explains its block (#3287 R7)", async () => {
  const { root, env, local, remote } = await publishedCrew()
  write(root, heldFile, "Hold")
  local(other, "New")
  updateSyncStatus(root, env, { blocked: true, reason: "auth_failed" })
  const note = deskPushNote({ root, env, note: "queued" })
  assert.match(note.desk_note, /credentials/u)
  assert.match(note.desk_note, /retry|retries/u)
  const result = await pushCli(root, env)
  assert.equal(result.code, 1)
  assert.match(result.output, /published.*checkout is still behind/iu)
  assert.equal(remote("show", `main:${other}`), "New")
  const status = await statusOf(root, env)
  assert.equal(status.unpushed, 0)
  assert.equal(status.checkout.state, "behind")
  assert.equal(readFileSync(join(root, heldFile), "utf8"), "Hold")
})

test("a stale delivered list cannot make a new Crew save look published (#3287)", async () => {
  const { root, env, work, local, remote } = await publishedCrew({ drafts: ["Reviewed"] })
  const head = local(other, "Not on the remote")
  updateSyncStatus(root, env, { delivered: [head] })
  const note = deskPushNote({ root, env, note: "queued" })
  assert.equal(note.desk_unpushed, 1)
  assert.equal(note.desk_push_blocked, undefined)
  assert.equal((await work()).result, "ok")
  assert.equal(remote("show", `main:${other}`), "Not on the remote")
})

test("reading a waiting count never advances a Crew checkout or clears its record (#3287)", async () => {
  const { root, env, peer, work } = await publishedCrew()
  assert.equal((await work()).result, "ok")
  const head = git(root, "rev-parse", "HEAD")
  save(peer, mine, "Remote")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  const before = readSyncStatus({ root, env })
  deskPushNote({ root, env, note: "queued" })
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(readFileSync(join(root, mine), "utf8"), "Reviewed")
  assert.deepEqual(readSyncStatus({ root, env }), before)
})

for (const blocked of [false, true]) test(`a newer publication record survives the worker that delivered a Crew tail (blocked: ${blocked}) (#3287)`, async () => {
  const { root, env, work, local, remote, publication } = await publishedCrew()
  local(other, "Waiting")
  const newer = { ...publication, url: "https://github.example/example/team/pull/3" }
  const result = await work((cmd, args, opts) => {
    if (args.includes("push")) updateSyncStatus(root, env, { publication: newer, blocked, reason: "auth_failed", unpushed: 4 })
    return spawnSync(cmd, args, opts)
  })
  assert.equal(remote("show", `main:${other}`), "Waiting")
  if (blocked) {
    assert.equal(result.reason, "auth_failed")
    assert.equal(result.unpushed, 4)
  } else assert.equal(result.result, "ok")
  assert.deepEqual(readSyncStatus({ root, env }).publication, newer)
})

async function protectedCrew() {
  const fixture = await publishedCrew()
  const { root, env, peer, remote } = fixture
  save(peer, ".desk/publication.json", JSON.stringify({ schema_version: 1, mode: "pull-request", required_checks: ["policy"] }))
  save(peer, mine, "Teammate")
  git(peer, "push", "-q")
  write(root, heldFile, "In progress")
  let receipt
  let pushes = 0
  const staged = []
  const calls = []
  const merge = (method = "--squash") => {
    git(peer, "fetch", "-q", "origin", `desk/publish/${receipt.headRefOid}`)
    git(peer, "merge", method, "--no-commit", "-q", "FETCH_HEAD")
    git(peer, "commit", "-qm", "Merge publication")
    git(peer, "push", "-q")
    receipt = { ...receipt, state: "MERGED", isDraft: false, mergeCommit: { oid: remote("rev-parse", "main") } }
  }
  const picks = []
  const standIn = (cmd, args, opts) => {
    if (cmd === "git") {
      if (args.includes("get-url")) return { status: 0, stdout: "https://github.example/example/team.git" }
      if (args.includes("--allow-empty-message")) picks.push(args.at(-1))
      if (!args.includes("push")) return spawnSync(cmd, args, opts)
      assert.match(args.at(-1), /^([0-9a-f]+):refs\/heads\/desk\/publish\/\1$/u)
      staged.push(readSyncStatus({ root, env }).crew_delivery?.candidate)
      const pushed = spawnSync(cmd, args, opts)
      const candidate = args.at(-1).split(":")[0]
      if (candidate === receipt?.headRefOid) return pushed
      pushes++
      receipt = { number: pushes, state: "OPEN", isDraft: true, headRefOid: candidate, baseRefName: "main", baseRefOid: remote("rev-parse", "main"),
        url: `https://github.example/example/team/pull/${pushes + 1}` }
      if (pushes > 1) merge()
      return pushed
    }
    assert.equal(cmd, "gh")
    calls.push(args.slice(0, 4))
    if (args.includes("list")) return { status: 0, stdout: JSON.stringify(args.includes("--head") ? [receipt] : []) }
    if (args.includes("view")) return { status: 0, stdout: JSON.stringify(receipt) }
    const ok = body => ({ status: 0, stdout: JSON.stringify(body) })
    if (args.some(arg => arg.includes("/rules/branches/"))) return ok([[]])
    if (args.some(arg => arg.endsWith("/branches/main"))) return ok({ protected: true, protection: { required_status_checks: { contexts: ["policy"] } } })
    if (args.some(arg => arg.includes("/status?"))) return ok([{ statuses: [{ context: "policy", state: "success" }] }])
    if (args.some(arg => arg.includes("/check-runs?"))) return ok([{ check_runs: [] }])
    if (args.includes("PUT")) {
      assert.ok(args.includes(`sha=${receipt.headRefOid}`))
      merge("--no-ff")
      return ok({ merged: true, sha: receipt.mergeCommit.oid })
    }
    if (args[0] === "label" || args.includes("POST") || args.includes("close")) return ok([])
    assert.ok(args.includes("DELETE"))
    return { status: 0 }
  }
  return { ...fixture, standIn, merge, picks, staged, calls, get receipt() { return receipt }, get pushes() { return pushes } }
}

test("a protected Crew settles a delayed squash and publishes later saves only through checked branches (#3287)", async () => {
  const fixture = await protectedCrew()
  const { root, env, peer, work, local, remote, standIn, merge, picks } = fixture
  const first = local(other, "First")
  const second = local(other, "Second")
  const blocked = await work(standIn)
  assert.equal(blocked.reason, "publication_blocked")
  assert.equal(blocked.unpushed, 2)
  assert.equal((await statusOf(root, env)).unpushed, 2)
  assert.deepEqual(picks, [first, second])
  const head = local("new.md", "Third")
  assert.equal((await statusOf(root, env)).unpushed, null)
  assert.equal(deskPushNote({ root, env, note: "queued" }).desk_unpushed, 3)
  assert.match(finalUnpushedCheck({ root, env }).diagnostic, /3 local commit/u)
  assert.equal((await statusOf(root, env)).unpushed, 3)
  const pending = readSyncStatus({ root, env })
  updateSyncStatus(root, env, { unmerged_saves: [], publication: { ...pending.publication, merge: pending.crew_delivery.target } })
  assert.equal(catchUpBehind({ root, env }).reason, "publication_unverified")
  const wrongMerge = save(peer, "unrelated.md", "Not the proposal")
  git(peer, "push", "-q")
  git(root, "fetch", "-q")
  updateSyncStatus(root, env, { crew_delivery: { ...pending.crew_delivery, candidate: { ...pending.crew_delivery.candidate, merge: wrongMerge } } })
  assert.equal(catchUpBehind({ root, env }).reason, "publication_unverified")
  updateSyncStatus(root, env, { unmerged_saves: pending.unmerged_saves, publication: pending.publication, crew_delivery: pending.crew_delivery })
  merge()
  assert.equal((await work(standIn)).result, "behind")
  assert.deepEqual(picks, [first, second, head])
  assert.equal(remote("show", `main:${mine}`), "Teammate")
  assert.equal(remote("show", `main:${other}`), "Second")
  assert.equal(remote("show", "main:new.md"), "Third")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(readSyncStatus({ root, env }).publication.source_head, head)
  assert.equal((await statusOf(root, env)).unpushed, 0)
  assert.equal(fixture.pushes, 2)
  write(root, heldFile, `Original ${heldFile}`)
  assert.equal((await work(standIn)).result, "ok")
  assert.equal(git(root, "rev-parse", "HEAD"), remote("rev-parse", "main"))
  assert.equal(fixture.pushes, 2)
})

test("desk_status waits for the worker to count skipped saves after a protected merge (#3287 R7e)", async () => {
  const { root, env, peer, work, local, remote, standIn, merge } = await protectedCrew()
  local(other, "Published")
  const first = await work((cmd, args, opts) => {
    if (cmd === "gh" && args.includes("list") && args.includes("--head")) merge()
    return standIn(cmd, args, opts)
  })
  assert.equal(first.result, "behind")
  assert.equal((await statusOf(root, env)).unpushed, 0)

  save(peer, "notes.txt", "Peer")
  git(peer, "push", "-q")
  local("later.md", "Independent")
  const conflict = local("notes.txt", "Local")
  // The PR tracker has saved the merge, but the worker hasn't recorded the skips.
  const delivered = deliver({ root, env, spawnGit: standIn })
  assert.equal(delivered.state, "delivered")
  assert.equal(remote("show", "main:later.md"), "Independent")
  assert.equal(remote("show", "main:notes.txt"), "Peer")
  assert.deepEqual(catchUpBehind({ root, env, inspectOnly: true }).pending, [conflict])
  const interrupted = await statusOf(root, env)
  assert.equal(interrupted.unpushed, null, JSON.stringify(interrupted))
  assert.equal((await work(standIn)).reason, "conflict")
  assert.equal((await statusOf(root, env)).unpushed, 1)
  updateSyncStatus(root, env, { unpushed: 0 })
  assert.equal((await statusOf(root, env)).unpushed, null)
  assert.equal(git(root, "rev-parse", "HEAD"), conflict)
  assert.equal(readFileSync(join(root, heldFile), "utf8"), "In progress")
})

test("a restart between protected publication and the worker's write cannot replay a squashed pair (#3287 R3)", async () => {
  const fixture = await protectedCrew()
  const { root, env, peer, work, local, remote, standIn, merge, picks, staged } = fixture
  const first = local(other, "Earlier draft")
  const second = local(other, "Reviewed")
  const publish = (cmd, args, opts) => {
    if (cmd === "gh" && args.includes("list") && args.includes("--head")) merge()
    return standIn(cmd, args, opts)
  }
  const result = deliver({ root, env, spawnGit: publish })
  assert.equal(result.state, "delivered")
  assert.equal(remote("show", `main:${other}`), "Reviewed")
  save(peer, other, "Newer team version")
  git(peer, "push", "-q")
  const next = local("later.md", "Later")
  const resumed = await work(standIn)
  assert.equal(resumed.result, "behind", JSON.stringify(resumed))
  assert.deepEqual(picks, [first, second, next])
  assert.equal(remote("show", `main:${other}`), "Newer team version")
  assert.equal(remote("show", "main:later.md"), "Later")
  assert.deepEqual(staged[0].commits, [first, second])
})

test("the squash receipt survives pruning the replay branch, then retires at catch-up (#3287 R3b)", async () => {
  const fixture = await protectedCrew()
  const { root, env, peer, local, work, remote, standIn, merge, picks } = fixture
  const first = local(other, "Draft")
  const second = local(other, "Reviewed")
  const published = deliver({ root, env, spawnGit(cmd, args, opts) {
    if (cmd === "gh" && args.includes("list") && args.includes("--head")) merge()
    return standIn(cmd, args, opts)
  } })
  assert.equal(published.state, "delivered")
  const candidate = fixture.receipt.headRefOid
  remote("update-ref", "-d", `refs/heads/desk/publish/${candidate}`, candidate)
  git(root, "fetch", "-q", "--prune")
  git(root, "reflog", "expire", "--expire=now", "--all")
  git(root, "gc", "--quiet", "--prune=now")
  save(peer, other, "Newer team edit")
  git(peer, "push", "-q")
  const next = local("later.md", "Later")
  const result = await work(standIn)
  assert.equal(result.result, "behind", JSON.stringify(result))
  assert.deepEqual(picks, [first, second, next])
  assert.equal(remote("show", `main:${other}`), "Newer team edit")
  assert.equal(remote("show", "main:later.md"), "Later")
  write(root, heldFile, `Original ${heldFile}`)
  assert.equal((await work(standIn)).result, "ok")
  assert.equal(readSyncStatus({ root, env }).crew_delivery, undefined)
  assert.equal(git(root, "for-each-ref", "refs/desk/crew-replays"), "")
})

for (const state of ["MERGED", "CLOSED", "wrong head"]) test(`a ${state} result during protected requalification preserves the exact receipt (#3287 R4b)`, async () => {
  const fixture = await protectedCrew()
  const { root, env, peer, work, local, remote, standIn, merge } = fixture
  const first = local(other, "First")
  assert.equal((await work(standIn)).reason, "publication_blocked")
  fixture.receipt.isDraft = false
  const current = fixture.receipt
  let refreshed = false
  const requalify = (cmd, args, opts) => {
    if (cmd === "gh" && args[1] === "view") {
      if (args[2] === String(current.number)) {
        if (state === "CLOSED") {
          save(peer, "different.md", "Moved")
          git(peer, "push", "-q")
          current.state = "CLOSED"
        } else merge()
        return { status: 0, stdout: JSON.stringify({ ...current, state: "OPEN", mergeStateStatus: "DIRTY" }) }
      }
      if (fixture.receipt.state !== "OPEN") {
        refreshed = true
        return { status: 0, stdout: JSON.stringify({ ...fixture.receipt, ...(state === "wrong head" ? { headRefOid: first } : {}) }) }
      }
    }
    return standIn(cmd, args, opts)
  }
  const result = await work(requalify)
  assert.ok(refreshed)
  if (state === "wrong head") {
    assert.equal(result.result, "blocked")
    assert.equal(git(root, "rev-parse", "HEAD"), first)
    assert.equal(fixture.pushes, 1)
    assert.equal(readSyncStatus({ root, env }).unmerged_saves.length, 1)
    assert.equal((await work(standIn)).result, "behind")
    assert.equal(fixture.pushes, 1)
    return
  }
  assert.equal(result.result, "behind", JSON.stringify(result))
  assert.equal(remote("show", `main:${other}`), "First")
  assert.equal(readSyncStatus({ root, env }).publication.source_head, first)
  assert.equal(fixture.pushes, state === "CLOSED" ? 2 : 1)
  write(root, heldFile, `Original ${heldFile}`)
  assert.equal((await work(standIn)).result, "ok")
  assert.equal(git(root, "for-each-ref", "refs/desk/crew-replays"), "")
})

test("pending checks do not replace a sibling's newer block during counting (#3287 R5b)", async () => {
  const fixture = await protectedCrew()
  const { root, env, work, local, standIn } = fixture
  const head = local(other, "Waiting")
  assert.equal((await work(standIn)).reason, "publication_blocked")
  fixture.receipt.isDraft = false
  let now = 0
  let raced = false
  const winner = { blocked: true, reason: "auth_failed", unpushed: 4, publication: { head }, error: "Another worker" }
  const result = await runPushWorker({ root, env, debounceMs: 0, publicationClock: { now: () => now, sleep: ms => { now += ms } },
    clock: { sleep: async ms => { assert.equal(ms, 0, "must not retry a stale pending check") } },
    spawnGit(cmd, args, opts) {
      if (cmd === "gh" && args.some(arg => arg.includes("/status?"))) return { status: 0, stdout: '[{"statuses":[]}]' }
      if (now && !raced && args.includes("--raw")) {
        raced = true
        updateSyncStatus(root, env, winner)
      }
      return standIn(cmd, args, opts)
    } })
  assert.ok(raced)
  assert.equal(result.reason, winner.reason)
  assert.equal(result.unpushed, winner.unpushed)
  assert.deepEqual(readSyncStatus({ root, env }).publication, winner.publication)
})

test("a sibling settling the same proposal during counting wins over stale pending checks (#3287 R5b)", async () => {
  const fixture = await protectedCrew()
  const { root, env, work, local, peer, standIn, merge } = fixture
  local(other, "Waiting")
  assert.equal((await work(standIn)).reason, "publication_blocked")
  fixture.receipt.isDraft = false
  let now = 0
  let raced = false
  const result = await runPushWorker({ root, env, debounceMs: 0, publicationClock: { now: () => now, sleep: ms => { now += ms } },
    clock: { sleep: async ms => { assert.equal(ms, 0, "must recheck a concurrent settlement before sleeping") } },
    spawnGit(cmd, args, opts) {
      if (cmd === "gh" && args.some(arg => arg.includes("/status?"))) return { status: 0, stdout: '[{"statuses":[]}]' }
      if (now && !raced && args.includes("--raw")) {
        raced = true
        merge()
        git(root, "fetch", "-q")
        const { publication, crew_delivery } = readSyncStatus({ root, env })
        const oid = git(peer, "rev-parse", "HEAD")
        updateSyncStatus(root, env, { blocked: false, reason: null, unmerged_saves: [], publication: { ...publication, merge: oid },
          crew_delivery: { ...crew_delivery, candidate: { ...crew_delivery.candidate, merge: oid } } })
      }
      return standIn(cmd, args, opts)
    } })
  assert.ok(raced)
  assert.equal(result.result, "behind")
  assert.equal(readSyncStatus({ root, env }).blocked, false)
  assert.equal(fixture.pushes, 1)
})

test("the protected route requires a durable binding, and an uncertain push cannot authorize another replay (#3287 R3)", async () => {
  const fixture = await protectedCrew()
  const { root, env, local, work, remote, standIn, publication, picks } = fixture
  const before = remote("rev-parse", "main")
  const head = local(other, "Local")
  const changed = await work((cmd, args, opts) => {
    if (args.includes("--allow-empty-message")) updateSyncStatus(root, env, { publication: { ...publication, url: "new" } })
    return standIn(cmd, args, opts)
  })
  assert.equal(changed.reason, "publication_unverified")
  assert.equal(fixture.pushes, 0)
  updateSyncStatus(root, env, { publication })
  const uncertain = await work((cmd, args, opts) => cmd === "gh" && args.includes("--head")
    ? { status: 1, stdout: "", stderr: "lost response" } : standIn(cmd, args, opts))
  assert.equal(uncertain.unpushed, null)
  assert.equal((await statusOf(root, env)).unpushed, null)
  assert.equal((await work(standIn)).reason, "publication_unverified")
  assert.equal(fixture.pushes, 1)
  assert.deepEqual(picks, [head, head])
  assert.equal(remote("rev-parse", "main"), before)
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  const reserved = readSyncStatus({ root, env }).crew_delivery
  save(fixture.peer, other, "Local")
  git(fixture.peer, "push", "-q")
  write(root, heldFile, `Original ${heldFile}`)
  assert.equal((await work(standIn)).reason, "publication_unverified")
  assert.equal((await statusOf(root, env)).unpushed, null)
  assert.deepEqual(readSyncStatus({ root, env }).crew_delivery, reserved)
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.equal(fixture.pushes, 1)
})

test("a Crew reservation lost before the push leaves the existing proposal and local files alone (#3287 R3)", async t => {
  const { root, env, publication, local, standIn, remote } = await protectedCrew()
  const before = remote("rev-parse", "main")
  const head = local(other, "Local")
  const original = fs.renameSync
  let refused = false
  t.mock.method(fs, "renameSync", (from, to) => {
    if (to === syncStatusPath({ root, env })) {
      refused = true
      throw Object.assign(new Error("disk full"), { code: "ENOSPC" })
    }
    return original(from, to)
  })
  syncBuiltinESMExports()
  let result
  try { result = deliver({ root, env, spawnGit: standIn }) }
  finally { t.mock.restoreAll(); syncBuiltinESMExports() }
  assert.ok(refused)
  assert.equal(result.reason, "publication_unverified")
  assert.equal(remote("rev-parse", "main"), before)
  assert.equal(remote("for-each-ref", "refs/heads/desk/publish"), "")
  assert.equal(git(root, "rev-parse", "HEAD"), head)
  assert.deepEqual(readSyncStatus({ root, env }).publication, publication)
})

test("a refused protected branch leaves the Crew save available to retry (#3287 R3)", async () => {
  const { root, env, work, local, standIn, remote } = await protectedCrew()
  const before = remote("rev-parse", "main")
  const head = local(other, "Waiting")
  const blocked = await work((cmd, args, opts) => args.includes("push")
    ? { status: 1, stdout: "", stderr: "refused by hook" } : standIn(cmd, args, opts))
  assert.equal(blocked.reason, "publication_blocked")
  assert.equal(blocked.unpushed, 1)
  assert.equal((await statusOf(root, env)).unpushed, 1)
  assert.deepEqual(catchUpBehind({ root, env }).pending, [head])
  assert.equal(remote("rev-parse", "main"), before)
})

for (const retry of ["worker", "session", "dirty", "prior proposal", "concurrent block", "new proposal", "different receipt"]) test(`a hand-published Crew save settles its own refusal: ${retry} (#3287)`, async () => {
  const fixture = await protectedCrew()
  const { root, env, peer, work, local, standIn, remote } = fixture
  if (retry === "prior proposal") {
    local("earlier.md", "Published")
    const first = await work((cmd, args, opts) => {
      if (cmd === "gh" && args.includes("list") && args.includes("--head")) fixture.merge()
      return standIn(cmd, args, opts)
    })
    assert.equal(first.result, "behind")
  }
  const pushes = fixture.pushes
  const head = local(other, "Waiting")
  const refused = await work((cmd, args, opts) => args.includes("push")
    ? { status: 1, stdout: "", stderr: "refused by hook" } : standIn(cmd, args, opts))
  assert.equal(refused.reason, "publication_blocked")
  assert.equal((await statusOf(root, env)).unpushed, 1)
  if (retry === "prior proposal") updateSyncStatus(root, env, { blocked_count_target: undefined })
  if (retry === "session") {
    save(peer, "unrelated.md", "Teammate")
    git(peer, "push", "-q")
    assert.equal(await fetchAhead({ root, env }), "fetched")
    assert.equal((await statusOf(root, env)).unpushed, null)
    assert.equal(finalUnpushedCheck({ root, env }).state, "unpushed")
    assert.equal((await statusOf(root, env)).unpushed, 1)
  }
  const published = save(peer, other, "Waiting")
  git(peer, "push", "-q")
  const dirty = retry === "dirty"
  if (!dirty) write(root, heldFile, `Original ${heldFile}`)
  const newer = retry === "concurrent block" ? { error: "Another proposal", unpushed: 2 }
    : retry === "new proposal" ? { unmerged_saves: [{ url: "https://github.example/example/team/pull/9", head, since: new Date().toISOString() }] } : null
  if (retry === "different receipt") updateSyncStatus(root, env, {
    publication: { head: published, base: "main", url: "https://github.example/example/team/pull/10" }, error: "Another proposal",
  })
  const before = readSyncStatus({ root, env })
  const resume = (cmd, args, opts) => {
    assert.ok(!args.includes("push"))
    if (newer && args.includes("update-ref")) updateSyncStatus(root, env, newer)
    if (retry === "worker" && args.includes("update-ref")) updateSyncStatus(root, env, { fetchedAt: 1234, ffReady: null })
    return standIn(cmd, args, opts)
  }
  const result = retry === "session"
    ? await syncWorkspace({ root, env, spawnGit: resume, scheduleDelivery: () => assert.fail("already published") })
    : await work(resume)
  const sync = await statusOf(root, env)
  assert.equal(remote("rev-parse", "main"), published)
  assert.equal(git(root, "rev-parse", "HEAD"), dirty ? head : published)
  assert.equal(fixture.pushes, pushes)
  if (retry === "different receipt") {
    assert.equal(result.preserved, true)
    assert.equal(sync.error, "Another proposal")
    assert.deepEqual(sync.publication, before.publication)
    return
  }
  if (newer) {
    assert.equal(result.preserved, true)
    assert.equal(sync.blocked, true)
    const after = readSyncStatus({ root, env })
    assert.deepEqual(after.crew_delivery, before.crew_delivery)
    for (const [key, value] of Object.entries(newer)) assert.deepEqual(after[key], value)
    return
  }
  assert.equal(sync.blocked, false, JSON.stringify({ result, sync, published }))
  assert.equal(readSyncStatus({ root, env }).unpushed, 0)
  assert.equal(finalUnpushedCheck({ root, env }).state, "clean")
  if (retry === "worker") assert.equal(readSyncStatus({ root, env }).fetchedAt, 1234)
  if (dirty) {
    assert.equal(result.result, "behind")
    assert.equal(sync.unpushed, 0)
    assert.equal(readFileSync(join(root, heldFile), "utf8"), "In progress")
  } else {
    assert.equal(result.state ?? result.result, retry === "session" ? "synced" : "ok")
    assert.equal(readSyncStatus({ root, env }).crew_delivery, undefined)
  }
})

test("a Crew save published by hand after an interrupted refusal needs no second proposal (#3287)", async () => {
  const fixture = await protectedCrew()
  const { root, env, peer, work, local, standIn } = fixture
  local(other, "Waiting")
  const refused = deliver({ root, env, spawnGit: (cmd, args, opts) => args.includes("push")
    ? { status: 1, stdout: "", stderr: "refused by hook" } : standIn(cmd, args, opts) })
  assert.equal(refused.reason, "publication_blocked")
  const published = save(peer, other, "Waiting")
  git(peer, "push", "-q")
  write(root, heldFile, `Original ${heldFile}`)
  assert.equal((await work(standIn)).result, "ok")
  assert.equal(git(root, "rev-parse", "HEAD"), published)
  assert.equal(readSyncStatus({ root, env }).crew_delivery, undefined)
  assert.equal(fixture.pushes, 0)
})

test("closing a Crew proposal needs the right base and preserves another publication (#3287)", async () => {
  const fixture = await protectedCrew()
  const { root, env, work, local, standIn } = fixture
  local(other, "Waiting")
  assert.equal((await work(standIn)).reason, "publication_blocked")
  const { receipt } = fixture
  receipt.state = "CLOSED"
  receipt.baseRefName = "different"
  assert.deepEqual(settleSaves({ root, env, spawnGit: standIn }).waiting, [receipt.url])
  assert.equal(readSyncStatus({ root, env }).crew_delivery.candidate.head, receipt.headRefOid)
  receipt.baseRefName = "main"
  const newer = { ...fixture.publication, url: "https://github.example/example/team/pull/9" }
  updateSyncStatus(root, env, { publication: newer })
  assert.deepEqual(settleSaves({ root, env, spawnGit: standIn }).waiting, [])
  const after = readSyncStatus({ root, env })
  assert.deepEqual(after.publication, newer)
  assert.equal(after.crew_delivery.candidate, undefined)
  assert.equal(git(root, "for-each-ref", "refs/desk/crew-replays"), "")
})

test("a Crew proposal already on main settles even when the API still reports it open (#3287)", async () => {
  const fixture = await protectedCrew()
  const { root, env, peer, work, local, remote, standIn } = fixture
  local(other, "Waiting")
  assert.equal((await work(standIn)).reason, "publication_blocked")
  const candidate = fixture.receipt.headRefOid
  git(peer, "fetch", "-q", "origin", `desk/publish/${candidate}`)
  git(peer, "merge", "--ff-only", "-q", "FETCH_HEAD")
  save(peer, other, "Teammate revision")
  git(peer, "push", "-q")
  assert.equal((await work(standIn)).result, "behind")
  assert.equal(readSyncStatus({ root, env }).crew_delivery.candidate.merge, candidate)
  assert.equal((await statusOf(root, env)).unpushed, 0)
  assert.equal(remote("show", `main:${other}`), "Teammate revision")
  assert.equal(fixture.pushes, 1)
})

test("a refused replacement leaves the original protected proposal bound to its source (#3287 R4)", async () => {
  const fixture = await protectedCrew()
  const { root, env, work, local, peer, standIn, remote } = fixture
  local(other, "Waiting")
  assert.equal((await work(standIn)).reason, "publication_blocked")
  const pending = readSyncStatus({ root, env })
  fixture.receipt.isDraft = false
  fixture.receipt.mergeable = "CONFLICTING"
  const before = save(peer, "other.md", "Base moved")
  git(peer, "push", "-q")
  for (const failure of ["for-each-ref", "update-ref"]) {
    const noPin = (cmd, args, opts) => args.includes(failure) && args.some(arg => arg.startsWith("refs/desk/crew-replays/"))
      ? { status: 1, stdout: "", stderr: "missing proof" } : standIn(cmd, args, opts)
    assert.equal((await work(noPin)).result, "blocked")
    assert.deepEqual(readSyncStatus({ root, env }).crew_delivery, pending.crew_delivery)
    assert.equal(fixture.pushes, 1)
  }
  const race = (cmd, args, opts) => {
    if (args.includes("--allow-empty-message")) updateSyncStatus(root, env, { crew_delivery: { ...pending.crew_delivery, changed: true } })
    if (args.includes("push")) assert.fail("the candidate changed")
    return standIn(cmd, args, opts)
  }
  assert.equal((await work(race)).result, "blocked")
  assert.deepEqual(readSyncStatus({ root, env }).crew_delivery, { ...pending.crew_delivery, changed: true })
  updateSyncStatus(root, env, { crew_delivery: pending.crew_delivery })
  let refused = false
  const denied = (cmd, args, opts) => {
    if (args.includes("push")) {
      refused = true
      return { status: 1, stdout: "", stderr: "refused by hook" }
    }
    return standIn(cmd, args, opts)
  }
  assert.equal((await work(denied)).result, "blocked")
  assert.ok(refused)
  assert.deepEqual(readSyncStatus({ root, env }).crew_delivery, pending.crew_delivery)
  assert.equal(remote("rev-parse", "main"), before)
})

for (const state of ["OPEN", "CLOSED", "CONFLICTING"]) test(`settling ${state} protected Crew proposals leaves later saves deliverable (#3287 R4)`, async () => {
  const fixture = await protectedCrew()
  const { root, env, peer, work, local, remote, standIn } = fixture
  const first = local(other, "First")
  assert.equal((await work(standIn)).reason, "publication_blocked")
  fixture.receipt.isDraft = false
  if (state !== "OPEN") {
    save(peer, "unrelated.md", "Base moved")
    git(peer, "push", "-q")
    if (state === "CONFLICTING") fixture.receipt.mergeable = state
    else fixture.receipt.state = state
  }
  const settled = await work(standIn)
  assert.equal(settled.result, "behind", JSON.stringify({ settled, calls: fixture.calls }))
  assert.equal(readSyncStatus({ root, env }).publication.source_head, first)
  assert.equal(remote("show", `main:${other}`), "First")
  local("later.md", "Later")
  assert.equal((await work(standIn)).result, "behind")
  assert.equal(remote("show", "main:later.md"), "Later")
  assert.equal(readFileSync(join(root, heldFile), "utf8"), "In progress")
})

test("the save reply counts only the waiting Crew saves, including the one just committed (#3287)", async t => {
  const { root, env, local, remote } = await publishedCrew()
  const previous = process.env.DESK_PUBLICATION
  process.env.DESK_PUBLICATION = "deferred"
  t.after(() => { if (previous === undefined) delete process.env.DESK_PUBLICATION; else process.env.DESK_PUBLICATION = previous })
  updateSyncStatus(root, env, { blocked: true, reason: "publication_unverified", error: "The publication receipt ends before the last local save" })
  local(other, "Waiting")
  const before = remote("rev-parse", "main")
  for (const n of [2, 3]) {
    const input = { files: [{ path: `desks/red/work/report-${n}.md`, content: "New entry" }], message: "Record progress" }
    const reply = await callTool({ deskRoot: root, env, person: "red", name: "desk_save", input })
    assert.ok(!reply.isError, reply.content[0].text)
    const saved = JSON.parse(reply.content[0].text)
    assert.equal(saved.status, "committed")
    assert.equal(saved.desk_pushed, false)
    assert.equal(saved.desk_unpushed, n, saved.desk_note)
    assert.match(saved.desk_note, /only on this machine/u)
    assert.doesNotMatch(saved.desk_note, /pushing them|receipt ends/u)
    assert.equal(remote("rev-parse", "main"), before)
  }
})

test("a third save cannot replay a squash over a teammate's later edit (#3229)", async () => {
  const { root, env, peer, merge, remote } = await publishedCrew()
  const prior = git(root, "rev-parse", "HEAD")
  const head = save(root, "desks/red/work/other/task.md", "Third save")
  recordToolCommit(root, env, head)
  const receipt = { head: prior, branch: `desk/publish/${prior}`, base: "main", url: "https://github.example/example/team/pull/1" }
  updateSyncStatus(root, env, {
    publication: { ...receipt, source_head: prior, pending_checks: true },
    unmerged_saves: [{ ...receipt, local: true, since: "2026-12-01T00:00:00Z" }],
  })
  const theirs = save(peer, mine, "Newer than both drafts")
  git(peer, "push", "-q")
  const picks = []
  const spawnGit = (cmd, args, opts) => {
    if (cmd === "gh") {
      assert.equal(args[1], "view")
      return { status: 0, stdout: JSON.stringify({ state: "MERGED", baseRefName: "main", headRefOid: prior, mergeCommit: { oid: merge } }) }
    }
    if (args.includes("cherry-pick")) {
      assert.equal(args.at(-1), head, "never replay either draft")
      picks.push(head)
    }
    return spawnSync(cmd, args, opts)
  }
  const worker = await runPushWorker({ root, env, spawnGit, clock: { sleep: async () => {} }, fileProblem: () => assert.fail("should not file") })
  assert.equal(worker.result, "ok")
  assert.deepEqual(picks, [head])
  assert.equal(remote("rev-parse", "main^"), theirs)
  assert.equal(remote("show", `main:${mine}`), "Newer than both drafts")
  assert.equal(remote("show", `main:${other}`), "Third save")
  assert.equal(git(root, "rev-parse", "HEAD"), remote("rev-parse", "main"))
  assert.equal(git(root, "show", "HEAD:desks/red/work/other/task.md"), "Third save")
  assert.equal(git(root, "status", "--porcelain"), "")
})

for (const [race, step] of [["commit", "update-ref"], ["add", "index lock"], ["add", "update-ref"]]) test(`a concurrent git ${race} before ${step} survives following a squash (#3229)`, async () => {
  const { root, env } = await crew()
  let raced = false
  let expected = git(root, "rev-parse", "HEAD")
  const spawnGit = (cmd, args, opts) => {
    const status = step === "index lock" && args.includes("status") ? spawnSync(cmd, args, opts) : null
    if (!raced && (status || args.includes(step))) {
      raced = true
      if (race === "commit") expected = save(root, "late", "Late commit")
      else {
        write(root, shared, "Late edit")
        git(root, "add", shared)
      }
    }
    return status ?? spawnSync(cmd, args, opts)
  }
  const result = catchUpBehind({ root, env, spawnGit })
  assert.ok(raced)
  assert.equal(result.state, "behind")
  if (race === "commit" || step === "index lock") assert.equal(git(root, "rev-parse", "HEAD"), expected)
  if (race === "commit") {
    assert.equal(git(root, "show", "HEAD:late"), "Late commit")
    assert.equal(git(root, "status", "--porcelain"), "")
  } else assert.equal(git(root, "show", `:${shared}`), "Late edit")
})

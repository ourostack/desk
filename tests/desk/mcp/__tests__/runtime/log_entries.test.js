import { test } from "node:test"
import { strict as assert } from "node:assert"
import { appendFileSync, chmodSync, existsSync, mkdirSync, promises as fs, readdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { spawnSync } from "node:child_process"
import { commitWaitingLogs, settleLogs, waitingLogs } from "../../../../../plugins/desk/mcp/src/runtime/append-lane.js"
import { adoptOlderEntries, compareLog, logHeader, logPlaces, otherTextState, readLogRecords, recordLogEntry, rememberLogEntry } from "../../../../../plugins/desk/mcp/src/runtime/log-entries.js"
import { lastStartRootKey, resolveDeskStateDir } from "../../../../../plugins/desk/mcp/src/runtime/last-start.js"
import { adoptMarkedEntries, logsMayBePending, markLogsPending, runPushWorker } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { syncWorkspace } from "../../../../../plugins/desk/mcp/src/runtime/session-sync.js"
import { setIndexEntries } from "../../../../../plugins/desk/mcp/src/util/git-stage.js"
import { task_archive, task_update } from "../../../../../plugins/desk/mcp/src/tools/task.js"
import { removeTree } from "../_remove_tree.js"
import { mkTempRoot } from "../_temp_roots.js"

// #3644: the push worker publishes the entries Desk wrote in a task's log and never what somebody else has there. Every desk and remote here is a scratch one.

const CARD = "---\nschema_version: 1\ntitle: Work\nstatus: processing\ncreated: 2026-01-01\nupdated: 2026-01-01\n---\n\n# Work\n\n**Next step:** Keep going.\n"
const DRAFT = "Somebody's unfinished draft.\n"
const LOG = "track/work/log.md"
const OTHER = "track/other/log.md"
const POSIX = process.platform === "win32" && "the clean filter is a POSIX sh script"
const git = (root, args) => {
  const result = spawnSync("git", [...(root.endsWith(".git") ? ["--git-dir", root] : ["-C", root]), ...args], { encoding: "utf8", windowsHide: true })
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`)
  return result.stdout
}
const read = (root, rel = LOG) => fs.readFile(path.join(root, rel), "utf8")
const append = (root, text, rel = LOG) => fs.appendFile(path.join(root, rel), text)
const records = (root) => readLogRecords({ dir: path.join(root, ".git") })
const count = (text, part) => text.split(part).length - 1

async function desk(t, { tracked = true } = {}) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "desk-log-entries-"))
  t.after(() => removeTree(base))
  const [root, origin] = [path.join(base, "desk"), path.join(base, "origin.git")]
  git(base, ["init", "-q", "--bare", "-b", "main", origin])
  await fs.mkdir(root)
  git(root, ["init", "-q", "-b", "main"])
  git(root, ["config", "user.name", "Test"])
  git(root, ["config", "user.email", "test@example.com"])
  git(root, ["config", "core.autocrlf", "false"])
  for (const slug of ["work", "other"]) {
    await fs.mkdir(path.join(root, "track", slug), { recursive: true })
    await fs.writeFile(path.join(root, "track", slug, "task.md"), CARD)
    if (tracked) await fs.writeFile(path.join(root, "track", slug, "log.md"), "Earlier.\n")
  }
  git(root, ["add", "."])
  git(root, ["commit", "-qm", "Seed"])
  git(root, ["remote", "add", "origin", origin])
  git(root, ["push", "-qu", "origin", "main"])
  return { root, origin, base }
}
const log = (root, text, extra = {}) => task_update({ deskRoot: root, input: { track: "track", slug: "work", log: text }, schedulePush: ({ root: at, env }) => { markLogsPending({ root: at, env }); return "pending" }, ...extra })
const worker = (root) => runPushWorker({ root, clock: { sleep: () => Promise.resolve() }, quietMs: 0 })
const entry = (text, stamp = "2026-01-02 03:04") => `\n## ${stamp}\n\n${text}\n`
async function deskWrites(root, text, rel = LOG) {
  assert.ok(recordLogEntry(root, rel, [text]))
  await append(root, text, rel)
}
// A Git whose named command gives `answer` instead of running.
const failing = (verb, answer = { status: 1, stdout: "", stderr: "refused" }) => (command, args, options) => args.includes(verb) ? answer : spawnSync(command, args, options)

for (const [label, setup] of [
  ["a tracked log", { tracked: true }],
  ["an untracked log", { tracked: false }],
  ["an untracked log Git hides", { tracked: false, hidden: true }],
]) {
  for (const when of ["before the call", "after the reply"]) {
    for (const where of [LOG, OTHER]) test(`${label}: a draft written ${when} in ${where === LOG ? "the same log" : "another task's log"} stays on disk and out of the commit and the remote`, async (t) => {
      const { root, origin } = await desk(t, setup)
      if (setup.hidden) git(root, ["config", "status.showUntrackedFiles", "no"])
      if (when === "before the call") await append(root, DRAFT, where)
      const answer = await log(root, "Ruling: keep it.")
      assert.equal(answer.commit, "queued")
      assert.equal(answer.uncommitted_text !== undefined, when === "before the call" && where === LOG)
      if (when === "after the reply") await append(root, DRAFT, where)
      const onDisk = await read(root, where)
      if (where === LOG) await assert.rejects(task_archive({ deskRoot: root, input: { track: "track", slug: "work" }, schedulePush() {} }))
      assert.equal((await worker(root)).result, "ok")
      const published = git(origin, ["show", `main:${LOG}`])
      assert.equal(count(published, "Ruling: keep it."), 1)
      assert.equal(git(origin, ["log", "-p", "main"]).includes(DRAFT.trim()), false)
      assert.equal(git(root, ["log", "-p", "HEAD"]).includes(DRAFT.trim()), false)
      assert.equal(await read(root, where), onDisk)
      assert.notEqual(git(root, ["status", "--porcelain", "--untracked-files=all", "--", where]), "")
      assert.deepEqual([waitingLogs(root), records(root), logsMayBePending({ root, env: process.env })], [[], [], false])
      const head = git(root, ["rev-parse", "HEAD"])
      await worker(root)
      assert.equal(git(root, ["rev-parse", "HEAD"]), head, "nothing is committed twice")
    })
  }
}

test("a clean log is committed whole, and a later save of the draft adds only the draft", async (t) => {
  const { root, origin } = await desk(t, { tracked: false })
  await log(root, "Ruling: one.")
  await log(root, "Ruling: two.")
  await worker(root)
  assert.equal(git(root, ["status", "--porcelain"]), "")
  assert.equal(git(origin, ["show", `main:${LOG}`]), await read(root))
  assert.ok((await read(root)).startsWith(logHeader("track", "work")))
  await append(root, DRAFT)
  assert.match((await log(root, "Ruling: three.")).uncommitted_text, /^Save this log with desk_save `paths` if its other changes are yours/u)
  await worker(root)
  assert.equal(git(root, ["diff", "--numstat"]).trim(), `1\t0\t${LOG}`)
  git(root, ["commit", "-qam", "Save the draft"])
  assert.equal(git(root, ["show", `HEAD:${LOG}`]), await read(root))
})

test("staged and unstaged text on the same log or another one keep their places, and committing the staged part keeps Desk's entry", async (t) => {
  for (const where of [LOG, OTHER]) {
    const { root, origin } = await desk(t)
    await append(root, "Staged by somebody.\n", where)
    git(root, ["add", "--", where])
    await append(root, "Not staged.\n", where)
    await log(root, "Ruling: keep it.")
    await worker(root)
    const published = git(origin, ["log", "-p", "main"])
    assert.equal(/Staged by somebody|Not staged/u.test(published), false)
    assert.match(published, /Ruling: keep it\./u)
    assert.deepEqual(git(root, ["diff", "--cached", "-U0"]).split("\n").filter((line) => /^[+-][^+-]/u.test(line)), ["+Staged by somebody."])
    assert.deepEqual(git(root, ["diff", "-U0"]).split("\n").filter((line) => /^\+[^+]/u.test(line)), ["+Not staged."])
    git(root, ["commit", "-qm", "Theirs"])
    assert.match(git(root, ["show", `HEAD:${LOG}`]), /Ruling: keep it\./u)
  }
})

test("a whole log somebody staged with Desk's entry in it stays staged as they left it", async (t) => {
  const { root } = await desk(t)
  await append(root, DRAFT)
  await deskWrites(root, entry("Ours."))
  git(root, ["add", "--", LOG])
  const staged = git(root, ["ls-files", "-s", "--", LOG])
  assert.equal(commitWaitingLogs(root), "committed")
  assert.equal(git(root, ["ls-files", "-s", "--", LOG]), staged)
  assert.equal(git(root, ["show", `HEAD:${LOG}`]), `Earlier.\n${entry("Ours.")}`)
})

test("an entry somebody edits or takes out before the commit is not published, and its record goes after a day", async (t) => {
  const { root } = await desk(t)
  await deskWrites(root, entry("A secret."))
  await fs.writeFile(path.join(root, LOG), "Earlier.\n")
  assert.deepEqual([waitingLogs(root), commitWaitingLogs(root), records(root).length], [[], "empty", 1])
  const [{ file }] = records(root)
  writeFileSync(file, JSON.stringify({ path: LOG, at: Date.now() - 25 * 60 * 60_000, texts: [entry("A secret.")] }))
  assert.deepEqual([waitingLogs(root), records(root)], [[], []])
})

test("a record whose entry is already in HEAD goes only once its own text has had time to reach the file", async (t) => {
  const { root } = await desk(t)
  await deskWrites(root, entry("Same."))
  assert.equal(commitWaitingLogs(root), "committed")
  // The same text again in the same minute: recorded, and not yet appended when a worker looks.
  assert.ok(recordLogEntry(root, LOG, [entry("Same.")]))
  assert.equal(commitWaitingLogs(root), "empty")
  assert.equal(records(root).length, 1)
  await append(root, entry("Same."))
  assert.equal(commitWaitingLogs(root), "committed")
  assert.equal(count(git(root, ["show", `HEAD:${LOG}`]), "Same."), 2)
  assert.deepEqual(records(root), [])
  // A save that took the entry along with the rest of the file leaves the record behind until then.
  await deskWrites(root, entry("Saved."))
  git(root, ["commit", "-qam", "desk_save"])
  assert.equal(commitWaitingLogs(root), "empty")
  const [{ file }] = records(root)
  writeFileSync(file, JSON.stringify({ path: LOG, at: Date.now() - 61_000, texts: [entry("Saved.")] }))
  assert.equal(commitWaitingLogs(root), "empty")
  assert.deepEqual(records(root), [])
})

test("an entry that starts another one is matched on its own, and entries keep the file's order", () => {
  const [short, long] = [entry("Go"), "\n## 2026-01-02 03:04\n\nGo\nand stop\n"]
  const both = compareLog(short, `${short}${long}`, [short, long])
  assert.deepEqual(both.missing, [long])
  assert.equal(both.settled(short), true)
  assert.equal(compareLog("", `x${short}y`, [short]).rest, "xy")
  assert.deepEqual(compareLog("", `${entry("b")}${entry("a")}`, [entry("a"), entry("b")]).missing, [entry("b"), entry("a")])
})

test("line endings Git would change, and ones it stored by hand, keep the earlier text as it was", async (t) => {
  const { root } = await desk(t)
  git(root, ["config", "core.autocrlf", "true"])
  await fs.writeFile(path.join(root, LOG), "Earlier.\r\n")
  await deskWrites(root, entry("One."))
  assert.equal(commitWaitingLogs(root), "committed")
  assert.equal(git(root, ["show", `HEAD:${LOG}`]), `Earlier.\n${entry("One.")}`)
  git(root, ["config", "core.autocrlf", "false"])
  await fs.writeFile(path.join(root, LOG), "Earlier: caf\u00e9.\r\n")
  git(root, ["commit", "-qam", "Stored with CRLF"])
  git(root, ["config", "core.autocrlf", "true"])
  await deskWrites(root, entry("Two: na\u00efve."))
  assert.equal(commitWaitingLogs(root), "committed")
  assert.equal(git(root, ["show", `HEAD:${LOG}`]), `Earlier: caf\u00e9.\r\n${entry("Two: na\u00efve.")}`)
})

test("a log Git encrypts is committed through its filters, and one whose filters cannot be trusted is left waiting", { skip: POSIX }, async (t) => {
  const { root, base } = await desk(t, { tracked: false })
  const script = (name, body) => { writeFileSync(path.join(base, name), `#!/bin/sh\n${body}\n`); chmodSync(path.join(base, name), 0o755); return path.join(base, name) }
  const rot = script("rot", "tr a-zA-Z n-za-mN-ZA-M")
  git(root, ["config", "filter.rot.clean", rot])
  git(root, ["config", "filter.rot.smudge", rot])
  await append(root, "log.md filter=rot\n", ".gitattributes")
  await deskWrites(root, entry("Ours."))
  assert.equal(commitWaitingLogs(root), "committed")
  await deskWrites(root, entry("Again."))
  assert.equal(commitWaitingLogs(root), "committed")
  assert.equal(git(root, ["show", `HEAD:${LOG}`]), `${entry("Bhef.")}${entry("Ntnva.")}`)
  // A clean filter that never writes the same bytes twice gives nothing to check the earlier text against, and appending plain text would leak it.
  git(root, ["config", "filter.rot.clean", script("salt", "echo $$; tr a-zA-Z n-za-mN-ZA-M")])
  await deskWrites(root, entry("Private."))
  assert.equal(commitWaitingLogs(root), "stage_failed")
  assert.deepEqual(waitingLogs(root), [LOG])
})

test("a log Git cannot read, stage or build is left waiting", async (t) => {
  const { root } = await desk(t)
  await append(root, "Staged by somebody.\n")
  git(root, ["add", "--", LOG])
  await deskWrites(root, entry("Ours."))
  const theirs = git(root, ["rev-parse", `:${LOG}`]).trim()
  const cut = { status: null, stdout: "", stderr: "", error: new Error("cut off") }
  assert.equal(commitWaitingLogs(root, failing("rev-parse", cut)), "commit_failed")
  assert.equal(commitWaitingLogs(root, failing("rev-parse", { status: 128, stdout: "", stderr: "" })), "commit_failed")
  assert.equal(commitWaitingLogs(root, failing("ls-tree")), "commit_failed")
  assert.equal(commitWaitingLogs(root, failing("cat-file")), "commit_failed")
  assert.equal(commitWaitingLogs(root, failing("ls-files")), "commit_failed")
  assert.equal(commitWaitingLogs(root, (command, args, options) => args.includes("ls-files") && args.includes("-s") ? { status: 1, stdout: "", stderr: "" } : spawnSync(command, args, options)), "stage_failed")
  assert.equal(commitWaitingLogs(root, failing("hash-object")), "stage_failed")
  assert.equal(commitWaitingLogs(root, failing(theirs)), "stage_failed", "their staged version could not be read")
  let writes = 0
  const secondWriteFails = (command, args, options) => args.includes("-w") && (writes += 1) === 2 ? { status: 1, stdout: "", stderr: "" } : spawnSync(command, args, options)
  assert.equal(commitWaitingLogs(root, secondWriteFails), "stage_failed", "Desk's entry could not be added to their staged version")
  let heads = 0
  const lostHead = (command, args, options) => args.includes("commit-tree") ? { status: 1, stdout: "", stderr: "" } : args.join(" ").endsWith("--verify -q HEAD") && options.timeout === 10_000 && (heads += 1) > 1 ? cut : spawnSync(command, args, options)
  assert.equal(commitWaitingLogs(root, lostHead), "commit_failed")
  assert.deepEqual(waitingLogs(root), [LOG])
  assert.equal(commitWaitingLogs(root), "committed")
})

test("a log in conflict, or one that is a link, is left alone", { skip: process.platform === "win32" && "links need rights on Windows" }, async (t) => {
  const { root } = await desk(t)
  const sha = git(root, ["rev-parse", `HEAD:${LOG}`]).trim()
  spawnSync("git", ["-C", root, "update-index", "-z", "--index-info"], { input: [`0 ${"0".repeat(40)}\t${LOG}`, `100644 ${sha} 1\t${LOG}`, `100644 ${sha} 2\t${LOG}`, ""].join("\0") })
  await deskWrites(root, entry("Ours."))
  assert.equal(commitWaitingLogs(root), "stage_failed")
  git(root, ["reset", "-q", "--hard"])
  await fs.rm(path.join(root, LOG))
  symlinkSync("../other/log.md", path.join(root, LOG))
  git(root, ["add", "--", LOG])
  git(root, ["commit", "-qm", "A link"])
  assert.equal(commitWaitingLogs(root), "empty")
  await fs.rm(path.join(root, LOG))
  await fs.writeFile(path.join(root, LOG), "")
  await deskWrites(root, entry("Mine."))
  assert.equal(commitWaitingLogs(root), "stage_failed")
})

test("an entry logged during a merge is not staged, so the merge can be undone, and is committed afterwards", async (t) => {
  const { root } = await desk(t)
  const other = path.join(root, "clash.md")
  const save = async (text) => {
    await fs.writeFile(other, text)
    git(root, ["add", "."])
    git(root, ["commit", "-qm", text])
  }
  await save("Start")
  git(root, ["switch", "-qc", "side"])
  await save("Side")
  git(root, ["switch", "-q", "main"])
  await save("Main")
  spawnSync("git", ["-C", root, "merge", "-q", "side"])
  await deskWrites(root, entry("Mine."))
  assert.equal(commitWaitingLogs(root), "commit_failed")
  assert.equal(git(root, ["diff", "--cached", "--name-only", "--", LOG]), "")
  git(root, ["merge", "--abort"])
  assert.equal(commitWaitingLogs(root), "committed")
  assert.match(git(root, ["show", `HEAD:${LOG}`]), /Mine\./u)
})

test("another writer's commit of the same log during the commit is kept, and the entries go on top of it", async (t) => {
  const { root } = await desk(t)
  await deskWrites(root, entry("Ours."))
  let raced = false
  const racing = (command, args, options) => {
    if (args.includes("update-ref") && !raced) {
      raced = true
      const blob = spawnSync("git", ["-C", root, "hash-object", "-w", "--stdin"], { input: "Earlier.\nTheirs.\n", encoding: "utf8" }).stdout.trim()
      const index = { ...process.env, GIT_INDEX_FILE: path.join(root, ".git", "race-index") }
      const step = (...rest) => spawnSync("git", ["-C", root, ...rest], { env: index, encoding: "utf8" }).stdout.trim()
      step("read-tree", "HEAD")
      step("update-index", "--cacheinfo", `100644,${blob},${LOG}`)
      git(root, ["update-ref", "refs/heads/main", step("commit-tree", step("write-tree"), "-p", "HEAD", "-m", "Theirs")])
      git(root, ["update-index", "--cacheinfo", `100644,${blob},${LOG}`])
    }
    return spawnSync(command, args, options)
  }
  assert.equal(commitWaitingLogs(root, racing), "committed")
  assert.equal(raced, true)
  assert.equal(git(root, ["show", `HEAD:${LOG}`]), `Earlier.\nTheirs.\n${entry("Ours.")}`)
  assert.equal(git(root, ["diff", "--cached"]), "")
})

test("a checkout on another branch publishes only Desk's entries, and what somebody staged stays as they left it", async (t) => {
  const { root, origin } = await desk(t)
  git(root, ["remote", "set-head", "origin", "main"])
  git(root, ["switch", "-qc", "side"])
  await append(root, "Staged by somebody.\n")
  git(root, ["add", "--", LOG])
  await deskWrites(root, entry("Ours."))
  assert.equal(commitWaitingLogs(root), "committed")
  assert.equal(git(origin, ["show", `main:${LOG}`]), `Earlier.\n${entry("Ours.")}`)
  assert.equal(git(root, ["show", `:${LOG}`]), "Earlier.\nStaged by somebody.\n")
  assert.equal(await read(root), `Earlier.\nStaged by somebody.\n${entry("Ours.")}`)
})

test("a first commit, a desk below the checkout's top and a folder outside Git", async (t) => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "desk-log-entries-bare-"))
  t.after(() => removeTree(base))
  await fs.mkdir(path.join(base, "sub/work"), { recursive: true })
  assert.deepEqual([waitingLogs(base), commitWaitingLogs(base), recordLogEntry(base, "log.md", ["x"]), otherTextState(base, "log.md", spawnSync)], [[], "empty", null, null])
  assert.equal(adoptOlderEntries(base, spawnSync), false)
  await settleLogs(base, { sleep: () => assert.fail("nothing waits") })
  git(base, ["init", "-q", "-b", "main"])
  git(base, ["config", "user.name", "Test"])
  git(base, ["config", "user.email", "test@example.com"])
  const root = path.join(base, "sub")
  await deskWrites(root, entry("First."), "work/log.md")
  assert.deepEqual(waitingLogs(root), ["sub/work/log.md"])
  assert.equal(otherTextState(root, "work/log.md", spawnSync), false)
  assert.equal(commitWaitingLogs(root), "committed")
  assert.equal(git(base, ["show", "HEAD:sub/work/log.md"]), entry("First."))
  assert.equal(otherTextState(root, "work/none.md", spawnSync), false)
})

test("a record another process is finishing with is passed over", async (t) => {
  const { root } = await desk(t)
  await deskWrites(root, entry("Ours."))
  const folder = path.join(root, ".git/desk-log-entries")
  writeFileSync(path.join(folder, "broken.json"), "")
  writeFileSync(path.join(folder, "half.new"), "")
  assert.equal(records(root).length, 1)
  assert.equal(readdirSync(folder).length, 3)
})

test("an entry Desk could not record is still written, and the reply says to save it", async (t) => {
  const { root } = await desk(t)
  writeFileSync(path.join(root, ".git/desk-log-entries"), "in the way")
  const answer = await log(root, "Ruling: keep it.")
  assert.match(answer.uncommitted_text, /^Save this log with desk_save `paths`: the entry is in the file/u)
  assert.match(await read(root), /Ruling: keep it\./u)
  const both = await task_update({ deskRoot: root, input: { track: "track", slug: "work", log: "Ruling: again.", note: "Noted." }, schedulePush() {} })
  assert.ok(both.log.uncommitted_text)
})

test("the index is written again once another Git lets go of its lock, and not when Git refuses for another reason", async (t) => {
  const { root } = await desk(t)
  const sha = git(root, ["rev-parse", `HEAD:${LOG}`]).trim()
  const answers = ["fatal: Unable to create '/x/.git/index.lock': File exists.", "fatal: Unable to create '/x/.git/index.lock': File exists."]
  const busy = (command, args, options) => answers.length > 0 ? { status: 128, stdout: "", stderr: answers.pop() } : spawnSync(command, args, options)
  assert.equal(setIndexEntries(root, [{ mode: "100644", sha, path: LOG }], busy), true)
  assert.equal(setIndexEntries(root, [], failing("update-index")), false)
  process.env.DESK_GIT_YIELD = "1"
  t.after(() => { delete process.env.DESK_GIT_YIELD })
  assert.equal(setIndexEntries(root, [], failing("update-index", { status: 128, stdout: "", stderr: "fatal: Unable to create '/x/.git/index.lock': File exists." })), false)
})

// A server released before the record appends its entry and leaves an empty marker, then starts this release's worker.
function emptyMarker(root) {
  const folder = path.join(resolveDeskStateDir({ env: process.env }), "sync")
  mkdirSync(folder, { recursive: true })
  writeFileSync(path.join(folder, `${lastStartRootKey(root)}.logs-pending`), "")
}
async function olderServer(root, text, rel = LOG) {
  await append(root, text, rel)
  emptyMarker(root)
}

test("entries an older server left are committed by the worker, and drafts above them or in other files are not", async (t) => {
  const { root, origin } = await desk(t, { tracked: false })
  await append(root, `${logHeader("track", "work")}${entry("Old one.")}${entry("Old two.")}`)
  await append(root, DRAFT, OTHER)
  await append(root, "No card here.\n", "track/log.md")
  await olderServer(root, entry("Old three."))
  await log(root, "New one.")
  assert.equal((await worker(root)).result, "ok")
  assert.equal(git(origin, ["show", `main:${LOG}`]), await read(root))
  assert.equal(count(await read(root), "Old two."), 1)
  assert.match(git(root, ["status", "--porcelain", "--untracked-files=all"]), /\?\? track\/other\/log\.md/u)

  await append(root, DRAFT)
  await olderServer(root, entry("Old four."))
  await worker(root)
  assert.match(git(origin, ["show", `main:${LOG}`]), /Old four\.\n$/u)
  assert.equal(git(origin, ["log", "-p", "main"]).includes(DRAFT.trim()), false)
})

test("a log whose earlier text somebody changed is not taken in from an older server, and a marker this release left takes in nothing", async (t) => {
  const { root } = await desk(t)
  await fs.writeFile(path.join(root, LOG), `Changed.\n${entry("Old.")}`)
  await olderServer(root, "")
  adoptMarkedEntries({ root, env: process.env })
  assert.deepEqual(records(root), [])
  await fs.writeFile(path.join(root, LOG), `Earlier.\n${entry("By hand.")}`)
  markLogsPending({ root, env: process.env })
  adoptMarkedEntries({ root, env: process.env })
  assert.deepEqual(records(root), [])
  adoptOlderEntries(root, failing("status"))
  assert.deepEqual(records(root), [])
})

test("the first pull of a session commits what an older server and this release left behind", async (t) => {
  const { root } = await desk(t)
  await deskWrites(root, entry("Left by this release."))
  await olderServer(root, entry("Left by an older one."))
  await syncWorkspace({ root, env: process.env, scheduleDelivery() {} })
  assert.match(git(root, ["show", `HEAD:${LOG}`]), /Left by this release\.\n\n## .+\n\nLeft by an older one\.\n$/u)
})

test("entries a pull could not commit are looked at again by the next pull", async (t) => {
  const { root } = await desk(t)
  const sync = () => syncWorkspace({ root, env: process.env, scheduleDelivery() {} })
  await log(root, "Ours.")
  const lock = path.join(root, ".git/index.lock")
  await fs.writeFile(lock, "")
  await sync()
  assert.deepEqual([logsMayBePending({ root, env: process.env }), git(root, ["show", `HEAD:${LOG}`])], [true, "Earlier.\n"])
  await fs.rm(lock)
  await sync()
  assert.deepEqual([logsMayBePending({ root, env: process.env }), count(git(root, ["show", `HEAD:${LOG}`]), "\nOurs.\n")], [false, 1])
})

test("the worker waits for the entries to go quiet, from the desk's own folder", async (t) => {
  const { root } = await desk(t)
  await deskWrites(root, entry("Ours."))
  const at = Date.now() / 1000
  utimesSync(path.join(root, LOG), at, at)
  const waits = []
  let clock = at * 1000
  await settleLogs(root, { sleep: async (ms) => { waits.push(Math.round(ms)); clock += ms }, now: () => clock, quietMs: 100 })
  assert.deepEqual(waits, [100])
})

test("a log under a folder with accents keeps its history", async (t) => {
  const { root, origin } = await desk(t)
  const rel = "track/caf\u00e9/log.md"
  await fs.mkdir(path.join(root, "track/caf\u00e9"))
  await fs.writeFile(path.join(root, "track/caf\u00e9/task.md"), CARD)
  await fs.writeFile(path.join(root, rel), "Earlier.\n")
  git(root, ["add", "."])
  git(root, ["commit", "-qm", "Accents"])
  await deskWrites(root, entry("Ours."), rel)
  await olderServer(root, entry("Older."), rel)
  await worker(root)
  assert.equal(git(origin, ["show", `main:${rel}`]), `Earlier.\n${entry("Ours.")}${entry("Older.")}`)
  assert.equal(git(root, ["status", "--porcelain"]), "")
})

test("a log under a folder with tabs in its name keeps its history, on the default branch and on another one", { skip: process.platform === "win32" && "Windows allows no tab in a name" }, async (t) => {
  const { root, origin } = await desk(t)
  const rel = "track/a\tb\tc/log.md"
  await fs.mkdir(path.join(root, path.dirname(rel)))
  await fs.writeFile(path.join(root, path.dirname(rel), "task.md"), CARD)
  await fs.writeFile(path.join(root, rel), "Earlier.\n")
  git(root, ["add", "."])
  git(root, ["commit", "-qm", "Tabs"])
  git(root, ["push", "-q", "origin", "HEAD:main"])
  await deskWrites(root, entry("Ours."), rel)
  await append(root, DRAFT, rel)
  assert.equal(commitWaitingLogs(root), "committed")
  assert.equal(git(root, ["show", `HEAD:${rel}`]), `Earlier.\n${entry("Ours.")}`)
  git(root, ["push", "-q", "origin", "HEAD:main"])
  git(root, ["remote", "set-head", "origin", "main"])
  git(root, ["switch", "-qc", "other"])
  await deskWrites(root, entry("Later."), rel)
  assert.equal(commitWaitingLogs(root), "committed")
  assert.equal(git(origin, ["show", `main:${rel}`]), `Earlier.\n${entry("Ours.")}${entry("Later.")}`)
  assert.equal(await read(root, rel), `Earlier.\n${entry("Ours.")}${DRAFT}${entry("Later.")}`)
})

test("a log an ignore rule covers stays local, and its replies do not call its entries somebody else's", async (t) => {
  const { root, origin } = await desk(t, { tracked: false })
  await fs.writeFile(path.join(root, ".gitignore"), "log.md\n")
  await log(root, "Private ruling.")
  await worker(root)
  assert.deepEqual([waitingLogs(root), git(root, ["ls-files", "--", LOG])], [[], ""])
  assert.doesNotMatch(git(origin, ["log", "-p", "main"]), /Private ruling/u)
  for (const { file } of records(root)) writeFileSync(file, JSON.stringify({ path: LOG, at: 0, texts: ["x"] }))
  assert.equal((await log(root, "Another.")).uncommitted_text, undefined)
  assert.equal(commitWaitingLogs(root, failing("check-ignore", { status: null, stdout: "", stderr: "", error: new Error("cut off") })), "commit_failed")
})

test("a publication that failed holds up neither the next entry nor the one it left staged", async (t) => {
  const { root, origin } = await desk(t)
  git(root, ["remote", "set-head", "origin", "main"])
  git(root, ["switch", "-qc", "side"])
  await deskWrites(root, entry("One."))
  await fs.rename(origin, `${origin}.away`)
  assert.equal(commitWaitingLogs(root), "commit_failed")
  await fs.rename(`${origin}.away`, origin)
  await deskWrites(root, entry("Two."))
  assert.equal(commitWaitingLogs(root), "committed")
  assert.equal(git(origin, ["show", `main:${LOG}`]), `Earlier.\n${entry("One.")}${entry("Two.")}`)
})

test("a log in conflict waits by itself while the other logs are committed", async (t) => {
  const { root } = await desk(t)
  const sha = git(root, ["rev-parse", `HEAD:${OTHER}`]).trim()
  spawnSync("git", ["-C", root, "update-index", "-z", "--index-info"], { input: [`0 ${"0".repeat(40)}\t${OTHER}`, `100644 ${sha} 1\t${OTHER}`, `100644 ${sha} 2\t${OTHER}`, ""].join("\0") })
  await deskWrites(root, entry("Stuck."), OTHER)
  await deskWrites(root, entry("Free."))
  assert.equal(commitWaitingLogs(root), "committed")
  assert.equal(git(root, ["show", `HEAD:${LOG}`]), `Earlier.\n${entry("Free.")}`)
  assert.deepEqual([waitingLogs(root), commitWaitingLogs(root)], [[OTHER], "stage_failed"])
})

test("a log whose removal somebody staged gains the entry in HEAD and stays staged for removal", async (t) => {
  const { root } = await desk(t)
  git(root, ["rm", "-q", "--cached", "--", LOG])
  await deskWrites(root, entry("Ours."))
  assert.equal(commitWaitingLogs(root), "committed")
  assert.equal(git(root, ["show", `HEAD:${LOG}`]), `Earlier.\n${entry("Ours.")}`)
  assert.equal(git(root, ["diff", "--cached", "--name-status"]), `D\t${LOG}\n`)
})

test("an older server's entry is looked for again when Git could not list the logs, and when it arrives after the look", async (t) => {
  const { root, origin } = await desk(t)
  await olderServer(root, entry("Old."))
  adoptMarkedEntries({ root, env: process.env, spawnGit: failing("status") })
  assert.deepEqual(records(root), [])
  let late = false
  await runPushWorker({ root, quietMs: 0, clock: { sleep: () => Promise.resolve() }, spawnGit: (command, args, options) => {
    if (args.includes("commit-tree") && !late) {
      late = true
      appendFileSync(path.join(root, OTHER), entry("Late."))
      emptyMarker(root)
    }
    return spawnSync(command, args, options)
  } })
  assert.match(git(origin, ["show", `main:${LOG}`]), /Old\./u)
  assert.equal(logsMayBePending({ root, env: process.env }), true)
  await worker(root)
  assert.match(git(origin, ["show", `main:${OTHER}`]), /Late\./u)
  assert.equal(logsMayBePending({ root, env: process.env }), false)
})

test("a log in a repository inside the desk stays there, and a folder that becomes one or a link takes its waiting entry out", async (t) => {
  const { root, origin } = await desk(t)
  git(path.join(root, "track/work"), ["init", "-q"])
  assert.equal((await log(root, "Not the desk's.")).uncommitted_text, undefined)
  assert.deepEqual(records(root), [])
  await deskWrites(root, entry("Later nested."), OTHER)
  git(path.join(root, "track/other"), ["init", "-q"])
  assert.deepEqual(waitingLogs(root), [])
  assert.equal(commitWaitingLogs(root), "empty")
  await removeTree(path.join(root, "track/other"))
  assert.equal(commitWaitingLogs(root), "empty")
  await worker(root)
  assert.doesNotMatch(git(origin, ["log", "-p", "main"]), /Not the desk's|Later nested/u)
})

test("a task folder that is a link is committed at its real place", { skip: process.platform === "win32" && "links need rights on Windows" }, async (t) => {
  const { root } = await desk(t)
  symlinkSync("work", path.join(root, "track/alias"))
  await deskWrites(root, entry("Through the link."), "track/alias/log.md")
  assert.deepEqual(waitingLogs(root), [LOG])
  assert.equal(commitWaitingLogs(root), "committed")
  assert.equal(git(root, ["show", `HEAD:${LOG}`]), `Earlier.\n${entry("Through the link.")}`)
})

test("a log where Git takes no file holds up no other, and a Git that is cut off while asking leaves everything waiting", async (t) => {
  const { root } = await desk(t)
  const sub = "track/sub/log.md"
  await fs.mkdir(path.join(root, "track/sub"))
  git(root, ["update-index", "--add", "--cacheinfo", `160000,${git(root, ["rev-parse", "HEAD"]).trim()},track/sub`])
  await deskWrites(root, entry("In a submodule."), sub)
  await deskWrites(root, entry("Free."))
  const cutOff = (command, args, options) => args.includes("check-ignore") && !options.input.includes("\0") ? { status: null, stdout: "", stderr: "", error: new Error("cut off") } : spawnSync(command, args, options)
  assert.equal(commitWaitingLogs(root, cutOff), "commit_failed")
  assert.equal(commitWaitingLogs(root), "committed")
  assert.equal(git(root, ["show", `HEAD:${LOG}`]), `Earlier.\n${entry("Free.")}`)
  assert.equal(commitWaitingLogs(root), "empty")
})

test("a log that is now ignored and staged for removal is not published before that removal is committed", async (t) => {
  const { root } = await desk(t)
  await fs.writeFile(path.join(root, ".gitignore"), "log.md\n")
  git(root, ["rm", "-q", "--cached", "--", LOG])
  await deskWrites(root, entry("Private."))
  assert.equal(commitWaitingLogs(root), "empty")
  assert.equal(git(root, ["show", `HEAD:${LOG}`]), "Earlier.\n")
})

test("a log named in another case is committed under the name Git has for it", async (t) => {
  const { root } = await desk(t)
  if (!existsSync(path.join(root, "TRACK"))) return t.skip("this file system tells the two names apart")
  await deskWrites(root, entry("Folder in another case."), "Track/Work/log.md")
  await fs.mkdir(path.join(root, "track/new"))
  await deskWrites(root, `${logHeader("track", "new")}${entry("New log.")}`, "TRACK/new/log.md")
  assert.equal(otherTextState(root, "Track/work/log.md", spawnSync), false)
  assert.equal(commitWaitingLogs(root), "committed")
  assert.deepEqual(waitingLogs(root), [])
  const logs = git(root, ["ls-tree", "-r", "--name-only", "HEAD"]).split("\n").filter((file) => file.endsWith("log.md"))
  assert.equal(new Set(logs.map((file) => file.toLowerCase())).size, logs.length)
  assert.ok(logs.includes("track/new/log.md"))
  assert.equal(git(root, ["show", `HEAD:${LOG}`]), `Earlier.\n${entry("Folder in another case.")}`)
})

test("Git's own spelling wins over the one on disk, and names that only look alike stay apart", async (t) => {
  const { root } = await desk(t)
  // Git's index holds another case than the folder on disk, as it does after a rename that only changed the case.
  await fs.rename(path.join(root, "track/other"), path.join(root, "track/passing"))
  await fs.rename(path.join(root, "track/passing"), path.join(root, "track/Other"))
  const alike = existsSync(path.join(root, OTHER))
  await deskWrites(root, entry("After the rename."), "track/Other/log.md")
  assert.equal(commitWaitingLogs(root), "committed")
  assert.match(git(root, ["show", `HEAD:${alike ? OTHER : "track/Other/log.md"}`]), /After the rename\./u)
  assert.equal(git(root, ["ls-tree", "-r", "--name-only", "HEAD"]).includes("track/Other/log.md"), !alike)
})

test("an accent typed or stored in its other encoding still means the one file", async (t) => {
  const { root } = await desk(t)
  const [composed, decomposed] = ["caf\u00e9", "cafe\u0301"]
  await fs.mkdir(path.join(root, decomposed, "work"), { recursive: true })
  if (!existsSync(path.join(root, composed))) return t.skip("this file system tells the two encodings apart")
  await fs.writeFile(path.join(root, decomposed, "work/log.md"), "Earlier.\n")
  git(root, ["add", "-A"])
  git(root, ["commit", "-qm", "accent"])
  const names = () => git(root, ["-c", "core.quotepath=false", "ls-tree", "-r", "--name-only", "HEAD"])
  const before = names()
  await deskWrites(root, entry("One."), `${composed}/work/log.md`)
  await deskWrites(root, entry("Two."), `${decomposed}/work/log.md`)
  assert.equal(commitWaitingLogs(root), "committed")
  assert.deepEqual(waitingLogs(root), [])
  assert.equal(names(), before)
})

test("a Git that cannot list its files leaves every entry waiting", async (t) => {
  const { root } = await desk(t)
  await fs.mkdir(path.join(root, "track/new"))
  await deskWrites(root, `${logHeader("track", "new")}${entry("New.")}`, "track/new/log.md")
  for (const option of ["-z", "--others"]) {
    const broken = (command, args, options) => args.includes("ls-files") && args.includes(option) ? { status: 128, stdout: "", stderr: "" } : spawnSync(command, args, options)
    assert.equal(commitWaitingLogs(root, broken), "commit_failed")
    assert.deepEqual(waitingLogs(root, broken), ["track/new/log.md"])
    assert.equal(otherTextState(root, "track/new/log.md", broken), null)
    assert.equal(adoptOlderEntries(root, broken), false)
  }
  assert.equal(commitWaitingLogs(root), "committed")
})

test("a Git folder that is a link works, and a desk folder that is gone throws nowhere", { skip: process.platform === "win32" && "links need rights on Windows" }, async (t) => {
  const { root } = await desk(t)
  await fs.rename(path.join(root, ".git"), `${root}-gitdir`)
  symlinkSync(`${root}-gitdir`, path.join(root, ".git"))
  assert.equal((await log(root, "Through a linked Git folder.")).status, "logged")
  assert.equal(commitWaitingLogs(root), "committed")
  assert.match(git(root, ["show", `HEAD:${LOG}`]), /Through a linked Git folder\./u)
  const gone = `${root}-gone`
  assert.deepEqual(waitingLogs(gone), [])
  await settleLogs(gone, { sleep: () => Promise.resolve(), quietMs: 0 })
  assert.equal(commitWaitingLogs(gone), "commit_failed")
  assert.equal(otherTextState(gone, LOG, spawnSync), null)
})

test("a log in an ignored folder, and one whose folder is gone, are not committed", async (t) => {
  const { root } = await desk(t)
  await fs.writeFile(path.join(root, ".gitignore"), "/private/\n")
  await fs.mkdir(path.join(root, "private/work"), { recursive: true })
  await deskWrites(root, entry("Private."), "private/work/log.md")
  await fs.mkdir(path.join(root, "track/Gone"))
  await deskWrites(root, entry("Gone."), "track/Gone/log.md")
  await removeTree(path.join(root, "track/Gone"))
  git(root, ["update-index", "--add", "--cacheinfo", `100644,${git(root, ["rev-parse", `HEAD:${LOG}`]).trim()},track/gone/log.md`])
  assert.equal(commitWaitingLogs(root), "empty")
})

test("a new log commits on a desk with very many files", async (t) => {
  const { root } = await desk(t)
  await fs.mkdir(path.join(root, "track/new"))
  await deskWrites(root, `${logHeader("track", "new")}${entry("New.")}`, "track/new/log.md")
  const many = Array.from({ length: 200_000 }, (_, i) => `notes/${i}.md\0`).join("")
  const large = (command, args, options) => {
    const result = spawnSync(command, args, options)
    return args.includes("ls-tree") && args.at(-1) === "HEAD" ? { ...result, stdout: `${result.stdout}${many}` } : result
  }
  assert.equal(commitWaitingLogs(root, large), "committed")
  assert.match(git(root, ["show", "HEAD:track/new/log.md"]), /New\./u)
})

test("an entry logged while the log's rename is staged waits for that commit", async (t) => {
  const { root } = await desk(t)
  git(root, ["mv", "track/work", "track/renamed"])
  await deskWrites(root, entry("Ours."), "track/renamed/log.md")
  assert.equal(commitWaitingLogs(root), "stage_failed")
  assert.deepEqual(waitingLogs(root), ["track/renamed/log.md"])
  git(root, ["commit", "-qm", "Rename"])
  assert.equal(commitWaitingLogs(root), "committed")
  assert.equal(git(root, ["show", "HEAD:track/renamed/log.md"]), `Earlier.\n${entry("Ours.")}`)
})

test("a second entry before a repository's first commit is committed with the first", async (t) => {
  const { root } = await desk(t)
  git(root, ["checkout", "-q", "--orphan", "fresh"])
  git(root, ["rm", "-rqf", "--cached", "."])
  await fs.rm(path.join(root, LOG))
  await deskWrites(root, entry("First."))
  git(root, ["add", "--", LOG])
  await deskWrites(root, entry("Second."))
  git(root, ["remote", "remove", "origin"])
  assert.equal(commitWaitingLogs(root), "committed")
  assert.equal(git(root, ["show", `HEAD:${LOG}`]), `${entry("First.")}${entry("Second.")}`)
})

test("an entry in a log that belongs to another repository is not remembered as the desk's", async (t) => {
  const { root } = await desk(t)
  const nested = path.join(root, "track/other")
  git(nested, ["init", "-q"])
  rememberLogEntry(root, OTHER, [entry("Nested.")])
  await append(root, entry("Nested."), OTHER)
  assert.equal(otherTextState(root, OTHER, spawnSync), false)
  await removeTree(path.join(nested, ".git"))
  assert.equal(otherTextState(root, OTHER, spawnSync), true)
})

test("a moved log's text still counts as Desk's when Git can't say what moved, and nobody can tell when it can't say what is gone or read the text", async (t) => {
  const { root } = await desk(t)
  await deskWrites(root, entry("Ruling: keep it."))
  git(root, ["add", "."])
  git(root, ["mv", "track/work", "track/moved"])
  const state = (spawnGit) => otherTextState(root, "track/moved/log.md", spawnGit)
  assert.deepEqual([state(spawnSync), state(failing("-M10%")), state(failing("--cached")), state(failing("cat-file"))], [false, false, null, null])
})

const cut = (verb) => failing(verb, { status: null, error: new Error("timed out"), stdout: "", stderr: "" })

test("a moved log without an entry from Desk is nobody's draft, and nobody can tell when Git can't list the moves", async (t) => {
  const { root } = await desk(t)
  git(root, ["mv", "track/work", "track/moved"])
  const state = (spawnGit) => otherTextState(root, "track/moved/log.md", spawnGit)
  assert.deepEqual([state(spawnSync), state(failing("-M10%")), state(cut("-M10%"))], [false, null, null])
  await append(root, DRAFT, "track/moved/log.md")
  assert.deepEqual([state(spawnSync), state(cut("-M10%"))], [true, null])
})

test("main's newer text in a log is nobody's draft, and nobody can tell when Git is cut off saying where the branch publishes", async (t) => {
  const { root } = await desk(t)
  git(root, ["remote", "set-head", "origin", "main"])
  git(root, ["checkout", "-qb", "work"])
  await append(root, entry("On main."))
  const newer = await read(root)
  git(root, ["commit", "-qam", "Newer"])
  git(root, ["push", "-q", "origin", "work:main"])
  git(root, ["reset", "-q", "--hard", "HEAD~1"])
  await fs.writeFile(path.join(root, LOG), newer)
  git(root, ["add", "."])
  assert.deepEqual([otherTextState(root, LOG, spawnSync), otherTextState(root, LOG, cut("symbolic-ref"))], [false, null])
})

test("a log outside Git has no place files to commit", async () => {
  const root = await mkTempRoot("desk-log-outside-git-")
  writeFileSync(path.join(root, "log.md"), "# Log\n")
  assert.equal(logPlaces(root, "log.md", spawnSync), null)
})

test("a log's place files are listed only when Git says it doesn't ignore them", async (t) => {
  const { root } = await desk(t, { tracked: false })
  const rel = LOG
  const name = `.desk-place-log-${"a".repeat(64)}-33333333-3333-4333-8333-333333333333.json`
  assert.ok(recordLogEntry(root, rel, ["entry\n"], { place: { name, text: "{}\n" }, occurrence: 1 }))
  await fs.writeFile(path.join(root, rel), "entry\n")
  assert.deepEqual(logPlaces(root, rel, spawnSync), [path.posix.join(path.posix.dirname(LOG), name)])
  assert.equal(logPlaces(root, rel, () => ({ error: new Error("cut off"), status: null })), null)
  await fs.appendFile(path.join(root, ".git/info/exclude"), ".desk-place-log-*\n")
  assert.equal(logPlaces(root, rel, spawnSync), null)
})

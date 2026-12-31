// What a push worker still does after another worker has published every waiting save (#4407, #4217 check 4).
//
// The workers are real sync-push.js processes on throwaway repositories. A `git` in front of the real one records each command with the
// worker that ran it, and holds the first worker inside one replay step while the peer runs. Its counts start only once the remote is
// confirmed to hold what the peer sent.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawn, spawnSync } from "node:child_process"
import { existsSync, readFileSync, appendFileSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { pathToFileURL } from "node:url"
import { setTimeout as sleep } from "node:timers/promises"
import { mkTempRoot } from "../_temp_roots.js"
import { SYNC_PUSH_SCRIPT } from "./_admission_isolation_helpers.js"
import { bare, commit, git, mkShared, requireLinear, subjectsOnOrigin } from "./_sync_delivery.js"
import { recordToolCommit } from "../../../../../plugins/desk/mcp/src/util/tool-commits.js"
import { markLogsPending, readSyncStatus, updateSyncStatus } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { syncStatusPath } from "../../../../../plugins/desk/mcp/src/runtime/push-order.js"
import { recordLogEntry } from "../../../../../plugins/desk/mcp/src/runtime/log-entries.js"

const WORKER = pathToFileURL(path.join(path.dirname(SYNC_PUSH_SCRIPT), "..", "src", "runtime", "sync-worker.js")).href
const SAVES = 20
// The first worker is held inside this step, so it has two finished ones behind it.
const HELD_STEP = 3
const skip = process.platform === "win32" && "the recording `git` is a shell script"
const WITHHELD = "tasks/page.html"
const ALSO_WITHHELD = "tasks/second.html"
const LOG = "tasks/ship/log.md"
const subjects = Array.from({ length: SAVES }, (_, i) => `save ${String(i + 1).padStart(2, "0")}`)

// A crew desk replays all its saves at once and follows what was published. After a squash merge, Git also lists the merged saves as unpublished for good.
const KINDS = [["a desk", {}], ["a crew desk", { crew: true }], ["a crew desk with squash-merged saves", { crew: true, squashed: true }]]

// The two edits are close enough to be in each other's patch context, and far enough apart to merge.
const both = (top, bottom) => `${top}\nunchanged\nunchanged\n${bottom}\n`

// With `merged`, one more waiting save edits a file the remote has also changed, so what is published has a different patch.
// With `withheld`, the desk also holds a file its own guard refuses to publish: "new", or "earlier" when a delivery has already worked around it.
// With `two`, the guard refuses two files and names one at a time, so publishing around them takes a third push.
// The first worker is held inside its third replay step, or with `heldAt` in its first "fetch" or "push". `holdInGuard: "first 2"` holds that
// worker inside the guard's second refusal instead. The held command fails when the test has written `fail`, and while `no-commits` is there, no
// worker can commit a log entry. `holdPeerOnceRecorded` holds the peer right after it has recorded its new checkpoint.
async function world({ crew = false, squashed = false, merged = false, linear = false, withheld = null, two = false, heldAt = "cherry-pick", holdInGuard = null, holdPeerOnceRecorded = false } = {}) {
  const shared = await mkShared()
  const { origin, desk, elsewhere } = shared
  const dir = await mkTempRoot("desk-peer-published-")
  const log = path.join(dir, "git.log")
  writeFileSync(log, "")
  if (crew || merged) {
    if (crew) await commit(desk, "_meta/crew.json", "{}\n", "crew desk")
    if (merged) await commit(desk, "tasks/both.md", both("top", "bottom"), "a file both sides edit")
    git(desk, ["push", "-q", "origin", "HEAD:main"])
    git(elsewhere, ["pull", "-q", "--ff-only"])
  }
  if (squashed) {
    for (const text of ["draft", "reviewed"]) {
      await commit(desk, "tasks/earlier.md", `${text}\n`, `earlier ${text}`)
      recordToolCommit(desk, process.env, git(desk, ["rev-parse", "HEAD"]).trim())
    }
    const head = git(desk, ["rev-parse", "HEAD"]).trim()
    git(elsewhere, ["fetch", "-q", desk, "main"])
    git(elsewhere, ["merge", "-q", "--squash", "FETCH_HEAD"])
    git(elsewhere, ["commit", "-q", "-m", "earlier saves (#1)"])
    const merge = git(elsewhere, ["rev-parse", "HEAD"]).trim()
    updateSyncStatus(desk, process.env, { publication: { head, source_head: head, base: "main", merge } })
  }
  if (withheld) {
    writeFileSync(path.join(dir, "hold-in-guard"), holdInGuard ?? "nobody")
    writeFileSync(path.join(desk, ".git", "hooks", "pre-push"), `#!/bin/sh
while read -r _ sha _ _; do
  for file in ${WITHHELD} ${ALSO_WITHHELD}; do
    git ls-tree -r --name-only "$sha" | grep -qx "$file" || continue
    printf '%s\\n' cit.context-guard.tree/1 'publication-guard: admission: refs/heads/main: context admission refused' "::error::$file: not allowed here" >&2
    echo . >> "${dir}/$DESK_ROLE-refused"
    if [ "$DESK_ROLE $(grep -c . "${dir}/$DESK_ROLE-refused")" = "$(cat '${dir}/hold-in-guard')" ]; then
      : > "${dir}/$DESK_ROLE-held"
      while [ ! -e "${dir}/$DESK_ROLE-go" ]; do sleep 0.05; done
    fi
    exit 1
  done
done
`, { mode: 0o755 })
    await commit(desk, WITHHELD, "<p>private</p>\n", "a file the guard refuses")
    recordToolCommit(desk, process.env, git(desk, ["rev-parse", "HEAD"]).trim())
    if (two) {
      await commit(desk, ALSO_WITHHELD, "<p>also private</p>\n", "another file the guard refuses")
      recordToolCommit(desk, process.env, git(desk, ["rev-parse", "HEAD"]).trim())
    }
    if (withheld === "earlier") {
      await commit(desk, "tasks/beside.md", "beside\n", "beside it")
      spawnSync(process.execPath, [SYNC_PUSH_SCRIPT, "--root", desk, "--debounce-ms", "0"], { env: process.env, encoding: "utf8", timeout: 120_000 })
      assert.deepEqual(readSyncStatus({ root: desk, env: process.env }).quarantine?.paths.map((entry) => entry.path), [WITHHELD])
      git(elsewhere, ["pull", "-q", "--ff-only"])
    }
  }
  await commit(elsewhere, "notes/remote.md", "elsewhere\n", "elsewhere")
  if (merged) await commit(elsewhere, "tasks/both.md", both("top from elsewhere", "bottom"), "their edit")
  git(elsewhere, ["push", "-q", "origin", "HEAD:main"])
  for (const [i, subject] of subjects.entries()) {
    await commit(desk, `tasks/m${i}.md`, `${subject}\n`, subject)
    recordToolCommit(desk, process.env, git(desk, ["rev-parse", "HEAD"]).trim())
  }
  if (merged) {
    await commit(desk, "tasks/both.md", both("top", "bottom from the desk"), "our edit")
    recordToolCommit(desk, process.env, git(desk, ["rev-parse", "HEAD"]).trim())
  }
  if (linear) requireLinear(origin)
  const real = spawnSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim()
  const tip = git(desk, ["rev-parse", "HEAD"]).trim()
  mkdirSync(path.join(dir, "bin"))
  writeFileSync(path.join(dir, "bin", "git"), `#!/bin/sh
if [ -n "$DESK_ROLE" ]; then
  printf '%s %s \\n' "$DESK_ROLE" "$*" >> '${log}'
  case "$DESK_ROLE: $* " in first:*" ${heldAt} "*)
    if [ "$(grep -c '^first .* ${heldAt} ' '${log}')" -eq ${heldAt === "cherry-pick" ? HELD_STEP : 1} ]; then
      : > '${dir}/first-held'
      while [ ! -e '${dir}/first-go' ]; do sleep 0.05; done
      if [ -e '${dir}/fail' ]; then echo 'fatal: unable to access the remote: Could not resolve host' >&2; exit 128; fi
    fi ;;
  esac
  case " $* " in *" commit-tree "*" -F "*)
    if [ -e '${dir}/no-commits' ]; then echo 'fatal: the machine is too busy' >&2; exit 128; fi ;;
  esac
  if [ '${holdPeerOnceRecorded}' = true ] && [ "$DESK_ROLE" = peer ] && grep -q '"base_head": *"${tip}"' '${syncStatusPath({ root: desk, env: process.env })}'; then
    : > '${dir}/peer-held'
    while [ ! -e '${dir}/peer-go' ]; do sleep 0.05; done
  fi
fi
exec '${real}' "$@"
`, { mode: 0o755 })
  const env = (role) => {
    const { NODE_TEST_CONTEXT: _, ...inherited } = process.env
    return { ...inherited, DESK_ROLE: role, PATH: `${path.join(dir, "bin")}${path.delimiter}${process.env.PATH}` }
  }
  const args = [SYNC_PUSH_SCRIPT, "--root", desk, "--debounce-ms", "0"]
  const run = (role, launch = args) => spawnSync(process.execPath, launch, { env: env(role), encoding: "utf8", timeout: 120_000 })
  // The same worker, without the 82 s it would spend waiting between retries.
  const runWithoutRetries = (role) => run(role, ["--input-type=module", "-e", `
    import { runPushWorker, runSyncPushCli } from ${JSON.stringify(WORKER)}
    process.exitCode = await runSyncPushCli({ argv: ${JSON.stringify(args.slice(1))}, runWorker: (options) => runPushWorker({ ...options, retryDelaysMs: [] }) })
  `])

  // A worker, stopped where the world holds it.
  const start = async (t, role) => {
    const [held, go] = [path.join(dir, `${role}-held`), path.join(dir, `${role}-go`)]
    // Piped output keeps the worker in this process. With no output it hands itself to a shell that waits its turn (push-order.js).
    const child = spawn(process.execPath, args, { env: env(role), detached: true, stdio: ["ignore", "pipe", "pipe"] })
    let said = ""
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { said += chunk })
    const exited = new Promise((resolve) => child.on("exit", resolve))
    // The held step ends on its own if the test never opens the gate.
    t.after(() => writeFileSync(go, ""))
    for (let waited = 0; !existsSync(held); waited += 1) {
      assert.ok(waited < 1200 && child.exitCode === null, `the ${role} worker reaches the place it is held: ${said}`)
      await sleep(50)
    }
    return { child, exited, said: () => said, release: () => { writeFileSync(go, ""); return exited } }
  }
  const startFirst = (t) => start(t, "first")

  // Replay steps and pushes `role` started, before and after the moment the test marked.
  const counts = (role) => {
    const lines = readFileSync(log, "utf8").split("\n")
    const at = lines.indexOf("MARK")
    const of = (part) => {
      const mine = part.filter((line) => line.startsWith(`${role} `))
      return {
        steps: mine.filter((line) => line.includes(" cherry-pick ")).length,
        pushes: mine.filter((line) => line.includes(" push ")).length,
      }
    }
    return { before: of(at < 0 ? lines : lines.slice(0, at)), after: of(at < 0 ? [] : lines.slice(at + 1)) }
  }
  const mark = () => appendFileSync(log, "MARK\n")

  // Asked of the remote itself, through a clone of its own: fetching in the desk would tell the first worker.
  // The waiting saves are copied there now, because the desk's branch moves on once they are published.
  const pending = git(desk, ["rev-parse", "HEAD"]).trim()
  git(elsewhere, ["fetch", "-q", desk, "main"])
  const listed = () => {
    git(elsewhere, ["fetch", "-q", "origin"])
    return git(elsewhere, ["log", "--right-only", "--cherry-pick", "--no-merges", "--format=%s", `origin/main...${pending}`]).split("\n")
  }
  const unpublished = () => listed().filter((subject) => subject.startsWith("save ")).sort()
  // Another clone publishes the first `count` saves, and the desk fetches them. Its own committer keeps its copies from being the very
  // commits the first worker builds, which happens when both are made in the same second.
  const publishSome = (count) => {
    git(elsewhere, ["-c", "user.name=Elsewhere", "cherry-pick", `${pending}~${SAVES}..${pending}~${SAVES - count}`])
    git(elsewhere, ["push", "-q", "origin", "HEAD:main"])
    git(desk, ["fetch", "-q"])
  }
  const exactlyOnce = () => {
    assert.deepEqual(subjectsOnOrigin(origin).filter((subject) => subject.startsWith("save ")).sort(), subjects)
    for (const [i, subject] of subjects.entries()) assert.equal(bare(origin, ["show", `main:tasks/m${i}.md`]), `${subject}\n`)
  }
  const nextRunIsQuiet = () => {
    const tip = bare(origin, ["rev-parse", "main"])
    const result = run("next")
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(counts("next").after, { steps: 0, pushes: 0 })
    assert.equal(bare(origin, ["rev-parse", "main"]), tip)
  }
  // The remote takes this many of the peer's pushes and refuses the rest.
  const refusePeerAfter = (accepted) => {
    mkdirSync(path.join(origin, "hooks"), { recursive: true })
    writeFileSync(path.join(origin, "hooks", "pre-receive"), `#!/bin/sh
[ "$DESK_ROLE" = peer ] || exit 0
echo . >> '${dir}/peer-received'
[ "$(wc -l < '${dir}/peer-received')" -le ${accepted} ]
`, { mode: 0o755 })
  }
  return { ...shared, dir, pending, run, start, runWithoutRetries, startFirst, counts, mark, listed, unpublished, exactlyOnce, nextRunIsQuiet, refusePeerAfter, publishSome }
}

const report = (t, w) => {
  for (const role of ["first", "peer", "next"]) t.diagnostic(`${role}: ${JSON.stringify(w.counts(role))}`)
}

for (const [name, kind] of KINDS) {
  test(`after another worker publishes every waiting save on ${name}, the first one replays and pushes nothing more`, { skip }, async (t) => {
    const w = await world(kind)
    const first = await w.startFirst(t)
    assert.equal(w.run("peer").status, 0)
    assert.deepEqual(w.unpublished(), [], "the remote holds exactly the waiting saves")
    w.mark()
    const status = await first.release()
    report(t, w)
    assert.equal(status, 0, first.said())
    // The third step was already running when the peer published.
    assert.deepEqual(w.counts("first"), { before: { steps: HELD_STEP, pushes: 0 }, after: { steps: 0, pushes: 0 } })
    assert.ok(w.counts("peer").before.pushes > 0)
    w.exactlyOnce()
    w.nextRunIsQuiet()
  })

  test(`a peer whose push fails on ${name} has published nothing, so the first worker goes on`, { skip }, async (t) => {
    const w = await world(kind)
    w.refusePeerAfter(0)
    const first = await w.startFirst(t)
    assert.notEqual(w.runWithoutRetries("peer").status, 0)
    assert.ok(w.counts("peer").before.pushes > 0, "the peer tried")
    assert.deepEqual(w.unpublished(), subjects)
    w.mark()
    const status = await first.release()
    report(t, w)
    const { after } = w.counts("first")
    assert.ok(after.steps >= SAVES - HELD_STEP, JSON.stringify(after))
    if (kind.squashed) {
      // The peer changed the shared publication record, so the first worker stops before its push and the next run publishes.
      assert.equal(status, 1)
      assert.deepEqual(w.unpublished(), subjects)
      assert.equal(w.run("later").status, 0)
    } else {
      assert.equal(status, 0)
      assert.ok(after.pushes > 0, JSON.stringify(after))
    }
    w.exactlyOnce()
    w.nextRunIsQuiet()
  })

  test(`a peer that publishes only some saves on ${name} is not taken to have finished`, { skip }, async (t) => {
    const w = await world(kind)
    const first = await w.startFirst(t)
    if (kind.crew) w.publishSome(16)
    else {
      // The remote takes the peer's first batch of 16 and nothing after it. A crew desk sends everything in one push.
      w.refusePeerAfter(1)
      assert.notEqual(w.runWithoutRetries("peer").status, 0)
    }
    assert.deepEqual(w.unpublished(), subjects.slice(16))
    w.mark()
    const status = await first.release()
    report(t, w)
    const { after } = w.counts("first")
    assert.ok(after.steps >= SAVES - 16 && after.pushes > 0, JSON.stringify(after))
    if (kind.crew && !kind.squashed) {
      // With no receipt for an earlier publication, a crew desk asks for a review rather than guess which saves landed. It keeps them all.
      assert.equal(status, 1)
      assert.deepEqual(w.unpublished(), subjects.slice(16))
      assert.equal(git(w.desk, ["rev-parse", "HEAD"]).trim(), w.pending)
      return
    }
    assert.equal(status, 0)
    w.exactlyOnce()
    w.nextRunIsQuiet()
  })

  test(`saves left on ${name} by a worker that was killed mid-replay are published once by the next one`, { skip }, async (t) => {
    const w = await world(kind)
    const first = await w.startFirst(t)
    process.kill(-first.child.pid, "SIGKILL")
    await first.exited
    assert.deepEqual(w.unpublished(), subjects)
    w.mark()
    assert.equal(w.run("peer").status, 0)
    report(t, w)
    assert.deepEqual(w.unpublished(), [])
    w.exactlyOnce()
    w.nextRunIsQuiet()
  })
}

// With no receipt, a crew desk asks for a review before its first replay step when a waiting save edits a file the remote also changed.
const RECEIPT = { crew: true, squashed: true }
for (const [name, kind, { dirty = false, later = false } = {}] of [
  ["a save merged with a remote edit", { ...RECEIPT, merged: true }],
  ["a save merged with a remote edit, under an uncommitted edit", { ...RECEIPT, merged: true }, { dirty: true }],
  ["everything and a newer save", RECEIPT, { later: true }],
  ["everything and a newer save, under an uncommitted edit", RECEIPT, { dirty: true, later: true }],
  ["a merged save and a newer one, under an uncommitted edit", { ...RECEIPT, merged: true }, { dirty: true, later: true }],
  ["a merged save on a desk whose remote refuses merge commits", { merged: true, linear: true }],
]) {
  test(`the first worker stops once another has published ${name}`, { skip }, async (t) => {
    const w = await world(kind)
    const first = await w.startFirst(t)
    if (later) {
      await commit(w.desk, "tasks/later.md", "later\n", "later save")
      recordToolCommit(w.desk, process.env, git(w.desk, ["rev-parse", "HEAD"]).trim())
    }
    const draft = path.join(w.desk, "tasks/earlier.md")
    if (dirty) writeFileSync(draft, "somebody is still writing\n")
    const peer = w.run("peer").status
    const once = (subject) => assert.equal(subjectsOnOrigin(w.origin).filter((line) => line === subject).length, 1, subject)
    const published = () => {
      w.exactlyOnce()
      if (later) once("later save")
      if (kind.merged) {
        once("our edit")
        assert.ok(w.listed().includes("our edit"), "the published copy has a different patch, so Git still lists the save")
        assert.equal(bare(w.origin, ["show", "main:tasks/both.md"]), both("top from elsewhere", "bottom from the desk"))
      }
    }
    published()
    assert.equal(readSyncStatus({ root: w.desk, env: process.env }).blocked, false)
    w.mark()
    const status = await first.release()
    report(t, w)
    assert.deepEqual(w.counts("first"), { before: { steps: HELD_STEP, pushes: 0 }, after: { steps: 0, pushes: 0 } }, first.said())
    published()
    assert.equal(status, peer, first.said())
    const recorded = readSyncStatus({ root: w.desk, env: process.env })
    assert.equal(recorded.blocked, false, recorded.reason)
    if (dirty) {
      assert.equal(readFileSync(draft, "utf8"), "somebody is still writing\n")
      assert.equal(recorded.checkout.reason, "local_changes")
    } else w.nextRunIsQuiet()
  })
}

for (const [how, leave] of [
  ["switches to another branch", async (desk) => { git(desk, ["switch", "-q", "-c", "other"]); await commit(desk, "notes/other.md", "other\n", "other work") }],
  ["detaches HEAD", (desk) => git(desk, ["checkout", "-q", "--detach", "HEAD~1"])],
]) {
  test(`saves that need a review are still reported when somebody ${how} during the delivery`, { skip }, async (t) => {
    const w = await world({ crew: true, heldAt: "fetch" })
    const first = await w.startFirst(t)
    w.publishSome(16)
    const tip = bare(w.origin, ["rev-parse", "main"])
    await leave(w.desk)
    // The run itself ends by asking for the original branch back, so what counts is the record.
    await first.release()
    assert.equal(bare(w.origin, ["rev-parse", "main"]), tip)
    assert.equal(git(w.desk, ["rev-parse", "main"]).trim(), w.pending)
    git(w.desk, ["switch", "-q", "main"])
    const { blocked, reason } = readSyncStatus({ root: w.desk, env: process.env })
    assert.deepEqual({ blocked, reason }, { blocked: true, reason: "publication_unverified" }, first.said())
  })
}

// A delivery around a withheld file publishes the other saves as one commit, and Git goes on listing them all (#4479).
const PAGES = new Map([[WITHHELD, "<p>private</p>\n"], [ALSO_WITHHELD, "<p>also private</p>\n"]])

const landedOnce = (w, file, content) => {
  assert.equal(bare(w.origin, ["show", `main:${file}`]), content)
  assert.equal(bare(w.origin, ["log", "--format=%h", "main", "--", file]).trim().split("\n").length, 1, file)
}

// Every save is on the remote once, and the desk's record says what is withheld: `held`, or nothing when the guard allows it all.
const allPublishedBut = (w, held = [WITHHELD]) => {
  for (const [i, subject] of subjects.entries()) landedOnce(w, `tasks/m${i}.md`, `${subject}\n`)
  const { blocked, reason, paths, partial_delivery, quarantine } = readSyncStatus({ root: w.desk, env: process.env })
  const recorded = { blocked, reason, paths, partial_delivery, held: quarantine?.paths.map((entry) => entry.path) }
  for (const file of held.length ? held : [WITHHELD]) {
    assert.equal(readFileSync(path.join(w.desk, file), "utf8"), PAGES.get(file))
    if (held.length) assert.equal(bare(w.origin, ["log", "--format=%h", "main", "--", file]), "")
    else landedOnce(w, file, PAGES.get(file))
  }
  assert.deepEqual(recorded, held.length
    ? { blocked: true, reason: "admission_blocked", paths: held, partial_delivery: true, held }
    : { blocked: false, reason: null, paths: [], partial_delivery: false, held: undefined })
}

// A running shell reads its script as it goes, so the new guard replaces the file instead of being written into it.
const repairGuard = (w) => {
  const hook = path.join(w.desk, ".git", "hooks", "pre-push")
  writeFileSync(`${hook}.new`, "#!/bin/sh\n", { mode: 0o755 })
  renameSync(`${hook}.new`, hook)
}

const nextReplaysNothing = (t, w) => {
  const tip = bare(w.origin, ["rev-parse", "main"])
  w.run("next")
  t.diagnostic(`next: ${JSON.stringify(w.counts("next"))}`)
  assert.equal(w.counts("next").after.steps, 0)
  assert.equal(bare(w.origin, ["rev-parse", "main"]), tip)
}

for (const [name, kind, { later = false, allowed = false } = {}] of [
  ["a desk that has withheld a file before", { withheld: "earlier" }],
  ["a crew desk that has withheld a file before", { withheld: "earlier", crew: true }],
  ["a desk that withholds a file for the first time", { withheld: "new" }],
  ["a crew desk that withholds a file for the first time", { withheld: "new", crew: true }],
  ["a desk that withholds a file and then gets a newer save", { withheld: "earlier" }, { later: true }],
  ["a desk whose withheld file is now allowed", { withheld: "earlier" }, { allowed: true }],
]) {
  test(`the first worker stops once another has published all it can on ${name}`, { skip }, async (t) => {
    const w = await world(kind)
    const held = allowed ? [] : [WITHHELD]
    const first = await w.startFirst(t)
    if (allowed) repairGuard(w)
    const peer = w.run("peer")
    allPublishedBut(w, held)
    const tip = bare(w.origin, ["rev-parse", "main"])
    if (later) await commit(w.desk, "tasks/later.md", "later\n", "later save")
    w.mark()
    const status = await first.release()
    report(t, w)
    allPublishedBut(w, held)
    assert.equal(status, peer.status, first.said())
    const { before, after } = w.counts("first")
    assert.deepEqual(before, { steps: HELD_STEP, pushes: 0 })
    if (later) {
      // Only the newer save is replayed. Its push is refused with the withheld file in it, then goes through without.
      assert.deepEqual(after, { steps: 1, pushes: 2 }, first.said())
      landedOnce(w, "tasks/later.md", "later\n")
    } else {
      assert.deepEqual(after, { steps: 0, pushes: 0 }, first.said())
      assert.equal(bare(w.origin, ["rev-parse", "main"]), tip)
    }
    nextReplaysNothing(t, w)
    allPublishedBut(w, held)
  })
}

for (const withheld of ["earlier", "new"]) {
  const time = withheld === "new" ? "for the first time" : "again"

  for (const command of ["fetch", "push"]) {
    test(`a worker whose ${command} fails after another withheld a file ${time} keeps that worker's record`, { skip }, async (t) => {
      const w = await world({ withheld, heldAt: command })
      const first = await w.startFirst(t)
      w.run("peer")
      allPublishedBut(w)
      const recorded = readSyncStatus({ root: w.desk, env: process.env })
      const tip = bare(w.origin, ["rev-parse", "main"])
      writeFileSync(path.join(w.dir, "fail"), "")
      w.mark()
      await first.release()
      report(t, w)
      assert.deepEqual(w.counts("first").after, { steps: 0, pushes: 0 }, first.said())
      assert.equal(bare(w.origin, ["rev-parse", "main"]), tip)
      assert.deepEqual(readSyncStatus({ root: w.desk, env: process.env }).quarantine, recorded.quarantine)
      allPublishedBut(w)
      nextReplaysNothing(t, w)
    })
  }

  test(`the record is right when a worker that withheld a file ${time} is killed before it has counted what is left`, { skip }, async (t) => {
    const w = await world({ withheld, holdPeerOnceRecorded: true })
    const old = { at: "2026-01-01T00:00:00.000Z", last_push_at: "2026-01-01T00:00:00.000Z" }
    updateSyncStatus(w.desk, process.env, { ...old, blocked: true, reason: "unreachable", error: "an old failure", unpushed: 99 })
    const first = await w.startFirst(t)
    const peer = await w.start(t, "peer")
    process.kill(-peer.child.pid, "SIGKILL")
    await peer.exited
    // Until somebody counts, the record says the count isn't known.
    allPublishedBut(w)
    assert.equal(readSyncStatus({ root: w.desk, env: process.env }).unpushed, null)
    w.mark()
    await first.release()
    report(t, w)
    assert.deepEqual(w.counts("first").after, { steps: 0, pushes: 0 }, first.said())
    allPublishedBut(w)
    const recorded = readSyncStatus({ root: w.desk, env: process.env })
    assert.ok(recorded.at > old.at && recorded.last_push_at > old.last_push_at, JSON.stringify(recorded))
    assert.doesNotMatch(recorded.error, /an old failure/u)
    nextReplaysNothing(t, w)
    assert.equal(recorded.unpushed, readSyncStatus({ root: w.desk, env: process.env }).unpushed)
    assert.ok(recorded.unpushed > 0 && recorded.unpushed < 99, String(recorded.unpushed))
  })

  test(`a guard repaired after it refused a file ${time} is asked again by the worker started for that`, { skip }, async (t) => {
    const w = await world({ withheld, holdInGuard: `peer ${withheld === "new" ? 2 : 1}` })
    const peer = await w.start(t, "peer")
    repairGuard(w)
    const first = await w.startFirst(t)
    await peer.release()
    allPublishedBut(w)
    w.mark()
    assert.equal(await first.release(), 0, first.said())
    report(t, w)
    assert.deepEqual(w.counts("first").after, { steps: 0, pushes: 1 }, first.said())
    allPublishedBut(w, [])
    w.nextRunIsQuiet()
  })
}

test("a log entry that couldn't be committed is tried again after another worker withheld a file", { skip }, async (t) => {
  const w = await world({ withheld: "earlier" })
  const entry = "\n## 2026-12-30 18:21\n\nstill waiting\n"
  await commit(w.desk, LOG, "# Log\n", "a log")
  assert.ok(recordLogEntry(w.desk, LOG, [entry]))
  appendFileSync(path.join(w.desk, LOG), entry)
  markLogsPending({ root: w.desk, env: process.env })
  const noCommits = path.join(w.dir, "no-commits")
  writeFileSync(noCommits, "")
  const first = await w.startFirst(t)
  w.runWithoutRetries("peer")
  allPublishedBut(w)
  assert.equal(bare(w.origin, ["show", `main:${LOG}`]), "# Log\n")
  rmSync(noCommits)
  w.mark()
  await first.release()
  report(t, w)
  assert.equal(w.counts("first").after.steps, 1, first.said())
  assert.equal(bare(w.origin, ["show", `main:${LOG}`]).split("still waiting").length, 2)
  allPublishedBut(w)
  nextReplaysNothing(t, w)
})

// The guard refuses the first batch of saves, then all of them together, then all but the first file.
for (const [which, refusal] of [["first", 1], ["second", 2], ["third", 3]]) {
  test(`a worker inside the guard's ${which} refusal pushes nothing more once another has published`, { skip }, async (t) => {
    const w = await world({ withheld: "new", two: true, heldAt: "nothing", holdInGuard: `first ${refusal}` })
    const first = await w.startFirst(t)
    w.run("peer")
    allPublishedBut(w, [WITHHELD, ALSO_WITHHELD])
    const tip = bare(w.origin, ["rev-parse", "main"])
    w.mark()
    await first.release()
    report(t, w)
    const { before, after } = w.counts("first")
    assert.equal(before.pushes, refusal)
    assert.deepEqual(after, { steps: 0, pushes: 0 }, first.said())
    assert.equal(bare(w.origin, ["rev-parse", "main"]), tip)
    allPublishedBut(w, [WITHHELD, ALSO_WITHHELD])
    nextReplaysNothing(t, w)
  })
}

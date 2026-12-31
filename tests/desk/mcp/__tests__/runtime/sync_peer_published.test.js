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
import { isDeepStrictEqual } from "node:util"
import { setTimeout as sleep } from "node:timers/promises"
import { mkTempRoot } from "../_temp_roots.js"
import { SYNC_PUSH_SCRIPT, commitFiles, instantClock, mkCrewFixture, prPublicationServer } from "./_admission_isolation_helpers.js"
import { bare, commit, git, mkShared, requireLinear, subjectsOnOrigin } from "./_sync_delivery.js"
import { recordToolCommit } from "../../../../../plugins/desk/mcp/src/util/tool-commits.js"
import { markLogsPending, readSyncStatus, runPushWorker, updateSyncStatus } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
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
// worker can commit a log entry. `holdPeerOnce` holds the peer right after it has "published" the saves, or "recorded" its new checkpoint.
async function world({ crew = false, squashed = false, merged = false, linear = false, withheld = null, two = false, heldAt = "cherry-pick", holdInGuard = null, holdPeerOnce = null, logged = false } = {}) {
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
  if (logged) await commit(desk, LOG, "# Log\n", "a log")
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
  if [ "$DESK_ROLE" = peer ] && ${{
    recorded: `grep -q '"base_head": *"${tip}"' '${syncStatusPath({ root: desk, env: process.env })}'`,
    published: `'${real}' --git-dir='${origin}' cat-file -e main:tasks/m${SAVES - 1}.md 2>/dev/null`,
  }[holdPeerOnce] ?? "false"}; then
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
  const withoutRetries = ["--input-type=module", "-e", `
    import { runPushWorker, runSyncPushCli } from ${JSON.stringify(WORKER)}
    process.exitCode = await runSyncPushCli({ argv: ${JSON.stringify(args.slice(1))}, runWorker: (options) => runPushWorker({ ...options, retryDelaysMs: [] }) })
  `]
  const runWithoutRetries = (role) => run(role, withoutRetries)

  const release = (role) => writeFileSync(path.join(dir, `${role}-go`), "")
  const isHeld = (role) => existsSync(path.join(dir, `${role}-held`))
  // A worker, stopped where the world holds it. With `asked`, it is the sync a person runs, which asks the guard again.
  const start = async (t, role, { retries = true, asked = false } = {}) => {
    // Piped output keeps the worker in this process. With no output it hands itself to a shell that waits its turn (push-order.js).
    const child = spawn(process.execPath, retries ? (asked ? args.slice(0, 3) : args) : withoutRetries, { env: env(role), detached: true, stdio: ["ignore", "pipe", "pipe"] })
    let said = ""
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { said += chunk })
    const exited = new Promise((resolve) => child.on("exit", resolve))
    // The held step ends on its own if the test never opens the gate.
    t.after(() => release(role))
    for (let waited = 0; !isHeld(role); waited += 1) {
      assert.ok(waited < 1200 && child.exitCode === null, `the ${role} worker reaches the place it is held: ${said}`)
      await sleep(50)
    }
    return { child, exited, said: () => said, release: () => { release(role); return exited } }
  }
  const startFirst = (t, options) => start(t, "first", options)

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
  // Every Git command `role` started after the mark.
  const ranSince = (role) => readFileSync(log, "utf8").split("MARK\n")[1].split("\n").filter((line) => line.startsWith(`${role} `))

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
  return { ...shared, dir, pending, run, start, release, isHeld, runWithoutRetries, startFirst, counts, mark, ranSince, listed, unpublished, exactlyOnce, nextRunIsQuiet, refusePeerAfter, publishSome }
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
    const w = await world({ withheld, holdPeerOnce: "recorded" })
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

for (const refused of [false, true]) test(`a worker keeps its own retries when another ${refused ? "is refused" : "counts what is left"} after it withheld a file`, { skip }, async (t) => {
  const w = await world({ withheld: "new", crew: true, logged: true, holdPeerOnce: "recorded" })
  const entry = "\n## 2026-12-31 08:30\n\nstill waiting\n"
  const first = await w.startFirst(t, { retries: false })
  const noCommits = path.join(w.dir, "no-commits")
  writeFileSync(noCommits, "")
  assert.ok(recordLogEntry(w.desk, LOG, [entry]))
  appendFileSync(path.join(w.desk, LOG), entry)
  markLogsPending({ root: w.desk, env: process.env })
  const peer = await w.start(t, "peer")
  assert.equal(readSyncStatus({ root: w.desk, env: process.env }).unpushed, null)
  await first.release()
  assert.ok(readSyncStatus({ root: w.desk, env: process.env }).unpushed > 0, first.said())
  if (refused) w.runWithoutRetries("third")
  rmSync(noCommits)
  w.mark()
  await peer.release()
  report(t, w)
  assert.equal(w.counts("peer").after.steps, 1, peer.said())
  assert.equal(bare(w.origin, ["show", `main:${LOG}`]).split("still waiting").length, 2, peer.said())
  allPublishedBut(w)
  nextReplaysNothing(t, w)
})

for (const withheld of ["earlier", "new"]) {
  test(`the first worker stops when a third was refused after another published (${withheld})`, { skip }, async (t) => {
    const w = await world({ withheld })
    const first = await w.startFirst(t, { asked: true })
    w.run("peer")
    w.run("third")
    allPublishedBut(w)
    const tip = bare(w.origin, ["rev-parse", "main"])
    w.mark()
    await first.release()
    report(t, w)
    assert.deepEqual(w.counts("first").after, { steps: 0, pushes: 0 }, first.said())
    assert.equal(bare(w.origin, ["rev-parse", "main"]), tip)
    allPublishedBut(w)
  })
}

// The worker runs in this process, so the test can act between any two of its Git commands. `meanwhile` runs once, before the first command
// `when` picks, and `replace` can answer a command itself.
async function runInterrupted(root, { spawnGit = spawnSync, when, meanwhile, replace = () => undefined, ...options }) {
  let done = false
  const after = { steps: 0, pushes: 0 }
  const result = await runPushWorker({
    root, env: process.env, clock: instantClock, debounceMs: 0, retryDelaysMs: [], fileProblem() {}, ...options,
    spawnGit: (cmd, args, opts) => {
      if (!done && when(cmd, args)) {
        done = true
        meanwhile()
      }
      if (done && args.includes("cherry-pick")) after.steps += 1
      if (done && args.includes("push")) after.pushes += 1
      return replace(cmd, args) ?? spawnGit(cmd, args, opts)
    },
  })
  assert.ok(done, `the worker reaches that moment: ${JSON.stringify(result)}`)
  return { result, after }
}

const statusOf = (root) => readSyncStatus({ root, env: process.env })
const listsWaiting = (args) => args.includes("rev-list") && args.includes("--cherry-pick")
// What a worker's checkpoint and its report say. The rest of the record also changes when somebody only looks at it.
const reported = ({ blocked, reason, error, paths, blocking, partial_delivery, quarantine, unpushed, withheld_at, last_delivered_count }) =>
  ({ blocked, reason, error, paths, blocking, partial_delivery, quarantine, unpushed, withheld_at, last_delivered_count })

for (const withheld of ["earlier", "new"]) {
  for (const command of ["fetch", "push"]) {
    test(`a worker whose ${command} failed keeps what another records while it counts what is left (${withheld})`, { skip }, async () => {
      const w = await world({ withheld })
      // The worker clears this when it records its failure, just before it counts.
      updateSyncStatus(w.desk, process.env, { withheld_at: "2026-01-01T00:00:00.000Z" })
      let failed = false
      let peers
      const { result, after } = await runInterrupted(w.desk, {
        replace: (cmd, args) => {
          if (failed || !args.includes(command)) return undefined
          failed = true
          return { status: 128, stdout: "", stderr: "fatal: unable to access the remote: Could not resolve host" }
        },
        when: (cmd, args) => failed && listsWaiting(args) && statusOf(w.desk).withheld_at === undefined,
        meanwhile: () => {
          w.run("peer")
          allPublishedBut(w)
          peers = statusOf(w.desk)
        },
      })
      assert.equal(result.reason, "admission_blocked", JSON.stringify(result))
      assert.deepEqual(after, { steps: 0, pushes: 0 })
      assert.deepEqual(reported(statusOf(w.desk)), reported(peers))
      allPublishedBut(w)
    })
  }
}

for (const [moment, recorded, held = [WITHHELD]] of [
  ["before it records that", false], ["before it records that, with one more file withheld", false, [WITHHELD, ALSO_WITHHELD]], ["while it counts what is left", true],
]) {
  test(`a worker that published around a withheld file keeps a newer checkpoint recorded ${moment}`, { skip }, async (t) => {
    const w = await world({ withheld: "earlier" })
    const isIts = () => statusOf(w.desk).quarantine?.base_head === w.pending
    let peers
    const { result, after } = await runInterrupted(w.desk, {
      when: (cmd, args) => recorded ? listsWaiting(args) && isIts() : isPublished(w),
      meanwhile: () => {
        assert.equal(isIts(), recorded)
        if (held.includes(ALSO_WITHHELD)) {
          writeFileSync(path.join(w.desk, ALSO_WITHHELD), PAGES.get(ALSO_WITHHELD))
          git(w.desk, ["add", "--", ALSO_WITHHELD])
          git(w.desk, ["commit", "-q", "-m", "another file the guard refuses", "--", ALSO_WITHHELD])
        }
        commitLater(w)
        w.run("peer")
        landedOnce(w, "tasks/later.md", "later\n")
        peers = statusOf(w.desk)
      },
    })
    assert.equal(result.reason, "admission_blocked", JSON.stringify(result))
    // Recorded first, the peer's checkpoint is enough. Otherwise this worker asks the guard once more, which names one file at a time.
    assert.deepEqual(after, { steps: 0, pushes: recorded ? 0 : held.length })
    if (recorded) assert.deepEqual(reported(statusOf(w.desk)), reported(peers))
    allPublishedBut(w, held)
    landedOnce(w, "tasks/later.md", "later\n")
    nextReplaysNothing(t, w)
    nextReplaysNothing(t, w)
    allPublishedBut(w, held)
  })
}

const isPublished = (w) => spawnSync("git", [`--git-dir=${w.origin}`, "cat-file", "-e", `main:tasks/m${SAVES - 1}.md`]).status === 0
// Waits without letting this process's own worker go on.
const waitFor = (what, happened) => {
  for (let waited = 0; !happened(); waited += 1) {
    assert.ok(waited < 3000, what)
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
  }
}
const refuseOnly = (w, file) => {
  const hook = path.join(w.desk, ".git", "hooks", "pre-push")
  writeFileSync(`${hook}.new`, readFileSync(hook, "utf8").replace(`in ${WITHHELD} ${ALSO_WITHHELD};`, `in ${file};`), { mode: 0o755 })
  renameSync(`${hook}.new`, hook)
}
const allowSecondPage = (w) => refuseOnly(w, WITHHELD)
// The push that leaves the withheld file out.
const pushesAround = (w) => (cmd, args) => {
  const candidate = args.includes("push") && args.map((arg) => /^([0-9a-f]{40}):/u.exec(arg)?.[1]).find(Boolean)
  return Boolean(candidate) && !git(w.desk, ["ls-tree", "-r", "--name-only", candidate]).split("\n").includes(WITHHELD)
}
const commitLater = (w) => {
  writeFileSync(path.join(w.desk, "tasks/later.md"), "later\n")
  git(w.desk, ["add", "--", "tasks/later.md"])
  git(w.desk, ["commit", "-q", "-m", "later save", "--", "tasks/later.md"])
  recordToolCommit(w.desk, process.env, git(w.desk, ["rev-parse", "HEAD"]).trim())
}
const editSecondPage = (w) => {
  writeFileSync(path.join(w.desk, ALSO_WITHHELD), "<p>edited</p>\n")
  git(w.desk, ["commit", "-q", "-m", "an edit to the published page", "--", ALSO_WITHHELD])
  recordToolCommit(w.desk, process.env, git(w.desk, ["rev-parse", "HEAD"]).trim())
}
const editIsSent = (w) => {
  assert.equal(bare(w.origin, ["show", `main:${ALSO_WITHHELD}`]), "<p>edited</p>\n")
  assert.equal(bare(w.origin, ["log", "--format=%h", "main", "--", ALSO_WITHHELD]).trim().split("\n").length, 2)
  allPublishedBut(w)
}
// The guard allows the second file between the two pushes, so only the later push knows that one file is left.
const onlyTheFirstPageIsLeft = async (t, w, { result, after }) => {
  assert.equal(result.reason, "admission_blocked", JSON.stringify(result))
  assert.equal(after.steps, 0)
  allPublishedBut(w)
  landedOnce(w, ALSO_WITHHELD, PAGES.get(ALSO_WITHHELD))
  nextReplaysNothing(t, w)
  // The second file is published, so an edit to it is sent like any other save.
  editSecondPage(w)
  w.run("edit")
  editIsSent(w)
}

for (const later of [false, true]) {
  test(`the record names only what is left when another worker published first and recorded it first${later ? ", with a newer save" : ""}`, { skip }, async (t) => {
    const w = await world({ withheld: "new", two: true, heldAt: "nothing", holdPeerOnce: "published" })
    let started = false
    const startPeer = () => {
      started = true
      if (later) commitLater(w)
      const peer = w.start(t, "peer")
      waitFor("the peer publishes", () => w.isHeld("peer"))
      allowSecondPage(w)
      return peer
    }
    const outcome = await runInterrupted(w.desk, {
      replace: (cmd, args) => { if (!started && args.includes("fetch")) startPeer() },
      when: pushesAround(w),
      meanwhile: () => {
        w.release("peer")
        waitFor("the peer records its checkpoint", () => typeof statusOf(w.desk)?.unpushed === "number")
        assert.deepEqual(statusOf(w.desk).paths, [WITHHELD, ALSO_WITHHELD])
      },
    })
    await onlyTheFirstPageIsLeft(t, w, outcome)
    if (later) landedOnce(w, "tasks/later.md", "later\n")
  })
}

// What a worker leaves when it is killed or somebody saves, straight after it published last: before its record, or with it.
const KILLED = new Error("killed")
const MOMENTS = [["is killed as soon as it has recorded that", true, true], ["goes on", false, true]]
for (const [newer, moments] of [
  ["", [["is killed before it records that", true, false], ...MOMENTS]],
  ["beside a newer save", [["is killed before it records that", true, false], ...MOMENTS]],
  // The other worker's checkpoint is from after the edit, so the edit itself is still to be sent.
  ["and the edit was already saved", MOMENTS],
]) for (const [moment, killed, recorded] of moments) {
  test(`an edit to a published file is sent when the worker that published it last ${moment} ${newer}`.trim(), { skip }, async (t) => {
    const w = await world({ withheld: "new", two: true, heldAt: "nothing", holdPeerOnce: "published" })
    let started = false
    let peerRecorded = false
    let theirs
    let reached = false
    const already = newer.startsWith("and")
    const isSent = () => spawnSync("git", [`--git-dir=${w.origin}`, "cat-file", "-e", `main:${ALSO_WITHHELD}`]).status === 0
    const run = runInterrupted(w.desk, {
      replace: (cmd, args) => {
        if (!started && args.includes("fetch")) {
          started = true
          if (newer) commitLater(w)
          if (already) editSecondPage(w)
          w.start(t, "peer")
          waitFor("the peer publishes", () => w.isHeld("peer"))
          allowSecondPage(w)
        }
        if (peerRecorded && !reached && isSent() && (!recorded || !isDeepStrictEqual(statusOf(w.desk).quarantine, theirs))) {
          reached = true
          if (recorded) {
            const { paths, quarantine } = statusOf(w.desk)
            const left = already ? [WITHHELD, ALSO_WITHHELD] : [WITHHELD]
            assert.deepEqual([paths, quarantine.paths.map((entry) => entry.path)], [left, left])
          }
          if (!already) editSecondPage(w)
          if (killed) throw KILLED
        }
      },
      when: pushesAround(w),
      meanwhile: () => {
        w.release("peer")
        waitFor("the peer records its checkpoint", () => typeof statusOf(w.desk)?.unpushed === "number")
        theirs = statusOf(w.desk).quarantine
        assert.deepEqual(statusOf(w.desk).paths, [WITHHELD, ALSO_WITHHELD])
        peerRecorded = true
      },
    })
    if (killed) {
      await assert.rejects(run, KILLED)
      w.run("edit")
    } else {
      const { result } = await run
      assert.equal(result.reason, "admission_blocked", JSON.stringify(result))
    }
    assert.ok(reached)
    editIsSent(w)
    if (newer) landedOnce(w, "tasks/later.md", "later\n")
    nextReplaysNothing(t, w)
    editIsSent(w)
  })
}

for (const [name, kind] of [["a desk", {}], ["a crew desk with squash-merged saves", { crew: true, squashed: true }]]) test(`the record on ${name} names only what is left when an older worker published last and was killed`, { skip }, async (t) => {
  const w = await world({ ...kind, withheld: "new", two: true, heldAt: "fetch" })
  const first = await w.startFirst(t)
  commitLater(w)
  let recorded
  const outcome = await runInterrupted(w.desk, {
    when: () => isPublished(w),
    // What this worker's own newer checkpoint names once it has replaced the other's.
    replace: () => {
      const { quarantine, paths } = statusOf(w.desk) ?? {}
      if (quarantine && quarantine.base_head !== w.pending) recorded ??= [paths, quarantine.paths.map((entry) => entry.path)]
    },
    meanwhile: () => {
      allowSecondPage(w)
      w.release("first")
      // On a crew desk it may end without a record, because this worker has already said what it is sending.
      const ended = () => /^Z|^$/u.test(spawnSync("ps", ["-o", "stat=", "-p", `${first.child.pid}`], { encoding: "utf8" }).stdout.trim())
      waitFor("the first worker records its checkpoint", () => statusOf(w.desk)?.quarantine?.base_head === w.pending || (kind.crew && ended()))
      if (!ended()) process.kill(-first.child.pid, "SIGKILL")
      if (!kind.crew) assert.deepEqual(statusOf(w.desk).paths, [WITHHELD])
    },
  })
  if (!kind.crew) assert.deepEqual(recorded, [[WITHHELD], [WITHHELD]])
  await onlyTheFirstPageIsLeft(t, w, outcome)
  landedOnce(w, "tasks/later.md", "later\n")
})

for (const cleared of [false, true]) test(`a file withheld from a newer save stays recorded${cleared ? " when a worker on an older save clears the checkpoint" : ""}`, { skip }, async (t) => {
  const w = await world({ withheld: "earlier" })
  refuseOnly(w, ALSO_WITHHELD)
  await commit(w.desk, ALSO_WITHHELD, PAGES.get(ALSO_WITHHELD), "another file the guard refuses")
  commitLater(w)
  const { result, after } = await runInterrupted(w.desk, {
    when: () => isPublished(w),
    // The other worker started before the newer saves and saw everything it had published.
    meanwhile: () => cleared && updateSyncStatus(w.desk, process.env, { blocked: false, reason: null, paths: [], blocking: [], partial_delivery: false, quarantine: null, withheld_at: undefined, unpushed: 0 }),
  })
  assert.equal(result.reason, "admission_blocked", JSON.stringify(result))
  assert.equal(after.steps, 0)
  allPublishedBut(w, [ALSO_WITHHELD])
  landedOnce(w, WITHHELD, PAGES.get(WITHHELD))
  landedOnce(w, "tasks/later.md", "later\n")
  const { unpushed } = statusOf(w.desk)
  assert.equal(typeof unpushed, "number")
  nextReplaysNothing(t, w)
  assert.equal(statusOf(w.desk).unpushed, unpushed)
})

test("nothing is reported as withheld when another worker published the file before this one recorded it", { skip }, async () => {
  const w = await world({ withheld: "earlier" })
  const { result, after } = await runInterrupted(w.desk, {
    when: () => isPublished(w),
    meanwhile: () => {
      repairGuard(w)
      w.run("peer")
      allPublishedBut(w, [])
    },
  })
  assert.equal(result.result, "ok", JSON.stringify(result))
  assert.deepEqual(after, { steps: 0, pushes: 0 })
  allPublishedBut(w, [])
})

const PAGE = "desks/alice/tandem-design/headers-model/workbench.html"
const CONFIG = "desks/alice/tandem-design/headers-model/config.json"
for (const [state, run] of [["is waiting for its checks", { status: "in_progress", conclusion: null }], ["failed its checks", { status: "completed", conclusion: "failure" }]]) {
  for (const [moment, counting] of [["while it asks", false], ["while it counts what is left", true]]) {
    test(`a worker whose pull request ${state} records that beside a checkpoint made ${moment}`, async () => {
      const shared = await mkCrewFixture({ prPolicy: true })
      const server = prPublicationServer(shared)
      let checks = { status: "completed", conclusion: "success" }
      const asksForChecks = (cmd, args) => cmd === "gh" && args.some((arg) => arg.includes("/check-runs?"))
      const options = {
        publicationClock: server.clock,
        spawnGit: (cmd, args, opts) => asksForChecks(cmd, args)
          ? { status: 0, stderr: "", stdout: JSON.stringify([{ check_runs: [{ id: 401, name: "workspace-policy", ...checks }] }]) }
          : server.spawnGit(cmd, args, opts),
      }
      await commitFiles(shared.desk, { [PAGE]: "<html>private</html>\n", [CONFIG]: "{\"v\":1}\n" }, "a page the guard refuses, and its settings")
      await runInterrupted(shared.desk, { ...options, when: () => true, meanwhile() {} })
      const earlier = statusOf(shared.desk)
      assert.deepEqual(earlier.paths, [PAGE])
      const head = await commitFiles(shared.desk, { [CONFIG]: "{\"v\":2}\n" }, "newer settings")

      checks = run
      const peers = { quarantine: { ...earlier.quarantine, base_head: head }, partial_delivery: true, paths: [PAGE], blocking: earlier.blocking, last_delivered_count: 5, last_delivered_paths_count: 6 }
      let recorded
      await runInterrupted(shared.desk, {
        ...options,
        // A worker asks again for as long as the checks run, so they pass once it has recorded that it waits for them.
        clock: { sleep: async () => {
          const status = statusOf(shared.desk)
          if (status.publication?.pending_checks !== true) return
          recorded ??= status
          checks = { status: "completed", conclusion: "success" }
        } },
        when: (cmd, args) => counting ? listsWaiting(args) && statusOf(shared.desk).publication?.url?.endsWith("/pull/2") : asksForChecks(cmd, args),
        meanwhile: () => { updateSyncStatus(shared.desk, process.env, { ...peers, blocked: true, reason: "admission_blocked", withheld_at: new Date().toISOString() }) },
      })
      const { quarantine, partial_delivery, paths, blocking, last_delivered_count, last_delivered_paths_count, reason, publication } = recorded ?? statusOf(shared.desk)
      assert.deepEqual({ quarantine, partial_delivery, paths, blocking, last_delivered_count, last_delivered_paths_count }, peers)
      assert.equal(reason, "publication_blocked")
      assert.match(publication.url, /\/pull\/2$/u)

      checks = { status: "completed", conclusion: "success" }
      const { after } = await runInterrupted(shared.desk, { ...options, when: () => true, meanwhile() {} })
      assert.equal(after.steps, 0)
      assert.equal(bare(shared.origin, ["show", `main:${CONFIG}`]), "{\"v\":2}\n")
      assert.deepEqual(statusOf(shared.desk).paths, [PAGE])
    })
  }
}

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
    // Without the check after the first refusal, it would fetch and set up the next delivery before it noticed.
    if (refusal === 1) assert.deepEqual(w.ranSince("first").filter((line) => / fetch | worktree add /u.test(line)), [])
    assert.equal(bare(w.origin, ["rev-parse", "main"]), tip)
    allPublishedBut(w, [WITHHELD, ALSO_WITHHELD])
    nextReplaysNothing(t, w)
  })
}

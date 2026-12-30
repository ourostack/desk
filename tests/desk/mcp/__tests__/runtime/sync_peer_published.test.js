// What a push worker still does after another worker has published every waiting save (#4407, #4217 check 4).
//
// The workers are real sync-push.js processes on throwaway repositories. A `git` in front of the real one records each command with the
// worker that ran it, and holds the first worker inside one replay step while the peer runs. Its counts start only once the remote is
// confirmed to hold what the peer sent.

import { test } from "node:test"
import { strict as assert } from "node:assert"
import { spawn, spawnSync } from "node:child_process"
import { existsSync, readFileSync, appendFileSync, mkdirSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { pathToFileURL } from "node:url"
import { setTimeout as sleep } from "node:timers/promises"
import { mkTempRoot } from "../_temp_roots.js"
import { SYNC_PUSH_SCRIPT } from "./_admission_isolation_helpers.js"
import { bare, commit, git, mkShared, requireLinear, subjectsOnOrigin } from "./_sync_delivery.js"
import { recordToolCommit } from "../../../../../plugins/desk/mcp/src/util/tool-commits.js"
import { readSyncStatus, updateSyncStatus } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"

const WORKER = pathToFileURL(path.join(path.dirname(SYNC_PUSH_SCRIPT), "..", "src", "runtime", "sync-worker.js")).href
const SAVES = 20
// The first worker is held inside this step, so it has two finished ones behind it.
const HELD_STEP = 3
const skip = process.platform === "win32" && "the recording `git` is a shell script"
const WITHHELD = "tasks/page.html"
const subjects = Array.from({ length: SAVES }, (_, i) => `save ${String(i + 1).padStart(2, "0")}`)

// A crew desk replays all its saves at once and follows what was published. After a squash merge, Git also lists the merged saves as unpublished for good.
const KINDS = [["a desk", {}], ["a crew desk", { crew: true }], ["a crew desk with squash-merged saves", { crew: true, squashed: true }]]

// The two edits are close enough to be in each other's patch context, and far enough apart to merge.
const both = (top, bottom) => `${top}\nunchanged\nunchanged\n${bottom}\n`

// With `merged`, one more waiting save edits a file the remote has also changed, so what is published has a different patch.
// With `withheld`, the desk also holds a file its own guard refuses to publish: "new", or "earlier" when a delivery has already worked around it.
// The first worker is held inside its third replay step, or with `heldAt: "fetch"` in the fetch that opens its delivery.
async function world({ crew = false, squashed = false, merged = false, linear = false, withheld = null, heldAt = "cherry-pick" } = {}) {
  const shared = await mkShared()
  const { origin, desk, elsewhere } = shared
  const dir = await mkTempRoot("desk-peer-published-")
  const log = path.join(dir, "git.log")
  const held = path.join(dir, "held")
  const go = path.join(dir, "go")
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
    writeFileSync(path.join(desk, ".git", "hooks", "pre-push"), `#!/bin/sh
while read -r _ sha _ _; do
  git ls-tree -r --name-only "$sha" | grep -qx '${WITHHELD}' || continue
  printf '%s\\n' cit.context-guard.tree/1 'publication-guard: admission: refs/heads/main: context admission refused' '::error::${WITHHELD}: not allowed here' >&2
  exit 1
done
`, { mode: 0o755 })
    await commit(desk, WITHHELD, "<p>private</p>\n", "a file the guard refuses")
    recordToolCommit(desk, process.env, git(desk, ["rev-parse", "HEAD"]).trim())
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
  mkdirSync(path.join(dir, "bin"))
  writeFileSync(path.join(dir, "bin", "git"), `#!/bin/sh
if [ -n "$DESK_ROLE" ]; then
  printf '%s %s \\n' "$DESK_ROLE" "$*" >> '${log}'
  case "$DESK_ROLE: $* " in first:*" ${heldAt} "*)
    if [ "$(grep -c '^first .* ${heldAt} ' '${log}')" -eq ${heldAt === "fetch" ? 1 : HELD_STEP} ]; then
      : > '${held}'
      while [ ! -e '${go}' ]; do sleep 0.05; done
    fi ;;
  esac
fi
exec '${real}' "$@"
`, { mode: 0o755 })
  const env = (role) => {
    const { NODE_TEST_CONTEXT: _, ...inherited } = process.env
    return { ...inherited, DESK_ROLE: role, PATH: `${path.join(dir, "bin")}${path.delimiter}${process.env.PATH}` }
  }
  const args = [SYNC_PUSH_SCRIPT, "--root", desk, "--debounce-ms", "0"]
  const run = (role, launch = args) => spawnSync(process.execPath, launch, { env: env(role), encoding: "utf8", timeout: 120_000 })
  // The peer whose push is refused: the same worker, without the 82 s it would spend waiting between retries.
  const runRefusedPeer = () => run("peer", ["--input-type=module", "-e", `
    import { runPushWorker, runSyncPushCli } from ${JSON.stringify(WORKER)}
    process.exitCode = await runSyncPushCli({ argv: ${JSON.stringify(args.slice(1))}, runWorker: (options) => runPushWorker({ ...options, retryDelaysMs: [] }) })
  `])

  // The first worker, stopped at the held command.
  const startFirst = async (t) => {
    // Piped output keeps the worker in this process. With no output it hands itself to a shell that waits its turn (push-order.js).
    const child = spawn(process.execPath, args, { env: env("first"), detached: true, stdio: ["ignore", "pipe", "pipe"] })
    let said = ""
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { said += chunk })
    const exited = new Promise((resolve) => child.on("exit", resolve))
    // The held step ends on its own if the test never opens the gate.
    t.after(() => writeFileSync(go, ""))
    for (let waited = 0; !existsSync(held); waited += 1) {
      assert.ok(waited < 1200 && child.exitCode === null, `the first worker reaches its held ${heldAt}: ${said}`)
      await sleep(50)
    }
    return { child, exited, said: () => said, release: () => { writeFileSync(go, ""); return exited } }
  }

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
  return { ...shared, pending, run, runRefusedPeer, startFirst, counts, mark, listed, unpublished, exactlyOnce, nextRunIsQuiet, refusePeerAfter, publishSome }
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
    assert.notEqual(w.runRefusedPeer().status, 0)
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
      assert.notEqual(w.runRefusedPeer().status, 0)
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
    const landedOnce = (file, content) => {
      assert.equal(bare(w.origin, ["show", `main:${file}`]), content)
      assert.equal(bare(w.origin, ["log", "--format=%h", "main", "--", file]).trim().split("\n").length, 1, file)
    }
    const check = () => {
      for (const [i, subject] of subjects.entries()) landedOnce(`tasks/m${i}.md`, `${subject}\n`)
      const { blocked, reason, paths, partial_delivery, quarantine } = readSyncStatus({ root: w.desk, env: process.env })
      const recorded = { blocked, reason, paths, partial_delivery, held: quarantine?.paths.map((entry) => entry.path) }
      assert.equal(readFileSync(path.join(w.desk, WITHHELD), "utf8"), "<p>private</p>\n")
      if (allowed) {
        landedOnce(WITHHELD, "<p>private</p>\n")
        assert.deepEqual(recorded, { blocked: false, reason: null, paths: [], partial_delivery: false, held: undefined })
      } else {
        assert.equal(bare(w.origin, ["log", "--format=%h", "main", "--", WITHHELD]), "")
        assert.deepEqual(recorded, { blocked: true, reason: "admission_blocked", paths: [WITHHELD], partial_delivery: true, held: [WITHHELD] })
      }
    }
    const first = await w.startFirst(t)
    if (allowed) writeFileSync(path.join(w.desk, ".git", "hooks", "pre-push"), "#!/bin/sh\n")
    const peer = w.run("peer")
    check()
    const tip = bare(w.origin, ["rev-parse", "main"])
    if (later) await commit(w.desk, "tasks/later.md", "later\n", "later save")
    w.mark()
    const status = await first.release()
    report(t, w)
    check()
    assert.equal(status, peer.status, first.said())
    const { before, after } = w.counts("first")
    assert.deepEqual(before, { steps: HELD_STEP, pushes: 0 })
    if (later) {
      // Only the newer save is replayed. Its push is refused with the withheld file in it, then goes through without.
      assert.deepEqual(after, { steps: 1, pushes: 2 }, first.said())
      landedOnce("tasks/later.md", "later\n")
    } else {
      assert.deepEqual(after, { steps: 0, pushes: 0 }, first.said())
      assert.equal(bare(w.origin, ["rev-parse", "main"]), tip)
    }
    const settled = bare(w.origin, ["rev-parse", "main"])
    w.run("next")
    t.diagnostic(`next: ${JSON.stringify(w.counts("next"))}`)
    assert.equal(w.counts("next").after.steps, 0)
    assert.equal(bare(w.origin, ["rev-parse", "main"]), settled)
    check()
  })
}

// The setup shared by the sync_peer_published suites.
//
// The workers are real sync-push.js processes on throwaway repositories. A `git` in front of the real one records each command with the
// worker that ran it, and holds the first worker inside one replay step while the peer runs. Its counts start only once the remote is
// confirmed to hold what the peer sent.

import { strict as assert } from "node:assert"
import { spawn, spawnSync } from "node:child_process"
import { existsSync, readFileSync, appendFileSync, mkdirSync, renameSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { pathToFileURL } from "node:url"
import { setTimeout as sleep } from "node:timers/promises"
import { mkTempRoot } from "../_temp_roots.js"
import { SYNC_PUSH_SCRIPT } from "./_admission_isolation_helpers.js"
import { bare, commit, git, mkShared, requireLinear, subjectsOnOrigin } from "./_sync_delivery.js"
import { recordToolCommit } from "../../../../../plugins/desk/mcp/src/util/tool-commits.js"
import { readSyncStatus, updateSyncStatus } from "../../../../../plugins/desk/mcp/src/runtime/sync-worker.js"
import { syncStatusPath } from "../../../../../plugins/desk/mcp/src/runtime/push-order.js"

const WORKER = pathToFileURL(path.join(path.dirname(SYNC_PUSH_SCRIPT), "..", "src", "runtime", "sync-worker.js")).href
export const SAVES = 20
// The first worker is held inside this step, so it has two finished ones behind it.
export const HELD_STEP = 3
export const skip = process.platform === "win32" && "the recording `git` is a shell script"
export const WITHHELD = "tasks/page.html"
export const ALSO_WITHHELD = "tasks/second.html"
export const LOG = "tasks/ship/log.md"
export const subjects = Array.from({ length: SAVES }, (_, i) => `save ${String(i + 1).padStart(2, "0")}`)

// A crew desk replays all its saves at once and follows what was published. After a squash merge, Git also lists the merged saves as unpublished for good.
export const KINDS = [["a desk", {}], ["a crew desk", { crew: true }], ["a crew desk with squash-merged saves", { crew: true, squashed: true }]]

// The two edits are close enough to be in each other's patch context, and far enough apart to merge.
export const both = (top, bottom) => `${top}\nunchanged\nunchanged\n${bottom}\n`

// With `merged`, one more waiting save edits a file the remote has also changed, so what is published has a different patch.
// With `withheld`, the desk also holds a file its own guard refuses to publish: "new", or "earlier" when a delivery has already worked around it.
// With `two`, the guard refuses two files and names one at a time, so publishing around them takes a third push.
// The first worker is held inside its third replay step, or with `heldAt` in its first "fetch" or "push". `holdInGuard: "first 2"` holds that
// worker inside the guard's second refusal instead. The held command fails when the test has written `fail`, and while `no-commits` is there, no
// worker can commit a log entry. `holdPeerOnce` holds the peer right after it has "published" the saves, or "recorded" its new checkpoint.
export async function world({ crew = false, squashed = false, merged = false, linear = false, withheld = null, two = false, heldAt = "cherry-pick", holdInGuard = null, holdPeerOnce = null, logged = false } = {}) {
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
    recorded: `grep -q '"quarantine":{"base_head":"${tip}"' '${syncStatusPath({ root: desk, env: process.env })}'`,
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

export const report = (t, w) => {
  for (const role of ["first", "peer", "next"]) t.diagnostic(`${role}: ${JSON.stringify(w.counts(role))}`)
}

export const PAGES = new Map([[WITHHELD, "<p>private</p>\n"], [ALSO_WITHHELD, "<p>also private</p>\n"]])
export const statusOf = (root) => readSyncStatus({ root, env: process.env })

export const landedOnce = (w, file, content) => {
  assert.equal(bare(w.origin, ["show", `main:${file}`]), content)
  assert.equal(bare(w.origin, ["log", "--format=%h", "main", "--", file]).trim().split("\n").length, 1, file)
}

// Every save is on the remote once, and the desk's record says what is withheld: `held`, or nothing when the guard allows it all.
export const allPublishedBut = (w, held = [WITHHELD]) => {
  for (const [i, subject] of subjects.entries()) landedOnce(w, `tasks/m${i}.md`, `${subject}\n`)
  const { blocked, reason, paths, partial_delivery, quarantine } = statusOf(w.desk)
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
export const repairGuard = (w) => {
  const hook = path.join(w.desk, ".git", "hooks", "pre-push")
  writeFileSync(`${hook}.new`, "#!/bin/sh\n", { mode: 0o755 })
  renameSync(`${hook}.new`, hook)
}

export const nextReplaysNothing = (t, w) => {
  const tip = bare(w.origin, ["rev-parse", "main"])
  const next = w.run("next")
  const { before, after } = w.counts("next")
  t.diagnostic(`next: ${JSON.stringify({ before, after })}`)
  assert.equal(next.status, statusOf(w.desk).blocked ? 1 : 0, next.stderr)
  assert.equal(before.steps + after.steps, 0)
  assert.equal(bare(w.origin, ["rev-parse", "main"]), tip)
}

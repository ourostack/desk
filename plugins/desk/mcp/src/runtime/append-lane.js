// The commit for the cheap append path: a task's `log.md` entry is in the file when `task_update` returns, and the detached
// push worker (`runtime/sync-worker.js`) commits it, so the entry never depends on the server living through a quiet moment.
//
// A waiting log is a task's `log.md` that holds an entry Desk wrote (`runtime/log-entries.js` records each one) and HEAD lacks. The worker
// waits until no waiting log has changed for `quietMs`, and never more than `maxWaitMs`, then commits the waiting entries of every log in
// one commit and pushes once, so rapid appends become one commit and one push. Session start commits any a server left
// behind (`runtime/session-sync.js`). A commit Git refuses leaves the entries written and waiting for the next worker or start.
//
// The commit is HEAD's log plus those entries, never the file: text or edits anyone else has in a log stay in the file, and what they
// staged stays staged, until they commit it (#3644).

import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { statSync } from "node:fs"
import * as path from "node:path"
import { COMMIT_RETRY_TIMEOUT_MS, commitIndexPaths, indexEntries, setIndexEntries } from "../util/git-stage.js"
import { defaultBranchForPublication, publishCardCommit } from "../util/main-publish.js"
import { recordToolCommit } from "../util/tool-commits.js"
import { checkoutOf, compareLog, logGit, readLogRecords, readWaitingLogs, writeLogBlob } from "./log-entries.js"

const APPEND_QUIET_MS = 5000
const APPEND_MAX_WAIT_MS = 30_000
// How often a commit is built again because another writer committed the same log first, or a call was cut off.
const COMMIT_AGAIN = 3

// HEAD's commit, `""` for an unborn branch, or null when Git cannot say.
function headOf(top, spawnGit) {
  const result = spawnGit("git", ["-C", top, "rev-parse", "--verify", "-q", "HEAD"], { windowsHide: true, encoding: "utf8", timeout: 10_000 })
  if (result.error || ![0, 1].includes(result.status)) return null
  return result.stdout.trim()
}

// The checkout, or null when its folder cannot be read now, for example because it was moved while a worker waited.
function checkoutNow(root) {
  try {
    return checkoutOf(root)
  } catch {
    return null
  }
}

/** The task logs, relative to the checkout's top and with `/`, that hold an entry of Desk's HEAD lacks. When Git cannot say, every log with a recorded entry. */
export function waitingLogs(root, spawnGit = spawnSync) {
  const checkout = checkoutNow(root)
  const records = checkout === null ? [] : readLogRecords(checkout)
  if (records.length === 0) return []
  const head = headOf(checkout.top, spawnGit)
  const logs = head === null ? null : readWaitingLogs(checkout, head, spawnGit)
  return logs === null ? [...new Set(records.map((record) => record.path))] : logs.filter((log) => log.missing.length > 0).map((log) => log.path)
}

/** Waits until no waiting log has changed for `quietMs`, at most `maxWaitMs`. `sleep` is the caller's clock. */
export async function settleLogs(root, { sleep, spawnGit = spawnSync, quietMs = APPEND_QUIET_MS, maxWaitMs = APPEND_MAX_WAIT_MS, now = Date.now }) {
  const until = now() + maxWaitMs
  const top = checkoutNow(root)?.top
  for (;;) {
    // A log removed since Git listed it has no time to wait for.
    const times = waitingLogs(root, spawnGit).map((rel) => statSync(path.join(top, rel), { throwIfNoEntry: false })).filter(Boolean).map((stats) => stats.mtimeMs)
    const newest = Math.max(0, ...times)
    const wait = Math.min(newest + quietMs, until) - now()
    if (wait <= 0) return
    await sleep(wait)
  }
}

function commitMessage(rels) {
  return rels.length === 1 ? `task_update: log ${path.posix.dirname(rels[0]).split("/").slice(-2).join("/")}` : `task_update: log ${rels.length} cards`
}

const plainFile = (mode) => mode === "100644" || mode === "100755"

// What to commit for one log (`wanted`) and what the index then holds (`staged`, absent to leave it alone). Null when it cannot be built.
// A checkout on another branch publishes from its index (`publishes`), so a log with somebody's staged version waits until they have committed it.
function planLog(git, log, indexed, publishes) {
  if (log.entry !== null && !plainFile(log.entry.mode)) return null
  const mode = log.entry?.mode ?? "100644"
  const sha = writeLogBlob(git, log.path, log.entry, log.base, log.missing)
  if (sha === null) return null
  const wanted = { mode, sha, stage: "0", path: log.path }
  // HEAD's log is not in the index when somebody staged its removal, which stays theirs.
  if (indexed === undefined) return log.entry === null || publishes ? { wanted, staged: wanted } : { wanted }
  if (indexed.stage !== "0" || !plainFile(indexed.mode)) return null
  if ([log.entry?.sha, log.inHead?.sha, sha].includes(indexed.sha)) return { wanted, staged: { ...wanted, mode: indexed.mode } }
  // A log somebody is renaming waits for their commit, or the new place would first hold Desk's entry alone.
  if (log.entry === null && git(["diff-index", "--cached", "-z", "--find-renames", "--diff-filter=R", "--name-only", "HEAD"])?.split("\0").includes(Buffer.from(log.path, "utf8").toString("latin1"))) return null
  // Somebody staged another version. It keeps their text and gains Desk's entries, or committing it would take the entries out again.
  const theirs = git(["cat-file", "--filters", `--path=${log.path}`, indexed.sha])
  if (theirs === null) return null
  // A commit that failed earlier left Desk's own entries staged, and nobody else's text.
  if (compareLog(log.base, theirs, log.missing).rest === log.base.replaceAll("\r\n", "\n")) return { wanted, staged: { ...wanted, mode: indexed.mode } }
  if (publishes) return null
  const { missing } = compareLog(theirs, log.disk, log.missing)
  const merged = missing.length === 0 ? indexed.sha : writeLogBlob(git, log.path, indexed, theirs, missing)
  return merged === null ? null : { wanted, staged: { ...indexed, sha: merged } }
}

function commitPlans(top, plans, index, message, head, target, spawnGit) {
  const wanted = plans.map((plan) => plan.wanted)
  const rels = wanted.map((entry) => entry.path)
  if (target === null) return commitIndexPaths(top, rels, wanted, message, spawnGit, undefined, { budgetMs: COMMIT_RETRY_TIMEOUT_MS, head })
  const published = publishCardCommit({ root: top, relPaths: rels, message, defaultBranch: target, spawnGit, expectedEntries: wanted.map((entry) => `${entry.mode} ${entry.sha}\t${entry.path}`).sort() })
  // Nothing went out, so nothing stays staged: this branch's own commits may hold text the staged log does not, and the next commit would take it out.
  if (!published.ok) setIndexEntries(top, rels.map((file) => index.find((entry) => entry.path === file) ?? { mode: "0", sha: "0".repeat(wanted[0].sha.length), path: file }), spawnGit)
  return published
}

// Keep only coordinates for the next reply. The worker puts the index back, so the local draft exists only on disk.
function conflictRecord(root, top, log, { main, mine, ...conflict }, git) {
  const file = path.relative(root, path.join(top, log.path)).split(path.sep).join("/")
  if (file.startsWith("../") || path.isAbsolute(file)) return null
  const range = (text, part) => {
    const passage = part.replaceAll("\r\n", "\n")
    return [text.replaceAll("\r\n", "\n").indexOf(passage), passage.length]
  }
  const remote = main && git(["cat-file", "blob", conflict.mainBlob])
  const disk = createHash("sha256").update(log.disk, "latin1").digest("hex")
  return { path: file, ...conflict, disk, passages: [range(remote ?? "", main), range(log.disk, mine)] }
}

/** Commits the waiting entries of every log in `root`'s checkout in one commit. Returns "committed", "empty", "stage_failed" or "commit_failed". Never throws. */
export function commitWaitingLogs(root, spawnGit = spawnSync, report) {
  try {
    const checkout = checkoutOf(root)
    if (checkout === null || readLogRecords(checkout).length === 0) return "empty"
    const { top } = checkout
    // A log that cannot be joined with a newer one on the default branch waits for its session, and the others still go.
    const held = new Set()
    for (let again = 0; ; again += 1) {
      const head = headOf(top, spawnGit)
      const waiting = head === null ? null : readWaitingLogs(checkout, head, spawnGit)?.filter((log) => log.missing.length > 0 && !held.has(log.path))
      if (!waiting) return "commit_failed"
      if (report && !report.waiting) report.waiting = new Set(waiting.map(log => log.path))
      if (waiting.length === 0) return held.size === 0 ? "empty" : "commit_failed"
      const index = indexEntries(top, waiting.map((log) => log.path), spawnGit)
      if (index === null) return "stage_failed"
      const git = logGit(top, spawnGit)
      const target = defaultBranchForPublication(top, spawnGit)
      // A log that cannot be built, such as one in conflict, waits by itself and holds up no other.
      const built = waiting.map((log) => ({ log, plan: planLog(git, log, index.find((entry) => entry.path === log.path), target !== null) })).filter(({ plan }) => plan !== null)
      const [logs, plans] = [built.map(({ log }) => log), built.map(({ plan }) => plan)]
      const rels = logs.map((log) => log.path)
      if (plans.length === 0 || !setIndexEntries(top, plans.flatMap((plan) => plan.staged ?? []), spawnGit)) return "stage_failed"
      const committed = commitPlans(top, plans, index, commitMessage(rels), head, target, spawnGit)
      if (committed.clashed !== undefined) {
        if (report) {
          const log = logs.find(log => log.path === committed.clashed)
          const record = conflictRecord(root, top, log, committed.conflict, git)
          if (record) report.conflicts.push(record)
        }
        held.add(committed.clashed)
        again -= 1
        continue
      }
      const done = held.size === 0 ? "committed" : "commit_failed"
      const landed = new Set(logs.flatMap((log) => log.records.filter((record) => record.texts.every(log.whole)).map((record) => record.file)))
      const after = headOf(top, spawnGit)
      const left = after === null ? null : readWaitingLogs(checkout, after, spawnGit, landed)
      if (committed.ok) {
        if (report) report.saved = rels
        return done
      }
      // A commit reported as failed or unknown may have landed (a timeout on a slow machine): when HEAD holds every entry, it did.
      if (left !== null && !left.some((log) => rels.includes(log.path) && log.missing.length > 0)) {
        recordToolCommit(top)
        return done
      }
      // Another writer's commit came first, or a call was cut off and HEAD has just been read without the entries: built again on HEAD as it is now.
      if (!(committed.overtaken || (committed.readback === "unknown" && left !== null)) || again >= COMMIT_AGAIN) return "commit_failed"
    }
  } catch {
    return "commit_failed"
  }
}

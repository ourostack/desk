// The background push worker (M4-6 "agents never fight the
// desk" Part 3, spec.md §2 "Background push, one retry", controller ruling
// 1). A write tool's own `commitPaths` call is synchronous; pushing the
// result to the remote is not — `schedulePush` hands that off to a fully
// detached, unref'd child process (`mcp/scripts/sync-push.js`) so a push
// outlives the short-lived MCP tool call that scheduled it (Review Focus:
// "the push worker outliving its parent", pinned by this module's own
// tests).
//
// Saves from one server share a detached worker through its debounce. Then workers take turns, whichever server started them: one pushes,
// one waits, and any other ends (push-order.js). On Windows only one server's workers take turns, and its saves share the one that waits.
// Two that still overlap do no harm: the same commits on the same base always build the same commit, branch and pull request.
//
// A worker holds about 120 MB, so while it only waits it is a small shell (`WAIT_THEN_PUSH`), which becomes the worker
// when its turn comes. On Windows it is a Node that has loaded nothing yet (`sync-push-turn.js`). Either is
// detached like the worker, so a save is still pushed when its server is killed. On a small machine that is short of memory it first gives the job that made the save a while to end: the two together can
// leave a 1 GB machine without an answer for minutes (#3876).
//
// The push: sleep `debounceMs` (letting a burst of
// near-simultaneous commits land before the one push this coalesces them
// into), commit the task log entries waiting for a commit once they are
// quiet (`runtime/append-lane.js`), then deliver (`runtime/deliver.js`) in a loop until nothing local is
// left undelivered. Delivery never touches the shared checkout's working tree:
// a fast-forward is pushed as it is, and anything else is replayed onto the
// remote in a private worktree, with conflicts on Desk's own cards and logs
// resolved there, then pushed; the shared checkout follows only the way `git
// checkout` would, never over another session's uncommitted or untracked
// file. A push that still cannot happen (refused credentials, an unreachable
// remote, a conflict Desk cannot resolve) records the blocked state, its
// reason and the number of commits left local for `desk_status`, the tool
// replies (`deskPushNote`) and boot, and queues the detached Desk-problem filer
// (`mcp/scripts/file-desk-problem.js`, mechanism `desk-sync`) for a Desk
// defect -- never `--force`, and filing is queued, never awaited inline. The
// loop's own re-check of what is undelivered, each time through, is what
// makes the worker look for new commits before it ends, so a commit that
// lands while it is pushing is never left behind.
//
// Every Git call here is bounded by a ~10s timeout and runs with
// `GIT_TERMINAL_PROMPT=0`, so a hung hook, a held Git lock or a credential
// prompt can never block the worker indefinitely — mirrors `util/git-
// stage.js`'s own `GIT_TIMEOUT_MS`. `spawnGit` is an injectable seam over
// `node:child_process`'s `spawnSync`, for tests only; real callers never
// pass it.

import { randomUUID } from "node:crypto"
import { spawn, spawnSync } from "node:child_process"
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import { isDeepStrictEqual } from "node:util"

import { lastStartRootKey, resolveDeskStateDir } from "./last-start.js"
import { formatDeskProblem } from "./index-drift.js"
import { clearCheckout, crewCountSource, recordedPublication, settleSaves, settlementDiagnostic } from "./unmerged-saves.js"
import { argvSafeReason, scrubGitFailureDetail, scrubPublicGitText } from "./argv-safe-reason.js"
import { LONGEST_WAIT_S, TURN_WAIT_S, debounceTarget, handoffTarget, pushInTurn, syncStatusPath } from "./push-order.js"
import { processLives } from "./push-turn.js"
import { shouldLaunchFiler } from "./filer-throttle.js"
import { DESK_TEST_REAL_STATE, assertNotRealStateUnderTest } from "./test-state-guard.js"
import { renameWithRetry } from "../util/rename-retry.js"
import { updateFileSync } from "../util/update-file.js"
import { awaitReads, NO_NETWORK, overdueSave, recordWaitingSaves, runReads } from "./overdue-saves.js"
import { overdueWords } from "./overdue-words.js"
import { redactCredentialLikeText } from "../util/redact.js"
import { createGitReader } from "./git-read-worker.js"
import { gitDirs, readUpstreamRefs } from "./fast-refs.js"
import { deskFailure } from "./desk-failure.js"
import { hookRefusedFix, PUBLICATION_SLO_MS, publicationRecovery } from "./pr-publication.js"
import { publicationDeferred } from "./publication-mode.js"
import { pushesHeld } from "./push-hold.js"
import { defaultBranchForPublication, deliveryIsPublication, finishesSavesLater, recoverCardPublication } from "../util/main-publish.js"
import { recoverWorktreePublication } from "./worktree-publication.js"
import { isLinkedCheckout } from "../util/paths.js"
import { isCrewWorkspace } from "../desk/crew-roster.js"
import { INDEX_RECOVERY, NOT_A_DESK_DEFECT, blockedWords, catchUpBehind, confirmedMergedReceipts, deliver, gitEnv, holdsUpstream, readUndeliveredCommits, runner, showHookRefusal, undeliveredCommits, upstreamOf, withoutPublished } from "./deliver.js"
import { blockedPathsOf, blockingEntriesFor, failedWhen, formatBlockingSummary, owningTasksOf } from "./admission-isolation.js"
import { shellQuote } from "../util/shell-quote.js"
import { alsoHeldBackWords, heldBackFiles, oldCopyWords, recentOldCopies } from "./checkout-words.js"
import { commitWaitingLogs, settleLogs, waitingLogs } from "./append-lane.js"
import { adoptOlderEntries, checkoutOf, LOG_CHECK_BYTES, logVersion } from "./log-entries.js"
import { SLOW_COMMIT_MS, finishWaitingSaves, patientGit } from "./waiting-saves.js"
import { findNewerReleaseScript } from "./newest-release.js"
import { axCli } from "./ax-cli.js"

const GIT_TIMEOUT_MS = 10_000
export const DEFAULT_DEBOUNCE_MS = 2000

const SYNC_PUSH_SCRIPT = fileURLToPath(new URL("../../scripts/sync-push.js", import.meta.url))
const SYNC_PUSH_TURN_SCRIPT = fileURLToPath(new URL("../../scripts/sync-push-turn.js", import.meta.url))
const FILE_DESK_PROBLEM_SCRIPT = fileURLToPath(new URL("../../scripts/file-desk-problem.js", import.meta.url))

function run(spawnGit, root, args) {
  return spawnGit("git", ["-C", root, ...args], { windowsHide: true,
    encoding: "utf8",
    timeout: GIT_TIMEOUT_MS,
    env: gitEnv(),
  })
}

// ---------------------------------------------------------------------------
// Where the worker keeps its records.
// ---------------------------------------------------------------------------

/** Where Desk's last successful fetch time for this root is recorded: its own file, so that write never rewrites the pull record. */
function fetchOkPath({ root, env }) {
  return path.join(resolveDeskStateDir({ env }), "sync", `${lastStartRootKey(root)}.fetch-ok.json`)
}

export { syncStatusPath }

// A marker that a task log entry was written and may not be committed yet. It lets a pull skip looking for waiting logs (a
// whole-tree Git call) when nothing here wrote one; the first pull of each process still looks, for entries older Desks left.
const RECORDED = "recorded\n"

function logsPendingPath({ root, env }) {
  return path.join(resolveDeskStateDir({ env }), "sync", `${lastStartRootKey(root)}.logs-pending`)
}

export function markLogsPending({ root, env }) {
  try {
    const file = logsPendingPath({ root, env })
    mkdirSync(path.dirname(file), { recursive: true })
    // A server that keeps no record of its entries (`runtime/log-entries.js`) leaves this file empty, so an empty one is never written over.
    writeFileSync(file, RECORDED, { flag: "wx" })
  } catch {
    // Already marked. Otherwise the worker commits the entry anyway; the marker only saves a pull a look.
  }
}

/** Takes in the entries an older server marked as waiting without recording them, before anything looks for waiting logs. Never throws. */
export function adoptMarkedEntries({ root, env, spawnGit = spawnSync }) {
  try {
    const file = logsPendingPath({ root, env })
    if (readFileSync(file, "utf8") !== "") return
    // Written first, so an entry an older server adds meanwhile empties it again and is looked for next time.
    writeFileSync(file, RECORDED)
    if (!adoptOlderEntries(root, spawnGit)) writeFileSync(file, "")
  } catch {
    // No marker: nothing waits.
  }
}

export function logsMayBePending({ root, env }) {
  return existsSync(logsPendingPath({ root, env }))
}

export function clearLogsPending({ root, env }) {
  // An empty marker is an older server's entry that arrived after the last look, so it stays for the next one.
  try { if (readFileSync(logsPendingPath({ root, env }), "utf8") !== "") unlinkSync(logsPendingPath({ root, env })) } catch { /* already gone */ }
}

// Completion order does not establish which worker saw the latest file. Only confirm a shared receipt if both agree.
function combineLogHolds(current, incoming, desk) {
  const previous = new Set(current.ids ?? [])
  const next = new Set(incoming.ids)
  const copies = { ...current.copies, ...incoming.copies }
  const both = key => [...new Set([...current[key] ?? [], ...incoming[key] ?? []])]
  // A delayed worker can finish last. Use the observation that matches the file still on disk.
  const live = current.version && current.version === logVersion(path.join(desk, incoming.path)) ? current : incoming
  for (const key of Object.keys(copies)) {
    const id = key.split(":")[0]
    if (previous.has(id) && next.has(id) && current.copies?.[key] !== incoming.copies?.[key]) copies[key] = null
  }
  return {
    ...incoming, target: incoming.target ?? current.target, headerId: incoming.headerId ?? current.headerId,
    version: live.version, queueVersion: live.queueVersion,
    copies, ids: [...new Set([...previous, ...next])],
    placeIds: both("placeIds"), unwrittenIds: both("unwrittenIds"),
  }
}

/** Remember only confirmed holds, never a generic failure or a log the worker sent in the same batch. */
export function commitPendingLogs({ root, env, spawnGit, budgetMs }) {
  const observed = readSyncStatus({ root, env })?.log_conflicts
  const previous = Array.isArray(observed) ? observed : []
  const report = { held: new Map() }
  const result = commitWaitingLogs(root, spawnGit, { report, budgetMs })
  if (!report.waiting || (!report.held.size && !previous.length)) return result
  try {
    const desk = realpathSync.native(root)
    const top = checkoutOf(desk)?.top
    if (!top) return result
    const held = [...report.held.values()].filter(item => report.waiting.has(item.gitPath)).flatMap(item => {
      const file = path.relative(desk, path.join(top, item.gitPath)).split(path.sep).join("/")
      return file.startsWith("../") || path.isAbsolute(file) ? [] : [{ ...item, path: file }]
    })
    const replaced = previous.filter(item => item && (!report.waiting.has(item.gitPath) || report.held.has(item.gitPath)))
    if (held.length || replaced.length) {
      updateSyncStatus(root, env, current => {
        const records = Array.isArray(current.log_conflicts) ? current.log_conflicts : []
        const kept = records.filter(item => item && !replaced.some(seen => isDeepStrictEqual(item, seen)))
        const next = new Map(kept.map(item => [item.path, item]))
        for (const item of held) {
          const concurrent = next.get(item.path)
          next.set(item.path, concurrent ? combineLogHolds(concurrent, item, desk) : item)
        }
        return { log_conflicts: next.size ? [...next.values()] : undefined }
      })
    }
  } catch {
    const report = deskFailure({
      code: "waiting_logs_status_failed", thing: "waiting logs",
      probably: "Desk could not record which logs are waiting",
      look: "check write access to the Desk state folder",
      keepWorking: "keep the local entries and do not append them again",
      fix: "Check the Desk state folder permissions and restart Desk to retry",
    })
    process.stderr.write(`${report}\n`)
  }
  return result
}

function readJsonIfPresent(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"))
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// Local Git reads the worker (and `desk_status`) use — never a network call.
// ---------------------------------------------------------------------------

/** True when `root` has at least one Git remote configured. */
export function hasRemoteConfigured(root, spawnGit) {
  const result = run(spawnGit, root, ["remote"])
  return result.status === 0 && result.stdout.trim() !== ""
}

/** `{ ahead, behind }` against the current branch's upstream, or `null` when there is none (no push target). */
export function aheadBehindCounts({ root, spawnGit }) {
  const result = run(spawnGit, root, ["rev-list", "--left-right", "--count", "@{u}...HEAD"])
  if (result.status !== 0 || typeof result.stdout !== "string") return null
  return parseAheadBehind(result.stdout)
}

function parseAheadBehind(stdout) {
  const [behind, ahead] = stdout.trim().split(/\s+/u).map((value) => Number.parseInt(value, 10))
  return { ahead: Number.isFinite(ahead) ? ahead : 0, behind: Number.isFinite(behind) ? behind : 0 }
}

// The same two reads without blocking the caller's thread: desk_status runs on the thread that answers the host, and starting a Git process there holds every other request until the operating system has created it, even through an asynchronous call (see git-read-worker.js). A read that cannot run answers as a failed one.
/** Says once, on stderr, that the Git read worker cannot run: its failed reads look the same as a desk with no remote. */
export function reportGitReadFailure(reason) {
  process.stderr.write(`[desk-mcp] sync status: ${reason}. desk_status treats a Git read that cannot run as failed, so it may report "no remote configured" for a desk that has a remote.\n`)
}

const gitReads = createGitReader({ onError: reportGitReadFailure })

/** Check a waiting log without fetching objects, locking the index or blocking the status thread. */
export async function readLogGit(root, args, signal) {
  const result = await gitReads.read({
    root, args: ["--no-optional-locks", "--literal-pathspecs", ...args],
    env: { ...gitEnv(), ...NO_NETWORK }, timeoutMs: GIT_TIMEOUT_MS, maxBuffer: LOG_CHECK_BYTES,
  }, { signal })
  return result.status === 0 ? result.stdout : null
}

/** What Git said. Throws when it gave no answer, which a check must never take for a no. */
export function answered(value) {
  if (value === null) throw Object.assign(new Error("Call desk_ready, then ask again: Git gave no answer"), { code: "git_gave_no_answer" })
  return value
}

/** Whether an ignore rule covers `file`, which need not exist. Never for a file the index holds. Throws when Git could not say. */
export async function isIgnoredPath(root, file, signal) {
  // With these options Git names every path it is asked about, so no output means that it gave no answer.
  const { stdout } = await gitReads.read({
    root, args: ["--no-optional-locks", "check-ignore", "-v", "-n", "--", file],
    env: { ...gitEnv(), ...NO_NETWORK }, timeoutMs: GIT_TIMEOUT_MS, maxBuffer: LOG_CHECK_BYTES,
  }, { signal })
  return !/^(?:::\t|[^\t]*?:\d+:!)/u.test(answered(stdout || null))
}

// `signal` is the status run that asks. Once it aborts, the read throws its reason instead of answering: a read that was killed or never started looks the same as a desk with no remote, and that must not reach a status payload.
async function runAsync(root, args, signal, extraEnv = {}) {
  signal?.throwIfAborted()
  const result = await gitReads.read({ root, args, env: { ...gitEnv(), GIT_NO_REPLACE_OBJECTS: "1", ...extraEnv }, timeoutMs: GIT_TIMEOUT_MS }, { signal })
  signal?.throwIfAborted()
  return result
}

/** Start the Git read worker now, so a status run's first read does not wait for it. desk_status answers from a 90 ms budget, and a worker started at the first read spent most of it. */
export function warmStatusGitReads() {
  gitReads.warm()
}

/** Resolves when no Git read asked with `signal` is still running. */
export function waitForStatusGitReads(signal) {
  return gitReads.settled(signal)
}

export async function hasRemoteConfiguredAsync(root, { signal } = {}) {
  const result = await runAsync(root, ["remote"], signal)
  return result.status === 0 && result.stdout.trim() !== ""
}

export async function aheadBehindCountsAsync({ root, signal }) {
  const result = await runAsync(root, ["rev-list", "--left-right", "--count", "@{u}...HEAD"], signal)
  return result.status === 0 ? parseAheadBehind(result.stdout) : null
}

// The record is from the last sync, and a file may have been settled since.
function* stillHeldBack(checkout) {
  if (!heldBackFiles(checkout)) return checkout
  const status = yield ["--no-optional-locks", "status", "--porcelain", "-z", "--no-renames", "--untracked-files=all", "--ignored", "--", ...checkout.paths.map((file) => `:(top,literal)${file}`)]
  const top = status === null ? null : yield ["rev-parse", "--show-toplevel"]
  if (top === null) return checkout
  // Git writes a file that is only missing, so that one holds nothing back.
  const changed = status.split("\0").filter((row) => row && !row.startsWith(" D")).map((row) => row.slice(3))
  let paths = checkout.paths.filter((file) => changed.some((name) => name === file || name.startsWith(`${file}/`)))
  if (paths.length === 0) return null
  const incoming = yield ["ls-tree", "-z", "--full-tree", "@{upstream}", "--", ...paths]
  if (incoming === null) return { ...checkout, paths }
  const theirs = new Map(incoming.split("\0").filter(Boolean).map((row) => [row.slice(row.indexOf("\t") + 1), row.split(/[ \t]/u)]))
  const file = (name) => lstatSync(path.join(top.trimEnd(), name), { throwIfNoEntry: false })
  const here = paths.filter((name) => theirs.get(name)?.[0].startsWith("100") && file(name)?.isFile())
  const hashes = here.length > 0 ? yield ["-C", top.trimEnd(), "hash-object", "--", ...here] : ""
  let same = hashes === null ? [] : here.filter((name, at) => hashes.split("\n")[at] === theirs.get(name)[2])
  // An ignored file is somebody's own, so one that only runs, or doesn't, where the incoming one differs still holds the update back.
  const ignored = new Set(status.split("\0").filter((row) => row.startsWith("!! ")).map((row) => row.slice(3)))
  const otherMode = process.platform === "win32" ? [] : same.filter((name) => ignored.has(name) && Boolean(file(name).mode & 0o100) !== (theirs.get(name)[0] === "100755"))
  if (otherMode.length > 0 && (yield ["config", "--type=bool", "core.fileMode"])?.trim() !== "false") same = same.filter((name) => !otherMode.includes(name))
  // A file that already holds what is coming, or is gone where it is being deleted, is finished.
  paths = paths.filter((name) => !same.includes(name) && (theirs.has(name) || file(name)))
  return paths.length > 0 ? { ...checkout, paths } : null
}

/** The checkout record with only the files that still hold it back, the record itself when Git can't say, or null once none does. */
export function stillHeldBackAsync({ root, checkout, signal }) {
  return awaitReads(stillHeldBack(checkout), (args) => runAsync(root, args, signal))
}

const HELD_BACK_READ_MS = 1500

function stillHeldBackNow(root, checkout) {
  try {
    return runReads(stillHeldBack(checkout), (args) => spawnSync("git", ["-C", root, ...args], { windowsHide: true, encoding: "utf8", timeout: HELD_BACK_READ_MS, env: gitEnv(), maxBuffer: 64 * 1024 * 1024 }))
  } catch {
    return checkout
  }
}

/** True only when Git positively says this checkout has no push target (not a Git repository, no remote, or no upstream configured for its branch); a read that failed is not absence. */
export function upstreamAbsent(root, spawnGit, remotes = run(spawnGit, root, ["remote"])) {
  if (remotes.status === 0 && remotes.stdout.trim() === "") return true
  if (remotes.status === 128 && /not a git repository/iu.test(String(remotes.stderr))) return true
  const branch = run(spawnGit, root, ["symbolic-ref", "-q", "--short", "HEAD"])
  // A detached HEAD has no upstream.
  if (branch.status === 1) return true
  if (branch.status !== 0) return false
  const name = branch.stdout.trim()
  const merge = run(spawnGit, root, ["config", "--get", `branch.${name}.merge`])
  // `git config --get` exits 1 for a key that is not set.
  if (merge.status === 1) return true
  if (merge.status !== 0) return false
  const remote = run(spawnGit, root, ["config", "--get", `branch.${name}.remote`])
  return remote.status === 1
}

function canPush(root, spawnGit) {
  return hasRemoteConfigured(root, spawnGit) && aheadBehindCounts({ root, spawnGit }) !== null
}

// ---------------------------------------------------------------------------
// Recording the outcome for `desk_status`, and filing a Desk problem.
// ---------------------------------------------------------------------------

// Never throws: a status write that cannot be persisted -- an unwritable folder, or, under a node:test run, the
// state guard refusing a real, non-temp state home -- costs the next reader a recorded status, never a crash. A
// caller (`runPushWorker`, `finalUnpushedCheck`) that has already computed its own answer from Git still returns
// that answer; only the recording is best-effort.
//
// Several processes change this record (a push worker, a boot sync, tool calls), so it is changed through `updateFileSync`, which drops
// nobody's fields and never waits. `fetchOkPath`'s fetch time keeps its own file.
// A status record larger than this, or one that is not a regular file holding a JSON object, is set aside, not parsed.
const STATUS_MAX_BYTES = 1024 * 1024
// How many set-aside invalid records are kept; the oldest go first.
const INVALID_STATUS_KEPT = 3

/** Keeps `INVALID_STATUS_KEPT` set-aside records beside `file`: `protect` (the one just made, whatever its name sorts as) and the newest others. Best effort. */
function pruneInvalidStatusFiles(file, protect = null) {
  const dir = path.dirname(file)
  const prefix = `${path.basename(file)}.invalid-`
  const kept = readdirSync(dir).filter((name) => name.startsWith(prefix) && name !== protect).sort()
  for (const name of kept.slice(0, -(INVALID_STATUS_KEPT - (protect === null ? 0 : 1)))) {
    try {
      unlinkSync(path.join(dir, name))
    } catch {
      // Not removable: it stays, and the next write tries again.
    }
  }
}

/** Moves an invalid status record aside, so its evidence stays. Throws if it cannot, as the write that follows would fail the same way. */
function keepInvalidCopy(file) {
  let backup = null
  try {
    if (!lstatSync(file).isFile()) return
    backup = `${file}.invalid-${new Date().toISOString().replace(/:/gu, "-")}-${randomUUID().slice(0, 8)}`
    copyFileSync(file, backup)
  } catch (error) {
    throw new Error(deskFailure({
      code: "sync_warning_backup_failed",
      thing: "the unreadable record of unmerged-save size warnings could not be backed up, so it was not replaced",
      probably: `the folder is full, read-only or not writable (${error.code})`,
      look: "the unreadable record is still in place and Desk still reports sizes as unverified",
      keepWorking: "local commits and saves are preserved; nothing was changed",
      fix: "free space or fix the permissions of the Desk state folder, then run the same call again",
    }))
  }
  try {
    pruneInvalidStatusFiles(file, path.basename(backup))
  } catch {
    // Pruning only trims older backups; the new backup above already exists.
  }
}

function setAsideInvalidStatus(file) {
  renameWithRetry(file, `${file}.invalid-${new Date().toISOString().replace(/:/gu, "-")}-${randomUUID().slice(0, 8)}`)
  pruneInvalidStatusFiles(file)
}

/** The JSON object in `text`, or null. */
function jsonObject(text) {
  try {
    const value = JSON.parse(text)
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value : null
  } catch {
    return null
  }
}

/** Sets aside anything at `file` that is not a regular file holding a JSON object of at most `STATUS_MAX_BYTES`, so it can never block a later write. */
function clearInvalidStatus(file) {
  let stats
  try {
    stats = lstatSync(file)
  } catch {
    return
  }
  if (!stats.isFile() || stats.size > STATUS_MAX_BYTES || jsonObject(readFileSync(file, "utf8")) === null) setAsideInvalidStatus(file)
}

// The status file and its recovery receipts stay under the original binding. Only a fresh
// delivery can attest to a physical checkout. An old path alone could have been a link.
function deliveryKey(root) {
  try {
    return lastStartRootKey(realpathSync.native(root))
  } catch {
    return null
  }
}

// Even a legacy ledger needs a resolved checkout. A bound ledger also needs a match.
function workerStatus(status, key) {
  const previous = status?.delivery_proof?.root
  if (Array.isArray(status?.delivered) && (key === null || (previous && previous !== key))) return { ...status, delivered: [] }
  return status
}

// A worker predating this binding can replace `delivered` while preserving unknown fields.
const deliveryStamp = (key, ids, inherited) => lastStartRootKey(JSON.stringify([key, ids, inherited]))

function confirmedDelivery(status, key) {
  const proof = status?.delivery_proof
  const ids = status?.delivered
  if (!Array.isArray(ids) || proof?.root !== key || !Array.isArray(proof.inherited) ||
      proof.stamp !== deliveryStamp(key, ids, proof.inherited)) return []
  const inherited = new Set(proof.inherited)
  return ids.filter((_, index) => !inherited.has(index))
}

// A merge keeps historical IDs for the worker, but cannot vouch for them. Store
// their positions in this exact list so reordering or trimming it cannot shift proof.
function deliveryProof(key, ids, previous) {
  const unbound = new Set(Array.isArray(previous?.delivered) ? previous.delivered : [])
  for (const id of confirmedDelivery(previous, key)) unbound.delete(id)
  const inherited = []
  ids.forEach((id, index) => { if (unbound.has(id)) inherited.push(index) })
  return { root: key, inherited, stamp: deliveryStamp(key, ids, inherited) }
}

// Git reports the physical top to nested desks. The pointer only locates the writer's
// status; the delivery and its checkout binding must still agree in that atomic record.
export function checkoutDelivery(root, env) {
  const key = deliveryKey(root)
  if (key === null) return []
  const dir = path.join(resolveDeskStateDir({ env }), "sync")
  const pointer = readCheckedObject(path.join(dir, `${key}.delivery.json`))
  const owner = pointer.state === "none" ? key : pointer.value?.owner
  if (typeof owner !== "string" || !/^[0-9a-f]{16}$/u.test(owner)) return []
  return confirmedDelivery(readJsonIfPresent(path.join(dir, `${owner}.status.json`)), key)
}

/** Merges `patch` into the JSON file at `file`: an object, or a function of the record as it is at the moment of the write, called again if another writer got in first. */
export function updateSyncStatus(root, env, patch, file = syncStatusPath({ root, env })) {
  try {
    assertNotRealStateUnderTest(path.dirname(file), { env })
  } catch (error) {
    // istanbul ignore next -- assertNotRealStateUnderTest's own contract is "throws an Error with
    // .code = DESK_TEST_REAL_STATE; never throws otherwise", so this rethrow has no other error to see.
    if (error.code !== DESK_TEST_REAL_STATE) throw error
    return null
  }
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  clearInvalidStatus(file)
  const key = deliveryKey(root)
  let next
  let recordsDelivery
  updateFileSync(file, (text) => {
    const stored = jsonObject(text) ?? {}
    const current = workerStatus(stored, key)
    const changes = typeof patch === "function" ? patch(current) : patch
    next = { ...stored, ...changes }
    // A new push, fetch or list of obstacles does not make a blocked checkout younger.
    if (stuck(changes.checkout)) {
      const previous = stuck(current.checkout) ? current.checkout.since : null
      const since = changes.checkout.since ?? previous
      const worker = gitTimedOut(changes.checkout) ? changes.checkout.worker_at ?? current.checkout?.worker_at : null
      next.checkout = { ...changes.checkout, since: Number.isFinite(Date.parse(since)) ? since : new Date().toISOString(), ...(worker ? { worker_at: worker } : {}) }
    } else if (stuck(current.checkout) && (changes.checkout?.reason === "moved" || changes.checkout?.state === "other_branch")) {
      // A competing save or branch switch says nothing about the original blocked files.
      next.checkout = current.checkout
    }
    recordsDelivery = Object.hasOwn(changes, "delivered")
    if (recordsDelivery && key === null) {
      // Keep the IDs and their binding together. Losing the binding would make them
      // look like legacy IDs to the next worker, even after the link moved.
      next.delivered = stored.delivered
      next.delivery_proof = stored.delivery_proof
    } else if (recordsDelivery) {
      next.delivery_proof = Array.isArray(next.delivered)
        ? deliveryProof(key, next.delivered, typeof patch === "function" ? current : null)
        : undefined
    }
    return `${JSON.stringify(next)}\n`
  }, { newestWins: true })
  if (recordsDelivery && key !== null) {
    const owner = lastStartRootKey(root)
    const pointer = path.join(path.dirname(file), `${key}.delivery.json`)
    if (key !== owner || existsSync(pointer)) {
      clearInvalidStatus(pointer)
      updateFileSync(pointer, () => JSON.stringify({ owner }), { newestWins: true })
    }
  }
  return workerStatus(next, key)
}

/** Where this root's publication size warnings are kept: diagnostic evidence beside the status record, not a second saves list. */
export const syncWarningsPathForKey = (env, key) => path.join(resolveDeskStateDir({ env }), "sync-warnings", `${key}.json`)
export const syncWarningsPath = ({ root, env }) => syncWarningsPathForKey(env, lastStartRootKey(root))

// Windows (and a dangling link anywhere) reports ENOENT for a path under something that is not a folder, so a missing file is absence only when
// it is not there itself (a link to nothing is there) and the nearest ancestor that exists is a usable folder.
const lstatCode = (target) => {
  try {
    lstatSync(target)
    return ""
  } catch (error) {
    return String(error.code)
  }
}
const usableFolder = (target) => {
  try { return statSync(target).isDirectory() } catch { return false }
}
export function missingIsAbsence(file) {
  if (lstatCode(file) !== "ENOENT") return false
  for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
    if (lstatCode(dir) !== "ENOENT" || path.dirname(dir) === dir) return usableFolder(dir)
  }
}

// A JSON object, read so that only a missing file is "none"; anything else that cannot be read as one is "unreadable", never absent.
export function readCheckedObject(file) {
  let text
  try {
    text = readFileSync(file, "utf8")
  } catch (error) {
    return { state: error?.code === "ENOENT" && missingIsAbsence(file) ? "none" : "unreadable" }
  }
  try {
    const value = JSON.parse(text)
    return value !== null && typeof value === "object" && !Array.isArray(value) ? { state: "present", value } : { state: "unreadable" }
  } catch {
    return { state: "unreadable" }
  }
}

const warningEntryValid = (entry) => entry !== null && typeof entry === "object" && ["id", "url", "at", "reason"].every((key) => typeof entry[key] === "string")

function warningRecord(file, read = readCheckedObject(file)) {
  if (read.state !== "present") return read
  const { entries, overflow, lost, token, root } = read.value
  if (!Array.isArray(entries) || !entries.every(warningEntryValid) || !Number.isInteger(overflow) || overflow < 0 || typeof token !== "string" || (lost !== undefined && typeof lost !== "boolean")) return { state: "unreadable" }
  return { state: "present", entries, overflow, lost: lost === true, token, ...(typeof root === "string" ? { root } : {}) }
}

/**
 * The publication size warnings of this desk's root: `{ state: "none" }` only when there is no record, `{ state: "unreadable" }`
 * when one exists but cannot be read as one, else `{ state: "present", entries, overflow, lost, token }`: at most a bounded number of
 * `{ id, url, at, reason }`, how many more were not kept, whether an earlier record was lost, and `token`, which changes whenever
 * that root-level uncertainty does. Local read.
 */
export const readSyncWarnings = ({ root, env }) => warningRecord(syncWarningsPath({ root, env }))

/**
 * Changes the warning record. `change` gets the record as it is now (`{ entries, overflow, lost, token }`, or an empty one) and
 * returns the new one, or null to leave it; it runs again when another writer got in first. A record that exists but cannot be read is set aside, never replaced as if empty: the new one
 * says `lost`. Returns the record written, or null when nothing was written (the test guard or no change).
 */
export function updateSyncWarnings({ root, env }, change) {
  const file = syncWarningsPath({ root, env })
  try {
    assertNotRealStateUnderTest(path.dirname(file), { env })
  } catch (error) {
    // istanbul ignore next -- see updateSyncStatus.
    if (error.code !== DESK_TEST_REAL_STATE) throw error
    return null
  }
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  let next = null
  let kept = false
  updateFileSync(file, (text) => {
    const value = jsonObject(text)
    const read = text === null ? warningRecord(file) : warningRecord(file, value === null ? { state: "unreadable" } : { state: "present", value })
    let current = { entries: [], overflow: 0, lost: false, token: randomUUID() }
    if (read.state === "present") current = read
    else if (read.state === "unreadable") current = { ...current, lost: true }
    next = change(current)
    // A record just set aside is never left as absence, even when the change itself had nothing to do.
    if (next === null && read.state === "unreadable") next = { ...current, token: randomUUID() }
    if (next === null) return null
    const record = `${JSON.stringify({ ...next, root })}\n`
    // The unreadable record stays in place (so readers still see it) until the replacement is installed; a copy keeps its bytes.
    if (read.state === "unreadable" && !kept) {
      keepInvalidCopy(file)
      kept = true
    }
    return record
  }, { newestWins: true })
  return next
}

/** The warning record of every desk on this machine, by root key: `{ key, record }` for each, where `record` is as `readSyncWarnings` returns. */
export function allSyncWarnings({ env }) {
  const dir = path.dirname(syncWarningsPathForKey(env, "x"))
  let names
  try {
    names = readdirSync(dir)
  } catch (error) {
    return error?.code === "ENOENT" && missingIsAbsence(path.join(dir, "x")) ? [] : [{ key: null, record: { state: "unreadable" } }]
  }
  return names.filter((name) => name.endsWith(".json")).map((name) => ({ key: name.slice(0, -5), record: warningRecord(path.join(dir, name)) }))
}

/**
 * Records how the last desk sync (`syncWorkspace`'s fetch) ended, for `desk_status`'s one health word: a failed pull
 * changes no ahead/behind count, so without this record `desk_status` reads "in sync" beside a boot that said
 * `degraded`. A synced outcome clears the record; so does a later successful push. A pull that really happened also
 * records `last_success_at`, which boot shows as "local desk is as of": FETCH_HEAD cannot say that, because a failed
 * fetch touches it too. A desk with nothing to sync against records no success time. Best effort, never throws.
 */
export function recordPullOutcome({ root, env, result, checkout }) {
  try {
    const failed = result?.state === "unresolved"
    const at = new Date().toISOString()
    return updateSyncStatus(root, env, current => ({
      ...(stuck(checkout) || (checkout?.state === "current" && stuck(current.checkout)) || (checkout && gitTimedOut(current.checkout)) ? { checkout } : {}),
      last_pull: failed ? { state: "unresolved", reason: result.reason ?? null, cause: result.cause ?? null, at } : null,
      ...(failed || result?.nothingToSync || (checkout?.state !== "current" && localChanges(current.checkout)) ? {} : { last_success_at: at }),
    }))
  } catch {
    // The record is a convenience for the next reader, never a reason to fail a sync.
  }
}

/**
 * Records that Desk's own fetch of the desk's remote succeeded (`fastForwardStateBranch`), as `last_fetch_ok_at`, in its
 * own file (`fetchOkPath`) so it can never overwrite the pull record with a stale copy. `at` is when the fetch STARTED
 * (ISO text): a pull that failed after the fetch began is not proven reachable by it. `desk_status` counts it as
 * proof of reachability only for a failure caused by reachability. It is Desk's own record, not Git's `FETCH_HEAD`,
 * which a failed fetch rewrites too. Best effort, never throws.
 */
export function recordFetchOk({ root, env, at }) {
  try {
    updateSyncStatus(root, env, { last_fetch_ok_at: at }, fetchOkPath({ root, env }))
  } catch {
    // The record is a convenience for the next reader, never a reason to fail a fetch.
  }
}

/** When Desk's last successful fetch started (ISO text), or `null`. Never throws. */
export function readFetchOkAt({ root, env }) {
  return readJsonIfPresent(fetchOkPath({ root, env }))?.last_fetch_ok_at ?? null
}

/** `desk_status`'s own read of the worker's last recorded outcome, or `null` when nothing has run yet. Never throws. */
export function readSyncStatus({ root, env }) {
  return workerStatus(readJsonIfPresent(syncStatusPath({ root, env })), deliveryKey(root))
}

const localChanges = checkout => checkout?.state === "behind" && checkout.reason === "local_changes"
export const gitTimedOut = checkout => checkout?.state === "behind" && checkout.reason === "git_timed_out"
/** True while a check that ran out of time beside a level upstream still speaks for this checkout: the branch hasn't moved since. */
const uncheckedAt = (checkout, refs) => gitTimedOut(checkout) && Boolean(checkout.level_at) && checkout.level_at === refs?.head
const stuck = checkout => localChanges(checkout) || gitTimedOut(checkout) || checkout?.reason === "index_unverified"

/** What session start and a save say about a checkout that can't be updated: from the first refusal, and naming only what still holds it back. */
export function heldBackWarning({ root, env, recorded = readSyncStatus({ root, env }) }) {
  return staleCheckoutWarning({ root, env, recorded: { ...recorded, checkout: stillHeldBackNow(root, recorded?.checkout) }, early: true })
}

export function staleCheckoutWarning({ root, env, recorded = readSyncStatus({ root, env }), counts, early = false }) {
  const checkout = recorded?.checkout
  if (!stuck(checkout)) return null
  const unverified = checkout.reason === "index_unverified"
  // Files in the way are named from the first sync. This longer warning waits, because most are settled within the hour.
  const recent = localChanges(checkout) && !(Date.now() - Date.parse(checkout.since) > 60 * 60_000)
  if (recent && !early) return null
  const refs = readUpstreamRefs(root)
  const level = refs && refs.head === refs.target
  const unchecked = uncheckedAt(checkout, refs)
  if (level && !unverified && !unchecked) return null
  const lag = counts === undefined ? aheadBehindCounts({ root, spawnGit: spawnSync }) : counts
  if (lag?.behind === 0 && !unverified && !unchecked) return null
  const behind = lag?.behind === 0 ? "level with"
    : Number.isSafeInteger(lag?.behind) && lag.behind > 0 ? `${lag.behind} commit${lag.behind === 1 ? "" : "s"} behind`
      : "an unknown number of commits behind"
  const upstream = refs ? `${refs.remote}/${refs.merge.slice("refs/heads/".length)}` : "its upstream"
  const desk = `Desk ${path.basename(path.resolve(root))} is ${behind} the last fetched ${upstream}.`
  const since = Number.isFinite(Date.parse(checkout.since)) ? checkout.since : "an unknown time"
  if (unverified) return `${desk} ${checkout.detail}. Desk has not updated it since ${since}. ${INDEX_RECOVERY}`
  if (unchecked) return `${desk} Desk has not been able to check its files since ${since} because ${checkout.detail}. A background worker tries again with more time. If this stays, call desk_doctor.`
  if (gitTimedOut(checkout)) return `${desk} Files read from this checkout are out of date. Desk has not updated it since ${since} because ${checkout.detail}. A background worker tries again with more time. If this stays, call desk_doctor.`
  const inspect = `Review them with git -C ${shellQuote(root)} status --ignored before syncing; keep intentional restorations and staged or unstaged edits.`
  const paths = Array.isArray(checkout.paths) ? checkout.paths : []
  if (!paths.length) return `${desk} Files read from this checkout are out of date. Git has refused to update it since ${since} without naming a file. Run git -C ${shellQuote(root)} status, and check for an index.lock that a stopped Git command left in the Git directory.`
  const blocking = `: ${paths.join(", ")}`
  return `${desk}${recent ? "" : " Files read from this checkout are out of date."} Local changes have blocked updates since ${since}${blocking}. ${inspect}`
}

function changedBlock(current, observed) {
  return !isDeepStrictEqual(current?.crew_delivery, observed?.crew_delivery) ||
    current?.blocked === true && ["blocked", "at", "reason", "error", "error_detail", "unpushed", "publication", "paths", "blocking", "partial_delivery", "quarantine", "pending_isolations"]
    .some(key => !isDeepStrictEqual(current[key], observed?.[key]))
}

function verifiedRefusal(status) {
  const { crew_delivery: delivery, publication, unpushed } = status
  const target = status.blocked_count_target ?? delivery.target
  return status.blocked && status.reason === "publication_blocked" && !delivery.candidate && unpushed > 0 &&
    status.blocked_count_source === crewCountSource(delivery, { head: delivery.head, target }, unpushed) &&
    (isDeepStrictEqual(publication, delivery.prefix) ||
      delivery.batches.some(batch => batch.head === publication?.head && batch.merge === publication.merge))
}

function changedCheckout(current, observed) {
  if (changedBlock(current, observed)) return true
  if (!current?.crew_delivery) return false
  if (["blocked", "unmerged_saves", "publication", "delivered", "checkout", "partial_delivery", "quarantine", "pending_isolations"]
    .some(key => !isDeepStrictEqual(current[key], observed[key]))) return true
  // Session end can recount an unchanged refusal against a newer fetch. Both
  // counts must still identify the same saves before we retire the checkpoint.
  if (current.blocked_count_source === observed.blocked_count_source && current.blocked_count_target === observed.blocked_count_target) return false
  return !verifiedRefusal(current) || !verifiedRefusal(observed)
}

const withoutCount = (status) => ({ ...status, ...blockedCount(undefined) })

// Whether another worker has recorded a checkpoint, or cleared one, since this worker last saw `seen`. A record that couldn't be read has
// neither, and nobody can go on from a checkpoint without its base commit.
const checkpointMoved = ({ quarantine }, seen) => (quarantine === null || typeof quarantine?.base_head === "string") && !isDeepStrictEqual(quarantine, seen)

const checkpointOf = ({ quarantine, partial_delivery, paths, blocking, last_delivered_count, last_delivered_paths_count }) =>
  ({ quarantine, partial_delivery, paths, blocking, last_delivered_count, last_delivered_paths_count })

const blockedCount = (unpushed, queue) => ({ unpushed, blocked_count_source: queue?.counted, blocked_count_target: queue?.countedTarget })

export function caughtUpStatus(current, checkout, observed) {
  if (changedCheckout(current, observed)) return {}
  const settled = checkout.settled && current?.publication?.head === checkout.settled &&
    isDeepStrictEqual(current.publication, observed?.publication)
  const merged = checkout.followed && current?.publication?.source_head === checkout.followed && current.publication.merge &&
    isDeepStrictEqual(current.publication, observed?.publication)
  const refused = checkout.followed && !checkout.backup && current?.crew_delivery?.head === checkout.followed && verifiedRefusal(current)
  const setAside = checkout.unpublished && current?.crew_delivery && current.reason === "conflict"
  // These say only that an attempt had no usable answer, so following every save answers them. A checkout never follows past held-back files.
  const answered = checkout.followed && !checkout.backup && (RETRYABLE.has(current?.reason) || current?.reason === "replay_failed")
  const resolved = setAside || refused || answered || current?.reason === "publication_unverified" || ((settled || merged) && current.reason === "publication_blocked")
  return {
    delivered: [], checkout, crew_delivery: undefined, ...(settled ? { publication: null } : {}),
    ...(setAside ? { paths: [], blocking: [] } : {}),
    ...(resolved ? { blocked: false, reason: null, ...blockedCount(0), error: null, error_detail: null } : {}),
  }
}

/** The status record, told apart: `"none"` only when there is no file, `"unreadable"` when one exists but cannot be read as a JSON object, else `"present"`. Local read. */
export const syncStatusState = ({ root, env }) => readCheckedObject(syncStatusPath({ root, env })).state

function text(value) {
  return typeof value === "string" && value.trim() !== "" ? value : null
}

/**
 * Queues the detached Desk-problem filer (mechanism `desk-sync`) — the same
 * "launch it, never await it inline" shape `boot-checks.cjs`'s own
 * detached repair launcher uses for the identical reason: a real filing
 * attempt is an account lookup plus `gh` calls that can run for tens of
 * seconds, and this worker has already done its job by the time a push is
 * blocked. Never throws — a failure to even launch the filer must never
 * become a new failure of its own. `reason` and `host` are always supplied
 * by this module's own one caller (`runPushWorker`, below); `spawnImpl` is a
 * test seam only — every test injects one, since the real default really
 * shells out toward `gh` and could actually file a GitHub issue.
 *
 * `reason`'s raw text never becomes an argument on the detached filer's own
 * command line unredacted (fix round, spec.md §1 Part 5): `ps` shows a
 * process's argv to every account on the machine, not just this session, so
 * it is narrowed through `argvSafeReason` first, the same way `boot-
 * checks.cjs`'s own filing call sites already do. `shouldLaunchFiler`
 * throttles the actual *spawn* to once per hour per reason, matching `boot-
 * checks.cjs`'s own cooldown — the caller still gets a `file` field back
 * either way, since a filing that is merely deduped is not itself a new
 * failure to report.
 */
export function queueDeskProblemFiling({ root, env, reason, host, fixAttempt = "not recorded", spawnImpl }) {
  const safeReason = argvSafeReason(reason)
  const safeFixAttempt = argvSafeReason(fixAttempt) || "not recorded"
  if (!shouldLaunchFiler({ env, mechanism: "desk-sync", signature: safeReason })) {
    return { file: "filing already queued (within the last hour)" }
  }
  try {
    // istanbul ignore next -- see the doc comment above: the real default is
    // exercised only by the real filer in production, never by a test.
    const spawnChild = spawnImpl ?? spawn
    const child = spawnChild(process.execPath, [
      FILE_DESK_PROBLEM_SCRIPT,
      "--mechanism", "desk-sync",
      "--reason", safeReason,
      "--host", host,
      "--fix-attempt", safeFixAttempt,
    ], { cwd: root, detached: true, stdio: "ignore", windowsHide: true, env })
    child.on("error", () => {})
    child.unref()
  } catch {
    // Never let filing itself become a new failure.
  }
  return { file: "filing in background" }
}

/**
 * The host to name when filing a Desk problem: `CLAUDE_PLUGIN_ROOT`, set only
 * by Claude Code's own launcher, or `"unknown"` otherwise. Unlike `factory-context.js`'s
 * `factoryPluginScan`, `DESK_PLUGIN_ROOT` locates a plugin root on every host
 * (Claude included), so it is not a reliable "this is Copilot" signal, and a
 * filed problem naming the wrong host is worse than one that says it does
 * not know.
 */
export function hostFromEnv(env) {
  return text(env.CLAUDE_PLUGIN_ROOT) !== null ? "claude" : "unknown"
}

// ---------------------------------------------------------------------------
// The worker itself.
// ---------------------------------------------------------------------------

const REAL_CLOCK = { sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }
// The local commits delivered as a resolved copy while the shared checkout could not follow yet; older entries are long since on the branch.
const DELIVERED_CAP = 5000
// A delivery that reports success while the same commits stay undelivered is a defect, not a reason to spin.
const MAX_ROUNDS = 10
const RETRY_DELAYS_MS = [2000, 5000, 15000, 60000]
// Pending checks already polled for WAIT_MS inside publishPullRequest; keep inter-round sleeps short so a save that
// goes green right after a window ends merges promptly without a 60 s dead gap.
const PENDING_RETRY_DELAYS_MS = [2000, 5000, 10_000, 15_000]
const RETRYABLE = new Set(["unreachable", "fetch_failed", "push_rejected", "deadline"])

function sloBreachPatch(current, publication) {
  if (publication?.slo_exceeded !== true || current?.last_slo_breach_url === publication.url) return {}
  return {
    publication_slo_breaches: (typeof current?.publication_slo_breaches === "number" ? current.publication_slo_breaches : 0) + 1,
    last_slo_breach_url: publication.url,
  }
}

function deliveredSoFar(root, env) {
  const recorded = readSyncStatus({ root, env })?.delivered
  return Array.isArray(recorded) ? recorded : []
}

const localPending = (root, env, spawnGit) => undeliveredCommits({ root, spawnGit, delivered: deliveredSoFar(root, env), localOnly: true })

function localPendingCount(root, env, spawnGit, attempted) {
  if (!attempted) return localPending(root, env, spawnGit)?.length ?? null
  return undeliveredCommits({ root, spawnGit, delivered: deliveredSoFar(root, env), localOnly: true,
    head: `refs/heads/${attempted.branch}`, upstream: attempted.tracking })?.length ?? null
}

// Whether the commits a recorded block counted have since reached the remote, so the block is out of date: something other
// than the push worker, such as a push by hand, delivered them (#3846). Either nothing is left here, or this clone has
// pushed since and all that is left was written since. An author date survives a rebase, a commit date doesn't; without
// the push, a squash that nobody pushed would look the same. Anything unknown keeps the block.
export function blockDelivered({ root, spawnGit, recorded, pending }) {
  if (pending === null || !countedHere(root, recorded)) return false
  if (pending.length === 0) return true
  // A reply waits for this, so Git is asked only after a push, and not for long.
  return pushedSince(root, recorded) &&
    allAfter(runner(spawnGit, root)(["log", "--no-walk=unsorted", "--format=%at", "--stdin"], 500, NO_NETWORK, `${pending.join("\n")}\n`), recorded)
}

// Whether this clone's last push to the upstream came after the block, from the reflog file, without starting Git.
function pushedSince(root, recorded, tracking) {
  try {
    const log = readFileSync(path.join(gitDirs(root).commonDir, "logs", tracking ?? readUpstreamRefs(root).tracking), "utf8")
    const pushed = log.split("\n").findLast((line) => line.endsWith("\tupdate by push"))
    return Number(/ (\d+) [+-]\d{4}\t/u.exec(pushed)?.[1]) * 1000 > Date.parse(recorded.at)
  } catch {
    return false
  }
}

// The branch and upstream a block is about: a new branch from origin/main follows the same upstream as main.
export function blockedRef(root, refs = readUpstreamRefs(root)) {
  return { blocked_ref: refs ? `${refs.branch} ${refs.tracking}` : undefined }
}

// Whether a block counted commits, on the branch and upstream this checkout is still on. One about a pull request or a Crew
// delivery is the worker's to settle.
const countedHere = (root, recorded) => !recorded.crew_delivery && !recorded.publication && recorded.unpushed > 0 && !Number.isNaN(Date.parse(recorded.at ?? "")) &&
  typeof recorded.blocked_ref === "string" && blockedRef(root).blocked_ref === recorded.blocked_ref

const allAfter = ({ status, stdout }, recorded) => status === 0 && stdout.trim().split("\n").every((second) => Number(second) * 1000 > Date.parse(recorded.at))

/** `blockDelivered` for desk_status, off the main thread. It counts a commit the remote has under another id as still here. */
export async function blockDeliveredAsync({ root, recorded, signal }) {
  let range = "@{u}..HEAD"
  let upstream
  if (recorded.reason === "deadline" && recorded.blocked_ref && !recorded.crew_delivery && !recorded.publication) {
    // The count can be unknown after a branch switch. Check the attempted refs, even with a custom fetch mapping.
    const refs = await runAsync(root, ["rev-parse", "--symbolic-full-name", "HEAD", "@{u}"], signal, NO_NETWORK)
    if (refs.status !== 0 || refs.error || refs.signal) return false
    const [branch, tracking] = refs.stdout.trim().split(/\r?\n/u)
    if (!tracking || `${branch} ${tracking}` !== `refs/heads/${recorded.blocked_ref}`) return false
    range = `${tracking}..${branch}`
    upstream = tracking
  } else if (!countedHere(root, recorded)) return false
  const dates = await runAsync(root, ["log", "--format=%at", range], signal, NO_NETWORK)
  if (dates.error || dates.signal) return false
  if (dates.status === 0 && dates.stdout.trim() === "") return true
  return allAfter(dates, recorded) && pushedSince(root, recorded, upstream)
}

// Git's patch IDs can count a squash's old drafts or hide a whitespace change.
// A save reply must use the same proof as the worker, without moving the checkout.
function crewQueue(root, env, spawnGit, status) {
  if (!status?.crew_delivery && status?.checkout?.followed === status?.publication?.source_head) return null
  if (!(status?.crew_delivery || status?.publication?.source_head) || !isCrewWorkspace(root)) return null
  return catchUpBehind({ root, env, spawnGit, inspectOnly: true, delivered: deliveredSoFar(root, env) })
}

/** Notes the files where a save held an old copy, so desk_status and the sync command can name them. */
export function recordOldCopies(root, env, copies) {
  if (copies.length) updateSyncStatus(root, env, current => ({ old_copies: recentOldCopies(current?.old_copies, copies) }))
}

// The delivered list as the record holds it at write time, plus `added`, without repeats, keeping the newest DELIVERED_CAP.
function deliveredWith(current, added) {
  const recorded = Array.isArray(current?.delivered) ? current.delivered : []
  return [...new Set([...recorded, ...added])].slice(-DELIVERED_CAP)
}

// A missing upstream seen mid-delivery is re-checked a few times before the round is skipped: the checkout can change between the pre-debounce check and delivery (a branch switch), which is not a desk defect.
const UPSTREAM_RECHECKS = 3
const UPSTREAM_RECHECK_MS = 2000

async function upstreamBack({ root, spawnGit, clock }) {
  for (let check = 0; check < UPSTREAM_RECHECKS; check += 1) {
    await clock.sleep(UPSTREAM_RECHECK_MS)
    if (canPush(root, spawnGit)) return true
  }
  return false
}

function pendingUnreadableFixAttempt({ afterDelivery, failure }) {
  const steps = []
  if (failure.rechecked) steps.push("rechecked the pending commits after Git's answers disagreed")
  if (failure.retried) steps.push(`retried the ${failure.command} read once after timeout`)
  steps.push("checked whether the upstream was absent")
  const check = steps.join(" and ")
  return afterDelivery
    ? `completed an earlier delivery round, then ${check} when re-reading remaining local commits`
    : `${check}; no replay or push ran`
}

function postDeliverPendingUnreadableFixAttempt(outcome) {
  if (outcome.fetched === false) {
    return outcome.retried === true
      ? "retried the local git rev-parse read once after timeout while reading HEAD before fetching upstream; no fetch, replay, or push ran"
      : "attempted to read HEAD before fetching upstream; no fetch, replay, or push ran"
  }
  return outcome.retried === true
    ? "fetched upstream, then retried the git read once after timeout while listing remaining local commits before replay or push"
    : "fetched upstream, then failed to list remaining local commits before replay or push"
}

const AGE_EVERY_MS = 60_000

// Keep the refs, not their tips: new commits can arrive while a rebase temporarily detaches HEAD.
// Neither another delivery nor a checkout update may follow a different branch.
function workerDelivery({ root, env = process.env, spawnGit = spawnSync, fileProblem = queueDeskProblemFiling }) {
  const startedAt = new Date().toISOString()
  let target
  if (env.DESK_SYNC_HANDOFF_TARGET !== undefined) {
    target = upstreamOf(runner(spawnGit, root))
    if (!target || handoffTarget(target) !== env.DESK_SYNC_HANDOFF_TARGET) return null
  }
  const patchIds = new Map()
  const held = new Map()
  const acceptsUpstream = ({ branch, remote, merge, tracking }) => {
    const current = { branch, remote, merge, tracking }
    target ??= current
    return isDeepStrictEqual(current, target)
  }
  const onOriginalBranch = () => {
    if (!target) return true
    const branch = run(spawnGit, root, ["symbolic-ref", "-q", "HEAD"])
    return branch.status === 0 && !branch.error && branch.stdout.trim() === `refs/heads/${target.branch}`
  }
  // A run can publish for hours, so the age is recorded as it goes, not only when it ends.
  let agedAt = -Infinity
  const age = (commits, head, upstream) => {
    if (commits?.length && Date.now() - agedAt < AGE_EVERY_MS) return
    const branch = target?.branch ?? run(spawnGit, root, ["symbolic-ref", "-q", "--short", "HEAD"]).stdout.trim()
    recordWaitingSaves({ root, env, spawnGit, commits, head, branch, upstream })
    agedAt = Date.now()
  }
  const list = () => {
    const statusBefore = readSyncStatus({ root, env })
    const delivered = Array.isArray(statusBefore?.delivered) ? statusBefore.delivered : []
    const head = target ? `refs/heads/${target.branch}` : "HEAD"
    const upstream = target?.tracking ?? null
    const tip = run(spawnGit, root, ["rev-parse", head]).stdout.trim()
    const read = readUndeliveredCommits({ root, spawnGit, delivered, head, upstream, patchIds, patient: true })
    age(read.commits, tip, upstream)
    return { ...read, statusBefore, delivered, head, upstream }
  }
  // A run that stops early may still have published the oldest saves.
  const ageAfterBlock = () => {
    agedAt = -Infinity
    list()
  }
  const pending = (pushedAt = null) => {
    const read = list()
    if (read.ok) return read
    const { statusBefore } = read
    if (upstreamAbsent(root, spawnGit)) return { result: "skipped", reason: "upstream_gone" }
    const detail = scrubGitFailureDetail(read.failure)
    // A timeout awaiting retry hasn't been filed, even if a newer worker picked up the retry.
    const deferred = statusBefore?.reason === "pending_unreadable" && statusBefore.pending_read_retry === true
    if (statusBefore?.blocked === true && !deferred) {
      // The earlier count no longer describes the checkout, so it is marked unknown rather than kept as a definite number.
      try {
        let changed
        const after = updateSyncStatus(root, env, current => {
          changed = changedBlock(current, statusBefore)
          return changed ? {} : {
            unpushed: null,
            ...(statusBefore.reason === "pending_unreadable" && text(statusBefore.error) === null ? { error: detail } : {}),
          }
        })
        if (changed) return { result: "blocked", reason: after.reason, unpushed: after.unpushed ?? null, preserved: true }
      } catch { /* the cause is kept either way */ }
      return { result: "blocked", reason: statusBefore.reason ?? "pending_unreadable", unpushed: null }
    }
    return recordBlocked({
      root, env, spawnGit, fileProblem, pushedAt,
      reason: "pending_unreadable",
      checkpoint: { before: statusBefore ?? {}, preserveBlock: true },
      error: detail,
      unpushed: null,
      fixAttempt: pendingUnreadableFixAttempt({ afterDelivery: Boolean(target), failure: read.failure }),
    })
  }
  return { startedAt, acceptsUpstream, onOriginalBranch, pending, ageAfterBlock, patchIds, held, get target() { return target } }
}

async function deliverUntilDone({ root, env, spawnGit, fileProblem, clock, publicationClock, stderr, onHeadObserved, retryPendingRead, retryRefused = false, delivery }) {
  const { acceptsUpstream } = delivery
  let pushedAt = null
  let deliveredCount = 0
  let deliveredPathsCount = 0
  let partialDelivery = false
  let lastPartialPaths = []
  let lastPartialBlocking = []
  // Publication PRs still waiting from earlier saves are settled first: closed when superseded, rebuilt when they conflict with main.
  const settled = settleSaves({ root, env, spawnGit, clock: publicationClock, patient: true })
  const diagnostic = settlementDiagnostic(settled)
  if (diagnostic !== "") stderr.write(diagnostic)
  let settledPublication = settled.merged?.at(-1) ?? null
  if (settledPublication !== null) pushedAt = new Date().toISOString()
  const unverified = (checkout, observedDelivery) => {
    const error = checkout?.detail ?? "Git replacements or grafts could change the Crew history"
    const blocked = recordBlocked({ root, env, spawnGit, fileProblem, pushedAt, reason: "publication_unverified", unpushed: null, error, observedDelivery })
    return blocked.preserved ? blocked : { ...blocked, detail: error, recover: checkout?.recovery?.token }
  }
  if (settled.historyHeld) return unverified()

  // A squash can leave zero, one or many original commits in Git's pending
  // list. None of those cases constitutes a new push or clears a different PR.
  const finishCheckout = (checkout, observed, { confirmedMerged = new Set(), published = [] }) => {
    const crew = isCrewWorkspace(root)
    const behind = checkout.state === "behind"
    const after = updateSyncStatus(root, env, current => {
      if (changedCheckout(current, observed)) return {}
      if (checkout.settled || (checkout.followed && current.blocked && !pushedAt)) return caughtUpStatus(current, checkout, observed)
      if (crew && current.blocked && !pushedAt && (checkout.state === "current" || !current.publication?.merge) &&
          (current.reason === "publication_blocked" || current.reason === "auth_failed")) return {}
      return {
        blocked: false, reason: null, paths: [], blocking: [], partial_delivery: false, quarantine: null, withheld_at: undefined,
        ...blockedCount(0), error: null, error_detail: null, pending_read_retry: undefined, hook_refusal: undefined,
        last_delivered_count: deliveredCount, last_delivered_paths_count: deliveredPathsCount,
        ...(checkout.state === "caught_up" ? caughtUpStatus(current, checkout, observed) : {}),
        ...(behind ? { checkout, delivered: deliveredWith(current, published) } : {}),
        ...(checkout.confirmed && current.crew_delivery?.candidate?.head === checkout.confirmed ? {
          crew_delivery: { ...current.crew_delivery, candidate: { ...current.crew_delivery.candidate, merge: checkout.confirmed } },
        } : {}),
        ...((checkout.state === "current" && current.checkout?.state === "behind") || (!behind && gitTimedOut(current.checkout)) ? { checkout } : {}),
        ...(!behind && current.last_pull?.cause === "git_timed_out" ? { last_pull: null } : {}),
        ...(settledPublication !== null ? { publication: settledPublication, ...sloBreachPatch(current, settledPublication) } : {}),
        ...(confirmedMerged.size > 0 && Array.isArray(current.pending_isolations)
          ? { pending_isolations: current.pending_isolations.filter((item) => !confirmedMerged.has(item?.candidate)) }
          : {}),
        ...(pushedAt === null ? {} : { last_push_at: pushedAt, last_pull: null }),
      }
    })
    if (after?.blocked) return { result: "blocked", reason: after.reason, unpushed: after.unpushed ?? null, preserved: true }
    return behind && (crew || checkout.reason === "index_unverified") ? { result: "behind", reason: checkout.reason, unpushed: 0,
      ...(pushedAt && deliveredCount ? { published: deliveredCount } : {}) } : { result: "ok" }
  }
  let fewestPending = Infinity
  let superseded = false
  // Goes by the record from here, not by what this worker withheld earlier. A new checkpoint is progress.
  const trustRecord = () => {
    fewestPending = Infinity
    partialDelivery = false
    lastPartialPaths = []
    lastPartialBlocking = []
  }
  const goAgain = () => {
    superseded = true
    trustRecord()
  }
  for (let round = 0; ; round += 1) {
    const pending = delivery.pending(pushedAt)
    if (!pending.ok) return pending
    // Count rounds without progress, not successful batches. New saves cannot reset this bound.
    if (pending.commits.length < fewestPending) {
      fewestPending = pending.commits.length
      round = 0
    }
    const { statusBefore, delivered } = pending
    const quarantine = statusBefore?.quarantine ?? null
    // With no newer save, all that is left is the withheld file. The guard's answer counts only if it was asked after this worker
    // started: somebody may have repaired the guard and started this worker to have it asked again.
    if (superseded && settledPublication === null && statusBefore?.blocked && statusBefore.withheld_at > delivery.startedAt &&
        quarantine?.base_head === run(spawnGit, root, ["rev-parse", pending.head]).stdout.trim()) {
      // The other worker's checkpoint may cover a save this one never saw.
      onHeadObserved?.(quarantine.base_head)
      const { reason, unpushed } = statusBefore
      if (typeof unpushed === "number") return { result: "blocked", reason, unpushed }
      // The other worker hasn't counted what is left, and may have been killed before it could.
      return {
        ...recordBlocked({
          root, env, spawnGit, fileProblem, pushedAt: null, observedDelivery: statusBefore,
          reason, paths: statusBefore.paths, blocking: statusBefore.blocking, error: statusBefore.error, errorDetail: statusBefore.error_detail,
          partialDelivery: statusBefore.partial_delivery, deliveredCount: statusBefore.last_delivered_count, deliveredPathsCount: statusBefore.last_delivered_paths_count,
          quarantine, withheldAt: statusBefore.withheld_at, at: statusBefore.at,
        }),
        // Whoever recorded it, this worker still has its own waiting log entries and saves to look after.
        preserved: false,
      }
    }
    const resumeSince = superseded ? delivery.startedAt : undefined
    superseded = false
    if (pending.commits.length === 0) {
      // Both proofs must use the same branch pair as the pending read, even during a checkout switch.
      const confirmedMerged = new Set(confirmedMergedReceipts({
        topGit: runner(spawnGit, root), root, env, head: pending.head, target: pending.upstream ?? "@{u}",
        pending: statusBefore?.pending_isolations ?? [],
      }))
      // Every local commit is already on the remote; if an earlier round could not advance the default branch
      // (a concurrent commit arrived, a file was briefly in the way, or settlement merged a PR), catch up now.
      const checkout = catchUpBehind({ root, env, spawnGit, delivered, acceptsUpstream, patient: true })
      if (checkout.state === "no_upstream") return { result: "skipped", reason: "upstream_gone" }
      if (checkout.state === "diverged" && (quarantine || statusBefore?.partial_delivery)) {
        return { result: "blocked", reason: statusBefore.reason ?? "conflict", unpushed: null }
      }
      if (checkout.reason === "publication_unverified") return unverified(checkout, statusBefore)
      if (!checkout.pending) return finishCheckout(checkout, statusBefore, { confirmedMerged })
    }
    // Decided after a fresh read, because the last round or another worker may have pushed what was left (#4026).
    if (round === MAX_ROUNDS) return recordBlocked({
      root, env, spawnGit, fileProblem, pushedAt,
      reason: "push_incomplete", paths: [], error: null,
      fixAttempt: `ran delivery up to ${MAX_ROUNDS} rounds against upstream, but local commits remained undelivered`,
    })
    const headBeforeDeliver = run(spawnGit, root, ["rev-parse", pending.head]).stdout.trim()
    onHeadObserved?.(headBeforeDeliver)
    // When settlement already polled this checkout's open non-conflicting PR (or its rebased replacement) and its required
    // checks are still pending, keep qualifying that PR instead of spawning a competing duplicate PR while it finishes;
    // as soon as it merges on a retry, the loop immediately delivers any queued local commits on top of the merged main.
    const tracked = statusBefore?.publication
    const settledPending = tracked && !tracked.merge
      ? settled.pending?.find((item) => item.url === tracked.url || item.replaces === tracked.url)
      : undefined
    if (settledPending !== undefined) {
      const publication = { ...settledPending.publication, source_head: tracked.source_head ?? headBeforeDeliver }
      const queue = crewQueue(root, env, spawnGit, statusBefore)
      const unpushed = queue?.waiting ?? pending.commits.length
      let changed
      const after = updateSyncStatus(root, env, current => {
        changed = !isDeepStrictEqual(current, statusBefore)
        return changed ? {} : {
          blocked: true, reason: "publication_blocked", ...blockedCount(unpushed, queue),
          error: settledPending.error, publication,
          ...sloBreachPatch(current, publication),
          at: new Date().toISOString(),
        }
      })
      if (changed) {
        if (after.blocked) return { result: "blocked", reason: after.reason, unpushed: after.unpushed, preserved: true }
        continue
      }
      return { result: "blocked", reason: "publication_blocked", unpushed }
    }
    const oldCopies = new Map()
    // A worker that publishes around a withheld file sends the other saves as one commit, so Git goes on listing them. Its new checkpoint
    // says they are published. A delivery from the old one would replay them all again. A record that can't be read says nothing.
    const overtaken = (onto) => {
      const now = readSyncStatus({ root, env })
      if (now !== null && checkpointMoved({ quarantine: now.quarantine ?? null }, quarantine)) return true
      // A peer can die after its push updates the tracking ref, before writing its status.
      if (!onto || !Array.isArray(now?.pending_isolations) || !now.pending_isolations.length) return false
      const target = readUpstreamRefs(root)?.target
      return target && target !== onto && now.pending_isolations.some(entry => entry?.asked_at &&
        run(spawnGit, root, ["merge-base", "--is-ancestor", entry.candidate, target]).status === 0)
    }
    const outcome = deliver({ root, env, spawnGit, delivered, quarantine, publicationClock, acceptsUpstream, patchIds: delivery.patchIds, held: delivery.held, oldCopies, overtaken, resumeSince, refused: retryRefused ? null : statusBefore?.hook_refusal ?? null, retryNetwork: delivery.retryNetwork })
    delivery.retryNetwork = outcome.reason === "deadline"
    // Recorded now, not on delivery: a Crew push can be confirmed by a later sync that replays nothing.
    recordOldCopies(root, env, [...oldCopies.values()])
    const askedAt = outcome.asked_at ?? outcome.hook_refusal?.asked_at
    // Recording an overtaken worker's own failure would put the old checkpoint back over the new one. An unreadable list is recorded
    // without touching a newer checkpoint, and nothing may be sent until it can be read. A pull request must still be recorded.
    const ownReceipt = outcome.state === "failed" && Boolean(outcome.publication || outcome.promoted)
    // These early exits bypass the atomic checkpoint comparison below.
    if (outcome.state === "superseded" || (["publication_unverified", "no_upstream"].includes(outcome.reason) && overtaken())) {
      goAgain()
      continue
    }
    if (outcome.reason === "publication_unverified" || (outcome.state === "nothing" && outcome.checkout?.reason === "publication_unverified")) {
      // A worker that publishes these saves moves the checkout past them, then clears the evidence for them. Their old tip can no longer be
      // proved, so start again from the new one. Somebody switching branches moves HEAD but not that tip.
      const tip = run(spawnGit, root, ["rev-parse", delivery.target ? `refs/heads/${delivery.target.branch}` : pending.head]).stdout.trim()
      if (tip && headBeforeDeliver && tip !== headBeforeDeliver) continue
      return unverified(outcome.checkout, statusBefore)
    }
    if (outcome.state === "nothing") return finishCheckout(outcome.checkout, statusBefore, { published: outcome.delivered })
    if (outcome.reason === "no_upstream") {
      if (!delivery.target && await upstreamBack({ root, spawnGit, clock })) continue
      return { result: "skipped", reason: "upstream_gone" }
    }
    const followed = ["current", "caught_up"].includes(outcome.checkout?.state)
    const promotedDelivered = outcome.promoted?.delivered ?? []
    const deliveredNow = [...new Set([...promotedDelivered, ...outcome.delivered])]
    if (outcome.promoted !== undefined) {
      if (outcome.promoted.partial === true) {
        partialDelivery = true
        lastPartialPaths = outcome.promoted.paths
        lastPartialBlocking = outcome.promoted.blocking
      } else {
        partialDelivery = false
        lastPartialPaths = []
        lastPartialBlocking = []
      }
      deliveredPathsCount += outcome.promoted.delivered_paths_count
      pushedAt ??= new Date().toISOString()
    }
    if (deliveredNow.length > 0) {
      deliveredCount += deliveredNow.length
      pushedAt = new Date().toISOString()
    }
    if (outcome.more) {
      // Only the delivered IDs are settled. A sibling's block or quarantine may still apply to the tail.
      for (const skip of outcome.skipped) delivery.held.set(skip.commit, skip)
      updateSyncStatus(root, env, current => ({ delivered: deliveredWith(current, deliveredNow), last_push_at: pushedAt }))
      continue
    }
    let partialPaths = []
    if (outcome.state === "partial") {
      partialDelivery = true
      deliveredPathsCount += outcome.delivered_paths.length
      pushedAt ??= new Date().toISOString()
      partialPaths = [...new Set([...outcome.paths, ...outcome.skipped.flatMap((skip) => skip.paths)])]
      lastPartialPaths = partialPaths
      lastPartialBlocking = outcome.blocking
    }
    const hasExplicitQuarantine = Object.hasOwn(outcome, "quarantine")
    const clearedQuarantine = outcome.state === "delivered" || (hasExplicitQuarantine && outcome.quarantine === null)
    const quarantinePatch = outcome.state === "partial" || outcome.checkpointOnly
      ? {
        quarantine: outcome.quarantine,
        partial_delivery: true,
        paths: outcome.checkpointOnly ? outcome.paths : partialPaths,
        blocking: outcome.blocking,
        last_delivered_count: deliveredCount,
        last_delivered_paths_count: deliveredPathsCount,
        error: outcome.error,
        error_detail: outcome.error_detail,
        // The count comes after this write. A worker killed in between leaves a record that is right and says the count isn't known.
        blocked: true, reason: outcome.reason, at: new Date().toISOString(), ...blockedCount(null), ...blockedRef(root),
        replay_safe_error: undefined, pending_read_retry: undefined, last_push_at: pushedAt, last_pull: null,
      }
      : clearedQuarantine
        ? { quarantine: null, partial_delivery: false, paths: [], blocking: [] }
        : hasExplicitQuarantine
          ? { quarantine: outcome.quarantine }
          : {}
    const retireSet = new Set(Array.isArray(outcome.retire_pending) ? outcome.retire_pending : [])
    const recordedPublication = outcome.publication ? { ...outcome.publication, source_head: outcome.crew?.head ?? headBeforeDeliver } : null
    const breachReceipt = recordedPublication?.slo_exceeded === true ? recordedPublication : settledPublication
    // Retire ONLY explicitly confirmed candidates inside the same atomic status write that persists `delivered`, `quarantine`, and partial attribution (Rules 3 & 7).
    const deliveryPatch = (current, preserveCheckpoint = false) => {
      const accounted = followed || (!preserveCheckpoint &&
        (outcome.promoted?.cleared === true || outcome.checkpointOnly || ["partial", "delivered"].includes(outcome.state)) &&
        readUpstreamRefs(root)?.head === headBeforeDeliver)
      return {
        delivered: followed ? [] : deliveredWith(current, deliveredNow),
        // An early push failure says nothing about whether the checkout caught up.
        checkout: outcome.checkout ?? (stuck(current.checkout) ? current.checkout : null),
        publication: recordedPublication ?? (!followed && current.publication?.source_head && isCrewWorkspace(root) ? current.publication : null),
        ...(followed ? { crew_delivery: undefined } : outcome.crew ? { crew_delivery: outcome.crew.delivery } : {}),
        ...sloBreachPatch(current, breachReceipt),
        ...(outcome.hook_refusal ? { hook_refusal: outcome.hook_refusal } : {}),
        // An older send can complete after the newer worker recorded what is still withheld.
        ...(preserveCheckpoint ? {} : { ...quarantinePatch, withheld_at: askedAt }),
        ...(retireSet.size > 0 && Array.isArray(current?.pending_isolations)
          ? { pending_isolations: current.pending_isolations.filter((item) =>
            !retireSet.has(item?.candidate) || (!accounted && item?.released_paths?.length > 0)) }
          : {}),
      }
    }
    const unreadable = outcome.reason === "pending_unreadable"
    let observedDelivery
    // The checkpoint this worker last saw or wrote.
    let checkpointSeen = quarantine
    if (!unreadable) {
      let changed
      let behind
      let crossed
      const sentBefore = (ours, theirs) => theirs.base_head !== ours.base_head &&
        run(spawnGit, root, ["merge-base", "--is-ancestor", ours.base_head, theirs.base_head]).status === 0
      const observed = outcome.crew?.prepared ? { ...statusBefore, crew_delivery: outcome.crew.prepared } : statusBefore
      const after = updateSyncStatus(root, env, current => {
        const moved = checkpointMoved(current, quarantine)
        // A peer can publish the whole first batch and clear it before our first
        // checkpoint. In that case both snapshots say null, but the tip advanced.
        const refs = outcome.state === "partial" && readUpstreamRefs(root)
        const tracking = refs?.target
        crossed = outcome.state === "partial" && (moved ||
          (current.quarantine === null && current.blocked === false && tracking !== outcome.quarantine.remote_tip))
        // A checkpoint from a newer save also says that save was sent, so it stays.
        behind = moved && (outcome.state === "failed" || (current.quarantine !== null &&
          (crossed ? sentBefore(outcome.quarantine, current.quarantine) : hasExplicitQuarantine && !followed)))
        if (behind && outcome.state === "failed" && !ownReceipt) return {}
        // Recording this attempt may have appended a receipt to a previously blocked Crew record.
        const beforeAttempt = status => outcome.state === "partial" && Array.isArray(status?.pending_isolations)
          ? { ...status, pending_isolations: status.pending_isolations.filter(item => item?.candidate !== outcome.quarantine.remote_tip) }
          : status
        changed = outcome.crew && (changedBlock(beforeAttempt(current), beforeAttempt(observed)) || !isDeepStrictEqual(current.publication, statusBefore?.publication))
        if (changed) return {}
        const patch = deliveryPatch(current, behind)
        // A worker killed before the next round leaves this record behind, so it may not name a file either of them has published.
        if (!crossed) return patch
        const { deliveredCommits, ...reconciled } = withoutPublished({
          root, git: runner(spawnGit, root), kept: checkpointOf(behind ? current : patch),
          other: behind ? outcome.quarantine : current.quarantine, tracking, delivered: patch.delivered,
          caughtUp: current.quarantine === null && current.blocked === false && refs && refs.head === tracking,
        })
        return { ...patch, ...reconciled, delivered: deliveredWith(patch, deliveredCommits), ...blockedCount(null), withheld_at: undefined }
      })
      if (behind && outcome.state === "failed" && !ownReceipt) {
        goAgain()
        continue
      }
      settledPublication = null
      // Two workers can publish one after the other and record it the other way round, so only the remote can say what is still withheld.
      if (crossed) {
        trustRecord()
        continue
      }
      if (changed) {
        if (after.blocked) return { result: "blocked", reason: after.reason, unpushed: after.unpushed, preserved: true }
        continue
      }
      if (behind && !ownReceipt) continue
      if (!behind) checkpointSeen = JSON.parse(JSON.stringify(after?.quarantine ?? null))
      if ((outcome.crew || hasExplicitQuarantine) && after && (outcome.state !== "delivered" || outcome.skipped.length)) {
        observedDelivery = JSON.parse(JSON.stringify(after))
      }
    }
    if (outcome.state === "partial") {
      // If another commit arrived locally while we were publishing, run one more round to deliver it too before stopping.
      const headNow = run(spawnGit, root, ["rev-parse", "HEAD"]).stdout.trim()
      if (headNow !== "" && headNow !== outcome.quarantine.base_head && round + 1 < MAX_ROUNDS) continue
      const blocked = recordBlocked({
        root, env, spawnGit, fileProblem, pushedAt, observedDelivery, checkpointSeen,
        reason: outcome.reason,
        paths: partialPaths,
        blocking: outcome.blocking,
        error: outcome.error,
        errorDetail: outcome.error_detail,
        partialDelivery: true,
        deliveredCount,
        deliveredPathsCount,
        quarantine: outcome.quarantine,
        withheldAt: askedAt,
      })
      if (!blocked.superseded) return blocked
      goAgain()
      continue
    }
    if (outcome.state !== "failed" && outcome.skipped.length === 0) continue

    // Distinguish absent `outcome.quarantine` (transient early failure: retain prior quarantine/partial state)
    // from explicit `outcome.quarantine === null` (verified clearance: never resurrect a cleared checkpoint).
    const effectiveQuarantine = clearedQuarantine ? null : (hasExplicitQuarantine ? outcome.quarantine : quarantine)
    const retainPriorPartial = !clearedQuarantine && effectiveQuarantine !== null && (statusBefore?.partial_delivery === true || lastPartialPaths.length > 0)
    const retainedPartial = !clearedQuarantine && (partialDelivery || retainPriorPartial)
    const outcomePaths = outcome.state === "failed"
      ? (Array.isArray(outcome.paths) ? outcome.paths : [])
      : outcome.skipped.flatMap((skip) => skip.paths)
    const outcomeBlocking = Array.isArray(outcome.blocking) ? outcome.blocking : []
    const fallbackPaths = outcome.promoted?.partial === true && outcome.promoted.paths.length > 0
      ? outcome.promoted.paths
      : lastPartialPaths.length > 0
        ? lastPartialPaths
        : (retainPriorPartial && Array.isArray(statusBefore?.paths) ? statusBefore.paths : [])
    const fallbackBlocking = outcome.promoted?.partial === true && outcome.promoted.blocking.length > 0
      ? outcome.promoted.blocking
      : lastPartialBlocking.length > 0
        ? lastPartialBlocking
        : (retainPriorPartial && Array.isArray(statusBefore?.blocking) ? statusBefore.blocking : [])
    const paths = outcomePaths.length > 0 ? outcomePaths : (clearedQuarantine ? [] : fallbackPaths)
    const blocking = outcomeBlocking.length > 0 ? outcomeBlocking : (clearedQuarantine ? [] : fallbackBlocking)
    const finalDeliveredPathsCount = deliveredPathsCount > 0 ? deliveredPathsCount : (retainPriorPartial ? (statusBefore?.last_delivered_paths_count ?? 0) : 0)
    const finalDeliveredCount = deliveredCount > 0 ? deliveredCount : (retainPriorPartial ? (statusBefore?.last_delivered_count ?? 0) : 0)
    const archiveFailure = outcome.state === "delivered" ? outcome.skipped.find(skip => skip.error) : null
    const blocked = recordBlocked({
      root, env, spawnGit, fileProblem, pushedAt, observedDelivery, ownReceipt, withheldAt: askedAt,
      checkpointSeen: unreadable ? undefined : checkpointSeen,
      reason: outcome.state === "failed" ? outcome.reason : archiveFailure?.reason ?? "conflict",
      paths,
      blocking,
      error: outcome.error ?? archiveFailure?.error ?? null,
      errorDetail: outcome.error_detail ?? null,
      replayTimedOut: outcome.replayTimedOut,
      ...(outcome.reason === "deadline" ? { attempted: delivery.target, unpushed: delivery.onOriginalBranch() ? undefined : null } : {}),
      partialDelivery: retainedPartial,
      deliveredCount: finalDeliveredCount,
      deliveredPathsCount: finalDeliveredPathsCount,
      quarantine: effectiveQuarantine,
      at: outcome.failed_at,
      ...(unreadable ? {
        unpushed: null,
        checkpoint: { before: statusBefore ?? {}, patch: deliveryPatch },
        retryPendingRead: outcome.pendingReadTimedOut && retryPendingRead,
      } : {}),
      fixAttempt: outcome.state === "failed" && outcome.reason === "replay_failed"
        ? "fetched upstream and attempted to replay local commits onto upstream in a private worktree; push did not run"
        : unreadable
          ? postDeliverPendingUnreadableFixAttempt(outcome)
          : "attempted delivery against upstream",
    })
    if (!blocked.superseded) return blocked
    goAgain()
  }
}

function recordBlocked({
  attempted,
  root, env, spawnGit, fileProblem, pushedAt, reason, paths, blocking = [], error, errorDetail = null, observedDelivery,
  partialDelivery = false, deliveredCount = 0, deliveredPathsCount = 0, quarantine, checkpointSeen, ownReceipt = false, withheldAt, unpushed, fixAttempt, retryPendingRead, checkpoint, replayTimedOut = false, at = new Date().toISOString(),
}) {
  const replayFailed = reason === "replay_failed" || replayTimedOut
  // null when Git could not list them: an unreadable count is never recorded as zero.
  const queue = unpushed === undefined && crewQueue(root, env, spawnGit, readSyncStatus({ root, env }))
  const count = unpushed !== undefined ? unpushed : queue?.reason === "publication_unverified" ? null
    : queue?.waiting ?? queue?.pending?.length ?? localPendingCount(root, env, spawnGit, attempted)
  let changed
  let behind
  const after = updateSyncStatus(root, env, (current) => {
    // Counting can take seconds, and another worker may have recorded a newer checkpoint meanwhile.
    behind = checkpointSeen !== undefined && checkpointMoved(current, checkpointSeen)
    if (behind && !ownReceipt) return {}
    // A count on its own is another worker filling in what this one was still counting.
    changed = (observedDelivery && (behind && ownReceipt
      ? !isDeepStrictEqual(current.publication, observedDelivery.publication)
      : !isDeepStrictEqual(withoutCount(current), withoutCount(observedDelivery)))) ||
      (checkpoint?.preserveBlock && current.blocked && changedBlock(current, checkpoint.before))
    if (changed) return {}
    const failure = {
      blocked: true, reason, ...blockedCount(count, queue), error, error_detail: errorDetail, at,
      replay_safe_error: replayFailed ? error : undefined,
      pending_read_retry: retryPendingRead || undefined,
      // When the guard was asked, on a record of what it withheld. Any other failure needs a new delivery.
      withheld_at: withheldAt,
      ...blockedRef(root, attempted),
    }
    // Another worker can retire receipts without changing quarantine. Compare the whole record before promoting.
    if (checkpoint && !isDeepStrictEqual(current, checkpoint.before)) return failure
    return {
      ...failure,
      ...(pushedAt === null ? {} : { last_push_at: pushedAt, last_pull: null }),
      ...(paths === undefined ? {} : {
        ...checkpoint?.patch(current), paths: [...new Set(paths)], blocking, partial_delivery: partialDelivery,
        last_delivered_count: deliveredCount, last_delivered_paths_count: deliveredPathsCount,
        ...(quarantine !== undefined ? { quarantine } : {}),
      }),
      ...(behind ? checkpointOf(current) : {}),
    }
  })
  if (behind && !ownReceipt) return { superseded: true }
  if (changed) return { result: "blocked", reason: after.reason ?? reason, unpushed: after.unpushed ?? null, preserved: true }
  // This worker may go round again before it ends.
  if (replayFailed) noteReplayRetry({ root, env }, after.at)
  // Only the retry loop sees "deadline". A restart still sees the unreadable list and its scrubbed cause.
  if (retryPendingRead) return { result: "blocked", reason: "deadline", unpushed: null }
  if (!NOT_A_DESK_DEFECT.has(reason)) {
    const detail = scrubPublicGitText(text(errorDetail) ?? text(error) ?? "")
    const problemReason = detail !== "" ? `${reason}: ${detail}` : reason
    fileProblem({ root, env, reason: problemReason, host: hostFromEnv(env), fixAttempt })
  }
  return { result: "blocked", reason, unpushed: count, ...(queue?.pending ? { recover: queue.recovery.token } : {}) }
}

function defaultFindNewerSyncPushScript({ env }) {
  return findNewerReleaseScript({ env, scriptPath: SYNC_PUSH_SCRIPT, relativeEntry: "mcp/scripts/sync-push.js" })
}

function resolveWorkerLaunch({ env, findNewerScript = defaultFindNewerSyncPushScript }) {
  try {
    const newer = findNewerScript({ env })
    if (newer != null) {
      return {
        version: newer.version,
        script: newer.script,
        env: { ...env, DESK_PLUGIN_ROOT: newer.pluginRoot },
      }
    }
  } catch {
    // Never let a release-copy lookup failure block scheduling or handing off a push.
  }
  return { version: null, script: SYNC_PUSH_SCRIPT, env }
}

function ignoreChildError() {}

function handOffToNewerRelease({ root, env, delivery, findNewerScript, spawnImpl = spawn }) {
  const launch = resolveWorkerLaunch({ env, findNewerScript })
  if (launch.version === null) return null
  if (!delivery.onOriginalBranch()) return { result: "skipped", reason: "upstream_gone" }
  if (delivery.target) launch.env.DESK_SYNC_HANDOFF_TARGET = handoffTarget(delivery.target)
  try {
    const child = spawnImpl(process.execPath, [launch.script, "--root", root, "--debounce-ms", "0"], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: launch.env,
    })
    child.on("error", ignoreChildError)
    child.unref()
    return { result: "handed_off", to: launch.version }
  } catch {
    return null
  }
}

/** Whether a recorded block came from the replay. Other Git timeouts are recorded as `deadline` too, but without the replay's own words. */
export const replayBlocked = (recorded) => recorded?.reason === "replay_failed" ||
  (recorded?.reason === "deadline" && text(recorded.replay_safe_error) !== null && recorded.replay_safe_error === recorded.error)

const replayRetriesPath = ({ root, env }) => path.join(path.dirname(syncStatusPath({ root, env })), `${lastStartRootKey(root)}.replays.json`)

// Kept apart from the sync record, which workers compare whole to notice each other's deliveries. `failed_at` is the failure
// the workers are retrying. A killed worker cannot take its own entry out, so every change also drops those of ended processes.
function noteReplayRetry({ root, env }, failedAt) {
  const file = replayRetriesPath({ root, env })
  try {
    assertNotRealStateUnderTest(path.dirname(file), { env })
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    updateFileSync(file, (text) => {
      const stored = jsonObject(text)
      if (failedAt === undefined && stored === null) return null
      const others = (Array.isArray(stored?.retries) ? stored.retries : []).filter(retry => retry?.pid !== process.pid && processLives(retry?.pid))
      const retries = failedAt === undefined ? others : [...others, { pid: process.pid, at: new Date().toISOString() }]
      return `${JSON.stringify({ failed_at: failedAt ?? stored.failed_at, retries })}\n`
    }, { newestWins: true })
  } catch {
    // Only the wording of a status depends on this file, so a worker delivers without it.
  }
}

/**
 * Whether a worker is still retrying the replay that failed at `failedAt`: `trying`, `stopped`, or `unknown` when no worker noted
 * that failure or a process number may have been reused.
 */
export function replayRetryState({ root, env, failedAt, now = Date.now() }) {
  const stored = readJsonIfPresent(replayRetriesPath({ root, env }))
  if (!Array.isArray(stored?.retries) || !failedAt || stored.failed_at !== failedAt) return "unknown"
  const live = stored.retries.filter(retry => processLives(retry?.pid))
  if (live.length === 0) return "stopped"
  return live.some(retry => now - Date.parse(retry.at) < LONGEST_WAIT_S * 1000) ? "trying" : "unknown"
}

/**
 * Runs the whole worker cycle for `root`: debounce, commit the task logs waiting for a commit once they
 * are quiet (`runtime/append-lane.js`), skip the push when there is no remote
 * or no upstream (never an error — controller ruling 2), otherwise deliver in a loop
 * that keeps re-checking what is undelivered until nothing is, so a worker
 * never ends while a commit is left unpushed.
 * Never throws — including when the state folder is refused under a node:test run
 * (`result: "test_isolation_refused"`, logged to `stderr` rather than left
 * silent), which `runSyncPushCli`/`sync-push.js` still resolve to exit code
 * 0 for, the same as `"skipped"`. `clock`, `spawnGit`,
 * `fileProblem`, `stderr`, `quietMs` and `maxWaitMs` are test seams.
 */
export async function runPushWorker(options) {
  const desk = { root: options.root, env: options.env ?? process.env }
  const recorded = readSyncStatus(desk)
  if (replayBlocked(recorded) && recorded.at) noteReplayRetry(desk, recorded.at)
  try {
    return await runPushWorkerLoop(options)
  } finally {
    noteReplayRetry(desk)
  }
}

async function runPushWorkerLoop(options) {
  const env = options.env ?? process.env
  const delays = options.retryDelaysMs ?? RETRY_DELAYS_MS
  const sleep = (options.clock ?? REAL_CLOCK).sleep
  if (options.branch !== undefined && leftBranch(options)) return { result: "skipped", reason: "upstream_gone" }
  const delivery = workerDelivery(options)
  if (delivery === null) return { result: "skipped", reason: "upstream_gone" }
  for (let attempt = 0; ; attempt += 1) {
    const unsaved = {}
    const result = await pushRounds({ ...options, unsaved, retryPendingRead: attempt < delays.length }, delivery)
    if (result?.result === "blocked" && !["pending_unreadable", "deadline"].includes(result.reason)) delivery.ageAfterBlock()
    // Pending checks may outlive the network retry budget. Keep qualifying them without arming any merge trigger early.
    // What a busy machine cut off is saved again here, so it does not wait for the next write. A log that cannot be staged usually waits for somebody else's text, so it gets one more look.
    // Another worker's record says nothing about them.
    const saveAgain = attempt < delays.length && (unsaved.saves || unsaved.logs === "commit_failed" || (unsaved.logs === "stage_failed" && attempt === 0))
    if (!saveAgain && (result?.result !== "blocked" || result.preserved)) return result
    const pending = result.reason === "publication_blocked" && readSyncStatus({ root: options.root, env })?.publication?.pending_checks === true
    if (!saveAgain && !pending && (!RETRYABLE.has(result.reason) || attempt >= delays.length)) return result
    const effectiveDelays = pending && options.retryDelaysMs === undefined ? PENDING_RETRY_DELAYS_MS : delays
    await sleep(effectiveDelays[Math.min(attempt, effectiveDelays.length - 1)] ?? 60_000)
    // Hand off after pushRounds and the retry delay, so an older worker never stays pinned across a Desk release.
    const handedOff = handOffToNewerRelease({
      root: options.root,
      env,
      delivery,
      findNewerScript: options.findNewerScript,
      spawnImpl: options.spawnHandoff,
    })
    if (handedOff !== null) return handedOff
  }
}

// Whether the checkout moved to another branch while this worker waited for its turn or for memory: that branch's commits are not the ones it was
// started for. A Git read that failed says nothing about the branch, so the worker goes on. A save left behind is recorded, because its reply said a push was coming.
function leftBranch({ root, env = process.env, spawnGit = spawnSync, branch }) {
  const head = run(spawnGit, root, ["symbolic-ref", "-q", "HEAD"])
  const detached = head.status === 1 && !head.error
  if (!detached && (head.status !== 0 || head.error || head.stdout.trim() === `refs/heads/${branch}`)) return false
  const delivered = readSyncStatus({ root, env })?.delivered
  const left = readUndeliveredCommits({ root, spawnGit, delivered: Array.isArray(delivered) ? delivered : [], head: `refs/heads/${branch}`, upstream: `${branch}@{upstream}`, patchIds: new Map() })
  if (!left.ok || left.commits.length > 0)
    recordNotStarted({ root, env, error: deskFailure({
      code: "desk_push_left_branch",
      thing: "background push",
      probably: `the checkout left branch ${branch} while this push waited for the one before it, or for memory`,
      look: `git log '${branch}@{upstream}..${branch}'`,
      keepWorking: "the save is committed on that branch, so keep working",
      fix: `switch back to ${branch}, then run ${publicationRecovery(root)}`,
    }) })
  return true
}

async function pushRounds(options, delivery) {
  const spawnGit = options.spawnGit ?? spawnSync
  for (let round = 0; ; round += 1) {
    // Only the first round waits out the debounce.
    const { result, logs, observedHead } = await pushRound(round === 0 ? options : { ...options, debounceMs: 0 }, delivery)
    if (result.preserved) return result
    // Looks once more for a commit or a log entry made after its last check. Logs Git would not commit and a long run of entries are left
    // to the next worker (every entry schedules one).
    if (["committed", "empty"].includes(logs) && round < MAX_ROUNDS && waitingLogs(options.root, spawnGit).length > 0) continue
    if (result.result === "blocked" && round < MAX_ROUNDS && typeof observedHead === "string" && observedHead !== "") {
      const headAfter = run(spawnGit, options.root, ["rev-parse", "HEAD"]).stdout.trim()
      if (headAfter !== "" && headAfter !== observedHead) continue
    }
    if (result.result !== "ok") return result
    const left = delivery.pending()
    if (!left.ok) return left
    if (left.commits.length === 0) return result
  }
}

async function pushRound({
  root, env = process.env, debounceMs = DEFAULT_DEBOUNCE_MS, spawnGit = spawnSync, clock = REAL_CLOCK, fileProblem = queueDeskProblemFiling,
  stderr = process.stderr, quietMs, maxWaitMs, publicationClock, retryPendingRead, retryRefused, unsaved,
}, delivery) {
  try {
    assertNotRealStateUnderTest(path.dirname(syncStatusPath({ root, env })), { env })
  } catch (error) {
    // istanbul ignore next -- assertNotRealStateUnderTest's own contract is "throws an Error with
    // .code = DESK_TEST_REAL_STATE; never throws otherwise", so this rethrow has no other error to see.
    if (error.code !== DESK_TEST_REAL_STATE) throw error
    // Not silent, even though the CLI's own stdio is ignored (`defaultSpawnWorker`): the reason still lands
    // wherever this process's stderr goes, for anyone inspecting it directly (a test, a manual `node sync-push.js`
    // run). A session launched under any `node --test` inherits NODE_TEST_CONTEXT, so this is the ordinary
    // shape of "this desk root is a node:test child process", not a defect -- treated as "could not run this
    // cycle", never a crash (Review Focus, `sync_worker.test.js`).
    stderr.write(`Desk sync worker: refused the real state folder under what looks like a node:test run (${DESK_TEST_REAL_STATE}); not pushing this cycle.\n`)
    return { result: { result: "test_isolation_refused" } }
  }
  let observedHead = ""
  // A legacy marker identifies a checkout, not the bytes of a log. It cannot authorize publishing a held PR write.
  if (isLinkedCheckout(root)) return { result: { result: "skipped" } }
  const pushable = !upstreamAbsent(root, spawnGit) && !deliveryIsPublication(root, spawnGit)
  await clock.sleep(debounceMs)
  // Task log entries are committed here, once they have been quiet a moment, so rapid entries are one commit and the server that wrote them may end.
  adoptMarkedEntries({ root, env, spawnGit })
  await settleLogs(root, { sleep: clock.sleep, spawnGit, quietMs, maxWaitMs })
  // The session can have started a hold since this worker was scheduled.
  if (pushesHeld(env)) return { result: { result: "skipped", reason: "pushes_held" } }
  if ((delivery.target && !pushable) || !delivery.onOriginalBranch()) return { result: { result: "skipped", reason: "upstream_gone" } }
  // Nobody waits for this process, so Git gets the time a busy machine needs.
  const saveGit = patientGit(spawnGit)
  const finishSaves = async () => finishesSavesLater(root, spawnGit) && await finishWaitingSaves({ root, env, spawnGit: saveGit })
  unsaved.saves = await finishSaves()
  const logs = commitPendingLogs({ root, env, spawnGit: saveGit, budgetMs: SLOW_COMMIT_MS })
  // An entry written after a save of the same log held that save up until now.
  if (logs === "committed") unsaved.saves = await finishSaves()
  // A publication cut off here may already have opened its pull request, so only a commit on the checkout's own branch is made again.
  unsaved.logs = deliveryIsPublication(root, spawnGit) ? null : logs
  if (["committed", "empty"].includes(logs) && waitingLogs(root, spawnGit).length === 0) clearLogsPending({ root, env })
  if (!pushable) return { result: { result: "skipped" }, logs }
  const result = await deliverUntilDone({ root, env, spawnGit, fileProblem, clock, publicationClock, stderr, retryPendingRead, retryRefused, delivery, onHeadObserved: (head) => { observedHead = head } })
  return { result, logs, observedHead }
}

// ---------------------------------------------------------------------------
// Scheduling: a synchronous, fire-and-forget hand-off to a detached worker.
// ---------------------------------------------------------------------------

// The last worker each desk was given here.
const workers = new Map()

const running = (child) => child.exitCode === null && child.signalCode === null && !child.killed

// Whether `before` is certain not to have ended, so the worker waiting for it hasn't started. Elsewhere an ended process stays visible
// until this server has seen its exit. On Windows the waiting worker can see it first, for example while a save's Git command holds this server up.
const stillWaits = (before, platform, lives) => running(before) && (platform !== "win32" || lives(before.pid))

/**
 * Starts `sync-push.js` detached with ignored stdio and returns without
 * waiting for it. `detached: true` plus `unref()` is what actually lets the
 * child outlive this process on exit (Review Focus: "the push worker
 * outliving its parent") — exported so that contract is asserted directly,
 * not just inferred from a slower end-to-end test. `spawnImpl` is a test seam.
 */
export function defaultSpawnWorker({ root, env, debounceMs, spawnImpl = spawn, findNewerScript, now = () => performance.now(), platform = process.platform, meminfo, cgroup, lives = processLives }) {
  const launch = resolveWorkerLaunch({ env, findNewerScript })
  const target = debounceTarget(root, env)
  const last = workers.get(root)
  // Start the bound before spawn, not when spawn returns. The child cannot read logs or pending commits, or end because another worker
  // will push them, until its own full debounce has elapsed. On Windows it doesn't look for others, so there it can also be shared until
  // this process has seen the worker before it end. Never slide the bound or rely on the server surviving to launch again.
  const started = now()
  if (debounceMs === DEFAULT_DEBOUNCE_MS && target !== null && last?.target?.key === target.key && last.env === env && last.spawnImpl === spawnImpl && running(last.child) &&
      started >= last.started && started - last.started < debounceMs + (last.before && stillWaits(last.before, platform, lives) ? last.turnMs : 0)) return
  const before = last && running(last.child) && last.child.pid > 0 ? last.child : null
  // With its Node gone (an upgrade under a running server), the direct start below fails at once and says so. The shell would hide it.
  const waits = target !== null && existsSync(process.execPath)
  const [command, args] = !waits ? [process.execPath, [launch.script, "--root", root, "--debounce-ms", String(debounceMs)]]
    : platform === "win32" ? [process.execPath, [SYNC_PUSH_TURN_SCRIPT, String(debounceMs / 1000), String(before?.pid ?? 0), String(TURN_WAIT_S), String(LONGEST_WAIT_S), syncStatusPath({ root, env }),
      launch.script, "--root", root, "--branch", target.branch, "--debounce-ms", "0"]]
    : pushInTurn({ root, env: launch.env, branch: target.branch, debounceMs, before: before?.pid, script: launch.script, meminfo, cgroup })
  const child = spawnImpl(command, args, {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env: launch.env,
  })
  // A spawn that fails asynchronously (EAGAIN, a missing node) never reaches schedulePush's catch, so it is recorded here.
  child.on("error", (error) => recordPushNotStarted({ root, env, error }))
  child.unref()
  // Node exposes a missing PID before it emits the error with the cause.
  if (!Number.isInteger(child.pid) || child.pid <= 0) return "blocked"
  // Only a worker that sleeps the full debounce can take a later save.
  workers.set(root, { target: debounceMs === DEFAULT_DEBOUNCE_MS ? target : null, env, spawnImpl, started, child, before, turnMs: waits && before && platform === "win32" ? TURN_WAIT_S * 1000 : 0 })
  const clear = () => { if (workers.get(root)?.child === child) workers.delete(root) }
  child.once("exit", (code) => {
    clear()
    // The shell's own codes for a command it could not start, and `sync-push-turn.js`'s for a worker it could not load.
    if (waits && (code === 126 || code === 127)) recordPushNotStarted({ root, env, error: deskFailure({
      code: "desk_push_node_missing",
      thing: "background push",
      probably: `${platform === "win32" ? "Desk's files were" : "Node was"} moved or removed after this server started, so the waiting push ended with ${code}`,
      look: platform === "win32" ? launch.script : process.execPath,
      keepWorking: "the save is committed, so keep working; say it is saved locally, not pushed",
      fix: `restart this session to use the ${platform === "win32" ? "Desk" : "Node"} installed now, or run ${publicationRecovery(root)}`,
    }) })
  })
  child.once("error", clear)
}

/**
 * Schedules a push for `root` after a successful commit (controller ruling
 * 2): fire-and-forget, never awaited by the caller, and never throws — the
 * MCP tool call this runs inside must never wait on the push. The actual
 * debounce and retry logic all run in the detached worker this spawns
 * (`defaultSpawnWorker` → `mcp/scripts/sync-push.js` → `runPushWorker`
 * above), never in this process, so a push already scheduled survives this
 * call's own process exiting before the debounce window elapses (Review
 * Focus, pinned by `sync_worker.test.js`). `spawnWorker` is a test seam.
 */
export function schedulePush({ root, env = process.env, debounceMs = DEFAULT_DEBOUNCE_MS, logs = false, spawnWorker = defaultSpawnWorker }) {
  if (isLinkedCheckout(root)) return "skipped"
  if (logs) markLogsPending({ root, env })
  if (publicationDeferred(env)) return "deferred"
  // Card commits from a checkout on a feature branch were already published to the default branch when they were written; a log entry's commit is the worker's to make.
  if (!logs && deliveryIsPublication(root)) return "skipped"
  try {
    return spawnWorker({ root, env, debounceMs }) === "blocked" ? "blocked" : "pending"
  } catch (error) {
    // Never a failure of the write tool that asked for the push, but the next reply must not keep saying one is under way.
    recordPushNotStarted({ root, env, error })
    return "blocked"
  }
}

/** Starts the worker for a save or log entry that is written but not committed. Does nothing under `node --test`. Never throws. */
export function retrySaves({ root, env = process.env, schedule = schedulePush }) {
  if (env.NODE_TEST_CONTEXT === undefined) schedule({ root, env })
}

// Start failures whose status write failed too, kept for the next reply of this same server process.
// A new child process is not delivery, so an entry stays until a reply sees nothing left local or a push recorded after it.
const unrecordedStartFailures = new Map()

function recordPushNotStarted({ root, env, error }) {
  try {
    if (upstreamAbsent(root, spawnSync)) return
    recordNotStarted({ root, env, error })
  } catch {
    // Scheduling a push must never surface as a failure of the write tool that asked for one.
  }
}

function recordNotStarted({ root, env, error }) {
  try {
    const failure = redactCredentialLikeText(String(error))
    try {
      const wrote = updateSyncStatus(root, env, (current) => (current?.blocked === true ? {} : { blocked: true, reason: "push_not_started", paths: [], unpushed: null, error: failure, at: new Date().toISOString() }))
      if (wrote !== null) return
    } catch {
      // Falls through to the in-process note below.
    }
    if (!unrecordedStartFailures.has(root)) unrecordedStartFailures.set(root, { error: failure, at: Date.now() })
    const report = deskFailure({
      code: "desk_push_not_started",
      thing: "background push",
      probably: `Desk could not start it (${failure}) and could not record that`,
      look: "the next write reply, which reports it",
      keepWorking: "Desk retries with every write, so keep working; until a push is confirmed, say this is saved locally, not pushed",
      fix: `run ${publicationRecovery(root)}`,
    })
    process.stderr.write(`${report}\n`)
  } catch {
    // Scheduling a push must never surface as a failure of the write tool that asked for one.
  }
}

// ---------------------------------------------------------------------------
// The detached script's own CLI surface (`mcp/scripts/sync-push.js`).
// ---------------------------------------------------------------------------

export const WORKTREE_SYNC = "linked worktree; Desk publishes card changes through a pull request from this branch"

function describeSkipped(root, reason) {
  if (reason === "pushes_held") return "this session holds Desk's pushes until desk_doctor is called with `hold_pushes: false`"
  if (existsSync(root)) {
    if (isLinkedCheckout(root)) return WORKTREE_SYNC
    if (deliveryIsPublication(root, spawnSync)) return "this checkout is on a feature branch that publishes directly to the default branch on write"
    if (upstreamAbsent(root, spawnSync)) return "no remote or upstream branch is configured for this checkout"
  }
  return "no push target is configured for this checkout"
}

function sloWarning(publication) {
  if (publication?.slo_exceeded !== true || typeof publication.duration_ms !== "number") return ""
  const seconds = Math.round(publication.duration_ms / 1000)
  const sloSeconds = Math.round((publication.slo_ms ?? PUBLICATION_SLO_MS) / 1000)
  const checks = Array.isArray(publication.slow_checks) && publication.slow_checks.length > 0 ? `; waited on ${publication.slow_checks.join(", ")}` : ""
  return ` Warning: publication took ${seconds}s (over the ${sloSeconds}s SLO${checks}).`
}

// The old copies this sync settled, after a space, or an empty string.
function newOldCopies(before, after) {
  const seen = new Set((before?.old_copies ?? []).map(({ at }) => at))
  const words = oldCopyWords((after?.old_copies ?? []).filter(({ at }) => !seen.has(at)))
  return words && ` ${words}`
}

function describeOk(before, after) {
  const pushedNow = typeof after?.last_push_at === "string" && after.last_push_at !== before?.last_push_at
  const deliveredCommits = typeof after?.last_delivered_count === "number" ? after.last_delivered_count : 0
  const warning = `${pushedNow ? sloWarning(after?.publication) : ""}${newOldCopies(before, after)}`
  if (pushedNow && deliveredCommits > 0) return `sync-push.js: ok: delivered ${deliveredCommits} local commit(s) to the remote; desk is up to date.${warning}`
  if (before?.blocked === true && after?.blocked === false) return `sync-push.js: ok: reconciled local commits with the remote; earlier block cleared.${warning}`
  return `sync-push.js: ok: nothing to push (desk is up to date with the remote).${warning}`
}

// Strips an embedded recovery prefix (`Resolve/Inspect ..., then run node <script> --root <root>: `)
// or trailing `. Fix: ...` without mis-splitting Windows drive colons (`C:\...`) or colons inside POSIX paths.
function stripEmbeddedRecovery(rawDetail) {
  const noTrailingFix = rawDetail.replace(/\.\s+Fix:\s[\s\S]*$/u, "")
  return noTrailingFix.replace(/^(?:Resolve|Inspect)\s+.+?,\s*then run\s+node\s+(?:'(?:''|[^'])*'|"[^"]*"|\S+)\s+--root\s+(?:'(?:''|[^'])*'|"[^"]*"|\S+?):\s+/u, "")
}

export function crewSyncAdvice(detail, token) {
  return {
    probably: detail,
    look: "review git status and git log --format=%H --name-only '@{upstream}..HEAD' in the Crew checkout",
    keepWorking: "keep local saves and drafts, and use the published files for current results",
    fix: token
      ? `to save the old tip under a local ref and switch to the fetched files without pushing, run sync-push.js with the same --root and --recover-crew ${token}`
      : "verify both tips with git rev-parse HEAD '@{upstream}' and check the publication record before retrying sync",
  }
}

async function recoverCrew({ root, env, spawnGit, input }) {
  const held = (problem, backup, fix) => new Error(deskFailure({
    code: "sync_push_crew_recovery_held", thing: "sync-push.js: Crew recovery stopped",
    probably: problem, look: "run git status --short --ignored in the Crew checkout",
    keepWorking: backup ? `the old tip is saved at ${backup}; preserve any drafts` : "keep the local commits and drafts",
    fix: fix ?? "resolve the cause and run session-sync.js on this Crew to check the latest tips before retrying",
  }))
  if (input["recover-publication"] !== undefined || input["publish-saved"] !== undefined) throw held("Choose only one checkout to recover")
  const file = syncStatusPath({ root, env })
  assertNotRealStateUnderTest(path.dirname(file), { env })
  const record = readCheckedObject(file)
  if (record.state === "unreadable") throw held("Desk could not read the Crew sync record")
  const key = deliveryKey(root)
  const before = workerStatus(record.value, key)
  // An absent record qualifies for :unverified; a malformed replacement never does.
  const current = () => key === deliveryKey(root) && isDeepStrictEqual(record, readCheckedObject(file))
  const recovery = { token: input["recover-crew"], current }
  const checkout = await catchUpBehind({ root, env, spawnGit, recovery, delivered: Array.isArray(before?.delivered) ? before.delivered : [] })
  const { backup, commits, files, unpublished, drafts } = checkout
  const review = drafts ? ` Saved tracked edits to ${JSON.stringify(drafts.files)} at ${drafts.ref}. Review staged edits with \`git diff ${drafts.ref}~2 ${drafts.ref}~1\` and working edits with \`git diff ${drafts.ref}~1 ${drafts.ref}\`.` : ""
  if (!backup || checkout.state !== "caught_up") {
    const problem = checkout.reason === "local_changes" ? "Local changes or a checkout error prevented the update"
      : checkout.reason === "moved" ? "The Crew checkout, fetched tip or publication record changed"
      : "The recorded merge does not qualify for local recovery"
    throw held((checkout.detail ?? problem) + review, backup, checkout.fix)
  }
  if (record.state === "present" && current()) updateSyncStatus(root, env, status => isDeepStrictEqual(before, status)
    ? { ...caughtUpStatus(status, { state: "caught_up", backup, followed: checkout.followed, unpublished }, before), last_pull: null } : {})
  return {
    result: "caught_up", backup, commits, files,
    text: `sync-push.js: saved the old tip at ${backup} and switched to the fetched Crew files. Nothing was pushed. Review ${unpublished ? "unpublished" : "unverified"} commits ${commits.join(", ")} and files ${JSON.stringify(files)} in the saved history.`,
  }
}

/**
 * The detached worker script's whole CLI surface, kept here so it is
 * unit-tested directly rather than through a subprocess — the script itself
 * is one line, the same shape as `file-desk-problem.js`'s own
 * `runFileDeskProblemCli`. A blocked push or stale checkout makes the CLI exit
 * nonzero; ok, skipped and test-isolation runs print one truthful line
 * saying what happened and exit 0. `runWorker` is a test seam.
 */
export async function runSyncPushCli({ argv = process.argv.slice(2), env = process.env, runWorker = runPushWorker, io = process, spawnGit = spawnSync } = {}) {
  const { defineCli, defineCommand, runCli } = axCli()
  const cli = defineCli({
    name: "sync-push.js",
    about: ["The detached push worker: pushes the desk's unpushed commits once the debounce has passed and prints what it did (delivered, up to date, behind, skipped, handed off, or blocked)."],
    command: defineCommand({
      name: "sync-push.js",
      summary: "Push waiting commits, publish a saved card change or recover a checkout without pushing.",
      effect: "private",
      output: "the sync result; Crew recovery includes the backup ref, unpublished or unverified commits and files",
      flags: {
        root: { type: "string", required: true, description: "The desk to sync." },
        "recover-crew": { type: "string", description: "Copy the exact value from sync, including :unverified when shown. Save the old tip and follow the fetched Crew files without pushing. With tracked edits, copy the staged and working versions under a local ref and stop without switching." },
        "recover-publication": { type: "string", description: "Verify the recorded PR and reconcile its checkout without pushing. A linked worktree can recover while its PR is open." },
        "publish-saved": { type: "string", description: "Publish the exact linked worktree commit that stopped before push. Use the commit ID from the failed write." },
        "debounce-ms": { type: "number", min: 0, description: `How long to wait for further commits first; ${DEFAULT_DEBOUNCE_MS} when left out.` },
        "show-refusal": { type: "boolean", description: "Run this checkout's pre-push hook on the saves it refused and print what it says. Nothing is published." },
        branch: { type: "string", description: "Push only while the checkout is on this branch. Desk passes the branch of the save it is pushing." },
      },
      text: (result) => result.text,
      run: async (input) => {
        const root = input.root
        if (input["recover-crew"] !== undefined) return recoverCrew({ root, env, spawnGit, input })
        if (input["show-refusal"]) {
          const shown = showHookRefusal({ root, env, spawnGit, refusal: readSyncStatus({ root, env })?.hook_refusal })
          if (shown === null) return { result: "nothing_to_push", text: "sync-push.js: this branch has no upstream, so Desk pushes nothing from it and the pre-push hook has refused nothing." }
          const verdict = shown.hookRefused ? "the pre-push hook refused these saves" : shown.status === 0 ? "the pre-push hook accepts these saves now, so run this again without --show-refusal" : "Git stopped before or after the pre-push hook, so this is not the hook's refusal"
          return { result: shown.hookRefused ? "refused" : shown.status === 0 ? "accepted" : "unknown", text: `sync-push.js: ${verdict}. Nothing was published.\n${redactCredentialLikeText(shown.output)}${shown.needsUntracked ? "\nIt accepts the same saves without the files in this checkout that no commit holds, untracked or only staged, so what it objects to depends on one of those files, such as a tool it runs or one somebody is still writing." : ""}` }
        }
        const publishSaved = input["publish-saved"] !== undefined
        if (publishSaved || input["recover-publication"] !== undefined) {
          const head = input["publish-saved"] ?? input["recover-publication"]
          const ready = recordedPublication({ root, env, head, pending: true })
          const save = ready ?? (publishSaved ? null : recordedPublication({ root, env, head }))
          const top = run(spawnGit, root, ["rev-parse", "--show-toplevel"])
          const held = (fix, command = "") => new Error(redactCredentialLikeText(deskFailure({
            code: "sync_push_recovery_held", thing: "sync-push.js: feature checkout recovery stopped",
            probably: publishSaved ? "Desk could not confirm the saved change on the pull request and in this checkout" : "Desk could not confirm a safe fast-forward",
            look: "check the original route_around",
            keepWorking: "preserve the staged files and do not repeat the write",
            fix,
          })) + command)
          if (publishSaved && input["recover-publication"] !== undefined) throw held("Choose either --publish-saved or --recover-publication.")
          if (top.status !== 0 || save?.checkout?.top !== top.stdout.trim())
            throw held("Check the original checkout and publication ID: Desk has no matching pending publication here.")
          if (save.kind === "linked") {
            let text
            let dispatched = false
            try {
              text = recoverWorktreePublication({ root, env, save, spawnGit, publishSaved, pending: Boolean(ready), onDispatch: () => { dispatched = true } })
            } catch (error) {
              // The verified Git object id would look like a secret to the free-text redactor.
              if (dispatched || error.code === "desk_worktree_already_remote") throw held(dispatched
                ? "Do not repeat the push or create another pull request. Check the result without pushing"
                : error.message,
                ` ${redactCredentialLikeText(publicationRecovery(root))} --recover-publication ${save.head}`)
              throw held(error.message)
            }
            return { result: "reconciled", text }
          }
          const reason = recoverCardPublication({ save, spawnGit })
          if (reason) throw held(reason)
          clearCheckout({ root, env, save })
          return { result: "reconciled", text: `sync-push.js: reconciled the feature checkout with published commit ${save.head}. Nothing was pushed. Continue with the next update.` }
        }
        const before = readSyncStatus({ root, env })
        // Every launch by Desk passes a debounce. Without one, somebody asked, perhaps after repairing what the hook checks, so a refused push is tried again.
        const ran = await runWorker({ root, env, debounceMs: input["debounce-ms"] ?? DEFAULT_DEBOUNCE_MS, ...(input["debounce-ms"] === undefined ? { retryRefused: true } : {}), ...(input.branch === undefined ? {} : { branch: input.branch }) })
        const after = readSyncStatus({ root, env })
        // Workers run at once and share the record: a sibling may have moved the checkout up since one of them saw it behind, so Git decides.
        const behind = ran?.result === "behind" || (ran?.result === "ok" && after?.checkout?.state === "behind")
        const stillBehind = behind && (after?.checkout?.reason === "index_unverified" || uncheckedAt(after?.checkout, readUpstreamRefs(root)) || !holdsUpstream({ root, spawnGit }))
        const outcome = behind && !stillBehind ? { result: "ok" } : ran
        if (stillBehind) {
          const reason = outcome.reason ?? after?.checkout?.reason
          const files = heldBackFiles(after?.checkout)
          throw new Error(deskFailure({
            code: "sync_push_checkout_behind",
            thing: outcome.published ? "sync-push.js: Crew saves published, but the checkout is still behind" : "sync-push.js: checkout is still behind",
            probably: reason === "upstream_changed" ? "the cards were published, then someone changed the same files upstream"
              : reason === "index_unverified" ? "Git may not have finished installing the checkout index"
              : reason === "local_changes" ? `Desk left ${files ? `uncommitted changes to ${files}` : "local changes"} in place instead of updating the checkout`
              : reason === "git_timed_out" ? after?.checkout?.detail ?? "a Git command did not answer in time"
              : "the checkout changed during sync",
            look: "compare the local files with the published versions using git diff HEAD '@{upstream}'",
            keepWorking: "use the published files for current results and preserve local changes",
            fix: reason === "index_unverified" ? INDEX_RECOVERY
              : reason === "git_timed_out" ? "call desk_doctor, follow what it says about Git, then run this again"
              : "review the differences before updating this checkout",
          }) + newOldCopies(before, after))
        }
        if (outcome?.result !== undefined && !["ok", "skipped", "test_isolation_refused", "handed_off", "blocked"].includes(outcome.result)) {
          throw new Error(redactCredentialLikeText(deskFailure({
            code: "sync_push_unexpected_result",
            thing: "sync-push.js: the sync worker ended in a state it does not know",
            probably: `the worker reported "${outcome.result}"`,
            look: "call desk_status for the blocked reason and the unpushed count",
            keepWorking: "local commits are preserved and nothing was forced, so keep working in the workspace",
            fix: `run ${publicationRecovery(root)}`,
          })))
        }
        if (outcome?.result === "blocked") {
          if (outcome.reason === "publication_unverified" && outcome.detail) throw new Error(deskFailure({
            code: "sync_push_publication_blocked", thing: "sync-push.js: Crew checkout is still behind",
            ...crewSyncAdvice(outcome.detail, outcome.recover),
          }))
          const status = readSyncStatus({ root, env })
          const partial = status?.partial_delivery === true
          const blocking = blockedPathsOf(status)
          const unpushed = outcome.unpushed ?? null
          const error = text(status?.error)
          const detail = text(status?.error_detail) ?? (error === null ? blockedWords(outcome.reason) : stripEmbeddedRecovery(error))
          const needsBlockingClause = blocking.length > 0 && !blocking.every((entry) => detail.includes(entry.path))
          const blockingClause = needsBlockingClause ? ` Blocking: ${formatBlockingSummary(blocking, { includeReason: true })}` : ""
          const countClause = typeof unpushed === "number" ? ` (${unpushed} local commit(s) remain unpushed)` : ""
          const deliveredWhat = (status?.last_delivered_paths_count ?? 0) > 0 ? `${status.last_delivered_paths_count} admissible path(s)` : "admissible changes"
          const alsoHeldBack = alsoHeldBackWords(status?.checkout)
          const probably = partial
            ? `partially delivered ${deliveredWhat}, but withheld work remains blocked${countClause}:${blockingClause} ${detail}`.trim()
            : `${detail}${countClause}${blockingClause}`.trim()
          const tasks = owningTasksOf(blocking)
          const fixTarget = tasks.length > 0 && blocking.every((entry) => entry.task) ? `the blocking path(s) in ${tasks.join(", ")}` : blocking.length > 0 ? "the blocking path(s)" : "the reported cause"
          const conflicts = outcome.reason === "conflict" && blocking.length > 0
          const message = redactCredentialLikeText(deskFailure({
            code: "sync_push_publication_blocked",
            thing: partial ? "sync-push.js: workspace publication partially delivered, remaining work blocked" : "sync-push.js: workspace publication blocked",
            probably,
            look: conflicts ? `compare the saved version with the remote's using git diff HEAD '@{upstream}' -- ${blocking.map((entry) => shellQuote(`:(top,literal)${entry.path}`)).join(" ")}`
              : "call desk_status for the blocked reason, blocking paths, owning tasks and unpushed count",
            keepWorking: "local commits are preserved and nothing was forced, so keep working in the workspace",
            fix: outcome.reason === "hook_refused" ? hookRefusedFix(root) : `resolve ${fixTarget}, then run ${publicationRecovery(root)}`,
          }) + (alsoHeldBack && ` ${alsoHeldBack}`) + newOldCopies(before, status))
          // These two verified Git IDs would otherwise be redacted as long tokens.
          throw new Error(message + (outcome.recover ? ` To keep unpublished saves separately and switch to the fetched files without pushing, add --recover-crew ${outcome.recover}.` : ""))
        }
        if (outcome?.result === "skipped") {
          const why = outcome.reason === "upstream_gone"
            ? "upstream branch disappeared or the checkout changed. Return to the original branch and upstream, then retry sync for any remaining commits."
            : `${describeSkipped(root, outcome.reason)}; nothing was pushed.`
          return { result: "skipped", reason: outcome.reason ?? null, text: redactCredentialLikeText(`sync-push.js: skipped: ${why}`) }
        }
        if (outcome?.result === "test_isolation_refused") return { result: "test_isolation_refused", text: `sync-push.js: skipped: test isolation guard refused the real state folder (${DESK_TEST_REAL_STATE}); nothing was pushed.` }
        if (outcome?.result === "handed_off") {
          const to = text(outcome.to)
          return {
            result: "handed_off",
            ...(to === null ? {} : { to }),
            text: redactCredentialLikeText(`sync-push.js: handed off: started newer Desk${to === null ? "" : ` ${to}`} push worker for ${root}; exiting this older worker.`),
          }
        }
        return { result: "ok", text: redactCredentialLikeText(describeOk(before, after)) }
      },
    }),
  })
  return runCli(cli, argv, { stdin: process.stdin, stdout: io.stdout, stderr: io.stderr }, { env })
}

// ---------------------------------------------------------------------------
// SessionEnd/sessionEnd's own safety net (`hooks/lib/sync-end.cjs`, run by `hooks/session-end.cjs`).
// ---------------------------------------------------------------------------

/**
 * The one check `sync-end.cjs` runs at genuine session end (spec.md's
 * "offline rule": a push failure never re-raises on every turn — only once,
 * at genuine session end, if the desk still has unpushed commits then).
 * Purely local: `hasRemoteConfigured` plus a `git rev-list` against the
 * already-known upstream, never a network call and never a push attempt of
 * its own — the background worker alone owns pushing, and a hook that
 * reached for the real filer here would risk the exact hang `runtime/host-
 * enforcement-registration.js`'s own header warns about (a slow `gh` call
 * eating a hook's whole timeout budget).
 *
 * Never files (plan.md Part 3 Task 2 — "emits the plain diagnostic, never
 * files"): a session ending before its own scheduled push finished isn't
 * itself evidence of a defect — the detached worker may simply still be
 * running, independent of this process's exit — so this only records the
 * fact for `desk_status`'s `syncStatus` to surface next time (never
 * clobbering a more specific reason the worker itself already recorded) and
 * returns an honest, unfiled `Desk problem:` block for a filer its callers
 * can't afford to reach synchronously. Never throws.
 */
export function finalUnpushedCheck({ root, env, spawnGit = spawnSync }) {
  if (!hasRemoteConfigured(root, spawnGit)) return { state: "clean" }
  return checkSessionEnd({ root, env, spawnGit }, readSyncStatus({ root, env }))
}

function checkSessionEnd({ root, env, spawnGit }, existing, rechecked = false) {
  if (existing?.worktree_pr && isLinkedCheckout(root) &&
      run(spawnGit, root, ["rev-parse", "--verify", "HEAD"]).stdout.trim() === existing.worktree_pr.head) return { state: "clean" }
  const queue = crewQueue(root, env, spawnGit, existing)
  const unverified = queue?.reason === "publication_unverified"
  const count = unverified ? null : queue === "published" || queue === "settled" ? 0
    : queue?.waiting ?? queue?.pending?.length ?? localPendingCount(root, env, spawnGit)
  const unknown = count === null
  if (count === 0 || (unknown && !unverified && upstreamAbsent(root, spawnGit))) return { state: "clean" }

  const reason = unverified ? queue.reason : existing?.blocked && typeof existing.reason === "string" ? existing.reason
    : unknown ? "pending_unreadable" : "unpushed_at_session_end"
  // A fetch can invalidate a definite count, but its freshness markers alone cannot make an unreadable count known.
  const snapshot = status => unknown ? { ...status, fetchedAt: undefined, ffReady: undefined } : status
  // A delivery may have cleared the block while Git was counting. Never put the earlier snapshot back.
  const counted = blockedCount(count, queue)
  const after = updateSyncStatus(root, env, current => {
    if (!isDeepStrictEqual(snapshot(current), snapshot(existing ?? {}))) return {}
    if (current.blocked) return queue || unknown ? counted : {}
    return { blocked: true, reason, paths: current.paths ?? [], ...counted, ...blockedRef(root), at: new Date().toISOString() }
  })
  // The receipt can predate a new save. Check the current tips, then recount once against the new delivery record.
  if (!rechecked && after?.blocked === false && after.unpushed === 0) {
    const refs = readUpstreamRefs(root, { forDelivery: true })
    if (refs !== null && refs.head === refs.target) return { state: "clean" }
    return checkSessionEnd({ root, env, spawnGit }, after, true)
  }

  const diagnostic = formatDeskProblem({
    mechanism: "desk-sync",
    symptom: unknown ? "push status unknown at session end" : "commits still unpushed at session end",
    broke: unverified ? `Desk could not verify the Crew publication: ${queue.detail}`
      : unknown ? blockedWords("pending_unreadable") : `${count} local commit(s) not on the remote with no successful push recorded (${reason})`,
    means: unknown ? "Preserve local saves until you can verify which changes reached the remote" : "this desk's latest work is committed locally but has not reached the remote; another session or machine won't see it yet",
    fix: "not auto-repaired here — the background push worker retries on the next Desk write and at the next session start",
    file: "not filed: session end is a safety net, not itself evidence of a defect",
    tell: "Run desk_status and check its sync section before assuming this work is shared elsewhere.",
  })
  return { state: "unpushed", diagnostic }
}

// ---------------------------------------------------------------------------
// What a write tool may say about the push it just scheduled.
// ---------------------------------------------------------------------------

/** `overdueSave` for desk_status, which never blocks on Git. */
export function overdueSaveAsync({ root, env, signal, blocked }) {
  return awaitReads(overdueSave({ root, env, stuck: blocked === "hook_refused" }), (args) => runAsync(root, args, signal, NO_NETWORK))
}

// The reply waits for these reads, so together they get this long. After that the answer is "unknown".
const OVERDUE_READS_MS = 1500

function withOverdueSave(receipt, { root, env = process.env, spawnGit = spawnSync }) {
  try {
    // A linked checkout publishes through its own pull request.
    if (isLinkedCheckout(root)) return receipt
    const until = Date.now() + OVERDUE_READS_MS
    const overdue = runReads(overdueSave({ root, env, stuck: receipt.desk_push_blocked === "hook_refused" }), (args) => {
      // At least 1 ms: Node reads 0 as no limit.
      const timeout = Math.max(1, until - Date.now())
      return spawnGit("git", ["-C", root, ...args], { windowsHide: true, encoding: "utf8", timeout, env: { ...gitEnv(), ...NO_NETWORK }, maxBuffer: 64 * 1024 * 1024 })
    })
    if (overdue === null) return receipt
    return { ...receipt, desk_note: `${receipt.desk_note} ${overdueWords(overdue)}`, desk_oldest_unpublished: overdue }
  } catch {
    return receipt
  }
}

/** A successful push and a current checkout are separate facts. */
export function deskPushReceipt(options) {
  const receipt = withOverdueSave(pushReceipt(options), options)
  if (receipt.desk_push === "not_applicable" || receipt.desk_push_blocked === "no_upstream") return receipt
  const warning = heldBackWarning({ root: options.root, env: options.env ?? process.env })
  if (warning) receipt.desk_note = receipt.desk_note ? `${warning} ${receipt.desk_note}` : warning
  return receipt
}

/** Only a publisher's receipt confirms delivery. A worker can still be committing a log even when there is no remote. */
function pushReceipt({ root, env = process.env, spawnGit = spawnSync, schedulePush: schedule = schedulePush, note, by = "Desk", logs = false, published = false, publishedNote }) {
  if (published) return { desk_push: "published", desk_pushed: true, desk_note: publishedNote }
  const queued = schedule({ root, ...(logs ? { logs: true } : {}), ...(publicationDeferred(env) ? { env } : {}) })
  const deferred = publicationDeferred(env) || queued === "deferred"
  // The retained push failure describes an earlier attempt, not who will commit this log.
  const committer = deferred || queued === "blocked" || queued === "skipped" ? "next_session_start" : "background_worker"
  const saved = { desk_pushed: false, ...(logs ? { committer } : {}) }
  const result = { ...saved, ...deskPushNote({ root, env, spawnGit, note, by, hasPendingLocal: logs, deferred }) }
  if (deferred) return { ...result, desk_push: "deferred" }
  if ("desk_push_blocked" in result && queued !== "pending") return { ...result, desk_push: "blocked" }
  const local = logs ? "Desk wrote the log locally. Its commit is queued." : `${by} committed this locally.`
  try {
    if (!readUpstreamRefs(root) && !(logs && defaultBranchForPublication(root, spawnGit))) {
      const remotes = run(spawnGit, root, ["remote"])
      if (remotes.status === 0 && remotes.stdout.trim() === "")
        return { ...saved, desk_push: "not_applicable", desk_note: `${local} This checkout has no remote.` }
      if (upstreamAbsent(root, spawnGit, remotes))
        return { ...saved, desk_push: "blocked", desk_push_blocked: "no_upstream", desk_note: `${local} This branch has no upstream. Check git branch -vv before reporting a push.` }
    }
  } catch {
    // An unreadable upstream does not establish that there is none.
  }
  if (queued === "blocked" || queued === "skipped")
    return { ...saved, desk_push: "blocked", desk_push_blocked: "push_not_started", desk_note: `${local} Desk did not start a push. Check desk_status for details.` }
  if ("desk_push_blocked" in result) result.desk_note = logs
    ? `${local} Desk scheduled a new push for it. Check desk_status for the problem with the last push${failedWhen(result.desk_push_failed_at)}.`
    : `This save is queued: Desk scheduled a new push. ${result.desk_note}`
  return { ...result, desk_push: "pending" }
}

/**
 * The note a write tool returns after Desk committed for it. `note` (which says Desk is pushing in the background) is
 * replaced when publication was deferred or the last push was blocked. Keep the queue details even when this
 * session will not publish. `{ desk_note, desk_unpushed?,
 * desk_push_blocked? }`. Local reads only; never throws.
 */
export function deskPushNote(options) {
  const result = pushStatusNote(options)
  if (options.deferred || publicationDeferred(options.env ?? process.env)) {
    result.desk_note = options.hasPendingLocal
      ? "Desk wrote the log locally. Publication is deferred: no background commit or push is scheduled. The next Desk session start can commit it. Do not resend it."
      : `${options.by} committed this only on this machine. Publication is deferred: this session scheduled no push. Another session can still sync this checkout.`
  }
  return result
}

// Said of a refusal by this machine's hook: what the hook reads outside the checkout can change without Desk seeing it.
const RETRIES_ON_CHANGE = "Desk tries again by itself when the remote or the waiting saves change, but may not notice another repair"

function pushStatusNote({ root, env = process.env, spawnGit = spawnSync, note, by = "Desk", hasPendingLocal = false }) {
  try {
    const state = syncStatusState({ root, env })
    const unrecorded = unrecordedStartFailures.get(root)
    let recorded = state === "present" ? readSyncStatus({ root, env }) : null
    if (state === "unreadable") recorded = { blocked: true, reason: "status_unreadable" }
    else if (unrecorded !== undefined && recorded?.blocked !== true && !(Date.parse(recorded?.last_push_at ?? "") > unrecorded.at)) recorded = { blocked: true, reason: "push_not_started", error: unrecorded.error, at: new Date(unrecorded.at).toISOString() }
    const crew = crewQueue(root, env, spawnGit, recorded)
    if (crew?.reason === "publication_unverified" && !recorded.blocked)
      recorded = { ...recorded, blocked: true, reason: crew.reason, error: crew.detail, at: undefined }
    const when = failedWhen(recorded?.at)
    const failedAt = when === "" ? {} : { desk_push_failed_at: recorded.at }
    const count = crew?.waiting ?? crew?.pending?.length
    if (count) {
      const why = recorded.blocked ? ` The last push stopped${when} because ${blockedWords(recorded.reason, Array.isArray(recorded.paths) ? recorded.paths : [], blockingEntriesFor(recorded))}.` : ""
      return {
        desk_note: `${by} saved this only on this machine. ${count} Crew ${count === 1 ? "save is" : "saves are"} waiting for publication.${why} ${recorded.blocked && recorded.reason === "hook_refused" ? `To recover, ${hookRefusedFix(root)}.` : `${recorded.hook_refusal ? RETRIES_ON_CHANGE : "Desk retries on the next write or session sync"}. To retry now, run ${publicationRecovery(root)}.`}`,
        desk_unpushed: count,
        ...(recorded.blocked ? { desk_push_blocked: recorded.reason, ...failedAt } : {}),
        ...(recorded.reason === "publication_blocked" ? { desk_publication: recorded.publication } : {}),
      }
    }
    if (recorded?.blocked !== true) {
      if (unrecorded !== undefined) unrecordedStartFailures.delete(root)
      return { desk_note: note }
    }
    const pending = localPending(root, env, spawnGit)
    const countLocal = pending?.length ?? null
    // A desk with no push target has nothing to be blocked on; an unreadable list is not an empty one.
    if (countLocal === null && upstreamAbsent(root, spawnGit)) return { desk_note: note }
    const left = recorded.reason === "publication_unverified" || crew?.reason === "publication_unverified" ? null : countLocal
    // A stale record with nothing actually left local says nothing: the next push clears it.
    if (left === 0 && !hasPendingLocal) {
      unrecordedStartFailures.delete(root)
      return { desk_note: note }
    }
    if (left !== null && blockDelivered({ root, spawnGit, recorded, pending })) return { desk_note: note }
    const blocking = blockingEntriesFor(recorded)
    const why = recorded.reason === "publication_unverified" && recorded.error ? recorded.error
      : blockedWords(recorded.reason, Array.isArray(recorded.paths) ? recorded.paths : [], blocking)
    const publication = recorded.reason === "publication_blocked"
    const hook = recorded.reason === "hook_refused"
    const partial = recorded.partial_delivery === true
    const unreadableStatus = recorded.reason === "status_unreadable"
    const detail = `${recorded.error ?? why}${when === "" ? "" : ` (last tried${when})`}`
    const waitingMaybe = (uncounted) => left === null ? uncounted : left === 0 ? "local Desk changes are waiting on this machine" : `up to ${left} local Desk commit(s) may still be only on this machine`
    const desk_note = deskFailure({
      code: "desk_push_blocked",
      thing: "push",
      probably: publication
        ? partial
          ? `${by} committed this locally; admissible changes were partially delivered, while withheld work has not merged into the shared upstream: ${detail}`
          : `${by} committed this locally, but it has not merged into the shared upstream: ${detail}`
        : recorded.reason === "pending_unreadable"
          ? `${by} committed this, but could not confirm it reached the remote: Git could not list the commits waiting for the push${text(recorded.error) !== null ? ` (${recorded.error})` : ""}, so ${waitingMaybe("the commits waiting could not be counted")}`
        : unreadableStatus
          ? `${by} committed this, but could not confirm it reached the remote: its push status record could not be read, so ${waitingMaybe("the commits waiting could not be counted either")}`
        : left === null
          ? `${by} committed this, but it may not be on the remote yet: the last push failed${when} because ${why}, and Desk could not count the local commits waiting, so treat this as only on this machine`
        : left === 0
          ? `${by} saved this locally, but it is not on the remote yet: the last push failed${when} because ${why}, so local Desk changes are only on this machine`
          : partial
            ? `${by} committed this; admissible changes were partially delivered, while ${left} local Desk commit(s) remain withheld on this machine because the last push stopped${when}: ${why}`
            : `${by} committed this, but it is not on the remote yet: the last push failed${when} because ${why}, so ${left} local Desk commit(s) are only on this machine`,
      look: "call desk_status and read its sync section",
      keepWorking: `${hook || recorded.hook_refusal ? RETRIES_ON_CHANGE : "Desk retries with every write and at session start"}, so keep working; until desk_status shows sync not blocked, say this is saved locally, not pushed${hook ? "" : ", and run no git for it"}`,
      ...(publication ? {} : { fix: hook ? hookRefusedFix(root) : `run ${publicationRecovery(root)} to retry the push without forcing anything` }),
    })
    const alsoHeldBack = alsoHeldBackWords(stillHeldBackNow(root, recorded.checkout))
    return {
      desk_note: `${desk_note}${alsoHeldBack && ` ${alsoHeldBack}`}`,
      ...(left === null || unreadableStatus || left === 0 ? {} : { desk_unpushed: left }),
      desk_push_blocked: recorded.reason ?? null,
      ...failedAt,
      ...(partial ? { desk_partial_delivery: true } : {}),
      ...(blocking.length > 0 ? { desk_blocking: blocking } : {}),
      ...(publication ? { desk_publication: recorded.publication ?? null } : {}),
    }
  } catch {
    return { desk_note: note }
  }
}

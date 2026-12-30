// The commit for the cheap append path: a task's `log.md` entry is in the file when `task_update` returns, and the detached
// push worker (`runtime/sync-worker.js`) commits it, so the entry never depends on the server living through a quiet moment.
//
// A waiting log is a task's `log.md` that holds an entry Desk wrote (`runtime/log-entries.js` records each one) and HEAD lacks. The worker
// waits until no waiting log has changed for `quietMs`, and never more than `maxWaitMs`, then commits the waiting entries of every log in
// one commit and pushes once, so rapid appends become one commit and one push. Session start commits any a server left
// behind (`runtime/session-sync.js`). A commit Git refuses leaves the entries written and waiting for the next worker or start.
//
// The commit is HEAD's log plus those entries, never the file: text or edits anyone else has in a log stay in the file, and what they
// staged stays staged, until they commit it (#3644). Each entry goes with its place, the file beside the log that says which chat wrote it. A checkout on another branch publishes to the default branch: there the commit is that
// branch's newest log plus those entries, whatever the file here holds, and the file is brought up to date afterwards.

import { spawnSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { existsSync, lstatSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync } from "node:fs"
import * as path from "node:path"
import { ensurePlace, placeOnDisk } from "../desk/record-place.js"
import { operationAnswer } from "../util/cas-commit.js"
import { COMMIT_RETRY_TIMEOUT_MS, commitBranchRefusal, commitIndexPaths, indexEntries, setIndexEntries } from "../util/git-stage.js"
import { defaultBranchForPublication, publishCardCommit } from "../util/main-publish.js"
import { takeInLog, textMadeFrom } from "../util/newer-text.js"
import { recordToolCommit } from "../util/tool-commits.js"
import { archivedFrom, archiveRef, checkoutOf, compareLog, entriesAt, logGit, logHoldReceipts, logText, markLogPlaceWritten, readLogRecords, readWaitingLogs, recordsOf, relinkedLog, writeLogBlob } from "./log-entries.js"

const APPEND_QUIET_MS = 5000
const APPEND_MAX_WAIT_MS = 30_000
// How often a commit is built again because another writer committed the same log first, or a call was cut off.
const COMMIT_AGAIN = 3

const isWaiting = (log) => log.missing.length > 0 || log.places.length > 0

// The index entries of the places that go with a log's entries, or null when one is ignored or not as Desk wrote it: then the log waits, and `hold` says so.
function placeEntries(git, top, log, hold) {
  const file = path.join(top, log.path)
  const blocked = log.places.filter(({ place, ignored, record }) => {
    if (ignored || !ensurePlace(file, place)) return true
    markLogPlaceWritten(record)
    return false
  })
  if (blocked.length > 0) {
    const ids = (items) => items.map(({ id }) => id)
    hold(log, "place", undefined, { placeIds: ids(blocked), unwrittenIds: ids(blocked.filter(({ place }) => placeOnDisk(file, place) === "missing")) })
    return null
  }
  const entries = log.places.map(({ path: file, place }) => {
    const sha = git(["hash-object", "-w", "--path", file, "--stdin"], place.text)?.trim()
    return sha ? { mode: "100644", sha, stage: "0", path: file } : null
  })
  return entries.includes(null) ? null : entries
}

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

/** The task logs, relative to the checkout's top and with `/`, that hold an entry of Desk's HEAD lacks, or only an entry's place. When Git cannot say, every log with a recorded entry. `entriesOnly` leaves out a log that waits only for a place. */
export function waitingLogs(root, spawnGit = spawnSync, { entriesOnly = false } = {}) {
  const checkout = checkoutNow(root)
  const records = checkout === null ? [] : readLogRecords(checkout)
  if (records.length === 0) return []
  const head = headOf(checkout.top, spawnGit)
  const logs = head === null ? null : readWaitingLogs(checkout, head, spawnGit)
  return logs === null ? [...new Set(records.map((record) => record.path))] : logs.filter(entriesOnly ? (log) => log.missing.length > 0 : isWaiting).map((log) => log.path)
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
function planLog(git, log, indexed, hold) {
  if (log.entry !== null && !plainFile(log.entry.mode)) {
    hold(log, "head_type")
    return null
  }
  const mode = log.entry?.mode ?? "100644"
  const sha = writeLogBlob(git, log.path, log.entry, log.base, log.missing)
  if (sha === null) return null
  const wanted = { mode, sha, stage: "0", path: log.path }
  // HEAD's log is not in the index when somebody staged its removal, which stays theirs.
  if (indexed === undefined) return log.entry === null || log.before !== null ? { wanted, staged: wanted } : { wanted }
  if (indexed.stage !== "0" || !plainFile(indexed.mode)) {
    hold(log, indexed.stage !== "0" ? "unmerged" : "index_type")
    return null
  }
  if ([log.entry?.sha, sha].includes(indexed.sha)) return { wanted, staged: { ...wanted, mode: indexed.mode } }
  // A log somebody is renaming waits for their commit, or the new place would first hold Desk's entry alone.
  if (log.entry === null && git(["diff-index", "--cached", "-z", "--find-renames", "--diff-filter=R", "--name-only", "HEAD"])?.split("\0").includes(Buffer.from(log.path, "utf8").toString("latin1"))) {
    hold(log, "staged")
    return null
  }
  // Somebody staged another version. It keeps their text and gains Desk's entries, or committing it would take the entries out again.
  const theirs = git(["cat-file", "--filters", `--path=${log.path}`, indexed.sha])
  if (theirs === null) return null
  // A commit that failed earlier left Desk's own entries staged, and nobody else's text.
  if (compareLog(log.base, theirs, log.missing).rest === log.base.replaceAll("\r\n", "\n")) return { wanted, staged: { ...wanted, mode: indexed.mode } }
  const { missing } = compareLog(theirs, log.disk, log.missing)
  const merged = missing.length === 0 ? indexed.sha : writeLogBlob(git, log.path, indexed, theirs, missing)
  return merged === null ? null : { wanted, staged: { ...indexed, sha: merged } }
}

// The entry that puts a log's waiting texts on top of the default branch's version in `commit`, or `undefined` when it must wait. A log that branch
// doesn't have goes out whole, as this branch has committed it.
function publishedLog(git, log, commit) {
  const there = entriesAt(git, commit, [log.path, ...(log.before === null ? [] : [log.before])])
  let from = there?.get(log.path) ?? there?.get(log.before) ?? log.inHead
  let base = there === null || (from !== null && !plainFile(from.mode)) ? null : logText(git, log.path, from)
  if (base !== null && log.before !== null && !there.has(log.path)) ({ from, base } = relinkedLog(git, log, from, base))
  if (base === null) return undefined
  // Another worker may have published some of them since they were listed.
  const { missing } = compareLog(base, log.disk, log.missing)
  const sha = missing.length === 0 ? from.sha : writeLogBlob(git, log.path, from, base, missing)
  return sha === null ? undefined : { mode: from?.mode ?? "100644", sha }
}

// The text the file here was made from, for an archived log no commit has there yet: the one at its old place, with the links the archive updated.
// That is what this branch shared with the default branch as the archive began: what it committed itself since is still to be published.
function committedBefore(git, log, { top, commit, spawnGit }) {
  if (log.before === null) return undefined
  const began = git(["rev-parse", "--verify", "-q", archiveRef(path.posix.dirname(log.before), "base")])?.trim(), head = began || "HEAD"
  const at = (from, file) => entriesAt(git, from, [file])?.get(file) ?? null
  const shared = at(textMadeFrom({ top, file: log.before, onto: commit, head, spawnGit }), log.before), entry = shared ?? at(head, log.before)
  const published = String(logText(git, log.path, at(commit, log.path)))
  // What Git can't read or store is left out.
  const texts = [logText(git, log.path, entry)].filter(Boolean).map((text) => relinkedLog(git, log, entry, text).base).filter(Boolean)
  return texts.flatMap((text) => text.split(/^(?=## \d{4}-\d\d-\d\d)/mu))
    // Without the commit the archive began at, what they share can be newer. An entry that isn't here then counts as never taken in, not as removed here.
    .filter((part) => began || log.disk.includes(part.split(/\r?\n/u, 1)[0]))
    // A log the default branch didn't have went out as this branch had committed it. An entry that isn't there was never published, not removed there.
    .filter((part) => shared || published.includes(part.trim())).join("")
}

// A log in conflict waits, and so does a new one somebody has staged, for example by renaming its folder: published alone, the entries would be all the new place holds.
function waitReason(git, log, indexed) {
  if (indexed === undefined) return null
  if (indexed.stage !== "0") return "unmerged"
  if (!plainFile(indexed.mode)) return "index_type"
  if (log.entry !== null || log.inHead !== null) return null
  const text = logText(git, log.path, indexed)
  if (text === null) return "unread"
  return compareLog("", text, log.missing).rest !== "" ? "staged" : null
}

// Publishes the waiting entries to `target`, the default branch, and then brings the files here up to date. `sent` names the logs that went out.
function publishLogs({ top, dir }, logs, message, target, spawnGit, hold) {
  const git = logGit(top, spawnGit)
  const sent = new Set()
  const staged = []
  const published = publishCardCommit({
    root: top, relPaths: logs.flatMap((log) => [log.path, ...log.saved.map((entry) => entry.path)]), message, defaultBranch: target, spawnGit,
    logs: {
      build(commit) {
        const there = entriesAt(git, commit, logs.flatMap((log) => [log.path, ...log.saved.map((entry) => entry.path)]))
        if (there === null) return null
        for (const log of logs) {
          const entry = publishedLog(git, log, commit)
          const remote = there.get(log.path)
          if (entry === undefined && remote && !plainFile(remote.mode)) hold(log, remote.mode === "120000" ? "link" : "remote_type", target)
          sent[entry === undefined ? "delete" : "add"](log.path)
          if (entry === undefined) continue
          there.set(log.path, entry)
          for (const { path: file, mode, sha } of log.saved) there.set(file, { mode, sha })
        }
        return there
      },
      takeIn(commit) {
        // In the index as they are in `commit`, or Git would refuse to move the checkout there over an untracked file.
        const going = logs.filter((log) => sent.has(log.path)), places = going.flatMap((log) => log.saved)
        if (places.length > 0) setIndexEntries(top, places, spawnGit)
        staged.push(...places.map(({ path: file, sha }) => ({ path: file, sha, was: { mode: "0", sha: "0".repeat(sha.length) } })))
        for (const log of going) staged.push(takeInLog({ top, gitDir: dir, file: log.path, onto: commit, before: committedBefore(git, log, { top, commit, spawnGit }), spawnGit }))
      },
    },
  })
  // A checkout that could not follow keeps its own version staged, unless somebody has staged another meanwhile.
  const still = staged.filter(Boolean)
  const [now, held] = still.length === 0 ? [[], new Map()] : [indexEntries(top, still.map((entry) => entry.path), spawnGit), entriesAt(git, "HEAD", still.map((entry) => entry.path))]
  const back = still.filter(({ path: file, sha }) => held?.get(file)?.sha !== sha && now?.find((entry) => entry.path === file)?.sha === sha)
  if (back.length > 0) setIndexEntries(top, back.map(({ path: file, was }) => ({ ...was, path: file })), spawnGit)
  return { ...published, sent }
}

/** Commits the waiting entries of every log in `root`'s checkout in one commit. Returns "committed", "empty", "stage_failed" or "commit_failed". `budgetMs` is how long the commit itself may take, `only` a log, relative to `root`, that leaves every other one waiting, and `onRefused` is told why a commit failed when that is known, and whether the entries may have been sent to the default branch and may still land. Never throws. */
export function commitWaitingLogs(root, spawnGit = spawnSync, { budgetMs = COMMIT_RETRY_TIMEOUT_MS, only, onRefused = () => {}, report } = {}) {
  try {
    const checkout = checkoutOf(root)
    if (checkout === null || readLogRecords(checkout).length === 0) return "empty"
    const { top } = checkout
    const chosen = only === undefined ? null : recordsOf(checkout, root, only)
    const hold = (log, cause, target, held) => {
      if (!report || cause === "unread") return
      let receipts
      try {
        receipts = logHoldReceipts(checkout, log)
      } catch {
        // The block is real even if its writer cannot be verified. Omit copy numbers and continue the other logs.
        receipts = { ids: log.records.map(record => path.basename(record.file)), refreshFailed: true }
      }
      if (receipts.ids.length || held) report.held.set(log.path, { gitPath: log.path, cause, target, ...held, ...receipts })
    }
    for (let again = 0; ; again += 1) {
      const head = headOf(top, spawnGit)
      const waiting = head === null ? null : readWaitingLogs(checkout, head, spawnGit)?.filter((log) => isWaiting(log) && (chosen === null || log.records.some((record) => chosen.has(record.file))))
      if (!waiting) return "commit_failed"
      if (report) {
        report.held.clear()
        report.waiting = new Set(waiting.map(log => log.path))
      }
      if (waiting.length === 0) return "empty"
      const index = indexEntries(top, waiting.map((log) => log.path), spawnGit)
      if (index === null) return "stage_failed"
      const git = logGit(top, spawnGit)
      const target = defaultBranchForPublication(top, spawnGit)
      const indexed = (log) => index.find((entry) => entry.path === log.path)
      let logs, committed
      // A log that cannot be built, such as one in conflict, waits by itself and holds up no other.
      if (target === null) {
        // Checked before anything is staged: during a merge or rebase, a staged entry would go into somebody's own commit or stop them from undoing it.
        const refusal = commitBranchRefusal(top, spawnGit) ?? operationAnswer(spawnGit, top)?.reason
        if (refusal !== undefined) {
          onRefused(refusal)
          for (const log of waiting) if (index.some(entry => entry.path === log.path && entry.stage !== "0")) hold(log, "unmerged")
          return "commit_failed"
        }
        const built = waiting.map((log) => ({ log, plan: planLog(git, log, indexed(log), hold), places: placeEntries(git, top, log, hold) }))
          .filter(({ plan, places }) => plan !== null && places !== null)
        const places = built.flatMap((item) => item.places)
        const wanted = [...built.map(({ plan }) => plan.wanted), ...places]
        if (built.length === 0 || !setIndexEntries(top, [...built.flatMap(({ plan }) => plan.staged ?? []), ...places], spawnGit)) return "stage_failed"
        logs = built.map(({ log }) => log)
        committed = commitIndexPaths(top, wanted.map((entry) => entry.path), wanted, commitMessage(logs.map((log) => log.path)), spawnGit, undefined, { budgetMs, head })
      } else {
        const ready = waiting.filter((log) => {
          const reason = waitReason(git, log, indexed(log))
          if (reason) hold(log, reason, target)
          return !reason
        }).map((log) => ({ ...log, saved: placeEntries(git, top, log, (log, cause, _, held) => hold(log, cause, target, held)) })).filter((log) => log.saved !== null)
        if (ready.length === 0) return "stage_failed"
        committed = publishLogs(checkout, ready, commitMessage(ready.map((log) => log.path)), target, spawnGit, hold)
        logs = committed.ok ? ready.filter((log) => committed.sent.has(log.path)) : ready
        if (committed.ok && logs.length === 0) return "stage_failed"
      }
      const rels = logs.map((log) => log.path)
      const landed = new Set(logs.flatMap((log) => log.records.filter((record) => record.texts.every(log.whole)).map((record) => record.file)))
      const after = headOf(top, spawnGit)
      const left = after === null ? null : readWaitingLogs(checkout, after, spawnGit, landed)
      if (committed.ok) {
        if (report) for (const file of rels) report.waiting.delete(file)
        return "committed"
      }
      // A commit reported as failed or unknown may have landed (a timeout on a slow machine): when HEAD holds every entry, it did.
      if (left !== null && !left.some((log) => rels.includes(log.path) && isWaiting(log))) {
        recordToolCommit(top)
        return "committed"
      }
      // Another writer's commit came first, or a call was cut off and HEAD has just been read without the entries: built again on HEAD as it is now.
      // Not a publication: its commit may still land, or be waiting in a pull request, and a second one would be another.
      if (target !== null || !(committed.overtaken || (committed.readback === "unknown" && left !== null)) || again >= COMMIT_AGAIN) {
        onRefused(committed.stderr, target !== null && committed.readback === "unknown")
        return "commit_failed"
      }
    }
  } catch {
    return "commit_failed"
  }
}

// What a computer leaves in a folder somebody looked at. Nobody wrote it.
const LEFT_BY_SYSTEM = new Set([".DS_Store", "Thumbs.db", "desktop.ini"])
// The first file under `held`, the folder moved aside, that isn't as the last commit and the index have it in `folder`, by its name there; undefined when every one is. Empty folders hold nothing of anyone's.
function firstOwn({ git, folder, held }) {
  const entries = (args) => {
    const { status, stdout } = git(args)
    return status === 0 ? new Map(`${stdout}`.split("\0").filter(Boolean).map((line) => [line.slice(line.indexOf("\t") + 1), line.slice(0, line.indexOf("\t"))])) : new Map()
  }
  const index = entries(["ls-files", "-s", "-z", "--full-name", "--", folder]), head = entries(["ls-tree", "-r", "-z", "HEAD", "--", folder])
  const own = (dir, rel) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name), name = `${rel}/${entry.name}`
      const found = entry.isDirectory() ? own(file, name) : asCommitted(entry, file, name) ? undefined : name
      if (found !== undefined) return found
    }
    return undefined
  }
  const asCommitted = (entry, file, name) => {
    if (LEFT_BY_SYSTEM.has(entry.name) && !head.has(name) && !index.has(name)) return true
    const [mode, , sha] = (head.get(name) ?? "").split(" ")
    if (sha === undefined || index.get(name) !== `${mode} ${sha} 0`) return false
    const link = entry.isSymbolicLink()
    // Windows keeps no executable bit, so only elsewhere can the mode show a change.
    if (process.platform !== "win32" && mode !== (link ? "120000" : (lstatSync(file).mode & 0o100) === 0 ? "100644" : "100755")) return false
    return `${(link ? git(["hash-object", "--stdin"], readlinkSync(file)) : git(["hash-object", "--path", name, "--", file])).stdout}`.trim() === sha
  }
  return own(held, folder)
}

/**
 * Following the default branch writes a file somebody changed there back to `folder`, which the archive had moved. It goes again, unless anything in it
 * isn't exactly as committed. It is moved aside before it is checked, so an edit made meanwhile can't be deleted unseen. Returns the first file that
 * keeps it there, or undefined.
 */
export function clearOldFolder({ top, dir }, folder, spawnGit) {
  const live = path.join(top, folder), held = path.join(dir, `desk-old-folder-${process.pid}-${randomBytes(6).toString("hex")}`)
  const git = (args, input) => spawnGit("git", ["--literal-pathspecs", "-C", top, ...args], { windowsHide: true, encoding: "utf8", timeout: 10_000, maxBuffer: 64 * 1024 * 1024, input })
  try {
    renameSync(live, held)
  } catch {
    // There is no such folder, or something has it open: then the archive says that both folders exist.
    return undefined
  }
  const kept = firstOwn({ git, folder, held })
  if (kept === undefined) rmSync(held, { recursive: true, force: true })
  // Somebody made the folder anew meanwhile: both versions stay in it.
  else renameSync(held, existsSync(live) ? path.join(live, path.basename(held)) : live)
  return kept
}

/**
 * Commits the waiting entries now, for an archive of the task in `taskDir` that can't wait for the worker (#3877). Call it before reading anything
 * the archive relies on: it can bring newer files in. A checkout on another branch publishes the entries to the default branch, which leaves its own
 * HEAD without them, so the log and its places are then committed here too: the versions the default branch holds, and only when the files are exactly those. Anything
 * else in the log stays uncommitted, for the archive to refuse. `moved` says an earlier archive already moved the folder. Throws when this task's own entries still wait, for example with the remote offline.
 */
export function commitWaitingLogsForArchive(root, taskDir, spawnGit = spawnSync, { moved = false } = {}) {
  const checkout = checkoutNow(root)
  if (!checkout) return
  const { top } = checkout
  const file = [...path.relative(realpathSync.native(top), realpathSync.native(taskDir)).split(path.sep), "log.md"].join("/")
  const target = defaultBranchForPublication(root, spawnGit)
  const old = moved ? archivedFrom(top, file)?.slice(0, -"/log.md".length) : undefined
  const place = moved ? "the folder stays where the archive moved it" : "nothing was moved"
  let reason = "Git gave no reason"
  let unconfirmed = false
  const outcome = commitWaitingLogs(root, spawnGit, { onRefused: (why, maybeLanding) => { reason = why.trim(); unconfirmed = maybeLanding === true } })
  if (old !== undefined) clearOldFolder(checkout, old, spawnGit)
  if (outcome === "commit_failed" && waitingLogs(root, spawnGit).includes(file)) {
    const refusal = unconfirmed
      ? `task_archive: Check whether Desk's own entry in ${JSON.stringify(file)} has reached ${target} before you archive again: Desk tried to publish it and couldn't confirm the result. If it was never sent, fix the cause below first; if it's in a pull request, wait for that to merge. The entry is safe in the file, and ${place}. ${reason}`
      : `task_archive: Fix what stopped this commit, then run it again: Desk couldn't commit its own waiting entry in ${JSON.stringify(file)}. The entry is safe in the file, and ${place}. ${reason}`
    throw Object.assign(new Error(refusal), { code: "task_archive_own_log_still_waiting" })
  }
  if (target === null) return
  const git = logGit(top, spawnGit)
  const head = headOf(top, spawnGit)
  const from = `refs/remotes/origin/${target}`
  // The places that went out with the entries would otherwise stay behind as untracked files, which an archive refuses.
  const places = (git(["ls-tree", "-z", "--name-only", from, "--", `${path.posix.dirname(file)}/`]) ?? "").split("\0")
    .map((name) => Buffer.from(name, "latin1").toString("utf8")).filter((name) => path.posix.basename(name).startsWith(".desk-place-log-"))
  const files = [file, ...places]
  const there = entriesAt(git, from, files)
  const here = entriesAt(git, `${head}`, files)
  const asPublished = (name) => git(["hash-object", "--path", name, "--", name])?.trim() === there.get(name).sha
  if (!there?.has(file) || here === null || !asPublished(file)) return
  const behind = files.filter((name) => there.has(name) && here.get(name)?.sha !== there.get(name).sha && existsSync(path.join(top, name)) && asPublished(name))
  if (behind.length === 0) return
  const staged = indexEntries(top, behind, spawnGit)
  // The archive that moved the folder staged each file at its new place as it was at the old one.
  const before = entriesAt(git, head, [archivedFrom(top, file)].filter(Boolean))?.values().next().value?.sha
  if (staged === null || staged.some((entry) => ![here.get(entry.path)?.sha, there.get(entry.path).sha, before].includes(entry.sha))) return
  const entries = behind.map((name) => ({ ...there.get(name), stage: "0", path: name }))
  if (setIndexEntries(top, entries, spawnGit)) commitIndexPaths(top, behind, entries, commitMessage([file]), spawnGit, undefined, { budgetMs: COMMIT_RETRY_TIMEOUT_MS, head })
}

// Delivering the desk's local commits to its remote without touching the shared checkout (#396).
//
// A desk is often one checkout shared by several sessions, so its working tree holds other sessions' uncommitted and
// untracked files. The push worker used to make room for its own push by rebasing that checkout (`git pull --rebase
// --autostash`), and anything in the way stopped every later push: an untracked file matching an incoming tracked one,
// or a conflict on a task card while other files were dirty. Desk's commits then piled up locally while every tool reply
// still said they were being pushed.
//
// Delivery now never depends on the shared checkout's working tree:
// 1. Fetch the upstream branch. When it already contains everything local, there is nothing to push.
// 2. When the local branch is a fast-forward of the upstream, push it as it is.
// 3. Otherwise replay the local commits onto the upstream in a private, temporary worktree under Desk's state folder,
//    resolving conflicts on Desk's own text files (task cards keep both sides' lines and the newer frontmatter; logs
//    keep both sides' lines), and push the result. A commit with a conflict Desk cannot resolve is left out and named;
//    every other commit still lands. Direct pushes take the oldest saves first, merging each complete prefix with the
//    remote so a writer still on the local history shares a merge base with it. A lost push race starts again at fetch.
// 4. Move the shared checkout to what was pushed only the way `git checkout` would: files that differ are updated, and
//    a file another session has changed, or an untracked file in the way, stops the move instead of being overwritten.
//    Files that already match the incoming bytes can follow without being rewritten. Keep any displaced index first.
//
// Never `--force`, never a stash, never a rebase in the shared checkout. Every Git call runs with
// `GIT_TERMINAL_PROMPT=0` and a timeout. `spawnGit` (over `spawnSync`) is a test seam.

import { spawn, spawnSync } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { chmodSync, closeSync, constants, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import { isDeepStrictEqual } from "node:util"

import { loadGrayMatter } from "../desk/organization.js"
import { nextStepText } from "../desk/card-text.js"
import { mergeStepTables } from "../desk/steps.js"
import { isCrewWorkspace } from "../desk/crew-roster.js"
import { isLinkedCheckout } from "../util/paths.js"
import { GIT_SIGN_IN_TEXT, GIT_UNREACHABLE_TEXT } from "../util/git-sign-in.js"
import { redactCredentialLikeText, redactTitle } from "../util/redact.js"
import { operationAnswer } from "../util/cas-commit.js"
import { removeWithRetry } from "../util/remove-retry.js"
import { clearDeadLock, copyIndex, deskLock, lockIndex, moveText, readMove, recordUnfinished, unfinishedFile, writeMove, writtenBy } from "../util/index-lock.js"
import { renameWithRetry } from "../util/rename-retry.js"
import { shellQuotePath } from "../util/shell-quote.js"
import { appendProgressNote, replaceNextStep } from "../tools/task-body.js"
import { setTaskArchiveLinks, setTaskState } from "../tools/track-row.js"
import { archiveReaders, readersTold, UNREADABLE_CARD } from "../tools/task-archive-due.js"

import { processIsAlive } from "../readiness/leftovers.js"
import { ensureBootDependencies } from "./boot-dependencies.js"
import { preserveCrewDrafts, sameCrewBytes } from "./crew-drafts.js"
import { interruptedCrewCards } from "../util/card-save.js"
import { lastStartRootKey, resolveDeskStateDir } from "./last-start.js"
import { fastGitAnswer, readUpstreamRefs } from "./fast-refs.js"
import { replayDiagnostic, scrubGitFailureDetail } from "./argv-safe-reason.js"
import { remoteIdentityEnv } from "./remote-identity.js"
import { confirmedUnpublishedError, fetchUpstream, publicationPolicy, publicationRecovery, publishedChangesMatch, publishPullRequest } from "./pr-publication.js"
import { abandonedComment, bindCrewReplay, clearPendingIsolation, closeSaved, pinCrewReplay, publishedCrewBatch, readPendingIsolations, recordPendingIsolation, retireCrewReplays, savesFor } from "./unmerged-saves.js"
import { readSyncStatus } from "./sync-worker.js"
import { pushLanded } from "./push-landed.js"
import { stoppable } from "./spawn-git-sync.js"
import { attributeDeskPath, formatBlockingSummary, hasStructuredAdmissionRefusal, owningTasksOf, parseAdmissionRefusal, summarizePushFailure } from "./admission-isolation.js"
import { readOnlyEnv, unchanged } from "../util/read-only-git.js"

const GIT_TIMEOUT_MS = 10_000
const NETWORK_TIMEOUT_MS = 60_000
const CHECKOUT_TIMEOUT_MS = 120_000
// How many times one pick runs again after losing a race to write an object another worker wrote whole (#3043).
const SHARED_OBJECT_RETRIES = 5
const PUSH_ATTEMPTS = 3
// Each direct push must have a chance to land between other writers' updates (#3551).
const DIRECT_REPLAY_BATCH = 16
// A publication whose base moved during its checks is rebuilt and qualified again this many times before it is reported.
const REQUALIFY_ATTEMPTS = 4
// Bound iterative path-isolation rounds so a pathological guard can never loop forever.
const MAX_ISOLATION_ROUNDS = 5

// `GIT_SSH_COMMAND` gets `-o BatchMode=yes` so an SSH remote can never prompt; a caller's own command is extended.
export function gitEnv() {
  const existing = process.env.GIT_SSH_COMMAND
  const sshCommand = typeof existing === "string" && existing.trim() !== "" ? `${existing} -o BatchMode=yes` : "ssh -o BatchMode=yes"
  return { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_SSH_COMMAND: sshCommand, GIT_EDITOR: "true", GIT_LFS_SKIP_SMUDGE: "1" }
}

// A read the clock cut off is asked again with more room. Some reads can fetch promised objects, but never retry a push or replay here.
const LOCAL_READS = new Set(["rev-parse", "remote", "config", "merge-base", "rev-list", "symbolic-ref", "ls-tree", "show", "cat-file"])
// Reads that can stop a catch-up without changing anything, so a timeout is all there is to report.
const READS = new Set([...LOCAL_READS, "status", "diff", "diff-index", "diff-tree", "ls-files", "hash-object"])
// Nobody waits for the push worker. An old commit-graph on a busy machine has made one answer about history take almost four minutes.
const HISTORY = new Set(["merge-base", "rev-list", "log"])
const PATIENT_HISTORY_MS = 600_000

// The Git subcommand of an argument list that may open with `-c key=value` pairs.
function subcommand(args) {
  let at = 0
  while (args[at] === "-c") at += 2
  return args[at]
}

/** Runs Git in `cwd`. `slow` on the answer is the last read that never answered: `{ args, limit }`. With `patient`, a question about history that timed out is asked again for much longer. */
export function runner(spawnGit, cwd, { retryTimedOutExit = false, originalObjects = false, patient = false, retryReads = true, retryNetwork = false } = {}) {
  const ask = (args, timeout = GIT_TIMEOUT_MS, extraEnv = {}, input = undefined, raw = false) => {
    const fast = !raw && spawnGit === spawnSync && input === undefined ? fastGitAnswer(cwd, args) : null
    if (fast !== null) return { status: fast.status, stdout: fast.stdout, stderr: fast.stderr, signal: null, error: null, retried: false }
    const reads = args.includes("status") || args.includes("diff")
    const env = remoteIdentityEnv({ root: cwd, args, env: { ...(reads ? readOnlyEnv(gitEnv()) : gitEnv()), ...extraEnv, ...(originalObjects ? { GIT_NO_REPLACE_OBJECTS: "1" } : {}) }, spawn: spawnGit })
    const once = (limit) => stoppable(spawnGit)("git", ["-C", cwd, ...args], { windowsHide: true, encoding: raw ? "buffer" : "utf8", timeout: limit, env, input, maxBuffer: 64 * 1024 * 1024 })
    let limit = timeout
    let result = once(limit)
    let retried = false
    const retry = retryTimedOutExit ? result.error?.code === "ETIMEDOUT" : result.status === null
    const history = patient && HISTORY.has(subcommand(args))
    if (retryReads && retry && (history || LOCAL_READS.has(subcommand(args)))) {
      retried = true
      limit = history ? Math.max(timeout * 3, PATIENT_HISTORY_MS) : timeout * 3
      result = once(limit)
    }
    if (result.error?.code === "ETIMEDOUT" && args.some(arg => READS.has(arg))) ask.slow = { args, limit }
    return {
      status: result.status,
      stdout: raw ? result.stdout : typeof result.stdout === "string" ? result.stdout : "",
      stderr: String(result.stderr ?? ""),
      signal: result.signal ?? null,
      error: result.error ?? null,
      retried,
    }
  }
  ask.slow = null
  ask.networkTimeout = retryNetwork ? 3 * NETWORK_TIMEOUT_MS : NETWORK_TIMEOUT_MS
  return ask
}

// A catch-up that Git never answered is not an edit or a competing save, so it names the command instead (#4057).
// `level_at` is the commit when the branch already was at its upstream's: no commit count shows that anything is wrong there (#4384).
function namingSlowGit(git, result) {
  if (!git.slow || result.state !== "behind" || !(result.reason === "moved" || (result.reason === "local_changes" && !result.paths?.length))) return result
  const { args, limit } = git.slow
  const named = { ...result }
  delete named.paths
  delete named.fix
  return { ...named, reason: "git_timed_out", ...(git.levelAt ? { level_at: git.levelAt } : {}), detail: `\`git ${args.join(" ").slice(0, 200)}\` did not answer ${limit ? `within ${limit / 1000} seconds` : "in time"}` }
}

// Git LFS's pre-push hook walks the pushed range to find objects to upload, which takes seconds on a big repository on a busy
// machine. When no path the range changes is LFS-tracked it has nothing to upload, so the push skips it. Any doubt (a Git
// failure, an LFS path) keeps the hook.
export function lfsSkipEnv(git, from, to) {
  const changed = git(["diff", "--name-only", "-z", `${from}..${to}`])
  if (changed.status !== 0) return {}
  if (changed.stdout === "") return { GIT_LFS_SKIP_PUSH: "1" }
  const attrs = git(["check-attr", "-z", "filter", "--stdin"], undefined, {}, changed.stdout)
  if (attrs.status !== 0) return {}
  const fields = attrs.stdout.split("\0")
  for (let i = 2; i < fields.length; i += 3) if (fields[i] === "lfs") return {}
  return { GIT_LFS_SKIP_PUSH: "1" }
}

const OBJECT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u

const lines = (text) => text.split("\n").map((line) => line.trim()).filter((line) => line !== "")

// ---------------------------------------------------------------------------
// Why a Git network step failed, from what Git said.
// ---------------------------------------------------------------------------

const CONFLICT_TEXT = /CONFLICT|could not apply|Cannot rebase|would be overwritten|overwritten by/iu
const DIVERGED_TEXT = /diverg|not possible to fast-forward|Need to specify how to reconcile/iu

export function classifyPullFailure({ stderr = "", conflicted = [], timedOut = false, deadline = false } = {}) {
  if (deadline || timedOut) return "deadline"
  if (conflicted.length > 0 || CONFLICT_TEXT.test(stderr)) return "conflict"
  if (GIT_SIGN_IN_TEXT.test(stderr)) return "auth_failed"
  if (GIT_UNREACHABLE_TEXT.test(stderr)) return "unreachable"
  if (DIVERGED_TEXT.test(stderr)) return "diverged"
  return "other"
}

/** The host's state rather than a Desk defect: these are reported, never filed as Desk problems. */
export const NOT_A_DESK_DEFECT = new Set(["unreachable", "auth_failed", "deadline", "publication_blocked", "publication_unverified", "admission_blocked", "push_rejected", "hook_refused", "fetch_failed", "conflict", UNREADABLE_CARD.code])

const BLOCKED_WORDS = {
  auth_failed: "the remote refused this machine's credentials",
  unreachable: "the remote could not be reached",
  deadline: "git timed out",
  conflict: "a conflict Desk could not resolve on its own",
  parser_unavailable: "Desk could not load gray-matter to check task readers",
  [UNREADABLE_CARD.code]: "Desk could not read the committed task card to check its readers",
  push_rejected: "the remote kept rejecting the push",
  hook_refused: "this checkout's own pre-push hook refused it",
  pending_unreadable: "Desk could not read which commits are still local",
  status_unreadable: "Desk could not read its push status record",
  push_not_started: "Desk could not start the background push",
  unpushed_at_session_end: "a session ended before its push finished",
  publication_blocked: "the workspace publication PR has not passed and merged",
  publication_unverified: "Desk cannot verify that the published Crew files include every local save",
  admission_blocked: "the admission guard refused one or more paths",
}

/** Plain words for why a push is blocked, from the reason the push worker recorded. */
export function blockedWords(reason, paths = [], blocking = []) {
  const words = BLOCKED_WORDS[reason] ?? `the push failed (${reason ?? "reason unknown"})`
  if (Array.isArray(blocking) && blocking.length > 0) return `${words}: ${formatBlockingSummary(blocking, { includeReason: true })}`
  return paths.length > 0 ? `${words}: ${[...new Set(paths)].join(", ")}` : words
}

// ---------------------------------------------------------------------------
// Which local commits the remote does not have yet.
// ---------------------------------------------------------------------------

function readFailureOf(result) {
  return {
    status: result.status,
    signal: result.signal,
    code: typeof result.error?.code === "string" ? result.error.code : null,
    message: typeof result.error?.message === "string" ? result.error.message : "",
    stderr: result.stderr,
    retried: result.retried,
  }
}

// Replay can run Git against private content. Only fixed diagnostic phrases, not arbitrary stderr, leave this boundary.
function replayFailureOf(result) {
  const failure = readFailureOf(result)
  const known = replayDiagnostic(failure.stderr)
  return {
    ...failure,
    code: /^[A-Z][A-Z0-9_]{0,31}$/u.test(failure.code ?? "") ? failure.code : null,
    signal: /^SIG[A-Z0-9]{1,16}$/u.test(failure.signal ?? "") ? failure.signal : null,
    message: "",
    stderr: known ?? (failure.stderr.trim() ? "diagnostic withheld" : ""),
  }
}

// Only name the failed check. Git's stdout can contain private commit IDs, paths and file contents.
function pendingFailure(result, invalidOutput, command = "git rev-list") {
  const failure = { command, ...readFailureOf(result) }
  if (result.status === 0 && !result.error && !result.signal) failure.invalidOutput = invalidOutput
  return { ok: false, failure }
}

// A process can handle SIGTERM and exit zero after spawnSync timed out. Check even the second answer for a spawn error.
function pendingList(spawnGit, root, args, { localOnly = false, patient }) {
  const git = runner(spawnGit, root, { retryTimedOutExit: true, patient })
  const env = localOnly ? { GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" } : {}
  const result = git(["rev-list", "--reverse", "--no-merges", ...args], undefined, env)
  if (result.status !== 0 || result.error || result.signal) return pendingFailure(result)
  const commits = result.stdout.split(/\r?\n/u)
  if (commits.pop() !== "" || commits.some((sha) => !OBJECT_ID.test(sha))) return pendingFailure(result, "incomplete or invalid commit list")
  return { ok: true, commits }
}

// --cherry-pick hides every local occurrence, even when only the first was published.
// Identify repeated omissions by patch, not blob: unrelated edits can change the blob IDs.
function repeatedPatches(git, omitted, cache) {
  // Within one worker the same prefix is checked before and after each fetch. Keep only
  // patch IDs, never file contents, and don't reuse them across replacement views.
  const replacements = cache && git(["replace", "--list"])
  const original = replacements?.status === 0 && !replacements.error && !replacements.signal && !replacements.stdout && !replacements.stderr
  const patches = original ? cache : new Map()
  const missing = omitted.filter(id => !patches.has(id))
  for (let offset = 0; offset < missing.length; offset += 128) {
    const batch = missing.slice(offset, offset + 128)
    const diff = git(["-c", "core.fsmonitor=false", "diff-tree", "--stdin", "--root", "--always", "--no-ext-diff", "--no-textconv",
      "--no-color", "--no-relative", "--no-renames", "--full-index", "-p"], batch.map(id => `${id}\n${REPLAY_END}`).join(""), original)
    const records = diff.stdout.split(/^\/END\n/mu)
    const invalidDiff = diff.stdout.includes("\uFFFD") || records.pop() !== "" || records.length !== batch.length ||
      records.some((row, i) => !row.startsWith(`${batch[i]}\n`))
    if (diff.status !== 0 || diff.error || diff.signal || diff.stderr || invalidDiff) {
      return pendingFailure(diff, invalidDiff ? "incomplete or invalid commit diffs" : undefined, "git diff-tree")
    }
    // Empty commits have no patch ID. Every other requested ID must appear once, even on a zero-exit short read.
    const expected = records.filter((row, i) => row !== `${batch[i]}\n`)
    const ids = git(["patch-id", "--stable"], records.join(""))
    const rows = ids.stdout.split(/\r?\n/u)
    if (ids.status !== 0 || ids.error || ids.signal || rows.pop() !== "" || rows.length !== expected.length) {
      return pendingFailure(ids, "missing or unexpected patch IDs", "git patch-id")
    }
    const pairs = rows.map(row => row.split(" "))
    if (pairs.some(([patch, commit], i) => !OBJECT_ID.test(patch) || !OBJECT_ID.test(commit) || !expected[i].startsWith(`${commit}\n`))) {
      return pendingFailure(ids, "invalid patch ID or mismatched commit", "git patch-id")
    }
    if (ids.stderr) return pendingFailure(ids, undefined, "git patch-id")
    for (const [i, [patch, commit]] of pairs.entries()) {
      // Patch IDs omit line numbers. Identical hunks in two places need separate evidence.
      const location = expected[i].match(/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/gmu)?.join(";")
      patches.set(commit, { patch, location })
    }
  }
  const groups = new Map()
  for (const commit of omitted) {
    const entry = patches.get(commit)
    if (!entry) continue
    if (!groups.has(entry.patch)) groups.set(entry.patch, { copies: [], locations: new Set() })
    const group = groups.get(entry.patch)
    group.copies.push(commit)
    group.locations.add(entry.location)
  }
  return { groups }
}

/**
 * Like `undeliveredCommits`, but retains the command, Git failure or failed output check, and retries so callers
 * can record and file bounded diagnostics instead of discarding the cause. When `upstream` is
 * omitted, falls back to the named tracking ref from `upstreamOf` whenever `@{u}` itself fails to resolve (for example
 * when the remote's fetch rule omits this branch, regardless of Git's locale). `patient` is as in `runner`.
 */
export function readUndeliveredCommits({ root, spawnGit = spawnSync, delivered = [], head = "HEAD", upstream = null, localOnly = false, patchIds, patient = false }) {
  const git = runner(spawnGit, root, { patient })
  const list = (ref, tip = head) => {
    // A named tip can move between any two reads. Recheck the whole comparison once against fixed commits,
    // never combining a new list with old counts or retrying a failed Git command. A later save waits for the next check.
    const inconsistent = (read, detail) => {
      if (OBJECT_ID.test(ref) && OBJECT_ID.test(tip)) return pendingFailure(read, detail)
      // One command, so a checkout that detaches between two lookups can't pair this branch's upstream with another HEAD.
      const fixed = git(["rev-parse", `${ref}^{commit}`, `${tip}^{commit}`])
      const ids = fixed.stdout.trim().split(/\r?\n/u)
      if (fixed.status !== 0 || fixed.error || fixed.signal || ids.length !== 2 || ids.some(id => !OBJECT_ID.test(id))) {
        return pendingFailure(fixed, "missing or invalid commit ID", "git rev-parse")
      }
      const fresh = list(...ids)
      if (!fresh.ok) fresh.failure.rechecked = true
      return fresh
    }
    const result = pendingList(spawnGit, root, ["--right-only", "--cherry-pick", `${ref}...${tip}`], { localOnly, patient })
    if (!result.ok) return result
    const local = (args, input, original) => git(args, undefined, { GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", ...(original ? { GIT_NO_REPLACE_OBJECTS: "1" } : {}) }, input)
    const range = `${ref}..${tip}`
    const done = new Set(delivered)
    const count = local(["rev-list", "--no-merges", "--count", range])
    if (count.status !== 0 || count.error || count.signal || !/^\d+\r?\n$/u.test(count.stdout)) return pendingFailure(count, "missing or invalid local commit count")
    const total = Number(count.stdout)
    if (total < result.commits.length) return inconsistent(count, "pending commit list exceeds the local count")
    // A successful but truncated list can be missing a whole row. Require a separate count of
    // equivalent changes before treating even one omitted save as published.
    if (total > result.commits.length) {
      const marked = local(["rev-list", "--right-only", "--cherry-mark", "--count", "--no-merges", `${ref}...${tip}`])
      const totals = /^(\d+)\t(\d+)\r?\n$/u.exec(marked.stdout)
      if (marked.status !== 0 || marked.error || marked.signal || !totals) return pendingFailure(marked, "missing or invalid pending and equivalent commit counts")
      if (Number(totals[1]) + Number(totals[2]) !== total) {
        return inconsistent(marked, "pending and equivalent commit counts disagree with the local count")
      }
      if (Number(totals[1]) !== result.commits.length) return inconsistent(marked, "pending commit list and count disagree")
    }
    if (total <= result.commits.length + 1) return { ok: true, commits: result.commits.filter(id => !done.has(id)) }
    const all = pendingList(spawnGit, root, [range], { localOnly: true, patient })
    if (!all.ok) return all
    const pending = new Set(result.commits)
    const omitted = all.commits.filter(id => !pending.has(id))
    if (all.commits.length !== total) return inconsistent(count, "local commit list and count disagree")
    if (omitted.length + pending.size !== all.commits.length) return inconsistent(count, "pending commits are missing from the local list")
    if (omitted.some(id => !done.has(id))) {
      const { groups, failure } = repeatedPatches(local, omitted, patchIds)
      if (failure) return { ok: false, failure }
      for (const { copies, locations } of groups.values()) {
        if (copies.length < 2 || copies.every(id => done.has(id))) continue
        // Compare one occurrence with the upstream and ask Git for just the number of matching commits.
        const matches = local(["rev-list", "--left-only", "--cherry-mark", "--count", "--no-merges", `${ref}...${copies[0]}`, `^${copies[0]}^`])
        const counts = /^\d+\s+(\d+)\r?\n$/u.exec(matches.stdout)
        if (matches.status !== 0 || matches.error || matches.signal || !counts) return pendingFailure(matches, "missing or invalid upstream match count")
        if (!Number(counts[1])) return pendingFailure(matches, "no upstream match for a repeated change")
        // A receipt for a later copy consumes a match before any inference about an earlier save.
        const waiting = copies.filter(id => !done.has(id))
        const available = Math.max(0, Number(counts[1]) - (copies.length - waiting.length))
        const inferred = locations.size > 1 && available < waiting.length ? 0 : available
        for (const id of waiting.slice(inferred)) pending.add(id)
      }
    }
    return { ok: true, commits: all.commits.filter(id => pending.has(id) && !done.has(id)) }
  }
  let result = list(upstream ?? "@{u}")
  if (upstream === null && result.failure?.status === 128 && git(["rev-parse", "--verify", "--quiet", "@{u}"]).status !== 0) {
    const resolved = upstreamOf(git)
    if (resolved !== null) result = list(resolved.tracking)
  }
  return result
}

/**
 * The local commits, oldest first, that the upstream has neither by identity nor by an identical change, and that
 * were not already delivered as a resolved copy (`delivered`, the original commits a replay delivered). `null` when
 * the comparison is unavailable, including missing blobs on a `localOnly` read. `head` bounds the range (a commit id, or HEAD).
 */
export function undeliveredCommits(options) {
  const read = readUndeliveredCommits(options)
  return read.ok ? read.commits : null
}

// ---------------------------------------------------------------------------
// Resolving a conflict on one of Desk's own files.
// ---------------------------------------------------------------------------

const FRONTMATTER = /^---\r?\n((?:[\s\S]*?\r?\n)?)---(?:\r?\n|$)/u
const KEY_LINE = /^([^\s#:][^:]*):/u

// Top-level frontmatter keys and their raw text (continuation lines included), in order; text before the first key is kept under "".
function frontmatterBlocks(text) {
  const blocks = new Map()
  let key = ""
  for (const line of text.split(/(?<=\n)/u)) {
    const match = KEY_LINE.exec(line)
    if (match !== null) key = match[1].trim()
    blocks.set(key, (blocks.get(key) ?? "") + line)
  }
  return blocks
}

// A three-way merge of top-level keys: a key only one side changed takes that side's value; a key both changed takes the newer side's.
function mergeFrontmatter(base, newer, older) {
  const [b, n, o] = [base, newer, older].map(side => plainBlocks(side.text, side.data))
  if (!b || !n || !o) return null
  const merged = new Map(n.blocks)
  const expected = new Map(Object.entries(newer.data))
  for (const key of new Set([...b.blocks.keys(), ...o.blocks.keys()])) {
    if (n.blocks.get(key) !== b.blocks.get(key) || !isDeepStrictEqual(newer.data[key], base.data[key])) continue
    if (o.blocks.has(key)) {
      merged.set(key, o.blocks.get(key))
      expected.set(key, older.data[key])
    } else {
      merged.delete(key)
      expected.delete(key)
    }
  }
  const preface = n.preface === b.preface ? o.preface : n.preface
  return { text: preface + [...merged.values()].join(""), data: Object.fromEntries(expected) }
}

function updatedAt(frontmatter) {
  const match = /^updated:\s*["']?([^"'\r\n]+)/mu.exec(frontmatter)
  const at = match === null ? Number.NaN : Date.parse(match[1].trim())
  return Number.isNaN(at) ? null : at
}

const BOM = "\uFEFF"

// The detached worker cannot inherit the session's module resolver. Restore the shipped parser in this
// process only when an archive check or headed merge needs it, never falling back to the lite reader.
let grayMatter = null
function deliveryParser() {
  if (grayMatter === null) {
    ensureBootDependencies({ mcpRoot: fileURLToPath(new URL("../../", import.meta.url)), env: process.env })
    grayMatter = loadGrayMatter()
  }
  return grayMatter
}

const PARSER_UNAVAILABLE = {
  code: "parser_unavailable",
  message: `Check the Desk runtime pack and cache permissions, then retry sync. ${BLOCKED_WORDS.parser_unavailable}.`,
}

// One failed restore is enough for the entire replay, including a private worktree retry.
// A later replay in this process must be able to try again.
function parserForReplay(load = deliveryParser) {
  let parser
  return () => {
    if (parser === undefined) {
      try {
        parser = load()
      } catch {
        parser = null
      }
    }
    return parser
  }
}

// Which kind of header a side has, read with the strict YAML parser (cache off, as in `util/fm.js`):
// "empty" (no bytes), "plain" (no header), "headed" (a closing fence and a mapping that parses with no repeated key)
// or "corrupt" (an opening fence with no closing one, YAML the parser refuses, a repeated key, a header that is not a mapping,
// or a header behind a byte-order mark: the parser strips the mark, so such a side is refused rather than rewritten).
function headerState(text, loadParser) {
  if (text === "") return "empty"
  if (text.startsWith(BOM)) return /^---(?!-)/u.test(text.slice(1)) ? "corrupt" : "plain"
  if (FRONTMATTER.exec(text) === null) return /^---(?!-)/u.test(text) ? "corrupt" : "plain"
  const matter = loadParser()
  return matter === null || readMapping(text, matter) === null ? "corrupt" : "headed"
}

function readMapping(text, matter) {
  try {
    const data = matter(text, {}).data
    return data !== null && typeof data === "object" && !Array.isArray(data) ? data : null
  } catch {
    return null
  }
}

// A header's top-level blocks keyed by raw spelling, only when every raw key is exactly a parsed key and the other way
// round (so no quoted, flow, merge-key or other spelling whose identity differs from its text), and nothing but comments
// precedes the first key; otherwise null.
function plainBlocks(frontmatter, data) {
  const blocks = frontmatterBlocks(frontmatter)
  const preface = blocks.get("") ?? ""
  if (preface.split(/\r?\n/u).some((line) => line.trim() !== "" && !line.trim().startsWith("#"))) return null
  blocks.delete("")
  const keys = Object.keys(data)
  if (blocks.size !== keys.length || keys.some((key) => !blocks.has(key))) return null
  return { preface, blocks }
}

// With no common base only what cannot disagree is merged: a key on both sides must be written the same and read the same (an alias can read differently from identical text), a key on one side is kept.
// Each side's blocks must be bound to its parsed keys, and the result must read back as exactly those values (an alias
// or anchor carried across sides could otherwise change one); anything else is unresolved.
function addFrontmatter(newer, older) {
  const [n, o] = [newer, older].map((side) => ({ ...plainBlocks(side.text, side.data), data: side.data }))
  if (n.blocks === undefined || o.blocks === undefined) return null
  // Comments before the first key are kept from whichever side has them; two different ones are unresolved.
  if (n.preface !== "" && o.preface !== "" && n.preface !== o.preface) return null
  const merged = new Map(n.blocks)
  for (const [key, value] of o.blocks) {
    if (!merged.has(key)) merged.set(key, value)
    else if (merged.get(key) !== value || !isDeepStrictEqual(n.data[key], o.data[key])) return null
  }
  const text = (n.preface || o.preface) + [...merged.values()].join("")
  return { text, data: { ...o.data, ...n.data } }
}

// Reconciles the single `**Next step:**` paragraph after a line-union body merge so concurrent updates never stack
// duplicate paragraphs: the side that changed it wins, or the newer side when both changed it (or on add/add).
function reconcileNextStep({ baseBody, newerBody, olderBody, baseState, body }) {
  const newerNext = nextStepText(newerBody)
  const olderNext = nextStepText(olderBody)
  if (newerNext === null && olderNext === null) return body
  let chosen = newerNext
  if (baseState === "empty") chosen = newerNext ?? olderNext
  else {
    const baseNext = nextStepText(baseBody)
    if (olderNext !== baseNext && newerNext === baseNext) chosen = olderNext
  }
  return chosen === null ? body : replaceNextStep(body, chosen)
}

const EARLIER_EDIT = "Earlier edit to "
const OTHER_EDIT = "Other edit to "
const DISPLAY_FIELDS = new Set(["scope", "title", "status", "category", "track", "cadence"])

// Compare values, not YAML spellings. Never copy comments, private metadata or an overlay's
// arbitrary fields into Markdown. A local ref keeps the original blob even after a linear replay.
function earlierHeaderEdits({ base, older, current, keepHeader, newerIsOurs, label }) {
  const notes = []
  let privateEdit = false
  for (const key of new Set([...Object.keys(base), ...Object.keys(older)])) {
    const value = older[key]
    if (key === "updated" || isDeepStrictEqual(value, base[key]) || isDeepStrictEqual(value, current[key])) continue
    const displayable = value === undefined || (typeof value === "string" && redactTitle(value) === value && redactCredentialLikeText(value) === value)
    if (!DISPLAY_FIELDS.has(key) || !displayable) {
      privateEdit = true
      continue
    }
    const edit = value === undefined ? "removed" : `\`${JSON.stringify(value).replaceAll("`", "\\u0060")}\``
    notes.push(`${label}\`${key}\`: ${edit}`)
  }
  if (privateEdit && keepHeader) {
    const ref = keepHeader(newerIsOurs)
    if (!ref) return null
    notes.push(`${label}the header: read the original on the computer that synced this card with \`git show ${ref}\`.`)
  }
  return notes
}

function retainEarlierHeader(git, ours, theirs) {
  return newerIsOurs => {
    const { sha } = newerIsOurs ? theirs : ours
    const ref = `refs/desk/header-edits/${sha}`
    const saved = git(["update-ref", "--no-deref", ref, sha, "0".repeat(sha.length)])
    if (saved.status === 0) return ref
    const existing = git(["rev-parse", "--verify", ref])
    return existing.status === 0 && existing.stdout.trim() === sha ? ref : null
  }
}

/**
 * Merges a conflicted Desk text file, or returns `null` when it cannot be merged safely (the caller leaves the conflict
 * unresolved). `union(base, ours, theirs)` is a line merge that keeps both sides' lines; it is used for text with no header
 * anywhere, and for bodies, never for a header (a union of two headers repeats every key). A file with a header on both sides
 * merges its body that way and its header key by key: with a header on the common base too, the newer side (by its
 * `updated:` field, else by `oursIsNewer`) winning a key both sides changed; with an empty base (both sides added the file),
 * only keys that agree or that one side has, so a key whose value differs is unresolved rather than guessed. A corrupt header,
 * a header on one side only, or a base with text but no header beside headed sides is unresolved. Task steps merge by
 * name. Earlier edits go to the task's log, or the Progress log for tracks and tasks without a sibling log.
 */
export function mergeDeskText({ base, ours, theirs, oursIsNewer, readOrder, union, loadParser = parserForReplay(), file = "task.md", saveStepLog, keepHeader }) {
  const states = [base, ours, theirs].map(text => headerState(text, loadParser))
  if (states.includes("corrupt")) return null
  const [baseState, oursState, theirsState] = states
  if (oursState !== "headed" || theirsState !== "headed") {
    // Only text with no header on any of the three is one line merge.
    return [baseState, oursState, theirsState].includes("headed") ? null : union(base, ours, theirs)
  }
  if (baseState === "plain") return null
  const matter = loadParser()
  const [b, o, t] = [base, ours, theirs].map((text) => FRONTMATTER.exec(text))
  const [oursAt, theirsAt] = [updatedAt(o[1]), updatedAt(t[1])]
  const ordered = oursAt !== null && theirsAt !== null && oursAt !== theirsAt
  const order = ordered ? undefined : readOrder?.()
  if (order === null) return null
  const newerIsOurs = ordered ? oursAt > theirsAt : order?.oursIsNewer ?? oursIsNewer
  const [newer, older] = newerIsOurs ? [o, t] : [t, o]
  const [before, latest, earlier] = [b, newer, older].map(m => m && ({ text: m[1], data: matter(m[0], {}).data }))
  const header = before ? mergeFrontmatter(before, latest, earlier) : addFrontmatter(latest, earlier)
  // An alias can still parse after taking its anchor from the other side, but mean something else.
  if (!header || !isDeepStrictEqual(readMapping(`---\n${header.text}---\n`, matter), header.data)) return null
  const baseBody = base.slice(b === null ? 0 : b[0].length)
  const oursBody = ours.slice(o[0].length)
  const theirsBody = theirs.slice(t[0].length)
  const name = path.posix.basename(file)
  const merged = name === "task.md" && [baseBody, oursBody, theirsBody].some(text => text.includes("## Steps"))
    ? mergeStepTables({ base: baseBody, ours: oursBody, theirs: theirsBody, newerIsOurs, union })
    : { body: union(baseBody, oursBody, theirsBody), earlier: [] }
  if (merged === null) return null
  let body = reconcileNextStep({
    baseBody,
    newerBody: newerIsOurs ? oursBody : theirsBody,
    olderBody: newerIsOurs ? theirsBody : oursBody,
    baseState,
    body: merged.body,
  })
  const label = ordered ? EARLIER_EDIT : OTHER_EDIT
  const notes = merged.earlier.map(line => `${label}the same step: ${line}`)
  if (before && (name === "task.md" || name === "track.md")) {
    const edits = earlierHeaderEdits({ base: before.data, older: earlier.data, current: header.data, keepHeader, newerIsOurs, label })
    if (edits === null) return null
    notes.push(...edits)
  }
  if (notes.length) {
    const note = notes.join("\n")
    const at = updatedAt(newer[1])
    const saved = name === "task.md" ? saveStepLog?.(note, at ?? order?.at) : undefined
    if (saved === false) return null
    if (!saved) body = appendProgressNote(body, note, at === null ? "Concurrent edit" : new Date(at).toISOString().slice(0, 10))
  }
  return `---\n${header.text}---\n${body}`
}

// Only Desk's own Markdown and line logs under the desk folder are merged automatically; anything else is a real conflict.
const MERGEABLE = /\.(?:md|jsonl|ndjson|log)$/iu

function stageEntries(git, file) {
  const listed = git(["ls-files", "-u", "-z", "--", file])
  if (listed.status !== 0 || listed.error || listed.signal || !listed.stdout.endsWith("\0")) return null
  const stages = {}
  for (const entry of listed.stdout.slice(0, -1).split("\0")) {
    const match = /^(\d+) ([0-9a-f]+) ([123])\t/u.exec(entry)
    if (!match || entry.slice(match[0].length) !== file || stages[match[3]]) return null
    stages[match[3]] = { mode: match[1], sha: match[2] }
  }
  // A listing cut exactly between two records looks like a deletion. Confirm it against the index before keeping just one side.
  if (!stages[2] || !stages[3]) {
    const index = git(["ls-files", "--stage", "-z", "--", `:(literal)${file}`])
    if (index.status !== 0 || index.error || index.signal || index.stdout !== listed.stdout) return null
  }
  return stages
}

// True when a conflict's incoming `(mode, sha)` is a version of `file` that `range` already held
// (for example via an earlier merged publication PR, after which newer commits edited `file` on origin).
// Scans newest-first and stops at any deletion so a file recreated after deletion never drops unpublished work.
function alreadyHeld(git, file, theirs, range, base) {
  const history = git(["log", "--raw", "-m", "--no-renames", "--no-abbrev", "--format=", ...range, "--", file])
  if (history.status !== 0) return false
  for (const line of history.stdout.split("\n")) {
    const match = /^:\d+ (\d+) [0-9a-f]+ ([0-9a-f]+) ([ADMT])\t/u.exec(line)
    if (match === null) continue
    const [, newMode, newSha, status] = match
    if (status === "D") return false
    if (newMode === theirs.mode && newSha === theirs.sha) return true
    if (newMode === base?.mode && newSha === base.sha) return false
  }
  return false
}

// An old copy of a file main has since moved on from. When both sides changed the file, going back on purpose must stay a
// conflict, or the save would be lost. So main must have held the version since the two parted, the save must not go back
// from a newer version of main's, and the save's own line must never have held it: published saves are on both lines.
function isOldCopy({ git, file, stages, main, commit }) {
  if (!stages[2] || !stages[3]) return false
  if (!stages[1]) return alreadyHeld(git, file, stages[3], ["HEAD"])
  const parted = git(["merge-base", main, commit])
  if (parted.status !== 0 || !alreadyHeld(git, file, stages[3], ["--first-parent", `${parted.stdout.trim()}..${main}`], stages[1])) return false
  const own = git(["log", "--raw", "-m", "--no-renames", "--no-abbrev", "--format=", `${commit}^`, "--", file])
  return own.status === 0 && !own.stdout.includes(` ${stages[3].sha} `)
}

const stepLogPath = file => path.posix.join(path.posix.dirname(file), "log.md")

function stepLogText(git, entry, note, time) {
  if (entry.mode !== "100644" || !Number.isFinite(time)) return null
  const read = git(["cat-file", "blob", entry.sha])
  if (read.status !== 0 || read.error || read.signal || /[\0\uFFFD]/u.test(read.stdout)) return null
  const stamp = new Date(time).toISOString().slice(0, 16).replace("T", " ")
  const eol = read.stdout.includes("\r\n") ? "\r\n" : "\n"
  const addition = `${read.stdout.endsWith("\n") ? "" : "\n"}\n## ${stamp}\n\n${note}\n`
  return read.stdout + addition.replaceAll("\n", eol)
}

// A sparse replay need not have checked out log.md. Read its staged blob (including any edits from
// this pick), never the shared checkout. An absent log uses the card's Progress log; an unsafe one blocks the pick.
function stageStepLog(git, tree, file, note, time) {
  const log = stepLogPath(file)
  const literal = `:(literal)${log}`
  const listed = git(["ls-files", "--stage", "-z", "--", literal])
  if (listed.status !== 0) return false
  if (!listed.stdout) return undefined
  const match = /^(\d+) ([0-9a-f]+) 0\t([^\0]+)\0$/u.exec(listed.stdout)
  if (match?.[3] !== log) return false
  const text = stepLogText(git, { mode: match[1], sha: match[2] }, note, time)
  if (text === null) return false
  writeFileSync(path.join(tree, log), text)
  return git(["add", "--sparse", "--", literal]).status === 0
}

function commitStamps(result) {
  if (result.status !== 0 || result.error || result.signal || result.stderr || !/^(?:(?:0|[1-9]\d*)\r?\n)*$/u.test(result.stdout)) return null
  const stamps = lines(result.stdout).map(Number)
  return stamps.every(stamp => Number.isFinite(new Date(stamp * 1000).getTime())) ? stamps : null
}

// Private picks all carry the batch date. Only the original saves on this path can break a tie.
// Git can legitimately list no prior picks for this file, but both sides must have a source.
function commitOrder(git, file, onto, commit, replayed) {
  const pathArgs = ["--", `:(literal)${file}`]
  const upstream = commitStamps(git(["log", "-1", "--format=%ct", onto, ...pathArgs]))
  // A pick names the source commit even if Git followed a rename. Quarantine supplies a branch tip.
  const incoming = commitStamps(git(["log", "-1", "--format=%ct", commit, ...(replayed ? [] : pathArgs)]))
  if (!upstream || upstream.length > 1 || incoming?.length !== 1) return null
  const prior = replayed?.length
    ? commitStamps(git(["log", "--no-walk=unsorted", "--format=%ct", "--stdin", ...pathArgs], undefined, {}, `${replayed.join("\n")}\n`))
    : []
  if (!prior) return null
  if (!upstream.length) {
    const source = treeEntryOf(git, onto, file)
    if (!source.ok || source.entry || !prior.length) return null
  }
  let ours = upstream[0] ?? 0
  for (const time of prior) ours = Math.max(ours, time)
  return { oursIsNewer: ours > incoming[0], at: Math.max(ours, incoming[0]) * 1000 }
}

// Both replay and withheld-file recovery merge text. Empty stdout is a valid file only when Git finished reading it.
function mergeInputs(git, scratch) {
  let failure
  const answer = args => {
    if (failure) return ""
    const result = git(args)
    if (result.status !== 0 || result.error || result.signal) {
      failure = { ok: false, command: `git ${args[0]}`, failure: result }
      return ""
    }
    return result.stdout
  }
  return {
    get failure() { return failure },
    read: entry => entry == null ? null : answer(["cat-file", "blob", entry.sha]),
    union(b, o, t) {
      mkdirSync(scratch, { recursive: true })
      const [bf, of, tf] = ["base", "ours", "theirs"].map((name) => path.join(scratch, name))
      writeFileSync(bf, b)
      writeFileSync(of, o)
      writeFileSync(tf, t)
      return answer(["merge-file", "-p", "--union", of, bf, tf])
    },
  }
}

function resolveConflict({ git, tree, scratch, file, prefix, onto, main, replayed, commit, archivedSlug, loadParser, oldCopies }) {
  if (!file.startsWith(prefix)) return false
  const stages = stageEntries(git, file)
  if (!stages || (!stages[2] && !stages[3])) return false
  if (isOldCopy({ git, file, stages, main, commit })) {
    oldCopies.push({ path: file, commit })
    return git(["checkout", "--ours", "--", file]).status === 0 && git(["add", "--sparse", "--", file]).status === 0
  }
  if (!MERGEABLE.test(file)) return false
  const inputs = mergeInputs(git, scratch)
  const [base, ours, theirs] = [inputs.read(stages[1]) ?? "", inputs.read(stages[2]), inputs.read(stages[3])]
  if (inputs.failure) return false
  // One side deleted or moved the file and the other changed it: keep the changed copy, so no line is lost.
  const kept = ours === null || theirs === null ? (ours ?? theirs) : null
  if ([base, ours, theirs].some((text) => text?.includes("\0"))) return false
  // Adjacent archive rows conflict when a preceding archive was skipped. A union would restore the skipped link.
  const archiveRow = (text, status) => setTaskArchiveLinks(status === "links" ? text : setTaskState(text, archivedSlug, status) ?? text, archivedSlug)
  const archivedStatus = archivedSlug && file.endsWith("/track.md") && ours && theirs &&
    ["links", "done", "cancelled"].find(status => archiveRow(base, status) === theirs)
  const merged = archivedStatus
    ? archiveRow(ours, archivedStatus)
    : kept ?? mergeDeskText({
      base, ours, theirs, union: inputs.union, loadParser, file,
      readOrder: () => commitOrder(git, file, onto, commit, replayed),
      keepHeader: retainEarlierHeader(git, stages[2], stages[3]),
      saveStepLog: (note, at) => stageStepLog(git, tree, file, note, at),
    })
  if (merged === null || inputs.failure) return false
  mkdirSync(path.dirname(path.join(tree, file)), { recursive: true })
  writeFileSync(path.join(tree, file), merged)
  // `--sparse`: cherry-pick follows renames, so a conflict can land on a path outside the replay worktree's patterns.
  return git(["add", "--sparse", "--", file]).status === 0
}

// ---------------------------------------------------------------------------
// Replaying in a private worktree, and pushing.
// ---------------------------------------------------------------------------

export function deliveryPaths({ root, env, pid = process.pid }) {
  const dir = path.join(resolveDeskStateDir({ env }), "sync")
  // Per process: a second push worker replaying the same desk must not remove the first one's worktree.
  const key = `${lastStartRootKey(root)}.${pid}`
  return { tree: path.join(dir, `${key}.deliver`), scratch: path.join(dir, `${key}.merge`), hooks: path.join(dir, "no-hooks"), trace: path.join(dir, `${key}.trace`) }
}

// A copy can hold links to the checkout's own files. They go first, so that nothing removing the copy can follow one, as Windows tools may.
// A hook can leave a folder there that nobody may read or change.
function dropLinks(dir) {
  chmodSync(dir, 0o700)
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const at = path.join(dir, entry.name)
    if (entry.isSymbolicLink()) unlinkSync(at)
    else if (entry.isDirectory()) dropLinks(at)
  }
}

export function removeWorktree(git, paths) {
  if (existsSync(paths.tree)) dropLinks(paths.tree)
  git(["worktree", "remove", "--force", paths.tree])
  for (const dir of [paths.tree, paths.scratch]) rmSync(dir, { recursive: true, force: true })
  git(["worktree", "prune"])
}

// Makes the private worktree at `head`. Git reads every other worktree's record first, and fails on one another worker is making or removing
// at that moment; another worker's `git worktree prune` can also delete the emptied `.git/worktrees` between this add making it and writing
// into it. Both are tried again.
const SIBLING_WORKTREE_RACE = /failed to read .*commondir|could not (?:create directory of|open) '[^']*worktrees[\\/][^']*'.*No such file or directory/u
function addWorktree(git, paths, head) {
  mkdirSync(paths.hooks, { recursive: true })
  for (let attempt = 1; ; attempt += 1) {
    removeWorktree(git, paths)
    const added = git(["-c", `core.hooksPath=${paths.hooks}`, "worktree", "add", "--detach", "--force", "--no-checkout", paths.tree, head], CHECKOUT_TIMEOUT_MS)
    if (added.status === 0 || attempt === 5 || !SIBLING_WORKTREE_RACE.test(added.stderr)) return added
  }
}

/** Clears the worktrees of push workers that ended before clearing their own; each is named for its process. */
function removeEndedWorktrees({ root, env }) {
  const dir = path.dirname(deliveryPaths({ root, env }).tree)
  const prefix = `${lastStartRootKey(root)}.`
  try {
    for (const name of readdirSync(dir)) {
      const pid = name.startsWith(prefix) ? /^(\d+)\.(?:deliver|merge|trace)$/u.exec(name.slice(prefix.length))?.[1] : undefined
      if (pid === undefined || processIsAlive(Number(pid))) continue
      if (name.endsWith(".deliver")) dropLinks(path.join(dir, name))
      rmSync(path.join(dir, name), { recursive: true, force: true })
    }
  } catch { /* No folder yet, or a file still held: the next delivery looks again. */ }
}

/**
 * When a commit built on `onto` from `source` says it was made: the newer of their two dates, in UTC. A worker's own clock or time zone would
 * give its copy of the same commits another id, and so another branch and pull request. Who made it stays the repository's own `user.name` and
 * `user.email`, which every worker on a checkout shares and a remote's email rule knows. When Git cannot say, the worker's clock is used and
 * why is added to `unread`, which `unreadDate` puts on the pull request's receipt.
 */
function sourceDate(git, onto, source, unread) {
  const read = git(["show", "-s", "--format=%ct", onto, source])
  const dates = lines(read.stdout).map(Number)
  if (read.status === 0 && dates.length > 0) return `@${Math.max(...dates)} +0000`
  unread.push(scrubGitFailureDetail({ command: "git show", ...readFailureOf(read) }))
  return undefined
}

/** What a publication receipt says when its commit's date could not be read, so a second pull request for the same saves is explained. */
export const unreadDate = (unread) => (unread.length === 0 ? {} : { date_unread: unread[0] })

// A sparse-checkout pattern (gitignore syntax, non-cone) that matches exactly one path from the top of the tree.
const exactPattern = (file) => `/${file.replace(/[\\*?[\]!#]/gu, "\\$&").replace(/ $/u, "\\ ")}`

// diff-tree --stdin echoes non-object lines after the preceding diff. A repository-relative path cannot
// start with "/", so this marker immediately after a NUL proves Git finished that commit's path list.
const REPLAY_END = "/END\n"
// These commit-only reads run in the shared checkout, outside the private worktree's Git settings.
// A file monitor can stall both the batch and the individual live-reader checks.
const REPLAY_DIFF = ["-c", "core.fsmonitor=false", "diff-tree", "--root", "--no-relative", "--always", "-r", "--no-renames", "--name-only", "-z", "--stdin"]

function replayPathFields(result, commits) {
  if (result.status !== 0 || result.error || result.signal || result.stderr || result.stdout.includes("\uFFFD")) return null
  const records = result.stdout.split(`\0${REPLAY_END}`)
  if (records.pop() !== "" || records.length !== commits.length) return null
  const paths = []
  for (const [i, record] of records.entries()) {
    const fields = record.split("\0")
    // --always emits the ID even for an empty save. A missing object can leave just the echoed marker.
    if (fields.shift() !== commits[i]) return null
    for (const file of fields) {
      if (file.split("/").some(part => !part || part === "." || part === "..")) return null
      paths.push(file)
    }
  }
  return paths
}

// One Git process for the sparse checkout. If the batch is incomplete, check every commit separately before replay.
function touchedPaths(git, commits) {
  const listed = git(REPLAY_DIFF, undefined, commits.map(commit => `${commit}\n${REPLAY_END}`).join(""))
  const files = replayPathFields(listed, commits)
  return files && [...new Set(files)]
}

function replayChanges(read, commit, canRetry) {
  const once = () => {
    const listed = read([...REPLAY_DIFF, commit, "--"], undefined, REPLAY_END)
    const paths = replayPathFields(listed, [commit])
    if (paths === null) return { failure: replayFailureOf(listed) }
    return { paths, archivedSlug: /\/_archive\/([^/]+)\/task\.md\0/u.exec(listed.stdout)?.[1] }
  }
  let result = once()
  if (result.failure && canRetry) result = once()
  if (!result.failure) return result
  const { failure } = result
  if (failure.status === 0 && !failure.code && !failure.signal && !failure.stderr) failure.stderr = "missing or incomplete path list"
  const detail = scrubGitFailureDetail({ command: "git diff-tree", ...failure, retried: canRetry })
  return { code: "replay_failed", timedOut: failure.code === "ETIMEDOUT", error: `Run git diff-tree --root -r ${commit} to check the paths for live readers. ${detail}` }
}

// Check both sides of an archive move, including sibling files. `files` can name the task folder itself or the files in it. A clean cherry-pick can otherwise move a reader's inputs even when Git merges its new declaration.
export function protectedArchivePaths(git, revision, files, prefix, loadParser = parserForReplay()) {
  const paths = new Set(files)
  const cards = new Set()
  for (const file of paths) {
    const source = file.replace("/_archive/", "/")
    if (source === file || !paths.has(source)) continue
    const folder = /^(?:desks\/[^/]+\/)?[^/]+\/[^/]+(?=\/|$)/u.exec(source.slice(prefix.length))
    if (folder) cards.add(`${prefix}${folder[0]}/task.md`)
  }
  const blocked = []
  for (const card of cards) {
    const held = treeEntryOf(git, revision, card)
    if (held.ok && held.entry === null) continue
    const blob = git(["show", `${revision}:${card}`])
    const read = blob.status === 0 && !blob.error && !blob.signal
    const parser = read ? loadParser() : null
    if (read && parser === null) {
      blocked.push({ card, readers: archiveReaders(null), ...PARSER_UNAVAILABLE })
      continue
    }
    const data = read ? readMapping(blob.stdout, parser) : null
    const readers = archiveReaders(data)
    if (readers.length) blocked.push({ card, readers, ...(data === null ? UNREADABLE_CARD : {}) })
  }
  return blocked
}

// True when Git could not finalize a loose object in this repository's own store and that object is there now, readable, so another
// writer finished it. A refusal for any other file, or for an object still missing, is a real write failure.
function sharedObjectLanded(git, stderr, cause) {
  const refusal = /^error: unable to write file (.+): ([^:\r\n]+)\r?$/mu.exec(stderr)
  if (!refusal || (cause && refusal[2] !== cause)) return false
  // Fetch unpacks from the checkout top, even for a desk in a subfolder. A private replay usually names the same store absolutely.
  const layout = git(["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-path", "objects"])
  const dirs = lines(layout.stdout)
  if (layout.status !== 0 || layout.error || dirs.length !== 2 || !dirs.every(path.isAbsolute)) return false
  const [top, store] = dirs
  const file = path.resolve(top, refusal[1])
  const loose = /^([0-9a-f]{2})[\\/]([0-9a-f]{38}|[0-9a-f]{62})$/u.exec(path.relative(store, file))
  if (!loose || !existsSync(file)) return false
  const type = git(["cat-file", "-t", loose[1] + loose[2]], undefined, { GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1" })
  return type.status === 0 && !type.error
}

// `timedOut` says that Git ran out of time, so the same step may work later. Any other failure needs somebody to look.
const stoppedStep = (command, result) => ({
  error: scrubGitFailureDetail({ command, ...replayFailureOf(result) }), timedOut: result.error?.code === "ETIMEDOUT",
})

// Replays `commits` onto `onto` in the private worktree: `{ head, replayed, skipped }`, or `{ error }` when the worktree
// cannot be made. The worktree is sparse: it checks out only the files the commits touch, because a desk can be far
// larger than the room its disk has for a second copy (#589). Cherry-picks and conflict resolution only ever write
// those files; every other path stays in the index alone. The sparse settings are passed per command and the pattern
// file lives in the worktree's own Git folder, so the shared checkout's configuration is never changed.
// `patient` is as in `runner`: only for a caller nobody waits for.
export function replay({ git, mergeHead = null, originalObjects = false, loadParser, ...options }) {
  // A replacement shows a different tree under the original ID. Never publish its original parent or
  // retry a replay whose replacement refs could change. Pin the original objects across both attempts otherwise.
  if (!originalObjects || mergeHead !== null) {
    const replacements = git(["replace", "--list"])
    if (replacements.status !== 0 || replacements.error || replacements.signal || replacements.stdout || replacements.stderr) mergeHead = null
    else originalObjects = true
  }
  const view = originalObjects ? { GIT_NO_REPLACE_OBJECTS: "1" } : {}
  const parser = parserForReplay(loadParser)
  const attempt = () => replayOnce({ ...options, git, mergeHead, view, loadParser: parser })
  const first = attempt()
  // Git may have staged changes or advanced HEAD before the timeout. Rebuild once from the pinned base in
  // a clean private worktree, never repeat a pick (or --continue/--skip) against the uncertain index.
  const retried = originalObjects && first.pickFailure?.error?.code === "ETIMEDOUT"
  const built = retried ? attempt() : first
  // The push worker's next try is a retry too, so it is offered under the same rule: only for a replay that read the original objects.
  const code = originalObjects && (built.timedOut || built.pickFailure?.error?.code === "ETIMEDOUT") ? "deadline" : (built.code ?? "replay_failed")
  if (built.pickFailure) {
    const phase = retried && first.pickPhase !== built.pickPhase ? `${built.pickPhase} (first timeout: ${first.pickPhase})` : built.pickPhase
    const detail = scrubGitFailureDetail({ command: "git cherry-pick", ...replayFailureOf(built.pickFailure), retried })
    return { code, error: `${phase}: ${detail}` }
  }
  return built.error === undefined ? built : { code, error: built.error }
}

function replayOnce({ git, spawnGit, paths, onto, main = onto, commits, prefix, unread, mergeHead, view, loadParser, recordSource = false, patient = false, landed = () => false }) {
  const read = (args, timeout, input) => git(args, timeout, view, input)
  const added = addWorktree(read, paths, onto)
  if (added.status !== 0 || added.error || added.signal) return stoppedStep("git worktree add", added)
  // Retrying even a read can switch to a formerly hidden object if a replacement disappears between attempts.
  const canRetry = view.GIT_NO_REPLACE_OBJECTS === "1"
  const inTree = runner(spawnGit, paths.tree, { patient, retryReads: canRetry })
  // Stop at the first timeout, before a missing answer can be taken for an empty file or a real conflict.
  let late = null
  let unanswered
  const watched = run => (args, ...rest) => {
    if (late) return unanswered
    const result = run(args, ...rest)
    if (result.error?.code === "ETIMEDOUT") {
      const command = args[0] === "--no-replace-objects" ? args[1] : subcommand(args)
      late = stoppedStep(`git ${command}`, result)
      unanswered = { ...result, status: null, stdout: "" }
    }
    return result
  }
  // core.hooksPath does not disable the shared checkout's file monitor. A slow query can stall both
  // attempts at the same pick; Git can check this short-lived sparse worktree directly.
  let date
  const wt = (args, timeout, env, input) => inTree([
    "-c", `core.hooksPath=${paths.hooks}`, "-c", "core.fsmonitor=false",
    "-c", "core.sparseCheckout=true", "-c", "core.sparseCheckoutCone=false", ...args,
  ], timeout, { ...view, GIT_COMMITTER_DATE: date, ...env }, input)
  const asked = watched(wt)
  // Only the committer's date: a cherry-pick keeps each commit's own author and author date.
  date = sourceDate(asked, onto, commits.at(-1), unread)
  if (late) return late
  const patternPath = wt(["rev-parse", "--path-format=absolute", "--git-path", "info/sparse-checkout"])
  if (patternPath.status !== 0 || patternPath.error || patternPath.signal) return stoppedStep("git rev-parse", patternPath)
  const patternFile = patternPath.stdout.trim()
  if (patternFile === "") return { error: "Check the replay worktree's sparse-checkout setup: could not locate the replay worktree's sparse-checkout file" }
  mkdirSync(path.dirname(patternFile), { recursive: true })
  // A pattern no file matches keeps the list from ever being empty, which some Git versions refuse.
  const files = touchedPaths(canRetry ? read : watched(read), commits)
  if (late) return late
  const hasArchive = files === null || files.some(file => file.includes("/_archive/"))
  writeFileSync(patternFile, [exactPattern(".desk-replay-nothing"), ...(files ?? []).map(exactPattern)].join("\n") + "\n")
  const populated = wt(["read-tree", "-mu", "HEAD"], CHECKOUT_TIMEOUT_MS)
  if (populated.status !== 0 || populated.error || populated.signal) return stoppedStep("git read-tree", populated)
  const pick = (...args) => {
    const once = () => wt(["cherry-pick", ...args], CHECKOUT_TIMEOUT_MS, { LC_ALL: "C" })
    let result = once()
    for (let raced = 0; result.status === 128 && !result.error && !result.signal; raced++) {
      // Try once more only when Git named this private index lock and it has already gone.
      const lock = /Unable to create '(.+[\\/]index\.lock)': File exists\b/u.exec(result.stderr)
      const indexLock = path.resolve(path.dirname(patternFile), "..", "index.lock")
      if (lock) return path.resolve(lock[1]) === indexLock && !existsSync(indexLock) ? once() : result
      // Workers replaying the same commits share one object store and write identical objects. On Windows the one that loses the race
      // to finalize an object is refused (#3043). Try again only when the named object is now in the store whole; any other refusal stops.
      if (raced >= SHARED_OBJECT_RETRIES || !sharedObjectLanded(wt, result.stderr)) return result
      if (args[0] !== "--continue" && args[0] !== "--skip") wt(["reset", "-q", "--hard", "HEAD"])
      result = once()
    }
    return result
  }
  // Staging a resolution and writing the final merge can lose the same race. Both writes are safe to retry.
  const resolving = (args, ...rest) => {
    let result = wt(args, ...rest)
    for (let raced = 0; result.status !== 0 && raced < SHARED_OBJECT_RETRIES && sharedObjectLanded(wt, result.stderr); raced++) result = wt(args, ...rest)
    return result
  }
  const resolvingAsked = watched(resolving)
  // Only a clean exit 1 can mean a conflict or an empty pick. A timeout can accompany even exit 0.
  const failedPick = result => result.error || result.signal || (result.status !== 0 && result.status !== 1)
  const replayed = []
  const noops = []
  const settled = []
  const skipped = []
  const skip = (commit, paths, failure) => skipped.push({ commit, paths, ...(failure ? { reason: failure.code, error: failure.message } : {}) })
  for (const commit of commits) {
    if (landed()) return { landed: true }
    let archivedSlug
    if (hasArchive) {
      const changed = replayChanges(read, commit, canRetry)
      if (changed.error) return changed
      let held = protectedArchivePaths(asked, "HEAD", changed.paths, prefix, loadParser)
      if (held.length) {
        // task_archive already named these readers to the agent that archived anyway. Only a reader it couldn't know about holds the move back.
        const told = readersTold(asked(["show", "-s", "--format=%B", commit]).stdout)
        held = held.filter(item => item.code === PARSER_UNAVAILABLE.code || !item.readers.every(name => told.includes(name)))
      }
      if (late) return late
      if (held.length) {
        const failure = held.find(item => item.code === PARSER_UNAVAILABLE.code) ?? held.find(item => item.code === UNREADABLE_CARD.code)
        skip(commit, held.map(item => item.card), failure)
        continue
      }
      archivedSlug = changed.archivedSlug
    }
    const picked = pick("--allow-empty-message", commit)
    if (failedPick(picked)) return { pickFailure: picked, pickPhase: "apply" }
    if (picked.status === 0) {
      replayed.push(commit)
      continue
    }
    const conflicted = lines(asked(["diff", "--name-only", "--diff-filter=U"]).stdout)
    const oldCopies = []
    let failure
    const forMerge = () => {
      const parser = loadParser()
      if (parser === null) failure = PARSER_UNAVAILABLE
      return parser
    }
    let unresolved = conflicted.filter((file) => !resolveConflict({ git: resolvingAsked, tree: paths.tree, scratch: paths.scratch, file, prefix, onto, main, replayed, commit, archivedSlug, loadParser: forMerge, oldCopies }))
    if (late) return late
    // Resolved, or nothing left to commit because the remote already has this change: either way it is delivered.
    if (unresolved.length === 0) {
      const empty = asked(["diff", "--cached", "--quiet"]).status === 0
      if (late) return late
      // A refused pick can leave no operation to skip or abort. Ask Git: reftable need not write a CHERRY_PICK_HEAD file.
      if (empty && conflicted.length === 0) {
        const active = wt(["rev-parse", "--verify", "-q", "CHERRY_PICK_HEAD"])
        if (active.status === 1 && !active.error && !active.signal && !active.stdout && !active.stderr) return { code: "pick_not_applied", pickFailure: picked, pickPhase: "apply" }
        if (active.status !== 0 || active.error || active.signal || active.stdout.trim() !== commit) {
          return stoppedStep("git rev-parse CHERRY_PICK_HEAD", active)
        }
      }
      const unpublished = empty && recordSource && !publishedChangesMatch(asked, `${commit}^`, commit, "HEAD")
      if (late) return late
      if (unpublished) {
        unresolved = conflicted
      } else {
        const finished = pick(empty ? "--skip" : "--continue")
        if (failedPick(finished)) return { pickFailure: finished, pickPhase: empty ? "skip" : "continue" }
        if (finished.status === 0) {
          if (empty) noops.push(commit)
          replayed.push(commit)
          settled.push(...oldCopies)
          continue
        }
      }
    }
    const aborted = wt(["cherry-pick", "--abort"])
    if (aborted.status !== 0 || aborted.error || aborted.signal) return { pickFailure: aborted, pickPhase: "abort" }
    skip(commit, unresolved, failure)
  }
  const head = asked(["rev-parse", "HEAD"]).stdout.trim()
  if (late) return late
  const built = { head, replayed, skipped, ...(settled.length ? { settled } : {}), ...(recordSource ? { empty: noops } : {}) }
  if (mergeHead === null || skipped.length || head === onto || !OBJECT_ID.test(head)) return built

  // A parent publishes its entire history. Require one common boundary followed by exactly the picks we delivered:
  // the pending list omits local merges, equivalent patches and commits covered by earlier receipts.
  const range = wt(["rev-list", "--reverse", "--boundary", `${onto}..${mergeHead}`])
  if (range.status !== 0 || range.error) return stoppedStep("git rev-list", range)
  const [base, ...local] = lines(range.stdout)
  if (!base?.startsWith("-") || !OBJECT_ID.test(base.slice(1)) || !isDeepStrictEqual(local, replayed)) return built

  // Use the resolutions and archive checks above, but leave the private cherry-picks out of the published graph.
  const merged = commitTree(resolving, [`${head}^{tree}`, "-p", onto, "-p", mergeHead, "-m", "desk: merge local changes with upstream"], { GIT_AUTHOR_DATE: date })
  if (merged.status !== 0 || merged.error) return stoppedStep("git commit-tree", merged)
  return { ...built, head: merged.stdout.trim(), merged: true }
}

// A refusal that is neither the network, the credentials, a timeout nor the remote having moved on is a hook or a remote rule.
const refusedByHook = (pushed) => classifyPullFailure({ stderr: pushed.stderr, timedOut: pushed.status === null }) === "other" && !/\[rejected\]/u.test(pushed.stderr) && !/^!\t/mu.test(pushed.stdout)

// What Git's event log says this checkout's own pre-push hooks did to the push: "refused", "unsure" when it can't be told from a hook that
// something ended, "stopped" when a signal ended it, or null. A hook can print anything, even words that read like a network fault or a
// lost race, and its own Git commands write to the same log under longer session IDs. Git can run several for one address, and any of them
// can refuse. It runs them again for each further push address, whose name comes last; by then an earlier address may have the saves.
function hookVerdict(file, stderr) {
  let session
  let first
  const hooks = new Map()
  const answers = new Set()
  let rows
  try { rows = readFileSync(file, "utf8").split("\n") } catch { return null }
  for (const row of rows) {
    let event
    try { event = JSON.parse(row) } catch { continue }
    session ??= event.sid
    if (event.sid !== session) continue
    if (event.event === "child_start" && event.child_class === "hook" && event.hook_name === "pre-push") {
      const address = event.argv?.at(-1)
      first ??= { address }
      hooks.set(event.child_id, address)
    }
    if (event.event === "child_exit" && hooks.has(event.child_id) && event.code !== 0) {
      if (hooks.get(event.child_id) !== first.address) return null
      answers.add(exitVerdict(event.code, stderr))
    }
  }
  return ["refused", "stopped", "unsure"].find((answer) => answers.has(answer)) ?? null
}

// Git records a hook ended by signal N as 128 + N, which a hook can also choose. It names the signal in its own words, except for these
// three, which it never mentions.
const QUIET_SIGNALS = new Set([2, 3, 13])
function exitVerdict(code, stderr) {
  const signal = code - 128 // Git records -1 for a hook it could not start.
  if (QUIET_SIGNALS.has(signal)) return "unsure"
  return signal > 0 && signal < 32 && lines(stderr).some((line) => /\bpre-push\b/u.test(line) && new RegExp(`\\b${signal}$`, "u").test(line)) ? "stopped" : "refused"
}

// A push whose result also says what this checkout's own pre-push hook did to it.
function tracedPush(paths, run, args, timeout, env = {}) {
  try {
    mkdirSync(path.dirname(paths.trace), { recursive: true })
    rmSync(paths.trace, { force: true })
  } catch { return { ...run(args, timeout, env), hookRefused: false } } // Without a place for Git's record, the push matters more than who refused it.
  const result = run(args, timeout, { ...env, GIT_TRACE2_EVENT: paths.trace })
  const verdict = result.status > 0 && !result.signal && !result.error ? hookVerdict(paths.trace, result.stderr) : null
  // It names the remote, which can hold a credential.
  rmSync(paths.trace, { force: true })
  // What a stopped hook had printed is neither its answer nor the remote's.
  if (verdict === "stopped") return { ...result, stderr: "the pre-push hook was stopped before it finished\n", hookRefused: false, hookStopped: true }
  return { ...result, hookRefused: verdict !== null, hookUnsure: verdict === "unsure" }
}

// What is at `file`, or undefined when nothing can be read there. Node reports a folder that has become a file as an error.
function entryAt(file) {
  try { return lstatSync(file, { throwIfNoEntry: false }) } catch { return undefined }
}

// What the hook could see of edits nobody has saved: which files differ, their sizes and when they were last written.
function unsavedState(git, top) {
  const read = git(["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"], undefined, { GIT_OPTIONAL_LOCKS: "0" })
  if (read.status !== 0) return null
  return read.stdout.split("\0").filter(Boolean).map((row) => {
    const file = entryAt(path.join(top, row.slice(3)))
    return [row, file?.size, file?.mtimeMs]
  })
}

// The hook and the unsaved edits it can see. Taken before a push, so that a repair made while the hook runs counts as a change.
// `null` when there is no hook to refuse anything, or Git can't say.
function hookSnapshot(git, top) {
  const read = git(["rev-parse", "--path-format=absolute", "--git-path", "hooks"])
  const dir = read.stdout.replace(/\r?\n$/u, "")
  if (read.status !== 0 || dir === "") return null
  const configured = git(["config", "--get-regexp", "^hook\\."]).stdout
  const hash = createHash("sha256").update(configured)
  try {
    const names = readdirSync(dir).filter((file) => file.startsWith("pre-push") && !file.endsWith(".sample")).sort()
    if (names.length === 0 && configured === "") return null
    for (const name of names) {
      const file = path.join(dir, name)
      if (statSync(file).isFile()) hash.update(JSON.stringify([name, statSync(file).mode])).update(readFileSync(file))
    }
  } catch (error) {
    if (error.code === "ENOENT" && configured === "") return null
    hash.update("unreadable")
  }
  const unsaved = unsavedState(git, top)
  return unsaved === null ? null : { hook: hash.digest("hex"), unsaved }
}

// When the hook named the paths it objects to, no other file Git doesn't track counts.
const countedEdits = (snapshot, paths) => snapshot.unsaved.filter(([row]) => paths.length === 0 || !row.startsWith("??") || paths.includes(row.slice(3)))

// What a refusal depended on: the remote's tip, the waiting saves in order, the hook and the edits nobody has saved. While they are
// unchanged, replaying and pushing again can only be refused again.
function refusalKey({ upstream, onto, base, commits, snapshot, paths }) {
  return createHash("sha256").update(JSON.stringify([upstream.remote, upstream.merge, onto, base, commits, snapshot.hook, countedEdits(snapshot, paths)])).digest("hex")
}

// What differs between two snapshots: the files that are in both by name, and how many came and went, since a hook can give its log a new name
// each run.
function changedFiles(before, after, paths) {
  const [was, is] = [before, after].map((snapshot) => new Map(countedEdits(snapshot, paths).map((row) => [row[0].slice(3), JSON.stringify(row)])))
  const count = (from, other, what) => { const only = [...from.keys()].filter((file) => !other.has(file)).length; return only ? [`${only} ${what}`] : [] }
  return [...[...was.keys()].filter((file) => is.has(file) && is.get(file) !== was.get(file)), ...count(is, was, "new"), ...count(was, is, "gone")]
}

// The outcome of a refusal, told again as it was the first time while nothing it depended on has changed.
const refusedAgain = (refusal) => ({
  state: "failed", reason: "hook_refused", error: null, delivered: [], skipped: [], ...refusal.said, hook_refusal: refusal, failed_at: refusal.at,
})

const REF_RACES = new Set([
  "[rejected] (fetch first)", "[rejected] (non-fast-forward)",
  "[remote rejected] (failed to update ref)", "[remote rejected] (incorrect old value provided)",
])

// A bare remote can reject the old value after advertising it, even if the winner
// sent the same candidate. Read Git's result for this ref, never a hook's prose.
function lostRefRace(pushed, pushCandidate, upstream) {
  if (pushed.status !== 1 || pushed.error || pushed.signal) return false
  if (pushed.stdout) {
    return directRefusal({ pushed, pushCandidate }, upstream) && REF_RACES.has(lines(pushed.stdout)[1].split("\t")[2])
  }
  const rows = lines(pushed.stderr).filter(line => line.startsWith("! "))
  if (rows.length !== 1) return false
  const match = /^! (\[(?:remote )?rejected\]) +(\S+) -> (\S+) (\(.+\))$/u.exec(rows[0])
  return match !== null && match[2] === pushCandidate && match[3] === upstream.merge.replace(/^refs\/heads\//u, "") &&
    REF_RACES.has(`${match[1]} ${match[4]}`)
}

// A transport failure, including a lost success reply, is not a rejection.
function directRefusal({ pushed, pushCandidate }, upstream) {
  if (pushed.status === null || pushed.signal || pushed.error) return false
  if (!pushed.stdout) return hasStructuredAdmissionRefusal(pushed.stderr) ||
    (pushed.status === 128 && classifyPullFailure({ stderr: pushed.stderr }) === "auth_failed")
  const records = pushed.stdout.split(/\r?\n/u).filter(Boolean)
  return pushed.status === 1 && records.length === 3 && records[0].startsWith("To ") && records[2] === "Done" &&
    records[1].startsWith(`!\t${pushCandidate}:${upstream.merge}\t`) && /\t\[(?:remote )?rejected\] \(.+\)$/u.test(records[1])
}

// Only Git's completed, single-ref rejection plus an explicit remote rule permits a different history.
// A hook message, transport error or partial success across push URLs is not that proof.
function requiresLinearHistory(pushed, refspec) {
  if (pushed.status !== 1 || pushed.error || pushed.signal) return false
  const records = pushed.stdout.split(/\r?\n/u).filter(Boolean)
  if (records.length !== 3 || !records[0].startsWith("To ") || records[2] !== "Done") return false
  if (!records[1].startsWith(`!\t${refspec}\t[remote rejected] (`) || !records[1].endsWith(")")) return false
  return lines(pushed.stderr).some(line => /^remote:\s*(?:(?:error:|-)\s*)?(?:this branch must not contain merge commits|linear history (?:is )?(?:required|only)|merge commits (?:are )?not allowed)\.?$/iu.test(line))
}

// How many files a private copy gets one by one. The folders left after that are linked, which is quick, though a tool in one then finds
// the shared checkout when it looks for the repository around it. A file that is copied in full counts once more for each part of this size.
const COPIED_FILES = 50_000
const COPIED_PART = 100 * 1024
// A second name is the same file, so a hook that writes to it in the copy changes the person's own. The first small ones are copied in full,
// starting with those Git doesn't ignore: nothing else holds what they say.
const OWN_FILES = 1000
const OWN_BYTES = 1024 * 1024

/**
 * Asks a hook that refused these saves in the checkout about the saves alone. An unsaved tracked edit can explain why it refused.
 * But a hook can also accept them because the copy it is asked in lacks
 * something it needs, and skips its check (#4247). So its yes counts only when it also refuses in a copy at the same commit, with the
 * checkout's unsaved edits. A different history can itself explain that refusal, hiding a skipped check in both copies (#4360).
 * Returns the push that decides, or `{ unjudged }` when Desk couldn't ask and `{ unsure }` when it can't tell.
 */
function pushAsLanded({ git, spawnGit, paths, candidateHead, push }) {
  // Then the checkout is the saves as they would land, and it has answered.
  if (git(["rev-parse", "HEAD"]).stdout.trim() === candidateHead && git(["status", "--porcelain", "--untracked-files=no", "--ignore-submodules"], undefined, { GIT_OPTIONAL_LOCKS: "0" }).stdout === "") {
    const top = git(["rev-parse", "--show-toplevel"]).stdout.replace(/\r?\n$/u, "")
    if (unwatched((args) => git(["-C", top, ...args]), top).length === 0) return { unsure: true }
  }
  const ask = (as, dry) => inPrivateCopy({ git, spawnGit, paths, candidateHead, as }, (run) => {
    if (as === "checkout") {
      const head = run(["rev-parse", "HEAD"])
      if (head.status !== 0 || head.stdout.trim() !== candidateHead) return { unsure: true }
    }
    return push(run, dry)
  })
  const asked = ask("landed", true)
  if (asked?.status !== 0) return asked ? { pushed: asked } : { unjudged: true }
  const control = ask("checkout", true)
  if (control?.unsure || control?.status === 0) return { unsure: true }
  if (!control?.hookRefused) return control ? { pushed: control } : { unjudged: true }
  const pushed = ask("landed", false)
  return pushed ? { pushed } : { unjudged: true }
}

/**
 * Calls `then` with Git in a private repository that is like the checkout: the same branch, upstream, settings and hooks, and the files no
 * commit holds. It stands at the saves as they would land, or with `as: "checkout"` where the checkout does, unsaved edits included. With
 * `as: "alone"` it leaves out the files no commit holds. Its `.git` is a copy that borrows only the objects, so a hook that stashes or
 * moves a branch doesn't touch the person's. Returns null when it can't be made. Always removes it before returning.
 */
function inPrivateCopy({ git, spawnGit, paths, candidateHead, as }, then) {
  const where = (run, ...args) => run(["rev-parse", "--path-format=absolute", ...args]).stdout.replace(/\r?\n$/u, "")
  const [top, gitDir, objects] = [["--show-toplevel"], ["--absolute-git-dir"], ["--git-path", "objects"]].map((args) => where(git, ...args))
  const inTree = runner(spawnGit, paths.tree)
  const quiet = ["-c", `core.hooksPath=${paths.hooks}`]
  try {
    removeWorktree(git, paths)
    mkdirSync(paths.tree, { recursive: true })
    const state = { top, tree: realpathSync(paths.tree), left: COPIED_FILES, own: OWN_FILES }
    copyGitDir(gitDir, objects, path.join(paths.tree, ".git"), state)
    const settings = path.join(paths.tree, ".git", "config")
    for (const file of [settings, `${settings}.worktree`]) if (existsSync(file)) inTree(["config", "--file", file, "--unset-all", "core.worktree"])
    for (const args of [["core.bare", "false"], ["core.fsmonitor", "false"]]) if (inTree(["config", "--file", settings, ...args]).status !== 0) return null
    // Whatever else the settings say, nothing below may act on the checkout itself.
    if (realpathSync(where(inTree, "--show-toplevel")) !== state.tree) return null
    sameSettings(git, inTree, top, settings)
    if (as === "checkout") {
      copyFileSync(path.join(gitDir, "index"), path.join(paths.tree, ".git", "index"))
      if (inTree([...quiet, "checkout-index", "--all", "--force", "--index"], CHECKOUT_TIMEOUT_MS).status !== 0 || !copyEdits(git, state, unwatched(inTree, top))) return null
    } else {
      for (const args of [
        [...quiet, "update-ref", "HEAD", candidateHead],
        [...quiet, "read-tree", "-mu", "HEAD"],
      ]) if (inTree(args, CHECKOUT_TIMEOUT_MS).status !== 0) return null
      // A sparse checkout leaves files out, and the person can have put one back, such as a tool the hook needs.
      const restored = unwatched(inTree, top)
      if (restored.length > 0) for (const args of [["update-index", "--no-skip-worktree", "-z", "--stdin"], ["checkout-index", "--force", "-z", "--stdin"]]) {
        if (inTree(args, undefined, {}, `${restored.join("\0")}\0`).status !== 0) return null
      }
    }
    if (!shareUncommitted(git, state, as === "alone")) return null
    return then(inTree)
  } catch { return null } finally {
    removeWorktree(git, paths)
  }
}

// Settings can depend on where the repository is: a file included for one folder, or by a relative path, and a remote beside the checkout.
// Those the copy would lack are written into its own settings.
function sameSettings(git, inTree, top, file) {
  const read = (run) => {
    const all = new Map()
    for (const row of run(["config", "--list", "-z"]).stdout.split("\0").filter(Boolean)) {
      const [key, ...value] = row.split("\n")
      all.set(key, [...all.get(key) ?? [], value.length ? value.join("\n") : "true"])
    }
    return all
  }
  const beside = (key, value) => /^remote\..*\.(?:push)?url$/u.test(key) && !path.isAbsolute(value) && existsSync(path.resolve(top, value)) ? path.resolve(top, value) : value
  const has = read(inTree)
  const differ = [...read(git)].map(([key, values]) => [key, values.map((value) => beside(key, value))])
    .filter(([key, values]) => !/^(?:include|includeif\..*|core)\.(?:path|worktree|bare|fsmonitor)$/u.test(key) && JSON.stringify(values) !== JSON.stringify(has.get(key)))
  if (differ.length === 0) return
  for (const [key] of differ) inTree(["config", "--file", file, "--unset-all", key])
  const left = read(inTree)
  for (const [key, values] of differ) {
    const from = left.get(key) ?? []
    for (const value of from.every((one, at) => one === values[at]) ? values.slice(from.length) : values) inTree(["config", "--file", file, "--add", key, value])
  }
}

// The tracked files in the checkout that Git was told not to look at, so that it never says they changed: `S` is left out of the checkout and
// lower case is assumed unchanged.
const unwatched = (run, top) => run(["ls-files", "-v", "-z"]).stdout.split("\0")
  .filter((row) => /^[a-zS] /u.test(row)).map((row) => row.slice(2)).filter((name) => entryAt(path.join(top, name)) !== undefined)

// Gives the copy, which stands where the checkout does, the edits to tracked files that nobody has staged, and the files Git doesn't look at.
function copyEdits(git, { top, tree }, also) {
  const read = git(["-C", top, "diff", "--name-only", "--no-renames", "--ignore-submodules", "-z"], undefined, { GIT_OPTIONAL_LOCKS: "0" })
  if (read.status !== 0) return false
  for (const name of new Set([...read.stdout.split("\0").filter(Boolean), ...also])) {
    const [from, to] = [path.join(top, name), path.join(tree, name)]
    rmSync(to, { force: true, recursive: true })
    const found = entryAt(from)
    if (found?.isSymbolicLink()) copyLink(from, to, { top, tree })
    else if (found?.isFile()) { mkdirSync(path.dirname(to), { recursive: true }); copyFileSync(from, to, constants.COPYFILE_FICLONE) }
  }
  return true
}

// The checkout's own Git folder: the objects are borrowed and the index is made anew.
function copyGitDir(gitDir, objects, to, state) {
  copyInto(gitDir, to, state, { skip: ["objects", "index"] })
  borrow(objects, path.join(to, "objects"))
}

function borrow(objects, to) {
  mkdirSync(path.join(to, "info"), { recursive: true })
  writeFileSync(path.join(to, "info", "alternates"), `${objects.replaceAll("\\", "/")}\n`)
}

const isGitDir = (names) => ["HEAD", "objects", "refs"].every((name) => names.includes(name))

// Copies a Git folder and those of the submodules in it. They are real copies, because a hook's own Git commands write to these files. Only
// objects never change, and get a second name. A branch can be called `objects` too, so nothing below `refs` or `logs` is taken for one.
// `worktrees` belongs to checkouts elsewhere. `home` is the whole Git folder and `trail` the folders outside it that were followed to get here.
function copyInto(from, to, state, { skip = [], kind = "git", keep = false, home = { from, to }, trail = [] } = {}) {
  mkdirSync(to, { recursive: true })
  const names = readdirSync(from)
  const inside = kind === "objects" && isGitDir(names) ? "git" : kind
  // Git writes a ref to the packed ones before it removes the ref's own file, so those are copied last.
  for (const name of names.sort((a, b) => (a === "packed-refs") - (b === "packed-refs"))) {
    // A lock belongs to a process using the checkout.
    if (skip.includes(name) || name.endsWith(".lock") || (inside === "git" && name === "worktrees")) continue
    const target = path.join(to, name)
    let source = path.join(from, name)
    try {
      const below = {
        kind: inside !== "git" ? inside : name === "objects" ? "objects" : /^(?:refs|logs)$/u.test(name) ? "records" : "git",
        // A hook finds its tools from where it really is, and the large files' store is only added to.
        keep: keep || (inside === "git" && /^(?:hooks|lfs)$/u.test(name)),
        home, trail,
      }
      if (lstatSync(source).isSymbolicLink()) {
        const own = within(home.from, path.resolve(from, readlinkSync(source)))
        if (own !== null && staysIn(home.from, source)) { linkWithin(source, target, path.join(home.to, own)); continue }
        if (below.keep) { copyLink(source, target, state); continue }
        // Writing through any other link would change what the person's own repository holds, so the copy gets what it leads to.
        source = realpathSync(source)
        if (trail.includes(source)) continue
        if (below.kind === "objects" && inside === "git") { borrow(source, target); continue }
        below.trail = [...trail, source]
      }
      const found = lstatSync(source)
      if (found.isDirectory()) copyInto(source, target, state, below)
      else if (found.isFile() && /^config(?:\.worktree)?$/u.test(name)) {
        // A submodule's settings can name its folder in the checkout.
        writeFileSync(target, readFileSync(source, "utf8").replace(/^\s*worktree\s*=.*$/gmu, (line) => line.replace(state.top, () => state.tree.replaceAll("\\", "/"))))
      } else if (found.isFile() && !(inside === "objects" && works(() => linkSync(source, target)))) copyFileSync(source, target, constants.COPYFILE_FICLONE)
    } catch { /* What Desk can't read, the hook can't either. If the copy lacks something the hook needs, the hook's yes doesn't count. */ }
  }
}

// A link that leads nowhere stays where it says: `HEAD` can be one, to a branch that is packed or has no commit yet.
function staysIn(dir, link) {
  try { return within(realpathSync(dir), realpathSync(link)) !== null } catch { return true }
}

function works(step) {
  try { step() } catch { return false }
  return true
}

const within = (top, file) => {
  const inside = path.relative(top, file)
  return path.isAbsolute(inside) || inside.split(path.sep)[0] === ".." ? null : inside
}

// A link that stays within the checkout leads to the same place in the copy; any other keeps its target.
function copyLink(from, to, { top, tree }) {
  const leads = path.resolve(path.dirname(from), readlinkSync(from))
  const inside = within(top, leads)
  if (inside === null) linkTo(leads, from, to)
  else linkWithin(from, to, path.join(tree, inside))
}

const linkWithin = (from, to, place) => linkTo(path.isAbsolute(readlinkSync(from)) ? place : readlinkSync(from), from, to)

function linkTo(target, from, to) {
  let folder = false
  try { folder = statSync(from).isDirectory() } catch { /* It leads nowhere, or to itself. */ }
  symlinkSync(target, to, folder ? "junction" : "file")
}

// Gives the copy the files in the checkout that no commit holds: untracked ones, ignored ones included, those only staged, and what is in
// submodules, which is all it gets with `alone`. What the copy already has stays. Returns false when that can't be done.
function shareUncommitted(git, state, alone) {
  const { top, tree } = state
  const list = (...args) => git(["-C", top, ...args], undefined, { GIT_OPTIONAL_LOCKS: "0" })
  const reads = [
    list("ls-files", "--stage", "-z"),
    ...(alone ? [] : [
      list("ls-files", "--others", "--exclude-standard", "--directory", "-z"),
      list("ls-files", "--others", "--directory", "-z"),
      list("diff", "--name-only", "--no-renames", "--diff-filter=A", "--ignore-submodules", "-z", "HEAD"),
    ]),
  ]
  if (reads.some((read) => read.status !== 0)) return false
  const [tracked, ...loose] = reads.map((read) => read.stdout.split("\0").filter(Boolean))
  const submodules = tracked.filter((row) => row.startsWith("160000 ")).map((row) => row.slice(row.indexOf("\t") + 1))
  for (const name of new Set([...loose.flat(), ...submodules])) {
    const parts = name.split("/").filter(Boolean)
    // Writing below a link the saves hold would leave the copy.
    const parents = parts.slice(0, -1).map((_, at) => path.join(tree, ...parts.slice(0, at + 1)))
    if (parents.every((dir) => entryAt(dir) === undefined || entryAt(dir).isDirectory())) {
      mkdirSync(path.join(tree, ...parts.slice(0, -1)), { recursive: true })
      share(path.join(top, ...parts), path.join(tree, ...parts), state)
    }
  }
  return true
}

// Folders are made and files are copied or get a second name, so that a tool which looks for the repository around it finds the copy. What can't be read
// is linked, and is then as readable to the hook as it was in the checkout. A repository in the checkout gets its own copy.
function share(from, to, state) {
  const found = entryAt(from)
  const there = entryAt(to)
  if (found?.isDirectory() && (there === undefined || there.isDirectory())) {
    if (realpathSync(from) === state.tree) return // Desk's own folder can be inside the checkout.
    let names = null
    if (state.left > 0 || there) try { names = readdirSync(from) } catch { /* Linked below. */ }
    if (names && isGitDir(names)) {
      state.left -= names.length
      copyInto(from, to, state)
    } else if (names) {
      mkdirSync(to, { recursive: true })
      for (const name of names) share(path.join(from, name), path.join(to, name), state)
    } else if (!there) symlinkSync(from, to, "junction")
  } else if (found === undefined || there) return
  else if (path.basename(from) === ".git" && leadsOut(from, found, state.top)) return
  else if (found.isSymbolicLink()) copyLink(from, to, state)
  else if (!found.isFile()) symlinkSync(from, to, "file")
  else {
    state.left -= 1
    const name = () => linkSync(from, to)
    // Not a clone, which would keep a flag that stops Desk from removing it.
    const copy = () => {
      state.left -= Math.ceil(found.size / COPIED_PART)
      writeFileSync(to, readFileSync(from), { mode: found.mode & 0o777 })
    }
    const ways = found.size <= OWN_BYTES && state.own-- > 0 ? [copy, name] : [name, copy]
    if (!ways.some(works)) symlinkSync(from, to, "file")
  }
}

// Whether a `.git` that isn't a folder leads to a Git folder the copy doesn't have. A hook's Git commands would then change the person's own.
function leadsOut(file, found, top) {
  let to
  try { to = found.isSymbolicLink() ? readlinkSync(file) : /^gitdir: (.*)$/mu.exec(readFileSync(file, "utf8"))[1].trim() } catch { return true }
  const inside = within(top, path.resolve(path.dirname(file), to))
  return path.isAbsolute(to) || inside === null || /^\.git[\\/]worktrees(?:[\\/]|$)/u.test(inside)
}

/**
 * Runs the pre-push hook on the saves Desk last tried to push, in the kind of checkout that refused them, and returns what it printed. When
 * it refuses them, `needsUntracked` says whether it accepts them without the files Git doesn't track.
 * Nothing is published: it is a dry run, forced only so that a remote that has moved on doesn't stop Git from showing the hook the saves.
 */
export function showHookRefusal({ root, env, spawnGit, refusal }) {
  const git = runner(spawnGit, root)
  const upstream = upstreamOf(git)
  if (upstream === null) return null
  const paths = deliveryPaths({ root, env })
  const kept = refusal?.candidate && git(["cat-file", "-e", `${refusal.candidate}^{commit}`]).status === 0
  const candidateHead = kept ? refusal.candidate : git(["rev-parse", "HEAD"]).stdout.trim()
  const push = (run) => tracedPush(paths, run, ["push", "--dry-run", "--force", upstream.remote, `${candidateHead}:${refusal?.to ?? upstream.merge}`],
    NETWORK_TIMEOUT_MS, lfsSkipEnv(git, upstream.tracking, candidateHead))
  const ask = (as) => inPrivateCopy({ git, spawnGit, paths, candidateHead, as }, push)
  const landed = kept && !refusal.checkout ? ask("landed") : null
  const { hookRefused, status, stdout, stderr } = landed ?? push(git)
  const needsUntracked = kept && hookRefused === true && (landed ?? ask("landed"))?.hookRefused === true && ask("alone")?.status === 0
  return { hookRefused, status, needsUntracked, output: `${stdout}${stderr}`.trim() }
}

export function upstreamOf(git) {
  const branch = git(["symbolic-ref", "-q", "--short", "HEAD"]).stdout.trim()
  const remote = git(["config", `branch.${branch}.remote`]).stdout.trim()
  const merge = git(["config", `branch.${branch}.merge`]).stdout.trim()
  let tracking = git(["rev-parse", "--symbolic-full-name", "--verify", "--quiet", "@{u}"]).stdout.trim()
  // `@{u}` fails when the remote's fetch rule does not map the branch to a tracking ref, though the branch's own settings name one that exists.
  if (tracking === "" && remote !== "" && remote !== "." && merge.startsWith("refs/heads/")) {
    const named = `refs/remotes/${remote}/${merge.slice("refs/heads/".length)}`
    if (git(["rev-parse", "--verify", "-q", named]).status === 0) tracking = named
  }
  return branch === "" || remote === "" || merge === "" || tracking === "" ? null : { branch, remote, merge, tracking }
}

function failure(result, reason) {
  const cause = classifyPullFailure({ stderr: result.stderr, timedOut: result.status === null })
  const error = result.stderr.split("\n").find((line) => line.trim() !== "")?.trim() ?? ""
  return { state: "failed", reason: NOT_A_DESK_DEFECT.has(cause) ? cause : reason, error, delivered: [], skipped: [] }
}

// A Crew checkout must not compare one history and then install or publish another.
export function crewHistoryHeld(root, git) {
  if (!isCrewWorkspace(root)) return false
  return historyRewritten(git)
}

export function historyRewritten(git) {
  const replacements = git(["replace", "--list"])
  if (replacements.status !== 0 || replacements.error || replacements.stdout !== "" || replacements.stderr !== "") return true
  // Git applies legacy grafts even with GIT_NO_REPLACE_OBJECTS, and their
  // deprecation warning can be disabled.
  const grafts = git(["rev-parse", "--path-format=absolute", "--git-path", "info/grafts"])
  const file = grafts.stdout.trimEnd()
  if (process.env.GIT_GRAFT_FILE || grafts.status !== 0 || grafts.error || grafts.signal || !path.isAbsolute(file) ||
      !/[\\/]info[\\/]grafts$/u.test(file) || /[\0\r\n\uFFFD]/u.test(file)) return true
  try { return lstatSync(file, { throwIfNoEntry: false }) !== undefined } catch { return true }
}

/**
 * Brings a checkout that is only behind its upstream (everything it holds is already there — either as a strict
 * ancestor or as rebased copies with nothing left undelivered) up to the upstream's last fetched commit, the way
 * `git checkout` would: a file another session changed, or an untracked file in the way, stops the move instead of
 * being overwritten. Returns `{ state: "current" | "caught_up" | "behind" | "diverged" | "other_branch" | "no_upstream", ... }`.
 * Uses the last fetched tip. A patch comparison can still need promised blobs unless this is an inspection.
 * Only the explicit recovery caller must await the prepared Git transaction.
 * `patient` is for a caller nobody waits for: it gives a slow answer about history minutes instead of seconds.
 */
export function catchUpBehind({ patient = false, ...options }) {
  const git = runner(options.spawnGit ?? spawnSync, options.root, { patient })
  const result = catchUpWith(git, { ...options, patient })
  return options.recovery || options.inspectOnly ? result : namingSlowGit(git, result)
}

function catchUpWith(git, { root, env = process.env, spawnGit = spawnSync, known = null, delivered = [], recovery = null, inspectOnly = false, acceptsUpstream, patient }) {
  const upstream = known ?? upstreamOf(git)
  if (upstream === null || (acceptsUpstream && !acceptsUpstream(upstream))) return { state: "no_upstream" }
  const tip = args => {
    const read = git(args)
    return read.status === 0 && !read.error && !read.signal ? read.stdout.trim() : ""
  }
  const head = known?.head ?? tip(acceptsUpstream ? ["rev-parse", "--verify", "-q", `refs/heads/${upstream.branch}`] : ["rev-parse", "HEAD"])
  const target = known?.target ?? tip(["rev-parse", "--verify", "--quiet", `${upstream.tracking}^{commit}`])
  if (!OBJECT_ID.test(head) || !OBJECT_ID.test(target)) return isCrewWorkspace(root)
    ? { state: "diverged", reason: "publication_unverified", detail: `The ${OBJECT_ID.test(head) ? "fetched" : "local"} Crew tip check returned no usable commit ID` }
    : { state: "diverged" }
  const pair = `${head}:${target}`
  git.levelAt = head === target ? head : null
  const move = inspectOnly || recovery ? null : checkoutMove(git, upstream, head, target)
  if (move?.state) return move
  if (recovery && (!isCrewWorkspace(root) || (recovery.token !== pair && recovery.token !== `${pair}:unverified`))) return { state: "behind", reason: "moved" }
  // A force-push back to this commit can still leave files the interrupted move wrote.
  if (head === target && !move?.unfinished) return unlessUnsettled(git, move, currentCheckout(git, move?.index))
  if (crewHistoryHeld(root, git)) return { state: "diverged", reason: "publication_unverified", detail: "Git replacements or grafts could change the Crew history" }
  const slow = git.slow
  const ancestry = !known?.originalAncestor || isCrewWorkspace(root) ? git(["merge-base", "--is-ancestor", head, target], undefined, { GIT_NO_REPLACE_OBJECTS: "1" }) : null
  if (ancestry && ancestry.status !== 0) {
    const unanswered = git.slow !== slow
    if (isCrewWorkspace(root)) return unanswered && move ? { state: "behind", reason: "moved" }
      : followCrewBatch({ root, env, spawnGit, git, upstream, head, target, delivered, recovery, inspectOnly })
    const pending = readUndeliveredCommits({ root, spawnGit, delivered, head, upstream: target, localOnly: inspectOnly, patient })
    if (!inspectOnly && !pending.ok && (unanswered || pending.failure?.code === "ETIMEDOUT")) {
      if (!unanswered) git.slow = { args: pending.failure.command.split(" ").slice(1) }
      return { state: "behind", reason: "moved" }
    }
    if (!pending.ok || pending.commits.length > 0) return { state: "diverged" }
    // Holding nothing the remote lacks answers the ancestry question too.
    git.slow = slow
  }

  if (recovery || inspectOnly) return { state: "behind", reason: "moved" }
  return followUpstream({ git, upstream, head, target, move })
}

/** True when the checkout is on the branch its upstream names and already holds the upstream's last fetched commit, so it is not behind. Local only. */
export function holdsUpstream({ root, spawnGit }) {
  const git = runner(spawnGit, root)
  const upstream = upstreamOf(git)
  return upstream !== null && upstream.merge === `refs/heads/${upstream.branch}` &&
    git(["merge-base", "--is-ancestor", upstream.tracking, "HEAD"], undefined, { GIT_NO_REPLACE_OBJECTS: "1" }).status === 0 &&
    currentCheckout(git).state === "current"
}

// Updating HEAD locks both the symbolic ref and its referent. Git rejects
// symref-verify HEAD alongside an update of its branch as two writes to HEAD.
// Check the exact branch *after* prepare and keep both locks through checkout.
export function updateUnderHeadLock({ root, local, backup, tracking, head, target, install, reflog, timeoutMs = CHECKOUT_TIMEOUT_MS }) {
  return new Promise(resolve => {
    const child = spawn("git", ["-C", root, "update-ref", "--stdin", "-m", reflog], {
      windowsHide: true, env: { ...gitEnv(), ...local }, stdio: ["pipe", "pipe", "ignore"],
    })
    let reply = ""
    let committing = false
    let failed = false
    let installing
    // Bound Git's replies separately. The checkout has its own timeout and
    // must not lose the ref lock in the middle of writing files.
    const stop = () => child.kill()
    let timer = setTimeout(stop, timeoutMs)
    child.on("error", () => { failed = true })
    child.stdin.on("error", () => { failed = true })
    child.stdout.on("error", () => { failed = true; child.stdin.destroy() })
    child.stdout.setEncoding("utf8")
    const finish = async () => {
      clearTimeout(timer)
      try {
        committing = !failed && await install(() => !failed && !child.killed && child.exitCode === null && child.signalCode === null)
      } catch {
        failed = true
      } finally {
        timer = setTimeout(stop, timeoutMs)
        child.stdin.end(committing ? "commit\n" : "abort\n")
      }
    }
    child.stdout.on("data", chunk => {
      reply = (reply + chunk).replaceAll("\r\n", "\n")
      if (reply === "start: ok\nprepare: ok\n") installing = finish()
    })
    child.on("close", async code => {
      await installing
      clearTimeout(timer)
      resolve(!failed && committing && code === 0 && reply === "start: ok\nprepare: ok\ncommit: ok\n")
    })
    // A boot update installs original objects. Keep the two commits from
    // acquiring replacement views between the history check and checkout.
    const verify = backup
      ? `option no-deref\nverify ${backup} ${head}\noption no-deref\nverify ${tracking} ${target}\n`
      : `option no-deref\nverify refs/replace/${head}\noption no-deref\nverify refs/replace/${target}\n`
    child.stdin.write(`start\n${verify}update HEAD ${target} ${head}\nprepare\n`)
  })
}

// Unlike a fast-forward, following a squash replaces local history. A local
// copy of a draft is never permission to pull it out from under its writer.
function followCrewBatch({ root, env, spawnGit, git, upstream, head, target, delivered, recovery, inspectOnly, proof = {} }) {
  const { branch, tracking } = upstream
  const ref = `refs/heads/${branch}`
  const remote = git(["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"])
  if (isLinkedCheckout(root) || upstream.remote !== "origin" || upstream.merge !== ref || tracking !== `refs/remotes/origin/${branch}` ||
      !(remote.status === 0 ? remote.stdout.trim() === tracking : remote.status === 1 && branch === "main") ||
      ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY"].some(key => process.env[key]))
    return { state: "diverged", reason: "publication_unverified", detail: "Crew sync requires the original checkout tracking origin’s default branch; check git branch -vv and any Git directory overrides" }
  const published = publishedCrewBatch({
    root, env, git, head, target, branch, delivered, inspectOnly, proof,
    isolationTip: entry => publishedIsolationTip(git, entry, target),
  })
  if (inspectOnly) return published
  if (published === "local") return { state: "diverged" }
  if (recovery) {
    if (published.recovery?.token !== recovery.token) return { state: "diverged", detail: published.detail }
  } else if (published !== "published" && published !== "settled") return published
  const backup = recovery ? `refs/desk/crew-recovery/${head}` : null
  const behind = { state: "behind", ...(proof.counted ? { counted: proof.counted } : {}),
    ...(proof.confirmed && published === "published" ? { confirmed: proof.confirmed, target } : {}) }
  const moved = { ...behind, reason: "moved" }
  const dirty = { ...behind, reason: "local_changes", paths: [] }
  const local = { GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1" }
  const matches = (args, expected = "") => {
    const read = git(args, undefined, local)
    return read.status === 0 && !read.error && !read.signal && read.stdout.trimEnd() === expected
  }
  const stillAt = id => matches(["symbolic-ref", "--quiet", "HEAD"], ref) && matches(["rev-parse", "--verify", "HEAD"], id)
  // Linking a prepared file changes its timestamp. Compare content without
  // requiring a second index write after the worktree has changed.
  const clean = id => matches(["diff-index", "--cached", "--quiet", "--ignore-submodules=none", id, "--"]) &&
    unchanged(args => git(args, undefined, local))
  const checkout = crewCheckout(git, local, ref, Boolean(recovery))
  if (!checkout) return { state: "diverged", reason: "publication_unverified", detail: "Crew sync requires a complete .git/index in this checkout; check for a separate Git directory, sparse checkout or split index" }
  const operation = operationAnswer(spawnGit, root)
  if (operation) return { ...dirty, detail: operation.reason.split(";")[0],
    fix: operation.state === "held" ? "finish the Git operation before retrying recovery" : "run git status and check that Git can read this checkout before retrying" }
  const statusArgs = [...(backup ? ["--no-optional-locks", "-c", "core.fsmonitor=false"] : []), "status", "--porcelain",
    ...(backup ? ["-z", "--no-renames"] : []), "--untracked-files=no", "--ignore-submodules=none"]
  const status = git(statusArgs, undefined, local)
  if (status.status !== 0 || status.error || status.signal || (backup && status.stderr)) return { ...dirty, detail: "git status ended without a usable report for tracked files",
    fix: "run git status --porcelain --untracked-files=no and resolve any Git errors before retrying recovery" }
  if (!backup && status.stdout) return { ...dirty, detail: "Tracked files have staged or unstaged edits", fix: "preserve the edits and retry recovery with a clean index and tracked files" }
  if (backup) {
    const flags = git(["ls-files", "-v", "-z"], undefined, local)
    if (flags.status !== 0 || flags.error || flags.signal || flags.stderr || flags.stdout.split("\0").some(line => line && !line.startsWith("H ")))
      return { ...dirty, detail: "git ls-files -v returned an incomplete report or index flags that can hide edits", fix: "check git ls-files -v for hidden edits and preserve them before retrying recovery" }
    const current = () => stillAt(head) && matches(["rev-parse", "--verify", tracking], target) &&
      !crewHistoryHeld(root, git) && !operationAnswer(spawnGit, root) && recovery.current()
    if (!current()) return moved
    let drafts, snapshot, interrupted
    if (status.stdout) {
      const kept = preserveCrewDrafts({ top: checkout.top, git, local, head, status: status.stdout,
        current: () => current() && matches(statusArgs, status.stdout), onVerified: copy => { snapshot = copy } })
      drafts = kept.drafts
      if (drafts) interrupted = interruptedCrewCards({ root, spawnGit, files: drafts.files })
      if (!interrupted) return { ...dirty, ...kept }
      dirty.drafts = moved.drafts = drafts
    } else {
      interrupted = interruptedCrewCards({ root, spawnGit, files: [] })
      if (!interrupted) return { ...dirty, detail: "A card save may still be in progress. Keep the checkout and retry after the writer finishes." }
    }
    // A retry may use the exact direct ref left by an interrupted checkout.
    // Never replace someone else's ref or follow a symbolic one.
    const saved = () => matches(["for-each-ref", "--format=%(refname) %(objectname) %(symref)", backup], `${backup} ${head}`)
    if (!saved() && (!matches(["update-ref", "--no-deref", backup, head, "0".repeat(head.length)]) || !saved()))
      return { state: "diverged", detail: `Git did not confirm that the backup at ${backup} points directly to the old Crew tip`,
        fix: "inspect the local refs with git for-each-ref refs/desk/crew-recovery and preserve existing backups before retrying" }
    moved.backup = backup
    dirty.backup = backup
    return recover()

    async function recover() {
      let installed
      try {
        const committed = await updateUnderHeadLock({ root, local, backup, tracking, head, target, reflog: "desk: recover Crew checkout", install() {
          const branch = git(["symbolic-ref", "--quiet", ref], undefined, local)
          if (branch.status !== 1 || branch.error || branch.signal || branch.stderr || !matches(["symbolic-ref", "--no-recurse", "HEAD"], ref) ||
              !current() || !saved() || (!snapshot && !clean(head))) return false
          installed = checkout.move(snapshot?.tip ?? head, target, null, {
            current: () => (!snapshot || snapshot.current()) && interrupted.current(), entries: interrupted.entries,
          })
          return Boolean(installed) && current() && clean(target) && recovery.current()
        } })
        if (!installed) return installed === false ? { ...dirty, paths: checkout.inWay } : moved
        if (committed && stillAt(target) && clean(target) && matches(["rev-parse", "--verify", tracking], target)) {
          if (proof.retire) retireCrewReplays(git, proof.retire)
          interrupted.finish?.()
          return { state: "caught_up", followed: head, backup, ...(drafts && { drafts }), ...(interrupted.kept?.length && { kept: interrupted.kept }), ...published.recovery }
        }
        if (stillAt(head)) checkout.move(target, snapshot?.tip ?? head, installed)
        return moved
      } finally {
        if (installed) {
          installed.release()
          removeWithRetry(installed.scratch, { recursive: true, force: true })
        }
      }
    }
  }
  if (!stillAt(head) || !matches(["rev-parse", "--verify", tracking], target)) return moved
  const installed = checkout.move(head, target)
  if (!installed) return { ...dirty, paths: checkout.inWay }
  try {
    // Finish at the exact commit Git installed, even if another fetch has
    // since advanced the tracking ref. A later pull can fast-forward from there.
    if (stillAt(head)) git(["update-ref", "--no-deref", "-m", "desk: follow published Crew cards", ref, target, head], undefined, local)
    if (stillAt(target)) {
      if (!clean(target) || !matches(["rev-parse", "--verify", tracking], target)) return moved
      if (proof.retire) retireCrewReplays(git, proof.retire)
      return { state: "caught_up", ...(published === "settled" ? { settled: head } : { followed: head }) }
    }
    // A competing commit won the branch. The same two-tree check leaves edits
    // in place and refuses to overwrite a changed index or a working file.
    const winner = git(["rev-parse", "--verify", "HEAD"], undefined, local).stdout.trim()
    if (OBJECT_ID.test(winner) && stillAt(winner)) checkout.move(target, winner, installed)
    return moved
  } finally {
    removeWithRetry(installed.scratch, { recursive: true, force: true })
  }
}

// Only tracked paths being replaced may make way, including through a case alias. A file nobody saved stays: `kept`
// when it already is the incoming one, `inWay` when it is not.
function crewObstacles(top, incoming, deleted, run, written) {
  let modes
  const unsure = []
  const blocked = new Set()
  const kept = new Set()
  const inWay = new Set()
  const permitted = (stat, { mode }) => !stat.isFile() || Boolean(stat.mode & 0o100) === (mode === "100755") || !(modes ??= tracksModes(args => run(args).stdout))
  const already = (absolute, stat, entry) => holdsBlob(absolute, stat, entry.mode, entry.sha) && permitted(stat, entry)
  for (const [file, entry] of incoming) {
    let name = ""
    for (const part of file.split("/")) {
      name = name ? `${name}/${part}` : part
      const absolute = path.join(top, name)
      const stat = lstatSync(absolute, { throwIfNoEntry: false })
      if (!stat) break
      if (stat.isDirectory() && name !== file) continue
      if (stat.isSymbolicLink()) {
        if (name === file && deleted.has(name)) blocked.add(file)
        else if (name === file && already(absolute, stat, entry)) kept.add(file)
        else inWay.add(name)
        break
      }
      if (!stat.isFile() && !stat.isDirectory()) {
        inWay.add(name)
        break
      }
      const old = path.relative(top, realpathSync.native(absolute)).split(path.sep).join("/")
      if (stat.isDirectory()) {
        const others = run(["--literal-pathspecs", "ls-files", "--others", "--directory", "-z", "--", old])
        if (others.status !== 0 || others.error || others.signal || others.stderr) return null
        if (others.stdout || ![...deleted].some(child => child.startsWith(`${old}/`))) {
          // An empty folder is in the way too, and holds no file to name.
          const held = run(["--literal-pathspecs", "ls-files", "--others", "-z", "--", old])
          const files = held.stdout.split("\0").filter(Boolean)
          for (const file of files.length ? files : [old]) inWay.add(file)
          break
        }
      } else if (!deleted.has(old)) {
        // Where the disk takes two spellings for one file, an unsaved one can be the incoming one under another name.
        /* istanbul ignore next -- the disk coverage is measured on tells two spellings apart */
        const itself = name === file && (old === file || run(["--literal-pathspecs", "ls-files", "--others", "-z", "--", old]).stdout !== "")
        if (itself && already(absolute, stat, entry)) kept.add(file)
        else if (itself && entry.mode.startsWith("100") && permitted(stat, entry)) unsure.push({ name: file, old, stat, ...entry })
        else inWay.add(old)
        break
      }
      blocked.add(file)
      break
    }
  }
  const holds = written(unsure)
  for (const found of unsure) {
    if (holds.has(found)) kept.add(found.name)
    else inWay.add(found.old)
  }
  return { blocked, kept, inWay: [...inWay].sort() }
}

function crewPathChanges(changes) {
  if (changes.status !== 0 || changes.error || changes.signal || changes.stderr || changes.stdout.includes("\uFFFD")) return null
  const fields = changes.stdout.split("\0")
  if (fields.pop() !== "" || fields.length % 2) return null
  const names = [], entries = [], deleted = new Set(), incoming = new Map()
  for (let i = 0; i < fields.length; i += 2) {
    const file = fields[i + 1]
    if (file.split("/").some(part => !part || part === "." || part === "..")) return null
    const entry = /^:(000000|100644|100755|120000) (000000|100644|100755|120000) ([0-9a-f]+) ([0-9a-f]+) [ADMT]$/u.exec(fields[i])
    if (!entry || !OBJECT_ID.test(entry[4])) return null
    if (entry[1] !== "000000") deleted.add(file)
    if (entry[2] === "000000") continue
    entries.push(`${entry[2]} ${entry[4]}\t${file}\0`)
    names.push(file)
    incoming.set(file, { mode: entry[2], sha: entry[4] })
  }
  return { names, entries, deleted, incoming }
}

// Linking the converted file is exclusive even if another writer took its
// path during conversion. Never create through a link.
function installCrewFile(top, files, name) {
  let parent = top
  for (const part of name.split("/").slice(0, -1)) {
    parent = path.join(parent, part)
    const stat = lstatSync(parent, { throwIfNoEntry: false })
    if (!stat) mkdirSync(parent)
    else if (!stat.isDirectory()) return false
  }
  const source = path.join(files, name)
  // Some platforms follow a symlink passed to link(). Copy only its link text.
  if (lstatSync(source).isSymbolicLink()) symlinkSync(readlinkSync(source, { encoding: "buffer" }), path.join(top, name))
  else linkSync(source, path.join(top, name))
  unlinkSync(source)
  return true
}

function crewCheckout(git, local, ref, recovering) {
  const layout = git(["rev-parse", "--path-format=absolute", "--show-toplevel", "--absolute-git-dir", "--git-common-dir", "--git-path", "index", "--shared-index-path"], undefined, local)
  const [top, dir, common, index, end, ...extra] = layout.stdout.split(/\r?\n/u)
  if (layout.status !== 0 || layout.error || layout.signal || layout.stderr || /[\0\uFFFD]/u.test(layout.stdout) ||
      end !== "" || extra.length || !path.isAbsolute(top) || dir !== `${top}/.git` || dir !== common || index !== `${dir}/index`) return null
  // Only use a plain, complete index that can be installed by a single rename.
  const special = git(["config", "--get-regexp", "^core\\.(sparsecheckout|splitindex)$", "!^(false|0|no|off)$"], undefined, local)
  if (special.status !== 1 || special.error || special.signal || special.stdout || special.stderr) return null
  const lock = `${index}.lock`
  const ok = result => result.status === 0 && !result.error && !result.signal
  const diff = ["diff-index", "--cached", "--no-renames", "--no-relative", "--ignore-submodules=none"]
  const stamp = file => {
    const stat = lstatSync(path.join(top, file), { bigint: true })
    return `${stat.dev}:${stat.ino}:${stat.ctimeNs}:${stat.mtimeNs}:${stat.size}`
  }
  function move(from, to, rollback = null, interrupted = null) {
    let scratch
    let proposal
    const run = (args, input, view = proposal) => git(["-C", top, ...args], CHECKOUT_TIMEOUT_MS, { ...local, GIT_LFS_SKIP_SMUDGE: "0", GIT_INDEX_FILE: view }, input)
    const prepare = (tree, files, names) => !names.length || (
      ok(run([`--attr-source=${tree}`, "checkout-index", `--prefix=${files}/`, "-z", "--stdin"], `${names.join("\0")}\0`)) &&
      ok(run([`--work-tree=${files}`, `--attr-source=${tree}`, "update-index", "--ignore-missing", "--refresh"])))
    let owned = false
    let restore = ""
    let restoreIndex
    let installed
    try {
      if (!recovering && !rollback && existsSync(path.join(dir, `${ref}.lock`))) return false
      if (recovering && !rollback && deskLock(index)?.kind === "archiving") clearDeadLock(git, index)
      if (!rollback?.release) copyFileSync(index, lock, constants.COPYFILE_EXCL)
      owned = true
      // A Git killed while it used index.lock as its index leaves its own lock beside it. Holding index.lock, and
      // starting no Git until this is gone, means no running Git of Desk's can own that file.
      removeWithRetry(`${lock}.lock`, { force: true })
      copyIndex(index, lock)
      // Compare the copy under Git's lock with the verified draft. An interrupted
      // save can have reached the file but not the index. Only update our copy.
      if (interrupted && !interrupted.current()) return false
      if (interrupted?.entries?.length && !ok(run(["update-index", "-z", "--index-info"], `${interrupted.entries.join("\0")}\0`, lock))) return false
      // A read-only status leaves stale stat entries alone, and read-tree refuses to move such a file.
      // Refresh our locked copy before the proposal is copied from it, so neither holds one.
      if (!ok(run(["update-index", "--refresh"], undefined, lock))) return false
      scratch = mkdtempSync(path.join(dir, "desk-crew-"))
      const savedIndex = path.join(scratch, "original-index")
      if (interrupted?.entries?.length) {
        copyIndex(index, savedIndex)
        restoreIndex = path.join(scratch, "working-index")
        copyIndex(lock, restoreIndex)
      }
      proposal = path.join(scratch, "index")
      copyIndex(lock, proposal, constants.COPYFILE_EXCL)
      // A failed ref update can undo our own additions only if the branch
      // stayed put and no writer replaced or edited a file we created.
      const undo = rollback?.from === to
      if (undo && rollback.files.some(([name, before]) => stamp(name) !== before)) return false
      if (rollback && !undo) {
        // A competing commit can include new files of its own.
        if (!ok(run([...diff, "--quiet", "--diff-filter=AD", to, "--"])) ||
            !unchanged(args => run(args)) ||
            untrackedInWay(git, from, to, { ...local, GIT_LFS_SKIP_SMUDGE: "0", GIT_INDEX_FILE: proposal })?.lost.length !== 0 ||
            !ok(run(["read-tree", "-m", "-u", from, to]))) return false
      } else {
        if (!ok(run([...diff, "--quiet", from, "--"]))) return false
        const changes = crewPathChanges(run([...diff, "-R", "--raw", "--no-abbrev", "-z", to, "--"]))
        if (!changes) return false
        const { names, entries, deleted, incoming } = changes
        const obstacles = crewObstacles(top, incoming, deleted, run, files => alreadyWritten((args, input) => {
          const read = git(["-C", top, ...args], CHECKOUT_TIMEOUT_MS, { ...local, GIT_LFS_SKIP_SMUDGE: "0", GIT_INDEX_FILE: proposal }, input, true)
          return ok(read) ? Buffer.from(read.stdout) : null
        }, top, to, files))
        if (!obstacles) return false
        checkout.inWay = obstacles.inWay
        if (obstacles.inWay.length) return false
        const { blocked, kept } = obstacles
        // Prepare both directions while the original files are still in place.
        // A deletion-only update needs conversion and linking only on rollback.
        const originals = path.join(scratch, "originals")
        const files = undo ? rollback.originals : path.join(scratch, "files")
        if (!undo && (names.length || deleted.size)) {
          linkSync(proposal, path.join(scratch, "probe"))
          if (!prepare(from, originals, [...deleted])) return false
        }
        const dropping = files => [...files].map(file => `0 ${"0".repeat(from.length)}\t${file}\0`).join("")
        const drops = dropping(deleted)
        if (drops && !ok(run(["update-index", "-z", "--index-info"], drops))) return false
        const retained = run(["write-tree"])
        if (!ok(retained) || !OBJECT_ID.test(retained.stdout.trim())) return false
        if (names.length && !ok(run(["update-index", "-z", "--index-info"], entries.join("")))) return false
        if (!ok(run([...diff, "--quiet", to, "--"]))) return false
        if (!undo && !prepare(to, files, names)) return false
        if (recovering && !undo && [...deleted].some(file => !sameCrewBytes(top, originals, file))) return false
        // Only Git may remove tracked files, after comparing them with the
        // original index under its lock. Install unused paths before replacements.
        restore = [...deleted].map(file => `${file}\0`).join("")
        let before = from
        // A file that was already there before the update stays when the update is undone.
        if (undo && rollback.kept.size) {
          if (!ok(run(["update-index", "-z", "--index-info"], dropping(rollback.kept), lock))) return false
          const without = run(["write-tree"], undefined, lock)
          if (!ok(without) || !OBJECT_ID.test(without.stdout.trim())) return false
          before = without.stdout.trim()
        }
        if (interrupted && !interrupted.current()) return false
        if (restore && !ok(run(["read-tree", "-m", "-u", before, retained.stdout.trim()], undefined, lock))) return false
        const stamps = new Map()
        for (const file of [...names.filter(name => !blocked.has(name) && !kept.has(name)), ...blocked]) {
          const source = lstatSync(path.join(files, file), { bigint: true })
          if (!installCrewFile(top, files, file)) return false
          const installedStamp = stamp(file)
          if (source.isSymbolicLink() ? !lstatSync(path.join(top, file)).isSymbolicLink() : !installedStamp.startsWith(`${source.dev}:${source.ino}:`)) return false
          stamps.set(file, installedStamp)
        }
        for (const [file, before] of stamps) if (stamp(file) !== before) return false
        if (!rollback) installed = { from, files: [...stamps], kept, originals, scratch, savedIndex: interrupted?.entries?.length ? savedIndex : null }
      }
      renameSync(undo && rollback.savedIndex ? rollback.savedIndex : proposal, index)
      restore = ""
      if (installed) scratch = null
      // Explicit recovery keeps index.lock until Git has committed or aborted
      // the prepared ref transaction, including any guarded reversal.
      if (recovering && installed) installed.release = () => unlinkSync(lock)
      return installed ?? true
    } catch {
      if (restore && installed?.savedIndex) {
        // If the index rename failed, make room for the originals only where
        // the files still have the identity and timestamps we installed.
        for (const [name, before] of installed.files) {
          const file = path.join(top, name)
          if (lstatSync(file, { throwIfNoEntry: false })?.isFile() && stamp(name) === before) unlinkSync(file)
        }
      }
      return false
    } finally {
      if (owned) {
        // Restore displaced tracked files only where the path is still free.
        // Never delete a partial write: someone may already have edited it.
        try {
          if (restore) git(["-C", top, `--attr-source=${from}`, "checkout-index", "-z", "--stdin"], CHECKOUT_TIMEOUT_MS, { ...local, GIT_LFS_SKIP_SMUDGE: "0", ...(restoreIndex && { GIT_INDEX_FILE: restoreIndex }) }, restore)
          if (scratch) removeWithRetry(scratch, { recursive: true, force: true })
        } finally {
          if (!installed?.release && !rollback?.release) unlinkSync(lock)
        }
      }
    }
  }
  // `inWay` names the files that stopped the last move.
  const checkout = { top, move, inWay: [] }
  return checkout
}

// ---------------------------------------------------------------------------
// Admission-refusal isolation and partial-delivery checkpoints (#2496).
// ---------------------------------------------------------------------------

function treeEntryOf(git, commit, filePath) {
  const listed = git(["ls-tree", "--full-tree", "-z", commit, "--", filePath])
  if (listed.status !== 0 || listed.error || listed.signal) return { ok: false, entry: null, command: "git ls-tree", failure: listed }
  const record = listed.stdout.split("\0").find((line) => line.endsWith(`\t${filePath}`))
  if (record === undefined) return { ok: true, entry: null }
  const [mode, type, sha] = record.split("\t")[0].split(" ")
  return { ok: true, entry: { mode, type, sha } }
}

function sameTreeEntry(a, b) {
  if (a === null || b === null) return a === b
  return a.mode === b.mode && a.sha === b.sha && a.type === b.type
}

function diffNameOnly(git, from, to) {
  const result = git(["diff-tree", "-r", "--name-only", "--no-renames", "--no-relative", "-z", from, to])
  if (result.status !== 0) return null
  return result.stdout.split("\0").filter((file) => file !== "")
}

function treeEntriesMap(git, treeish, filePaths) {
  const entries = new Map()
  for (const filePath of filePaths) {
    const read = treeEntryOf(git, treeish, filePath)
    if (!read.ok) return null
    entries.set(filePath, read.entry)
  }
  return entries
}

function buildTreeWithOverrides({ topGit, gitDir, baseCommit, overrides }) {
  const indexFile = path.join(gitDir, `desk-isolate-index-${process.pid}-${randomBytes(6).toString("hex")}`)
  const indexGit = (args, timeout = GIT_TIMEOUT_MS) => topGit(args, timeout, { GIT_INDEX_FILE: indexFile })
  try {
    const read = indexGit(["read-tree", baseCommit])
    if (read.status !== 0 || read.error || read.signal) return { ok: false, command: "git read-tree", failure: read }
    for (const { path: filePath, entry } of overrides) {
      const step = entry === null
        ? indexGit(["update-index", "--force-remove", "--", filePath])
        : indexGit(["update-index", "--add", "--cacheinfo", entry.mode, entry.sha, filePath])
      if (step.status !== 0 || step.error || step.signal) return { ok: false, command: "git update-index", failure: step }
    }
    const written = indexGit(["write-tree", "--missing-ok"])
    const tree = written.stdout.trim()
    if (written.status !== 0 || written.error || written.signal || !OBJECT_ID.test(tree)) return { ok: false, command: "git write-tree", failure: written }
    return { ok: true, tree }
  } finally {
    rmSync(indexFile, { force: true })
  }
}

// `git commit-tree` can write the commit before it times out, and even exit 0 (#4181, #4195). Asking again is safe because it
// moves no branch, even if the second try makes a commit with another ID.
function commitTree(git, args, env) {
  const first = git(["commit-tree", ...args], undefined, env)
  return first.error?.code === "ETIMEDOUT" ? { ...git(["commit-tree", ...args], CHECKOUT_TIMEOUT_MS, env), retried: true } : first
}

function commitTreeOn({ topGit, tree, parent, subject, source, unread }) {
  const date = sourceDate(topGit, parent, source, unread)
  // Node leaves an undefined variable out, so Git then uses the time now.
  const created = commitTree(topGit, [tree, "-p", parent, "-m", subject], { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date })
  const sha = created.stdout.trim()
  return created.status === 0 && !created.error && !created.signal && OBJECT_ID.test(sha)
    ? { ok: true, commit: sha }
    : { ok: false, command: "git commit-tree", failure: created }
}

function preparationFailure(failed, error, step, extra) {
  return failed.failure.error?.code === "ETIMEDOUT"
    ? failedState("deadline", `Run the push again: ${failed.command} timed out while ${step}; nothing was published`, extra)
    : failedState("replay_failed", error, extra)
}

function validQuarantineCheckpoint(git, quarantine, head, onto) {
  if (quarantine === null || typeof quarantine !== "object") return false
  if (!OBJECT_ID.test(String(quarantine.base_head)) || !OBJECT_ID.test(String(quarantine.remote_tip))) return false
  if (!Array.isArray(quarantine.paths) || quarantine.paths.length === 0 || !Array.isArray(quarantine.withheld_commits)) return false
  return git(["cat-file", "-e", `${quarantine.base_head}^{commit}`]).status === 0 &&
    git(["merge-base", "--is-ancestor", quarantine.base_head, head]).status === 0 &&
    git(["merge-base", "--is-ancestor", quarantine.remote_tip, onto]).status === 0
}

// Parses `git log --no-walk=unsorted --no-relative -z --format=COMMIT:%H` with `--name-status` (or `--name-only`)
// into a Map<sha, Array<{ status, path, oldPath? }>> in a single Git process (and via `--stdin` for Windows argv limits).
function parseCommitStatusLogZ(stdout, nameOnly = false) {
  const byCommit = new Map()
  const tokens = stdout.split("\0")
  let current = null
  for (let i = 0; i < tokens.length; ) {
    const raw = tokens[i]
    if (raw === "") { i += 1; continue }
    const cleaned = raw.replace(/^\n/u, "")
    if (cleaned.startsWith("COMMIT:")) {
      current = []
      byCommit.set(cleaned.slice("COMMIT:".length), current)
      i += 1
      continue
    }
    if (nameOnly) {
      current.push(cleaned)
      i += 1
    } else if (cleaned.startsWith("R") || cleaned.startsWith("C")) {
      current.push({ status: cleaned[0], oldPath: tokens[i + 1], path: tokens[i + 2] })
      i += 3
    } else {
      current.push({ status: cleaned[0], path: tokens[i + 1] })
      i += 2
    }
  }
  return byCommit
}

function partitionDeliveredCommits({ topGit, candidateCommits, quarantinedPaths, baseRef, head }) {
  const quarantinedSet = new Set(quarantinedPaths)
  const followSet = new Set()
  for (const filePath of quarantinedSet) {
    const history = topGit(["log", "--follow", "--format=%H", "--no-merges", `${baseRef}..${head}`, "--", filePath])
    if (history.status !== 0) return { deliveredCommits: [], withheldCommits: [...candidateCommits] }
    for (const sha of lines(history.stdout)) followSet.add(sha)
  }
  const touchedLog = candidateCommits.length === 0
    ? { status: 0, stdout: "" }
    : topGit(["log", "--no-walk=unsorted", "--no-merges", "--no-renames", "--name-only", "--no-relative", "-z", "--format=COMMIT:%H", "--stdin"], GIT_TIMEOUT_MS, {}, `${candidateCommits.join("\n")}\n`)
  if (touchedLog.status !== 0) return { deliveredCommits: [], withheldCommits: [...candidateCommits] }
  const touchedByCommit = parseCommitStatusLogZ(touchedLog.stdout, true)
  const deliveredCommits = []
  const withheldCommits = []
  for (const commit of candidateCommits) {
    const files = touchedByCommit.get(commit)
    if (!files || followSet.has(commit) || files.some((file) => quarantinedSet.has(file))) withheldCommits.push(commit)
    else deliveredCommits.push(commit)
  }
  return { deliveredCommits, withheldCommits }
}

function buildBlockingEntries(refusals) {
  return refusals.map(({ path: filePath, reason }) => {
    const attr = attributeDeskPath(filePath)
    return {
      path: attr.path,
      task: attr.task,
      ...(attr.desk ? { desk: attr.desk } : {}),
      ...(attr.archived ? { archived: true } : {}),
      ...(reason ? { reason } : {}),
    }
  })
}

function admissionDiagnosticBody({ blocking, partial = false, deliveredPathsCount = 0, extra = "" }) {
  const summary = formatBlockingSummary(blocking, { includeReason: true })
  const body = partial
    ? `Desk published ${deliveredPathsCount} admissible path(s), while withheld refused path(s) remain only on this local checkout: ${summary}`
    : `admission guard refused publication (withheld files remain only on this local checkout): ${summary}`
  return extra ? `${body} (${extra})` : body
}

function admissionDiagnostic({ root, blocking, partial = false, deliveredPathsCount = 0, extra = "" }) {
  const tasks = owningTasksOf(blocking)
  const fixTarget = tasks.length > 0 ? `the blocking path(s) in ${tasks.join(", ")}` : "the blocking path(s)"
  const body = admissionDiagnosticBody({ blocking, partial, deliveredPathsCount, extra })
  return `Resolve ${fixTarget}, then run ${publicationRecovery(root)}: ${body}`
}

// Two workers can finish recording in the opposite order to their pushes. Keep the
// later local head, but remove what the later push proved was published.
export function withoutPublished({ root, git, kept, other, tracking, caughtUp, delivered }) {
  const { quarantine } = kept
  const tip = [other?.remote_tip, tracking].filter(Boolean).reduce((newest, next) => isAncestor(git, newest, next) ? next : newest, quarantine.remote_tip)
  const published = new Set()
  const paths = quarantine.paths.flatMap((item) => {
    const remote = treeEntryOf(git, tip, item.path)
    const saved = treeEntryOf(git, quarantine.base_head, item.path)
    if (caughtUp || (remote.ok && saved.ok && sameTreeEntry(remote.entry, saved.entry))) {
      published.add(item.path)
      return []
    }
    // Only the peer's published tree can establish its baseline. A subsequent
    // upstream edit (including a deletion) still has to be reconciled against it.
    const release = other && isAncestor(git, quarantine.remote_tip, other.remote_tip) &&
      !other.paths.some(entry => entry.path === item.path) &&
      exactReleasedEntry(git, { candidate: other.remote_tip, base_head: other.base_head }, item.path)
    return [release ? { ...item, onto_entry: release.entry } : item]
  })
  const left = kept.paths.filter((file) => !published.has(file))
  const blocking = kept.blocking.filter((entry) => !published.has(entry.path))
  const { deliveredCommits, withheldCommits } = partitionDeliveredCommits({
    topGit: git, candidateCommits: quarantine.withheld_commits.filter(id => !delivered.includes(id)),
    quarantinedPaths: left, baseRef: tip, head: quarantine.base_head,
  })
  const diagnostic = { root, blocking, partial: true, deliveredPathsCount: kept.last_delivered_paths_count }
  return {
    ...kept,
    quarantine: paths.length > 0 ? { ...quarantine, remote_tip: tip, paths, withheld_commits: withheldCommits } : null,
    deliveredCommits,
    paths: left,
    blocking,
    ...(left.length > 0
      ? { error: admissionDiagnostic(diagnostic), error_detail: admissionDiagnosticBody(diagnostic) }
      : { partial_delivery: false, blocked: false, reason: null, error: null, error_detail: null }),
  }
}

function pushCandidate({ git, spawnGit, root, paths, upstream, policy, candidateHead, onto, fastForward, merged = false, publicationClock, env, reserved = false, overtaken }) {
  if (policy !== null) {
    const cancelled = Symbol("peer published before the contribution branch push")
    let started = false
    try {
      const published = publishPullRequest({
        git: (args, timeout, ...rest) => {
          if (args[0] !== "push") return git(args, timeout, ...rest)
          if (!started && overtaken(onto)) throw cancelled
          started = true
          return tracedPush(paths, git, args, timeout, ...rest)
        },
        spawnGit, root, upstream, head: candidateHead, onto, policy, clock: publicationClock,
        track: savesFor({ root, env, now: Date.now }),
      })
      return { ok: true, target: published.head, publication: published.receipt }
    } catch (error) {
      if (error === cancelled) return { superseded: true }
      if (error.requalify === true) return { ok: false, requalify: true, error }
      if (error.pushRefused === true) {
        return {
          ok: false, pushRefused: true, hookRefused: error.hookRefused, byHook: error.byHook, hookUnsure: error.hookUnsure, stderr: error.pushStderr, pushTo: error.pushTo,
          pushCandidate: error.pushCandidate, pushOnto: error.pushOnto, error,
        }
      }
      return { ok: false, pushRefused: false, error }
    }
  }
  const refspec = `${candidateHead}:${upstream.merge}`
  const flags = merged || reserved ? ["--porcelain"] : []
  const pushEnv = { ...lfsSkipEnv(git, onto, candidateHead), ...(merged || reserved ? { LC_ALL: "C" } : {}) }
  if (overtaken(onto)) return { superseded: true }
  const push = (run, dry = false) => {
    const result = tracedPush(paths, run, ["push", "--quiet", ...(dry ? ["--dry-run"] : []), ...flags, upstream.remote, refspec], git.networkTimeout, pushEnv)
    if (!result.signal && !result.error) return result
    // A timeout can come with exit zero. Only the remote can confirm that a direct push made it.
    if (!dry && !merged && !reserved && result.error?.code === "ETIMEDOUT" &&
        pushLanded(args => run(args, git.networkTimeout), upstream.remote, upstream.merge, candidateHead) === "landed")
      return { ...result, status: 0 }
    return { ...result, status: null }
  }
  let pushed = push(git)
  // The hook runs before anything is sent, so what it printed says nothing about the remote.
  let refRace = !pushed.hookRefused && lostRefRace(pushed, candidateHead, upstream)
  // Strict local admission refusals must be recognized BEFORE generic prose classification so path words such as
  // `conflict`, `diverg`, or `timed out` never suppress isolation or invoke an unnecessary working-tree push retry.
  let structuredRefusal = pushed.status !== null && hasStructuredAdmissionRefusal(pushed.stderr)
  // A repository's own pre-push hook tests the tree it runs in, and the shared checkout can lack commits already on the remote (#1680) or
  // hold edits nobody has saved. So a refusal there is only a reason to ask about the saves as they would land; that answer counts.
  let judged = {}
  if (!structuredRefusal && (pushed.hookRefused || (pushed.status !== 0 && !fastForward && !refRace && !pushed.hookStopped && refusedByHook(pushed)))) {
    const landed = pushAsLanded({ git, spawnGit, paths, candidateHead, push })
    judged = landed.pushed ? { rebuilt: true } : { unjudged: landed.unjudged === true }
    // A refusal Desk can't place could be one that passes, such as a service that wasn't up yet, so it counts once it has happened twice.
    const retry = landed.pushed ?? { ...pushed, hookUnsure: pushed.hookUnsure || landed.unsure === true }
    // A refusal on the second connection says nothing about the first, unless the hook ended that one before anything was sent.
    if (reserved && retry.status !== 0) {
      const answer = pushed.hookRefused ? { pushed: retry, hookRefused: retry.hookRefused, pushCandidate: candidateHead } : { pushed, hookRefused: false }
      return { ok: false, ...answer, byHook: answer.hookRefused, hookUnsure: retry.hookUnsure, ...judged }
    }
    pushed = retry
    refRace = !pushed.hookRefused && lostRefRace(pushed, candidateHead, upstream)
    structuredRefusal = pushed.status !== null && hasStructuredAdmissionRefusal(pushed.stderr)
  }
  if (pushed.status === 0) {
    // A push from the private repository leaves the checkout's own record of the remote where it was.
    if (judged.rebuilt) git(["update-ref", upstream.tracking, candidateHead, onto])
    return { ok: true, target: candidateHead, publication: null }
  }
  const { hookRefused } = pushed
  const isHookRefusal = structuredRefusal || hookRefused || (pushed.status !== null && !refRace && refusedByHook(pushed))
  return { ok: false, pushRefused: isHookRefusal, hookRefused, byHook: hookRefused, hookUnsure: pushed.hookUnsure, ...judged, refRace, stderr: pushed.stderr, pushCandidate: candidateHead, pushOnto: onto, pushed }
}

/**
 * Shared publication gate for EVERY synthetic tree-collapsed outgoing candidate (`builtIso`, `repairedCommit`,
 * and `activeQuarantine` `collapsed`). For PRs, isolated pushes and releases of previously withheld paths, persists the receipt
 * BEFORE pushing (failing closed without evicting when `MAX_PENDING_ISOLATIONS` is full) and clears it ONLY on
 * confirmed nonpublication (`pushRefused` with non-null exit or explicit `beforePush: true`), retaining it on
 * uncertain post-push/readback/timeout outcomes.
 */
function publishSyntheticCandidate({
  git, spawnGit, root, paths, upstream, policy, candidateHead, onto, publicationClock, env, pendingEntry, overtaken,
}) {
  // Two workers can build the same candidate. A refusal only rules out this attempt.
  const attempt = pendingEntry.asked_at || pendingEntry.released_paths?.length > 0 ? randomBytes(12).toString("hex") : undefined
  const record = policy !== null || attempt !== undefined
  if (record) {
    const recorded = recordPendingIsolation({ root, env, entry: pendingEntry, attempt })
    if (!recorded.ok) {
      const detail = recorded.reason === "cap_full"
        ? `Desk already tracks ${recorded.count}/${recorded.limit} unresolved publication receipt(s) and will not evict them before publishing a new candidate`
        : "Desk could not persist the publication receipt before pushing"
      const beforeRetry = recorded.reason !== "cap_full"
        ? "restoring write access to Desk's sync record"
        : policy === null ? "reconciling the recorded publications with upstream" : "closing or merging the waiting publication pull requests"
      return {
        ok: false,
        capBlocked: true,
        error: { code: "deliver_pending_receipt_cap", message: `Run ${publicationRecovery(root)} after ${beforeRetry}: ${detail}` },
      }
    }
  }
  const res = pushCandidate({
    git, spawnGit, root, paths, upstream, policy, candidateHead, onto,
    fastForward: false, publicationClock, env, overtaken,
  })
  if (!res.ok && record && (res.superseded || res.pushRefused === true || res.refRace === true || (policy !== null && confirmedUnpublishedError(res.error)))) {
    clearPendingIsolation({ root, env, candidate: candidateHead, attempt })
  }
  return res
}

function promotedMeta(activeQuarantine, promoted) {
  const retire = promoted?.candidates ?? []
  const quarantineField = promoted?.cleared === true
    ? { quarantine: null }
    : activeQuarantine !== null
      ? { quarantine: activeQuarantine }
      : {}
  return {
    ...quarantineField,
    ...(promoted ? { promoted } : {}),
    ...(retire.length > 0 ? { retire_pending: retire } : {}),
  }
}

function failedState(reason, detail, extra) {
  return { state: "failed", reason, error: detail, delivered: [], skipped: [], ...extra }
}

function postFetchReadFailure(failure, extra) {
  return failedState("pending_unreadable", scrubGitFailureDetail(failure), {
    ...extra, fetched: true, retried: failure.retried, pendingReadTimedOut: failure.code === "ETIMEDOUT",
  })
}

function withRecovery(message, root) {
  return message.includes("Fix:") ? message : [message, `Fix: run ${publicationRecovery(root)}`].join(". ")
}

// A hook can print anything, so only what it says in the admission guard's own format is repeated.
function refusalSummary(push) {
  return push.byHook && !hasStructuredAdmissionRefusal(push.stderr) ? "the pre-push hook then refused the rest without naming a path" : summarizePushFailure(push.stderr)
}

function unisolatableAdmissionError({ policy, initial, root }) {
  if (policy !== null) return withRecovery(initial.error.message, root)
  const detail = refusalSummary(initial)
  return `Inspect the admission guard refusal, then run ${publicationRecovery(root)}: ${detail}`
}

function isolationFailed({ reason, paths, blocking, error, errorDetail, policy, activeQuarantine, skipped, promoted, publication = null }) {
  const mergedPaths = [...new Set([...paths, ...skipped.flatMap((skip) => skip.paths)])]
  return failedState(reason, error, {
    paths: mergedPaths, blocking, skipped,
    ...(errorDetail ? { error_detail: errorDetail } : {}),
    ...(policy !== null ? { publication } : {}),
    ...promotedMeta(activeQuarantine, promoted),
  })
}

function deliveredResult({ git, topGit, spawnGit, root, env, upstream, head, target, delivered, skipped, publication = null, activeQuarantine, promoted, retirePending }) {
  const checkout = skipped.length === 0 ? followsUpstream({ root, env, spawnGit, delivered, git, upstream, head, target }) : behindSkipped(git, head, target)
  const mergedRetire = skipped.length === 0 ? confirmedMergedReceipts({ topGit, root, env, head, target }) : []
  const retire = [...new Set([...(promoted?.candidates ?? []), ...(retirePending ?? []), ...mergedRetire])]
  return {
    state: "delivered", delivered, skipped, checkout,
    ...(publication ? { publication } : {}),
    ...(activeQuarantine !== null || promoted?.cleared === true ? { quarantine: null } : {}),
    ...(promoted ? { promoted } : {}),
    ...(retire.length > 0 ? { retire_pending: retire } : {}),
  }
}

function closeAbandoned({ spawnGit, root, env, abandoned, target, branch, publication }) {
  const closedCandidates = []
  for (const item of abandoned) {
    const closed = closeSaved({ spawnGit, root, env, url: item.url, comment: abandonedComment({ target, branch, publication }) })
    if (closed && item.candidate !== null) {
      // Replacement is already merged on upstream and this abandoned PR is confirmed closed on GitHub.
      clearPendingIsolation({ root, env, candidate: item.candidate })
      closedCandidates.push(item.candidate)
    }
  }
  return closedCandidates
}

function failedPublication({ root, error, activeQuarantine, promoted }) {
  return failedState("publication_blocked", withRecovery(error.message, root), {
    publication: error.publication ?? null,
    ...promotedMeta(activeQuarantine, promoted),
  })
}

// Parses `git diff-tree -r -M --name-status -z` NUL-delimited records into `{ status, path, oldPath? }`.
function parseNameStatusZ(stdout) {
  const tokens = stdout.split("\0")
  const records = []
  for (let i = 0; i < tokens.length; ) {
    const status = tokens[i]
    if (!status) break
    if (status.startsWith("R") || status.startsWith("C")) {
      records.push({ status: status[0], oldPath: tokens[i + 1], path: tokens[i + 2] })
      i += 3
    } else {
      records.push({ status: status[0], path: tokens[i + 1] })
      i += 2
    }
  }
  return records
}

function addCoupledEdge(edges, from, target, reason) {
  const list = edges.get(from) ?? []
  list.push({ target, reason })
  edges.set(from, list)
}

/**
 * Expands `quarantinedMap` via seed-attributed BFS over ALL graph nodes (independent of final-tree membership so
 * intermediate paths like `old/workbench.html` in `spec.md -> old/workbench.html -> moved-track/workbench.html`
 * are never pruned before traversal). Only changed targets (`fullChangedSet`) are materialized into `quarantinedMap`
 * and persisted as direct `refusedSeed -> target` transitive couplings.
 */
function expandCoupledPaths({ topGit, effectiveOnto, candidateHead, inspectCommits, priorCouplings, quarantinedMap, fullChangedSet }) {
  const edges = new Map()
  for (const edge of priorCouplings) addCoupledEdge(edges, edge.from, edge.to, edge.reason)
  const agg = topGit(["diff-tree", "-r", "-M", "--name-status", "--no-relative", "-z", effectiveOnto, candidateHead])
  if (agg.status !== 0) return { ok: false, couplings: [] }
  for (const rec of parseNameStatusZ(agg.stdout)) {
    if (rec.status === "R") {
      addCoupledEdge(edges, rec.path, rec.oldPath, `source of refused rename to ${rec.path}`)
      addCoupledEdge(edges, rec.oldPath, rec.path, `destination of refused rename from ${rec.oldPath}`)
    }
  }
  if (inspectCommits.length > 0) {
    const perCommitLog = topGit(["log", "--no-walk=unsorted", "--no-merges", "-M", "--name-status", "--no-relative", "-z", "--format=COMMIT:%H", "--stdin"], GIT_TIMEOUT_MS, {}, `${inspectCommits.join("\n")}\n`)
    if (perCommitLog.status !== 0) return { ok: false, couplings: [] }
    for (const recs of parseCommitStatusLogZ(perCommitLog.stdout).values()) {
      const unpairedDeletes = []
      const unpairedAdds = []
      const addsOrMods = []
      for (const rec of recs) {
        if (rec.status === "R") {
          addCoupledEdge(edges, rec.path, rec.oldPath, `source of refused rename to ${rec.path}`)
          addCoupledEdge(edges, rec.oldPath, rec.path, `destination of refused rename from ${rec.oldPath}`)
          addsOrMods.push(rec.path)
        } else if (rec.status === "D") {
          unpairedDeletes.push(rec.path)
        } else {
          addsOrMods.push(rec.path)
          if (rec.status === "A") unpairedAdds.push(rec.path)
        }
      }
      // Same-commit unpaired deletions (not paired with an allowed rename under `-M`) are conservatively withheld
      // when that commit introduces/modifies a refused path, preventing data loss on 0%-similarity rewritten moves.
      for (const p of addsOrMods) {
        for (const del of unpairedDeletes) {
          addCoupledEdge(edges, p, del, `deletion coupled with refused path ${p}`)
        }
      }
      // Same-folder or same-basename unpaired additions in a commit that deletes a refused/pinned path are withheld to avoid duplicating rewritten moves.
      for (const del of unpairedDeletes) {
        const delDir = path.posix.dirname(del)
        const delBase = path.posix.basename(del)
        for (const add of unpairedAdds) {
          if (path.posix.dirname(add) === delDir || path.posix.basename(add) === delBase) {
            addCoupledEdge(edges, del, add, `addition coupled with refused deletion of ${del}`)
          }
        }
      }
    }
  }
  const couplings = []
  const seeds = [...quarantinedMap.keys()]
  for (const seed of seeds) {
    const visited = new Set([seed])
    const queue = [seed]
    for (let i = 0; i < queue.length; i += 1) {
      const from = queue[i]
      for (const { target, reason } of edges.get(from) ?? []) {
        if (visited.has(target)) continue
        visited.add(target)
        queue.push(target)
        if (!fullChangedSet.has(target)) continue
        couplings.push({ from: seed, to: target, reason })
        if (!quarantinedMap.has(target)) quarantinedMap.set(target, { path: target, reason })
      }
    }
  }
  return { ok: true, couplings }
}

const isAncestor = (topGit, older, newer) => topGit(["merge-base", "--is-ancestor", older, newer]).status === 0

const sortedUnique = (list) => [...new Set(list)].sort()

function publishedIsolationTip(git, entry, onto) {
  if (!entry.released_paths?.length) return isAncestor(git, entry.candidate, onto) ? entry.candidate : null
  const ancestor = (from, to) => git(["--no-replace-objects", "merge-base", "--is-ancestor", from, to]).status === 0
  if (ancestor(entry.candidate, onto)) return entry.candidate
  if (OBJECT_ID.test(entry.merge) && ancestor(entry.merge, onto) &&
      ancestor(entry.onto, entry.merge) && ancestor(entry.onto, entry.candidate) &&
      publishedChangesMatch(git, entry.onto, entry.candidate, entry.merge)) return entry.merge
  return null
}

function semanticReceiptKey(entry) {
  const qPaths = entry.quarantine_paths
    .map((p) => ({ path: p.path, onto_entry: p.onto_entry ?? null }))
    .sort((a, b) => a.path.localeCompare(b.path))
  const couplings = (entry.couplings ?? [])
    .map((c) => `${c.from}\0${c.to}`)
    .sort()
  return JSON.stringify({
    base_head: entry.base_head,
    quarantine_paths: qPaths,
    withheld_commits: sortedUnique(entry.withheld_commits),
    delivered: sortedUnique(entry.delivered),
    skipped_commits: sortedUnique(entry.skipped_commits),
    couplings,
    released_paths: sortedUnique(entry.released_paths ?? []),
  })
}

// Strict ancestry partial order: `b` strictly subsumes `a` iff `b.base_head` strictly descends from `a.base_head`,
// or they share `base_head` and `b.tip` strictly descends from `a.tip`.
function strictlySubsumes(topGit, b, a) {
  if (a.base_head !== b.base_head) return isAncestor(topGit, a.base_head, b.base_head)
  return a.tip !== b.tip && isAncestor(topGit, a.tip, b.tip)
}

/**
 * Purely read-only ancestry-maximal discovery of merged pending synthetic-candidate receipts.
 * Collapses semantic duplicates ONLY when `base_head`, `quarantine_paths` (including `onto_entry`),
 * `withheld_commits`, `delivered`, `skipped_commits`, `couplings`, and released paths are identical.
 * Fails closed (`state: "ambiguous"`) when >=2 genuinely incomparable maximal classes exist, leaving all
 * receipts untouched; otherwise promotes the unique maximal class and returns ONLY chosen + equivalent +
 * strictly subsumed merged candidates for atomic retirement in `sync-worker.js`.
 */
function promotePendingIsolation({ topGit, pending, head, activeQuarantine }) {
  const eligible = pending.filter((entry) => {
    if (!entry.tip) return false
    if (!isAncestor(topGit, entry.base_head, head)) return false
    if (activeQuarantine !== null) {
      if (!isAncestor(topGit, activeQuarantine.base_head, entry.base_head)) return false
      if (entry.base_head === activeQuarantine.base_head && isAncestor(topGit, entry.tip, activeQuarantine.remote_tip)) return false
    }
    return true
  })
  if (eligible.length === 0) return { state: "none" }

  const maximal = eligible.filter((a) => !eligible.some((b) => strictlySubsumes(topGit, b, a)))
  const classes = new Map()
  for (const entry of maximal) {
    const key = semanticReceiptKey(entry)
    const group = classes.get(key) ?? []
    group.push(entry)
    classes.set(key, group)
  }
  if (classes.size > 1) {
    return { state: "ambiguous", ambiguous: [...classes.values()].map((group) => group[0]) }
  }

  const [, winnerGroup] = [...classes.entries()][0]
  const winner = winnerGroup[0]
  // Selectively retire ONLY chosen, semantically equivalent merged duplicates, and strictly subsumed merged receipts.
  const retireEntries = pending.filter((item) => {
    if (winnerGroup.some((w) => w.candidate === item.candidate)) return true
    if (!item.tip) return false
    if (!isAncestor(topGit, item.base_head, winner.base_head)) return false
    if (item.base_head !== winner.base_head) return true
    return isAncestor(topGit, item.tip, winner.tip)
  })
  const mergedDelivered = [...new Set([...winner.delivered, ...retireEntries.flatMap((item) => item.delivered)])]
  const remainingPaths = [...winner.quarantine_paths]
  if (winner.base_head !== head) {
    for (const file of winner.released_paths ?? []) {
      const entry = exactReleasedEntry(topGit, winner, file)
      if (!entry?.ok) continue
      const current = treeEntryOf((args) => topGit(["--no-replace-objects", ...args]), head, file)
      if (!current.ok || !sameTreeEntry(current.entry, entry.entry)) remainingPaths.push({ path: file, onto_entry: entry.entry })
    }
  }
  const cleared = remainingPaths.length === 0
  return {
    state: "promoted",
    winner,
    promoted: {
      delivered: mergedDelivered,
      delivered_paths_count: winner.delivered_paths.length,
      paths: winner.paths,
      blocking: winner.blocking,
      partial: winner.quarantine_paths.length > 0,
      cleared,
      candidates: retireEntries.map((item) => item.candidate),
    },
    quarantine: cleared ? null : {
      base_head: winner.base_head,
      remote_tip: winner.tip,
      paths: remainingPaths,
      withheld_commits: winner.withheld_commits,
      skipped_commits: winner.skipped_commits,
      ...(winner.couplings?.length > 0 ? { couplings: winner.couplings } : {}),
    },
  }
}

// An older worker can release a path after a newer worker checkpoints it.
// Only a candidate recorded here before publication and present upstream can
// establish that the exact entry was already sent by this checkout.
function exactReleasedEntry(topGit, receipt, filePath) {
  const original = (args) => topGit(["--no-replace-objects", ...args])
  const sent = treeEntryOf(original, receipt.candidate, filePath)
  const saved = treeEntryOf(original, receipt.base_head, filePath)
  return sent.ok && saved.ok && sameTreeEntry(saved.entry, sent.entry) ? sent : null
}

function releasedEntry(topGit, receipts, filePath) {
  const matches = receipts.filter((receipt) => receipt.released_paths.includes(filePath))
  const latest = matches.find((entry) => matches.every((other) => isAncestor(topGit, other.tip, entry.tip)))
  return latest ? exactReleasedEntry(topGit, latest, filePath) : null
}

const skippedIds = (skipped) => skipped.map((s) => s.commit)

// Confirmed merged receipts subsumed by a full delivery of `head` onto `target` (never unmerged or newer receipts).
export function confirmedMergedReceipts({ topGit, root, env, head, target, pending = readPendingIsolations({ root, env }) }) {
  return (Array.isArray(pending) ? pending : [])
    .filter((item) => OBJECT_ID.test(item?.candidate) && publishedIsolationTip(topGit, item, target) && isAncestor(topGit, item.base_head, head))
    .map((item) => item.candidate)
}

// Reconciles a quarantined path independently modified on upstream (`currentOnto !== ontoBase`) against the complete
// local state `localEntry` (which already incorporates all withheld commits plus all replayed commits).
// Succeeds ONLY on exact equality (`local === remote`), exact local revert (`local === ontoBase`), or an explicit
// full-base three-way `mergeDeskText` on Desk's `MERGEABLE` regular text blobs; every other type/mode/delete-modify
// stays an unresolved conflict with zero lost bytes.
function reconcileRemoteQuarantinedEntry({ topGit, paths, onto, head, filePath, prefix, ontoBase, currentOnto, localEntry, replayedHead, withheld }) {
  if (sameTreeEntry(localEntry, currentOnto) || sameTreeEntry(localEntry, ontoBase)) return { ok: true, overrides: [{ path: filePath, entry: currentOnto }] }
  if (!filePath.startsWith(prefix) || !MERGEABLE.test(filePath)) return { ok: false }
  const isBlob = (entry) => entry !== null && entry.type === "blob"
  if (!isBlob(currentOnto) || !isBlob(localEntry) || currentOnto.mode !== localEntry.mode) return { ok: false }
  if (ontoBase !== null && (!isBlob(ontoBase) || ontoBase.mode !== currentOnto.mode)) return { ok: false }
  const inputs = mergeInputs(topGit, paths.scratch)
  const [base, ours, theirs] = [inputs.read(ontoBase) ?? "", inputs.read(currentOnto), inputs.read(localEntry)]
  if (inputs.failure) return inputs.failure
  if ([base, ours, theirs].some((text) => text.includes("\0"))) return { ok: false }
  const changes = []
  try {
    const saveStepLog = (note, at) => {
      const log = stepLogPath(filePath)
      // An independently withheld log has its own resolution. Never replace it with this card's copy.
      const { ok, entry } = treeEntryOf(topGit, replayedHead, log)
      if (!ok || withheld.some(item => item.path === log)) return false
      if (entry === null) return undefined
      changes.push({ path: log, mode: entry.mode, text: stepLogText(topGit, entry, note, at) })
      return true
    }
    const text = mergeDeskText({
      base, ours, theirs, union: inputs.union, file: filePath, saveStepLog,
      readOrder: () => commitOrder(topGit, filePath, onto, head),
      keepHeader: retainEarlierHeader(topGit, currentOnto, localEntry),
    })
    if (inputs.failure) return inputs.failure
    changes.push({ path: filePath, mode: currentOnto.mode, text })
  } finally {
    rmSync(paths.scratch, { recursive: true, force: true })
  }
  const overrides = []
  for (const { path, mode, text } of changes) {
    if (text === null) return { ok: false }
    const hashed = topGit(["hash-object", "-w", "--stdin"], GIT_TIMEOUT_MS, {}, text)
    const sha = hashed.stdout.trim()
    if (hashed.status !== 0 || !OBJECT_ID.test(sha)) return { ok: false }
    overrides.push({ path, entry: { mode, type: "blob", sha } })
  }
  return { ok: true, overrides }
}

// A quarantine retry rebuilds from the original saves. They do not contain a log entry created
// during replay, so withholding either file would lose that entry or credit a save without it.
function separatesCardHistory(git, head, candidateHead, quarantinedPaths) {
  const paths = new Set()
  for (const file of quarantinedPaths) {
    if (path.posix.basename(file) === "track.md") {
      paths.add(`:(literal)${file}`)
      continue
    }
    if (!["task.md", "log.md"].includes(path.posix.basename(file))) continue
    const folder = path.posix.dirname(file)
    for (const name of ["task.md", "log.md"]) paths.add(`:(literal)${path.posix.join(folder, name)}`)
  }
  if (!paths.size || head === candidateHead) return false
  const diff = git(["diff-tree", "-r", "--no-relative", "--no-renames", "--text", "--name-only", "-z", `-G${EARLIER_EDIT}|${OTHER_EDIT}`, head, candidateHead, "--", ...paths])
  return diff.status !== 0 || diff.error || diff.signal || diff.stdout !== ""
}

function buildIsolatedCommit({ topGit, gitDir, effectiveOnto, head, candidateHead, quarantinedMap, fullChangedSet, expectedEntries, ontoTree, unread }) {
  const quarantinedPaths = [...quarantinedMap.keys()]
  if (separatesCardHistory(topGit, head, candidateHead, quarantinedPaths)) {
    return { state: "inseparable", extra: "Retry the card edit and its log together. Nothing was published" }
  }
  const overrides = []
  if (expectedEntries === null || !OBJECT_ID.test(ontoTree)) return { state: "error", extra: "could not build isolated publication tree safely" }
  for (const filePath of quarantinedPaths) {
    const ontoEntry = treeEntryOf(topGit, effectiveOnto, filePath)
    if (!ontoEntry.ok) return { state: "error", extra: "could not build isolated publication tree safely" }
    overrides.push({ path: filePath, entry: ontoEntry.entry })
  }
  const isolated = buildTreeWithOverrides({ topGit, gitDir, baseCommit: candidateHead, overrides })
  if (!isolated.ok) return { state: "error", extra: "could not build isolated publication tree safely" }
  if (isolated.tree === ontoTree) return { state: "empty" }
  const isolatedChanged = diffNameOnly(topGit, effectiveOnto, isolated.tree)
  const isolatedEntries = isolatedChanged === null ? null : treeEntriesMap(topGit, isolated.tree, isolatedChanged)
  const sound = isolatedChanged !== null && isolatedEntries !== null &&
    isolatedChanged.every((p) => !quarantinedMap.has(p) && fullChangedSet.has(p) && sameTreeEntry(isolatedEntries.get(p), expectedEntries.get(p)))
  if (!sound) return { state: "error", extra: "isolated tree verification failed; nothing was published" }
  const subject = `desk: publish admissible workspace changes (withholding ${quarantinedPaths.length} refused path(s))`
  const commit = commitTreeOn({ topGit, tree: isolated.tree, parent: effectiveOnto, subject, source: candidateHead, unread })
  if (!commit.ok) return { state: "error", extra: "could not create isolated publication commit" }
  return { state: "ok", commit: commit.commit, isolatedChanged }
}

/**
 * Delivers the next batch of local commits to the upstream branch. Never throws. Returns
 * `{ state: "nothing" | "delivered" | "partial" | "superseded" | "failed", delivered, skipped, checkout, reason?, error?, ... }`:
 * `delivered` lists the local commits now on the remote (as themselves or as a resolved copy), `skipped` the ones with
 * a conflict Desk could not resolve (`{ commit, paths }`), and `checkout` whether the shared checkout now matches the
 * remote (see `catchUp`). `superseded` means the branch moved off the captured head during the replay, so the worker should start from its new tip. `oldCopies` collects the files where a replayed save held an old copy and main's was kept. `more` means the worker should check the remaining saves before following the remote.
 * When an admission guard refuses specific changed paths through a structured refusal protocol,
 * Desk isolates those paths (restoring them to `onto`'s exact state), revalidates the complete resulting candidate
 * through the unchanged authoritative guard, and publishes only admissible changes while keeping refused commits/bytes
 * intact locally and visibly blocked.
 */
export function deliver(request) {
  const unread = []
  const crew = {}
  const memory = {}
  let outcome = deliverCommits({ ...request, unread, crew, memory })
  if (memory.releaseCredits?.length && outcome.state !== "superseded" && outcome.reason !== "pending_unreadable")
    outcome = { ...outcome, delivered: [...new Set([...outcome.delivered, ...memory.releaseCredits])] }
  // A later step of this run can fail for another reason, such as the network. What the hook refused is still refused.
  if (memory.refusal && outcome.state === "failed" && !outcome.hook_refusal) outcome = { ...outcome, hook_refusal: memory.refusal }
  if (crew.prefix) outcome.crew = crew
  return outcome.publication ? { ...outcome, publication: { ...outcome.publication, ...unreadDate(unread) } } : outcome
}

function deliverCommits({ root, env = process.env, spawnGit = spawnSync, delivered = [], quarantine = null, publicationClock, unread, crew, acceptsUpstream, patchIds, held = new Map(), oldCopies = new Map(), refused = null, overtaken = () => false, resumeSince, memory, retryNetwork }) {
  const git = runner(spawnGit, root, { patient: true, retryNetwork })
  if (crewHistoryHeld(root, git)) return failedState("publication_unverified", blockedWords("publication_unverified"))
  // Branch, upstream and head are read from `.git` when that is plain; each Git process saved is a delay not paid on a loaded machine.
  const known = spawnGit === spawnSync ? readUpstreamRefs(root, { forDelivery: true }) : null
  const upstream = known ?? upstreamOf(git)
  if (upstream === null || (acceptsUpstream && !acceptsUpstream(upstream))) return { state: "failed", reason: "no_upstream", error: "", delivered: [], skipped: [] }
  removeEndedWorktrees({ root, env })
  const paths = deliveryPaths({ root, env })
  const prefix = git(["rev-parse", "--show-prefix"]).stdout.replace(/\r?\n$/u, "")
  const top = git(["rev-parse", "--show-toplevel"]).stdout.trim()
  const topGit = top === root ? git : runner(spawnGit, top)
  const gitDir = git(["rev-parse", "--absolute-git-dir"]).stdout.trim()
  // A checkout switch after acceptance must not supply another branch's tip to this push.
  const source = acceptsUpstream ? `refs/heads/${upstream.branch}` : "HEAD"
  const headRead = known === null ? git(["rev-parse", source]) : { status: 0, stdout: known.head, stderr: "", signal: null, error: null, retried: false }
  const head = headRead.stdout.trim()
  if (headRead.status !== 0 || !OBJECT_ID.test(head)) {
    return failedState("pending_unreadable", scrubGitFailureDetail({ command: "git rev-parse", ...readFailureOf(headRead) }), { fetched: false, retried: headRead.retried })
  }
  // Pull requests a rebuild replaced: closed once what replaced them is on main, with the evidence.
  const abandoned = []
  let linearOnly = false
  let batchSize = DIRECT_REPLAY_BATCH
  // The batch size to go back to when the hook refused a batch, all the saves were tried together and the remote moved meanwhile.
  let splitSize
  let rejectedBase
  let race
  let fewestPending = Infinity
  const fetchOptions = { git, upstream, timeout: git.networkTimeout, clock: publicationClock }
  const readTracking = runner(spawnGit, root, { retryTimedOutExit: true })
  for (let attempt = 1; ; attempt += 1) {
    memory.releaseCredits = []
    let fetched = fetchUpstream(fetchOptions)
    // Retry before a sibling can preserve the transient block. Neither the object nor an absent ref lock proves the tracking ref advanced.
    if (fetched.status === 128 && !fetched.error && !fetched.signal && sharedObjectLanded(git, fetched.stderr, "Permission denied")) {
      fetched = fetchUpstream({ ...fetchOptions, acceptRefRace: false })
    }
    if (fetched.status !== 0 || fetched.error || fetched.signal) return failure(fetched, fetched.error?.code === "ETIMEDOUT" ? "deadline" : "fetch_failed")
    const ontoRead = readTracking(["rev-parse", upstream.tracking])
    const onto = ontoRead.stdout.trim()
    if (ontoRead.status !== 0 || ontoRead.error || ontoRead.signal || !OBJECT_ID.test(onto)) {
      return postFetchReadFailure({ command: "git rev-parse", ...readFailureOf(ontoRead) })
    }
    // Shorten the next attempt only when the fetched branch really did move.
    if (rejectedBase && rejectedBase !== onto) {
      batchSize = Math.max(1, Math.floor((splitSize ?? batchSize) / 4))
      splitSize = undefined
    }
    rejectedBase = undefined
    let activeQuarantine = validQuarantineCheckpoint(topGit, quarantine, head, onto) ? quarantine : null
    let promoted = null
    const receipts = readPendingIsolations({ root, env }).map((entry) => ({ ...entry, tip: publishedIsolationTip(topGit, entry, onto) }))
    const promo = promotePendingIsolation({ topGit, pending: receipts, head, activeQuarantine })
    if (promo.state === "ambiguous") {
      const summary = promo.ambiguous.map((item) => `${item.candidate.slice(0, 12)} (base ${item.base_head.slice(0, 12)})`).join(", ")
      return failedState(
        "publication_blocked",
        `Inspect and reconcile the conflicting merged publication receipts (${summary}), then run ${publicationRecovery(root)}: multiple incomparable merged publication receipts apply to this checkout`,
        activeQuarantine ? { quarantine: activeQuarantine } : {},
      )
    }
    if (promo.state === "promoted") {
      activeQuarantine = promo.quarantine
      promoted = promo.promoted
      // Promotion already proved this candidate landed, even if a fetch advanced the tip.
      const { winner } = promo
      if (winner.asked_at > resumeSince && winner.base_head === head) {
        const diagnostic = { root, blocking: winner.blocking, partial: true, deliveredPathsCount: winner.delivered_paths.length }
        return {
          state: "partial", partial: true, reason: "admission_blocked", asked_at: winner.asked_at,
          delivered: promoted.delivered, delivered_paths: winner.delivered_paths, skipped: [],
          paths: winner.paths, blocking: winner.blocking, quarantine: { ...activeQuarantine, remote_tip: onto },
          checkout: { state: "behind", reason: "quarantined_paths", paths: winner.paths },
          retire_pending: promoted.candidates,
          error: admissionDiagnostic(diagnostic), error_detail: admissionDiagnosticBody(diagnostic),
        }
      }
    }

    // Only commits inside the captured head are pushed, so only those may be acknowledged: HEAD can move during the fetch.
    // Compare against the fetched `onto` commit directly rather than `@{u}`, so switching branches or detaching HEAD during
    // fetch never breaks listing or compares against another branch's upstream.
    // A direct isolation may have started before a peer first withheld one of
    // its published paths. Its candidate proves the saved bytes just like a release.
    const releases = activeQuarantine === null ? [] : receipts
      .map(entry => entry.asked_at ? { ...entry, released_paths: entry.delivered_paths } : entry)
      .filter(entry => entry.tip && entry.released_paths?.length > 0 && isAncestor(topGit, entry.base_head, activeQuarantine.base_head))
    const accountedReceipts = [...(promoted?.candidates ?? []), ...releases.map(entry => entry.candidate),
      ...receipts.filter(entry => entry.asked_at && entry.base_head === head).map(entry => entry.candidate)]
    memory.releaseCredits = releases.flatMap((entry) => entry.delivered).filter((id) => !delivered.includes(id))
    const confirmedDelivered = [...new Set([...(promoted?.delivered ?? []), ...memory.releaseCredits])]
    const effectiveDelivered = [...new Set([...delivered, ...confirmedDelivered])]
    if (releases.length > 0) activeQuarantine = {
      ...activeQuarantine, withheld_commits: activeQuarantine.withheld_commits.filter((id) => !effectiveDelivered.includes(id)),
    }
    const pending = activeQuarantine === null
      ? readUndeliveredCommits({ root, spawnGit, delivered: effectiveDelivered, head, upstream: onto, patchIds, patient: true })
      : pendingList(spawnGit, top, [`${activeQuarantine.base_head}..${head}`], { patient: true })
    if (!pending.ok) return postFetchReadFailure(pending.failure, promotedMeta(activeQuarantine, promoted))
    let commits = pending.commits
    if (race) {
      // A sibling can publish the prefix on a different base: neither our candidate nor
      // the original save IDs need be ancestors. Use the same verified pending set as replay.
      // Only a strict reduction for this fixed head on an advancing upstream earns more tries.
      if (commits.length < fewestPending && !activeQuarantine && !promoted && onto !== race.base &&
          !commits.includes(race.first) && commits.every(id => race.pending.has(id))) {
        const current = upstreamOf(git)
        if (!current || ["branch", "remote", "merge", "tracking"].some(key => current[key] !== upstream[key])) return race.failure
        const proof = git(["merge-base", "--is-ancestor", race.base, onto], undefined, { GIT_NO_REPLACE_OBJECTS: "1" })
        if (proof.status !== 0 || proof.error || proof.signal) return race.failure
        attempt = 1
      } else if (attempt > PUSH_ATTEMPTS) return race.failure
      race = undefined
    }
    fewestPending = Math.min(fewestPending, commits.length)
    if (activeQuarantine === null && commits.length === 0) {
      if (promoted !== null) {
        return deliveredResult({ git, topGit, spawnGit, root, env, upstream, head, target: onto, delivered: promoted.delivered, skipped: [], activeQuarantine: null, promoted })
      }
      const checkout = followsUpstream({ root, env, spawnGit, delivered, git, upstream, head, target: onto })
      if (!checkout.pending) return { state: "nothing", delivered: [], skipped: [], checkout }
      commits = checkout.pending
    }
    // Crew narrows `commits` below, so the key is always taken from the list as it is here.
    const waitingSaves = commits
    const snapshot = hookSnapshot(git, top)
    const keyFor = (paths, seen = snapshot) => refusalKey({ upstream, onto, base: activeQuarantine?.base_head ?? null, commits: waitingSaves, snapshot: seen, paths })
    if (refused && snapshot && !promoted && refused.key === keyFor(refused.about)) return { ...refusedAgain(refused), ...promotedMeta(activeQuarantine, promoted) }
    // Remembers that this machine's hook refused these saves, with what was said about it unless that is only that the hook did. A refusal
    // whose saves the hook never saw as they would land is kept to be shown, but never stops another try. One that may have been an
    // interruption only does once it has happened twice. So does one during which files changed, which the hook or a person may have
    // written; the second time they are the hook's, and what it left there is what a repair will differ from.
    const remember = (outcome, push) => {
      if (promoted || !snapshot || !push.byHook) return outcome
      const { reason, error, error_detail, paths: files, blocking, publication } = outcome
      const after = hookSnapshot(git, top)
      const about = files ?? []
      const wrote = after ? changedFiles(snapshot, after, about) : []
      const settled = after?.hook === snapshot.hook && wrote.every((file) => refused?.wrote?.includes(file))
      refused = memory.refusal = {
        key: push.unjudged || !settled || (push.hookUnsure && !refused?.unsure) ? null : keyFor(about, after), about, wrote, unsure: push.hookUnsure === true,
        at: new Date().toISOString(), asked_at: askedAt, checkout: !push.rebuilt,
        candidate: push.pushCandidate, to: push.pushTo ?? upstream.merge,
        ...(reason === "hook_refused" ? {} : { said: { reason, error, error_detail, paths: files, blocking, publication } }),
      }
      return { ...outcome, hook_refusal: refused, failed_at: refused.at }
    }
    let policy
    try { policy = publicationPolicy(git, onto) } catch (error) {
      return { state: "failed", reason: "publication_blocked", error: `Fix .desk/publication.json through a PR, then run ${publicationRecovery(root)}: ${error.message}`, delivered: [], skipped: [], ...promotedMeta(activeQuarantine, promoted) }
    }

    let fastForward = false
    let built
    let reuse = false
    const proof = {}
    const remoteModifiedEntries = []
    let remoteQuarantineConflicts = []
    let usedWorktree = false
    let more = false

    if (activeQuarantine !== null) {
      const doneSet = new Set(effectiveDelivered)
      const priorSkipped = activeQuarantine.skipped_commits.filter((sha) => !doneSet.has(sha))
      const replayCommits = [...priorSkipped, ...commits]

      // Always seed every withheld path from `base_head` onto `onto` BEFORE replay so `replay(base_head..head)`
      // advances `base_head -> head` cleanly without ever dropping earlier withheld commits (C1) or spuriously
      // conflicting against remote edits. Paths that `onto` modified independently (`currentOnto !== entry.onto_entry`)
      // are then reconciled post-replay against `(onto_entry, currentOnto, localEntry)`.
      const seedOverrides = []
      const heldPaths = []
      for (const entry of activeQuarantine.paths) {
        const currentOnto = treeEntryOf(topGit, onto, entry.path)
        const baseLocal = treeEntryOf(topGit, activeQuarantine.base_head, entry.path)
        if (!currentOnto.ok || !baseLocal.ok) {
          return preparationFailure(!currentOnto.ok ? currentOnto : baseLocal, "Check the repository state and retry: git ls-tree failed while inspecting withheld paths against upstream", "inspecting withheld paths against upstream", promotedMeta(activeQuarantine, promoted))
        }
        seedOverrides.push({ path: entry.path, entry: baseLocal.entry })
        const sent = releasedEntry(topGit, releases, entry.path)
        const baseline = sent ? { ...entry, onto_entry: sent.entry } : entry
        heldPaths.push(baseline)
        if (!sameTreeEntry(currentOnto.entry, baseline.onto_entry)) {
          remoteModifiedEntries.push({ entry: baseline, currentOnto: currentOnto.entry })
        }
      }
      if (releases.length > 0) activeQuarantine = { ...activeQuarantine, paths: heldPaths }

      const seededTree = buildTreeWithOverrides({ topGit, gitDir, baseCommit: onto, overrides: seedOverrides })
      if (!seededTree.ok) return preparationFailure(seededTree, "Check the repository state and retry: git read-tree/write-tree failed while preparing withheld paths for replay", "preparing withheld paths for replay", promotedMeta(activeQuarantine, promoted))
      const seededBase = commitTreeOn({ topGit, tree: seededTree.tree, parent: onto, subject: "desk: seed withheld paths for replay", source: activeQuarantine.base_head, unread })
      if (!seededBase.ok) return preparationFailure(seededBase, "Check git user.name and user.email, then retry: git commit-tree failed while committing withheld replay base", "committing withheld replay base", promotedMeta(activeQuarantine, promoted))

      if (replayCommits.length > 0) {
        usedWorktree = true
        built = replay({ git, spawnGit, paths, onto: seededBase.commit, main: onto, commits: replayCommits, prefix, unread, patient: true, landed: () => overtaken(onto) })
      } else {
        built = { head: seededBase.commit, replayed: [], skipped: [] }
      }
    } else {
      fastForward = git(["merge-base", "--is-ancestor", onto, head]).status === 0
      const crewWorkspace = !fastForward && !promoted && isCrewWorkspace(root)
      // Replaying the individual saves after a squash can reintroduce an intermediate draft.
      if (crewWorkspace) {
        const checkout = followCrewBatch({ root, env, spawnGit, git, upstream, head, target: onto, delivered, proof })
        if (checkout.reason === "publication_unverified") return failedState(checkout.reason, checkout.detail, { checkout })
        if (checkout.state !== "diverged") return { state: "nothing", delivered: commits, skipped: [], checkout }
        if (checkout.pending) {
          commits = checkout.pending
          reuse = checkout.retry?.onto === onto && policy === null
          // A refusal of an older send must not retire a retry's evidence.
          const delivery = reuse ? { ...checkout.checkpoint, attempt: randomBytes(12).toString("hex") }
            : { prefix: checkout.prefix, target: onto, head, batches: checkout.batches }
          Object.assign(crew, { prefix: checkout.prefix, head, previous: checkout.checkpoint, retry: checkout.retry, delivery })
        }
      }
      // The first send can still be in flight. On the same base send only
      // its immutable object; the worker drains newer saves in the next round.
      usedWorktree = !fastForward && !reuse
      // Pending publication PRs must stay replayable: recovery cannot rebase a merge commit.
      if (reuse) built = { head: crew.retry.head, replayed: crew.retry.commits, skipped: [] }
      else if (fastForward) built = { head, replayed: commits, skipped: [] }
      else {
        // PR, Crew and quarantine receipts describe the whole captured head. Only split an ordinary direct replay.
        const direct = policy === null && !crewWorkspace && !promoted && batchSize !== Infinity
        const skipped = direct ? commits.filter(id => held.has(id)).map(id => held.get(id)) : []
        const waiting = skipped.length ? commits.filter(id => !held.has(id)) : commits
        if (!waiting.length) return { state: "delivered", delivered: [], skipped, checkout: behindSkipped(git, head, onto) }
        const batch = direct ? waiting.slice(0, batchSize) : waiting
        more = batch.length < waiting.length
        const tip = more ? batch.at(-1) : head
        // Another worker on this checkout can publish everything while this one replays. Its push moves the tracking ref, which is a file to read.
        // Git still lists saves it merged with a remote edit, or squash-merged earlier, so its record of what it delivered counts too. That
        // record is cleared once the checkout has moved past the saves, which `superseded` says instead.
        const waitingIds = new Set(commits)
        let seen = null
        let superseded = false
        const landed = () => {
          superseded = overtaken(onto)
          if (superseded) return true
          const target = promoted ? null : readUpstreamRefs(root)
          if (!target || target.tracking !== upstream.tracking || target.target === onto) return false
          const recorded = readSyncStatus({ root, env })?.delivered
          const known = [...new Set([...delivered, ...(Array.isArray(recorded) ? recorded : [])])]
          const evidence = `${target.target} ${known.join(" ")}`
          if (evidence !== seen) {
            seen = evidence
            const left = readUndeliveredCommits({ root, spawnGit, delivered: known, head, upstream: target.target, patchIds, patient: true })
            if (left.ok && !left.commits.some(id => waitingIds.has(id))) {
              delivered = known
              return true
            }
          }
          superseded = target.branch === upstream.branch && target.head !== head &&
            git(["merge-base", "--is-ancestor", head, target.head], undefined, { GIT_NO_REPLACE_OBJECTS: "1" }).status === 1
          return superseded
        }
        built = replay({
          git, spawnGit, paths, onto, commits: batch, prefix, unread, landed, patient: true,
          mergeHead: policy === null && !linearOnly && !crew.prefix && !skipped.length ? tip : null, originalObjects: !!crew.prefix, recordSource: !!crew.prefix,
        })
        if (built.landed || landed()) {
          removeWorktree(git, paths)
          if (superseded) return { state: "superseded", delivered: [], skipped: [] }
          continue
        }
        if (more && built.replayed?.length === 0 && built.skipped.length === batch.length) {
          // Each such pass sets aside a new window from this finite head. Fetch again before
          // the next picks, without spending a push attempt or ever crediting the held saves.
          for (const skip of built.skipped) held.set(skip.commit, skip)
          removeWorktree(git, paths)
          attempt -= 1
          continue
        }
        if (skipped.length && built.skipped) built.skipped = [...skipped, ...built.skipped]
      }
    }

    const cleanup = () => { if (usedWorktree) removeWorktree(git, paths) }
    if (built.landed || overtaken(onto)) {
      cleanup()
      return { state: "superseded", delivered: [], skipped: [] }
    }
    if (built.error !== undefined) {
      cleanup()
      return failedState(built.code === "deadline" ? "deadline" : "replay_failed", built.error.trim(), { ...promotedMeta(activeQuarantine, promoted), ...(built.code === "deadline" ? { replayTimedOut: true } : {}) })
    }
    for (const copy of built.settled ?? []) oldCopies.set(`${copy.commit}:${copy.path}`, copy)
    const candidateCommits = built.replayed
    // A prefix is never a replacement for the writer's checkout, even if every pick was already present.
    const prefixResult = () => ({
      state: "delivered", more: true, delivered: candidateCommits, skipped: built.skipped, checkout: { state: "behind", reason: "pending_commits" },
    })

    // A built head Git could not read back (the call was cut off) is no commit to push: nothing is published from it, and the next push retries.
    if (!OBJECT_ID.test(built.head)) {
      cleanup()
      return { state: "failed", reason: "deadline", error: "Run the push again: nothing was pushed because Git's read of the commit built for publication was cut off by its time limit", delivered: [], skipped: [], ...promotedMeta(activeQuarantine, promoted) }
    }

    // Collapse `(onto -> seededBase -> built.head)` into one clean commit on `onto` after reconciling any
    // remote-modified quarantined paths against their full `(onto_entry, currentOnto, localEntry)` triple (C4).
    let collapsedSynthetic = false
    if (activeQuarantine !== null) {
      let replayedTree = topGit(["rev-parse", `${built.head}^{tree}`]).stdout.trim()
      if (remoteModifiedEntries.length > 0) {
        const reconcileOverrides = []
        for (const { entry, currentOnto } of remoteModifiedEntries) {
          const localEntry = treeEntryOf(topGit, built.head, entry.path)
          if (!localEntry.ok) {
            cleanup()
            return preparationFailure(localEntry, "Check the repository state and retry: git ls-tree failed while inspecting replayed withheld paths", "inspecting replayed withheld paths", promotedMeta(activeQuarantine, promoted))
          }
          const rec = reconcileRemoteQuarantinedEntry({
            topGit, paths, onto, head, filePath: entry.path, prefix,
            ontoBase: entry.onto_entry, currentOnto, localEntry: localEntry.entry, replayedHead: built.head, withheld: activeQuarantine.paths,
          })
          if (rec.ok) {
            reconcileOverrides.push(...rec.overrides)
          } else if (rec.failure?.error?.code === "ETIMEDOUT") {
            cleanup()
            return failedState("deadline", `Run the push again: ${rec.command} timed out while merging withheld edits; nothing was published`, { ...promotedMeta(activeQuarantine, promoted), replayTimedOut: true })
          } else {
            remoteQuarantineConflicts.push(entry.path)
            reconcileOverrides.push({ path: entry.path, entry: currentOnto })
          }
        }
        const reconciled = buildTreeWithOverrides({ topGit, gitDir, baseCommit: built.head, overrides: reconcileOverrides })
        if (!reconciled.ok) {
          cleanup()
          return preparationFailure(reconciled, "Check the repository state and retry: git read-tree/write-tree failed while building reconciled publication tree", "building reconciled publication tree", promotedMeta(activeQuarantine, promoted))
        }
        replayedTree = reconciled.tree
      }
      const ontoTree = topGit(["rev-parse", `${onto}^{tree}`]).stdout.trim()
      if (replayedTree === ontoTree) {
        cleanup()
        if (remoteQuarantineConflicts.length > 0) {
          const blocking = buildBlockingEntries(remoteQuarantineConflicts.map((p) => ({ path: p, reason: "modified on upstream while withheld locally" })))
          return isolationFailed({
            reason: "conflict", paths: remoteQuarantineConflicts, blocking,
            error: admissionDiagnostic({ root, blocking }),
            errorDetail: admissionDiagnosticBody({ blocking }),
            policy: null, activeQuarantine,
            skipped: [...built.skipped, { commit: activeQuarantine.base_head, paths: remoteQuarantineConflicts }],
            promoted,
          })
        }
        const reconciled = [...new Set([...confirmedDelivered, ...activeQuarantine.withheld_commits, ...built.replayed])]
        return deliveredResult({ git, topGit, spawnGit, root, env, upstream, head, target: onto, delivered: reconciled, skipped: built.skipped, activeQuarantine, promoted })
      }
      const collapsed = commitTreeOn({ topGit, tree: replayedTree, parent: onto, subject: "desk: publish reconciled workspace changes", source: built.head, unread })
      if (!collapsed.ok) {
        cleanup()
        return preparationFailure(collapsed, "Check git user.name and user.email, then retry: git commit-tree failed while building reconciled publication commit", "building reconciled publication commit", promotedMeta(activeQuarantine, promoted))
      }
      built = { ...built, head: collapsed.commit }
      collapsedSynthetic = true
    }

    if (crew.prefix && !reuse && built.replayed.length) {
      const candidate = pinCrewReplay(git, onto, built, { direct: policy === null })
      if (!candidate) {
        cleanup()
        const detail = "Git did not retain the Crew replay. Check local Git storage and retry sync"
        return failedState("publication_unverified", detail, { checkout: { detail } })
      }
      crew.delivery.candidate = candidate
      if (built.head === onto) candidate.merge = onto
    }
    if (crew.prefix && (crew.retry || built.replayed.length)) {
      if (!bindCrewReplay(root, env, crew.previous, crew.delivery, proof.observed)) {
        cleanup()
        if (!reuse && crew.delivery.candidate) retireCrewReplays(git, [crew.delivery.candidate])
        const detail = "The Crew publication record changed or was not writable. Check the sync folder and retry sync before publishing"
        return failedState("publication_unverified", detail, { checkout: { detail } })
      }
      crew.prepared = crew.delivery
      if (crew.retry && !reuse) retireCrewReplays(git, [crew.retry])
    }
    // Nothing left to push on top of `onto` (for example, every commit was skipped due to unresolved merge conflicts).
    if (built.head === onto) {
      cleanup()
      if (more) return prefixResult()
      const checkout = built.skipped.length === 0 ? followsUpstream({ root, env, spawnGit, delivered, git, upstream, head, target: onto }) : behindSkipped(git, head, onto)
      return { state: "delivered", delivered: [...new Set([...(promoted?.delivered ?? []), ...built.replayed])], skipped: built.skipped, checkout, ...promotedMeta(activeQuarantine, promoted) }
    }

    // Before any push of this attempt, so an answer the guard gives is never older than this.
    const askedAt = new Date().toISOString()
    let initial
    let collapsedRemoteBlocking = []
    let collapsedDeliveredPaths = []
    let collapsedDeliveredCommits = []
    let collapsedWithheldCommits = []
    const priorWithheld = (activeQuarantine?.withheld_commits ?? []).filter((id) => !effectiveDelivered.includes(id))
    if (collapsedSynthetic) {
      collapsedDeliveredPaths = diffNameOnly(topGit, onto, built.head)
      if (remoteQuarantineConflicts.length > 0) {
        collapsedRemoteBlocking = buildBlockingEntries(remoteQuarantineConflicts.map((p) => ({ path: p, reason: "modified on upstream while withheld locally" })))
        const partitioned = partitionDeliveredCommits({
          topGit, candidateCommits: [...new Set([...priorWithheld, ...built.replayed])], quarantinedPaths: remoteQuarantineConflicts, baseRef: onto, head,
        })
        collapsedDeliveredCommits = [...new Set([...confirmedDelivered, ...partitioned.deliveredCommits])]
        collapsedWithheldCommits = partitioned.withheldCommits
      } else {
        collapsedDeliveredCommits = [...new Set([...confirmedDelivered, ...priorWithheld, ...built.replayed])]
      }
      initial = publishSyntheticCandidate({
        git, spawnGit, root, paths, upstream, policy, candidateHead: built.head, onto, publicationClock, env, overtaken,
        pendingEntry: {
          candidate: built.head,
          onto,
          base_head: head,
          delivered: collapsedDeliveredCommits,
          delivered_paths: collapsedDeliveredPaths,
          paths: remoteQuarantineConflicts,
          blocking: collapsedRemoteBlocking,
          quarantine_paths: remoteQuarantineConflicts.length > 0 ? activeQuarantine.paths.filter((entry) => remoteQuarantineConflicts.includes(entry.path)) : [],
          withheld_commits: collapsedWithheldCommits,
          skipped_commits: skippedIds(built.skipped),
          released_paths: activeQuarantine.paths.map((entry) => entry.path).filter((file) => collapsedDeliveredPaths?.includes(file)),
          ...(remoteQuarantineConflicts.length > 0 && activeQuarantine.couplings?.length > 0 ? { couplings: activeQuarantine.couplings } : {}),
        },
      })
    } else {
      initial = pushCandidate({
        git, spawnGit, root, paths, upstream, policy, candidateHead: built.head, onto, fastForward, merged: built.merged, publicationClock, env, reserved: !!crew.prefix, overtaken,
      })
    }

    if (initial.superseded) {
      cleanup()
      return { state: "superseded", delivered: [], skipped: [] }
    }
    if (initial.capBlocked) {
      cleanup()
      return failedPublication({ root, error: initial.error, activeQuarantine, promoted })
    }

    if (initial.ok) {
      cleanup()
      // The next batch fetches again. Don't overwrite a tracking ref a sibling already advanced.
      if (more) return prefixResult()
      if (crew.prefix) {
        if (policy === null) crew.delivery = { ...crew.delivery, candidate: { ...crew.delivery.candidate, merge: initial.target } }
        else crew.delivery.candidate.merge = initial.publication.merge
      }
      git(["update-ref", upstream.tracking, initial.target, onto])
      const closedAbandoned = closeAbandoned({ spawnGit, root, env, abandoned, target: initial.target, branch: upstream.branch, publication: initial.publication })
      if (remoteQuarantineConflicts.length > 0) {
        const retirePending = [...new Set([built.head, ...accountedReceipts, ...closedAbandoned])]
        return {
          state: "partial", partial: true, reason: "conflict", asked_at: askedAt,
          delivered: collapsedDeliveredCommits, delivered_paths: collapsedDeliveredPaths,
          skipped: [...built.skipped, { commit: activeQuarantine.base_head, paths: remoteQuarantineConflicts }],
          paths: remoteQuarantineConflicts, blocking: collapsedRemoteBlocking,
          quarantine: {
            base_head: head, remote_tip: initial.target,
            paths: activeQuarantine.paths.filter((entry) => remoteQuarantineConflicts.includes(entry.path)),
            withheld_commits: collapsedWithheldCommits,
            skipped_commits: skippedIds(built.skipped),
            ...(activeQuarantine.couplings?.length > 0 ? { couplings: activeQuarantine.couplings } : {}),
          },
          checkout: { state: "behind", reason: "quarantined_paths", paths: remoteQuarantineConflicts },
          ...(initial.publication ? { publication: initial.publication } : {}),
          retire_pending: retirePending,
          error: admissionDiagnostic({ root, blocking: collapsedRemoteBlocking, partial: true, deliveredPathsCount: collapsedDeliveredPaths.length }),
          error_detail: admissionDiagnosticBody({ blocking: collapsedRemoteBlocking, partial: true, deliveredPathsCount: collapsedDeliveredPaths.length }),
        }
      }
      const allDelivered = collapsedSynthetic ? collapsedDeliveredCommits : [...new Set([...(promoted?.delivered ?? []), ...built.replayed])]
      return deliveredResult({
        git, topGit, spawnGit, root, env, upstream, head, target: initial.target, delivered: allDelivered, skipped: built.skipped,
        publication: initial.publication, activeQuarantine, promoted,
        retirePending: [...(collapsedSynthetic && policy !== null ? [built.head] : []), ...closedAbandoned],
      })
    }

    if (crew.prefix && !reuse && (policy === null ? initial.hookRefused || directRefusal(initial, upstream) : confirmedUnpublishedError(initial.error))) {
      const released = { ...crew.delivery }
      delete released.candidate
      if (bindCrewReplay(root, env, crew.delivery, released)) {
        retireCrewReplays(git, [crew.delivery.candidate])
        crew.prepared = crew.delivery = released
      }
    }
    if (initial.requalify === true && attempt < REQUALIFY_ATTEMPTS) {
      cleanup()
      abandoned.push({ url: initial.error.publication.url, candidate: collapsedSynthetic ? built.head : null })
      continue
    }

    // Attempt safe path-level isolation ONLY when the push itself was refused by a local authoritative admission guard with structured per-path diagnostics.
    const admissionReason = policy !== null ? "publication_blocked" : "admission_blocked"
    if (initial.pushRefused === true) {
      // The guard can take minutes, and another worker may have published around the file meanwhile.
      if (overtaken(onto)) {
        cleanup()
        return { state: "superseded", delivered: [], skipped: [] }
      }
      if (more && hasStructuredAdmissionRefusal(initial.stderr)) {
        // Isolate against the final tree: later commits may repair a refusal in this prefix.
        cleanup()
        batchSize = Infinity
        continue
      }
      const effectiveOnto = initial.pushOnto
      const refusedHead = initial.pushCandidate
      const refusedChanged = diffNameOnly(topGit, effectiveOnto, refusedHead)
      const fullChanged = refusedHead === built.head ? refusedChanged : diffNameOnly(topGit, effectiveOnto, built.head)
      const parsed = refusedChanged !== null && fullChanged !== null ? parseAdmissionRefusal(initial.stderr, refusedChanged) : { recognized: false, isolatable: false, refusals: [], unmatched: [] }

      if (parsed.recognized) {
        // The push whose refusal decides what is said below.
        let verdict = initial
        const quarantinedMap = new Map()
        const fullChangedSet = new Set(fullChanged)
        for (const item of parsed.refusals) {
          if (!fullChangedSet.has(item.path)) continue
          // For >MAX_PR_COMMITS batches (I1), a refusal on `refusedHead` is stale if later commits in `built.head`
          // already modified `item.path` in place; qualify the actual final tree through the unchanged guard instead.
          if (refusedHead !== built.head) {
            const refusedEntry = treeEntryOf(topGit, refusedHead, item.path)
            const finalEntry = treeEntryOf(topGit, built.head, item.path)
            if (refusedEntry.ok && finalEntry.ok && !sameTreeEntry(refusedEntry.entry, finalEntry.entry)) continue
          }
          quarantinedMap.set(item.path, item)
        }

        // >200-commit batching (I1): an earlier batch was refused on path(s) that later commits in `built.head` already deleted or repaired in place.
        // Validate and publish one collapsed commit of `built.head`'s final tree directly on `effectiveOnto` through the shared synthetic publisher.
        if (parsed.isolatable && quarantinedMap.size === 0 && refusedHead !== built.head) {
          const builtTree = topGit(["rev-parse", `${built.head}^{tree}`]).stdout.trim()
          const ontoTree = topGit(["rev-parse", `${effectiveOnto}^{tree}`]).stdout.trim()
          const repairedDelivered = [...new Set([...(promoted?.delivered ?? []), ...candidateCommits])]
          if (builtTree === ontoTree) {
            cleanup()
            return deliveredResult({ git, topGit, spawnGit, root, env, upstream, head, target: effectiveOnto, delivered: repairedDelivered, skipped: built.skipped, activeQuarantine, promoted })
          }
          const repairedCommit = commitTreeOn({ topGit, tree: builtTree, parent: effectiveOnto, subject: "desk: publish repaired workspace changes", source: built.head, unread })
          if (!repairedCommit.ok) {
            cleanup()
            return preparationFailure(repairedCommit, "Check git user.name and user.email, then retry: git commit-tree failed while building repaired publication commit", "building repaired publication commit", promotedMeta(activeQuarantine, promoted))
          }
          const repairedPush = publishSyntheticCandidate({
            git, spawnGit, root, paths, upstream, policy, candidateHead: repairedCommit.commit, onto: effectiveOnto, publicationClock, env, overtaken,
            pendingEntry: {
              candidate: repairedCommit.commit,
              onto: effectiveOnto,
              base_head: head,
              delivered: repairedDelivered,
              delivered_paths: fullChanged,
              paths: [],
              blocking: [],
              quarantine_paths: [],
              withheld_commits: [],
              skipped_commits: skippedIds(built.skipped),
            },
          })
          if (repairedPush.superseded) {
            cleanup()
            return { state: "superseded", delivered: [], skipped: [] }
          }
          if (repairedPush.ok) {
            cleanup()
            git(["update-ref", upstream.tracking, repairedPush.target, effectiveOnto])
            const closedAbandoned = closeAbandoned({ spawnGit, root, env, abandoned, target: repairedPush.target, branch: upstream.branch, publication: repairedPush.publication })
            return deliveredResult({
              git, topGit, spawnGit, root, env, upstream, head, target: repairedPush.target, delivered: repairedDelivered, skipped: built.skipped,
              publication: repairedPush.publication, activeQuarantine, promoted,
              retirePending: [repairedCommit.commit, ...closedAbandoned],
            })
          }
          if (repairedPush.requalify === true && attempt < REQUALIFY_ATTEMPTS) {
            cleanup()
            abandoned.push({ url: repairedPush.error.publication.url, candidate: repairedCommit.commit })
            continue
          }
          if (repairedPush.pushRefused === true) {
            verdict = repairedPush
            const nextParsed = parseAdmissionRefusal(repairedPush.stderr, fullChanged)
            for (const item of nextParsed.refusals) quarantinedMap.set(item.path, item)
          } else {
            cleanup()
            return failedPublication({ root, error: repairedPush.error, activeQuarantine, promoted })
          }
        }

        if (quarantinedMap.size === 0) {
          cleanup()
          return remember(isolationFailed({
            reason: admissionReason, paths: [], blocking: [],
            error: unisolatableAdmissionError({ policy, initial: verdict, root }), policy, activeQuarantine,
            skipped: built.skipped, promoted,
          }), verdict)
        }

        const expectedEntries = treeEntriesMap(topGit, built.head, fullChanged)
        const ontoTree = topGit(["rev-parse", `${effectiveOnto}^{tree}`]).stdout.trim()
        const inspectCommits = [...new Set([...priorWithheld, ...candidateCommits])]
        const priorCouplings = Array.isArray(activeQuarantine?.couplings) ? activeQuarantine.couplings : []
        const priorOntoByPath = new Map((activeQuarantine?.paths ?? []).map((entry) => [entry.path, entry.onto_entry]))

        for (let isoRound = 1; isoRound <= MAX_ISOLATION_ROUNDS; isoRound += 1) {
          if (overtaken(onto)) {
            cleanup()
            return { state: "superseded", delivered: [], skipped: [] }
          }
          const expanded = expandCoupledPaths({
            topGit, effectiveOnto, candidateHead: built.head, inspectCommits, priorCouplings, quarantinedMap, fullChangedSet,
          })
          if (!expanded.ok) {
            cleanup()
            const blocking = buildBlockingEntries([...quarantinedMap.values()])
            const extra = "could not inspect rename/deletion coupling safely"
            return isolationFailed({
              reason: admissionReason, paths: [...quarantinedMap.keys()], blocking,
              error: admissionDiagnostic({ root, blocking, extra }),
              errorDetail: admissionDiagnosticBody({ blocking, extra }),
              policy, activeQuarantine, skipped: built.skipped, promoted,
            })
          }
          const quarantinedPaths = [...quarantinedMap.keys()]
          const builtIso = buildIsolatedCommit({
            unread,
            topGit, gitDir, effectiveOnto, head, candidateHead: built.head, quarantinedMap, fullChangedSet, expectedEntries, ontoTree,
          })
          const allPaths = [...new Set([...quarantinedPaths, ...remoteQuarantineConflicts])]
          const checkpointOnly = builtIso.state === "empty" && activeQuarantine !== null &&
            activeQuarantine.paths.some(entry => !allPaths.includes(entry.path))
          if (builtIso.state !== "ok" && !checkpointOnly) {
            cleanup()
            const blocking = buildBlockingEntries([...quarantinedMap.values()])
            const outcome = isolationFailed({
              reason: admissionReason, paths: quarantinedPaths, blocking,
              error: admissionDiagnostic({ root, blocking, ...(builtIso.extra ? { extra: builtIso.extra } : {}) }),
              errorDetail: admissionDiagnosticBody({ blocking, ...(builtIso.extra ? { extra: builtIso.extra } : {}) }),
              policy, activeQuarantine, skipped: built.skipped, promoted,
            })
            return builtIso.state === "error" ? outcome : remember(outcome, verdict)
          }

          const preservedRemoteConflicts = activeQuarantine !== null && remoteQuarantineConflicts.length > 0
            ? activeQuarantine.paths.filter((entry) => remoteQuarantineConflicts.includes(entry.path))
            : []
          const { deliveredCommits, withheldCommits } = partitionDeliveredCommits({
            topGit, candidateCommits: inspectCommits, quarantinedPaths: allPaths, baseRef: effectiveOnto, head,
          })
          const allWithheld = withheldCommits
          const quarantinedBlocking = buildBlockingEntries([...quarantinedMap.values()])
          const conflictBlocking = buildBlockingEntries(preservedRemoteConflicts.map((entry) => ({ path: entry.path, reason: "modified on upstream while withheld locally" })))
          const blocking = [...quarantinedBlocking, ...conflictBlocking]
          // Preserve each already-quarantined path's original `onto_entry` while local HEAD still diverges from it (C4).
          const quarantinePaths = [
            ...quarantinedBlocking.map((entry) => ({
              ...entry,
              onto_entry: priorOntoByPath.has(entry.path) ? priorOntoByPath.get(entry.path) : treeEntryOf(topGit, effectiveOnto, entry.path).entry,
            })),
            ...preservedRemoteConflicts,
          ]
          // Retain both newly expanded seed->target couplings and any prior coupling referencing a preserved remote conflict, deduped by `from\0to`.
          const conflictSet = new Set(remoteQuarantineConflicts)
          const couplingByEdge = new Map(expanded.couplings.map((edge) => [`${edge.from}\0${edge.to}`, edge]))
          for (const edge of priorCouplings) {
            if (conflictSet.has(edge.from) || conflictSet.has(edge.to)) couplingByEdge.set(`${edge.from}\0${edge.to}`, edge)
          }
          const mergedCouplings = [...couplingByEdge.values()]
          const checkpoint = {
            base_head: head, paths: quarantinePaths, withheld_commits: allWithheld, skipped_commits: skippedIds(built.skipped),
            ...(mergedCouplings.length > 0 ? { couplings: mergedCouplings } : {}),
          }
          if (checkpointOnly) {
            cleanup()
            memory.releaseCredits.push(...deliveredCommits)
            return remember({ ...isolationFailed({
              reason: admissionReason, paths: allPaths, blocking,
              error: admissionDiagnostic({ root, blocking }), errorDetail: admissionDiagnosticBody({ blocking }),
              policy, activeQuarantine: { ...checkpoint, remote_tip: effectiveOnto }, skipped: built.skipped, promoted,
            }), checkpointOnly: true, retire_pending: accountedReceipts }, verdict)
          }

          // Revalidate the COMPLETE resulting candidate against the unchanged authoritative guard through the shared synthetic publisher.
          const revalidated = publishSyntheticCandidate({
            git, spawnGit, root, paths, upstream, policy, candidateHead: builtIso.commit, onto: effectiveOnto, publicationClock, env, overtaken,
            pendingEntry: {
              candidate: builtIso.commit,
              ...(policy === null ? { asked_at: askedAt } : {}),
              onto: effectiveOnto,
              base_head: head,
              delivered: [...new Set([...confirmedDelivered, ...deliveredCommits])],
              delivered_paths: builtIso.isolatedChanged,
              paths: allPaths,
              blocking,
              quarantine_paths: quarantinePaths,
              withheld_commits: allWithheld,
              skipped_commits: skippedIds(built.skipped),
              released_paths: (activeQuarantine?.paths ?? []).map((entry) => entry.path).filter((file) => builtIso.isolatedChanged.includes(file)),
              ...(mergedCouplings.length > 0 ? { couplings: mergedCouplings } : {}),
            },
          })

          if (revalidated.superseded) {
            cleanup()
            return { state: "superseded", delivered: [], skipped: [] }
          }
          if (revalidated.capBlocked) {
            cleanup()
            return failedPublication({ root, error: revalidated.error, activeQuarantine, promoted })
          }

          if (revalidated.ok) {
            cleanup()
            // Do not rewind the evidence for a peer's later push before comparing checkpoints.
            git(["update-ref", upstream.tracking, revalidated.target, effectiveOnto])
            const closedAbandoned = closeAbandoned({ spawnGit, root, env, abandoned, target: revalidated.target, branch: upstream.branch, publication: revalidated.publication })
            const nextQuarantine = { ...checkpoint, remote_tip: revalidated.target }
            const skipped = preservedRemoteConflicts.length > 0
              ? [...built.skipped, { commit: activeQuarantine.base_head, paths: remoteQuarantineConflicts }]
              : built.skipped
            const retirePending = [...new Set([builtIso.commit, ...accountedReceipts, ...closedAbandoned])]
            return {
              state: "partial", partial: true, reason: admissionReason, asked_at: askedAt,
              delivered: [...new Set([...confirmedDelivered, ...deliveredCommits])],
              delivered_paths: builtIso.isolatedChanged,
              skipped,
              paths: allPaths,
              blocking,
              quarantine: nextQuarantine,
              checkout: { state: "behind", reason: "quarantined_paths", paths: allPaths },
              ...(revalidated.publication ? { publication: revalidated.publication } : {}),
              retire_pending: retirePending,
              error: admissionDiagnostic({ root, blocking, partial: true, deliveredPathsCount: builtIso.isolatedChanged.length }),
              error_detail: admissionDiagnosticBody({ blocking, partial: true, deliveredPathsCount: builtIso.isolatedChanged.length }),
            }
          }

          if (revalidated.requalify === true) {
            if (attempt < REQUALIFY_ATTEMPTS) {
              abandoned.push({ url: revalidated.error.publication.url, candidate: builtIso.commit })
              break
            }
            cleanup()
            return failedPublication({ root, error: revalidated.error, activeQuarantine, promoted })
          }

          // On direct push, a non-fast-forward race retries from the outer fetch loop.
          if (policy === null && !revalidated.pushRefused) {
            const directFail = failure(revalidated.pushed, "push_rejected")
            if (directFail.reason === "push_rejected" && attempt < PUSH_ATTEMPTS) break
            cleanup()
            return { ...directFail, ...promotedMeta(activeQuarantine, promoted) }
          }

          // Revalidation was refused by the guard again: publishSyntheticCandidate already cleared its tentative receipt; only add genuinely new changed paths.
          if (revalidated.pushRefused === true) {
            verdict = revalidated
            const nextParsed = parseAdmissionRefusal(revalidated.stderr, builtIso.isolatedChanged)
            const newlyRefused = nextParsed.isolatable ? nextParsed.refusals.filter((item) => !quarantinedMap.has(item.path)) : []
            if (newlyRefused.length > 0 && isoRound < MAX_ISOLATION_ROUNDS) {
              for (const item of newlyRefused) quarantinedMap.set(item.path, item)
              continue
            }
            for (const item of newlyRefused) quarantinedMap.set(item.path, item)
            cleanup()
            const allBlockedPaths = [...quarantinedMap.keys()]
            const nextBlocking = buildBlockingEntries([...quarantinedMap.values()])
            const extra = newlyRefused.length > 0
              ? `isolation round limit (${MAX_ISOLATION_ROUNDS}) reached; nothing was published`
              : refusalSummary(revalidated)
            return remember(isolationFailed({
              reason: admissionReason, paths: allBlockedPaths, blocking: nextBlocking,
              error: admissionDiagnostic({ root, blocking: nextBlocking, extra }),
              errorDetail: admissionDiagnosticBody({ blocking: nextBlocking, extra }),
              policy, activeQuarantine, skipped: built.skipped, promoted,
            }), revalidated)
          }

          // Post-push PR failure (pending checks, check failure, quota, auth, timeout, readback, cap full) on the isolated candidate.
          // publishSyntheticCandidate cleared the receipt ONLY on confirmed nonpublication (`beforePush` / `pushRefused`), retaining it on uncertain outcomes.
          cleanup()
          return isolationFailed({
            reason: "publication_blocked", paths: allPaths, blocking,
            error: withRecovery(revalidated.error.message, root), policy, activeQuarantine,
            skipped: built.skipped, promoted, publication: revalidated.error.publication ?? null,
          })
        }

        cleanup()
        continue
      }
    }

    cleanup()
    if (initial.hookRefused) {
      if (more) {
        // A later save can repair what the hook refuses in this batch.
        splitSize = batchSize
        batchSize = Infinity
        continue
      }
      const outcome = remember(failedState("hook_refused", null, promotedMeta(activeQuarantine, promoted)), initial)
      // Look once more: the remote or the waiting saves may have changed meanwhile, and the check above ends this when they have not.
      if (outcome.hook_refusal && attempt < PUSH_ATTEMPTS) continue
      return outcome
    }
    if (policy !== null) return failedPublication({ root, error: initial.error, activeQuarantine, promoted })
    // Re-fetch and recheck policy and admission on every retry, including a confirmed linear-only branch.
    const failed = failure(initial.pushed, "push_rejected")
    if (failed.reason === "push_rejected" && !initial.pushRefused && !activeQuarantine && !promoted && !crew.prefix &&
        candidateCommits.length && initial.refRace) {
      race = { first: candidateCommits[0], base: onto, pending: new Set(commits), failure: failed }
    }
    if (failed.reason !== "push_rejected" || (attempt >= PUSH_ATTEMPTS && !race)) return { ...failed, ...promotedMeta(activeQuarantine, promoted) }
    rejectedBase = onto
    if (built.merged) {
      if (requiresLinearHistory(initial.pushed, `${built.head}:${upstream.merge}`)) linearOnly = true
      // A hook or branch rule already rejected this merge. A ref-update race still gets the usual retry.
      else if (/\t\[remote rejected\] \((?:pre-receive hook declined|protected branch hook declined|push declined due to repository rule violations)\)$/mu.test(initial.pushed.stdout)) {
        return { ...failed, ...promotedMeta(activeQuarantine, promoted) }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Moving the shared checkout to what was delivered, without overwriting anyone's work.
// ---------------------------------------------------------------------------

const OVERWRITTEN_ONE = /^(?:error: )?Untracked working tree file '(.+)' would be (?:overwritten|removed) by (?:merge|checkout)\.?\s*$/u

/** The untracked files `git read-tree -m -u` named as in the way, from its own error text. */
function namedUntrackedPaths(stderr) {
  return stderr.split(/\r?\n/u).flatMap((line) => OVERWRITTEN_ONE.exec(line)?.[1] ?? [])
}

function keepIndex(git, head) {
  const tree = git(["write-tree"])
  if (tree.status !== 0 || tree.error || !OBJECT_ID.test(tree.stdout.trim())) return false
  const kept = git(["commit-tree", tree.stdout.trim(), "-p", head, "-m", "desk: index before checkout recovery"])
  const id = kept.stdout.trim()
  if (kept.status !== 0 || kept.error || !OBJECT_ID.test(id)) return false
  const ref = `refs/desk/abandoned-index/${Date.now()}-${randomBytes(6).toString("hex")}`
  const saved = git(["update-ref", "--no-deref", ref, id, "0".repeat(id.length)])
  if (saved.status !== 0 || saved.error || saved.signal) return false
  const verified = git(["rev-parse", "--verify", "--quiet", ref])
  return verified.status === 0 && !verified.error && verified.stdout.trim() === id
}

function parentFile(file, files) {
  for (let end = file.indexOf("/"); end !== -1; end = file.indexOf("/", end + 1)) {
    const parent = file.slice(0, end)
    if (files.has(parent)) return parent
  }
  return null
}

// What the target holds at each path the move changes, in one read. Mode 0 is a deletion.
function incomingEntries(git, head, target, env) {
  const read = git(["diff-tree", "-r", "--raw", "--no-abbrev", "--no-renames", "--no-relative", "-z", head, target], undefined, env)
  if (read.status !== 0 || read.error || read.signal || read.stdout.includes("\uFFFD")) return null
  const fields = read.stdout.split("\0")
  const entries = new Map()
  for (let at = 0; at + 1 < fields.length; at += 2) {
    const [, mode, , sha] = fields[at].split(" ")
    entries.set(fields[at + 1], { mode: mode === "000000" ? "0" : mode, sha })
  }
  return entries
}

// A path under what is now a file is missing too. One that cannot be read is there,
// but matches nothing, so the checkout stays put and names it.
const UNREADABLE = { isFile: () => false, isDirectory: () => false, isSymbolicLink: () => false }

function onDisk(file) {
  try {
    return lstatSync(file, { throwIfNoEntry: false })
  } catch (error) {
    return error.code === "ENOTDIR" ? undefined : UNREADABLE
  }
}

// True when the file or link on disk is byte for byte the blob `sha`, so writing that blob there loses nothing.
function holdsBlob(file, stat, mode, sha) {
  try {
    const bytes = mode === "120000" && stat.isSymbolicLink() ? readlinkSync(file, { encoding: "buffer" })
      : mode.startsWith("100") && stat.isFile() ? readFileSync(file) : null
    return bytes !== null && createHash(sha.length === 64 ? "sha256" : "sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex") === sha
  } catch {
    return false
  }
}

// Whether Git records here if a file can be run.
function tracksModes(ask) {
  return process.platform !== "win32" && ask(["config", "--type=bool", "core.fileMode"])?.toString().trim() !== "false"
}

// The name in `names` that is the same file as `base` on a disk that ignores case or accents.
/* istanbul ignore next -- the disk coverage is measured on tells two spellings apart */
function otherSpelling(parent, names, base) {
  const here = lstatSync(path.join(parent, base), { bigint: true })
  const same = other => {
    const stat = lstatSync(path.join(parent, other), { bigint: true, throwIfNoEntry: false })
    return stat?.ino === here.ino && stat.dev === here.dev
  }
  const folded = text => text.normalize("NFC").toLowerCase()
  // Hard links share an inode, so prefer the name that differs only in spelling.
  return names.find(other => folded(other) === folded(base) && same(other)) ?? names.find(same) ?? base
}

// The name a path has on disk, which can differ in case from the one Git was asked to write. Null when its folder can't be listed.
function nameOnDisk(top, name) {
  const file = path.join(top, name)
  try {
    const parent = realpathSync.native(path.dirname(file))
    const base = path.basename(file)
    const names = readdirSync(parent)
    /* istanbul ignore next -- the disk coverage is measured on tells two spellings apart */
    const real = names.includes(base) ? base : otherSpelling(parent, names, base)
    return path.relative(realpathSync.native(top), path.join(parent, real)).split(path.sep).join("/")
  } catch {
    return null
  }
}

// Which of these paths Git leaves alone because they are outside a sparse checkout. A Git too old to say names none.
function outsideSparse(ask, top, files, encoding = "utf8") {
  if (!files.length || ask(["config", "--type=bool", "core.sparseCheckout"])?.toString().trim() !== "true") return new Set()
  const inside = ask(["-C", top, "sparse-checkout", "check-rules", "-z"], Buffer.from(files.map(file => `${file}\0`).join(""), encoding))
  if (!inside) return new Set()
  const written = new Set(inside.toString(encoding).split("\0"))
  return new Set(files.filter(file => !written.has(file)))
}

// The files among these that already hold what Git would write there, line endings and Git LFS included.
function alreadyWritten(ask, top, target, files) {
  const holds = new Set()
  const batches = []
  let size = 0
  for (const file of files) {
    // Past Git's output limit, or where the name can't go on one line, compare with what is stored.
    if (file.stat.size > 32 * 1024 * 1024 || /^[ \t]|[\r\n]/u.test(file.name)) {
      if (holdsBlob(path.join(top, file.name), file.stat, file.mode, file.sha)) holds.add(file)
      continue
    }
    if (!batches.length || batches.at(-1).length === 200 || size + file.stat.size > 32 * 1024 * 1024) {
      batches.push([])
      size = 0
    }
    batches.at(-1).push(file)
    size += file.stat.size
  }
  for (const batch of batches) {
    // The size Git prints is the stored one, so a random line marks where each file starts.
    const mark = `desk-${randomBytes(16).toString("hex")}`
    const shown = ask([`--attr-source=${target}`, "cat-file", "--filters", `--batch=${mark}`],
      Buffer.from(batch.map(({ sha, name }) => `${sha} ${name}\n`).join("")))
    const starts = []
    for (let at = shown ? shown.indexOf(`${mark}\n`) : -1; at !== -1; at = shown.indexOf(`${mark}\n`, at + 1)) starts.push(at)
    batch.forEach((file, at) => {
      const absolute = path.join(top, file.name)
      try {
        if (starts.length !== batch.length ? holdsBlob(absolute, file.stat, file.mode, file.sha)
          : shown.subarray(starts[at] + mark.length + 1, (starts[at + 1] ?? shown.length) - 1).equals(readFileSync(absolute))) holds.add(file)
      } catch { /* Gone or unreadable, so it is not known to match. */ }
    })
  }
  return holds
}

// Git counts an ignored file as one it may replace, so `read-tree -u`, `merge` and `reset` write over it, or clear the
// folder it is in, without a word (#4284). Ask this just before any of them. `lost` names the files Git has no copy of
// where the move writes, `mode` those of them that differ only in their permission, and `same` the incoming paths that already
// are on disk what it would write there, with the blob each brings in as `blobs`. Null when Git did not answer.
function untrackedInWay(git, from, to, env) {
  const ask = (args, input) => {
    const read = git(args, CHECKOUT_TIMEOUT_MS, env, input, true)
    return read.status === 0 && !read.error && !read.signal ? Buffer.from(read.stdout) : null
  }
  const written = ask(["diff-tree", "-r", "--raw", "--no-abbrev", "--no-renames", "--no-relative", "--diff-filter=AMT", "-z", from, to])
  if (!written) return null
  const layout = git(["rev-parse", "--show-toplevel"], CHECKOUT_TIMEOUT_MS, env)
  const top = layout.stdout.trimEnd()
  if (layout.status !== 0 || layout.error || !path.isAbsolute(top)) return null
  // One character per byte, so a name that is not UTF-8 still finds its file.
  const fields = written.toString("latin1").split("\0")
  // Each folder on the way, and whether it is in another repository, whose files Git does not list.
  const folders = new Map()
  let inWay = []
  for (let at = 0; at + 1 < fields.length; at += 2) {
    const [, mode, , sha, change] = fields[at].split(" ")
    const incoming = fields[at + 1]
    const parts = incoming.split("/")
    let nested = false
    // A file Git already tracks here is safe: it refuses to write over an edit. Something else in place of its folder is not.
    for (let depth = 1; depth <= (change === "A" ? parts.length : parts.length - 1); depth += 1) {
      const bytes = Buffer.from(parts.slice(0, depth).join("/"), "latin1")
      const key = bytes.toString("latin1")
      const last = depth === parts.length
      if (folders.has(key)) {
        nested = folders.get(key)
        // An incoming file can't share its name with an incoming folder.
        continue
      }
      const file = Buffer.concat([Buffer.from(`${top}/`), bytes])
      const stat = onDisk(file)
      if (!last && stat?.isDirectory()) {
        nested ||= Boolean(onDisk(Buffer.concat([file, Buffer.from("/.git")])))
        folders.set(key, nested)
        continue
      }
      // Git leaves a folder alone where a submodule goes.
      if (stat && !(last && mode === "160000" && stat.isDirectory()))
        inWay.push({ incoming, name: Buffer.from(bytes.toString()).equals(bytes) ? bytes.toString() : null, stat, mode, sha, last, nested })
      break
    }
  }
  if (!inWay.length) return { lost: [], mode: [], same: [], blobs: new Map(), top }
  const outside = outsideSparse(ask, top, inWay.map(({ incoming }) => incoming), "latin1")
  inWay = inWay.filter(({ incoming }) => !outside.has(incoming))
  // Git cannot be asked about a name that is not UTF-8.
  const lost = new Set(inWay.some(({ name }) => name === null) ? ["a file whose name is not UTF-8"] : [])
  inWay = inWay.filter(({ name }) => name !== null)
  const spelled = new Map([...new Set(inWay.map(({ name }) => name))].map(name => [name, nameOnDisk(top, name)]))
  for (const found of inWay) {
    found.disk = spelled.get(found.name) ?? found.name
    // Git lists nothing in a folder it can enter but not list, yet still writes over the files there.
    found.nested ||= spelled.get(found.name) === null
  }
  const list = (kind, names) => {
    const found = new Set()
    for (let at = 0; at < names.length; at += 50) {
      const listed = ask(["-C", top, "--literal-pathspecs", "ls-files", kind, "-z", "--", ...names.slice(at, at + 50)])
      if (!listed) return null
      for (const name of listed.toString().split("\0").slice(0, -1)) found.add(name)
    }
    return found
  }
  const named = [...new Set(inWay.map(({ disk }) => disk))]
  const others = list("--others", named)
  const tracked = others && list("--cached", [...new Set(inWay.filter(({ nested }) => nested).map(({ disk }) => disk))])
  if (!tracked) return null
  // macOS can keep a name's accents apart from their letters, and Git lists it with them joined.
  /* istanbul ignore next -- coverage is measured on Linux */
  const spelling = name => process.platform === "darwin" ? name.normalize("NFC") : name
  const listed = new Set([...others].map(spelling))
  const untracked = inWay.filter(({ disk, nested }) => listed.has(spelling(disk)) || (nested && !tracked.has(disk)))
  const modes = untracked.length > 0 && tracksModes(ask)
  const files = untracked.filter(({ last, mode, stat }) => last && mode.startsWith("100") && stat.isFile())
  const holds = alreadyWritten(ask, top, to, files)
  const wrongMode = files.filter(found => holds.has(found) && modes && Boolean(found.stat.mode & 0o100) !== (found.mode === "100755"))
  for (const found of wrongMode) holds.delete(found)
  for (const found of untracked) if (found.last && found.stat.isSymbolicLink() && holdsBlob(path.join(top, found.name), found.stat, found.mode, found.sha)) holds.add(found)
  const same = new Set([...holds].map(({ disk }) => spelling(disk)))
  for (const name of [...others, ...untracked.map(({ disk }) => disk)]) if (!same.has(spelling(name))) lost.add(spelling(name))
  return { lost: [...lost].sort(), mode: wrongMode.map(({ disk }) => spelling(disk)), same: [...holds].map(({ name }) => name).sort(), blobs: new Map([...holds].map(({ name, sha }) => [name, sha])), top }
}

/** The files at `root` that moving its checkout from `from` to `to` would destroy, ignored ones included; null when Git did not answer. `env` is what the command that moves it adds. */
export function lostToCheckout(move) {
  return inCheckoutsWay(move)?.lost ?? null
}

/** As `lostToCheckout`, with the untracked files that already are the incoming ones: `{ lost, same, top }`, `same` relative to `top`. */
export function inCheckoutsWay({ root, from, to, spawnGit = spawnSync, env = { GIT_LFS_SKIP_SMUDGE: process.env.GIT_LFS_SKIP_SMUDGE } }) {
  return untrackedInWay(runner(spawnGit, root), from, to, env)
}

// Which of these paths already are on disk what the target holds. A file matches by
// its bytes or as Git would store them, so line endings and LFS content count too. A
// path the target deletes matches once it is gone. Cut-short moves can leave hundreds.
function finishedPaths(git, top, files, incoming, whole) {
  const finished = matchingEntries(git, top, files, new Map(files.map(file => [file, [incoming.get(file)]])), whole)
  return finished && new Set(finished.keys())
}

// The first of each path's `versions` that is already on disk. `whole` collects the files that hold exactly its bytes.
function matchingEntries(git, top, files, versions, whole = new Set()) {
  const found = new Map()
  let regular = []
  for (const file of files) {
    const entries = versions.get(file)
    const stat = onDisk(path.join(top, file))
    const deleted = entries.find(({ mode }) => mode === "0")
    if (deleted && (!stat || stat.isDirectory())) {
      // A folder can already be where the deleted file was.
      found.set(file, deleted)
    } else if (stat?.isSymbolicLink() && entries.some(({ mode }) => mode === "120000")) {
      const link = git(["hash-object", "--stdin"], undefined, {}, readlinkSync(path.join(top, file)))
      if (link.status !== 0 || link.error || link.signal || !OBJECT_ID.test(link.stdout.trim())) return null
      const entry = entries.find(({ mode, sha }) => mode === "120000" && sha === link.stdout.trim())
      if (entry) found.set(file, entry)
    } else if (stat?.isFile() && entries.some(({ mode }) => mode.startsWith("100"))) regular.push(file)
  }
  for (const filters of [["--no-filters"], []]) {
    // A name Git would read as quoted, or as two names, goes alone.
    const alone = regular.filter(file => /^"|[\r\n]/u.test(file))
    const listed = regular.filter(file => !alone.includes(file))
    const hashed = [...alone.map(file => [[file], ["--", path.join(top, file)]]), ...(listed.length ? [[listed, null]] : [])]
    for (const [names, one] of hashed) {
      const read = one
        ? git(["-C", top, "hash-object", ...(filters.length ? filters : ["--path", names[0]]), ...one])
        : git(["-C", top, "hash-object", ...filters, "--stdin-paths"], CHECKOUT_TIMEOUT_MS, {}, `${names.join("\n")}\n`)
      if (read.status !== 0 || read.error || read.signal) return null
      const ids = lines(read.stdout)
      if (ids.length !== names.length || ids.some(id => !OBJECT_ID.test(id))) return null
      names.forEach((file, at) => {
        const entry = versions.get(file).find(({ mode, sha }) => mode.startsWith("100") && sha === ids[at])
        if (entry) found.set(file, entry)
        if (entry && filters.length) whole.add(file)
      })
    }
    regular = regular.filter(file => !found.has(file))
  }
  return found
}

// What `range` held at each of these paths, newest first, leaving out deletions. A person's log settings can hide versions from `git log`, but not from these two.
function versionsIn(git, top, range, files) {
  const ask = (args, input) => {
    const read = git(["-C", top, "--literal-pathspecs", ...args, "--", ...files], CHECKOUT_TIMEOUT_MS, { GIT_NO_REPLACE_OBJECTS: "1" }, input)
    return read.status !== 0 || read.error || read.signal ? null : read.stdout
  }
  const commits = ask(["rev-list", "--full-history", range])
  const read = commits && ask(["diff-tree", "--stdin", "-r", "-m", "--root", "--raw", "--no-abbrev", "--no-renames", "--no-relative", "--no-commit-id", "-z"], commits)
  if (read === null) return null
  const versions = new Map(files.map(file => [file, []]))
  const fields = read.split("\0")
  for (let at = 0; at + 1 < fields.length; at += 2) {
    const [, mode, , sha] = fields[at].split(" ")
    if (mode !== "000000") versions.get(fields[at + 1])?.push({ mode, sha })
  }
  return versions
}

// Git calls two texts the same when they are stored the same: whatever is typed inside an ident `$Id$` is left out.
// Only the stored bytes, or what Git writes to disk from them, show that history has everything in the file.
function keptWhole(git, top, file, { mode, sha }) {
  if (mode === "120000") return true
  let bytes
  try { bytes = readFileSync(path.join(top, file)) } catch { return false }
  return [["blob", sha], ["--filters", `--path=${file}`, sha]].some(args => {
    const read = git(["-C", top, "cat-file", ...args], CHECKOUT_TIMEOUT_MS, { GIT_NO_REPLACE_OBJECTS: "1" }, undefined, true)
    return read.status === 0 && !read.error && !read.signal && bytes.equals(read.stdout)
  })
}

// As finishedPaths, leaving out a file that Git only stores the same: it can hold words that are nowhere else.
function keptPaths(git, top, files, entries) {
  const whole = new Set()
  const finished = finishedPaths(git, top, files, entries, whole)
  return finished && new Set([...finished].filter(file => whole.has(file) || entries.get(file).mode === "0" || keptWhole(git, top, file, entries.get(file))))
}

// Files that hold a version the incoming commits have already replaced, so history keeps every byte.
// A version this checkout's own history held may be somebody going back to it on purpose, so it stays in the way.
function oldCopies(git, top, head, target, files) {
  const versions = files.length ? versionsIn(git, top, `${head}..${target}`, files) : null
  const found = versions && matchingEntries(git, top, files, versions)
  const held = found?.size ? versionsIn(git, top, head, [...found.keys()]) : null
  return held ? [...found].filter(([file, entry]) => !held.get(file).some(({ sha }) => sha === entry.sha) && keptWhole(git, top, file, entry)) : []
}

// Which of these files are staged just as a repair from this commit had already saved them under refs/desk/abandoned-index/.
// A repair that then failed left that staging where it was, so finishing it loses nothing.
function savedStaging(git, top, head, files) {
  const saved = new Set()
  if (!files.length) return saved
  const kept = lines(git(["for-each-ref", "--format=%(parent) %(objectname)", "refs/desk/abandoned-index/"]).stdout).map(line => line.split(" "))
  for (const [parent, id] of kept) {
    if (parent !== head) continue
    const read = git(["-C", top, "--literal-pathspecs", "diff-index", "--cached", "--no-renames", "--name-only", "-z", id, "--", ...files])
    if (read.status !== 0 || read.error || read.signal) continue
    const differs = new Set(read.stdout.split("\0"))
    for (const file of files) if (!differs.has(file)) saved.add(file)
  }
  return saved
}

// read-tree names only its first refusal. Look at both sides of the index: a staged
// edit can differ from HEAD even when the working file has been put back, and a
// path already staged at the target needs no checkout, even with a newer draft.
// `inWay` is what untrackedInWay said about this move.
function checkoutObstacles(git, head, target, earlier = [], inWay = {}) {
  const { mode: wrongMode = [], same = [] } = inWay
  const layout = git(["rev-parse", "--show-toplevel"])
  const top = layout.stdout.trimEnd()
  if (layout.status !== 0 || layout.error || !path.isAbsolute(top)) return null
  const paths = args => {
    const result = git(["-C", top, ...args])
    if (result.status !== 0 || result.error || result.signal || result.stdout.includes("\uFFFD")) return null
    return new Set(result.stdout.split("\0").slice(0, -1))
  }
  const cached = revision => paths(["diff-index", "--cached", "--no-renames", "--name-only", "-z", revision, "--"])
  const incoming = incomingEntries(git, head, target)
  const staged = cached(head)
  const different = cached(target)
  const work = paths(["ls-files", "--modified", "--others", "-z"])
  if (!incoming || !staged || !different || !work) return null
  const undone = new Set()
  // What an interrupted move staged and somebody has taken away since: nothing is left to lose there.
  const removed = new Map()
  const stagings = new Map(earlier.map(version => [version, cached(version.target)]))
  if ([...stagings.values()].includes(null)) return null
  // Staged at a version neither this branch, an interrupted move nor the target holds, so somebody means to commit it.
  const chosen = new Set([...staged].filter(file => different.has(file) && [...stagings.values()].every(staging => staging.has(file))))
  for (const version of earlier) {
    // A revert has no HEAD-to-target diff. If the interrupted move installed
    // its index, compare the working file against both versions as usual.
    const otherStaging = stagings.get(version)
    const newer = incomingEntries(git, version.target, target, { GIT_NO_REPLACE_OBJECTS: "1" })
    if (!newer) return null
    removed.set(version, [...staged].filter(file => version.entries.has(file) && !otherStaging.has(file) && !onDisk(path.join(top, file))))
    const put = [...newer.keys()].filter(file => staged.has(file) && version.entries.has(file) && otherStaging.has(file) && !incoming.has(file))
    const wrote = finishedPaths(git, top, put, version.entries)
    if (!wrote) return null
    const saved = savedStaging(git, top, head, put)
    for (const [file, entry] of newer) {
      if (!staged.has(file) || !version.entries.has(file) || (otherStaging.has(file) && !(saved.has(file) && wrote.has(file)))) continue
      if (!incoming.has(file)) undone.add(file)
      incoming.set(file, entry)
    }
  }
  const incomingPaths = new Set([...incoming.keys()].filter(file => different.has(file)))
  if (work.size) {
    const ask = (args, input) => {
      const read = git(args, CHECKOUT_TIMEOUT_MS, {}, input, true)
      return read.status === 0 && !read.error && !read.signal ? Buffer.from(read.stdout) : null
    }
    for (const file of outsideSparse(ask, top, [...incomingPaths].filter(file => !staged.has(file)))) incomingPaths.delete(file)
  }
  // An earlier move that was cut short has already written or deleted some paths.
  // Those are finished, not drafts.
  // A file that is only missing has nothing to lose: Git writes the incoming one.
  const missing = file => !staged.has(file) && incomingPaths.has(file) && incoming.get(file).mode !== "0" &&
    !onDisk(path.join(top, file))
  const touched = new Set([...staged, ...work].filter(file => !missing(file)))
  const changed = [...touched].filter(file => incomingPaths.has(file))
  const finished = finishedPaths(git, top, changed, incoming)
  if (!finished) return null
  const ignoredAmong = files => files.length ? paths(["--literal-pathspecs", "ls-files", "--others", "--ignored", "--exclude-standard", "-z", "--", ...files]) : new Set()
  const ignoredMode = ignoredAmong(wrongMode)
  if (!ignoredMode) return null
  // Taking one of these as finished would leave the checkout with a changed permission nobody asked for.
  for (const file of ignoredMode) finished.delete(file)
  const matches = [...finished].map(file => ({ file, ...incoming.get(file) }))
  const resumed = []
  const contested = new Set()
  for (const version of earlier) {
    const { entries, note } = version
    // Desk's own write is still on disk, but somebody has staged another version since. Settling the file would undo that staging, so it is named.
    const under = [...staged].filter(file => entries.has(file) && !finished.has(file) && !incoming.has(file))
    const wrote = finishedPaths(git, top, under, entries)
    if (!wrote) return null
    for (const file of wrote) if (!(note && isTheirs(note, top, file))) contested.add(file)
    const candidates = [...touched].filter(file => entries.has(file) && !finished.has(file) && (!chosen.has(file) || undone.has(file)) &&
      (incomingPaths.has(file) || (!incoming.has(file) && !staged.has(file))))
    const verified = keptPaths(git, top, candidates, entries)
    if (!verified) return null
    for (const file of new Set([...verified, ...removed.get(version).filter(file => candidates.includes(file))])) {
      const entry = entries.get(file)
      // Somebody's own: it was there before the update, or they put this text back since. Only the staging, which was Desk's, is undone.
      if (note && isTheirs(note, top, file)) {
        if (!undone.has(file)) continue
        matches.push({ file, ...incoming.get(file) })
        finished.add(file)
        continue
      }
      resumed.push({ path: file, entry: entry.mode === "0" ? null : entry })
      matches.push({ file, ...entry })
      finished.add(file)
    }
  }
  const older = oldCopies(git, top, head, target, changed.filter(file => !finished.has(file) && !staged.has(file)))
  // An ignored file is somebody's own, whatever version it matches.
  const ignored = ignoredAmong(older.map(([file]) => file))
  if (!ignored) return null
  for (const [file, entry] of older) {
    if (ignored.has(file)) continue
    resumed.push({ path: file, entry })
    matches.push({ file, ...entry })
    finished.add(file)
  }
  const drafts = new Set([...touched].filter(file => !finished.has(file) && (staged.has(file) || !same.includes(file))))
  const blocked = new Set(contested)
  // A deletion staged on both sides is absent from incomingPaths. Git still
  // protects untracked files there, including those inside a replacement folder.
  const deleted = new Set([...drafts].filter(file => incoming.get(file)?.mode === "0"))
  const untracked = deleted.size ? paths(["ls-files", "--others", "--exclude-standard", "-z"]) : new Set()
  if (!untracked) return null
  const untrackedWhereDeleted = file => untracked.has(file) && (deleted.has(file) || parentFile(file, deleted))
  // A file can also be in the way of a folder, in either direction.
  for (const file of drafts) if (parentFile(file, incomingPaths) || untrackedWhereDeleted(file)) blocked.add(file)
  for (const file of incomingPaths) {
    const parent = parentFile(file, drafts)
    if (parent) blocked.add(parent)
    else if (drafts.has(file)) blocked.add(file)
  }
  const pathsInWay = [...blocked].sort()
  return { blocked: pathsInWay, matches, staged: pathsInWay.some(file => staged.has(file)), earlier, inWay, resumed, top }
}

// A skipped save keeps the checkout behind by itself. Name any uncommitted file that would still hold it back once that save
// is settled: one the remote changed too. A file only the skipped save changed also differs from the target, but blocks nothing.
function behindSkipped(git, head, target) {
  const remote = git(["diff", "--no-relative", "--no-renames", "--name-only", "-z", `${head}...${target}`])
  const incoming = new Set(remote.status === 0 ? remote.stdout.split("\0") : [])
  // A file can be in the way of an incoming folder, or sit in a folder an incoming file replaces.
  const inWay = file => incoming.has(file) || parentFile(file, incoming) || [...incoming].some(path => path.startsWith(`${file}/`))
  const paths = (checkoutObstacles(git, head, target)?.blocked ?? []).filter(inWay)
  return { state: "behind", ...(paths.length ? { reason: "local_changes", paths } : { reason: "skipped_commits" }) }
}

// Whether any of these files is staged at a version neither commit holds, or holds words Git leaves out when it stores the
// move's version. Null when Git did not say.
function holdsOwnWork(git, head, prior, entries) {
  const layout = git(["rev-parse", "--show-toplevel"])
  const top = layout.stdout.trimEnd()
  if (layout.status !== 0 || layout.error || !path.isAbsolute(top)) return null
  const files = [...entries.keys()]
  const [atHead, atPrior] = [head, prior].map(revision => {
    const read = git(["-C", top, "diff-index", "--cached", "--no-renames", "--name-only", "-z", revision, "--"])
    return read.status !== 0 || read.error || read.signal ? null : new Set(read.stdout.split("\0"))
  })
  if (!atHead || !atPrior) return null
  if (files.some(file => atHead.has(file) && atPrior.has(file))) return true
  const stored = finishedPaths(git, top, files, entries)
  const kept = stored && keptPaths(git, top, [...stored], entries)
  return kept && kept.size < stored.size
}

function refusedCheckout({ blocked, matches }) {
  return { state: "behind", reason: "local_changes", paths: blocked.length ? blocked : matches.map(match => match.file) }
}

// A stopped repair can leave the old index beside the prepared one after
// update-ref. Equal tips alone do not prove that the index was installed.
export const INDEX_RECOVERY = "Wait for any Git writer to finish. Preserve the index, index.lock and the prepared index that a Desk index.lock names, then compare git diff --cached and git diff before retrying sync."

function indexFile(git) {
  const index = git(["rev-parse", "--path-format=absolute", "--git-path", "index"])
  const file = index.stdout.trimEnd()
  return index.status === 0 && !index.error && !index.signal && path.isAbsolute(file) ? file : null
}

function currentCheckout(git, file = indexFile(git)) {
  if (!file) return unverifiedIndex("Git did not say where this checkout's index is")
  // Another writer's lock is Git at work, and so is one whose Desk is still running. An archive never moves the checkout.
  const held = deskLock(file)
  if (!held || held.kind === "archiving" || (held.pid !== process.pid && processIsAlive(held.pid))) return { state: "current" }
  const clean = git(["diff-index", "--cached", "--quiet", "HEAD", "--"])
  if (clean.status === 0 && !clean.error && !clean.signal) return { state: "current" }
  return unverifiedIndex("index.lock is still beside the checkout's index, so an update probably stopped before the index was installed")
}

function unverifiedIndex(detail) {
  return { state: "behind", reason: "index_unverified", detail, fix: INDEX_RECOVERY }
}

const UNVERIFIED_MOVE = Symbol("unverified move")
const CAUGHT_UP = "desk: catch up with delivered commits"

// The index we inspect for an interrupted move must be the one we later lock.
function checkoutMove(git, upstream, head, target) {
  const index = indexFile(git)
  if (!index) return unverifiedIndex("Git did not say where this checkout's index is")
  clearDeadLock(git, index)
  const repair = { failed: false }
  const unfinished = unfinishedMove(git, index, upstream, head, target, repair)
  if (unfinished === UNVERIFIED_MOVE) return { state: "behind", reason: "moved" }
  const lost = !unfinished && upstream.merge === `refs/heads/${upstream.branch}` ? finishLostIndex({ git, index, branch: upstream.branch, head, target }) : null
  return lost ?? { index, unfinished, unsettled: repair.failed }
}

// The branch holds what a repair brought in, and its index could not be finished. Going on is safe, but the staging it left would
// undo that update with the next commit, so the checkout isn't called current while any is there.
function unlessUnsettled(git, move, result) {
  if (!move?.unsettled || (result.state !== "current" && result.state !== "caught_up")) return result
  const clean = git(["diff-index", "--cached", "--quiet", "HEAD", "--"])
  if (clean.status === 0 && !clean.error && !clean.signal) return result
  return unverifiedIndex("An earlier update reached this branch and Desk could not finish its index, so files it changed may be staged at their older version")
}

function forgetMove({ file, text }, restore) {
  try {
    if (readFileSync(file, "utf8") !== text) return
    if (restore) writeMove(file, restore.text)
    else removeWithRetry(file, { force: true })
  } catch { /* Leave the evidence for the next sync. */ }
}

// What a successful move leaves on record: repairs that landed before it and whose index is not finished yet.
// One that never landed must go. Files that match it later are somebody's own, not what Desk wrote.
function stillUnfinished(move, branch) {
  if (move?.branch && move.branch !== branch) return move
  const repairs = (move?.repairs ?? []).filter(({ landed }) => landed)
  return repairs.length ? { text: moveText({ branch, targets: [], repairs }) } : null
}

function rewriteMove(move, repairs) {
  const targets = move.targets.filter(target => !repairs.some(({ to, landed }) => landed && to === target))
  const text = targets.length || repairs.length ? moveText({ ...move, targets, repairs }) : null
  Object.assign(move, { targets, repairs })
  if (text === move.text) return
  if (text) writeMove(move.file, text)
  else removeWithRetry(move.file, { force: true })
  move.text = text
}

function unfinishedMove(git, index, upstream, head, fetched, outcome) {
  let move
  try { move = readMove(index) } catch { return UNVERIFIED_MOVE }
  if (!move || (move.branch && move.branch !== upstream.branch)) return null
  const { branch } = move
  const reached = (target, tip) => {
    const read = git(["merge-base", "--is-ancestor", target, tip], undefined, { GIT_NO_REPLACE_OBJECTS: "1" })
    return read.error || read.signal ? null : read.status
  }
  // Once Git has pruned a rewritten commit, nothing can prove which files Desk wrote.
  const pruned = target => {
    const read = git(["cat-file", "-e", target], undefined, { GIT_NO_REPLACE_OBJECTS: "1" })
    return !read.error && !read.signal && read.status === 1
  }
  // A checkout reset to a history that shares nothing with the recorded commit holds none of its changes.
  const unrelated = target => {
    const read = git(["merge-base", head, target], undefined, { GIT_NO_REPLACE_OBJECTS: "1" })
    return !read.error && !read.signal && read.status === 1
  }
  const targets = []
  const landed = new Set()
  const rewritten = new Set()
  for (const target of move.targets) {
    if (pruned(target)) continue
    const local = reached(target, head)
    if (local !== 0 && local !== 1) return UNVERIFIED_MOVE
    if (local === 0) {
      landed.add(target)
      continue
    }
    const remote = target === fetched ? 0 : reached(target, fetched)
    if (remote === 0) {
      targets.push(target)
      continue
    }
    // Older locks did not record their branch. A different upstream cannot
    // prove a rewrite, and neither can a failed ancestry check.
    if (remote !== 1) return UNVERIFIED_MOVE
    if (!branch || upstream.merge !== `refs/heads/${branch}` ||
        git(["symbolic-ref", "--short", "-q", "HEAD"]).stdout.trim() !== branch ||
        git(["rev-parse", "--verify", "-q", upstream.tracking]).stdout.trim() !== fetched) return null
    if (unrelated(target)) continue
    // The checkout can never move there now, but it still says which files Desk wrote.
    targets.push(target)
    rewritten.add(target)
  }
  let finished = "finished"
  if (move.repairs.length) {
    const repairs = move.repairs.map(repair => ({ ...repair, landed: repair.landed || landed.has(repair.to) }))
      .filter(repair => !repair.landed || landed.has(repair.to) || reached(repair.to, head) === 0)
    try { rewriteMove(move, repairs) } catch { /* The next sync writes it. */ }
    for (const repair of repairs.filter(repair => repair.landed)) {
      finished = finishLandedMove(git, index, move, repair)
      if (finished === "later") return UNVERIFIED_MOVE
      outcome.failed = finished === "failed"
      if (outcome.failed) break
    }
  }
  if (targets.length) {
    recordWritten(git, index, move, targets, head)
    return { ...move, targets, rewritten }
  }
  // Going on without it stops nothing that would have worked before, and the next sync tries again.
  if (finished === "failed") return null
  forgetMove(move)
  return null
}

const fileId = ({ ino, ctimeMs }) => `${ino}:${ctimeMs}`

// Whether `file` was there before Desk's update, or somebody changed it after Desk had stopped writing. Only its change time can say
// the second: its text may be just what Desk wrote.
function isTheirs({ written, kept, already }, top, file) {
  const stat = onDisk(path.join(top, file))
  return Boolean(stat) && (already.has(file) || stat.ctimeMs >= written || kept.get(file) === fileId(stat))
}

// A move that was killed may not have said when it stopped writing files. Nothing writes them while this holds the lock, so it had
// stopped by now. From here on, text somebody puts back is theirs, however long another file holds the update back (#4249). The next
// update takes the time off again, so note the files that are already theirs first.
function recordWritten(git, index, move, targets, head) {
  if (!move.branch) return
  let { written, kept } = move
  if (written) {
    const top = git(["rev-parse", "--show-toplevel"]).stdout.trimEnd()
    const original = { GIT_NO_REPLACE_OBJECTS: "1" }
    const wrote = targets.map(target => incomingEntries(git, git(["merge-base", head, target], undefined, original).stdout.trim(), target, original))
    if (!top || wrote.includes(null)) return
    const theirs = wrote.flatMap(entries => [...entries.keys()]).filter(file => isTheirs(move, top, file))
    kept = new Map(theirs.map(file => [file, fileId(onDisk(path.join(top, file)))]))
  } else written = writtenBy()
  const text = moveText({ ...move, written, kept })
  if (text === move.text || lockIndex(index, `moving this checkout to ${targets[0]}`, `Branch: ${move.branch}\n`) !== "locked") return
  try {
    if (readFileSync(move.file, "utf8") !== move.text) return
    writeMove(move.file, text)
    Object.assign(move, { text, written, kept })
  } catch { /* The next sync tries again. */ } finally {
    removeWithRetry(`${index}.lock`, { force: true })
  }
}

// The Git of a repair that died can move the branch after another session cleared the repair's lock and prepared index (#3731).
// The files and the branch are then right and the index is not, which looks like somebody's staging and holds back every later
// update. Stage what the repair would have: each path it brought in whose file is there, or that is staged just as it was before.
// The repair wrote and deleted every file first, so one that is missing now was removed or renamed since, and one that is back
// was put back. That staging is somebody's own.
// "later" while another writer has the index or Git is too slow to answer, and "failed" when trying again soon may not help.
function finishLandedMove(git, index, move, repair) {
  const { from, to } = repair
  const taken = lockIndex(index, `moving this checkout to ${to}`, `Branch: ${move.branch}\n`)
  if (taken !== "locked") return taken === "held" ? "later" : "failed"
  const failed = () => git.slow ? "later" : "failed"
  const prepared = `${index}.desk-${process.pid}`
  const run = (args, timeout, env, input) => git(args, timeout, { ...env, GIT_INDEX_FILE: prepared }, input)
  try {
    copyIndex(index, prepared)
    const top = git(["rev-parse", "--show-toplevel"]).stdout.trimEnd()
    const head = git(["rev-parse", "HEAD"]).stdout.trim()
    const incoming = incomingEntries(git, from, head)
    const brought = incomingEntries(git, from, to)
    const staged = revision => {
      const read = run(["diff-index", "--cached", "--name-only", "--no-relative", "--no-renames", "-z", revision, "--"])
      return read.status === 0 && !read.error && !read.signal ? read.stdout.split("\0").slice(0, -1) : null
    }
    const behind = staged(head)
    const changed = staged(from)
    if (!incoming || !brought || !behind || !changed) return failed()
    const files = behind.filter(file => incoming.has(file) && brought.has(file))
    const finished = finishedPaths(git, top, files, incoming)
    if (!finished) return failed()
    const untouched = new Set(files.filter(file => !changed.includes(file) && incoming.get(file).mode !== "0" && onDisk(path.join(top, file))))
    const matches = files.filter(file => finished.has(file) || untouched.has(file)).map(file => ({ file, ...incoming.get(file) }))
    // What was staged is kept under refs/desk/abandoned-index/ first.
    if (matches.length) {
      if (!stageMatchingFiles(run, head, matches)) return failed()
      renameWithRetry(prepared, index)
    }
    // Once is enough: anything staged from here on is somebody's own.
    rewriteMove(move, move.repairs.filter(other => other !== repair))
    return "finished"
  } catch {
    return "failed"
  } finally {
    try { removeScratchIndex(prepared) }
    finally { removeWithRetry(`${index}.lock`, { force: true }) }
  }
}

const sameEntry = (one, other) => one.mode === other.mode && (one.mode === "0" || one.sha === other.sha)

// Desk's own catch-up can move the branch without installing its index, and leave no record of it (#4384). Every file it brought in
// then looks staged at its older version, as if somebody had put it back, and holds up every later update.
// Git's index says which it was: each entry keeps the change time its file had when that entry was made. Staging a file after the move
// gives a later time, and staging only its content gives none. So an entry that still holds what the move replaced, with a time from
// before the move, was there all along, and the move's index never was. A file the move added has no entry to ask. It counts beside one
// that is proven, when the index is older than the move, or when the file is missing and nothing has come or gone in its folder since.
// After a recovery put files back, Git's next refresh gives their entries the new times, so those count too.
// Windows reports when a file was made instead, which proves nothing.
// Several moves can be lost one after another. A file's `steps` are the moves it still has to make from there, oldest first, each with
// the version it replaced: the file on disk can have stopped at any of them.
// `left` holds those files. `unsure` holds the files of a move whose every change is staged at the older version without such proof.
// Null when Git can't say.
function leftByLostIndex(git, top, head, branch, indexAt, putBack) {
  const none = { left: [], unsure: [], staged: new Map() }
  const windows = process.platform === "win32"
  const read = (args, input) => {
    const result = git(["-C", top, "--literal-pathspecs", ...args], CHECKOUT_TIMEOUT_MS, { GIT_NO_REPLACE_OBJECTS: "1" }, input)
    return result.status !== 0 || result.error || result.signal || result.stdout.includes("\uFFFD") ? null : result.stdout
  }
  const raw = ["-r", "--raw", "--no-abbrev", "--no-renames", "--no-relative", "-z"]
  const change = (fields, at) => {
    const [from, to, was, now, status] = fields[at].slice(1).split(" ")
    const entry = (mode, sha) => ({ mode: mode === "000000" ? "0" : mode, sha })
    return { file: fields[at + 1], status, from: entry(from, was), to: entry(to, now) }
  }
  const index = read(["diff-index", "--cached", ...raw.slice(1), head, "--"])?.split("\0")
  if (!index) return null
  const staged = new Map()
  for (let at = 0; at + 1 < index.length; at += 2) {
    const { file, status, from, to } = change(index, at)
    // Somebody is in the middle of a merge.
    if (status === "U") return none
    staged.set(file, { head: from, old: to })
  }
  if (!staged.size) return none
  const kept = [...staged].filter(([, { old }]) => old.mode !== "0").map(([file]) => file)
  const debug = kept.length ? read(["ls-files", "--debug", "-z", "--", ...kept]) : ""
  if (debug === null) return null
  const times = new Map()
  for (const [, file, ctime, mtime] of debug.matchAll(/([^\0]*)\0 {2}ctime: (\d+):\d+\n {2}mtime: (\d+):\d+\n(?: {2}(?:dev|uid|size): .*\n)*/gu))
    if (ctime !== "0" && mtime !== "0") times.set(file, Number(ctime))
  // Without a log of the branch there is no move to compare with.
  const logged = read(["log", "-g", "--max-count=1000", "--no-show-signature", "--date=unix", "--format=%T %gd %gs", `refs/heads/${branch}`])
  if (logged === null) return null
  const log = lines(logged).map(line => /^(?<tree>[0-9a-f]+) .*@\{(?<at>\d+)\} (?<why>.*)$/u.exec(line)?.groups)
  const moves = log.flatMap((move, at) => move?.why === CAUGHT_UP && log[at + 1] ? [{ at: Number(move.at), trees: `${log[at + 1].tree} ${move.tree}`, changes: new Map() }] : [])
  if (!moves.length) return none
  const changed = read(["diff-tree", "--stdin", ...raw], `${moves.map(({ trees }) => trees).join("\n")}\n`)?.split("\0")
  if (!changed) return null
  let next = 0
  let move = null
  for (let at = 0; at + 1 < changed.length;) {
    if (!changed[at].startsWith(":")) {
      // Git ends the line that names the two trees with a newline, even with -z.
      const end = changed[at].indexOf("\n")
      const named = moves.findIndex(({ trees }, place) => place >= next && trees === changed[at].slice(0, end))
      if (end === -1 || named === -1) return null
      move = moves[named]
      next = named + 1
      changed[at] = changed[at].slice(end + 1)
      continue
    }
    move.changes.set(changed[at + 1], change(changed, at))
    at += 2
  }
  const stepsFrom = (place, { file, from, to }) => {
    const steps = [{ at: moves[place].at, from }]
    let reached = to
    for (const later of moves.slice(0, place).reverse()) {
      const then = later.changes.get(file)
      if (!then) continue
      if (!sameEntry(then.from, reached)) return null
      steps.push({ at: later.at, from: then.from })
      reached = then.to
    }
    return sameEntry(staged.get(file).head, reached) ? steps : null
  }
  const found = new Map()
  const unsure = new Set()
  for (const [place, { at, changes }] of moves.entries()) {
    const brought = [...changes.values()]
    const old = brought.filter(({ file, from }) => staged.has(file) && sameEntry(staged.get(file).old, from))
    const held = old.map(item => ({ ...item, steps: stepsFrom(place, item) })).filter(({ steps }) => steps)
    if (!held.length) continue
    const missing = file => { const stat = onDisk(path.join(top, file)); return !stat || stat.isDirectory?.() }
    // Desk installs a move's index just before it moves the branch, which can take a moment.
    const never = at * 1000 - indexAt > 5_000
    const ours = file => putBack.has(file) && times.get(file) === Math.floor(putBack.get(file) / 1000)
    /* istanbul ignore next -- coverage is measured on Linux */
    const proven = windows ? [] : held.filter(({ file, from }) => never || times.get(file) < at || ours(file) ||
      (from.mode === "0" && missing(file) && (putBack.get(file) === null || unchangedSince(top, file, at))))
    // The newest moves come first, so an older one that was lost too adds its steps.
    for (const { file, steps } of proven.length ? [...proven, ...held.filter(({ from }) => from.mode === "0")] : [])
      found.set(file, { file, steps, ...staged.get(file) })
    if (proven.length || old.length !== brought.length) continue
    // Staged after the move, or deleted since, so it is somebody's own.
    const theirs = ({ file, from }) => !windows && (from.mode !== "0" || (missing(file) && !unchangedSince(top, file, at)))
    if (!held.some(theirs)) for (const { file } of held) unsure.add(file)
  }
  return { left: [...found.values()], unsure: [...unsure].filter(file => !found.has(file)), staged }
}

// True when nothing has come or gone in the file's folder since before the move.
function unchangedSince(top, file, at) {
  let folder = path.dirname(path.join(top, file))
  while (folder !== top && !onDisk(folder)) folder = path.dirname(folder)
  const stat = onDisk(folder)
  return Boolean(stat?.isDirectory?.()) && Math.floor(stat.ctimeMs / 1000) < at
}

// Which missing files such a move added and never wrote (`never`, with what the index held then), which of them somebody has deleted or
// renamed since (`theirs`), and which can be either (`unknown`). Neither is a guess worth making: one would bring back what somebody
// deleted, the other commit a deletion nobody made. Never written: its folder hasn't changed since before the move, or the move stopped
// before it got that far. Written: Desk saw it a moment ago, it is staged under another name, or the move wrote a later file.
// Git makes a move's deletions first and then writes its files in path order, so a later file says something only while it writes one at a
// time, and never about a file a filter can deliver late.
function neverWritten(git, top, { left, staged }, untouched, seen, putBack) {
  const place = ({ file, head }) => Buffer.from(`${head.mode === "0" ? "0" : "1"}${file}`)
  const before = (one, other) => Buffer.compare(place(one), place(other)) < 0
  const stat = file => onDisk(path.join(top, file))
  const never = new Map()
  const theirs = new Set()
  const unknown = []
  const gone = left.filter(({ file, head }) => head.mode !== "0" && (!stat(file) || stat(file).isDirectory?.()))
    .map(item => ({ ...item, added: item.steps.findLast(({ from }) => from.mode === "0") })).filter(({ added }) => added)
  if (!gone.length) return { never, theirs, unknown }
  const present = left.filter(item => item.head.mode !== "0" && !untouched.has(item.file) && !gone.some(({ file }) => file === item.file))
  const written = finishedPaths(git, top, present.map(({ file }) => file), new Map(present.map(({ file, head }) => [file, head])))
  const workers = git(["config", "--type=int", "--get", "checkout.workers"])
  const attributes = git(["-C", top, "check-attr", "-z", "filter", "--stdin"], undefined, {}, left.map(({ file }) => `${file}\0`).join(""))
  if (!written || (workers.status !== 0 && workers.status !== 1) || attributes.status !== 0) return null
  const inOrder = workers.status === 1 || workers.stdout.trim() === "1"
  const fields = attributes.stdout.split("\0")
  const plain = new Set(fields.filter((_, at) => at % 3 === 0 && ["unspecified", "unset"].includes(fields[at + 2])))
  const renamed = new Set([...staged.values()].filter(({ head, old }) => head.mode === "0" && old.mode !== "0").map(({ old }) => old.sha))
  for (const item of gone) {
    const { file, head, old, added: { at, from } } = item
    const ordered = inOrder && plain.has(file)
    // A file somebody restored later says nothing about the move.
    const reached = ordered && left.some(later => written.has(later.file) && later.steps.at(-1).at === at && before(item, later) && stat(later.file).ctimeMs < (at + 5) * 1000)
    const stopped = ordered && !reached && left.some(other => plain.has(other.file) && untouched.has(other.file) && other.steps.some(step => step.at === at) && before(other, item))
    const absent = stopped || putBack.get(file) === null || unchangedSince(top, file, at)
    if (seen.has(file) || renamed.has(head.sha) || (!absent && reached)) {
      if (old.mode === "0") theirs.add(file)
    } else if (!absent) unknown.push(file)
    // Somebody's file where its folder belongs keeps it from being written.
    else if (parentPaths(file).every(parent => !stat(parent) || stat(parent).isDirectory?.() || untouched.has(parent))) never.set(file, from)
  }
  return { never, theirs, unknown }
}

const parentPaths = file => file.split("/").slice(1).map((_, at) => file.split("/").slice(0, at + 1).join("/"))

// The last commit whose index Desk saw in place. Looking for a lost index costs a Git process, and a move that loses one always
// leaves the branch at another commit, so this one needs no second look.
const settledFile = index => path.join(path.dirname(index), "desk-index-settled")

function indexSettledAt(index) {
  try { return readFileSync(settledFile(index), "utf8").trim() } catch { return null }
}

function settleIndex(index, commit) {
  try { writeMove(settledFile(index), `${commit}\n`) } catch { /* The next sync looks again. */ }
}

// The files a recovery put back when the checkout changed branch under it, each with its new change time, or null where there was no file.
// Without this the next look would take Desk's own writing for an edit.
const putBackFile = index => path.join(path.dirname(index), "desk-files-put-back")

function filesPutBack(index, head) {
  try {
    const note = JSON.parse(readFileSync(putBackFile(index), "utf8"))
    return new Map(note.head === head ? note.files : [])
  } catch { return new Map() }
}

function notePutBack(index, top, head, files) {
  try {
    writeMove(putBackFile(index), JSON.stringify({ head, files: files.map(file => [file, onDisk(path.join(top, file))?.ctimeMs ?? null]) }))
  } catch { /* The next look keeps these files as they are. */ }
}

// Installs what that lost index held. The one it replaces is kept under refs/desk/abandoned-index/ first. A file somebody has edited
// since keeps its edit and loses only the staging. One that nobody has touched since before the move, and still holds what the move
// replaced, gets the version the branch has, and so does one the move never wrote. Whatever goes wrong, everything stays as it was.
// Null when there is nothing left to finish. Otherwise the answer for this update, which must not go on: Git would take a leftover for
// somebody's staging, or call it settled when upstream returns to the older version.
function finishLostIndex({ git, index, branch, head, target }) {
  if (indexSettledAt(index) === head) return null
  const moved = { state: "behind", reason: "moved" }
  const clean = git(["diff-index", "--cached", "--quiet", head, "--"])
  if (clean.status === 0) {
    settleIndex(index, head)
    return null
  }
  const stopped = (why, files = []) => git.slow ? moved
    : unverifiedIndex(`An earlier update stopped before its index was installed, and Desk could not finish it because ${why}${files.length ? `: ${files.join(", ")}` : ""}`)
  if (clean.status !== 1) return git.slow ? moved : unverifiedIndex("Git could not compare what is staged with this commit")
  const indexAt = onDisk(index)?.mtimeMs
  if (!indexAt) return null
  const checkedOut = () => [["symbolic-ref", "--short", "-q", "HEAD"], ["rev-parse", "HEAD"]].map(args => {
    const answer = git(args)
    return answer.status === 0 ? answer.stdout.trim() : null
  })
  const here = () => checkedOut().join("\n") === `${branch}\n${head}`
  const found = checkedOut()
  if (found.includes(null)) return moved
  // Another Desk has finished this update, or somebody has saved or switched. Whatever comes next looks at the checkout as it is now.
  if (found.join("\n") !== `${branch}\n${head}`) return null
  const top = git(["rev-parse", "--show-toplevel"]).stdout.trimEnd()
  const first = path.isAbsolute(top) ? leftByLostIndex(git, top, head, branch, indexAt, filesPutBack(index, head)) : null
  if (!first) return stopped("Git could not compare what is staged with earlier updates")
  if (!first.left.length) return unsureIndex(git, top, first, head, target)
  const files = first.left.map(({ file }) => file)
  const seen = new Set(files.filter(file => { const stat = onDisk(path.join(top, file)); return stat && !stat.isDirectory?.() }))
  const taken = lockIndex(index, `moving this checkout to ${head}`, `Branch: ${branch}\n`)
  if (taken !== "locked") return taken === "held" && (deskLock(index) || !existsSync(`${index}.lock`)) ? moved : stopped("the index is locked", files)
  const prepared = `${index}.desk-${process.pid}`
  const run = (args, timeout, env, input, bytes) => git(args, timeout, { ...env, GIT_INDEX_FILE: prepared }, input, bytes)
  try {
    const original = readFileSync(index)
    copyIndex(index, prepared)
    if (!here()) return moved
    const putBack = filesPutBack(index, head)
    const now = leftByLostIndex(run, top, head, branch, onDisk(index).mtimeMs, putBack)
    if (!now) return stopped("Git could not compare what is staged with earlier updates", files)
    // What is staged only since the first look is somebody's own, such as a file they have just taken out of the index.
    const left = now.left.filter(({ file, old }) => first.left.some(item => item.file === file && sameEntry(item.old, old)))
    // The versions each file can have stopped at: the one a move replaced, if nothing has changed the file since before that move, or
    // since the move that wrote it.
    const versions = new Map(left.map(({ file, head: entry, steps }) => {
      const stat = onDisk(path.join(top, file))
      const changed = stat && Math.floor(stat.ctimeMs / 1000)
      return [file, stat ? steps.filter(({ at, from }, step) => from.mode !== "0" && !sameEntry(from, entry) &&
        (changed < at || (step > 0 && changed <= steps[step - 1].at) || stat.ctimeMs === putBack.get(file))).map(({ from }) => from) : []]
    }))
    const whole = new Set()
    const untouched = matchingEntries(git, top, left.map(({ file }) => file).filter(file => versions.get(file).length), versions, whole)
    // Git can store two texts the same, so a file that only stores the same may hold words of its own.
    for (const [file, entry] of untouched ?? []) if (!whole.has(file) && !keptWhole(git, top, file, entry)) untouched.delete(file)
    const missing = untouched && neverWritten(git, top, { left, staged: now.staged }, untouched, seen, putBack)
    if (!missing) return stopped("Git could not compare the files", files)
    if (missing.unknown.length) {
      const [names, it] = [missing.unknown.map(shellQuotePath).join(" "), missing.unknown.length === 1 ? "it" : "them"]
      return unverifiedIndex(`An earlier update stopped before its index was installed, and nothing shows whether it never wrote ${missing.unknown.join(", ")} or somebody deleted ${it} since. To bring ${it} back, run git restore --staged --worktree -- ${names} from the top of the checkout. To keep ${it} deleted, run git commit -- ${names} there`)
    }
    for (const [file, entry] of missing.never) untouched.set(file, entry)
    const matches = left.filter(({ file }) => !untouched.has(file) && !missing.theirs.has(file)).map(({ file, head: entry }) => ({ file, ...entry }))
    if (!matches.length && !untouched.size) return null
    // Git moves a file on only from the version its entry names.
    for (const { file, old } of left) if (untouched.has(file) && !sameEntry(untouched.get(file), old)) matches.push({ file, ...untouched.get(file) })
    if (!(matches.length ? stageMatchingFiles(run, head, matches) : keepIndex(run, head))) return stopped("Git could not prepare the index", files)
    let before = null
    if (untouched.size) {
      const topGit = (args, ...rest) => git(["-C", top, ...args], ...rest)
      // A folder's files go first, or Git refuses the file that takes its place.
      const overrides = [...untouched].map(([file, entry]) => ({ path: file, entry: entry.mode === "0" ? null : entry })).sort((a, b) => (a.entry !== null) - (b.entry !== null))
      before = buildTreeWithOverrides({ topGit, gitDir: path.dirname(index), baseCommit: head, overrides })
      if (!before.ok) return stopped("Git could not prepare the files", files)
      if (!here()) return moved
      const inWay = untrackedInWay(run, before.tree, head, { GIT_LFS_SKIP_SMUDGE: "0" })
      if (!inWay) return stopped("Git could not compare the files", files)
      if (inWay.lost.length) return stopped("files Git has no copy of are in the way", inWay.lost)
      // Git won't write over a file whose change time differs from its entry's, as after a recovery put it back.
      run(["-C", top, "update-index", "-q", "--refresh"])
      const wrote = run(["read-tree", "-m", "-u", before.tree, head], CHECKOUT_TIMEOUT_MS, { GIT_LFS_SKIP_SMUDGE: "0" })
      if (wrote.status !== 0 || wrote.error || wrote.signal) return stopped("Git could not write the files", files)
    }
    // A save or a switch needs no lock on this index, so one can land at any moment until it is installed, and the index belongs to neither.
    // After a save the files already hold what its branch holds, and the next update finishes the rest. Another branch gets them back as they were.
    const goBack = published => {
      const switched = git(["symbolic-ref", "--short", "-q", "HEAD"]).stdout.trim() !== branch
      if (published) copyIndex(index, prepared)
      const smudge = { GIT_LFS_SKIP_SMUDGE: "0" }
      // An ignored file somebody has made meanwhile is one Git would write over without a word.
      const kept = switched && before ? untrackedInWay(run, head, before.tree, smudge)?.lost.length === 0 : true
      const back = switched && before && kept ? run(["read-tree", "-m", "-u", head, before.tree], CHECKOUT_TIMEOUT_MS, smudge) : { status: kept ? 0 : 1 }
      if (published) {
        writeFileSync(prepared, original)
        renameWithRetry(prepared, index)
      }
      if (switched && before && back.status === 0) notePutBack(index, top, head, [...untouched.keys()])
      return back.status === 0 ? moved : stopped("the checkout changed branch meanwhile and Git could not put these files back", [...untouched.keys()])
    }
    if (!here()) return goBack(false)
    renameWithRetry(prepared, index)
    if (!here()) return goBack(true)
    if (putBack.size) removeWithRetry(putBackFile(index), { force: true })
    return null
  } catch (error) {
    // The next sync tries again.
    return stopped(`of an error (${error.code ?? error.message})`, files)
  } finally {
    try { removeScratchIndex(prepared) }
    finally { removeWithRetry(`${index}.lock`, { force: true }) }
  }
}

// Every change of an update is staged at the older version, and nothing shows whether the update's index was lost or somebody did that.
// Neither is undone. Desk says so while the checkout would otherwise read as current, or while the next update would settle it unseen.
function unsureIndex(git, top, { unsure, staged }, head, target) {
  if (!unsure.length) return null
  const missing = unsure.some(file => staged.get(file).old.mode === "0" && !onDisk(path.join(top, file)))
  if (head !== target && !missing) {
    const returns = git(["-C", top, "--literal-pathspecs", "diff-index", "--cached", "--name-only", "--no-renames", "--no-relative", "-z", target, "--", ...unsure])
    const differs = returns.status === 0 && !returns.error && !returns.signal ? new Set(returns.stdout.split("\0")) : new Set()
    if (unsure.every(file => differs.has(file))) return null
  }
  return unverifiedIndex(`An earlier update may have stopped before its index was installed: ${unsure.join(", ")} ${unsure.length === 1 ? "is" : "are"} staged as before it, and nothing shows whether somebody chose that. If nobody did, run git restore --staged on ${unsure.length === 1 ? "it" : "them"}`)
}

// The tree to put back when the branch refused to move: what the branch holds now,
// plus what was staged before the move. Matching files were already on disk, including
// files the branch does not track, so going back to the branch alone would delete them.
// Only a rollback needs this, so only a rollback pays for it.
function treeBeforeMove(git, file, snapshot, head, tip) {
  // Without an index nothing was staged. An empty one would stage every file's deletion.
  if (!snapshot) return tip
  const run = (args, input) => {
    const result = git(args, undefined, { GIT_INDEX_FILE: file }, input)
    return result.status === 0 && !result.error && !result.signal ? result.stdout : null
  }
  try {
    writeFileSync(file, snapshot)
    if (tip !== head) {
      // A save landed meanwhile. Its own version of a path wins over the staged one.
      const staged = run(["diff-index", "--cached", "--raw", "--no-abbrev", "--no-renames", "--no-relative", "-z", head, "--"])?.split("\0")
      const saved = diffNameOnly(git, head, tip)
      if (!staged || !saved || run(["read-tree", tip]) === null) return null
      const theirs = new Set(saved)
      const lines = []
      for (let at = 0; at + 1 < staged.length; at += 2) {
        const [, mode, , sha] = staged[at].split(" ")
        if (!theirs.has(staged[at + 1])) lines[mode === "000000" ? "unshift" : "push"](`${mode === "000000" ? "0" : mode} ${sha}\t${staged[at + 1]}\0`)
      }
      if (lines.length && run(["update-index", "-z", "--index-info"], lines.join("")) === null) return null
    }
    const tree = run(["write-tree"])?.trim()
    return OBJECT_ID.test(tree ?? "") ? tree : null
  } finally {
    removeScratchIndex(file)
  }
}

// Takes the files in `same` back out of the index, so that undoing the move leaves them alone. Answers with the tree the index then holds.
function withoutKept(git, onIndex, index, target, { same, top }) {
  if (!same.length) return target
  const topGit = (args, ...rest) => git(["-C", top, ...args], ...rest)
  const tree = buildTreeWithOverrides({ topGit, gitDir: path.dirname(index), baseCommit: target, overrides: same.map(file => ({ path: file, entry: null })) })
  if (!tree.ok) return null
  const dropped = onIndex(["-C", top, "update-index", "-z", "--index-info"], undefined, {}, same.map(file => `0 ${"0".repeat(target.length)}\t${file}\0`).join(""))
  return dropped.status === 0 && !dropped.error && !dropped.signal ? tree.tree : null
}

// A Git that was killed leaves its own lock beside the index it was writing, and that would refuse every later Git call on it.
function removeScratchIndex(file) {
  for (const left of [`${file}.lock`, file]) removeWithRetry(left, { force: true })
}

// No writer can stage a path between the rollback snapshot and read-tree.
// For a repair, keep the proposed staging private until the branch moves too.
// `install` gets a runner on the prepared index, the tree a rollback goes back to
// and a way to install the prepared index, which an ordinary move does before the branch moves.
function installCheckout({ git, index, head, target, branch, obstacles, stillAtHead }, install) {
  if (obstacles?.blocked.length && !obstacles.staged) return refusedCheckout(obstacles)
  // Reaching the target proves that a dead repair prepared its index, except where the branch was there all along.
  const taken = lockIndex(index, `${obstacles && head !== target ? "repairing" : "moving"} this checkout to ${target}`, `Branch: ${branch}\n`)
  // Another Desk is moving this checkout or staging an archive in it, or has just finished: nobody's edit is in the way.
  if (taken === "held" && (deskLock(index) || !existsSync(`${index}.lock`))) return { state: "behind", reason: "moved" }
  if (taken !== "locked") return obstacles ? refusedCheckout(obstacles) : { refusal: { stderr: "" } }
  const lock = `${index}.lock`
  const prepared = `${index}.desk-${process.pid}`
  const run = (args, timeout, env, input, raw) => git(args, timeout, { ...env, GIT_INDEX_FILE: prepared }, input, raw)
  let published = false
  let keep = false
  const publish = () => {
    renameWithRetry(prepared, index)
    published = true
    removeWithRetry(lock, { force: true })
  }
  try {
    if (existsSync(index)) copyIndex(index, prepared)
    if (!stillAtHead()) return { state: "behind", reason: "moved" }
    if (obstacles) {
      if (obstacles.blocked.length && !clearAbandonedMoves(run, head, new Set(obstacles.blocked))) return refusedCheckout(obstacles)
      // Somebody can stage an edit between the comparison and the lock, so compare again now that nobody can.
      const remaining = checkoutObstacles(run, head, target, obstacles.earlier, obstacles.inWay)
      if (!remaining || remaining.blocked.length) return refusedCheckout(remaining ?? obstacles)
      obstacles = remaining
    }
    let base = head
    if (obstacles?.resumed.length) {
      // Compare the newer checkout against HEAD plus just the verified writes.
      // Staging them alone would leave Git comparing them with the wrong tree.
      const topGit = (args, ...rest) => git(["-C", obstacles.top, ...args], ...rest)
      const tree = buildTreeWithOverrides({ topGit, gitDir: path.dirname(index), baseCommit: head, overrides: obstacles.resumed })
      if (!tree.ok) return { state: "behind", reason: "moved" }
      base = tree.tree
    }
    if (obstacles?.matches.length && !stageMatchingFiles(run, head, obstacles.matches)) return git.slow ? { state: "behind", reason: "moved" } : refusedCheckout(obstacles)
    const snapshot = existsSync(prepared) ? readFileSync(prepared) : null
    const rollbackTree = tip => treeBeforeMove(git, `${prepared}-before`, snapshot, head, tip)
    if (obstacles && !stillAtHead()) return { state: "behind", reason: "moved" }
    // After an uncertain ref write a repair preserves the prepared index, even if the ref cannot be read.
    keep = obstacles !== null
    const result = install(run, rollbackTree, publish, obstacles === null, base)
    if (obstacles && result.state === "caught_up") publish()
    keep = keep && result.reason === "index_unverified"
    return result
  } finally {
    if (!published && !keep) {
      try { removeScratchIndex(prepared) }
      finally { removeWithRetry(lock, { force: true }) }
    }
  }
}

// Never `git add` a file that could have changed since the comparison.
function stageMatchingFiles(git, head, matches) {
  const staged = git(["diff-index", "--cached", "--name-only", "--no-relative", "--no-renames", "-z", head, "--"])
  if (staged.status !== 0 || staged.error || staged.signal || staged.stdout.includes("\uFFFD") ||
      (staged.stdout && !staged.stdout.endsWith("\0"))) return false
  const dirty = new Set(staged.stdout.split("\0"))
  if (matches.some(({ file }) => dirty.has(file)) && !keepIndex(git, head)) return false
  // Deletions first: Git refuses a folder's files while the file they replace is still listed.
  const ordered = [...matches].sort((a, b) => (b.mode === "0") - (a.mode === "0"))
  const entries = ordered.map(({ mode, sha, file }) => `${mode} ${sha}\t${file}\0`).join("")
  const updated = git(["update-index", "-z", "--index-info"], GIT_TIMEOUT_MS, {}, entries)
  if (updated.status !== 0 || updated.error || updated.signal) return false
  // An entry set this way has no file times yet, and where a folder replaces a file
  // Git counts that as an edit. This status says only that some other file differs.
  git(["update-index", "-q", "--refresh"])
  return true
}

/**
 * A move stopped part way can leave a staged rename whose files were put back: the index holds the destination, the
 * working tree still holds the source with exactly `head`'s bytes, and the destination is gone from disk. Nobody's work
 * lives in the working tree for it, yet every catch-up refuses the stale entry. The index is first kept whole as a commit
 * under `refs/desk/abandoned-index/`, then only renames obstructing this checkout are put back to `head`.
 */
function clearAbandonedMoves(git, head, blocked) {
  const top = git(["rev-parse", "--show-toplevel"]).stdout.trim()
  const fields = git(["diff", "--cached", "-M", "--no-relative", "--name-status", "-z", head]).stdout.split("\0")
  const lines = []
  for (let at = 0; at < fields.length - 1; at += fields[at].startsWith("R") ? 3 : 2) {
    const [status, from, to] = fields.slice(at, at + 3)
    if (!status.startsWith("R") || (!blocked.has(from) && !blocked.has(to)) || existsSync(path.join(top, to))) continue
    const [mode, , sha] = git(["--literal-pathspecs", "ls-tree", "--full-tree", head, "--", from]).stdout.split(/\s/u)
    if (sha !== git(["hash-object", "--path", from, "--", path.join(top, from)]).stdout.trim()) continue
    lines.push(`${mode} ${sha}\t${from}`, `0 ${"0".repeat(sha.length)}\t${to}`)
  }
  if (lines.length === 0) return 0
  if (!keepIndex(git, head) || git(["update-index", "-z", "--index-info"], GIT_TIMEOUT_MS, {}, `${lines.join("\0")}\0`).status !== 0) return 0
  // An entry set this way has no file times yet, so Git would take a source the target deletes for an edit.
  git(["update-index", "-q", "--refresh"])
  return lines.length / 2
}

/**
 * Moves the checkout with its upstream only when both name the same branch. A checkout on another branch (a worktree on a
 * feature branch that tracks the default branch) keeps its branch: moving it would move the work it holds.
 */
function followsUpstream(options) {
  options.git.slow = null
  options.git.levelAt = options.head === options.target ? options.head : null
  return namingSlowGit(options.git, followUpstream(options))
}

function followUpstream({ root, env, spawnGit, delivered, git, upstream, head, target, move }) {
  if (upstream.merge !== `refs/heads/${upstream.branch}`) return { state: "other_branch" }
  if (git(["symbolic-ref", "--short", "-q", "HEAD"]).stdout.trim() !== upstream.branch) return { state: "other_branch" }
  if (root && isCrewWorkspace(root) && head !== target &&
      git(["merge-base", "--is-ancestor", head, target], undefined, { GIT_NO_REPLACE_OBJECTS: "1" }).status !== 0)
    return git.slow ? { state: "behind", reason: "moved" } : followCrewBatch({ root, env, spawnGit, delivered, git, upstream, head, target })
  // A push can be the first move after a save, before the next session sync.
  move ??= checkoutMove(git, upstream, head, target)
  if (move.state) return move
  const { index, unfinished } = move
  const earlier = []
  for (const prior of unfinished?.targets ?? []) {
    if (prior === target) continue
    const original = { GIT_NO_REPLACE_OBJECTS: "1" }
    const read = git(["merge-base", head, prior], undefined, original)
    const base = read.stdout.trim()
    if (read.status !== 0 || read.error || read.signal || !OBJECT_ID.test(base)) return { state: "behind", reason: "moved" }
    const entries = incomingEntries(git, base, prior, original)
    const incoming = base === head ? incomingEntries(git, head, target, original) : null
    if (!entries || (base === head && !incoming)) return { state: "behind", reason: "moved" }
    // Going there first would settle a file upstream has put back since, and with it anything staged over Desk's write.
    const returned = incoming && [...entries.keys()].some(file => !incoming.has(file))
    // So it would for text somebody staged since, or typed where Git doesn't look.
    const own = base === head && !returned ? holdsOwnWork(git, head, prior, entries) : false
    if (own === null) return { state: "behind", reason: "moved" }
    if (base === head && !returned && !own && unfinished.targets.length === 1 && !unfinished.rewritten.size) {
      const finished = catchUp({ git, index, upstream, head, target: prior })
      if (finished.state !== "caught_up") return finished
      forgetMove(unfinished, stillUnfinished(unfinished, upstream.branch))
      return unlessUnsettled(git, move, catchUp({ git, index, upstream, head: prior, target }))
    }
    // Never rewind a save, or mistake a file changed only by that save for
    // one the interrupted checkout wrote. Verify each possible version.
    // Text that upstream's history holds is never lost, so only a commit that was force-pushed away needs the note.
    earlier.push({ target: prior, entries, note: unfinished.rewritten.has(prior) ? unfinished : null })
  }
  const followed = unlessUnsettled(git, move, catchUp({ git, index, upstream, head, target, earlier }))
  if (unfinished && followed.state !== "behind") forgetMove(unfinished, stillUnfinished(unfinished, upstream.branch))
  if (followed.state === "caught_up") settleIndex(index, target)
  return followed
}

// Another worker can finish the same checkout before we move the index or the branch.
// With --no-ahead-behind Git reports +0 -0 only for identical tips and skips the history walk.
function alreadyInstalled(git, upstream, target) {
  const status = git(["--no-optional-locks", "status", "--porcelain=v2", "--branch", "--no-ahead-behind", "--untracked-files=normal", "--ignore-submodules=none"],
    undefined, { GIT_NO_REPLACE_OBJECTS: "1" })
  const report = lines(status.stdout)
  return status.status === 0 && !status.error && !status.signal && !status.stderr &&
    report.includes(`# branch.oid ${target}`) && report.includes(`# branch.head ${upstream.branch}`) &&
    report.includes(`# branch.upstream ${upstream.tracking.replace(/^refs\/remotes\//u, "")}`) &&
    report.includes("# branch.ab +0 -0") && report.every(line => line.startsWith("# "))
}

/**
 * Moves the shared checkout's branch from `head` to `target` the way `git checkout` would, only while the branch still
 * points at `head`: `{ state: "current" | "caught_up" | "behind", paths?, reason? }`. A path another session changed, or
 * an untracked file in the way, leaves the checkout where it was (`behind`), naming what stopped it.
 */
function catchUp({ git, index, upstream, head, target, earlier = [] }) {
  // Moving the checkout writes its files, so Git LFS must smudge them: with the skip on, a changed LFS file would land as its pointer.
  const smudge = { GIT_LFS_SKIP_SMUDGE: "0" }
  const changed = { state: "behind", reason: "moved" }
  const onBranch = () => {
    const branch = git(["symbolic-ref", "--short", "-q", "HEAD"])
    return branch.status === 0 && !branch.error && branch.stdout.trim() === upstream.branch
  }
  const stillAtHead = () => onBranch() && git(["rev-parse", "HEAD"]).stdout.trim() === head
  const now = git(["rev-parse", "HEAD"]).stdout.trim()
  const level = head === target
  if (now === target && ((level && !earlier.length) || alreadyInstalled(git, upstream, target))) return currentCheckout(git, index)
  if (now !== head || !onBranch()) return changed
  const refused = (run, result, remaining = checkoutObstacles(run, head, target, [], result)) => {
    if (alreadyInstalled(git, upstream, target)) return { state: "current" }
    if (result.lost?.length && !remaining?.blocked.length) return { state: "behind", reason: "local_changes", paths: result.lost }
    if (remaining?.blocked.length || remaining?.matches.length) return refusedCheckout(remaining)
    // Git refused these files, but never said whether they hold an edit or only what an interrupted move wrote.
    if (!remaining && git.slow) return { state: "behind", reason: "moved" }
    const named = [...result.stderr.matchAll(/^(?:error: )?Entry '(.+)' (?:not uptodate|would be overwritten)/gmu)].map((match) => match[1])
    return { state: "behind", reason: "local_changes", paths: [...new Set([...named, ...namedUntrackedPaths(result.stderr)])] }
  }
  const uncertain = why => unverifiedIndex(`${why}, so the checkout's index may not match its branch`)
  const switched = () => uncertain("The checkout changed branch during the update")
  const attempt = obstacles => installCheckout({ git, index, head, target, branch: upstream.branch, obstacles, stillAtHead }, (run, rollbackTree, publish, ordinary, base) => {
    // Even a clean retry can write a newer version than the one on record.
    // Until the branch moves, either version may be left on disk.
    let installing
    const inWay = untrackedInWay(run, base, target, smudge)
    if (!inWay) return changed
    if (inWay.lost.length) return ordinary ? { refusal: { stderr: "", ...inWay } } : refused(run, { stderr: "", ...inWay })
    // What is already here is somebody's own if this update stops part way, unless an earlier one of Desk's may have written it.
    // A repair has staged those files by now, so ask what was found before it. Decide it again at each update: one that was
    // somebody's own and is gone now is Desk's once Desk writes it.
    const alreadyHere = () => {
      const read = readMove(index)
      const note = read && (!read.branch || read.branch === upstream.branch) ? read : { targets: [], kept: new Map(), already: new Set() }
      const mayBeDesks = (file, blob) => note.targets.includes(target) || earlier.some(({ entries }) => entries.get(file)?.sha === blob)
      const found = [...inWay.blobs, ...(obstacles?.inWay.blobs ?? [])].filter(([file, blob]) => !mayBeDesks(file, blob) || isTheirs(note, inWay.top, file))
      return [...[...note.already].filter(file => onDisk(path.join(inWay.top, file))), ...found.map(([file]) => file)]
    }
    // So can a move beside the note of one whose index is not finished yet, or one that writes a target's files again.
    const beside = ordinary && !earlier.length && existsSync(unfinishedFile(index)) ? readMove(index) : null
    if (ordinary && (!beside || beside.repairs.length || beside.written)) {
      try {
        installing = recordUnfinished(index, { target, branch: upstream.branch, already: alreadyHere() })
      } catch (error) {
        return unverifiedIndex(`Desk could not record the checkout target (${error.code})`)
      }
    }
    if (!ordinary) {
      // Its target stays in the lock, but the time has to go before it writes.
      try {
        const previous = readMove(index)
        const already = alreadyHere()
        if (already.length || previous?.already.size) installing = recordUnfinished(index, { target, branch: upstream.branch, already })
        else if (previous?.written) {
          const text = moveText({ ...previous, written: undefined })
          writeMove(previous.file, text)
          installing = { file: previous.file, text, previous }
        }
      } catch {
        return changed
      }
    }
    // A refusal or successful rollback undoes only this attempt. If files were written again, the note takes a new time.
    const settled = (result, wrote = false) => {
      const previous = installing?.previous
      const before = wrote && previous?.written ? { text: moveText({ ...previous, written: writtenBy() }) } : previous
      if (installing) forgetMove(installing, result.state === "caught_up" || result.state === "current" ? stillUnfinished(previous, upstream.branch) : before)
      return result
    }
    // A repair still holds the lock naming its target. If it cannot put the
    // files back, transfer that target to the marker before releasing the lock.
    // The earlier target remains evidence for any files this attempt never wrote.
    const unfinishedRepair = (inWay = []) => {
      try {
        recordUnfinished(index, { target, branch: upstream.branch, written: writtenBy() })
        return inWay.length ? { state: "behind", reason: "local_changes", paths: inWay } : changed
      } catch (error) {
        return uncertain(`Desk could not record the interrupted repair (${error.code})`)
      }
    }
    // Git checks every file before it writes any, so a refusal leaves them all alone. Any other failure, such as a full disk or a
    // folder it cannot write in, can come after some were written.
    const move = run(["read-tree", "-m", "-u", base, target], CHECKOUT_TIMEOUT_MS, smudge)
    if (move.error || move.signal) return ordinary ? uncertain("Git did not confirm the checkout update") : unfinishedRepair()
    if (move.status !== 0) return settled(ordinary ? { refusal: { ...inWay, ...move } } : refused(run, { ...inWay, ...move }), !/not uptodate|would be overwritten/u.test(move.stderr))
    // An ordinary move keeps Git's usual ordering: the index is visible to
    // other workers before the branch compare-and-swap.
    if (ordinary) {
      try {
        if (installing) Object.assign(installing, recordUnfinished(index, { target, branch: upstream.branch, written: writtenBy() }), { previous: installing.previous })
      } catch { /* The next sync takes its own time for it. */ }
      publish()
    }
    // Address the original branch directly. A switch at the same commit would
    // also pass an object-ID comparison through HEAD and advance the wrong branch.
    if (!onBranch()) return ordinary ? changed : switched()
    const advanced = git(["update-ref", "--no-deref", "-m", CAUGHT_UP, upstream.merge, target, head])
    if (!onBranch()) return ordinary ? changed : switched()
    if (advanced.status === 0 && !advanced.error && !advanced.signal) return settled({ state: "caught_up" })
    // An exit status is not proof that the ref stayed put: update-ref can
    // time out after it has committed. Do not undo a possibly installed tree.
    const read = git(["rev-parse", "--verify", "-q", upstream.merge])
    const tip = read.stdout.trim()
    if (read.status !== 0 || read.error || read.signal || !OBJECT_ID.test(tip)) return uncertain("Git did not report where the branch is after the update")
    if (tip === target && (!ordinary || advanced.error || advanced.signal)) return onBranch() ? settled({ state: "caught_up" }) : switched()
    if (alreadyInstalled(git, upstream, target)) return settled({ state: "current" })
    // A save can land on top of an update that Git did not confirm.
    const landed = !ordinary && tip !== head && git(["merge-base", "--is-ancestor", target, tip], undefined, { GIT_NO_REPLACE_OBJECTS: "1" }).status !== 1
    const rollback = rollbackTree(tip)
    const onIndex = ordinary ? git : run
    // A file that was already there before the update stays when the update is undone.
    const before = rollback ? withoutKept(git, onIndex, index, target, inWay) : null
    // An ignored file made since the update can be where a deleted one goes back.
    const since = before ? untrackedInWay(onIndex, before, rollback, smudge)?.lost : null
    const back = since?.length === 0 &&
      onIndex(["read-tree", "-m", "-u", before, rollback], CHECKOUT_TIMEOUT_MS, smudge)
    if (!back || back.status !== 0 || back.error || back.signal) {
      if (ordinary || landed) return uncertain(since?.length ? `The update could not be undone because of ${since.join(", ")}`
        : "Git did not finish restoring the checkout after the branch update")
      return unfinishedRepair(since ?? [])
    }
    if (landed) publish()
    // The branch did not take the update, so the index from before it is the right one,
    // and any file still holding the incoming version matches at the next sync.
    return settled(changed, true)
  })
  // A plain read-tree would silently skip a path upstream changed and reverted.
  if (earlier.length) {
    const inWay = untrackedInWay(git, head, target, smudge)
    const obstacles = inWay && checkoutObstacles(git, head, target, earlier, inWay)
    if (!obstacles) return changed
    // A level checkout has nothing coming in, so only Desk's own writes need undoing.
    if (level && !obstacles.blocked.length && !obstacles.matches.length) return currentCheckout(git, index)
    if (obstacles.matches.length || obstacles.blocked.length) return attempt(obstacles)
  }
  // Git's index may hold stale file stamps, and refreshing them stats every file; do it only when the move is refused for them.
  let first = attempt(null)
  if (first.refusal && /not uptodate/u.test(first.refusal.stderr)) {
    git(["update-index", "-q", "--refresh"])
    if (!stillAtHead()) return changed
    first = attempt(null)
  }
  // Another worker can finish the same move while this one waits for the lock.
  if (first.reason === "moved" && alreadyInstalled(git, upstream, target)) return { state: "current" }
  if (!first.refusal) return first
  const obstacles = checkoutObstacles(git, head, target, earlier, first.refusal)
  if (!obstacles?.blocked.length && !obstacles?.matches.length) return refused(git, first.refusal, obstacles)
  return attempt(obstacles)
}

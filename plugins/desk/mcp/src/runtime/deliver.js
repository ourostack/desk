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
//    every other commit still lands. A push that loses a race is fetched and replayed again.
// 4. Move the shared checkout to what was pushed only the way `git checkout` would: files that differ are updated, and
//    a file another session has changed, or an untracked file in the way, stops the move instead of being overwritten.
//    An untracked file whose content is exactly what is coming in is the one exception: it is replaced by itself.
//
// Never `--force`, never a stash, never a rebase in the shared checkout. Every Git call runs with
// `GIT_TERMINAL_PROMPT=0` and a timeout. `spawnGit` (over `spawnSync`) is a test seam.

import { spawnSync } from "node:child_process"
import { mkdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { isDeepStrictEqual } from "node:util"

import { loadGrayMatter } from "../desk/organization.js"

import { lastStartRootKey, resolveDeskStateDir } from "./last-start.js"
import { fastGitAnswer, readUpstreamRefs } from "./fast-refs.js"
import { remoteIdentityEnv } from "./remote-identity.js"
import { publicationPolicy, publicationRecovery, publishPullRequest } from "./pr-publication.js"
import { abandonedComment, closeSaved, savesFor } from "./unmerged-saves.js"

const GIT_TIMEOUT_MS = 10_000
const NETWORK_TIMEOUT_MS = 60_000
const CHECKOUT_TIMEOUT_MS = 120_000
const PUSH_ATTEMPTS = 3
// A publication whose base moved during its checks is rebuilt and qualified again this many times before it is reported.
const REQUALIFY_ATTEMPTS = 4

// `GIT_SSH_COMMAND` gets `-o BatchMode=yes` so an SSH remote can never prompt; a caller's own command is extended.
export function gitEnv() {
  const existing = process.env.GIT_SSH_COMMAND
  const sshCommand = typeof existing === "string" && existing.trim() !== "" ? `${existing} -o BatchMode=yes` : "ssh -o BatchMode=yes"
  return { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_SSH_COMMAND: sshCommand, GIT_EDITOR: "true", GIT_LFS_SKIP_SMUDGE: "1" }
}

// Reads of the local repository: a read the clock cut off is asked again with more room, because on a loaded machine its answer is late, not missing. Anything that writes or reaches the network is never asked twice.
const LOCAL_READS = new Set(["rev-parse", "remote", "config", "merge-base", "rev-list", "symbolic-ref", "ls-tree", "show", "cat-file"])

// The Git subcommand of an argument list that may open with `-c key=value` pairs.
function subcommand(args) {
  let at = 0
  while (args[at] === "-c") at += 2
  return args[at]
}

export function runner(spawnGit, cwd) {
  return (args, timeout = GIT_TIMEOUT_MS, extraEnv = {}, input = undefined) => {
    const fast = spawnGit === spawnSync && input === undefined ? fastGitAnswer(cwd, args) : null
    if (fast !== null) return { status: fast.status, stdout: fast.stdout, stderr: "" }
    const env = remoteIdentityEnv({ root: cwd, args, env: { ...gitEnv(), ...extraEnv }, spawn: spawnGit })
    const once = (limit) => spawnGit("git", ["-C", cwd, ...args], { windowsHide: true, encoding: "utf8", timeout: limit, env, input, maxBuffer: 64 * 1024 * 1024 })
    let result = once(timeout)
    if (result.status === null && LOCAL_READS.has(subcommand(args))) result = once(timeout * 3)
    return { status: result.status, stdout: typeof result.stdout === "string" ? result.stdout : "", stderr: typeof result.stderr === "string" ? result.stderr : "" }
  }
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
const AUTH_TEXT = /Authentication failed|could not read Username|could not read Password|Permission denied \(publickey|Invalid username or password|Host key verification failed|Repository not found|returned error: 40[13]|HTTP 40[13]|terminal prompts disabled/iu
const UNREACHABLE_TEXT = /Could not resolve host|unable to access '(?:https?|git|ssh):\/\/|Could not read from remote|Connection (?:refused|timed out|reset)|Network is unreachable|No route to host|Failed to connect|unable to connect|Operation timed out|timed out|Temporary failure in name resolution|ssh: connect to host/iu
const DIVERGED_TEXT = /diverg|not possible to fast-forward|Need to specify how to reconcile/iu

export function classifyPullFailure({ stderr = "", conflicted = [], timedOut = false, deadline = false } = {}) {
  if (deadline || timedOut) return "deadline"
  if (conflicted.length > 0 || CONFLICT_TEXT.test(stderr)) return "conflict"
  if (AUTH_TEXT.test(stderr)) return "auth_failed"
  if (UNREACHABLE_TEXT.test(stderr)) return "unreachable"
  if (DIVERGED_TEXT.test(stderr)) return "diverged"
  return "other"
}

/** The host's state rather than a Desk defect: these are reported, never filed as Desk problems. */
export const NOT_A_DESK_DEFECT = new Set(["unreachable", "auth_failed", "deadline", "publication_blocked", "push_rejected", "fetch_failed", "conflict"])

const BLOCKED_WORDS = {
  auth_failed: "the remote refused this machine's credentials",
  unreachable: "the remote could not be reached",
  deadline: "git timed out",
  conflict: "a conflict Desk could not resolve on its own",
  push_rejected: "the remote kept rejecting the push",
  pending_unreadable: "Desk could not read which commits are still local",
  status_unreadable: "Desk could not read its push status record",
  push_not_started: "Desk could not start the background push",
  unpushed_at_session_end: "a session ended before its push finished",
  publication_blocked: "the workspace publication PR has not passed and merged",
}

/** Plain words for why a push is blocked, from the reason the push worker recorded. */
export function blockedWords(reason, paths = []) {
  const words = BLOCKED_WORDS[reason] ?? `the push failed (${reason ?? "reason unknown"})`
  return paths.length > 0 ? `${words}: ${paths.join(", ")}` : words
}

// ---------------------------------------------------------------------------
// Which local commits the remote does not have yet.
// ---------------------------------------------------------------------------

/**
 * The local commits, oldest first, that the upstream has neither by identity nor by an identical change, and that
 * were not already delivered as a resolved copy (`delivered`, the original commits a replay delivered). Local, never
 * a network call; `null` when there is no upstream to compare with. `head` bounds the range (a commit id, or HEAD).
 */
export function undeliveredCommits({ root, spawnGit = spawnSync, delivered = [], head = "HEAD" }) {
  const result = runner(spawnGit, root)(["rev-list", "--reverse", "--no-merges", "--right-only", "--cherry-pick", `@{u}...${head}`])
  if (result.status !== 0) return null
  const done = new Set(delivered)
  return lines(result.stdout).filter((sha) => !done.has(sha))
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
  const [b, n, o] = [frontmatterBlocks(base), frontmatterBlocks(newer), frontmatterBlocks(older)]
  const merged = new Map(n)
  for (const [key, value] of o) {
    if (b.get(key) !== value && n.get(key) === b.get(key)) merged.set(key, value)
  }
  for (const key of b.keys()) {
    if (!o.has(key) && n.get(key) === b.get(key)) merged.delete(key)
  }
  return [...merged.values()].join("")
}

function updatedAt(frontmatter) {
  const match = /^updated:\s*["']?([^"'\r\n]+)/mu.exec(frontmatter)
  const at = match === null ? Number.NaN : Date.parse(match[1].trim())
  return Number.isNaN(at) ? null : at
}

const BOM = "\uFEFF"

// Which kind of header a side has, read with the strict YAML parser (cache off, as in `util/fm.js`):
// "empty" (no bytes), "plain" (no header), "headed" (a closing fence and a mapping that parses with no repeated key)
// or "corrupt" (an opening fence with no closing one, YAML the parser refuses, a repeated key, a header that is not a mapping,
// or a header behind a byte-order mark: the parser strips the mark, so such a side is refused rather than rewritten).
// gray-matter is loaded on first use, not at import: session-boot.js imports this file from a plugin folder with no
// node_modules, and only a merge of a headed card needs the strict parser. A load failure throws; it is never answered
// with a weaker parser.
let grayMatter = null
function matter(text, options) {
  grayMatter ??= loadGrayMatter()
  return grayMatter(text, options)
}

function headerState(text) {
  if (text === "") return "empty"
  if (text.startsWith(BOM)) return /^---(?!-)/u.test(text.slice(1)) ? "corrupt" : "plain"
  if (FRONTMATTER.exec(text) === null) return /^---(?!-)/u.test(text) ? "corrupt" : "plain"
  grayMatter ??= loadGrayMatter()
  return readMapping(text) === null ? "corrupt" : "headed"
}

// The parsed header when the strict parser accepts it as a mapping, else null.
function readMapping(text) {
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
  return isDeepStrictEqual(readMapping(`---\n${text}---\n`), { ...o.data, ...n.data }) ? text : null
}

// With a common header the raw merge also needs every side's keys bound to its parsed keys (a quoted spelling of a key is another raw key), and its result is read back: whether a merged header still parses strictly (no repeated key, whatever the spelling) as a mapping.
function readsAsMapping(frontmatter) {
  return readMapping(`---\n${frontmatter}---\n`) !== null
}

/**
 * Merges a conflicted Desk text file, or returns `null` when it cannot be merged safely (the caller leaves the conflict
 * unresolved). `union(base, ours, theirs)` is a line merge that keeps both sides' lines; it is used for text with no header
 * anywhere, and for bodies, never for a header (a union of two headers repeats every key). A file with a header on both sides
 * merges its body that way and its header key by key: with a header on the common base too, the newer side (by its
 * `updated:` field, else by `oursIsNewer`) winning a key both sides changed; with an empty base (both sides added the file),
 * only keys that agree or that one side has, so a key whose value differs is unresolved rather than guessed. A corrupt header,
 * a header on one side only, or a base with text but no header beside headed sides is unresolved.
 */
export function mergeDeskText({ base, ours, theirs, oursIsNewer, union }) {
  const states = [base, ours, theirs].map(headerState)
  if (states.includes("corrupt")) return null
  const [baseState, oursState, theirsState] = states
  if (oursState !== "headed" || theirsState !== "headed") {
    // Only text with no header on any of the three is one line merge.
    return [baseState, oursState, theirsState].includes("headed") ? null : union(base, ours, theirs)
  }
  if (baseState === "plain") return null
  const [b, o, t] = [base, ours, theirs].map((text) => FRONTMATTER.exec(text))
  const [oursAt, theirsAt] = [updatedAt(o[1]), updatedAt(t[1])]
  const newerIsOurs = oursAt !== null && theirsAt !== null ? oursAt > theirsAt : oursIsNewer
  const [newer, older] = newerIsOurs ? [o, t] : [t, o]
  const frontmatter = baseState === "empty" ? addFrontmatter({ text: newer[1], data: matter(newer[0], {}).data }, { text: older[1], data: matter(older[0], {}).data }) : [b, o, t].every((m) => plainBlocks(m[1], matter(m[0], {}).data) !== null) ? mergeFrontmatter(b[1], newer[1], older[1]) : null
  if (frontmatter === null || !readsAsMapping(frontmatter)) return null
  const body = union(base.slice(b === null ? 0 : b[0].length), ours.slice(o[0].length), theirs.slice(t[0].length))
  return `---\n${frontmatter}---\n${body}`
}

// Only Desk's own Markdown and line logs under the desk folder are merged automatically; anything else is a real conflict.
const MERGEABLE = /\.(?:md|jsonl|ndjson|log)$/iu

function stageEntries(git, file) {
  const stages = {}
  for (const entry of git(["ls-files", "-u", "-z", "--", file]).stdout.split("\0")) {
    const match = /^(\d+) ([0-9a-f]+) ([123])\t/u.exec(entry)
    if (match !== null) stages[match[3]] = { mode: match[1], sha: match[2] }
  }
  return stages
}

// True when an add/add conflict's incoming `(mode, sha)` already landed in HEAD's current history for `file`
// (for example via an earlier merged publication PR, after which newer commits edited `file` on origin).
// Scans newest-first and stops at any deletion so a file recreated after deletion never drops unpublished work.
function alreadyAddedOnHead(git, file, theirs) {
  const history = git(["log", "--raw", "-m", "--no-renames", "--no-abbrev", "--format=", "HEAD", "--", file])
  if (history.status !== 0) return false
  for (const line of history.stdout.split("\n")) {
    const match = /^:\d+ (\d+) [0-9a-f]+ ([0-9a-f]+) ([ADMT])\t/u.exec(line)
    if (match === null) continue
    const [, newMode, newSha, status] = match
    if (status === "D") return false
    if (newMode === theirs.mode && newSha === theirs.sha) return true
  }
  return false
}

function resolveConflict({ git, tree, scratch, file, prefix, commit }) {
  if (!file.startsWith(prefix)) return false
  const stages = stageEntries(git, file)
  if (stages[1] === undefined && stages[2] !== undefined && stages[3] !== undefined && alreadyAddedOnHead(git, file, stages[3])) {
    return git(["checkout", "--ours", "--", file]).status === 0 && git(["add", "--sparse", "--", file]).status === 0
  }
  if (!MERGEABLE.test(file)) return false
  const read = (entry) => (entry === undefined ? null : git(["cat-file", "blob", entry.sha]).stdout)
  const [base, ours, theirs] = [read(stages[1]) ?? "", read(stages[2]), read(stages[3])]
  // One side deleted or moved the file and the other changed it: keep the changed copy, so no line is lost.
  const kept = ours === null || theirs === null ? (ours ?? theirs) : null
  if ([base, ours, theirs].some((text) => text?.includes("\0"))) return false
  const union = (b, o, t) => {
    mkdirSync(scratch, { recursive: true })
    const [bf, of, tf] = ["base", "ours", "theirs"].map((name) => path.join(scratch, name))
    writeFileSync(bf, b)
    writeFileSync(of, o)
    writeFileSync(tf, t)
    return git(["merge-file", "-p", "--union", of, bf, tf]).stdout
  }
  const oursTime = Number(git(["log", "-1", "--format=%ct", "HEAD", "--", file]).stdout.trim())
  const theirsTime = Number(git(["log", "-1", "--format=%ct", commit]).stdout.trim())
  const merged = kept ?? mergeDeskText({ base, ours, theirs, oursIsNewer: oursTime > theirsTime, union })
  if (merged === null) return false
  mkdirSync(path.dirname(path.join(tree, file)), { recursive: true })
  writeFileSync(path.join(tree, file), merged)
  // `--sparse`: cherry-pick follows renames, so a conflict can land on a path outside the replay worktree's patterns.
  return git(["add", "--sparse", "--", file]).status === 0
}

// ---------------------------------------------------------------------------
// Replaying in a private worktree, and pushing.
// ---------------------------------------------------------------------------

export function deliveryPaths({ root, env }) {
  const dir = path.join(resolveDeskStateDir({ env }), "sync")
  const key = lastStartRootKey(root)
  return { tree: path.join(dir, `${key}.deliver`), scratch: path.join(dir, `${key}.merge`), hooks: path.join(dir, "no-hooks") }
}

export function removeWorktree(git, paths) {
  git(["worktree", "remove", "--force", paths.tree])
  for (const dir of [paths.tree, paths.scratch]) rmSync(dir, { recursive: true, force: true })
  git(["worktree", "prune"])
}

// A sparse-checkout pattern (gitignore syntax, non-cone) that matches exactly one path from the top of the tree.
const exactPattern = (file) => `/${file.replace(/[\\*?[\]!#]/gu, "\\$&").replace(/ $/u, "\\ ")}`

// Every path the commits add, change, delete or rename, from both sides of a rename, from the repository's top.
// (`git log --no-walk` lists each commit against its own parent; `git diff-tree` given exactly two commits would compare
// them with each other instead.) The list only saves disk: a path missing from it is still merged in the index, and a
// conflict on it is written out and staged with `--sparse`, so a failed read falls back to checking out nothing.
function touchedPaths(git, commits) {
  const listed = git(["log", "--no-walk=unsorted", "--no-relative", "--format=", "--name-only", "-z", "--no-renames", ...commits])
  if (listed.status !== 0) return []
  return [...new Set(listed.stdout.split("\0").filter((file) => file !== ""))]
}

// Replays `commits` onto `onto` in the private worktree: `{ head, replayed, skipped }`, or `{ error }` when the worktree
// cannot be made. The worktree is sparse: it checks out only the files the commits touch, because a desk can be far
// larger than the room its disk has for a second copy (#589). Cherry-picks and conflict resolution only ever write
// those files; every other path stays in the index alone. The sparse settings are passed per command and the pattern
// file lives in the worktree's own Git folder, so the shared checkout's configuration is never changed.
export function replay({ git, spawnGit, paths, onto, commits, prefix }) {
  removeWorktree(git, paths)
  mkdirSync(paths.hooks, { recursive: true })
  const added = git(["-c", `core.hooksPath=${paths.hooks}`, "worktree", "add", "--detach", "--force", "--no-checkout", paths.tree, onto], CHECKOUT_TIMEOUT_MS)
  if (added.status !== 0) return { error: added.stderr }
  const inTree = runner(spawnGit, paths.tree)
  const wt = (args, timeout) => inTree(["-c", `core.hooksPath=${paths.hooks}`, "-c", "core.sparseCheckout=true", "-c", "core.sparseCheckoutCone=false", ...args], timeout)
  const patternFile = wt(["rev-parse", "--path-format=absolute", "--git-path", "info/sparse-checkout"]).stdout.trim()
  if (patternFile === "") return { error: "Check the replay worktree's sparse-checkout setup: could not locate the replay worktree's sparse-checkout file" }
  mkdirSync(path.dirname(patternFile), { recursive: true })
  // A pattern no file matches keeps the list from ever being empty, which some Git versions refuse.
  writeFileSync(patternFile, [exactPattern(".desk-replay-nothing"), ...touchedPaths(git, commits).map(exactPattern)].join("\n") + "\n")
  const populated = wt(["read-tree", "-mu", "HEAD"], CHECKOUT_TIMEOUT_MS)
  if (populated.status !== 0) return { error: populated.stderr }
  const replayed = []
  const skipped = []
  for (const commit of commits) {
    if (wt(["cherry-pick", "--allow-empty-message", commit], CHECKOUT_TIMEOUT_MS).status === 0) {
      replayed.push(commit)
      continue
    }
    const conflicted = lines(wt(["diff", "--name-only", "--diff-filter=U"]).stdout)
    const unresolved = conflicted.filter((file) => !resolveConflict({ git: wt, tree: paths.tree, scratch: paths.scratch, file, prefix, commit }))
    // Resolved, or nothing left to commit because the remote already has this change: either way it is delivered.
    if (unresolved.length === 0) {
      const empty = wt(["diff", "--cached", "--quiet"]).status === 0
      if (wt(["cherry-pick", empty ? "--skip" : "--continue"], CHECKOUT_TIMEOUT_MS).status === 0) {
        replayed.push(commit)
        continue
      }
    }
    wt(["cherry-pick", "--abort"])
    skipped.push({ commit, paths: unresolved })
  }
  return { head: wt(["rev-parse", "HEAD"]).stdout.trim(), replayed, skipped }
}

// A refusal that is neither the network, the credentials, a timeout nor the remote having moved on is a hook or a remote rule.
const refusedByHook = (pushed) => classifyPullFailure({ stderr: pushed.stderr, timedOut: pushed.status === null }) === "other" && !/\[rejected\]/u.test(pushed.stderr)

// Pushes the rebuilt commit from a full checkout of it, so a pre-push hook sees the tree that would land. Returns `fallback`, the
// first push's result, when that checkout cannot be made.
function pushFromCandidate({ git, spawnGit, paths, upstream, built, onto, fallback }) {
  removeWorktree(git, paths)
  const added = git(["-c", `core.hooksPath=${paths.hooks}`, "worktree", "add", "--detach", "--force", "--no-checkout", paths.tree, built.head], CHECKOUT_TIMEOUT_MS)
  if (added.status !== 0) return fallback
  const inTree = runner(spawnGit, paths.tree)
  if (inTree(["-c", `core.hooksPath=${paths.hooks}`, "read-tree", "-mu", "HEAD"], CHECKOUT_TIMEOUT_MS).status !== 0) return fallback
  return inTree(["push", "--quiet", upstream.remote, `${built.head}:${upstream.merge}`], NETWORK_TIMEOUT_MS, lfsSkipEnv(git, onto, built.head))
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

/**
 * Brings a checkout that is only behind its upstream (everything it holds is already there) up to the upstream's last
 * fetched commit, the way `git checkout` would: a file another session changed, or an untracked file in the way, stops the
 * move instead of being overwritten. Returns `{ state: "current" | "caught_up" | "behind" | "diverged" | "other_branch" | "no_upstream", ... }`.
 * Local only: it never fetches, and `diverged` means the checkout holds commits the upstream does not, which it leaves alone.
 */
export function catchUpBehind({ root, spawnGit = spawnSync, known = null }) {
  const git = runner(spawnGit, root)
  const upstream = known ?? upstreamOf(git)
  if (upstream === null) return { state: "no_upstream" }
  const head = known?.head ?? git(["rev-parse", "HEAD"]).stdout.trim()
  const target = known?.target ?? git(["rev-parse", "--verify", "--quiet", `${upstream.tracking}^{commit}`]).stdout.trim()
  if (head === target) return { state: "current" }
  // `known.ancestor` is set when the background fetch already proved `head` is an ancestor of `target`.
  if (known?.ancestor !== true && git(["merge-base", "--is-ancestor", head, target]).status !== 0) return { state: "diverged" }
  return followsUpstream({ git, upstream, head, target })
}

/**
 * Delivers every undelivered local commit to the upstream branch. Never throws. Returns
 * `{ state: "nothing" | "delivered" | "failed", delivered, skipped, checkout, reason?, error? }`: `delivered` lists the
 * local commits now on the remote (as themselves or as a resolved copy), `skipped` the ones with a conflict Desk could not
 * resolve (`{ commit, paths }`), and `checkout` whether the shared checkout now matches the remote (see `catchUp`).
 */
export function deliver({ root, env = process.env, spawnGit = spawnSync, delivered = [], publicationClock }) {
  const git = runner(spawnGit, root)
  // Branch, upstream and head are read from `.git` when that is plain; each Git process saved is a delay not paid on a loaded machine.
  const known = spawnGit === spawnSync ? readUpstreamRefs(root) : null
  const upstream = known ?? upstreamOf(git)
  if (upstream === null) return { state: "failed", reason: "no_upstream", error: "", delivered: [], skipped: [] }
  const paths = deliveryPaths({ root, env })
  const prefix = git(["rev-parse", "--show-prefix"]).stdout.trim()
  const head = known?.head ?? git(["rev-parse", "HEAD"]).stdout.trim()
  // Pull requests a rebuild replaced: closed once what replaced them is on main, with the evidence.
  const abandoned = []
  for (let attempt = 1; ; attempt += 1) {
    const fetched = git(["fetch", "--quiet", "--no-tags", upstream.remote, `+${upstream.merge}:${upstream.tracking}`], NETWORK_TIMEOUT_MS)
    if (fetched.status !== 0) return failure(fetched, "fetch_failed")
    // Only commits inside the captured head are pushed, so only those may be acknowledged: HEAD can move during the fetch.
    const commits = undeliveredCommits({ root, spawnGit, delivered, head })
    const onto = git(["rev-parse", upstream.tracking]).stdout.trim()
    if (commits.length === 0) return { state: "nothing", delivered: [], skipped: [], checkout: followsUpstream({ git, upstream, head, target: onto }) }
    let policy
    try { policy = publicationPolicy(git, onto) } catch (error) {
      return { state: "failed", reason: "publication_blocked", error: `Fix .desk/publication.json through a PR, then run ${publicationRecovery(root)}: ${error.message}`, delivered: [], skipped: [] }
    }
    const fastForward = git(["merge-base", "--is-ancestor", onto, head]).status === 0
    const cleanup = () => { if (!fastForward) removeWorktree(git, paths) }
    const built = fastForward ? { head, replayed: commits, skipped: [] } : replay({ git, spawnGit, paths, onto, commits, prefix })
    if (built.error !== undefined) return { state: "failed", reason: "replay_failed", error: built.error.trim(), delivered: [], skipped: [] }
    // A built head Git could not read back (the call was cut off) is no commit to push: nothing is published from it, and the next push retries.
    if (!OBJECT_ID.test(built.head)) {
      cleanup()
      return { state: "failed", reason: "deadline", error: "Run the push again: nothing was pushed because Git's read of the commit built for publication was cut off by its time limit", delivered: [], skipped: [] }
    }
    let pushed, publication, target = built.head
    if (policy !== null && built.head !== onto) {
      try {
        const published = publishPullRequest({ git, spawnGit, root, upstream, head: built.head, onto, policy, clock: publicationClock, track: savesFor({ root, env, now: Date.now }) })
        target = published.head
        publication = published.receipt
        pushed = { status: 0 }
      } catch (error) {
        cleanup()
        // The base moved (or the pull request now conflicts) while the checks ran: the candidate is rebuilt on the newest base and qualified again, here, not handed back. The abandoned pull request is closed once the rebuild has landed.
        if (error.requalify === true && attempt < REQUALIFY_ATTEMPTS) {
          abandoned.push(error.publication.url)
          continue
        }
        const recovery = error.message.includes("Fix:") ? "" : `. Fix: run ${publicationRecovery(root)}`
        return { state: "failed", reason: "publication_blocked", error: error.message + recovery, publication: error.publication ?? null, delivered: [], skipped: [] }
      }
    } else {
      pushed = built.head === onto ? { status: 0 } : git(["push", "--quiet", upstream.remote, `${built.head}:${upstream.merge}`], NETWORK_TIMEOUT_MS, lfsSkipEnv(git, onto, built.head))
      // A repository's own pre-push hook tests the tree it runs in. After a replay that tree is the shared checkout, which has not
      // received the commits already on the remote, so it can refuse a push the rebuilt tree would pass (#1680).
      if (pushed.status !== 0 && !fastForward && refusedByHook(pushed)) pushed = pushFromCandidate({ git, spawnGit, paths, upstream, built, onto, fallback: pushed })
    }
    cleanup()
    if (pushed.status === 0) {
      git(["update-ref", upstream.tracking, target])
      for (const url of abandoned) {
        const comment = abandonedComment({ target, branch: upstream.branch, publication })
        closeSaved({ spawnGit, root, env, url, comment })
      }
      const checkout = built.skipped.length === 0 ? followsUpstream({ git, upstream, head, target }) : { state: "behind", reason: "skipped_commits" }
      return { state: "delivered", delivered: built.replayed, skipped: built.skipped, checkout, ...(publication ? { publication } : {}) }
    }
    // Rejected because the remote moved on while this ran: fetch and replay again, a bounded number of times.
    const failed = failure(pushed, "push_rejected")
    if (failed.reason !== "push_rejected" || attempt >= PUSH_ATTEMPTS) return failed
  }
}

// ---------------------------------------------------------------------------
// Moving the shared checkout to what was delivered, without overwriting anyone's work.
// ---------------------------------------------------------------------------

const OVERWRITTEN_ONE = /^(?:error: )?Untracked working tree file '(.+)' would be overwritten by (?:merge|checkout)\.?\s*$/u

/** The untracked files `git read-tree -m -u` named as in the way, from its own error text. */
function namedUntrackedPaths(stderr) {
  return stderr.split(/\r?\n/u).flatMap((line) => OVERWRITTEN_ONE.exec(line)?.[1] ?? [])
}

// An untracked file in the way whose bytes are exactly the incoming file's is removed: the checkout puts the same bytes back.
function removeIdenticalUntracked(git, target, stderr) {
  const top = git(["rev-parse", "--show-toplevel"]).stdout.trim()
  let removed = 0
  for (const file of namedUntrackedPaths(stderr)) {
    const incoming = git(["rev-parse", "--verify", "--quiet", `${target}:${file}`]).stdout.trim()
    const local = git(["hash-object", "--", path.join(top, file)]).stdout.trim()
    if (incoming === "" || incoming !== local) continue
    unlinkSync(path.join(top, file))
    removed += 1
  }
  return removed
}

// A tracked file whose working-tree bytes are exactly the incoming file's is staged: the checkout puts the same bytes back, and a stale index entry no longer refuses the move.
function stageIdenticalTracked(git, target, stderr) {
  const top = git(["rev-parse", "--show-toplevel"]).stdout.trim()
  let staged = 0
  for (const match of stderr.matchAll(/^(?:error: )?Entry '(.+)' not uptodate\./gmu)) {
    const file = match[1]
    const incoming = git(["rev-parse", "--verify", "--quiet", `${target}:${file}`]).stdout.trim()
    const local = git(["hash-object", "--", path.join(top, file)]).stdout.trim()
    if (incoming !== local) continue
    git(["add", "--", path.join(top, file)])
    staged += 1
  }
  return staged
}

/**
 * Moves the checkout with its upstream only when both name the same branch. A checkout on another branch (a worktree on a
 * feature branch that tracks the default branch) keeps its branch: moving it would move the work it holds.
 */
function followsUpstream({ git, upstream, head, target }) {
  if (upstream.merge !== `refs/heads/${upstream.branch}`) return { state: "other_branch" }
  return catchUp({ git, upstream, head, target })
}

/**
 * Moves the shared checkout's branch from `head` to `target` the way `git checkout` would, only while the branch still
 * points at `head`: `{ state: "current" | "caught_up" | "behind", paths?, reason? }`. A path another session changed, or
 * an untracked file in the way, leaves the checkout where it was (`behind`), naming what stopped it.
 */
function catchUp({ git, upstream, head, target }) {
  // Moving the checkout writes its files, so Git LFS must smudge them: with the skip on, a changed LFS file would land as its pointer.
  const smudge = { GIT_LFS_SKIP_SMUDGE: "0" }
  const now = git(["rev-parse", "HEAD"]).stdout.trim()
  if (now === target) return { state: "current" }
  if (now !== head) return { state: "behind", reason: "moved" }
  // Git's index may hold stale file stamps, and refreshing them stats every file; do it only when the move is refused for them.
  let moved = git(["read-tree", "-m", "-u", head, target], CHECKOUT_TIMEOUT_MS, smudge)
  if (moved.status !== 0 && /not uptodate/u.test(moved.stderr)) {
    git(["update-index", "-q", "--refresh"])
    moved = git(["read-tree", "-m", "-u", head, target], CHECKOUT_TIMEOUT_MS, smudge)
  }
  if (moved.status !== 0 && stageIdenticalTracked(git, target, moved.stderr) > 0) moved = git(["read-tree", "-m", "-u", head, target], CHECKOUT_TIMEOUT_MS, smudge)
  if (moved.status !== 0 && removeIdenticalUntracked(git, target, moved.stderr) > 0) moved = git(["read-tree", "-m", "-u", head, target], CHECKOUT_TIMEOUT_MS, smudge)
  if (moved.status !== 0) {
    const named = [...moved.stderr.matchAll(/^(?:error: )?Entry '(.+)' (?:not uptodate|would be overwritten)/gmu)].map((match) => match[1])
    return { state: "behind", reason: "local_changes", paths: [...new Set([...named, ...namedUntrackedPaths(moved.stderr)])] }
  }
  // Through HEAD, so the move is in HEAD's reflog as well as the branch's; the old value makes it a compare-and-swap.
  if (git(["update-ref", "-m", "desk: catch up with delivered commits", "HEAD", target, head]).status === 0) return { state: "caught_up" }
  // Another commit landed in the moment between: put the files back to match the branch as it now is.
  git(["read-tree", "-m", "-u", target, "HEAD"], CHECKOUT_TIMEOUT_MS, smudge)
  return { state: "behind", reason: "moved" }
}

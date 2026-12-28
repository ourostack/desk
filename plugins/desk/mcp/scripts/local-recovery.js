#!/usr/bin/env node

import { spawn, spawnSync } from "node:child_process"
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync, statSync, promises as fs } from "node:fs"
import { createHash } from "node:crypto"
import * as path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { resolveStartupStateBranch } from "../src/runtime/startup-resolve.js"
import { redactCredentialLikeText } from "../src/util/redact.js"
import { cleanGitStdout } from "../src/util/git-stage.js"
import { TOOL_COMMIT_ENV } from "../src/desk/card-commit-guard.js"
import { defineCli, defineCommand, parse } from "../src/lib/ouro-ui/registry/ouro/ax/ax-command.ts"
import { runCli } from "../src/lib/ouro-ui/registry/ouro/ax/cli.ts"

const BOOTSTRAP = fileURLToPath(new URL("../bootstrap.cjs", import.meta.url))

function failure(code) {
  return Object.assign(new Error(code), { code })
}

const FLAGS = {
  root: { type: "string", required: true, description: "The Desk root the mutation is for." },
  operation: { type: "enum", required: true, values: ["task_update", "task_create", "task_archive", "desk_save"], description: "The Desk tool to run once." },
  "input-file": { type: "string", description: "A JSON file holding the tool's input, instead of stdin." },
  person: { type: "string", description: "The person whose desk the write must land in." },
  "activation-config": { type: "string", description: "The activation config that declares the state branch." },
  "state-branch": { type: "string", description: "The state branch the activation config declares." },
  publication: { type: "enum", values: ["deferred"], description: "deferred leaves the push for later." },
}

// A protocol command: stdout is one JSON report another program reads, with the report's own exit code (0 completed, 1 refused, 2 partial or unknown).
function recoveryCli(run) {
  return defineCli({
    name: "local-recovery",
    about: ["Runs one Desk mutation (a task update, create or archive, or a save) through the ordinary MCP bootstrap and prints a JSON report of what was and was not done; the tool's input is JSON on stdin."],
    command: defineCommand({ name: "local-recovery", summary: "Run one Desk mutation and report it.", effect: "private", protocol: true, output: "one JSON report", flags: FLAGS, text: (report) => JSON.stringify(report), run }),
  })
}

function argumentsFor(argv) {
  let parsed
  try { parsed = parse(recoveryCli(), argv) } catch { throw failure("invalid_arguments") }
  // An empty --person would otherwise read as no person at all, a wider scope than the caller named.
  if (parsed.kind !== "run" || Object.values(parsed.input).some((value) => value === "")) throw failure("invalid_arguments")
  return parsed.input
}

async function readInput(input, deadline) {
  let text = ""
  let bytes = 0
  const decoder = new TextDecoder("utf-8", { fatal: true })
  const timer = setTimeout(() => input.destroy(failure("timeout")), Math.max(1, deadline - Date.now()))
  try {
    for await (const chunk of input) {
      const buffer = Buffer.from(chunk)
      bytes += buffer.length
      if (bytes > 1024 * 1024) throw failure("input_too_large")
      try { text += decoder.decode(buffer, { stream: true }) } catch { throw failure("invalid_utf8") }
    }
    try { text += decoder.decode() } catch { throw failure("invalid_utf8") }
    return text
  } finally {
    clearTimeout(timer)
  }
}

// The bootstrap, not this client, chooses a compatible Node and restores the
// runtime. Payloads go through stdin; child stderr is never copied into output.
export function launchBootstrap({ argv, env, cwd, spawnChild = spawn, shutdownMs = 5000 }) {
  const child = spawnChild(process.execPath, [BOOTSTRAP, ...argv], { env, cwd, stdio: ["pipe", "pipe", "pipe"], windowsHide: true })
  child.stderr.resume()
  let exited = false
  const closed = new Promise((resolve) => {
    child.once("exit", () => { exited = true; resolve() })
    child.once("error", () => { exited = true; resolve() })
  })
  return {
    input: child.stdin,
    output: child.stdout,
    pid: child.pid,
    closed,
    async close() {
      child.stdin.end()
      const wait = async (ms) => {
        let timer
        await Promise.race([closed, new Promise((resolve) => { timer = setTimeout(resolve, ms) })])
        clearTimeout(timer)
      }
      await wait(shutdownMs)
      if (!exited) child.kill("SIGTERM")
      await wait(shutdownMs)
      if (!exited) throw failure("child_shutdown_unknown")
    },
  }
}

function protocol(transport, deadline) {
  let sequence = 0
  let buffered = ""
  const decoder = new TextDecoder("utf-8", { fatal: true })
  let broken = null
  const pending = new Map()
  const fail = (code) => {
    broken = failure(code)
    for (const waiter of pending.values()) waiter.reject(broken)
  }
  transport.input.on("error", () => fail("transport_error"))
  transport.output.on("error", () => fail("transport_error"))
  transport.output.on("end", () => {
    try { buffered += decoder.decode() } catch { fail("protocol_parse_error"); return }
    fail("transport_closed")
  })
  transport.closed?.then(() => fail("transport_closed"))
  transport.output.on("data", (chunk) => {
    try { buffered += decoder.decode(Buffer.from(chunk), { stream: true }) } catch { fail("protocol_parse_error"); return }
    if (Buffer.byteLength(buffered) > 4 * 1024 * 1024) return fail("protocol_parse_error")
    let newline
    while ((newline = buffered.indexOf("\n")) >= 0) {
      const line = buffered.slice(0, newline)
      buffered = buffered.slice(newline + 1)
      if (!line.trim()) continue
      let message
      try { message = JSON.parse(line) } catch { fail("protocol_parse_error"); return }
      if (message?.jsonrpc !== "2.0") { fail("protocol_parse_error"); return }
      const waiter = pending.get(message.id)
      if (!waiter) continue
      if (message.error) waiter.reject(failure("protocol_error"))
      else if (message.result === undefined) waiter.reject(failure("protocol_parse_error"))
      else waiter.resolve(message.result)
    }
  })
  function send(message) {
    if (broken) throw broken
    transport.input.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n")
  }
  return {
    notify(method) { send({ method }) },
    async request(method, params, until = deadline) {
      if (Date.now() >= until) throw failure("timeout")
      const id = ++sequence
      let timer
      try {
        return await new Promise((resolve, reject) => {
          timer = setTimeout(() => reject(failure("timeout")), Math.max(1, until - Date.now()))
          pending.set(id, { resolve, reject })
          try { send({ id, method, params }) } catch (error) { reject(error) }
        })
      } finally {
        clearTimeout(timer)
        pending.delete(id)
      }
    },
  }
}

function toolPayload(response) {
  try {
    const text = response.content.find((item) => item.type === "text")?.text
    const parsed = JSON.parse(text)
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw failure("tool_parse_error")
    return parsed
  } catch {
    throw failure("tool_parse_error")
  }
}

function redact(value, input) {
  const strings = []
  function collect(item) {
    if (typeof item === "string" && item.length) strings.push(item)
    else if (item && typeof item === "object") Object.values(item).forEach(collect)
  }
  collect(input)
  // JSON encoding also covers escaped input in JSON strings embedded in errors.
  const needles = [...new Set(strings.flatMap((text) => [text, JSON.stringify(text).slice(1, -1)]))]
    .sort((a, b) => b.length - a.length)
  function visit(item) {
    if (typeof item === "string") {
      for (const needle of needles) item = item.split(needle).join("[input redacted]")
      return redactCredentialLikeText(item)
    }
    if (Array.isArray(item)) return item.map(visit)
    if (item && typeof item === "object") return Object.fromEntries(Object.entries(item).map(([key, val]) => [key, visit(val)]))
    return item
  }
  return visit(value)
}

const RECORDED_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u
const CARD_PATH = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/u
const CARD_OPERATIONS = new Set(["task_create", "task_update", "task_archive"])

/**
 * `redact` rewrites the route a failed card commit hands back (the card's folder, the interpreter and the cache path), so its
 * argv cannot run. The argv is carried through exactly only when every command equals the one Desk builds for a recorded change
 * of the card this call named: a card operation, the message `<operation>: <track>/<slug>`, a Desk record id, and card paths that
 * credential redaction leaves alone. Each command is compared whole. Deferred recovery accepts only the local three-step
 * route and drops unverifiable instructions instead of returning a potentially runnable publication command.
 */
function restoreRecordedRoute(redacted, original, operation, payload, isolatedRoot) {
  const deferred = isolatedRoot !== null
  const hold = "Keep this checkout isolated. Desk could not verify a local recovery command. Preserve the changes and report the failure."
  // A server from an older installation may still supply a route that publishes the captured commit.
  if (deferred && redacted.route_around) {
    redacted.route_around = { argv_usable: false, argv_note: hold }
    redacted.next = hold
  }
  const route = original?.commit?.route_around
  const shown = redacted?.commit?.route_around
  if (!route || !shown) return redacted
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
  const refuse = () => {
    if (deferred) {
      redacted.commit.route_around = { argv_usable: false, argv_note: hold }
      redacted.next = hold
      return redacted
    }
    shown.argv_usable = false
    shown.argv_note = "Its commands were redacted, so they cannot be run. Report the tool's failure instead."
    return redacted
  }
  const check = route.steps?.[0]?.argv
  if (!CARD_OPERATIONS.has(operation) || typeof payload?.track !== "string" || typeof payload?.slug !== "string") return refuse()
  if (!Array.isArray(route.steps) || !Array.isArray(check) || check.length < 9 || !check.every((arg) => typeof arg === "string")) return refuse()
  const [exec, script, rootFlag, root, idFlag, id, messageFlag, message, ...pathArgs] = check
  if (deferred) {
    const relative = path.relative(isolatedRoot, root)
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return refuse()
  }
  const paths = pathArgs.filter((_, index) => index % 2 === 1)
  if (path.basename(script) !== "finish-commit.js" || rootFlag !== "--root" || idFlag !== "--capture-id" || messageFlag !== "--message") return refuse()
  if (!RECORDED_ID.test(id) || message !== `${operation}: ${payload.track}/${payload.slug}` || redactCredentialLikeText(message) !== message) return refuse()
  if (pathArgs.length === 0 || pathArgs.length % 2 !== 0 || !pathArgs.every((arg, index) => index % 2 === 0 ? arg === "--path" : arg === "../track.md" || (CARD_PATH.test(arg) && !arg.split("/").includes("..") && redactCredentialLikeText(arg) === arg))) return refuse()
  const publish = route.steps?.[2]?.argv
  if (deferred) {
    if (route.publication_deferred !== true || route.steps.length !== 3 || route.published_when !== undefined || route.steps.some(step => step?.tool !== undefined)) return refuse()
  } else if (route.steps.length !== 4 || !Array.isArray(publish) || publish.length !== 6 || !same([publish[0], publish[2], publish[4], publish[5]], [exec, "--root", "--debounce-ms", "0"]) || typeof publish[3] !== "string" || path.basename(publish[1]) !== "sync-push.js") return refuse()
  const git = (...rest) => ["git", "-C", root, ...rest]
  const expected = [
    check, [...check, "--commit"], ...(deferred ? [] : [publish]), [git("diff", "--quiet", "HEAD", "--", ...paths)],
    [git("diff", "--exit-code", "HEAD", "--", ...paths), git("log", "-1", "--format=%s", "--", ...paths)],
    ...(deferred ? [] : [[git("fetch", "--quiet"), git("diff", "--exit-code", "HEAD", "@{u}", "--", ...paths)]]),
    [git("diff", "--quiet", "HEAD", "--", ...paths)],
  ]
  const proofs = deferred ? ["committed_locally_when", "newer_unsaved_when"] : ["committed_locally_when", "published_when", "newer_unsaved_when"]
  const actual = [...route.steps.map(step => step?.argv), ...proofs.map(key => route[key]?.argv)]
  if (!same(actual, expected)) return refuse()
  route.steps.forEach((step, index) => { shown.steps[index].argv = step.argv })
  for (const key of proofs) shown[key].argv = route[key].argv
  return redacted
}

function gitHead(root, env) {
  const result = spawnSync("git", ["rev-parse", "--verify", "HEAD"], {
    cwd: root, env, encoding: "utf8", timeout: 5000, windowsHide: true,
  })
  return result.status === 0 ? result.stdout.trim() : null
}

// How the real index stands against the committed log at `rel`, so task_archive's folder diffs are predicted from evidence, not assumed.
// A deferred local commit moves HEAD but leaves the real index at the old HEAD; the commit helper normally fast-forwards it, but a
// cut-off parent read or a late recovery confirmation can leave the index without the log, or holding an out-of-date entry. Compares
// the index to `head` at that one path with `diff --cached --quiet`: exit 0 is "ready" (the index matches the commit, archive accepts
// it); exit 1 is "differs" (a staged difference archive refuses — a missing entry reads as `D`+`??`, a stale tracked entry as a staged
// diff); any other exit, a timeout included, is "unreadable" (Git could not read the index, so archivability is unverified and the run
// predicts nothing and advises no reset). Reads only — any deliberate staging there (another writer's content, or a staged deletion) is
// left exactly as it is for the caller to resolve.
function indexReadyToArchive(root, env, rel, head) {
  const diff = spawnSync("git", ["--literal-pathspecs", "diff", "--cached", "--quiet", head, "--", rel], { cwd: root, env, timeout: 5000, windowsHide: true })
  return diff.status === 0 ? "ready" : diff.status === 1 ? "differs" : "unreadable"
}

// R4.1 (#3460): whether this run's own log commit is in effect at `headAfter`, proven by its id, not by reading the entry text. Desk makes
// the commit and returns its id (`commit_id`), so recovery confirms exactly that commit rather than guessing from what the log says. All
// three must hold, and every read must succeed, or it is not observed: the working file equals HEAD's blob (`headState === "committed"`,
// computed by the caller); the commit is in `headAfter`'s history (`git merge-base --is-ancestor`); and HEAD's log begins with the whole log
// from that commit, so a later writer committing an old copy over ours — which drops our appended entry — is caught. With no id, an id of the
// wrong shape, or any read failing, the result is not observed (the caller reads that as unknown). Nothing reads the entry text, so quoted
// examples, corrections, `child_session`, duplicates and `## ` lines need no special handling.
export function logCommitLanded(root, env, rel, commitId, headState, headAfter, spawnGit = spawnSync) {
  if (headState !== "committed" || typeof commitId !== "string" || !/^[0-9a-f]{7,64}$/u.test(commitId)) return false
  if (spawnGit("git", ["merge-base", "--is-ancestor", commitId, String(headAfter)], { cwd: root, env, timeout: 5000, windowsHide: true }).status !== 0) return false
  // cleanGitStdout, not a status check: `git show` of a blob over maxBuffer truncates stdout with `error` set while status can stay 0, so a
  // cut-off read would compare partial content and could read as landed; take the bytes only on a clean run, else no evidence (#3460 R7).
  const read = (rev) => cleanGitStdout(spawnGit("git", ["--literal-pathspecs", "show", `${rev}:${rel}`], { cwd: root, env, timeout: 5000, windowsHide: true, maxBuffer: 64 * 1024 * 1024 }))
  const atCommit = read(commitId)
  const atHead = read(String(headAfter))
  if (atCommit === null || atHead === null) return false
  // Decode both as latin1 (1:1 byte↔codepoint), never UTF-8: two different invalid byte sequences both become U+FFFD under UTF-8 and would
  // compare equal, so an entry whose earlier bytes changed in history could read as landed (#3460 R5.5). CRLF is still normalized.
  const norm = (out) => (Buffer.isBuffer(out) ? out.toString("latin1") : String(out)).replace(/\r\n/gu, "\n")
  return norm(atHead).startsWith(norm(atCommit))
}

// R4.1 point 2 (#3460): a deferred log that stayed `queued` (the file was already dirty, so Desk made no commit and has no id) is still
// `queued` only if our entry is demonstrably still on disk. task-log.js captured the file's byte length and SHA-256 right after the append;
// recovery hashes the first that many bytes on disk and compares. A later append keeps the entry (the leading bytes are unchanged); a stale
// save that put HEAD's log or an older draft back changes those bytes, so it reads `unknown`. The entry text is never read.
export function deferredEntryIntact(root, rel, marker, read = readFileSync) {
  if (typeof marker.deferred_bytes !== "number" || typeof marker.deferred_sha256 !== "string") return false
  let buf
  try { buf = read(path.join(root, rel)) } catch { return false }
  if (buf.length < marker.deferred_bytes) return false
  return createHash("sha256").update(buf.subarray(0, marker.deferred_bytes)).digest("hex") === marker.deferred_sha256
}

// R5.2 (#3460): did HEAD's own copy of this log change across the session? A deferred queued claim means Desk appended our entry to disk but
// did not commit it, so HEAD's log is unchanged from headBefore to headAfter. Compares the tracked entry (mode and blob id) at the two commits
// with ls-tree: "clear" when both hold the same blob or both lack the path (HEAD did not gain our entry); "unknown" when they differ (someone
// committed, so our entry may now be in HEAD) or either read fails. Reads the tracked blob id only, never disk bytes, so CRLF normalization
// and an entry-only commit that keeps a different whole-file prefix on disk need no byte matching.
export function logEntryUnchangedInHead(root, env, rel, headBefore, headAfter, spawnGit = spawnSync) {
  // "unchanged" (both commits hold the same blob, or both lack the path) is the only clear reading; a difference or a read failure both
  // leave it unknown, as before.
  return logBlobChangedInHead(root, env, rel, headBefore, headAfter, spawnGit) === "unchanged" ? "clear" : "unknown"
}

// R6.1 (#3460): every disk-based check (logCommitState, a raw disk/HEAD comparison) can be forged — a Git clean filter that keeps the heading
// but drops the entry maps a different working file onto HEAD's blob, and a stale editor save can put that filtered file back on disk, so disk
// and HEAD agree while the requested text never reached HEAD. The only sound proof compares HEAD against what Desk MEANT to write: a linked
// worktree's synchronous publish captured the log's intended bytes and reported their byte length and SHA-256, CRLF-normalised. Recovery hashes
// the same leading bytes of HEAD's own blob (CRLF-normalised, latin1 so invalid bytes pass through) and requires an exact prefix match. Any
// read failure, a missing marker, or a HEAD blob too short is false, so the caller stays unknown — disk is never consulted.
export function headLogMatchesIntended(root, env, rel, head, marker, spawnGit = spawnSync) {
  if (typeof marker?.published_log_bytes !== "number" || typeof marker?.published_log_sha256 !== "string") return false
  if (typeof rel !== "string" || !rel || path.isAbsolute(rel) || rel.split(/[\\/]/u).includes("..") || typeof head !== "string" || head === "") return false
  const relFwd = rel.split(path.sep).join("/")
  // cleanGitStdout, not a status check: a HEAD blob over maxBuffer comes back truncated with `error` set while status can stay 0, and a cut-off
  // blob could still match a short marker; take the bytes only on a clean run, else false so the caller stays unknown (#3460 R7).
  const bytes = cleanGitStdout(spawnGit("git", ["--literal-pathspecs", "show", `${head}:${relFwd}`], { cwd: root, env, maxBuffer: 64 * 1024 * 1024, timeout: 5000, windowsHide: true }))
  if (bytes === null) return false
  const norm = Buffer.from(Buffer.from(bytes).toString("latin1").replace(/\r\n/gu, "\n"), "latin1")
  if (norm.length < marker.published_log_bytes) return false
  return createHash("sha256").update(norm.subarray(0, marker.published_log_bytes)).digest("hex") === marker.published_log_sha256
}

// R6.1 (#3460): positive proof of whether HEAD's own copy of this log changed across the session, three-way so a real change is not confused
// with a read failure. Compares the tracked blob id at headBefore and headAfter with ls-tree: "changed" when both reads succeed and the blob
// ids differ (a new entry landed, or the log appeared); "unchanged" when both hold the same blob or both lack the path (an older log still
// matching, e.g. only the card committed, or only its mode changed); "unknown" when either read fails. Only "changed" proves the requested log
// landed — an unchanged or unreadable log must never read as observed just because disk matches HEAD's old blob.
export function logBlobChangedInHead(root, env, rel, headBefore, headAfter, spawnGit) {
  const at = (head) => {
    if (typeof head !== "string" || head === "") return null
    const r = spawnGit("git", ["--literal-pathspecs", "ls-tree", head, "--", rel], { cwd: root, env, encoding: "utf8", timeout: 5000, windowsHide: true })
    if (r.status !== 0) return null
    const line = String(r.stdout).split("\n").filter(Boolean)[0]
    if (line === undefined) return "absent"
    // R6.3 (#3460): the blob id ONLY, never the mode — a mode-only change (e.g. `chmod +x` on an old log) changes no content, so it must not
    // read as the entry landing.
    const [, , sha] = line.split("\t")[0].split(" ")
    return sha
  }
  const before = at(headBefore)
  const after = at(headAfter)
  if (before === null || after === null) return "unknown"
  return before === after ? "unchanged" : "changed"
}

// The qualified namespace of one log: the root and every directory below it down to the leaf, each by exact (dev, ino). Any symbolic link, non-directory parent or non-regular leaf, and a root that is not its own real path, disqualifies it.
function qualifyLog(root, rel) {
  try {
    if (realpathSync(root) !== path.resolve(root)) return null
    const identity = (stat) => ({ dev: stat.dev, ino: stat.ino })
    const chain = []
    let current = path.resolve(root)
    const parts = rel.split(/[\\/]/u)
    for (const [index, part] of [null, ...parts].entries()) {
      if (part !== null) current = path.join(current, part)
      const stat = lstatSync(current, { bigint: true })
      const last = index === parts.length
      if (stat.isSymbolicLink() || (last ? !stat.isFile() : !stat.isDirectory())) return null
      chain.push(identity(stat))
    }
    return { file: current, chain }
  } catch { return null }
}
const sameChain = (a, b) => a.chain.length === b.chain.length && a.chain.every((entry, i) => entry.dev === b.chain[i].dev && entry.ino === b.chain[i].ino)

// A queued log is already in the working tree. It counts as committed only when the working file, hashed with the path's own Git filters (EOL included), is the very blob `head` holds at that path. Status flags such as assume-unchanged cannot hide a difference from that comparison, and every path is literal. A path Git neither tracks at `head` nor lists as indexed or untracked (missing, ignored) stays unknown; that listing reads names only, never the file's bytes, and runs only through a qualified namespace.
// Acquisition: the qualified namespace is walked, the leaf opened with O_NOFOLLOW, and the descriptor must be the walked leaf (exact bigint dev/ino) and the walk must repeat unchanged BEFORE Git is handed the descriptor, and again after. Git then reads that descriptor; `--path` only supplies the logical attribute/filter context. This pins what is hashed to the object the qualified path named; it does not keep the namespace unchanged while reading, and Node has no race-free openat. It observes content at `head`; it does not attribute who wrote it. `probe` is a test seam between the steps.
export function logCommitState(root, env, rel, head, probe = {}) {
  if (typeof rel !== "string" || !rel || path.isAbsolute(rel) || rel.split(/[\\/]/u).includes("..") || !head) return "unknown"
  const git = (args, stdio) => spawnSync("git", ["--literal-pathspecs", ...args], { cwd: root, env, encoding: "utf8", timeout: 5000, windowsHide: true, ...(stdio ? { stdio } : {}) })
  const first = qualifyLog(root, rel)
  const blob = git(["rev-parse", "--verify", `${head}:${rel}`])
  if (blob.status !== 0) {
    // Not at `head`: only the names Git lists (index entries, untracked non-ignored files) are consulted, never the file's bytes, and only through a namespace that qualified before and still does after.
    if (first === null) return "unknown"
    probe.afterWalk?.()
    const listed = git(["ls-files", "--cached", "--others", "--exclude-standard", "--", rel])
    const again = qualifyLog(root, rel)
    return listed.status === 0 && listed.stdout.trim() !== "" && again !== null && sameChain(first, again) ? "pending" : "unknown"
  }
  if (first === null) return "unknown"
  probe.afterWalk?.()
  let fd
  try {
    fd = openSync(first.file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
    const opened = fstatSync(fd, { bigint: true })
    const leaf = first.chain.at(-1)
    if (!opened.isFile() || opened.dev !== leaf.dev || opened.ino !== leaf.ino) return "unknown"
    probe.afterOpen?.()
    const again = qualifyLog(root, rel)
    if (again === null || !sameChain(first, again)) return "unknown"
    const working = git(["hash-object", `--path=${rel}`, "--stdin"], [fd, "pipe", "pipe"])
    probe.afterHash?.()
    const after = fstatSync(fd, { bigint: true })
    const last = qualifyLog(root, rel)
    if (working.status !== 0 || last === null || !sameChain(first, last)
      || after.size !== opened.size || after.mtimeNs !== opened.mtimeNs || after.ctimeNs !== opened.ctimeNs) return "unknown"
    return working.stdout.trim() === blob.stdout.trim() ? "committed" : "pending"
  } catch { return "unknown" } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

// Whether a commit is reachable from a ref: true yes, false no, null when Git could not decide (a bad object or a failed read).
function commitReachable(root, env, commit, ref) {
  const r = spawnSync("git", ["merge-base", "--is-ancestor", commit, ref], { cwd: root, env, timeout: 5000, windowsHide: true })
  return r.status === 0 ? true : r.status === 1 ? false : null
}

// The object `ref` holds at `rel` (from `root`, which may be a subfolder of its repository, hence `./`): its id, "" when it holds none, null when Git could not say.
function objectAt(spawn, root, env, ref, rel) {
  const r = spawn("git", ["rev-parse", "--verify", "--quiet", `${ref}:${rel}`], { cwd: root, env, encoding: "utf8", timeout: 5000, windowsHide: true })
  return r.status === 0 ? r.stdout.trim() : r.status === 1 ? "" : null
}

// Whether `commit` holds something other than `before` at one of the call's own paths, given as Git path patterns: true yes, false no, null when Git could not decide.
// desk_commit is HEAD as the tool read it after committing, so a branch switched in between can make it another commit (#3460).
export function savedAt(root, env, commit, before, specs, spawn = spawnSync) {
  const pairs = specs.map((rel) => [objectAt(spawn, root, env, commit, rel), objectAt(spawn, root, env, before, rel)])
  if (pairs.some(([now, then]) => now !== null && then !== null && now !== then)) return true
  return pairs.length === 0 || pairs.some((pair) => pair.includes(null)) ? null : false
}

// Whether archive `commit` made the move it reports, and `head` still holds it: the source is gone at both, and the destination is the commit's
// own, new since `before`. Null when Git could not decide or a later commit changed either side, so it is not credited (#3460).
export function archivedAt(root, env, { commit, before, head, result }, spawn = spawnSync) {
  const folder = path.posix.dirname(String(result.path))
  const [source, destination] = typeof result.from === "string" ? [result.from, result.path] : [folder.replace(/\/_archive\/(?=[^/]+$)/u, "/"), folder]
  const at = (ref, rel) => objectAt(spawn, root, env, ref, rel)
  const made = at(commit, destination)
  const held = made && made !== at(before, destination) && made === at(head, destination)
  return held && at(commit, source) === "" && at(head, source) === "" ? true : null
}

/** One mutation at most, through the ordinary MCP bootstrap and admission. */
export async function runRecovery({
  argv = process.argv.slice(2), options, env = process.env, cwd = process.cwd(),
  input = process.stdin, launch = launchBootstrap, timeoutMs = 60000, dispatchTimeoutMs = 60000, totalTimeoutMs = 100000,
} = {}) {
  const report = {
    operation: null, requestedRoot: null, actualRoot: null,
    status: "refused", code: null, result: null,
    preflight: null,
    transport: null,
    effects: { mutation: "not_dispatched", commit: "not_dispatched", push: "not_dispatched" },
    git: { headBefore: null, headAfter: null },
    readback: "In requestedRoot, read the exact card/files named in the original JSON. Run git status --short, git rev-parse HEAD, git log -1 --name-status, and git rev-list --left-right --count HEAD...@{upstream} (if configured). Do not retry an uncertain mutation before this readback.",
  }
  let transport
  // Why closing failed, for a caller in this process: its text never enters the report.
  let shutdownError
  let payload
  let exitCode = 1
  const startedAt = Date.now()
  const deadline = startedAt + timeoutMs
  // The whole run ends within totalTimeoutMs, so it prints its report before a 120 s command limit (Claude Code's default) kills it.
  const totalDeadline = startedAt + totalTimeoutMs
  try {
    options ??= argumentsFor(argv)
    report.operation = options["operation"]
    report.requestedRoot = path.resolve(cwd, options["root"])
    let root
    try {
      root = realpathSync(report.requestedRoot)
      if (!statSync(root).isDirectory()) throw failure("root_unavailable")
    } catch { throw failure("root_unavailable") }
    report.requestedRoot = root
    if (env[TOOL_COMMIT_ENV] !== undefined) throw failure("commit_override_refused")
    const serverArgs = ["--root", root]
    for (const flag of ["person", "activation-config", "state-branch", "publication"]) {
      if (options[flag]) serverArgs.push(`--${flag}`, options[flag])
    }
    if (options["state-branch"]) {
      let declared
      try {
        declared = resolveStartupStateBranch({
          args: { activationConfig: options["activation-config"] }, env, cwd,
        })
      } catch { throw failure("activation_unavailable") }
      if (declared !== options["state-branch"]) throw failure("state_branch_not_declared")
    }
    let text
    if (options["input-file"]) {
      try {
        const file = path.resolve(cwd, options["input-file"])
        if (statSync(file).size > 1024 * 1024) throw failure("input_too_large")
        text = await fs.readFile(file, "utf8")
      } catch { throw failure("input_file_unavailable") }
    } else text = await readInput(input, deadline)
    try {
      payload = JSON.parse(text)
      if (payload === null || typeof payload !== "object" || Array.isArray(payload)) throw failure("invalid_json")
    } catch { throw failure("invalid_json") }
    if (options.publication === "deferred" && payload.desk !== undefined) {
      report.readback = "Omit `desk` from the input. Deferred recovery writes only to the isolated checkout selected by --root."
      throw failure("deferred_desk_override")
    }

    const sessionStartedAt = Date.now()
    transport = await launch({ argv: serverArgs, env: { ...env }, cwd })
    report.transport = { pid: transport.pid ?? null, shutdown: "open" }
    const client = protocol(transport, deadline)
    await client.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "desk-local-recovery", version: "1" } })
    client.notify("notifications/initialized")
    const catalog = await client.request("tools/list")
    if (!catalog.tools?.some((tool) => tool.name === report.operation)) throw failure("operation_unavailable")
    let status
    let scope
    for (;;) {
      const response = await client.request("tools/call", { name: "desk_status", arguments: { detail: true } })
      status = toolPayload(response)
      report.actualRoot = status.root?.path ?? null
      if (report.actualRoot !== null) {
        let actual
        try { actual = realpathSync(report.actualRoot) } catch { throw failure("actual_root_unavailable") }
        report.actualRoot = actual
        if (actual !== root) throw failure("root_mismatch")
      }
      if (response.isError || (status.state && status.state !== "admitting" && status.state !== "ready")) {
        report.result = redact(status, payload)
        throw failure("admission_refused")
      }
      if (status.status_error) {
        report.result = redact(status, payload)
        throw failure("status_unavailable")
      }
      if (status.state === "ready" && !status.detail_pending) {
        // This client owns a new server, so its cache cannot establish a
        // destination from an older host session. Keep the timestamp evidence.
        if (status.status_detail &&
            !(Date.parse(status.status_detail_from) >= sessionStartedAt)) {
          report.result = redact(status, payload)
          throw failure("status_stale")
        }
        if (!status.root?.valid || report.actualRoot !== root) throw failure("actual_root_unavailable")
        scope = status.write_scope
        const scopeMismatch = !scope || (scope.mode !== "workspace" && scope.mode !== "person") ||
          (scope.mode === "workspace" && (scope.person !== null || scope.relative_path !== ".")) ||
          (scope.mode === "person" && (!scope.person || scope.relative_path !== `desks/${scope.person}`)) ||
          (options["person"] && scope.person !== options["person"])
        if (!scopeMismatch) break
        if (!status.status_detail) throw failure("scope_mismatch")
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(100, Math.max(0, deadline - Date.now()))))
    }
    report.preflight = {
      statusDetail: status.status_detail ? "cached_in_owned_session" : "current",
      statusDetailFrom: status.status_detail_from ?? null,
      writeScope: scope,
    }

    report.git.headBefore = gitHead(root, env)
    report.effects = { mutation: "unknown", commit: "unknown", push: "unknown" }
    // The dispatched call gets its own budget from the moment it is sent, so a slow startup cannot spend it, capped by the whole run's
    // deadline. With the defaults the preflight ends within 60 s, so the write always has at least 40 s.
    const response = await client.request("tools/call", { name: report.operation, arguments: payload }, Math.min(Date.now() + dispatchTimeoutMs, totalDeadline))
    const result = toolPayload(response)
    report.result = restoreRecordedRoute(redact(result, payload), result, report.operation, payload, options.publication === "deferred" ? root : null)
    // A linked worktree publishes a log synchronously. Confirm its exact receipt and the log at the new HEAD.
    // "unknown" is a deferred log whose commit outcome was cut off: it is carried through the same HEAD-proof evidence below (which
    // resolves it to observed, queued or unknown), never dropped so the run exits completed with the entry's state unknown.
    const queuedLog = result.status === "logged" && ["queued", "committed", "unknown"].includes(result.commit) ? result
      : ["updated", "commit_failed", "commit_unknown"].includes(result.status) && ["queued", "committed", "unknown"].includes(result.log?.commit) ? result.log : null
    const queuedPath = queuedLog?.path ?? null
    // Deferred publication commits Desk's own clean log entry locally (the card already commits this way); a log that was
    // already dirty still queues for a later session. "committed" is proven from HEAD below, never trusted from the marker.
    const committedLog = queuedLog?.commit === "committed"
    report.git.headAfter = gitHead(root, env)
    const headChanged = report.git.headBefore !== null && report.git.headAfter !== null && report.git.headBefore !== report.git.headAfter
    const published = headChanged && result.desk_root === root && result.desk_pushed === true &&
      result.desk_pr?.head === report.git.headAfter && /^https:\/\/.+\/pull\/\d+$/u.test(result.desk_pr.url)
    // R6.1 (#3460): a confirmed publish reads the log observed only with positive proof our entry reached HEAD — HEAD's own log blob matches
    // the bytes Desk meant to write, which the synchronous linked publish reported as published_log_bytes/published_log_sha256
    // (headLogMatchesIntended). No disk check: a Git clean filter that keeps the heading but drops the entry, plus a stale editor save of that
    // filtered file, makes disk and HEAD agree while the requested text never reached HEAD. Without the marker or a match it falls through to
    // the askedForLog check below: unknown, partial, exit 2 — never unexpected_tool_result.
    const publishedLog = published && result.status === "logged" &&
      headLogMatchesIntended(root, env, result.path, report.git.headAfter, result)
    // R5.1 (#3460): a linked worktree also publishes a card+log update synchronously, returning status "updated" with the log on result.log
    // (no commit marker, so queuedLog stays null above). Confirm it the same way, from what Desk meant to write, so a good synchronous update
    // reads observed instead of turning partial.
    const publishedUpdateLog = published && result.status !== "logged" && typeof result.log?.path === "string" &&
      headLogMatchesIntended(root, env, result.log.path, report.git.headAfter, result.log)
    const logState = queuedPath === null ? null : logCommitState(root, env, queuedPath, report.git.headAfter)
    if (response.isError || result.status === "error") throw failure("tool_error")
    // R6.1 (#3460): a log-only result that neither queued a commit nor verified its publish is NOT unexpected — a linked worktree can publish
    // synchronously yet leave recovery unable to prove the entry reached HEAD (no marker, a clean filter that dropped the entry). That is an
    // unverified publication: it falls through to the askedForLog check below and reads unknown (partial, exit 2, no resend), not a thrown error.
    if (!["logged", "updated", "created", "archived", "already_archived", "committed", "nothing_to_commit", "commit_failed", "commit_unknown"].includes(result.status)) {
      throw failure("unexpected_tool_result")
    }
    report.effects.mutation = ["nothing_to_commit", "already_archived"].includes(result.status)
      ? "reported_complete" : "reported_applied"
    const logOnly = result.status === "logged"
    let logIndexUnreconciled = false
    let logIndexUnreadable = false
    if (publishedLog || publishedUpdateLog) report.effects.log = "observed"
    if (queuedPath !== null) {
      // A commit the tool could not confirm ("unknown") stays inconclusive: a working file that merely differs from HEAD does
      // not prove the entry is still pending — it may already be committed with a later line appended — so only HEAD proof
      // (committed at the new HEAD) resolves it, and a bare mismatch is never reported as queued for a later session to resend.
      const uncertain = queuedLog.commit === "unknown"
      // R4.1 (#3460): when Desk made the log commit it returned that commit's id (`commit_id`, read from the raw tool result). "observed"
      // then rests on the id, not the entry text: logCommitLanded confirms that exact commit is in effect at HEAD (an ancestor of headAfter,
      // with HEAD's log still beginning with the commit's whole log, and disk equal to HEAD). So a bystander card commit, another session's
      // own entry, an identical entry already present, a longer or fenced entry that contains the text, a quoted example, a correction, and a
      // `child_session` entry are none of them special: the id either landed and holds or it did not. A cut-off ref update that in fact landed
      // still reads observed; one that did not (the id is not an ancestor) stays unknown.
      //   A log with no id of its own takes one of two rules (point 1,2). A deferred log stays `queued` only when all three hold: our entry is
      // still on disk (deferredEntryIntact), the tool left it pending (logState "pending", so it is not already committed), and HEAD's own copy
      // of the log did not change this session (logEntryUnchangedInHead "clear" — if someone committed our entry, HEAD's log blob differs between
      // headBefore and headAfter); any other deferred outcome is `unknown`, exit 2, with no future committer. An ordinary log keeps main's
      // weak rule: a still-pending entry is `queued` for the background worker, one the worker committed this run (disk == HEAD and HEAD moved) is
      // `observed`, and anything else (including a log already committed before this run, so HEAD did not move) is `unknown`.
      const landed = logCommitLanded(root, env, queuedPath, queuedLog.commit_id, logState, report.git.headAfter)
      const deferred = queuedLog.desk_push === "deferred"
      const haveId = typeof queuedLog.commit_id === "string"
      const deferredQueued = deferred && queuedLog.commit === "queued"
      const entryUnchanged = deferredQueued ? logEntryUnchangedInHead(root, env, queuedPath, report.git.headBefore, report.git.headAfter) : "clear"
      report.effects.log =
        haveId ? (landed ? "observed" : "unknown")
        : deferred ? (deferredQueued && logState === "pending" && deferredEntryIntact(root, queuedPath, queuedLog) && entryUnchanged === "clear" ? "queued" : "unknown")
        : !uncertain && logState === "pending" ? "queued"
        : logState === "committed" && headChanged ? "observed"
        : "unknown"
      // The entry's path and state are always recorded, so an uncertain or already-committed entry is tracked, not dropped.
      report.log = { path: queuedPath, state: logState }
      // A confirmed commit is not the same as an index ready for archive. When the log is committed at the new HEAD but the real index
      // does not match that commit, task_archive would refuse the folder (a missing entry as an untracked companion, a stale tracked
      // entry as a staged diff), so the run reports partial below with a no-resend instruction; when Git could not even read the index,
      // it reports partial too but predicts nothing and advises no reset. The commit stays observed and deliberate staging is untouched.
      if (report.effects.log === "observed") {
        const readiness = indexReadyToArchive(root, env, queuedPath, report.git.headAfter)
        if (readiness === "differs") { report.log.archivable = false; logIndexUnreconciled = true }
        else if (readiness === "unreadable") { report.log.archivable = false; logIndexUnreadable = true }
      }
      // Only a genuinely queued entry — still pending and waiting — records who commits it later; an unknown or committed entry names no future committer.
      if (report.effects.log === "queued") {
        const waiting = options["publication"] === "deferred" || queuedLog.committer === "next_session_start"
        report.queued = { path: queuedPath, state: logState, committer: waiting ? "next_session_start" : "background_worker" }
      }
    }
    // R5.1 (#3460): the call asked for a log entry, but nothing above settled its fate — the tool returned only a path, with no commit marker
    // and no queue (e.g. the log's own `rev-parse --is-inside-work-tree` failed, so it was neither committed nor queued). A lost entry must
    // never read as a clean success: report it unknown (partial, exit 2, no resend). A confirmed worktree publish already set observed above,
    // so a good synchronous publish is untouched.
    // `correct` writes a log entry too (task.js appends correctBody's old text to the log), so a lost correction entry must be caught as
    // well as a lost `log`; correctionList rejects an empty or malformed `correct`, so any present `correct` on a non-error result wrote one.
    const askedForLog = (typeof payload?.log === "string" && payload.log.trim() !== "") || payload?.correct != null
    if (askedForLog && report.effects.log === undefined) {
      // The entry's path, if the tool kept one, is on result.path for a log-only call (status "logged") and on result.log for a card update
      // whose log rode with it. Either way an unsettled entry reads unknown — a linked publish that could not be verified included.
      const loggedPath = logOnly ? result.path ?? null : result.log?.path ?? null
      report.effects.log = "unknown"
      report.log = { path: loggedPath, state: loggedPath === null ? null : logCommitState(root, env, loggedPath, report.git.headAfter) }
    }
    // A HEAD move alone does not prove THIS card committed: a deferred log entry or a concurrent writer also moves HEAD (#3460). Credit
    // the card only when the tool's own commit (result.desk_commit) is reachable from the new HEAD and was not reachable before the call.
    // An archive must also have made its own move there and still be in effect. One that returned no id reads unknown once HEAD has moved: a
    // card at its destination may be another session's.
    const headsKnown = report.git.headBefore !== null && report.git.headAfter !== null
    // A commit the tool made but whose id it could not learn (a folder or deletion keeps the plain commit route, which returns no id)
    // reads unknown, never a HEAD-derived success: the tool no longer reads HEAD for it, so there is no id to credit and no false observe (#3460).
    const committedNoId = result.desk_commit_unknown === true
    const cardCommit = typeof result.desk_commit === "string" ? result.desk_commit : null
    const inAfter = headsKnown && cardCommit !== null ? commitReachable(root, env, cardCommit, report.git.headAfter) : null
    const inBefore = headsKnown && cardCommit !== null ? commitReachable(root, env, cardCommit, report.git.headBefore) : null
    // `paths` are patterns as typed, the way desk_save stages them; every other path is one exact name.
    const named = report.operation === "desk_save" ? (payload.files ?? []).map((file) => file.path) : typeof result.path === "string" ? [result.path] : []
    const ownPaths = [...(report.operation === "desk_save" ? payload.paths ?? [] : []), ...named]
    const archiving = report.operation === "task_archive"
    const saved = !inAfter || inBefore !== false ? null
      : archiving ? archivedAt(root, env, { commit: cardCommit, before: report.git.headBefore, head: report.git.headAfter, result })
      : savedAt(root, env, cardCommit, report.git.headBefore, ownPaths)
    report.effects.commit = logOnly ? report.effects.log
      : result.commit?.status === "failed" ? "failed"
      : result.commit?.status === "unknown" ? "unknown"
      : !headsKnown ? "unknown"
      : archiving && cardCommit === null && report.git.headBefore !== report.git.headAfter ? "unknown"
      : committedNoId ? "unknown"
      : cardCommit === null ? "not_observed"
      : inAfter === null || inBefore === null ? "unknown"
      : !inAfter || inBefore ? "not_observed"
      : saved === null ? "unknown"
      : saved ? "observed" : "not_observed"
    const push = result.desk_push ?? queuedLog?.desk_push
    report.effects.push = published ? "pull_request"
      : result.desk_push === "published" && result.desk_pushed === true ? "published"
      : result.commit?.status === "failed" && !queuedLog ? "not_dispatched"
      : result.commit?.status === "unknown" ? "unknown"
      : !push && ["nothing_to_commit", "already_archived"].includes(result.status) ? "not_dispatched"
      : options["publication"] === "deferred" ? "deferred"
      : ["pending", "blocked", "not_applicable"].includes(push) ? push
      : status.sync === "no remote configured" ? "not_applicable" : "pending"
    const commitExpected = ["updated", "created", "archived", "committed"].includes(result.status) || (logOnly && logState === "committed")
    const logPending = report.effects.log === "queued"
    if (report.effects.log === "unknown") {
      const where = report.log.path ?? queuedPath
      report.readback = `${where === null
        ? "A log entry was reported written, but no path came back and Git does not show it committed or pending. Do not resend it: that may duplicate the entry."
        : `The entry at ${where} was reported written, but Git does not show it committed or pending. Do not resend it: that may duplicate the entry. Read that path first.`} ${report.readback}`
    }
    if (logPending) {
      // --publication deferred schedules no background worker, so nothing in this run will commit the entry.
      const who = report.queued.committer === "background_worker" ? "its commit is pending in Desk's background writer"
        : "no background commit is scheduled. A later session can commit and push it, so keep this checkout isolated while publication is prohibited"
      report.readback = `Entry written to ${queuedPath}; ${who}. Do not resend it: that would duplicate the entry. ${report.readback}`
    }
    if (logIndexUnreconciled) {
      // Committed at HEAD, but the index does not match that commit, so archive refuses the folder: name the path and how to make it
      // archivable without clobbering a deliberate stage (`git add` would stage a later writer's line or reverse a staged deletion),
      // and never resend. `git reset -q -- <path>` restores the committed version to the index and leaves the file on disk as it is.
      report.readback = `The log entry at ${queuedPath} is committed locally, but the index does not match that commit, so task_archive will refuse the task folder. If nothing was staged there on purpose, run \`git reset -q -- ${queuedPath}\` to set the index to the committed version (it leaves the file on disk as it is), then archive; if a staged change there is deliberate, resolve it first. Do not resend it: that would duplicate the entry. ${report.readback}`
    } else if (logIndexUnreadable) {
      // Committed at HEAD, but Git could not read the index to compare it: whether archive accepts the folder is unverified, so predict
      // nothing and advise no reset (a reset here could clobber a deliberate stage we never saw). Name the path, say what to check, never resend.
      report.readback = `The log entry at ${queuedPath} is committed locally, but Git could not read the index to confirm task_archive will accept the task folder, so its archivability is unverified. Read that path and the index there before archiving. Do not resend it: that would duplicate the entry. ${report.readback}`
    } else if (committedLog && report.effects.log === "observed") {
      // The log is committed locally (nothing pushed), so a later session has nothing to commit; the card may still have failed.
      report.readback = `The log entry at ${queuedPath} is committed locally; publication is deferred, so nothing was pushed. Do not resend it: that would duplicate the entry. ${report.readback}`
    }
    if (report.effects.commit === "failed" || result.commit?.status === "unknown" || ["pending", "blocked"].includes(report.effects.push) || logPending ||
        report.effects.log === "unknown" || logIndexUnreconciled || logIndexUnreadable || (commitExpected && report.effects.commit !== "observed")) {
      report.status = "partial"
      report.code = report.effects.commit === "failed" ? "commit_failed"
        : result.commit?.status === "unknown" ? "commit_unknown"
        : commitExpected && report.effects.commit !== "observed" ? "commit_not_observed"
        : logPending ? "commit_queued"
        : report.effects.log === "unknown" ? "log_evidence_unknown"
        : logIndexUnreconciled ? "log_index_unreconciled"
        : logIndexUnreadable ? "log_index_unreadable"
        : report.effects.push === "blocked" ? "push_blocked" : "push_pending"
      exitCode = 2
    } else {
      report.status = "completed"
      report.code = "tool_completed"
      exitCode = 0
    }
  } catch (error) {
    report.code = error.code ?? "recovery_error"
    report.status = report.effects.mutation === "not_dispatched" ? "refused" : "unknown"
    exitCode = report.effects.mutation === "not_dispatched" ? 1 : 2
  } finally {
    if (transport) {
      try {
        await transport.close()
        report.transport.shutdown = "closed"
      } catch (error) {
        shutdownError = error
        report.transport.shutdown = "unknown"
        report.status = report.effects.mutation === "not_dispatched" ? "refused" : "partial"
        report.code = "child_shutdown_unknown"
        exitCode = report.effects.mutation === "not_dispatched" ? 1 : 2
      }
    }
  }
  return { exitCode, report, shutdownError }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  let recovered
  const cli = recoveryCli(async (options) => (recovered = await runRecovery({ options })).report)
  const code = await runCli(cli, process.argv.slice(2), { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr }, { env: process.env })
  process.exitCode = recovered?.exitCode ?? code
}

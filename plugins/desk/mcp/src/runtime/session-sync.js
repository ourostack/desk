// Session-start's own sync step. It fetches the remote and catches the checkout up when it is only behind, the way
// `git checkout` would: a file another session changed, or an untracked file in the way, leaves the checkout where it
// was and is named. It never rebases, stashes or resets the shared checkout (a desk is often one checkout several
// sessions write to), so a pull cannot leave it conflicted or mid-rebase. Local commits the remote lacks are delivered
// from a clean copy by the push worker (`runtime/deliver.js`), which moves the checkout afterwards.
//
// `syncWorkspace` never throws. Every Git call is bounded by a timeout and runs with `GIT_TERMINAL_PROMPT=0`;
// `spawnGit` is an injectable seam over `spawnSync`, for tests only.

import { spawn, spawnSync } from "node:child_process"

import { commandArgument } from "./pr-publication.js"
import { deskFailure } from "./desk-failure.js"
import { adoptMarkedEntries, blockDelivered, caughtUpStatus, clearLogsPending, commitPendingLogs, crewSyncAdvice, gitTimedOut, hasRemoteConfigured, logsMayBePending, readSyncStatus, recordPullOutcome, schedulePush, heldBackWarning, updateSyncStatus } from "./sync-worker.js"
import { blockingEntriesFor } from "./admission-isolation.js"
import { readUpstreamRefs } from "./fast-refs.js"
import { isLinkedCheckout } from "../util/paths.js"
import { catchUpBehind, classifyPullFailure, undeliveredCommits, upstreamOf } from "./deliver.js"
import { hasActionableSave } from "./unmerged-saves.js"
import { remoteIdentityEnv } from "./remote-identity.js"
import { applyPublicationMode, publicationDeferred, withPublicationMode } from "./publication-mode.js"
import { waitingLogs } from "./append-lane.js"
import { hasWaitingSaves } from "./waiting-saves.js"
import { deliveryIsPublication } from "../util/main-publish.js"
import { axCli } from "./ax-cli.js"
import { isHosted } from "./hosted.js"

const GIT_TIMEOUT_MS = 10_000
// The whole sequence's own wall-clock budget: session start cannot afford an unbounded sync step, so each git call gets
// whatever of this remains, capped at `GIT_TIMEOUT_MS`, and the sequence gives up (as `unresolved`, never a hang) once it is gone.
const SYNC_WORKSPACE_DEADLINE_MS = 20_000
// A fetch this recent (this worker's, a save's delivery or an earlier pull) is what a pull reads instead of asking the remote again.
const FETCH_FRESH_MS = 15_000


// `GIT_SSH_COMMAND` gets the same treatment `GIT_TERMINAL_PROMPT=0` already
// gives the HTTPS credential prompt: `-o BatchMode=yes` disables every
// interactive SSH prompt so an SSH-remote desk can never hang session start
// either. A caller's own `GIT_SSH_COMMAND` is extended, never replaced.
function gitEnv() {
  const existing = process.env.GIT_SSH_COMMAND
  const sshCommand = typeof existing === "string" && existing.trim() !== "" ? `${existing} -o BatchMode=yes` : "ssh -o BatchMode=yes"
  return { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_SSH_COMMAND: sshCommand }
}

// Every call site threads its own budgeted, positive timeout through explicitly, so `timeoutMs` has no default of its own.
function run(spawnGit, root, args, timeoutMs) {
  return spawnGit("git", ["-C", root, ...args], { windowsHide: true,
    encoding: "utf8",
    timeout: timeoutMs,
    // The async fetch cannot answer the identity lookup's synchronous reads (each answered nothing and still cost three processes), so it runs on the plain environment.
    env: spawnGit === spawnGitAsync ? gitEnv() : remoteIdentityEnv({ root, args, env: gitEnv(), spawn: spawnGit }),
  })
}

/**
 * `spawnSync`'s result shape, without blocking the event loop: the fetch is the one network call here and can take
 * seconds, and boot's own network checks run while it does. A timeout ends the child with SIGTERM, as `spawnSync` does.
 */
export function spawnGitAsync(command, args, { timeout, env, spawnImpl = spawn }) {
  return new Promise((resolve) => {
    const stdout = []
    const stderr = []
    let timedOut = false
    const child = spawnImpl(command, args, { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true })
    const timer = setTimeout(() => {
      timedOut = true
      child.kill("SIGTERM")
    }, timeout)
    child.stdout.on("data", (chunk) => stdout.push(chunk))
    child.stderr.on("data", (chunk) => stderr.push(chunk))
    child.on("error", (error) => {
      clearTimeout(timer)
      resolve({ status: null, signal: null, stdout: "", stderr: "", error })
    })
    child.on("close", (status, signal) => {
      clearTimeout(timer)
      const result = { status, signal, stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8") }
      resolve(timedOut ? { ...result, error: Object.assign(Object.assign(new Error("Run it again: git timed out"), { code: "session_sync_run_it_again_git_timed" }), { code: "ETIMEDOUT" }) } : result)
    })
  })
}

function fetchUpstream(root, upstream, spawnFetch, timeoutMs) {
  return run(spawnFetch, root, ["fetch", "--quiet", "--no-tags", upstream.remote, `+${upstream.merge}:${upstream.tracking}`], timeoutMs)
}

// Why a failed fetch failed (refused credentials, an unreachable remote, a ran-out budget or something else) is decided by
// `classifyPullFailure`, shared with delivery (runtime/deliver.js).
export { classifyPullFailure }

// The first meaningful line of git's own complaint, without any credentials a remote URL carried.
function firstErrorLine(stderr) {
  const line = String(stderr ?? "").split(/\r?\n/u).map((value) => value.trim()).find((value) => value !== "" && !/^hint:/iu.test(value)) ?? ""
  return line.replace(/\/\/[^/@\s]+@/gu, "//").slice(0, 200)
}

function originUrl(root, spawnGit, timeoutMs) {
  const result = run(spawnGit, root, ["remote", "get-url", "origin"], timeoutMs)
  const url = result.status === 0 && typeof result.stdout === "string" ? result.stdout.trim() : ""
  return url === "" ? null : url.replace(/\/\/[^/@\s]+@/u, "//")
}


// Causes that stop delivery too: no push is started for them.
const OFFLINE = new Set(["unreachable", "auth_failed"])

// Each cause's failure: what probably happened, how to look further, how to keep working and the fix. `git status` reads clean when the remote could not be asked.
function syncFailure({ cause, root, remote, reason, paths, checkout }) {
  const git = (...args) => `\`git -C ${commandArgument(root)} ${args.join(" ")}\``
  const deferred = publicationDeferred() ? "publication is deferred, so this session will not push local changes" : null
  const delivery = deferred ?? "Desk's own writes still publish from a clean copy of the remote, so keep working, and never stash, rebase or reset the shared checkout for this"
  const bug = "if it keeps happening, file a bug with desk_problem"
  const causes = {
    auth_failed: {
      probably: `the remote refused this host's credentials, probably because no GitHub account signed in to gh can reach ${remote ?? "the desk's remote"}`,
      look: `run ${git("ls-remote", "origin")} to see git's own answer`,
      keepWorking: deferred ?? "the remote cannot be used from this machine right now, so nothing was fetched or pushed and `git status` will read clean; local work continues and Desk retries with every write",
      fix: "gh auth login --hostname github.com",
    },
    unreachable: {
      probably: "the remote could not be reached, probably because this machine is offline or the host is down",
      look: `run ${git("ls-remote", "origin")} to see whether it answers`,
      keepWorking: deferred ?? "the remote cannot be used from this machine right now, so `git status` will read clean; work continues on local state, and Desk delivers its local commits once it can",
      fix: null,
    },
    deadline: {
      probably: "sync ran out of time before it finished, probably because the remote or the network was slow",
      look: "call desk_status and read its sync section",
      keepWorking: deferred ?? "retry sync before pushing; local work is untouched",
      fix: null,
    },
    local_changes: {
      probably: "files the remote also changed are modified, untracked or ignored in this checkout, so it was left where it was instead of overwriting them",
      look: `run ${git("status", "--ignored")} to see them`,
      keepWorking: `nothing of yours was touched, and the next sync catches the checkout up once those files are committed or moved; ${bug}; ${delivery}`,
      fix: null,
    },
    index_unverified: {
      probably: checkout.detail,
      look: `run ${git("status")} to inspect the checkout`,
      keepWorking: "preserve local changes and do not remove a lock another writer may own",
      fix: checkout.fix,
    },
    publication_unverified: crewSyncAdvice(checkout.detail, checkout.recovery?.token),
    git_timed_out: {
      probably: checkout.detail,
      look: "call desk_doctor, which says when this desk's Git upkeep has stopped",
      keepWorking: deferred ?? "a background worker tries again with much more time and your own files were not touched; until it finishes, files read from this checkout may be out of date",
      fix: null,
    },
    moved: {
      probably: "the checkout or its fetched branch changed during sync",
      look: `run ${git("status")} before continuing`,
      keepWorking: "preserve any edits and retry sync once other writers finish",
      fix: null,
    },
  }
  const found = causes[cause] ?? {
    probably: "`git fetch` did not finish",
    look: `run ${git("fetch")} to see git's own answer`,
    keepWorking: `the checkout itself was not changed; ${bug}; ${delivery}`,
    fix: null,
  }
  const what = `${reason}${paths.length ? `; in the way: ${paths.join(", ")}` : ""}`
  return deskFailure({ code: "session_sync_unresolved", thing: "sync", ...found, probably: `${found.probably} (${what})` })
}

function unresolved({ root, reason, cause, failed, paths = [], spawnGit, timeoutMs, checkout = {} }) {
  const remote = originUrl(root, spawnGit, timeoutMs)
  const error = firstErrorLine(failed?.stderr)
  const diagnostic = syncFailure({ cause, root, remote, reason, paths, checkout })
  return { state: "unresolved", reason, diagnostic, cause, remote, error, conflicted: paths }
}

// Long enough for the two questions about history a worker asks first, at up to ten minutes each.
const WORKER_SHARED_MS = 30 * 60_000

// Desk roots whose waiting task logs this process has already looked for once.
const logsChecked = new Set()

/**
 * `{ root, env, spawnGit? }` -> `{ state: "synced", nothingToSync? } | { state: "unresolved", reason, cause, diagnostic,
 * conflicted }`. Never throws.
 *
 * A desk with no remote at all, or whose current branch has no upstream yet, has nothing to sync against: an ordinary
 * state for a brand-new or purely-local desk, not a defect, so it is `synced` without ever fetching.
 *
 * The sequence shares one 20 s wall-clock budget (`SYNC_WORKSPACE_DEADLINE_MS`; `now` is a test seam): each git call gets
 * what remains, capped at `GIT_TIMEOUT_MS`, and running out ends it as `unresolved` (reason `sync_deadline_exceeded`).
 * A fetch that fails is `unresolved` with its cause (see `classifyPullFailure`). Once fetched, a checkout that is only
 * behind is moved to the remote's commit the way `git checkout` would; files in the way leave it where it was
 * (`unresolved`, reason `local_changes_in_the_way`, the paths in `conflicted`). A checkout that also holds commits the remote
 * lacks stays as it is: the delivery below replays them onto the remote and then moves the checkout.
 *
 * A Crew history that might replay published drafts over later edits is held for comparison. Otherwise, when local commits are not on the remote, and the remote is
 * not known to be unreachable or refusing this machine, the detached push worker is started to deliver them from a clean
 * copy (runtime/deliver.js), and the result says so in `unpushed: { count, delivering, reason, paths }`, `reason` being
 * the last recorded push failure, if any. `scheduleDelivery` is a test seam.
 */
export function syncWorkspace(options) {
  return withPublicationMode(options.env ?? process.env, () => syncCheckout(options))
}

async function syncCheckout(options) {
  if (isLinkedCheckout(options.root)) return { state: "synced", nothingToSync: "worktree" }
  // Task log entries a server wrote and never committed (one that ended before its push worker committed them, or an older
  // Desk that committed them in-process) are committed first, so the pull carries them and the delivery below pushes them.
  // Only when a log was written here since, or this is the process's first pull: a whole-tree Git call is not paid on every pull.
  let logs = "empty"
  if (!logsChecked.has(options.root) || logsMayBePending({ root: options.root, env: options.env })) {
    logsChecked.add(options.root)
    adoptMarkedEntries({ root: options.root, env: options.env })
    logs = commitPendingLogs({ root: options.root, env: options.env })
    if (["committed", "empty"].includes(logs) && waitingLogs(options.root).length === 0) clearLogsPending({ root: options.root, env: options.env })
  }
  let synced = await runSync(options)
  // Desk's own waiting entries can be all that is in the way: nothing marked them, or their commit was cut off a moment ago.
  // Once they are committed the pull goes on, and the delivery below joins them with the remote's. A checkout that publishes each
  // entry through a pull request is left alone: an attempt cut off there may already have opened one.
  if (synced.cause === "local_changes" && !deliveryIsPublication(options.root)) {
    logs = commitPendingLogs({ root: options.root, env: options.env })
    if (logs === "committed") synced = await runSync(options)
  }
  const { checkout, ...result } = synced
  // `desk_status` reads this back, so its health word carries a failed sync the way boot's does.
  const recorded = recordPullOutcome({ root: options.root, env: options.env, result, checkout })
  const warning = !result.nothingToSync && heldBackWarning({ root: options.root, env: options.env, recorded })
  if (warning) result.checkout_warning = warning
  // Whatever could not be committed now is the worker's to finish, which waits longer for a busy machine.
  return withDelivery(options, result, !["committed", "empty"].includes(logs) || hasWaitingSaves(options) || finishesLater(options, result, recorded))
}

// Only the worker waits long enough for a slow ancestry answer. Several sessions start at once on a busy machine, so they share one worker.
function finishesLater({ root, env, now = Date.now }, result, recorded) {
  if (!gitTimedOut(recorded?.checkout) || OFFLINE.has(result.cause) || publicationDeferred(env)) return false
  let mine
  updateSyncStatus(root, env, (current) => {
    mine = gitTimedOut(current.checkout) && !(now() - Date.parse(current.checkout.worker_at) < WORKER_SHARED_MS)
    return mine ? { checkout: { ...current.checkout, worker_at: new Date(now()).toISOString() } } : {}
  })
  return mine
}

function withDelivery({ root, env = process.env, now = Date.now, spawnGit = spawnSync, scheduleDelivery = schedulePush }, { pending, ...result }, unsaved) {
  const start = () => scheduleDelivery({ root, env, debounceMs: 0 })
  if (result.nothingToSync !== undefined) {
    if (unsaved && !publicationDeferred(env)) start()
    return result
  }
  // Nothing the remote lacks: the checkout is exactly at its upstream, which two file reads can say without starting Git.
  const refs = spawnGit === spawnSync ? readUpstreamRefs(root) : null
  const offline = result.state === "unresolved" && OFFLINE.has(result.cause)
  const canDeliver = !offline && !publicationDeferred(env)
  // A save fetched main already holds, or one waiting unconflicted past ten minutes, is settled by the worker now rather than waiting for the next write.
  const waiting = () => unsaved || hasActionableSave({ root, env, now, spawnGit })
  if (result.cause === "publication_unverified" || (refs !== null && refs.head === refs.target)) {
    if (canDeliver && waiting()) start()
    return result
  }
  const recorded = readSyncStatus({ root, env })
  // This summary runs outside the sync budget, even after a failed fetch. Only the worker may fetch missing blobs here.
  const left = pending ?? undeliveredCommits({ root, spawnGit, localOnly: true, delivered: Array.isArray(recorded?.delivered) ? recorded.delivered : [] })
  // Git too slow to say what is unsent is the same slow Git that stopped the checkout, and `unsaved` has already counted that worker.
  const unknown = left === null && result.cause !== "git_timed_out"
  const scheduled = canDeliver && (unknown || left?.length > 0 || waiting())
    ? start() : "skipped"
  if (left === null || left.length === 0) return result
  const blocked = recorded?.blocked === true && !blockDelivered({ root, spawnGit, recorded, pending: left })
  const reason = blocked ? recorded.reason ?? null : offline ? result.cause : null
  const paths = blocked && Array.isArray(recorded.paths) ? [...new Set(recorded.paths)] : []
  const blocking = blocked ? blockingEntriesFor(recorded) : []
  const partial = blocked && recorded.partial_delivery === true
  return {
    ...result,
    unpushed: {
      count: left.length, delivering: !["skipped", "blocked", "deferred"].includes(scheduled), reason, paths,
      ...(blocking.length > 0 ? { blocking } : {}),
      ...(blocked && typeof recorded.at === "string" ? { failed_at: recorded.at } : {}),
      ...(partial ? { partial_delivery: true } : {}),
    },
  }
}

/**
 * One fetch of the checked-out branch's upstream, off the thread that answers the host, so that the next pull finds it fresh
 * and only has to fast-forward the files. Records when it ran (`fetchedAt`) and, when the checkout is behind, that its HEAD
 * is an ancestor of the new upstream commit (`ffReady`). Never throws; a failed fetch changes nothing and the pull fetches itself.
 */
export async function fetchAhead({ root, env = process.env, now = () => Date.now() }) {
  try {
    const refs = readUpstreamRefs(root)
    if (refs === null) return "skipped"
    const fetched = await fetchUpstream(root, refs, spawnGitAsync, GIT_TIMEOUT_MS)
    if (fetched.status !== 0) return "failed"
    const after = readUpstreamRefs(root)
    let ffReady = null
    if (after !== null && after.head !== after.target) {
      const ancestor = await spawnGitAsync("git", ["-C", root, "merge-base", "--is-ancestor", after.head, after.target], {
        windowsHide: true, timeout: GIT_TIMEOUT_MS, env: { ...gitEnv(), GIT_NO_REPLACE_OBJECTS: "1" },
      })
      if (ancestor.status === 0 && !ancestor.error && !ancestor.signal) ffReady = { head: after.head, target: after.target, original: true }
    }
    updateSyncStatus(root, env, { fetchedAt: now(), ffReady })
    return "fetched"
  } catch {
    return "failed"
  }
}

const FETCH_AHEAD_MS = 60_000
const fetching = new Map()

/**
 * Keeps `root`'s upstream fetched on a short timer for as long as this process lives (one timer per root, never overlapping
 * itself, never keeping the process alive), so a pull is a local fast-forward. Does nothing under `node --test`. Returns a stop function.
 */
export function startBackgroundFetch({ root, env = process.env, intervalMs = FETCH_AHEAD_MS, fetchFn = fetchAhead }) {
  if (env.NODE_TEST_CONTEXT !== undefined || fetching.has(root)) return () => {}
  let stopped = false
  let timer = null
  const tick = async () => {
    await fetchFn({ root, env })
    if (stopped) return
    timer = setTimeout(tick, intervalMs)
    timer.unref?.()
  }
  timer = setTimeout(tick, intervalMs)
  timer.unref?.()
  const stop = () => { stopped = true; clearTimeout(timer); fetching.delete(root) }
  fetching.set(root, stop)
  return stop
}

async function runSync({
  root, env, spawnGit = spawnSync, now = () => Date.now(),
  // The fetch runs asynchronously unless a caller supplies its own `spawnGit`, which then runs every call.
  spawnPull = spawnGit === spawnSync ? spawnGitAsync : spawnGit,
}) {
  // Nothing to sync against is "synced" for every caller, with `nothingToSync` saying which kind so boot never reports it as a sync that worked.
  // The real Git is asked only what the files cannot say; a caller's own `spawnGit` runs every call, as its tests expect.
  const read = spawnGit === spawnSync ? readUpstreamRefs(root) : null
  if (read === null && !hasRemoteConfigured(root, spawnGit)) return { state: "synced", nothingToSync: "no_remote" }
  const upstream = read ?? upstreamOf((args) => run(spawnGit, root, args, GIT_TIMEOUT_MS))
  if (upstream === null) return { state: "synced", nothingToSync: "no_upstream" }

  const deadlineAt = now() + SYNC_WORKSPACE_DEADLINE_MS
  const remaining = () => deadlineAt - now()
  const deadline = () => unresolved({ root, reason: "sync_deadline_exceeded", cause: "deadline", spawnGit, timeoutMs: GIT_TIMEOUT_MS })
  if (remaining() <= 0) return deadline()

  const stamp = read === null ? undefined : readSyncStatus({ root, env })?.fetchedAt
  // Someone else may have saved seconds ago, and a hosted chat has only this pull to see it.
  const fresh = !isHosted(env) && typeof stamp === "number" && now() - stamp >= 0 && now() - stamp < FETCH_FRESH_MS
  const fetched = fresh ? { status: 0 } : await fetchUpstream(root, upstream, spawnPull, Math.min(GIT_TIMEOUT_MS, remaining()))
  if (!fresh && fetched.status === 0 && read !== null) updateSyncStatus(root, env, { fetchedAt: now() })
  if (fetched.status !== 0) {
    const cause = classifyPullFailure({ stderr: fetched.stderr, timedOut: fetched.error?.code === "ETIMEDOUT" || fetched.signal === "SIGTERM" })
    return unresolved({ root, reason: "fetch_failed", cause, failed: fetched, spawnGit, timeoutMs: GIT_TIMEOUT_MS })
  }
  if (remaining() <= 0) return deadline()

  const refs = read === null ? null : readUpstreamRefs(root)
  // Older fetch workers could have proved ancestry through a replacement commit.
  const recorded = readSyncStatus({ root, env })
  const ready = refs === null ? undefined : recorded?.ffReady
  const delivered = Array.isArray(recorded?.delivered) ? recorded.delivered : []
  const after = refs === null ? null : { ...refs, originalAncestor: ready?.original === true && ready.head === refs.head && ready.target === refs.target }
  const moved = catchUpBehind({ root, env, spawnGit, known: after, delivered })
  if (moved.pending) {
    updateSyncStatus(root, env, current => gitTimedOut(current.checkout) ? { checkout: null } : {})
    return { state: "synced", pending: moved.recovery.commits }
  }
  if (moved.state === "caught_up") updateSyncStatus(root, env, current => caughtUpStatus(current, moved, recorded))
  const problem = {
    moved: { reason: "checkout_changed", cause: "moved" },
    git_timed_out: { reason: "git_timed_out", cause: "git_timed_out" },
    index_unverified: { reason: "checkout_index_unverified", cause: "index_unverified" },
    publication_unverified: { reason: "publication_unverified", cause: "publication_unverified" },
    local_changes: { reason: "local_changes_in_the_way", cause: "local_changes" },
  }[moved.reason]
  if (problem) {
    const failed = unresolved({ root, ...problem, paths: moved.paths, checkout: moved, spawnGit, timeoutMs: GIT_TIMEOUT_MS })
    return { ...failed, checkout: moved }
  }
  return { state: "synced", checkout: moved }
}

// ---------------------------------------------------------------------------
// The CLI surface (`mcp/scripts/session-sync.js`).
// ---------------------------------------------------------------------------

/**
 * Session-start's own CLI entry point, kept here so it is unit-tested
 * directly rather than through a subprocess -- the script itself is one
 * line, the same shape as `sync-worker.js`'s own `runSyncPushCli`. Always
 * exits 0: a hook must not block session start. `--root` falls back to
 * `env.DESK`, matching every other Desk script's own root resolution.
 * `syncFn` is a test seam.
 */
export async function runSessionSyncCli({ argv = process.argv.slice(2), env = process.env, io = process, syncFn = syncWorkspace } = {}) {
  let lines = ""
  const { defineCli, defineCommand, runCli } = axCli()
  const cli = defineCli({
    name: "session-sync.js",
    about: ["Pulls the desk's remote into the bound desk at session start and prints a Desk problem block when it cannot."],
    command: defineCommand({
      name: "session-sync.js",
      summary: "Sync the desk with its remote; print the diagnostic when the sync does not resolve. Always exits 0 for a sync outcome.",
      effect: "private",
      output: "nothing when synced, else the diagnostic block and what keeps this checkout behind",
      flags: {
        root: { type: "string", description: "The desk to sync; the DESK env var when left out." },
        publication: { type: "string", description: "How commits reach the remote; `deferred` leaves the push for later." },
      },
      text: () => lines,
      run: async (input) => {
        applyPublicationMode({ publication: input.publication }, env)
        const root = input.root ?? env.DESK
        if (typeof root !== "string" || root === "") {
          io.stderr.write("session-sync.js: Pass --root <path>: --root <path> (or the DESK env var) is required\n")
          return {}
        }
        const result = await syncFn({ root, env })
        lines = [result.state === "unresolved" && result.diagnostic, result.checkout_warning].filter(Boolean).map((said) => `${said}\n`).join("")
        return {}
      },
    }),
  })
  // A sync that resolved prints nothing; the kit would end it with an empty line.
  const stdout = { write: (text) => (lines === "" && text === "\n" ? true : io.stdout.write(text)) }
  const code = await runCli(cli, argv, { stdin: process.stdin, stdout, stderr: io.stderr }, { env })
  return code === 2 ? 2 : 0
}

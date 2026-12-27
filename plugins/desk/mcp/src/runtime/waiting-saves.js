// Saves and log entries that are written but not committed, usually because a busy machine cut Git off (#3731). One of them stops the
// whole checkout from catching up as soon as the remote changes the same file, so the push worker tries each again until it lands,
// and desk_status names the ones still waiting. A save is finished from Desk's own record of it (`util/capture-record.js`): exactly the
// change the call meant to commit, and only while nothing else has touched those files.

import { spawnSync } from "node:child_process"
import * as path from "node:path"

import { settleCapture, waitingCaptures } from "../util/capture-record.js"
import { resolveDeskStateDir } from "./last-start.js"
import { waitingLogs } from "./append-lane.js"
import { checkoutOf, readLogRecords } from "./log-entries.js"

// How long the worker gives one Git call, and one whole commit. A commit that takes under a second on an idle machine is some fifteen Git calls.
const SLOW_GIT_MS = 60_000
export const SLOW_COMMIT_MS = 300_000
// The worker commits an entry within a minute when nothing is wrong, so a younger one is not named.
const LOG_DUE_MS = 60_000
const STATUS_GIT_MS = 3000

/** `spawnGit` with at least a minute for every call. `real` says it is still the real Git. */
export function patientGit(spawnGit) {
  const patient = (command, args, options) => spawnGit(command, args, { ...options, windowsHide: true, timeout: Math.max(options.timeout, SLOW_GIT_MS) })
  patient.real = spawnGit.real ?? spawnGit
  return patient
}

const recordsFor = (root, env) => waitingCaptures({ stateDir: resolveDeskStateDir({ env }), deskRoot: root })

/** Whether a save on this desk still waits for its commit, from Desk's records alone. */
export function hasWaitingSaves({ root, env = process.env }) {
  return recordsFor(root, env).length > 0
}

// Whether these files hold nothing uncommitted, so a later save took the change along or somebody dropped it. False when Git cannot say.
function nothingLeft(record, spawnGit) {
  const status = spawnGit("git", ["--no-optional-locks", "--literal-pathspecs", "-C", record.root, "status", "--porcelain", "--untracked-files=all", "--", ...record.paths], { windowsHide: true, encoding: "utf8", timeout: STATUS_GIT_MS })
  return !status.error && status.status === 0 && status.stdout === ""
}

/** Commits every recorded save that can still be committed as it was captured. True when one is worth trying again soon: it can still be committed, or Git could not say. */
export async function finishWaitingSaves({ root, env, spawnGit }) {
  const records = recordsFor(root, env)
  if (records.length === 0) return false
  const { finishCommit } = await import("../util/finish-commit.js")
  let again = false
  for (const record of records) {
    const finish = (commit) => finishCommit({ ...record, commit, recorded: true, spawnGit, env }).state
    if (["committed", "finished"].includes(finish(true)) || nothingLeft(record, spawnGit)) settleCapture({ stateDir: resolveDeskStateDir({ env }), record })
    // `held` covers both a Git call cut off before the branch moved and files somebody else has changed since. Only the first still reads as ready.
    else if (["ready", "unknown"].includes(finish(false))) again = true
  }
  return again
}

/** The files Desk wrote and has not committed, as `[{ path, since }]`, oldest first and relative to the desk. Asks Git only when a record says something may wait. Never throws. */
export function savesStillWaiting({ root, env, spawnGit = spawnSync, now = Date.now() }) {
  const quick = (command, args, options) => spawnGit(command, args, { ...options, windowsHide: true, timeout: STATUS_GIT_MS })
  try {
    const found = recordsFor(root, env).filter((record) => !nothingLeft(record, quick))
      .flatMap((record) => record.paths.map((file) => ({ file: path.join(record.root, file), at: Date.parse(record.created) })))
    const checkout = checkoutOf(root)
    const due = checkout === null ? [] : readLogRecords(checkout).filter((record) => now - record.at > LOG_DUE_MS)
    const logs = due.length === 0 ? [] : waitingLogs(root, quick)
    found.push(...due.filter((record) => logs.includes(record.path)).map((record) => ({ file: path.join(checkout.top, record.path), at: record.at })))
    const since = new Map()
    for (const { file, at } of found.sort((a, b) => a.at - b.at)) if (!since.has(file)) since.set(file, at)
    return [...since].map(([file, at]) => ({ path: path.relative(root, file).split(path.sep).join("/"), since: new Date(at).toISOString() }))
  } catch {
    // Only a report: a folder that cannot be read has its own status line.
    return []
  }
}

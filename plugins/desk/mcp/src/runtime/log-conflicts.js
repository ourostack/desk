import { createHash } from "node:crypto"
import { constants, promises as fs } from "node:fs"
import { isCrewWorkspace } from "../desk/crew-roster.js"
import { startupChangesNothing } from "../factory/headless-flag.js"
import { clashAnswer } from "../util/main-publish.js"
import { resolveWriteTarget } from "../util/paths.js"
import { redactCredentialLikeText } from "../util/redact.js"
import { commitFailure } from "../util/route-around.js"
import { attributeDeskPath } from "./admission-isolation.js"
import { scrubPublicGitText } from "./argv-safe-reason.js"
import { isHosted } from "./hosted.js"
import { commandArgument } from "./pr-publication.js"
import { checkoutOf, compareLog, readLogRecords } from "./log-entries.js"
import { logsMayBePending, logVersion, readLogBlobs, readLogStates, readSyncStatus } from "./sync-worker.js"

function ownLog(record, person) {
  const file = record?.path
  const branch = record?.branch
  if (typeof file !== "string" || /[\\\0\r\n*?[\]:]/u.test(file) || typeof branch !== "string" ||
      !/^origin\/[\w./-]+$/u.test(branch) || branch.includes("..") || !Array.isArray(record.passages)) return false
  const { desk, task } = attributeDeskPath(file)
  return task !== null && desk === person && file === `${desk ? `desks/${desk}/` : ""}${task}/log.md` &&
    redactCredentialLikeText(file) === file && redactCredentialLikeText(branch) === branch
}

function passage(text, range) {
  const [start, length] = Array.isArray(range) ? range : []
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(length) || start < 0 || length < 0) return null
  const normalized = text.replaceAll("\r\n", "\n")
  if (start + length > normalized.length) return null
  return Buffer.from(normalized.slice(start, start + length), "latin1").toString("utf8")
}

async function localPassage(root, person, record, clean) {
  try {
    const segments = record.path.split("/").slice(-3)
    const file = await resolveWriteTarget({ deskRoot: root, person, segments, createPersonRoot: false })
    if (!(await fs.lstat(file)).isFile()) return null
    const bytes = await fs.readFile(file, { flag: constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK })
    const disk = bytes.toString("latin1")
    if (createHash("sha256").update(bytes).digest("hex") === record.disk) return passage(disk, record.passages[1])
    if (clean) {
      // A restore takes the queued entry out of the file; a local commit can keep it alongside a later edit.
      const checkout = checkoutOf(root)
      const texts = checkout && readLogRecords(checkout).filter(item => item.path === record.gitPath).flatMap(item => item.texts)
      if (texts?.length && !compareLog("", disk, texts).missing.length) return undefined
    }
    return null
  } catch {
    // The warning survives a moved, linked or unreadable log, but never advises replacing it.
    return null
  }
}

// cat-file --batch returns a header and byte-counted body for each blob, or one line for a missing path.
function passageReader(output) {
  let at = 0
  return (blob, range) => {
    const end = output.indexOf("\n", at)
    const match = /^([0-9a-f]+) (\w+) (\d+)$/u.exec(output.slice(at, end))
    at = end + 1
    if (!match) return null
    const size = Number(match[3])
    const offset = at
    at += size + 1
    if (match[1] !== blob || match[2] !== "blob") return null
    return passage(output.slice(offset, offset + size), range)
  }
}

function linkConflict(root, file, branch) {
  const compare = ["git", "-C", root, "diff", "--exit-code", "--no-ext-diff", "--no-textconv", `refs/remotes/${branch}`, "--", file]
  const summary = `Desk could not publish ${file}: ${branch} has a symbolic link there.`
  const next = `Keep the local copy. Once ${file} is a regular file on ${branch} again, start Desk to resume the waiting entry.`
  return {
    path: file, status: "failed", reason: `${summary} Compare with git -C ${commandArgument(root)} diff ${branch} -- ${commandArgument(file)}. ${next}`,
    route_around: { held: true, summary, steps: [{ step: "Compare the two versions without following the link.", argv: compare }, { step: next }],
      committed_locally_when: { argv: compare, expect: "exits 0 when the fetched file matches the local log" } },
  }
}

async function ownConflicts({ root, env, person = null, signal }) {
  const records = readSyncStatus({ root, env })?.log_conflicts
  if (!Array.isArray(records) || (!person && isCrewWorkspace(root))) return []
  const own = records.filter(record => ownLog(record, person))
  if (!own.length) return []
  const [result, states] = await Promise.all([readLogBlobs(root, own, signal), readLogStates(root, own, signal)])
  const read = passageReader(result.stdout)
  const conflicts = []
  for (const record of own) {
    const { path: file, gitPath, branch, mainBlob, passages, known, lost } = record
    const main = read(mainBlob, passages[0])
    // Committing the waiting entry here leaves a clean file without putting it on the default branch.
    const clean = states && !states.has(gitPath)
    const mine = await localPassage(root, person, record, clean)
    if (mine === undefined) continue
    if (main === null || mine === null || (!clean && ![" M", "??"].includes(states?.get(gitPath)))) {
      conflicts.push({ path: file, status: "unknown", reason: `Desk found a log conflict in ${file} and can't confirm both versions still match what it saw. Keep all edits. Run git status in the desk and compare the working file and the staged version with ${branch} before saving it.` })
      continue
    }
    if (record.link) {
      conflicts.push(linkConflict(root, file, branch))
      continue
    }
    const committed = clashAnswer({
      top: root, relPaths: [file], full: [file], remoteRef: `refs/remotes/${branch}`, branch, preview: scrubPublicGitText,
      clash: { file, target: file, known, lost, main, mine, localCommit: clean },
    })
    conflicts.push({ path: file, ...commitFailure({ root, paths: [file], committed }) })
  }
  return conflicts
}

export async function rememberSiblingLog(siblingLogs, root, desk, file, signal) {
  if (typeof file !== "string" || /[\0\r\n]/u.test(file)) return
  const version = await logVersion(root, file, signal)
  if (version === null) return
  if (!siblingLogs.has(root)) siblingLogs.set(root, { name: redactCredentialLikeText(desk), paths: new Map() })
  siblingLogs.get(root).paths.set(file, version)
}

/** A sibling's log stays in that desk. Only the session that queued it gets a pointer back, without any excerpts. */
export async function logConflictFields({ root, env, person, signal, siblingLogs }) {
  if (!root || isHosted(env) || startupChangesNothing(env)) return {}
  const conflicts = await ownConflicts({ root, env, person, signal })
  for (const [sibling, { name, paths }] of siblingLogs ?? []) {
    if (sibling === root) continue
    const records = readSyncStatus({ root: sibling, env })?.log_conflicts
    if (!Array.isArray(records)) {
      if (!logsMayBePending({ root: sibling, env })) siblingLogs.delete(sibling)
      continue
    }
    // A later worker can have published our entry and found a new conflict on the same path between replies.
    const ours = []
    for (const record of records) {
      if (!paths.has(record?.path)) continue
      const version = await logVersion(sibling, record.path, signal)
      if (version === null) continue
      if (version === paths.get(record.path)) ours.push(record)
      else paths.delete(record.path)
    }
    if (!paths.size) siblingLogs.delete(sibling)
    if (!ours.length) continue
    const states = await readLogStates(sibling, ours, signal)
    for (const record of ours) {
      if (states && !states.has(record.gitPath) && await localPassage(sibling, attributeDeskPath(record.path).desk, record, true) === undefined) paths.delete(record.path)
    }
    if (!paths.size) siblingLogs.delete(sibling)
    if (ours.some(record => paths.has(record.path))) conflicts.push({ status: "waiting", reason: `A log you queued in ${name} conflicts with the default branch. Open that desk and call desk_status to compare the versions before saving.` })
  }
  return conflicts.length ? { desk_log_conflicts: conflicts } : {}
}

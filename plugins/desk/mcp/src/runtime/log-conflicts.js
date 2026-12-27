import { isCrewWorkspace } from "../desk/crew-roster.js"
import { startupChangesNothing } from "../factory/headless-flag.js"
import { clashAnswer } from "../util/main-publish.js"
import { redactCredentialLikeText } from "../util/redact.js"
import { commitFailure } from "../util/route-around.js"
import { attributeDeskPath } from "./admission-isolation.js"
import { scrubPublicGitText } from "./argv-safe-reason.js"
import { isHosted } from "./hosted.js"
import { readLogBlobs, readSyncStatus } from "./sync-worker.js"

function ownLog(record, person) {
  const file = record?.path
  const branch = record?.branch
  if (typeof file !== "string" || /[\\\0\r\n*?[\]:]/u.test(file) || typeof branch !== "string" ||
      !/^origin\/[\w./-]+$/u.test(branch) || branch.includes("..") || !Array.isArray(record.blobs)) return false
  const { desk, task } = attributeDeskPath(file)
  return task !== null && desk === person && file === `${desk ? `desks/${desk}/` : ""}${task}/log.md` &&
    redactCredentialLikeText(file) === file && redactCredentialLikeText(branch) === branch
}

// cat-file --batch returns a header and byte-counted body for each blob, or one line for a missing path.
function passageReader(output) {
  let at = 0
  return (blob, passage) => {
    const end = output.indexOf("\n", at)
    const match = /^([0-9a-f]+) (\w+) (\d+)$/u.exec(output.slice(at, end))
    at = end + 1
    if (!match) return null
    const size = Number(match[3])
    const offset = at
    at += size + 1
    if (match[1] !== blob || match[2] !== "blob") return null
    const [start, length] = Array.isArray(passage) ? passage : [0, 0]
    if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(length) || length <= 0 || start + length > size) return ""
    return Buffer.from(output.slice(offset + start, offset + start + length), "latin1").toString("utf8")
  }
}

/** Only this desk's own task logs. No Git reads on a desk without a recorded conflict. */
export async function logConflictFields({ root, env, person = null, signal }) {
  if (!root || isHosted(env) || startupChangesNothing(env)) return {}
  const records = readSyncStatus({ root, env })?.log_conflicts
  if (!Array.isArray(records) || (!person && isCrewWorkspace(root))) return {}
  const own = records.filter(record => ownLog(record, person))
  if (!own.length) return {}
  const result = await readLogBlobs(root, own, signal)
  const read = passageReader(result.stdout)
  const conflicts = []
  for (const { path: file, branch, blobs, passages, known, lost } of own) {
    const main = read(blobs[0], passages?.[0])
    const mine = read(blobs[1], passages?.[1])
    // A restore or another save can settle the conflict before the worker runs again.
    if (result.status === 0 && mine === null) continue
    if (result.status !== 0 || main === null) {
      conflicts.push({ path: file, status: "unknown", reason: `Desk could not recheck a log conflict in ${file}. Run git status in the desk and compare the log with ${branch} before saving it.` })
      continue
    }
    const committed = clashAnswer({
      top: root, relPaths: [file], full: [file], remoteRef: `refs/remotes/${branch}`, branch, preview: scrubPublicGitText,
      clash: { file, target: file, known, lost, main, mine },
    })
    conflicts.push({ path: file, ...commitFailure({ root, paths: [file], committed }) })
  }
  return conflicts.length ? { desk_log_conflicts: conflicts } : {}
}

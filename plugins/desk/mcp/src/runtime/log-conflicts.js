import * as path from "node:path"
import { isCrewWorkspace } from "../desk/crew-roster.js"
import { isLogPlace, placeOnDisk } from "../desk/record-place.js"
import { startupChangesNothing } from "../factory/headless-flag.js"
import { redactCredentialLikeText } from "../util/redact.js"
import { attributeDeskPath } from "./admission-isolation.js"
import { scrubPublicGitText } from "./argv-safe-reason.js"
import { isHosted } from "./hosted.js"
import { compareLog, heldLogEntries, LOG_CHECK_BYTES, missingLogIds } from "./log-entries.js"
import { commandArgument } from "./pr-publication.js"
import { isIgnoredPath, logsMayBePending, readCheckedObject, readLogGit, syncStatusPath } from "./sync-worker.js"

const receiptId = id => typeof id === "string" && /^\d+-[a-f0-9]{16}\.json$/u.test(id)

function validLog(record) {
  const file = record?.path
  if (typeof file !== "string" || /[\\\0\r\n*?[\]:]/u.test(file) || typeof record.gitPath !== "string") return false
  const receipts = [record.ids, record.placeIds ?? [], record.unwrittenIds ?? []]
  if (!receipts.every(ids => Array.isArray(ids) && ids.every(receiptId)) || !receipts.flat().length) return false
  if (record.headerId !== undefined && !receiptId(record.headerId)) return false
  if (record.target !== undefined && (typeof record.target !== "string" || !/^[\w./-]+$/u.test(record.target) || record.target.includes(".."))) return false
  const { desk, task } = attributeDeskPath(file)
  const parts = file.split("/").slice(desk ? 2 : 0)
  if (parts[0] === "_archive") parts.shift()
  if (parts[1] === "_archive") parts.splice(1, 1)
  return task !== null && parts.join("/") === `${task}/log.md` && redactCredentialLikeText(file) === file
}

// Compare both sides against the same base. A diff between sides also includes each writer's independent edits.
function changes(diff) {
  const result = []
  for (const line of diff.split("\n")) {
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+/u.exec(line)
    if (hunk) {
      const start = Number(hunk[1])
      result.push({ start, end: start + Math.max(1, Number(hunk[2] ?? 1)), lines: [] })
    } else if (result.length && line.startsWith("+")) result.at(-1).lines.push(line.slice(1))
  }
  return result
}

async function comparison(root, stages, signal) {
  const [base, ours, theirs] = ["1", "2", "3"].map(stage => stages.find(entry => entry[2] === stage))
  if (!ours || !theirs || stages.some(([mode]) => !/^100(?:644|755)$/u.test(mode))) return ""
  const args = ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "-U0", "--inter-hunk-context=0"]
  const diff = (before, after) => readLogGit(root, [...args, before[1], after[1], "--"], signal)
  const diffs = await Promise.all([diff(base ?? theirs, ours), diff(base ?? ours, theirs)])
  if (diffs.includes(null)) return null
  const [left, right] = diffs.map(changes)
  let at = 0
  for (const a of left) {
    if (base) while (at < right.length && right[at].end <= a.start) at++
    const b = right[at]
    if (!b) break
    if (base && b.start >= a.end) continue
    if (!base) at++
    // Scrub before clipping: a window through the middle of a secret can lose the label that identifies it.
    const [mine, incoming] = [a, b].map(hunk => hunk.lines.map(line => scrubPublicGitText(line, { maxLength: Infinity })).join("\n").trim())
    if (mine === incoming) continue
    let offset = 0
    while (mine[offset] === incoming[offset]) offset++
    const start = Math.max(0, offset - 48)
    const excerpt = text => JSON.stringify((start ? "…" : "") + text.slice(start, start + 400) + (text.length > start + 400 ? "…" : ""))
    return ` Current branch (Git stage 2): ${excerpt(mine)}; incoming change (stage 3): ${excerpt(incoming)}.`
  }
  return ""
}

// The places that Git ignores, that are no longer as Desk wrote them, or that the worker could not write. The worker leaves the whole log until they can go with it, or somebody has committed them.
async function blockedPlaces(root, { file, places, unwrittenIds = [] }, tree, signal) {
  const blocked = []
  for (const place of places.filter(({ made }) => isLogPlace(made.name))) {
    const target = path.join(path.dirname(file), place.made.name)
    const ignored = await isIgnoredPath(root, target, signal)
    if (ignored === null) return null
    const state = placeOnDisk(file, place.made)
    if (!ignored && state !== "changed" && !(state === "missing" && unwrittenIds.includes(place.id))) continue
    const committed = await tree(target)
    if (committed === null) return null
    if (!committed) blocked.push({ ...place, cause: ignored ? "place_ignored" : `place_${state}` })
  }
  return blocked
}

const unavailable = record => ({ ...record, unavailable: true })

// A log record can outlive the conflict, including when the next attempt fails for an unrelated reason.
async function current(root, record, excerpts, signal) {
  signal?.throwIfAborted()
  if (record.unavailable) return record
  const { path: file, target } = record
  // Workers can finish out of order. Their reason is not evidence of what blocks this path now.
  const tree = (ref, at = file) => readLogGit(root, ["ls-tree", "-z", ref, "--", at], signal)
  const main = target && `refs/remotes/origin/${target}`
  const [listed, remote, local] = await Promise.all([
    readLogGit(root, ["ls-files", "-s", "-z", "--", file], signal),
    main && tree(main), tree("HEAD"),
  ])
  if (listed === null || local === null || remote === null) return unavailable(record)
  const stages = listed.split("\0").filter(Boolean).map(line => line.slice(0, line.indexOf("\t")).split(" "))
  const unmerged = stages.some(entry => entry[2] !== "0")
  const indexType = stages.length && !stages[0][0].startsWith("100")
  const remoteType = remote && !remote.startsWith("100")
  const headType = !target && local && !local.startsWith("100")
  const blocked = await blockedPlaces(root, record, at => tree(main || "HEAD", at), signal)
  if (blocked === null) return unavailable(record)
  const waitsOnGit = headType || unmerged || indexType || remoteType || !(local || remote || !listed)
  if (!waitsOnGit && !blocked.length) return null

  // A later index change cannot put a committed entry back in the queue. Other entries on the same path may still wait.
  const blobs = [local, remote].filter(entry => entry?.startsWith("100")).map(entry => entry.split(" ")[2].split("\t")[0])
  const bases = await Promise.all([...new Set(blobs)].map(sha => readLogGit(root, ["cat-file", "blob", sha], signal)))
  if (bases.includes(null)) return unavailable(record)
  if (bases.some(text => Buffer.byteLength(text) * record.entries.length > LOG_CHECK_BYTES)) return { ...unavailable(record), limited: true }
  const compared = compareLog(["", ...bases.map(text => Buffer.from(text).toString("latin1"))], record.disk, record.entries.map(entry => entry.text))
  const { ids, uncertain } = missingLogIds(record, compared)
  const place = blocked.find(({ id }) => record.placeIds?.includes(id) || ids.includes(id) || uncertain.includes(id))
  const byPlace = place ? { ...record, ids, uncertain, cause: place.cause, place: place.made.name } : null
  if (!ids.length && !uncertain.length) return byPlace && { ...byPlace, committed: true }
  record = { ...record, ids, uncertain }
  if (headType) return { ...record, cause: "head_type" }
  if (unmerged) {
    const text = excerpts ? await comparison(root, stages, signal) : ""
    return text === null ? unavailable(record) : { ...record, cause: "unmerged", comparison: text }
  }
  if (indexType) return { ...record, cause: "index_type" }
  if (remoteType) return { ...record, cause: remote.startsWith("120000 ") ? "link" : "remote_type" }
  if (!waitsOnGit) return byPlace
  // A local commit can preserve a staged addition. Only a rename has to wait for its author.
  const [staged, renamed] = await Promise.all([
    readLogGit(root, ["cat-file", "blob", stages[0][1]], signal),
    !target && readLogGit(root, ["diff-index", "--cached", "-z", "--find-renames", "--diff-filter=R", "--name-only", "HEAD"], signal),
  ])
  if (staged === null || renamed === null) return unavailable(record)
  if (!target && !renamed.split("\0").includes(record.gitPath)) return byPlace
  if (Buffer.byteLength(staged) * record.entries.length > LOG_CHECK_BYTES) return { ...unavailable(record), limited: true }
  const text = Buffer.from(staged).toString("latin1")
  const stagedElsewhere = target
    ? compareLog("", text, compared.missing).rest !== ""
    : text.replaceAll("\r\n", "\n") !== compared.missing.join("").replaceAll("\r\n", "\n")
  return stagedElsewhere ? { ...record, cause: "staged" } : byPlace
}

function notice(root, { path: file, cause, place, committed, target, ids, refreshFailed, comparison = "", unavailable, limited }) {
  if (!file) return [{ status: "unknown", reason: "Desk could not read its log status because its sync status file is unreadable or holds a damaged log record. Check access to the Desk state folder and call desk_ready before repeating any write." }]
  if (limited) return [{ path: file, status: "unknown", reason: `Desk could not verify ${file} because comparing it with Git goes over the size limit for one reply. Check the log and its commit history before repeating any write.` }]
  if (unavailable) return [{ path: file, status: "unknown", reason: `Desk could not verify whether ${file} still waits because reading the log or its Git history didn't finish. Check access to the log and its Git folder, then call desk_ready before repeating any write.` }]
  if (refreshFailed) return [{ path: file, status: "unknown", reason: `Desk found a block on ${file} but cannot tell which entry is waiting. Call desk_ready after the worker checks again. Don't append the entry again.` }]
  const remote = typeof target === "string" && /^[\w./-]+$/u.test(target) && redactCredentialLikeText(target) === target
    ? `origin/${target}` : "the default branch"
  const instructions = {
    unmerged: ["Git marked the log as unmerged", ["diff", "--cc", "--no-ext-diff", "--no-textconv"], "Keep both versions and resolve the Git conflict before finishing the merge."],
    staged: ["the new log was staged but had no committed history at this path", ["diff", "--cached", "--no-ext-diff", "--no-textconv"], "Review the staged changes and let their author finish the commit."],
    index_type: ["the staged log is not a regular file", ["ls-files", "--stage"], "Keep the local entry and check with the author before changing the staged file."],
    head_type: ["the committed log is not a regular file", ["ls-tree", "HEAD"], "Keep the local entry and ask the author to commit the log as a regular file before continuing."],
    link: [`${remote} had a symbolic link at this path`, remote.startsWith("origin/") ? ["diff", "--summary", "--no-ext-diff", "--no-textconv", `refs/remotes/${remote}`] : ["status", "--short"], "Keep the local copy and check that the log is a regular file on the default branch before continuing."],
    remote_type: [`${remote} has no regular log file at this path`, ["status", "--short"], "Keep the local copy and check the file type on the default branch before continuing."],
    place_ignored: ["Git ignores the file beside it that says which chat wrote an entry", ["check-ignore", "-v"], "Take that file off the ignore list."],
    place_missing: ["Desk couldn't create the file beside it that says which chat wrote an entry", ["status", "--short"], "Check that Desk can write in the log's folder and that the disk isn't full."],
    place_changed: ["somebody changed the file beside it that says which chat wrote an entry", ["status", "--short"], "Move their copy aside. Desk then writes its own again."],
  }
  const [why, args, action] = instructions[cause]
  const shown = place ? path.posix.join(path.posix.dirname(file), place) : file
  const check = ["git", "-C", root, ...args, "--", shown]
  const summary = committed ? `The entry in ${file} is already committed, but ${shown} is not: ${why}.` : `Desk left ${file} waiting because ${why}.`
  const ownership = ids.length || committed ? "" : " Desk cannot tell which writer owns the waiting entry."
  const next = committed ? `${action} Then start Desk again and it commits that file. Don't save or change the log for this.` : `${action} If you commit the entry locally, publish it with the branch and verify it on the default branch. Otherwise start Desk again to retry the waiting entry. Don't append it again.`
  return [{
    path: file, status: "waiting", reason: `${summary}${comparison}${ownership} Check with git -C ${commandArgument(root)} ${args.join(" ")} -- ${commandArgument(shown)}. ${next}`,
    route_around: {
      held: true, summary, steps: [{ step: "Inspect the log without changing it.", argv: check }, { step: next }],
      committed_locally_when: { argv: ["git", "-C", root, "log", "-1", "-p", "--no-ext-diff", "--no-textconv", "--", committed ? shown : file], expect: `the local commit includes ${committed ? "that file" : "the entry"}; verify publication separately on the default branch` },
    },
  }]
}

async function active(root, env, include, excerpts, signal) {
  const read = readCheckedObject(syncStatusPath({ root, env }))
  const records = read.value?.log_conflicts
  if (read.state === "unreadable" || (records !== undefined && !Array.isArray(records))) return [unavailable({})]
  if (!records?.length) return []
  const valid = records.filter(validLog)
  const unknown = valid.length === records.length ? [] : [unavailable({})]
  const scoped = valid.filter(include).map(({ path, gitPath, ids, placeIds, unwrittenIds, target, headerId, copies, version, queueVersion, refreshFailed }) =>
    ({ path, gitPath, ids, placeIds, unwrittenIds, target, headerId, copies, version, queueVersion, refreshFailed }))
  if (!scoped.length) return unknown
  try {
    const held = await heldLogEntries(root, scoped, signal)
    const checked = await Promise.all(held.map(record => current(root, record, excerpts, signal).catch(() => unavailable(record))))
    return checked.filter(Boolean).concat(unknown)
  } catch {
    return scoped.map(unavailable).concat(unknown)
  }
}

/** A sibling's files stay in that desk. Only the session that queued this particular entry gets a pointer back. */
export async function logConflictFields({ root, env, person = null, siblingLogs, excerpts = false, signal }) {
  if (!root || isHosted(env) || startupChangesNothing(env)) return {}
  let solo
  const own = await active(root, env, record => attributeDeskPath(record.path).desk === person && (person || (solo ??= !isCrewWorkspace(root))), excerpts, signal)
  const conflicts = own.flatMap(record => notice(root, record))
  for (const [sibling, { name, ids }] of siblingLogs ?? []) {
    if (signal?.aborted) break
    const ours = await active(sibling, env, record => record.ids.some(id => ids.has(id)), false, signal)
    const ownRecords = ours.filter(record => record.ids?.some(id => ids.has(id)))
    const uncertain = ours.some(record => record.uncertain?.some(id => ids.has(id)))
    if (ownRecords.length || uncertain) {
      const waiting = ownRecords.some(record => !record.unavailable)
      const desk = redactCredentialLikeText(name)
      conflicts.push({ status: waiting ? "waiting" : "unknown", reason: waiting
        ? `A log entry you queued in ${desk} is still waiting. Open that desk and call desk_status to see why.`
        : `Desk cannot tell whether your entry in ${desk} still waits. Open that desk and call desk_ready before repeating any write.` })
    } else if (ours.some(record => !record.path)) conflicts.push(...notice(root, unavailable({})))
    else if (!logsMayBePending({ root: sibling, env })) siblingLogs.delete(sibling)
  }
  return conflicts.length ? { desk_log_conflicts: conflicts } : {}
}

import { isCrewWorkspace } from "../desk/crew-roster.js"
import { startupChangesNothing } from "../factory/headless-flag.js"
import { redactCredentialLikeText } from "../util/redact.js"
import { attributeDeskPath } from "./admission-isolation.js"
import { scrubPublicGitText } from "./argv-safe-reason.js"
import { isHosted } from "./hosted.js"
import { compareLog, heldLogEntries } from "./log-entries.js"
import { commandArgument } from "./pr-publication.js"
import { logsMayBePending, readLogGit, readSyncStatus } from "./sync-worker.js"

function validLog(record) {
  const file = record?.path
  if (typeof file !== "string" || /[\\\0\r\n*?[\]:]/u.test(file) || typeof record.gitPath !== "string" || !Array.isArray(record.ids)) return false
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
  for (const a of left) {
    const b = right.find(item => (!base || (a.start < item.end && item.start < a.end)) && item.lines.join("\n") !== a.lines.join("\n"))
    if (!b) continue
    const excerpt = hunk => JSON.stringify(hunk.lines.map(line => scrubPublicGitText(line)).join("\n").trim().slice(0, 400))
    return ` Current branch (Git stage 2): ${excerpt(a)}; incoming change (stage 3): ${excerpt(b)}.`
  }
  return ""
}

const unavailable = record => ({ ...record, unavailable: true })

// A log record can outlive the conflict, including when the next attempt fails for an unrelated reason.
async function current(root, record, excerpts, signal) {
  if (record.unavailable) return record
  const { path: file, cause, target } = record
  if (cause === "link" || cause === "remote_type") {
    if (typeof target !== "string" || !/^[\w./-]+$/u.test(target) || target.includes("..")) return null
    const tree = ref => readLogGit(root, ["ls-tree", "-z", ref, "--", file], signal)
    const [remote, local] = await Promise.all([tree(`refs/remotes/origin/${target}`), tree("HEAD")])
    if (remote === null || local === null) return unavailable(record)
    if (!remote || remote.startsWith("100")) return null
    const result = { ...record, cause: remote.startsWith("120000 ") ? "link" : "remote_type" }
    if (!local.startsWith("100")) return result
    const head = await readLogGit(root, ["cat-file", "blob", local.split(" ")[2].split("\t")[0]], signal)
    if (head === null) return unavailable(record)
    const { missing } = compareLog(Buffer.from(head).toString("latin1"), record.disk, record.entries.map(entry => entry.text))
    const ids = record.entries.filter(entry => missing.includes(entry.text)).map(entry => entry.id)
    return ids.length ? { ...result, ids } : null
  }
  const listed = await readLogGit(root, ["ls-files", "-s", "-z", "--", file], signal)
  if (listed === null) return unavailable(record)
  if (!listed) return null
  const stages = listed.split("\0").filter(Boolean).map(line => line.slice(0, line.indexOf("\t")).split(" "))
  if (stages.some(entry => entry[2] !== "0")) {
    const text = excerpts ? await comparison(root, stages, signal) : ""
    return text === null ? unavailable(record) : { ...record, cause: "unmerged", comparison: text }
  }
  if (!stages[0][0].startsWith("100")) return { ...record, cause: "index_type" }
  if (cause === "unmerged") return null
  const added = await readLogGit(root, ["diff", "--cached", "--no-renames", "--name-only", "--diff-filter=A", "-z", "--", file], signal)
  if (added === null) return unavailable(record)
  return added ? { ...record, cause: "staged" } : null
}

function notice(root, { path: file, cause, target, comparison = "", unavailable }) {
  if (unavailable) return [{ path: file, status: "unknown", reason: `Desk could not verify whether ${file} still waits. Check access to the log and its Git folder, then call desk_ready before repeating any write.` }]
  const remote = typeof target === "string" && /^[\w./-]+$/u.test(target) && redactCredentialLikeText(target) === target
    ? `origin/${target}` : "the default branch"
  const instructions = {
    unmerged: ["Git marked the log as unmerged", ["diff", "--cc", "--no-ext-diff", "--no-textconv"], "Keep both versions and resolve the Git conflict before finishing the merge."],
    staged: ["the new log was staged but had no committed history at this path", ["diff", "--cached", "--no-ext-diff", "--no-textconv"], "Review the staged changes and let their author finish the commit."],
    index_type: ["the staged log is not a regular file", ["ls-files", "--stage"], "Keep the local entry and check with the author before changing the staged file."],
    link: [`${remote} had a symbolic link at this path`, remote.startsWith("origin/") ? ["diff", "--summary", "--no-ext-diff", "--no-textconv", `refs/remotes/${remote}`] : ["status", "--short"], "Keep the local copy and check that the log is a regular file on the default branch before continuing."],
    remote_type: [`${remote} has no regular log file at this path`, ["status", "--short"], "Keep the local copy and check the file type on the default branch before continuing."],
  }
  if (!Object.hasOwn(instructions, cause)) return []
  const [why, args, action] = instructions[cause]
  const check = ["git", "-C", root, ...args, "--", file]
  const summary = `Desk left ${file} waiting because ${why}.`
  const next = `${action} If you commit the entry locally, publish it with the branch and verify it on the default branch. Otherwise start Desk again to retry the waiting entry. Don't append it again.`
  return [{
    path: file, status: "waiting", reason: `${summary}${comparison} Check with git -C ${commandArgument(root)} ${args.join(" ")} -- ${commandArgument(file)}. ${next}`,
    route_around: {
      held: true, summary, steps: [{ step: "Inspect the log without changing it.", argv: check }, { step: next }],
      committed_locally_when: { argv: ["git", "-C", root, "log", "-1", "-p", "--no-ext-diff", "--no-textconv", "--", file], expect: "the local commit includes the entry; verify publication separately on the default branch" },
    },
  }]
}

async function active(root, env, include, excerpts, signal) {
  const records = readSyncStatus({ root, env })?.log_conflicts
  if (!Array.isArray(records)) return []
  const scoped = records.filter(record => validLog(record) && include(record))
  if (!scoped.length) return []
  try {
    const held = heldLogEntries(root, scoped)
    return (await Promise.all(held.map(record => current(root, record, excerpts, signal).catch(() => unavailable(record))))).filter(Boolean)
  } catch {
    return scoped.map(unavailable)
  }
}

/** A sibling's files stay in that desk. Only the session that queued this particular entry gets a pointer back. */
export async function logConflictFields({ root, env, person = null, siblingLogs, excerpts = false, signal }) {
  if (!root || isHosted(env) || startupChangesNothing(env)) return {}
  const own = await active(root, env, record => attributeDeskPath(record.path).desk === person && (person || !isCrewWorkspace(root)), excerpts, signal)
  const conflicts = own.flatMap(record => notice(root, record))
  for (const [sibling, { name, ids }] of siblingLogs ?? []) {
    if (signal?.aborted) break
    const ours = await active(sibling, env, record => record.ids.some(id => ids.has(id)), false, signal)
    const ownRecords = ours.filter(record => record.ids.some(id => ids.has(id)))
    if (ownRecords.length) {
      const waiting = ownRecords.some(record => !record.unavailable)
      const desk = redactCredentialLikeText(name)
      conflicts.push({ status: waiting ? "waiting" : "unknown", reason: waiting
        ? `A log entry you queued in ${desk} is still waiting. Open that desk and call desk_status to see why.`
        : `Desk could not check the entry you queued in ${desk}. Open that desk and call desk_ready before repeating any write.` })
    } else if (!logsMayBePending({ root: sibling, env })) siblingLogs.delete(sibling)
  }
  return conflicts.length ? { desk_log_conflicts: conflicts } : {}
}

import { isCrewWorkspace } from "../desk/crew-roster.js"
import { startupChangesNothing } from "../factory/headless-flag.js"
import { redactCredentialLikeText } from "../util/redact.js"
import { attributeDeskPath } from "./admission-isolation.js"
import { isHosted } from "./hosted.js"
import { heldLogEntries } from "./log-entries.js"
import { commandArgument } from "./pr-publication.js"
import { logsMayBePending, readSyncStatus } from "./sync-worker.js"

function visible(record, person) {
  const file = record?.path
  if (typeof file !== "string" || /[\\\0\r\n*?[\]:]/u.test(file) || typeof record.gitPath !== "string" || !Array.isArray(record.ids)) return false
  const { desk, task } = attributeDeskPath(file)
  return task !== null && desk === person && file === `${desk ? `desks/${desk}/` : ""}${task}/log.md` &&
    redactCredentialLikeText(file) === file
}

function notice(root, { path: file, cause, target }) {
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
  const next = `${action} Start Desk again to retry the waiting entry. Don't append it again.`
  return [{
    path: file, status: "waiting", reason: `${summary} Check with git -C ${commandArgument(root)} ${args.join(" ")} -- ${commandArgument(file)}. ${next}`,
    route_around: {
      held: true, summary, steps: [{ step: "Inspect the log without changing it.", argv: check }, { step: next }],
      committed_locally_when: { argv: ["git", "-C", root, "log", "-1", "-p", "--", file], expect: "the local commit includes the entry; verify publication separately on the default branch" },
    },
  }]
}

function active(root, env, include) {
  const records = readSyncStatus({ root, env })?.log_conflicts
  if (!Array.isArray(records)) return []
  const scoped = records.filter(include)
  if (!scoped.length) return []
  try {
    return heldLogEntries(root, scoped)
  } catch {
    process.stderr.write("Desk could not check the waiting log records. Check whether the desk and its Git folder are readable.\n")
    return []
  }
}

/** A sibling's files stay in that desk. Only the session that queued this particular entry gets a pointer back. */
export function logConflictFields({ root, env, person = null, siblingLogs }) {
  if (!root || isHosted(env) || startupChangesNothing(env)) return {}
  const own = active(root, env, record => visible(record, person))
  const conflicts = own.length && !person && isCrewWorkspace(root) ? [] : own.flatMap(record => notice(root, record))
  for (const [sibling, { name, ids }] of siblingLogs ?? []) {
    const ours = active(sibling, env, record => Array.isArray(record?.ids) && record.ids.some(id => ids.has(id)))
    if (ours.some(record => record.ids.some(id => ids.has(id)))) {
      conflicts.push({ status: "waiting", reason: `A log entry you queued in ${redactCredentialLikeText(name)} is still waiting. Open that desk and call desk_status to see why.` })
    } else if (!logsMayBePending({ root: sibling, env })) siblingLogs.delete(sibling)
  }
  return conflicts.length ? { desk_log_conflicts: conflicts } : {}
}

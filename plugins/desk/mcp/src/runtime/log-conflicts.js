import { isCrewWorkspace } from "../desk/crew-roster.js"
import { startupChangesNothing } from "../factory/headless-flag.js"
import { redactCredentialLikeText } from "../util/redact.js"
import { attributeDeskPath } from "./admission-isolation.js"
import { scrubPublicGitText } from "./argv-safe-reason.js"
import { isHosted } from "./hosted.js"
import { heldLogEntries } from "./log-entries.js"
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

// Read only the two regular blobs Git marked as conflicting. Neither the working draft nor the log entry is part of the comparison.
async function comparison(root, stages, signal) {
  const sides = ["2", "3"].map(stage => stages.find(entry => entry[2] === stage))
  if (sides.some(entry => !entry || !/^100(?:644|755)$/u.test(entry[0]))) return ""
  const diff = await readLogGit(root, ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "-U0", sides[0][1], sides[1][1], "--"], signal)
  if (diff === null) return ""
  const lines = diff.split(/^@@ .*@@.*$/mu).slice(1).join("\n").split("\n")
  const excerpt = sign => lines.filter(line => line.startsWith(sign)).map(line => scrubPublicGitText(line.slice(1))).join("\n").trim().slice(0, 400)
  const [ours, theirs] = ["-", "+"].map(excerpt)
  return ours || theirs ? ` Current branch (Git stage 2): ${JSON.stringify(ours)}; incoming change (stage 3): ${JSON.stringify(theirs)}.` : ""
}

// A log record can outlive the conflict, including when the next attempt fails for an unrelated reason.
async function current(root, record, excerpts, signal) {
  const { path: file, cause, target } = record
  if (cause === "staged") {
    const added = await readLogGit(root, ["diff", "--cached", "--no-renames", "--name-only", "--diff-filter=A", "-z", "--", file], signal)
    return added ? record : null
  }
  if (cause === "link" || cause === "remote_type") {
    if (typeof target !== "string" || !/^[\w./-]+$/u.test(target) || target.includes("..")) return null
    const remote = await readLogGit(root, ["ls-tree", "-z", `refs/remotes/origin/${target}`, "--", file], signal)
    return remote && (cause === "link" ? remote.startsWith("120000 ") : !remote.startsWith("100")) ? record : null
  }
  const listed = await readLogGit(root, ["ls-files", "-s", "-z", "--", file], signal)
  if (!listed) return null
  const stages = listed.split("\0").filter(Boolean).map(line => line.slice(0, line.indexOf("\t")).split(" "))
  if (cause === "index_type") return stages.some(([mode]) => !mode.startsWith("100")) ? record : null
  if (cause !== "unmerged" || !stages.some(entry => entry[2] !== "0")) return null
  return { ...record, comparison: excerpts ? await comparison(root, stages, signal) : "" }
}

function notice(root, { path: file, cause, target, comparison = "" }) {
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
    return (await Promise.all(held.map(record => current(root, record, excerpts, signal)))).filter(Boolean)
  } catch {
    process.stderr.write("Desk could not check the waiting log records. Check whether the desk and its Git folder are readable.\n")
    return []
  }
}

/** A sibling's files stay in that desk. Only the session that queued this particular entry gets a pointer back. */
export async function logConflictFields({ root, env, person = null, siblingLogs, excerpts = false, signal }) {
  if (!root || isHosted(env) || startupChangesNothing(env)) return {}
  const own = await active(root, env, record => attributeDeskPath(record.path).desk === person && (person || !isCrewWorkspace(root)), excerpts, signal)
  const conflicts = own.flatMap(record => notice(root, record))
  for (const [sibling, { name, ids }] of siblingLogs ?? []) {
    const ours = await active(sibling, env, record => record.ids.some(id => ids.has(id)), false, signal)
    if (ours.some(record => record.ids.some(id => ids.has(id)))) {
      conflicts.push({ status: "waiting", reason: `A log entry you queued in ${redactCredentialLikeText(name)} is still waiting. Open that desk and call desk_status to see why.` })
    } else if (!logsMayBePending({ root: sibling, env })) siblingLogs.delete(sibling)
  }
  return conflicts.length ? { desk_log_conflicts: conflicts } : {}
}

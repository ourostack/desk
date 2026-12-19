import { TERMINAL_STATES } from "../desk/lifecycle.js"
import { redactCredentialLikeText } from "../util/redact.js"

export const UNREADABLE_CARD = {
  code: "task_archive_unreadable_card",
  message: "Check that Git can read the committed task.md and repair any invalid YAML. Desk needs the committed reader list before archiving.",
}

export function validLiveReaders(readers) {
  return readers === undefined || (Array.isArray(readers) &&
    readers.every(name => typeof name === "string" && name.trim() !== "" && !/[\r\n]/u.test(name)))
}

export function archiveBlock(readers) {
  if (!validLiveReaders(readers)) return {
    code: "task_archive_invalid_live_readers",
    message: "Use task_update to fix `frontmatter.live_readers`: expected a list of nonempty, single-line reader names. Leave the folder in place until you verify its readers.",
  }
  if (!readers?.length) return null
  const names = readers.map(name => redactCredentialLikeText(name.trim())).join(", ")
  return {
    code: "task_archive_live_readers",
    message: `Keep this folder in place. Live readers: ${names}. Redirect or retire every reader and verify the old path is unused before calling task_update with \`frontmatter: {live_readers: []}\`.`,
  }
}

export function assertArchiveAllowed(data) {
  const block = archiveBlock(data?.live_readers)
  if (block) throw Object.assign(new Error(`task_archive: ${block.message}`), { code: block.code })
}

export function archiveDueAnswer({ track, slug, data, archived = false, committedBlock }) {
  if (archived || !TERMINAL_STATES.includes(data.status)) return {}
  const block = archiveBlock(data.live_readers) ?? committedBlock()
  if (block) return { archive_blocked: block.message }
  return {
    archive_due: { track, slug },
    archive_next_action: "If you are the owning main agent, call task_archive with archive_due before final delivery and inspect its actual result. This advice does not archive the task or grant ownership. Preserve the existing unsigned signoff packet; archive_pending or failure remains unresolved, not completed archival.",
  }
}

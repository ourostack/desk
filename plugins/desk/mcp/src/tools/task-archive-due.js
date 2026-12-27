import { TERMINAL_STATES } from "../desk/lifecycle.js"
import { redactCredentialLikeText } from "../util/redact.js"

// Stands in for the names when a card, or its `live_readers`, can't be read.
const UNREADABLE_LIST = "a reader list Desk can't read"
const READERS_TRAILER = "Desk-Archive-Readers: "

export const UNREADABLE_CARD = {
  code: "task_archive_unreadable_card",
  message: "Check that Git can read the committed task.md and repair any invalid YAML. Desk needs the committed reader list before archiving.",
}

export function validLiveReaders(readers) {
  return readers === undefined || (Array.isArray(readers) &&
    readers.every(name => typeof name === "string" && name.trim() !== "" && !/[\r\n]/u.test(name)))
}

// The names a card lists in `live_readers`, as they may be shown. `null` stands for a card that can't be read.
export function archiveReaders(data) {
  if (data === null || !validLiveReaders(data.live_readers)) return [UNREADABLE_LIST]
  return (data.live_readers ?? []).map((name) => redactCredentialLikeText(name.trim()))
}

// An archive's commit says which readers its caller was told about. Delivery later holds back an archive only for a reader that isn't here.
export const archiveMessage = (message, readers) => readers.length === 0 ? message : `${message}\n\n${READERS_TRAILER}${JSON.stringify(readers)}`

export function readersTold(message) {
  const line = message.split("\n").findLast((text) => text.startsWith(READERS_TRAILER))
  try {
    return line === undefined ? [] : JSON.parse(line.slice(READERS_TRAILER.length))
  } catch {
    return []
  }
}

function listed(readers) {
  const names = readers.filter((name) => name !== UNREADABLE_LIST)
  return names.length === 0 ? "Desk couldn't read the card's list of tools that read it" : `Its card says these read it: ${names.join(", ")}`
}

// What the answer to an archive says about the tools that will miss what moved.
export function archivedReadersAnswer(readers, { track, slug, from, to, file = false, pending = false }) {
  if (readers.length === 0) return {}
  const save = { paths: [from, to] }
  save.message = `Move ${from} back`
  const back = file
    ? `move ${to} back to ${from}, then call desk_save ${JSON.stringify(save)}`
    : `call task_update ${JSON.stringify({ track, slug, unarchive: true })}`
  return { live_readers_note: `Restore ${file ? "this file" : "this folder"} if a tool still needs it in its old place. ${listed([...new Set(readers)])}. Any that still look in ${from} will miss it. To bring it back, ${pending ? "finish the archive, then " : ""}${back}.` }
}

export function archiveDueAnswer({ track, slug, data, archived = false, committedReaders }) {
  if (archived || !TERMINAL_STATES.includes(data.status)) return {}
  const own = archiveReaders(data)
  const readers = own.length > 0 ? own : committedReaders()
  if (readers.length > 0) return { live_readers_note: `Keep this folder where it is while a tool still reads it. ${listed(readers)}. Once none does, call task_update ${JSON.stringify({ track, slug, frontmatter: { live_readers: [] } })}, then task_archive.` }
  return {
    archive_due: { track, slug },
    archive_next_action: "If you are the owning main agent, call task_archive with archive_due before final delivery and inspect its actual result. This advice does not archive the task or grant ownership. Preserve the existing unsigned signoff packet; archive_pending or failure remains unresolved, not completed archival.",
  }
}

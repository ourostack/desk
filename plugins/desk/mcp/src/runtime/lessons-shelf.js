// lesson_add appends personal lessons to LESSONS.md beside the person's AGENTS.md and replaces existing topics in place.
// Session start lists the newest additions first and counts the rest. task_focus and task_create with focus return the
// lessons that fit, closest to the task first. desk_search can find the others.

import { readFileSync } from "node:fs"
import * as path from "node:path"
import { lessonEntries, withLesson, withoutLesson } from "./lesson-section.js"

export const SHELF_FILE = "LESSONS.md"
/** How many bytes of shelved lessons a focus answer carries. */
const SHELF_FOCUS_BYTES = 8 * 1024
/** Characters for the topic list, including the count of omitted topics. */
const SHELF_INDEX_CHARS = 1500
// A shelf is one line per lesson; a file past this is read only this far.
const SHELF_READ_BYTES = 1024 * 1024

export const SHELF_GUIDE = "Session start lists the newest topics first and counts the rest. task_focus returns the lessons that fit, closest to your task first."

export const SHELF_HEADER = [
  "# Shelved lessons",
  "",
  `\`lesson_add\` keeps personal lessons here so AGENTS.md stays small. ${SHELF_GUIDE} Recording a lesson again under its topic replaces it in place.`,
  "",
].join("\n")

const oldestFirst = (a, b) => a.date.localeCompare(b.date) || a.order - b.order

/**
 * `shelve({ agents, shelf, line, topic }) -> { agents, shelf, replaced }`: AGENTS.md and LESSONS.md texts with the lesson
 * `line` for `topic` recorded on the shelf. A lesson never goes into AGENTS.md, which has a separate size limit at
 * session start. A line already under `topic` in AGENTS.md (an older Desk wrote there)
 * leaves it, so the newest word on the topic is the only one loaded.
 */
export function shelve({ agents, shelf, line, topic }) {
  const old = lessonEntries(agents).find((entry) => entry.topic === topic)
  const base = shelf.trim() === "" ? SHELF_HEADER : shelf
  const recorded = withLesson(base, line, topic)
  return { agents: old === undefined ? agents : withoutLesson(agents, old.line), shelf: recorded.text, replaced: recorded.replaced || old !== undefined }
}

/** The shelf in `dir` as `{ path, entries }` (entries as `lessonEntries` gives them), or null when it holds no lesson. */
export function readShelf(dir) {
  const file = path.join(dir, SHELF_FILE)
  let text
  try {
    text = readFileSync(file).subarray(0, SHELF_READ_BYTES).toString("utf8")
  } catch {
    return null
  }
  const entries = lessonEntries(text)
  return entries.length === 0 ? null : { path: file, entries }
}

/** The boot result keeps all the topics read, in file order. Only the printed list is shortened. */
export function shelfIndex(dir) {
  const shelf = readShelf(dir)
  return shelf === null ? null : { path: shelf.path, count: shelf.entries.length, topics: shelf.entries.map((entry) => entry.topic) }
}

/** Read from the end where lesson_add appends new topics, without reordering the shelf or the boot JSON. */
export function topicList(topics, max = SHELF_INDEX_CHARS) {
  let list = ""
  let fitting = ""
  for (let i = topics.length - 1; i >= 0; i--) {
    list = list ? `${list}; ${topics[i]}` : topics[i]
    if (list.length > max) break
    // A final short topic can take less space than "and 1 more".
    const more = i === 0 ? "" : `; and ${i} more`
    if (list.length + more.length <= max) fitting = list + more
  }
  if (fitting || topics.length === 0) return fitting
  // Even the newest topic needs shortening. Don't split a surrogate pair.
  const more = topics.length === 1 ? "" : `; and ${topics.length - 1} more`
  const room = max - more.length - 1
  if (room < 0) return max > 0 ? "…" : ""
  return `${topics.at(-1).slice(0, room).replace(/[\uD800-\uDBFF]$/u, "")}…${more}`
}

const STOP = new Set(["about", "after", "agent", "before", "desk", "every", "from", "have", "into", "lesson", "lessons", "never", "only", "that", "their", "them", "then", "they", "this", "what", "when", "where", "which", "with", "work", "your"])
const words = (text) => new Set((String(text).toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? []).filter((word) => !STOP.has(word)))

/**
 * `shelfForTask(entries, task, cap) -> { shown, not_shown }`: the shelved lesson lines to hand a session focusing `task`
 * (any text about it: track, slug, title, next step), within `cap` bytes. Lessons sharing more words with the task come
 * first, then the newest; a lesson that does not fit is skipped for a shorter one, and `not_shown` counts the rest.
 */
export function shelfForTask(entries, task, cap = SHELF_FOCUS_BYTES) {
  const wanted = words(task)
  const score = (entry) => {
    let shared = 0
    for (const word of words(entry.line)) if (wanted.has(word)) shared += 1
    return shared
  }
  const ranked = entries.map((entry) => ({ entry, score: score(entry) })).sort((a, b) => b.score - a.score || oldestFirst(b.entry, a.entry))
  const shown = []
  let used = 0
  for (const { entry } of ranked) {
    const size = Buffer.byteLength(entry.line, "utf8") + 1
    if (used + size > cap) continue
    shown.push(entry.line)
    used += size
  }
  return { shown, not_shown: entries.length - shown.length }
}

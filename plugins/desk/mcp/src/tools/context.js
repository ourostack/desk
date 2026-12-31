// desk_context — token-budgeted task context bundler (adapted from GitKB's `git-kb context --token-budget`).
//
// Assembles a deterministic, bounded packet for one task: task.md, parent track.md scope, tail of
// log.md, matching shelved lessons from LESSONS.md, and artifact/evidence paths — plus the card's
// current file revision (`hash`, `mtime_ms`) so the agent can pass `expected_hash` / `expected_mtime`
// to `task_update`. Reuses findCard, readMarkdown, readShelf/shelfForTask, and fileRevision.

import { promises as fs } from "node:fs"
import * as path from "node:path"
import { beforeHandover, findCard } from "./task-focus.js"
import { readMarkdown } from "../util/fm.js"
import { fileRevision } from "../util/revision.js"
import { deskRelativePath, resolveWriteTarget, validateWriteSegment } from "../util/paths.js"
import { leftOutFiles } from "../util/left-out-files.js"
import { redactCredentialLikeText } from "../util/redact.js"
import { SHELF_FILE, readShelf, shelfForTask } from "../runtime/lessons-shelf.js"
import { nextStepOf } from "../desk/active-tasks.js"
import { cardLinkDetails } from "./settled-links.js"
import { readSteps, SETTLED } from "../desk/steps.js"
import { withoutFences } from "../desk/card-text.js"
import { readableFile } from "../indexer/discover.js"

export const DESK_CONTEXT_FIELDS = ["track", "slug", "token_budget"]

const DEFAULT_TOKEN_BUDGET = 4000
const MIN_TOKEN_BUDGET = 200
// The reminders and a short overlap notice are never cut and need more than 200 tokens, so a smaller ask gets this much. The reply's `budget` states it.
const SMALLEST_REPLY_TOKENS = 240
const MAX_TOKEN_BUDGET = 32000
const CHARS_PER_TOKEN = 4
const MAX_ARTIFACT_FILES = 40
const SHORT_OVERLAP = "Possible overlap. Check this task and coordinate before editing."

const LOG_ENTRY_HEADING = /^## (\d{4}-\d\d-\d\d(?: \d\d:\d\d)?)\s*$/u
const LOG_ENTRY_BULLET = /^[-*+][ \t]+(\d{4}-\d\d-\d\d(?: \d\d:\d\d)?):(?:[ \t]+|$)/u
// Include quoted replies regardless of wording. These are reading aids, never permission.
const LOG_PASSAGE = /(?:^|:|\b(?:said|wrote|replied),?)[ \t]*["'“‘]|\b(?:go from|go[- ]ahead|no[- ]go|gave (?:the |their )?go|approv(?:al|ed|e)|permission|supersed(?:e|ed)|revok(?:e|ed)|withdraw(?:al|n)?|withdrew|rescinded|on hold|do not proceed|stop work|scope change|cancel)\b/imu

function validateFolderSegment(field, value) {
  if (typeof value !== "string" || value.trim() === "") {
    throw Object.assign(new Error(`desk_context: Pass \`${field}\` as a non-empty folder name: \`${field}\` is required.`), { code: "desk_context_invalid_segment" })
  }
  try {
    validateWriteSegment(value)
  } catch {
    throw Object.assign(new Error(`desk_context: Pass \`${field}\` as a valid folder name: ${JSON.stringify(value)} is not a valid folder name.`), { code: "desk_context_invalid_segment" })
  }
  return value
}

function validateBudget(raw) {
  if (raw === undefined) return DEFAULT_TOKEN_BUDGET
  if (!Number.isInteger(raw) || raw < MIN_TOKEN_BUDGET || raw > MAX_TOKEN_BUDGET) {
    throw Object.assign(new Error(`desk_context: Pass \`token_budget\` as an integer between ${MIN_TOKEN_BUDGET} and ${MAX_TOKEN_BUDGET}: got ${JSON.stringify(raw)}.`), { code: "desk_context_invalid_budget" })
  }
  return Math.max(raw, SMALLEST_REPLY_TOKENS)
}

function truncateText(text, maxChars) {
  if (text.length <= maxChars) return { text, truncated: false }
  const marker = "\n... [truncated to fit token budget]"
  if (maxChars <= marker.length + 16) return { text: text.slice(0, maxChars), truncated: true }
  return { text: `${text.slice(0, maxChars - marker.length).trimEnd()}${marker}`, truncated: true }
}

function parseLogEntries(raw) {
  const lines = raw.split(/\r?\n/u)
  const starts = []
  const prose = withoutFences(raw).split("\n")
  let inHeadedEntry = false
  for (let i = 0; i < prose.length; i += 1) {
    // A dated bullet inside a Desk entry may be a condition on that entry's decision.
    const heading = LOG_ENTRY_HEADING.exec(prose[i])
    if (heading) inHeadedEntry = true
    const match = heading ?? (inHeadedEntry ? null : LOG_ENTRY_BULLET.exec(prose[i]))
    if (match) starts.push({ index: i, stamp: match[1], prefix: match[0].length })
  }
  // A legacy log may give the date only in the words themselves.
  if (LOG_PASSAGE.test(prose.slice(0, starts[0]?.index).join("\n"))) starts.unshift({ index: 0, stamp: null, prefix: 0 })
  return starts.map((entry, idx) => {
    const end = idx + 1 < starts.length ? starts[idx + 1].index : lines.length
    const text = lines.slice(entry.index, end).join("\n").slice(entry.prefix).trimStart()
      .replace(/^<!-- desk-log-id: [0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12} -->\n\n/u, "").trim()
    const body = redactCredentialLikeText(text)
    return { stamp: entry.stamp, text: body }
  })
}

function unfinishedSteps(content) {
  const { rows, lines, fenced } = readSteps(content)
  if (rows) return rows.filter(row => !SETTLED.includes(row.state)).map(row => row.id)
  const items = lines.flatMap((line, i) => {
    const item = !fenced[i] && /^\s*[-*+] \[ \]\s+(.+)$/u.exec(line)
    return item ? [item[1]] : []
  })
  return items.length ? items : null
}

const LOG_REVIEW_NOTE = "Excerpts, not permission. Check task.frontmatter for pause_reason or pause_at_cancellation and use desk_search with read_full for the dated words, scope and later entries. The owner's changes or withdrawals override an earlier yes; guesses and archive status don't."
const CARD_REVIEW_NOTE = "Excerpts from the part of the card left out below, not permission. Use desk_search with this card's path for the dated words, scope and later changes."

// A `note` puts the owner's words on the card, below a plan that can be too long to return.
function cutPassages(body, shown) {
  if (!shown.truncated) return []
  // Bullets and paragraphs, each with its own continuation lines. Fenced text is an example, not a decision.
  return withoutFences(body).split(/\n(?=[-*+] |#|\s*\n)/u).map(part => ({ text: part.trim() })).filter(({ text }) => !shown.text.includes(text))
}

function decisionReview(entries, maxChars, note = LOG_REVIEW_NOTE) {
  const matches = entries.filter(entry => LOG_PASSAGE.test(withoutFences(entry.text)))
  if (!matches.length) return null
  const review = {
    note,
    entries: [],
    truncated: false,
  }
  let remaining = maxChars - JSON.stringify(review).length
  if (remaining < 0) return null
  // Keep the newest passages whole: cutting off a condition can reverse the meaning.
  for (let i = matches.length - 1; i >= 0; i--) {
    const size = JSON.stringify(matches[i]).length + 1
    if (size > remaining) {
      review.truncated = true
      break
    }
    remaining -= size
    review.entries.unshift(matches[i])
  }
  return review
}

async function listArtifactFiles(taskDir, deskRoot) {
  const found = []
  async function walk(dir) {
    const entries = (await fs.readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (found.length >= MAX_ARTIFACT_FILES) return
      if (entry.name.startsWith(".")) continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        await walk(full)
      } else if (entry.isFile()) {
        if (dir === taskDir && (entry.name === "task.md" || entry.name === "log.md")) continue
        found.push(deskRelativePath(deskRoot, full))
      }
    }
  }
  await walk(taskDir)
  const leftOut = (await leftOutFiles(taskDir)).filter((name) => !name.split("/").some((part) => part.startsWith(".")))
  return [...found, ...leftOut.map((name) => deskRelativePath(deskRoot, path.join(taskDir, name)))].slice(0, MAX_ARTIFACT_FILES)
}

async function readTrackContext(deskRoot, person, track, trackArchived, maxChars) {
  const segments = trackArchived ? ["_archive", track, "track.md"] : [track, "track.md"]
  try {
    const trackFile = await resolveWriteTarget({ deskRoot, person, segments, createPersonRoot: false })
    const parsed = await readMarkdown(trackFile)
    const scope = typeof parsed.data.scope === "string" ? redactCredentialLikeText(parsed.data.scope) : null
    const title = typeof parsed.data.title === "string" ? redactCredentialLikeText(parsed.data.title) : null
    const status = typeof parsed.data.status === "string" ? parsed.data.status : null
    const excerptLimit = Math.max(0, maxChars - ((scope?.length ?? 0) + (title?.length ?? 0) + 40))
    const rawBody = redactCredentialLikeText(parsed.content.trim())
    const excerpt = excerptLimit > 0 && rawBody.length > 0 ? truncateText(rawBody, excerptLimit) : { text: "", truncated: rawBody.length > 0 }
    return {
      path: deskRelativePath(deskRoot, trackFile),
      title,
      scope,
      status,
      ...(excerpt.text ? { excerpt: excerpt.text } : {}),
      truncated: excerpt.truncated,
    }
  } catch {
    return null
  }
}

async function readLog(deskRoot, person, taskDir) {
  const rel = deskRelativePath(deskRoot, path.join(taskDir, "log.md"))
  let raw
  try {
    const logFile = await readableFile(deskRoot, rel, { person })
    if (!logFile) return {}
    raw = await fs.readFile(logFile, "utf8")
  } catch (error) {
    if (!error.code) throw error
    return { unavailable: "Desk couldn't read the log. Check that it's accessible, then retry desk_context. The owner's decision is unknown." }
  }
  return { rel, all: parseLogEntries(raw) }
}

function logTail({ rel, all }, maxChars) {
  if (all === undefined) return {}
  const review = decisionReview(all, maxChars)
  const selected = []
  let used = review ? JSON.stringify(review).length : 0
  let truncated = false
  for (let i = all.length - 1; i >= 0; i -= 1) {
    const entry = all[i]
    const entryChars = JSON.stringify(entry).length + 1
    if (used + entryChars > maxChars) {
      if (selected.length === 0 && maxChars - used > 40 && !LOG_PASSAGE.test(entry.text)) {
        const excerpt = { stamp: entry.stamp, text: "" }
        // Allow for the comma and the marker's escaped newline. More escapes can still push it over.
        const limit = maxChars - used - JSON.stringify(excerpt).length - 2
        for (let room = limit; room > 0; room = Math.floor(room / 2)) {
          excerpt.text = truncateText(entry.text, room).text
          const size = JSON.stringify(excerpt).length + 1
          if (size > maxChars - used) continue
          selected.push(excerpt)
          used += size
          break
        }
      }
      truncated = true
      break
    }
    selected.push(entry)
    used += entryChars
  }
  selected.reverse()
  return {
    log: {
      path: rel,
      read_full: { desks: "current", path: rel },
      ...(review ? { decision_review: review } : {}),
      total_entries: all.length,
      included_entries: selected.length,
      entries: selected,
      truncated,
    },
    usedChars: used,
  }
}

async function readMatchingLessons(deskRoot, person, taskQuery, maxChars) {
  const shelfPath = await resolveWriteTarget({ deskRoot, person, segments: [SHELF_FILE], createPersonRoot: false })
  const shelf = readShelf(path.dirname(shelfPath))
  if (shelf === null) return null
  const { shown, not_shown: notShown } = shelfForTask(shelf.entries, taskQuery, maxChars)
  const items = shown.map(redactCredentialLikeText)
  const usedChars = items.reduce((sum, item) => sum + item.length + 1, 0)
  return {
    path: deskRelativePath(deskRoot, shelfPath),
    items,
    not_shown: notShown,
    usedChars,
  }
}

// Shorten what GitHub said about the card's links until the notices fit `limit`, and count what is left out. The note goes first. Then the names
// nobody could look up keep up to half the room, but never crowd out the first link that merged or closed.
function fitSettledLinks(whole, limit, unchecked) {
  const space = () => limit - JSON.stringify(whole).length
  const settled = whole.settled_links
  if (!settled || space() >= 0) return
  delete settled.note
  if (settled.not_checked) settled.not_checked = unchecked.join(", ")
  if (space() >= 0) return
  const { links, not_checked: names } = settled
  delete settled.not_checked
  if (names) settled.unchecked_omitted = unchecked.length
  if (links) {
    settled.links = []
    settled.not_shown = links.length
    let left = space()
    const reserved = names ? Math.min(JSON.stringify({ not_checked: names }).length, Math.floor(left / 2)) : 0
    for (const link of links) {
      const size = JSON.stringify(link).length + 1
      if (size > left - (settled.links.length > 0 ? reserved : 0)) break
      settled.links.push(link)
      settled.not_shown -= 1
      left -= size
    }
  }
  if (!names) return
  settled.not_checked = ""
  const left = space()
  for (const ref of unchecked) {
    const next = settled.not_checked ? `${settled.not_checked}, ${ref}` : ref
    if (next.length > left) continue
    settled.not_checked = next
    settled.unchecked_omitted -= 1
  }
  if (!settled.not_checked) delete settled.not_checked
}

/**
 * Fit the notices around the card, and return whether anything was cut. The reminders stay whole, and an overlap stays visible even when
 * only its short form fits. Links make room for the frontmatter and unfinished steps. Runs come before it: a missing lookup must not crowd a finished run out of
 * a short answer, and each result stays with its URL.
 */
function fitNotices(whole, charBudget, fieldsSize, cardReserve, unchecked) {
  const size = () => JSON.stringify(whole).length
  const { step_runs: runs, settled_links: settled } = whole
  // The reminders, the overlap notice and the counts of everything else.
  const least = () => JSON.stringify({
    ...whole,
    ...(settled ? { settled_links: { links: [], not_shown: settled.links?.length, unchecked_omitted: unchecked.length } } : {}),
    ...(runs ? { step_runs: [], step_runs_not_shown: { completed: runs.length, unavailable: runs.length } } : {}),
  }).length + JSON.stringify({}).length
  const room = charBudget - fieldsSize
  const limit = runs || least() > room ? charBudget - JSON.stringify({}).length : room
  if (size() <= limit) return false
  if (whole.before_editing && least() > charBudget) whole.before_editing = SHORT_OVERLAP
  if (!runs) {
    fitSettledLinks(whole, limit, unchecked)
    return true
  }
  const completed = runs.filter((run) => run.status === "completed")
  const unavailable = runs.filter((run) => run.status === "unavailable")
  const left = { completed: completed.length, unavailable: unavailable.length }
  whole.step_runs = []
  whole.step_runs_not_shown = left
  fitSettledLinks(whole, limit, unchecked)
  let remaining = limit - size()
  for (const run of [...completed, ...unavailable]) {
    const length = JSON.stringify(run).length + 1
    if (length > remaining || (whole.step_runs.length > 0 && length + cardReserve > remaining)) continue
    whole.step_runs.push(run)
    left[run.status] -= 1
    remaining -= length
  }
  return true
}

/**
 * desk_context({ deskRoot, input, person }) -> Promise<object>
 */
export async function desk_context({ deskRoot, input = {}, person = null, statusContext = {}, env, gh, inspect }) {
  if (Object.hasOwn(input, "desk") || Object.hasOwn(input, "desks")) {
    throw Object.assign(new Error("desk_context: Use desk_search with `desks: [registered name]` to read the target task.md and log.md. desk_context only reads the current desk."), { code: "desk_context_current_only" })
  }
  const track = validateFolderSegment("track", input.track)
  const slug = validateFolderSegment("slug", input.slug)
  const tokenBudget = validateBudget(input.token_budget)
  const charBudget = tokenBudget * CHARS_PER_TOKEN

  const found = await findCard({ deskRoot, person, track, slug })
  if (found === null) {
    throw Object.assign(new Error(`desk_context: Check the track and slug with desk_search, then try again: card not found at ${track}/${slug}.`), { code: "desk_context_card_not_found" })
  }

  const taskDir = path.dirname(found.file)
  const [card, revision, savedLog] = await Promise.all([readMarkdown(found.file), fileRevision(found.file), readLog(deskRoot, person, taskDir)])
  for (const reason of [card.data.pause_reason, card.data.pause_at_cancellation]) {
    if (typeof reason?.operator_words === "string") reason.operator_words = redactCredentialLikeText(reason.operator_words)
  }
  const entry = savedLog.all?.at(-1)
  const task = found.archived ? undefined : { track, slug, launchCwd: statusContext.launchCwd, latest: entry && `${entry.stamp}: ${entry.text}` }
  const { answer, unchecked } = await cardLinkDetails({ card, env, gh, inspect, task })
  const whole = { ...beforeHandover({ found, card }), ...answer }
  const relCard = deskRelativePath(deskRoot, found.file)
  const title = typeof card.data.title === "string" ? redactCredentialLikeText(card.data.title) : null
  const status = typeof card.data.status === "string" ? card.data.status : null
  const updated = card.data.updated instanceof Date ? card.data.updated.toISOString() : (typeof card.data.updated === "string" ? card.data.updated : null)
  const nextStep = nextStepOf(card.content)
  const cleanBody = redactCredentialLikeText(card.content.trim())

  const cardCap = Math.floor(charBudget * 0.55)
  const metadataSize = JSON.stringify(card.data).length
  const steps = unfinishedSteps(card.content)?.map(redactCredentialLikeText)
  const stepSize = steps ? JSON.stringify(steps).length : 0
  const stepsAllowed = stepSize <= Math.floor(charBudget * 0.15)
  const noticesCut = fitNotices(whole, charBudget, metadataSize + (stepsAllowed ? stepSize : 0), Math.min(Math.floor(cardCap * 0.35), metadataSize) + 80, unchecked)
  const wholeUsed = JSON.stringify(whole).length
  let remaining = charBudget - wholeUsed

  // 1. Task card body (up to 55% of total budget).
  const stepsTruncated = !stepsAllowed || stepSize > remaining - JSON.stringify({}).length
  const stepsUsed = stepsTruncated ? 0 : stepSize
  // Return the whole object or say it was left out. A partial object could look like missing card data.
  const omitFrontmatter = metadataSize > remaining - stepsUsed
  const frontmatter = omitFrontmatter ? {} : card.data
  const fieldsUsed = JSON.stringify(frontmatter).length + stepsUsed
  // The body, not the log, pays for a long frontmatter, down to a quarter of the card's share.
  const bodyCap = Math.max(0, Math.min(remaining - fieldsUsed, Math.max(cardCap - fieldsUsed, Math.floor(cardCap / 4))))
  const budgetedBody = truncateText(cleanBody, bodyCap)
  const cutReview = decisionReview(cutPassages(cleanBody, budgetedBody), Math.min(remaining - fieldsUsed - budgetedBody.text.length, Math.floor(charBudget * 0.15)), CARD_REVIEW_NOTE)
  const cardUsed = fieldsUsed + budgetedBody.text.length + (cutReview ? JSON.stringify(cutReview).length : 0)
  remaining = Math.max(0, remaining - cardUsed)

  // 2. Parent track.md scope (up to 15% of total budget or remaining).
  const trackCap = Math.min(remaining, Math.max(160, Math.floor(charBudget * 0.15)))
  const parent = await readTrackContext(deskRoot, person, track, found.trackArchived, trackCap)
  const parentChars = (parent?.title?.length ?? 0) + (parent?.scope?.length ?? 0) + (parent?.excerpt?.length ?? 0)
  const trackContext = parentChars <= remaining ? parent : null
  const trackUsed = trackContext ? parentChars : 0
  remaining = Math.max(0, remaining - trackUsed)

  // 3. Tail of log.md (up to 60% of what remains).
  const logCap = Math.floor(remaining * 0.6)
  const { log, usedChars: logUsed = 0 } = logTail(savedLog, logCap)
  remaining = Math.max(0, remaining - logUsed)

  // 4. Matching shelved lessons from LESSONS.md (up to 65% of what remains).
  const lessonsCap = Math.floor(remaining * 0.65)
  const taskQuery = [track, slug, title ?? "", nextStep ?? ""].join(" ")
  const lessonsRaw = await readMatchingLessons(deskRoot, person, taskQuery, lessonsCap)
  const lessonsUsed = lessonsRaw?.usedChars ?? 0
  remaining = Math.max(0, remaining - lessonsUsed)

  // 5. Artifacts & evidence paths (bounded to remaining chars).
  const recordedArtifacts = Array.isArray(card.data.artifacts) ? card.data.artifacts.map((a) => redactCredentialLikeText(String(a))) : []
  const rawFiles = await listArtifactFiles(taskDir, deskRoot)
  const boundedFiles = []
  let artifactUsed = 0
  for (const rel of rawFiles) {
    if (artifactUsed + rel.length + 2 > remaining) break
    boundedFiles.push(rel)
    artifactUsed += rel.length + 2
  }
  const filesTruncated = boundedFiles.length < rawFiles.length

  const usedChars = wholeUsed + cardUsed + trackUsed + logUsed + lessonsUsed + artifactUsed
  const anyTruncated = Boolean(
    noticesCut || omitFrontmatter ||
    budgetedBody.truncated || stepsTruncated ||
    parent !== trackContext ||
    trackContext?.truncated ||
    log?.truncated || log?.decision_review?.truncated ||
    (lessonsRaw && lessonsRaw.not_shown > 0) ||
    filesTruncated,
  )

  return {
    track,
    slug,
    path: relCard,
    archived: found.archived,
    revision,
    budget: {
      token_budget: tokenBudget,
      char_budget: charBudget,
      used_chars: usedChars,
      estimated_tokens: Math.ceil(usedChars / CHARS_PER_TOKEN),
      truncated: anyTruncated,
    },
    task: {
      title,
      status,
      updated,
      next_step: nextStep,
      ...(steps && !stepsTruncated ? { unfinished_steps: steps } : {}),
      ...(cutReview ? { decision_review: cutReview } : {}),
      ...whole,
      frontmatter,
      ...(omitFrontmatter ? { frontmatter_truncated: true } : {}),
      content: budgetedBody.text,
      truncated: omitFrontmatter || budgetedBody.truncated || stepsTruncated,
    },
    ...(trackContext ? { track_context: trackContext } : {}),
    ...(log ? { log_tail: log } : {}),
    ...(savedLog.unavailable ? { log_unavailable: savedLog.unavailable } : {}),
    ...(lessonsRaw ? {
      lessons: {
        path: lessonsRaw.path,
        items: lessonsRaw.items,
        not_shown: lessonsRaw.not_shown,
      },
    } : {}),
    artifacts: {
      recorded: recordedArtifacts,
      ...(card.data.evidence ? { evidence: card.data.evidence } : {}),
      files: boundedFiles,
      truncated: filesTruncated,
    },
  }
}

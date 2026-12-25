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
import { settledLinks } from "./settled-links.js"

export const DESK_CONTEXT_FIELDS = ["track", "slug", "token_budget"]

const DEFAULT_TOKEN_BUDGET = 4000
const MIN_TOKEN_BUDGET = 200
const MAX_TOKEN_BUDGET = 32000
const CHARS_PER_TOKEN = 4
const MAX_ARTIFACT_FILES = 40

const LOG_ENTRY_HEADING = /^## (\d{4}-\d\d-\d\d \d\d:\d\d)\s*$/u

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
  return raw
}

function truncateText(text, maxChars) {
  if (text.length <= maxChars) return { text, truncated: false }
  const marker = "\n... [truncated to fit token budget]"
  if (maxChars <= marker.length + 16) return { text: text.slice(0, maxChars), truncated: true }
  return { text: `${text.slice(0, maxChars - marker.length).trimEnd()}${marker}`, truncated: true }
}

// Preserve the handover check and the action to take. Never cut a status in half or imply an unchecked link was verified.
function fitNotices(notices, limit, charBudget) {
  if (JSON.stringify(notices).length <= limit) return false
  const details = notices.settled_links
  if (details) {
    notices.settled_links = {
      truncated: true,
      note: "Increase token_budget for full link details.",
      ...(details.not_checked ? { not_checked: "Some links could not be verified." } : {}),
    }
  }
  if (notices.before_editing && JSON.stringify(notices).length + JSON.stringify({}).length > charBudget) {
    notices.before_editing = "Possible overlap. Check this task and coordinate before editing."
  }
  const links = []
  let remaining = limit - JSON.stringify(notices).length - ',"links":[]'.length
  for (const link of details?.links ?? []) {
    remaining -= JSON.stringify(link).length + (links.length ? 1 : 0)
    if (remaining < 0) break
    links.push(link)
  }
  if (links.length) notices.settled_links.links = links
  return true
}

function parseLogEntries(raw) {
  const lines = raw.split(/\r?\n/u)
  const starts = []
  for (let i = 0; i < lines.length; i += 1) {
    const match = LOG_ENTRY_HEADING.exec(lines[i])
    if (match) starts.push({ index: i, stamp: match[1] })
  }
  return starts.map((entry, idx) => {
    const end = idx + 1 < starts.length ? starts[idx + 1].index : lines.length
    const body = redactCredentialLikeText(lines.slice(entry.index + 1, end).join("\n").trim())
    return { stamp: entry.stamp, text: body }
  })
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

async function readLog(taskDir) {
  const logFile = path.join(taskDir, "log.md")
  try {
    return { logFile, all: parseLogEntries(await fs.readFile(logFile, "utf8")) }
  } catch {
    return null
  }
}

function logTail(deskRoot, { logFile, all }, maxChars) {
  const selected = []
  let used = 0
  let truncated = false
  for (let i = all.length - 1; i >= 0; i -= 1) {
    const entry = all[i]
    const entryChars = entry.stamp.length + entry.text.length + 8
    if (used + entryChars > maxChars) {
      if (selected.length === 0 && maxChars > 40) {
        const cut = truncateText(entry.text, maxChars - entry.stamp.length - 8)
        selected.push({ stamp: entry.stamp, text: cut.text })
        used += entry.stamp.length + cut.text.length + 8
      }
      truncated = true
      break
    }
    selected.push(entry)
    used += entryChars
  }
  selected.reverse()
  return {
    path: deskRelativePath(deskRoot, logFile),
    total_entries: all.length,
    included_entries: selected.length,
    entries: selected,
    truncated,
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

/**
 * desk_context({ deskRoot, input, person }) -> Promise<object>
 */
export async function desk_context({ deskRoot, input = {}, person = null, statusContext = {}, env, gh, inspect }) {
  const track = validateFolderSegment("track", input.track)
  const slug = validateFolderSegment("slug", input.slug)
  const tokenBudget = validateBudget(input.token_budget)
  const charBudget = tokenBudget * CHARS_PER_TOKEN

  const found = await findCard({ deskRoot, person, track, slug })
  if (found === null) {
    throw Object.assign(new Error(`desk_context: Check the track and slug with desk_search, then try again: card not found at ${track}/${slug}.`), { code: "desk_context_card_not_found" })
  }

  const taskDir = path.dirname(found.file)
  const [card, revision, log] = await Promise.all([readMarkdown(found.file), fileRevision(found.file), readLog(taskDir)])
  const entry = log?.all.at(-1)
  const task = found.archived ? undefined : { track, slug, launchCwd: statusContext.launchCwd, latest: entry && `${entry.stamp}: ${entry.text}` }
  const whole = { ...beforeHandover({ found, card }), ...await settledLinks({ card, env, gh, inspect, task }) }
  const relCard = deskRelativePath(deskRoot, found.file)
  const title = typeof card.data.title === "string" ? redactCredentialLikeText(card.data.title) : null
  const status = typeof card.data.status === "string" ? card.data.status : null
  const updated = card.data.updated instanceof Date ? card.data.updated.toISOString() : (typeof card.data.updated === "string" ? card.data.updated : null)
  const nextStep = nextStepOf(card.content)
  const cleanBody = redactCredentialLikeText(card.content.trim())

  // 1. Task card body (up to 55% of total budget).
  const cardCap = Math.floor(charBudget * 0.55)
  const metadataSize = JSON.stringify(card.data).length
  const noticesTruncated = fitNotices(whole, Math.max(0, charBudget - metadataSize), charBudget)
  const wholeUsed = JSON.stringify(whole).length
  let remaining = charBudget - wholeUsed
  // Return the complete object or explicitly omit it. A partial object could look like missing card data.
  const omitFrontmatter = metadataSize > remaining
  const frontmatter = omitFrontmatter ? {} : card.data
  const frontmatterChars = omitFrontmatter ? JSON.stringify(frontmatter).length : metadataSize
  const bodyCap = Math.max(0, Math.min(remaining, cardCap) - frontmatterChars)
  const budgetedBody = truncateText(cleanBody, bodyCap)
  const cardUsed = frontmatterChars + budgetedBody.text.length
  remaining = Math.max(0, remaining - cardUsed)

  // 2. Parent track.md scope (up to 15% of total budget or remaining).
  const trackCap = Math.min(remaining, Math.max(160, Math.floor(charBudget * 0.15)))
  const parent = await readTrackContext(deskRoot, person, track, found.trackArchived, trackCap)
  const parentChars = (parent?.title?.length ?? 0) + (parent?.scope?.length ?? 0) + (parent?.excerpt?.length ?? 0)
  const trackContext = parentChars <= remaining ? parent : null
  if (trackContext) remaining -= parentChars

  // 3. Tail of log.md (up to 60% of what remains).
  const logCap = Math.floor(remaining * 0.6)
  const logRaw = log && logTail(deskRoot, log, logCap)
  const logUsed = logRaw?.usedChars ?? 0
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

  const usedChars = wholeUsed + cardUsed + (trackContext ? parentChars : 0) + logUsed + lessonsUsed + artifactUsed
  const anyTruncated = Boolean(
    noticesTruncated ||
    omitFrontmatter ||
    budgetedBody.truncated ||
    parent !== trackContext ||
    trackContext?.truncated ||
    logRaw?.truncated ||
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
      ...whole,
      frontmatter,
      ...(omitFrontmatter ? { frontmatter_truncated: true } : {}),
      content: budgetedBody.text,
      truncated: omitFrontmatter || budgetedBody.truncated,
    },
    ...(trackContext ? { track_context: trackContext } : {}),
    ...(logRaw ? {
      log_tail: {
        path: logRaw.path,
        total_entries: logRaw.total_entries,
        included_entries: logRaw.included_entries,
        entries: logRaw.entries,
        truncated: logRaw.truncated,
      },
    } : {}),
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

// desk_ready — ranked ready-queue over active Desk tasks (adapted from GitKB's `git-kb ready`).
//
// Extends activeTasks (src/desk/active-tasks.js) rather than re-implementing desk traversal or
// secret redaction, adding cross-task dependency/blocking fanout analysis so an agent always sees
// which actionable task unblocks the most downstream work first.

import { readFile } from "node:fs/promises"
import * as path from "node:path"
import { activeTasks } from "../desk/active-tasks.js"
import { loadFrontmatterParser } from "../desk/organization.js"
import { readSteps } from "../desk/steps.js"
import { validateWriteSegment } from "../util/paths.js"

export const DESK_READY_FIELDS = ["track", "limit", "include_paused"]

const DEFAULT_LIMIT = 20
const MAX_LIMIT = 100
const MAX_CARD_BYTES = 64 * 1024

const STATUS_WEIGHT = Object.freeze({
  processing: 5,
  validating: 4,
  drafting: 3,
  collaborating: 2,
  paused: 1,
})

const parseFrontmatter = loadFrontmatterParser()

function taskKey(desk, track, slug) {
  return desk ? `${desk}:${track}/${slug}` : `${track}/${slug}`
}

function shortTaskRef(track, slug) {
  return `${track}/${slug}`
}

function normalizeTaskRef(raw, defaultTrack) {
  if (typeof raw === "string") {
    const cleaned = raw.trim().replace(/^task:/u, "")
    const parts = cleaned.split("/").filter(Boolean)
    if (parts.length === 2) return shortTaskRef(parts[0], parts[1])
    if (parts.length === 1) return shortTaskRef(defaultTrack, parts[0])
    return null
  }
  if (raw && typeof raw === "object" && typeof raw.track === "string" && typeof raw.slug === "string") {
    return shortTaskRef(raw.track.trim(), raw.slug.trim())
  }
  return null
}

function extractDependencies(data, content, defaultTrack) {
  const deps = new Set()
  for (const field of ["depends_on", "blocked_by"]) {
    const value = data[field]
    if (value === undefined || value === null) continue
    const entries = Array.isArray(value) ? value : [value]
    for (const entry of entries) {
      const ref = normalizeTaskRef(entry, defaultTrack)
      if (ref !== null) deps.add(ref)
    }
  }
  // A `## Steps` row whose evidence points to `task:<track>/<slug>` is a delegated dependency.
  const read = readSteps(content)
  if (read.rows !== undefined) {
    for (const row of read.rows) {
      if (row.state === "delivered" || row.state === "dropped") continue
      const match = /\btask:([a-z0-9._-]+\/[a-z0-9._-]+)\b/iu.exec(row.evidence)
      if (match) deps.add(match[1])
    }
  }
  return [...deps]
}

async function readTaskDependencies(deskRoot, taskEntry) {
  const segments = taskEntry.desk
    ? ["desks", taskEntry.desk, taskEntry.track, taskEntry.slug, "task.md"]
    : [taskEntry.track, taskEntry.slug, "task.md"]
  try {
    const raw = (await readFile(path.join(deskRoot, ...segments), "utf8")).slice(0, MAX_CARD_BYTES)
    const parsed = parseFrontmatter(raw)
    return extractDependencies(parsed.data, parsed.content, taskEntry.track)
  } catch {
    return []
  }
}

function buildReason(item) {
  const parts = []
  if (item.blocks_count > 0) parts.push(`unblocks ${item.blocks_count} task${item.blocks_count === 1 ? "" : "s"}`)
  if (item.ready_steps.length > 0) parts.push(`${item.ready_steps.length} ready step${item.ready_steps.length === 1 ? "" : "s"}`)
  if (item.status) parts.push(`status ${item.status}`)
  return parts.join("; ")
}

function validateInput(values) {
  const track = values.track
  if (track !== undefined) {
    if (typeof track !== "string" || track.trim() === "") {
      throw Object.assign(new Error("desk_ready: Pass `track` as a non-empty track folder name: got an invalid `track` value."), { code: "desk_ready_invalid_track" })
    }
    try {
      validateWriteSegment(track)
    } catch {
      throw Object.assign(new Error(`desk_ready: Pass \`track\` as a valid track folder name: ${JSON.stringify(track)} is not a valid folder name.`), { code: "desk_ready_invalid_track" })
    }
  }

  let limit = DEFAULT_LIMIT
  if (values.limit !== undefined) {
    if (!Number.isInteger(values.limit) || values.limit < 1 || values.limit > MAX_LIMIT) {
      throw Object.assign(new Error(`desk_ready: Pass \`limit\` as an integer between 1 and ${MAX_LIMIT}: got ${JSON.stringify(values.limit)}.`), { code: "desk_ready_invalid_limit" })
    }
    limit = values.limit
  }

  const includePaused = values.include_paused === undefined ? false : values.include_paused
  if (typeof includePaused !== "boolean") {
    throw Object.assign(new Error("desk_ready: Pass `include_paused` as true or false: got a non-boolean value."), { code: "desk_ready_invalid_include_paused" })
  }

  return { track, limit, includePaused }
}

/**
 * desk_ready({ deskRoot, input, person, env }) -> Promise<{ ready, total_ready, skipped, redacted }>
 */
export async function desk_ready({ deskRoot, input = {}, person = null, env = process.env }) {
  const { track: trackFilter, limit, includePaused } = validateInput(input)

  const listing = await activeTasks(deskRoot, { env, includePauseReason: includePaused })
  const allActive = []
  for (const trackEntry of listing.tracks) {
    if (person !== null && trackEntry.desk !== undefined && trackEntry.desk !== person) continue
    for (const task of trackEntry.tasks) {
      allActive.push({
        ...task,
        track: trackEntry.track,
        desk: task.desk ?? null,
      })
    }
  }

  // Build active-task lookup and reverse blocking graph across the desk.
  const activeKeys = new Set(allActive.map((item) => taskKey(item.desk, item.track, item.slug)))
  const depsByTask = new Map()
  const blocksByKey = new Map()

  await Promise.all(allActive.map(async (item) => {
    const key = taskKey(item.desk, item.track, item.slug)
    const deps = await readTaskDependencies(deskRoot, item)
    const liveDeps = deps.filter((dep) => {
      const depKey = item.desk ? `${item.desk}:${dep}` : dep
      return depKey !== key && activeKeys.has(depKey)
    })
    depsByTask.set(key, liveDeps)
    for (const dep of liveDeps) {
      const depKey = item.desk ? `${item.desk}:${dep}` : dep
      if (!blocksByKey.has(depKey)) blocksByKey.set(depKey, [])
      blocksByKey.get(depKey).push(shortTaskRef(item.track, item.slug))
    }
  }))

  const skipped = { blocked: 0, paused: 0, waiting_on_dependencies: 0 }
  const candidates = []

  for (const item of allActive) {
    if (trackFilter !== undefined && item.track !== trackFilter) continue
    const key = taskKey(item.desk, item.track, item.slug)
    const liveDeps = depsByTask.get(key)
    const stepsReady = item.steps?.ready ?? []
    const stepsBlocked = item.steps?.blocked ?? []

    const showPause = includePaused && item.status === "paused"
    if (item.status === "blocked" || (!showPause && stepsReady.length === 0 && stepsBlocked.length > 0)) {
      skipped.blocked += 1
      continue
    }
    if (item.status === "paused" && !includePaused) {
      skipped.paused += 1
      continue
    }
    if (!showPause && liveDeps.length > 0) {
      skipped.waiting_on_dependencies += 1
      continue
    }

    const blocks = [...new Set(blocksByKey.get(key) ?? [])].sort()
    const entry = {
      ...(item.desk ? { desk: item.desk } : {}),
      track: item.track,
      slug: item.slug,
      handle: item.handle,
      title: item.title,
      status: item.status,
      ...(item.pause_reason && { pause_reason: item.pause_reason }),
      updated: item.updated,
      next_step: item.next_step,
      ready_steps: stepsReady,
      blocks_count: blocks.length,
      blocks,
    }
    entry.reason = buildReason(entry)
    candidates.push(entry)
  }

  candidates.sort((a, b) => {
    if (b.blocks_count !== a.blocks_count) return b.blocks_count - a.blocks_count
    const aHasReadySteps = a.ready_steps.length > 0 ? 1 : 0
    const bHasReadySteps = b.ready_steps.length > 0 ? 1 : 0
    if (bHasReadySteps !== aHasReadySteps) return bHasReadySteps - aHasReadySteps
    const aWeight = STATUS_WEIGHT[a.status] ?? 0
    const bWeight = STATUS_WEIGHT[b.status] ?? 0
    if (bWeight !== aWeight) return bWeight - aWeight
    const aHasNextStep = a.next_step ? 1 : 0
    const bHasNextStep = b.next_step ? 1 : 0
    if (bHasNextStep !== aHasNextStep) return bHasNextStep - aHasNextStep
    const updatedCmp = (b.updated ?? "").localeCompare(a.updated ?? "")
    if (updatedCmp !== 0) return updatedCmp
    return shortTaskRef(a.track, a.slug).localeCompare(shortTaskRef(b.track, b.slug))
  })

  const ready = candidates.slice(0, limit).map((item, index) => ({ rank: index + 1, ...item }))
  return {
    ready,
    total_ready: candidates.length,
    skipped,
    redacted: listing.redacted,
  }
}

// desk_ready — ranked ready-queue over active Desk tasks (adapted from GitKB's `git-kb ready`).
//
// Extends activeTasks (src/desk/active-tasks.js) rather than re-implementing desk traversal or
// secret redaction, adding cross-task dependency/blocking fanout analysis so an agent always sees
// which actionable task unblocks the most downstream work first.

import { readFile } from "node:fs/promises"
import * as path from "node:path"
import { activeTasks } from "../desk/active-tasks.js"
import { loadFrontmatterParser } from "../desk/organization.js"
import { askedFor, nextStepText } from "../desk/card-text.js"
import { readSteps, readyOf, SETTLED } from "../desk/steps.js"
import { dateAhead, readWait } from "../desk/waits.js"
import { validateWriteSegment } from "../util/paths.js"

export const DESK_READY_FIELDS = ["track", "limit", "include_paused"]

/** A step only a person's own agent can do, because a worker talks to nobody. */
export const TELL = "tell-the-person"

const DEFAULT_LIMIT = 20
const MAX_LIMIT = 100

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

function extractDependencies(data, defaultTrack) {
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
  return [...deps]
}

/** The cards an unfinished `## Steps` row is handed to: every `task:<track>/<slug>` in its evidence. */
export const handedTo = ({ state, evidence }) => (SETTLED.includes(state) ? [] : [...new Set([...evidence.matchAll(/\btask:([a-z0-9._-]+\/[a-z0-9._-]+)\b/giu)].map(([, ref]) => ref))])

/** The card's folder in its desk, such as `api/fix-login`, or `desks/<alias>/api/fix-login` in a shared one. */
const cardPath = ({ desk, track, slug }) => [...(desk ? ["desks", desk] : []), track, slug].join("/")

async function readCard(deskRoot, item) {
  try {
    const text = await readFile(path.join(deskRoot, cardPath(item), "task.md"), "utf8")
    const { data, content } = parseFrontmatter(text)
    const rows = readSteps(content).rows ?? null
    return { text, rows, next: nextStepText(content), asked: askedFor(content), operators: data.initiated_by === "operator", created: Date.parse(data.created) || 0, deps: extractDependencies(data, item.track) }
  } catch {
    return { text: null, rows: null, next: null, asked: { on: 0, open: [], quotes: [] }, deps: [] }
  }
}

/**
 * The rows somebody could work on: unfinished, with every step they depend on settled. Without a table, or with nothing left in it, the next step is the one row.
 * A merged step waits for its release. When it says no wait itself and every step after it does, those stand for it, so their waits count.
 * `cards` are the unfinished cards a row waits for, because it or a step before it is handed to them.
 */
export function openRows({ rows, next, repos }) {
  if (rows === null || (next !== null && rows.every((row) => SETTLED.includes(row.state)))) return [{ id: null, state: "pending", evidence: next ?? "", repo: null, cards: [] }]
  const ready = readyOf(rows)
  const known = new Map(rows.map((row) => [row.id, row]))
  const waits = (row) => readWait(row.evidence, row.repo ?? repos[0]?.name).waits !== null
  const passed = (id) => {
    const row = known.get(id)
    return SETTLED.includes(row.state) || (row.state === "merged" && !waits(row) && row.depends_on.every(passed))
  }
  const standsIn = (row) => ["pending", "blocked"].includes(row.state) && waits(row) && row.depends_on.every(passed)
  const followed = ({ id }) => {
    const after = rows.filter((row) => row.id !== TELL && !SETTLED.includes(row.state) && row.depends_on.includes(id))
    return after.length > 0 && after.every((row) => standsIn(row) || (row.state === "merged" && followed(row)))
  }
  const cards = (row) => [...new Set([...row.handed, ...row.depends_on.flatMap((id) => cards(known.get(id)))])]
  return rows.filter((row) => {
    if (row.state === "pending") return ready.includes(row.id) || standsIn(row)
    return !SETTLED.includes(row.state) && (row.state !== "merged" || waits(row) || !followed(row))
  }).map((row) => ({ ...row, cards: cards(row) }))
}

function buildReason(item, asked) {
  const parts = []
  if (item.asked_for > 0) parts.push(`${item.asked_for} asked for`)
  else if (asked) parts.push("part of what was asked for")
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
 * Every unfinished card as `{ ...task, path, text, rows, next, asked, waits_on, needs, blocks, ready_steps, all_blocked, date, asked_at }`, the ones to take first in front.
 * `waits_on` are the unfinished cards without which nothing on it can go on, `needs` those and every other one its steps are handed to, `blocks` the cards that need it, `ready_steps` the steps to take now, `all_blocked` whether every step left to take is blocked, and `date` when the
 * first step that waits for a date can go on, when nothing else on the card can. `asked_at` is when a person last asked for it or for a card that
 * needs it (when the card was made, if it doesn't say), and null when nobody did.
 */
export async function rankedCards(deskRoot, { env, includePauseReason = false, person = null, now = Date.now() }) {
  const listing = await activeTasks(deskRoot, { env, includePauseReason })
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
  const active = new Map(allActive.map((item) => [taskKey(item.desk, item.track, item.slug), item]))
  const blocksByKey = new Map()

  await Promise.all(allActive.map(async (item) => {
    const key = taskKey(item.desk, item.track, item.slug)
    const { deps, operators, created, ...card } = await readCard(deskRoot, item)
    Object.assign(item, card, { path: cardPath(item), asked_at: card.asked.open.length > 0 || operators ? card.asked.on || created : null })
    const unfinished = (dep) => {
      const depKey = item.desk ? `${item.desk}:${dep}` : dep
      return depKey !== key && active.has(depKey)
    }
    for (const row of item.rows ?? []) {
      row.handed = handedTo(row).filter(unfinished)
      // Desk blocks a step with the card that has it, and nothing takes that back when that card ends. Whoever looks at it can.
      if (row.state === "blocked" && row.handed.length === 0 && /^task:\S+$/u.test(row.evidence)) Object.assign(row, { state: "pending", ended: true })
    }
    const handed = (item.rows ?? []).flatMap((row) => row.handed)
    item.waits_on = deps.filter(unfinished)
    item.needs = [...new Set([...item.waits_on, ...handed])]
    for (const dep of item.needs) {
      const depKey = item.desk ? `${item.desk}:${dep}` : dep
      if (!blocksByKey.has(depKey)) blocksByKey.set(depKey, [])
      blocksByKey.get(depKey).push(shortTaskRef(item.track, item.slug))
    }
    const open = openRows(item).map((row) => ({ ...row, ...readWait(row.evidence, row.repo) })).map((row) => ({ ...row, date: dateAhead(row.waits, now) }))
    const free = open.filter((row) => row.cards.length === 0)
    if (free.length === 0) item.waits_on = item.needs
    const dated = free.filter((row) => row.date !== null)
    // A blocked step whose only wait was for a date is ready once that has come.
    const over = (row) => row.state === "blocked" && row.date === null && row.waits?.every((wait) => (wait.at ?? wait.by) !== undefined)
    item.ready_steps = free.filter((row) => row.id !== null && row.date === null && (row.state === "pending" || over(row))).map((row) => row.id)
    item.all_blocked = free.length > 0 && free.every((row) => row.state === "blocked")
    item.date = dated.length > 0 && free.every((row) => row.date !== null || (row.state === "blocked" && !over(row))) ? Math.min(...dated.map((row) => row.date)) : null
  }))
  for (const item of allActive) item.blocks = [...new Set(blocksByKey.get(taskKey(item.desk, item.track, item.slug)) ?? [])].sort()

  // What an asked-for card needs is asked for just as much.
  const lift = ({ desk, status, needs, asked_at }) => {
    for (const dep of asked_at === null || status === "paused" ? [] : needs) {
      const item = active.get(desk ? `${desk}:${dep}` : dep)
      if ((item.asked_at ?? -1) >= asked_at) continue
      item.asked_at = asked_at
      lift(item)
    }
  }
  allActive.forEach(lift)

  allActive.sort((a, b) => {
    const askedCmp = (b.asked_at ?? -1) - (a.asked_at ?? -1)
    if (askedCmp !== 0) return askedCmp
    if (b.blocks.length !== a.blocks.length) return b.blocks.length - a.blocks.length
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

  return { cards: allActive, redacted: listing.redacted }
}

/**
 * desk_ready({ deskRoot, input, person, env }) -> Promise<{ ready, total_ready, skipped, redacted }>
 */
export async function desk_ready({ deskRoot, input = {}, person = null, env = process.env }) {
  const { track: trackFilter, limit, includePaused } = validateInput(input)
  const { cards, redacted } = await rankedCards(deskRoot, { env, person, includePauseReason: includePaused })

  const skipped = { blocked: 0, paused: 0, waiting_on_dependencies: 0, waiting_for_a_date: 0 }
  const candidates = []

  for (const item of cards) {
    if (trackFilter !== undefined && item.track !== trackFilter) continue
    const stepsReady = item.ready_steps

    const showPause = includePaused && item.status === "paused"
    if (item.status === "blocked" || (!showPause && item.date === null && stepsReady.length === 0 && item.all_blocked)) {
      skipped.blocked += 1
      continue
    }
    if (item.status === "paused" && !includePaused) {
      skipped.paused += 1
      continue
    }
    if (!showPause && item.waits_on.length > 0) {
      skipped.waiting_on_dependencies += 1
      continue
    }
    if (!showPause && item.date !== null) {
      skipped.waiting_for_a_date += 1
      continue
    }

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
      asked_for: item.asked.open.length,
      blocks_count: item.blocks.length,
      blocks: item.blocks,
    }
    entry.reason = buildReason(entry, item.asked_at !== null)
    candidates.push(entry)
  }

  const ready = candidates.slice(0, limit).map((item, index) => ({ rank: index + 1, ...item }))
  return {
    ready,
    total_ready: candidates.length,
    skipped,
    redacted,
  }
}

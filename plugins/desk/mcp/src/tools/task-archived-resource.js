// A disposition recorded on an archived card. A finished card's cleanup reminder has to be closable, but the card is history, so this is the only change Desk makes to it:
// one existing `## Resources` row gets its terminal cell filled. Nothing else is touched: the frontmatter stays byte for byte (no `updated`, no record, no date reformat),
// the factory report is not asked for again and no sync or evaluation is requested.

import { promises as fs } from "node:fs"
import * as path from "node:path"
import { writeFileAtomic } from "../util/fm.js"
import { applyResource, cleanupAnswer, dueResources, readResources, rowKey } from "../desk/resources.js"
import { cleanupLocations, indexCleanup } from "../desk/cleanup-index.js"
import { lstatIfExists, resolveWriteTarget } from "../util/paths.js"

const ALLOWED = ["identity", "disposition", "details", "review_on", "trigger_step", "checkout_host"]
// The card's frontmatter fence and everything up to it; the rest is the body.
const FRONT = /^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/u

// A rename can leave a live card beside an archived namesake. Never infer the target from row identity:
// a live update can add a row, and two different cards can own the same path at different times.
export async function resourceCard(deskRoot, person, { track, slug, archived_track, archived_task }) {
  const matches = []
  for (const location of cleanupLocations(track, slug)) {
    if (archived_track !== undefined && archived_track !== location.archived_track) continue
    if (archived_task !== undefined && archived_task !== location.archived_task) continue
    const file = await resolveWriteTarget({ deskRoot, person, segments: location.segments })
    if (await lstatIfExists(deskRoot, file)) matches.push({ file, archived: location.archived_track || location.archived_task })
  }
  if (matches.length > 1) {
    throw Object.assign(new Error(`task_update: Pass both \`archived_track\` and \`archived_task\` from the cleanup reminder (both false for the live card). More than one card matches ${track}/${slug}; nothing was changed.`), { code: "task_update_ambiguous_resource_card" })
  }
  if (!matches.length) {
    throw Object.assign(new Error(`task_update: Check the track, slug and archive flags: task does not exist at ${track}/${slug} in the selected location (archived track: ${archived_track ?? "either"}, archived task: ${archived_task ?? "either"}). Nothing was changed.`), { code: "task_update_resource_card_missing" })
  }
  return matches[0]
}

/**
 * Fills the terminal cell of the archived card's existing row, and returns `{ status: "updated" | "unchanged" | "commit_failed" | "commit_unknown", path, resource }`; refuses, changing nothing, for any other call.
 * `helpers` are task.js's own commit and publication helpers.
 */
export async function recordArchivedDisposition({ deskRoot, file, track, slug, values, resources, search, env, spawnGit, helpers }) {
  // `why` says what in this call isn't a disposition; the fix, the same for every case, opens the message.
  const needsUnarchive = (why, { code }) => { throw Object.assign(new Error(`task_update: Make the same call with \`unarchive: true\` to bring ${track}/${slug} back and change it: it is archived, and there a call only fills in the \`disposition\` and \`details\` of a resource it already lists. ${why}; nothing was changed.`), { code }) }
  const extra = Object.keys(values).filter((key) => !["track", "slug", "resource", "resources"].includes(key))
  if (extra.length > 0) needsUnarchive(`This call also has ${extra.map((key) => `\`${key}\``).join(", ")}`, { code: "task_update_archived_extra_fields" })
  const raw = await fs.readFile(file, "utf8")
  const front = FRONT.exec(raw)?.[0] ?? ""
  const known = readResources(raw.slice(front.length)).rows ?? []
  for (const resource of resources) {
    const other = Object.keys(resource).filter((key) => !ALLOWED.includes(key))
    if (other.length > 0) needsUnarchive(`The resource also has ${other.map((key) => `\`${key}\``).join(", ")}`, { code: "task_update_archived_resource_fields" })
    if (resource.disposition === undefined && resource.details === undefined) needsUnarchive("The resource has no `disposition` or `details`", { code: "task_update_archived_no_disposition" })
    const identity = rowKey(resource.identity)
    if (!known.some((row) => rowKey(row.identity) === identity)) needsUnarchive(`${JSON.stringify(resource.identity)} is not a row of its Resources table`, { code: "task_update_archived_unknown_identity" })
  }
  let body = raw.slice(front.length)
  const rows = []
  const notes = []
  for (const resource of resources) {
    const written = applyResource(body, resource, "task_update", `${track}/${slug}`)
    body = written.body
    rows.push(written.row)
    notes.push(...written.notes)
  }
  const answer = { path: helpers.relPath(deskRoot, file), resource: rows[0], ...(rows.length > 1 ? { resources: rows } : {}), ...(notes.length > 0 ? { resource_notes: notes } : {}) }
  const cardDir = path.dirname(file)
  const reminders = () => ({
    ...indexCleanup(deskRoot, helpers.relPath(deskRoot, cardDir), body, env, { resourceWrite: true }),
    ...cleanupAnswer(dueResources(body, { archived: true, cardDir }).filter(item => rows.some(row => row.identity === item.identity))),
  })
  if (front + body === raw) return { status: "unchanged", ...answer, ...reminders() }
  // Judged before the write, so a card another session left changed is never adopted.
  const stage = helpers.stagingAllowed(file, spawnGit)
  // Written through a temporary file and a rename, so a reader never sees the card half written; nothing else about the card changes.
  await writeFileAtomic(file, front + body)
  const { commit, published } = stage ? helpers.commitCard(file, `task_update: ${track}/${slug}`, spawnGit, [], null, deskRoot) : {}
  const receipt = stage && !commit ? helpers.cardReceipt({ deskRoot, env, spawnGit, schedulePush: helpers.schedulePush, published }) : null
  search?.noteChange(helpers.relPath(deskRoot, file))
  return { status: commit ? commit.status === "unknown" ? "commit_unknown" : "commit_failed" : "updated", ...answer, ...reminders(), ...(commit ? { commit } : receipt) }
}

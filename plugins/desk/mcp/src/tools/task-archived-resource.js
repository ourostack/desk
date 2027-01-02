// A disposition recorded on an archived card, which closes a finished card's cleanup reminder. Any other change to an archived card is an ordinary task_update; this one leaves the history as it is:
// one existing `## Resources` row gets its terminal cell filled. Nothing else is touched: the frontmatter stays byte for byte (no `updated`, no record, no date reformat),
// the factory report is not asked for again and no sync or evaluation is requested.

import * as path from "node:path"
import { readCardTextForUpdate, writeFileAtomic } from "../util/fm.js"
import { beginCardSave } from "../util/card-save.js"
import { applyResource, cleanupAnswer, dueResources, openResources, readResources, rowKey } from "../desk/resources.js"
import { recordCleanupCard } from "../desk/cleanup-index.js"

const ALLOWED = ["identity", "disposition", "details", "review_on", "trigger_step", "checkout_host"]
// The card's frontmatter fence and everything up to it; the rest is the body.
const FRONT = /^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/u

/** Whether this call only fills in the disposition of rows the archived card already lists. */
export async function onlyDispositions({ file, values, resources }) {
  if (Object.keys(values).some((key) => !["track", "slug", "resource", "resources"].includes(key))) return false
  const raw = await readCardTextForUpdate(file)
  const known = new Set((readResources(raw.slice((FRONT.exec(raw)?.[0] ?? "").length)).rows ?? []).map((row) => rowKey(row.identity)))
  return resources.every((resource) => Object.keys(resource).every((key) => ALLOWED.includes(key))
    && (resource.disposition !== undefined || resource.details !== undefined) && known.has(rowKey(resource.identity)))
}

/**
 * Fills the terminal cell of the archived card's existing row, for a call `onlyDispositions` accepted, and returns `{ status: "updated" | "unchanged" | "commit_failed" | "commit_unknown", path, resource }`.
 * `helpers` are task.js's own commit and publication helpers.
 */
export async function recordArchivedDisposition({ deskRoot, file, track, slug, resources, search, env, spawnGit, policy, helpers }) {
  const raw = await readCardTextForUpdate(file)
  const front = FRONT.exec(raw)?.[0] ?? ""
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
    ...recordCleanupCard(deskRoot, helpers.relPath(deskRoot, cardDir), openResources(body).length > 0, env),
    ...cleanupAnswer(dueResources(body, { archived: true, cardDir }).filter(item => rows.some(row => row.identity === item.identity))),
  })
  if (front + body === raw) return { status: "unchanged", ...answer, ...reminders() }
  // Judged before the write, so a card another session left changed is never adopted.
  const stage = helpers.stagingAllowed(file, spawnGit)
  // Written through a temporary file and a rename, so a reader never sees the card half written; nothing else about the card changes.
  const message = `task_update: ${track}/${slug}`
  const save = stage ? beginCardSave({ deskRoot, file, text: front + body, original: raw, message, spawnGit, policy }) : null
  let saved
  try {
    await writeFileAtomic(file, front + body, { save })
    saved = stage ? await helpers.commitPreparedCard(file, message, spawnGit, [], null, deskRoot, save) : {}
  } finally {
    save?.finish()
  }
  const { commit, published } = saved
  const receipt = stage && !commit ? helpers.cardReceipt({ deskRoot, env, spawnGit, schedulePush: helpers.schedulePush, published }) : null
  search?.noteChange(helpers.relPath(deskRoot, file))
  return { status: commit ? commit.status === "unknown" ? "commit_unknown" : "commit_failed" : "updated", ...answer, ...reminders(), ...(commit ? { commit } : receipt) }
}

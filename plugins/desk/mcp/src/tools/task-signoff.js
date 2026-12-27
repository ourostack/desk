// task_signoff — records the operator's answer to a delivered task: accepted or refused.
//
// The one tool that writes `signoff`. A call is recorded as the operator's answer: Desk does not check which turn or which agent made it.
//
// A refusal also sends the task back to `processing` and records the return (`refuse`), after bringing an archived card back to the live tree through
// `task_update`. The card is written, staged, committed and finalized the way `task_update` writes it. Everything is checked before anything is written.
//
// The answer carries the slug, codes and the desk-relative card path only: no title, no body text, no absolute path.

import * as path from "node:path"
import { existsSync, promises as fs } from "node:fs"
import { spawnSync } from "node:child_process"
import { readMarkdown, patchMarkdownFrontmatter, writeFileAtomic } from "../util/fm.js"
import { validateWriteSegment } from "../util/paths.js"
import { readRecord, toFrontmatter, sign, refuse, STATUSES, REFUSAL_REASONS, RETURN_REASONS } from "../factory/outcome.js"
import { deskFailure } from "../runtime/desk-failure.js"
import { publicationDeferred, withPublicationMode } from "../runtime/publication-mode.js"
import { schedulePush as schedulePushDefault } from "../runtime/sync-worker.js"
import { findCard } from "./task-focus.js"
import { readSteps } from "../desk/steps.js"
import { refreshSignoffStatus } from "../desk/unsigned-deliveries.js"
import { moveTask } from "./move.js"
import { reopenNextStep } from "./task-body.js"
import { cardReceipt, commitCard, commitHashAnswer, relPath, stagingAllowed, headSha, updateTrackRow, taskJobOrNull, requestTaskFinalize } from "./task.js"

export const TASK_SIGNOFF_FIELDS = ["track", "slug", "outcome", "reason", "return_reason", "desk"]

const given = (value) => value !== undefined && value !== null

function folderName(field, value) {
  try {
    validateWriteSegment(value)
  } catch {
    throw Object.assign(new Error(`task_signoff: Pass \`${field}\` as a task folder name: \`${field}\` is not a valid task folder name.`), { code: "task_signoff_is_not_a_valid_task" })
  }
}

// Everything the call can get wrong, checked before the card is read.
function checkInput(values) {
  const { track, slug, outcome, reason, return_reason: returnReason } = values
  if (typeof track !== "string" || typeof slug !== "string") throw Object.assign(new Error("task_signoff: Pass `track` and `slug`: `track` and `slug` are required."), { code: "task_signoff_track_and_slug_are_required" })
  if (outcome !== "accepted" && outcome !== "refused") throw Object.assign(new Error("task_signoff: Pass `outcome` as one of the listed values: `outcome` must be accepted or refused; a refusal also needs `reason` and `return_reason`."), { code: "task_signoff_outcome_must_be_accepted_or" })
  folderName("track", track)
  folderName("slug", slug)
  if (outcome === "accepted") {
    if (given(reason) || given(returnReason)) throw Object.assign(new Error("task_signoff: Drop `reason` and `return_reason` from an acceptance: an acceptance takes no `reason` or `return_reason`; drop them."), { code: "task_signoff_an_acceptance_takes_no_reason" })
    return
  }
  // Every bad refusal field is named in one error, so a send-back is recorded on the next call rather than one field per retry.
  const badReason = !REFUSAL_REASONS.includes(reason)
  const badReturn = !RETURN_REASONS.includes(returnReason)
  const needReason = `a refusal needs \`reason\`, the operator's reason, one of ${REFUSAL_REASONS.join(", ")}`
  const needReturn = `a refusal needs \`return_reason\`, your own reading of the cause, one of ${RETURN_REASONS.join(", ")}`
  if (badReason && badReturn) throw Object.assign(new Error(`task_signoff: Pass \`reason\` and \`return_reason\` with a refusal: ${needReason}; and ${needReturn}.`), { code: "task_signoff_a_refusal_needs_reason_the" })
  if (badReason) throw Object.assign(new Error(`task_signoff: Pass \`reason\` with a refusal: ${needReason}.`), { code: "task_signoff_a_refusal_needs_reason_the" })
  if (badReturn) throw Object.assign(new Error(`task_signoff: Pass \`return_reason\` with a refusal: ${needReturn}.`), { code: "task_signoff_a_refusal_needs_return_reason" })
}

// The one sentence the agent includes in its reply.
function sentence({ slug, outcome, reason, changed }) {
  const lead = changed ? "Recorded" : "Already recorded"
  if (outcome === "refused") return changed ? `${lead}: ${slug} sent back (${reason}); it is back in processing.` : `${lead}: ${slug} sent back.`
  return `${lead}: ${slug} accepted.`
}

/**
 * task_signoff
 *
 * Input: { track, slug, outcome: "accepted" | "refused", reason?, return_reason? }
 *
 * `reason` (the operator's, one of REFUSAL_REASONS) and `return_reason` (the agent's own reading, one of RETURN_REASONS) are required for a refusal and refused for an acceptance.
 * `now` (milliseconds), `finalize` and `refreshSignoff` are injected in tests; `refreshSignoff(env, deskRoot, { now })` refreshes `status.json.signoff`; the default is the session-start scan's own `refreshSignoffStatus`.
 *
 * Returns: { status: "signed" | "unchanged", path, signoff, say, report_as?, report_note?, commit?, desk_commit?, desk_push?, desk_pushed?, desk_note? }
 * or { status: "commit_failed" | "commit_unknown", from, to, path, commit, next, say } for an incomplete unarchive.
 * `say` is the sentence the agent includes in its reply. An incomplete unarchive returns the move's `commit_failed`
 * or `commit_unknown` result and recovery steps without recording a sign-off.
 */
export function taskSignoff(options) {
  const run = () => recordSignoff(options)
  return publicationDeferred() ? run() : withPublicationMode(options.env ?? process.env, run)
}

async function recordSignoff({
  deskRoot, input, person = null, search, statusContext = {}, env = process.env, spawnGit = spawnSync,
  schedulePush = schedulePushDefault, now = Date.now, finalize = requestTaskFinalize, refreshSignoff = refreshSignoffStatus,
}) {
  const values = input ?? {}
  checkInput(values)
  const { track, slug, outcome, reason, return_reason: returnReason } = values

  const found = await findCard({ deskRoot, person, track, slug })
  if (found === null) throw Object.assign(new Error(`task_signoff: Check the track and slug, then try again: there is no task ${track}/${slug} in this desk; check the track and slug. Nothing was recorded.`), { code: "task_signoff_there_is_no_task_in" })
  const card = await readMarkdown(found.file)
  if (card.data.status !== "done") {
    const shown = STATUSES.includes(card.data.status) ? card.data.status : "no recognised status"
    // A card at validating whose work the operator now accepts needs one more call, which this refusal names so the agent does not have to find it.
    const exactCall = card.data.status === "validating" ? ` If the work is finished and the operator accepted it, make this exact call first, then call task_signoff again: task_update ${JSON.stringify({ track, slug, status: "done", evidence: readSteps(card.content).found ? { kind: "steps" } : { kind: "pr", ref: "<pull request URL>" } })}${readSteps(card.content).found ? " (every step must be delivered or dropped; the call's refusal names any that are not)" : " (use kind commit, ci_run or non_code when there is no pull request)"}.` : ""
    // A task that is not at done was never delivered, so nobody should have been asked to accept it: say what to do instead.
    throw Object.assign(new Error(`task_signoff: Finish the task and move it to done with task_update first: only a delivered task can be signed; this one is at ${shown}. Nothing was recorded. It is not delivered yet, so do not ask the person to accept it: tell them what is left, finish it, move the task to done with task_update, and ask "Accept or send back?" in that delivery.${exactCall}`), { code: "task_signoff_only_a_delivered_task_can" })
  }

  const atMs = now()
  const at = new Date(atMs).toISOString()
  let signed
  try {
    signed = sign(readRecord(card.data), { status: "done", outcome, reason, returnReason, at })
  } catch (error) {
    throw new Error(deskFailure({
      code: "task_signoff_refused",
      thing: "task_signoff: outcome",
      probably: error.message,
      look: "read the card's `signoff` record with desk_status",
      keepWorking: "nothing was recorded, so keep working and call task_signoff again with a corrected outcome",
      fix: "pass `outcome`, `reason` and `return_reason` as the tool description lists them",
    }))
  }
  const result = { status: "unchanged", path: relPath(deskRoot, found.file), signoff: signed.record.signoff }
  result.say = sentence({ slug, outcome, reason: signed.record.signoff.reason, changed: signed.changed })
  if (!signed.changed) return result

  const refused = outcome === "refused"
  const next = refused ? refuse(signed.record, { at, reason, returnReason }) : signed.record
  let file = found.file
  // A refusal reopens the task, and a task cannot be worked in an archived track. No tool brings a track back yet, so say the one command.
  if (refused && found.trackArchived) {
    const taskDir = path.dirname(found.file)
    const archivedTrack = path.basename(path.dirname(taskDir)) === "_archive" ? path.dirname(path.dirname(taskDir)) : path.dirname(taskDir)
    const liveTrack = path.join(path.dirname(path.dirname(archivedTrack)), track)
    // With a live track of the same name, moving the archived track would nest it inside: only the task moves.
    const how = existsSync(liveTrack)
      ? `A live track ${track} exists too: from the desk root, move the task into it with \`git mv ${relPath(deskRoot, taskDir)} ${relPath(deskRoot, path.join(liveTrack, slug))}\``
      : `From the desk root, bring the track back with \`git mv ${relPath(deskRoot, archivedTrack)} ${relPath(deskRoot, liveTrack)}\``
    throw Object.assign(new Error(`task_signoff: Move the track back out of the archive, commit that, then call task_signoff again: the task's track is archived, so the task cannot go back to processing there; nothing was recorded. ${how}, commit that, then call task_signoff again.`), { code: "task_signoff_the_task_s_track_is" })
  }
  if (refused && found.archived) {
    try {
      const moved = await moveTask({ deskRoot, input: { track, slug, unarchive: true }, person, search, statusContext, spawnGit, schedulePush, env })
      if (moved.status === "commit_failed" || moved.status === "commit_unknown") {
        const why = moved.status === "commit_failed" ? "the commit failed" : "Desk could not confirm the commit"
        if (moved.status === "commit_unknown") {
          const route = moved.commit.route_around
          const recovery = route.publication_deferred || route.publication || route.push_attempted === false
            ? moved.next : "Follow commit.route_around.steps in order."
          moved.next = `Verify whether Desk committed the move before retrying anything. ${recovery}`
        }
        return { ...moved, path: `${moved.to}/task.md`, say: `Desk moved ${slug} out of the archive on disk, but ${why}. The sign-off was not recorded.` }
      }
    } catch (error) {
      throw Object.assign(new Error(`task_signoff: Use task_update (unarchive: true) to bring it back, then try again: the archived task could not be brought back (${error.message}); nothing was recorded. Bring it back with task_update (unarchive: true), then call task_signoff again.`), { code: "task_signoff_true_to_bring_it_back" })
    }
    file = path.join(path.dirname(path.dirname(path.dirname(found.file))), slug, "task.md")
    result.path = relPath(deskRoot, file)
  }

  const stage = stagingAllowed(file, spawnGit)
  await patchMarkdownFrontmatter(file, { ...(refused ? { status: "processing" } : {}), updated: at.replace(/\.\d+Z$/u, "Z"), ...toFrontmatter(next) })
  if (refused) {
    const text = await fs.readFile(file, "utf8")
    const reopened = reopenNextStep(text)
    if (reopened !== text) await writeFileAtomic(file, reopened)
  }
  const trackRow = refused ? await updateTrackRow({ filePath: file, slug, status: "processing", spawnGit }) : null
  const { commit, published, ref } = stage ? commitCard(file, `task_signoff: ${track}/${slug}`, spawnGit, trackRow === null ? [] : ["../track.md"], `${track}/${slug}`, deskRoot) : {}
  // desk_commit is the committed id (`ref`), never HEAD, which a branch switch could move; a commit whose id is unknown reports none (#3460).
  const committedNoId = stage && !commit && !ref
  const deskCommit = stage && !commit && ref ? headSha(path.dirname(file), spawnGit, ref) : null
  const receipt = stage && !commit ? cardReceipt({ deskRoot, env, spawnGit, schedulePush, published }) : null
  search?.noteChange(relPath(deskRoot, file))
  await finalize({ deskRoot, env, identity: await taskJobOrNull({ deskRoot, person, track, slug }) })
  try {
    await refreshSignoff(env, deskRoot, { now: atMs })
  } catch {
    console.error("desk_factory: signoff_status_refresh_deferred")
  }

  result.status = "signed"
  if (commit) result.commit = commit
  if (refused) {
    result.report_as = `Task ${slug} is back at processing (not done).`
    result.report_note = "Do not tell the operator this task is done; it is at processing."
  }
  if (receipt === null) return result
  if (deskCommit !== null) Object.assign(result, commitHashAnswer({ env, hash: deskCommit, receipt }))
  else if (committedNoId) result.desk_commit_unknown = true
  return { status: result.status, desk_note: receipt.desk_note, ...result, ...receipt }
}

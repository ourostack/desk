// improvement_open, improvement_next and improvement_update: the agent's three doors to the improvement cards that
// live on the desk (`desk/improvement-cards.js`). Every card write goes through `writeCardCommitted`, the same
// commit-and-push protocol the task tools and friction_add use.
//
// Answers carry the card's file name and stable codes, never an absolute path, an account or text from outside the
// card. A writing tool: the headless guard refuses all three under DESK_FACTORY_HEADLESS because none is on its
// read-only list.

import * as path from "node:path"
import { spawnSync } from "node:child_process"
import { deskRelativePath, personPrefix } from "../util/paths.js"
import { isNoninteractive } from "../runtime/boot.js"
import { isHeadlessFactorySession } from "../factory/headless-flag.js"
import { cardKey, openImprovement, claimNext, updateCard, updateCardsBatch, isPullRequestUrl, MAX_BATCH_KEYS } from "../desk/improvement-cards.js"
import { writeCardCommitted, cardCommitMessage, stageAndCommitFiles } from "./_card-commit.js"
import { isGitRepository } from "../util/git-stage.js"
import { schedulePush as schedulePushDefault } from "../runtime/sync-worker.js"
import { redactCredentialLikeText } from "../util/redact.js"
import { unfinishedNext } from "../util/route-around.js"
import { AUTHORITY, isAutonomousDrainAuthorized } from "../desk/improvement-authority.js"
import { archiveFrictionEntries, cardGithubRefs, clusterOpenFriction, scanOpenFriction } from "../desk/friction-rollup.js"

export const IMPROVEMENT_OPEN_FIELDS = ["source", "id", "title", "evidence", "plugin", "signal"]
export const IMPROVEMENT_NEXT_FIELDS = ["session", "autonomous", "cluster_id"]
export const IMPROVEMENT_UPDATE_FIELDS = ["key", "claim_id", "state", "countermeasure", "close_reason", "card_keys", "archive_friction"]

/** The fixed paragraph printed with every pickup (the authority-statement ruling). */
export { AUTHORITY }

/** What each refusal of `improvement_next` means, in one fixed sentence. */
export const NEXT_REFUSALS = Object.freeze({
  none_open: "No improvement card is open.",
  too_many_cards: "The card folder holds more files than can be read safely; close or archive finished cards.",
  machine_key_unavailable: "This machine has no factory state, so it cannot take improvement cards.",
  noninteractive: "Improvement cards are only taken in a session with an operator present.",
})

/** The close reasons an agent may give for a card it holds. */
export const AGENT_CLOSE_REASONS = Object.freeze(["wont_fix", "duplicate", "not_reproducible", "reconciled"])

const OPENED = new Set(["opened", "duplicate", "reopened"])

// The card library takes the person prefix relative to the desk root: "" or desks/<alias>.
function prefixOf(deskRoot, person) {
  return deskRelativePath(deskRoot, personPrefix(deskRoot, person))
}

function withCommit(answer, commit, setAside, leftAlone, routeAround) {
  if (commit !== "committed" && commit !== "no_files" && commit !== "no_change") answer.commit = commit
  if (routeAround) answer.route_around = routeAround
  if (setAside) answer.set_aside = setAside
  if (leftAlone) answer.left_alone = leftAlone
  return routeAround ? { next: unfinishedNext(routeAround, "route_around"), ...answer } : answer
}

const messageFor = (verb) => (result) => cardCommitMessage(verb, result.file_name ?? "set_aside")

function record(search, prefix, fileName) {
  if (fileName) search?.noteChange(path.posix.join(prefix, "_meta", "improvement", fileName))
}

/**
 * improvement_open({ source, id, title?, evidence?, plugin?, signal? }) -> { status, result, file_name?, commit?, set_aside? }
 * `status` is "ok" when the card is opened, reopened or already open, else "refused"; `result` is the library's code.
 * A given `title` is left out and `title_note` says so: the library builds every title.
 */
export async function improvement_open({ deskRoot, input, person = null, search, now, spawnGit, schedulePush, env = process.env }) {
  const values = input ?? {}
  let key
  try {
    key = cardKey(values.source, values.id)
  } catch {
    return { status: "refused", result: "invalid_source" }
  }
  const prefix = prefixOf(deskRoot, person)
  const { result, commit, left_alone: leftAlone, route_around: routeAround } = await writeCardCommitted({
    deskRoot,
    env,
    personPrefix: prefix,
    message: messageFor("open"),
    spawnGit,
    schedulePush,
    write: () => openImprovement({
      deskRoot, personPrefix: prefix, key, source: values.source,
      evidence: values.evidence ?? [], plugin: values.plugin ?? "desk", signal: values.signal ?? null, now,
    }),
  })
  record(search, prefix, result.file_name)
  const answer = { status: OPENED.has(result.result) ? "ok" : "refused", result: result.result }
  if (result.file_name) answer.file_name = result.file_name
  if (values.title !== undefined) answer.title_note = "Leave out `title`: Desk builds every card's title itself, because it copies titles to GitHub. Yours wasn't used."
  return withCommit(answer, commit, result.set_aside, leftAlone, routeAround)
}

/**
 * improvement_next({ session?, autonomous?, cluster_id? }) -> { status: "claimed", card, claim_id, authority, cluster? } | { status: <code>, meaning }
 * The codes are the keys of NEXT_REFUSALS, plus the library's own (`invalid_session`, `unreadable_folder`,
 * `invalid_location`). Headless evaluator sessions (`DESK_FACTORY_HEADLESS`) are always refused; unattended/scheduled
 * maintenance sessions are permitted when authorized via `DESK_AUTONOMOUS_DRAIN=1` or desk opt-in
 * (`_meta/friction-drain.json` `autonomous_drain: true` with `autonomous: true`).
 */
export async function improvement_next({ deskRoot, input, person = null, search, env = process.env, now, spawnGit, schedulePush }) {
  const values = input ?? {}
  if (isHeadlessFactorySession(env)) return { status: "noninteractive", meaning: NEXT_REFUSALS.noninteractive }
  const prefix = prefixOf(deskRoot, person)
  if (isNoninteractive(env) && !isAutonomousDrainAuthorized({ deskRoot, personPrefix: prefix, env, autonomous: values.autonomous === true })) {
    return { status: "noninteractive", meaning: NEXT_REFUSALS.noninteractive }
  }
  const clusterId = typeof values.cluster_id === "string" && values.cluster_id.trim() !== "" ? values.cluster_id.trim() : null

  // Compute cluster membership locally so (a) `cluster_id` claims only within that cluster, and
  // (b) ordinary claims take cards of a cluster someone is already draining last.
  let candidateKeys
  let laterKeys
  let matchedCluster = null
  const scanned = await scanOpenFriction({ deskRoot, personPrefix: prefix })
  if (!scanned.unreadable && scanned.open_cards.length > 0) {
    const nowDate = now === undefined ? new Date() : new Date(now)
    const clustered = clusterOpenFriction({ entries: scanned.entries, openCards: scanned.open_cards, now: nowDate })
    if (clusterId !== null) {
      matchedCluster = clustered.clusters.find((c) => c.cluster_id === clusterId) ?? null
      if (!matchedCluster || matchedCluster.card_keys.length === 0) {
        return { status: "none_open", meaning: NEXT_REFUSALS.none_open, cluster_id: clusterId }
      }
      candidateKeys = matchedCluster.card_keys
    } else {
      laterKeys = clustered.clusters.filter((c) => c.claimed).flatMap((c) => c.card_keys)
    }
  } else if (clusterId !== null) {
    return { status: "none_open", meaning: NEXT_REFUSALS.none_open, cluster_id: clusterId }
  }

  const { result, commit, left_alone: leftAlone, route_around: routeAround } = await writeCardCommitted({
    deskRoot,
    personPrefix: prefix,
    message: messageFor("claim"),
    spawnGit,
    schedulePush,
    write: () => claimNext({ env, deskRoot, personPrefix: prefix, now, session: values.session, candidateKeys, laterKeys }),
  })
  if (result.result !== "claimed") {
    const answer = { status: result.result }
    if (NEXT_REFUSALS[result.result]) answer.meaning = NEXT_REFUSALS[result.result]
    if (clusterId !== null) answer.cluster_id = clusterId
    return withCommit(answer, commit, result.set_aside, leftAlone, routeAround)
  }
  record(search, prefix, result.file_name)
  const { key, source, title, evidence, state, plugin, signal, countermeasure, kaizen_url: kaizenUrl, recurrences, reopened, checks_run: checksRun } = result.card
  const card = { key, source, title, evidence, state, plugin, signal, countermeasure, kaizen_url: kaizenUrl, recurrences, reopened, checks_run: checksRun }
  const answer = { status: "claimed", card, claim_id: result.claim_id, authority: AUTHORITY }
  if (result.taken_before !== null) {
    answer.taken_before = { ...result.taken_before, meaning: "No untaken card is left; this one was taken earlier and is unfinished. Look for its taker's pull request or live session. If they are still on it, or it is yours, leave it and stop calling improvement_next; otherwise finish it." }
  }
  if (matchedCluster !== null) {
    answer.cluster = {
      cluster_id: matchedCluster.cluster_id,
      plugin: matchedCluster.plugin,
      theme: matchedCluster.theme,
      card_keys: matchedCluster.card_keys,
    }
  }
  return withCommit(answer, commit, result.set_aside, leftAlone, routeAround)
}

// The pull request a countermeasure names, without what a browser adds after its number (`/files`, `#discussion_r1`).
function pullRequestIn(countermeasure) {
  const url = String(countermeasure).trim().replace(/^(https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/\d+)[/?#]\S*$/u, "$1")
  return isPullRequestUrl(url) ? url : null
}

// What an update asks for, as the library patch it means; null when the input asks for something else.
function patchFor(values) {
  const { state, close_reason: reason } = values
  const countermeasure = pullRequestIn(values.countermeasure) ?? values.countermeasure
  // Only a pull request can be checked, and older versions set aside a card that holds anything else: another kind of fix closes the card.
  if (typeof countermeasure === "string" && countermeasure.trim() !== "" && !isPullRequestUrl(countermeasure) && (state === undefined || state === "shipped" || state === "closed_unverified") && reason === undefined) {
    return { state: "closed_unverified", close_reason: "fixed_without_pr" }
  }
  if (countermeasure !== undefined && (state === undefined || state === "shipped") && reason === undefined) return { state: "shipped", countermeasure }
  if (state === "open" && countermeasure === undefined && reason === undefined) return { state: "open" }
  if (state === "closed_unverified" && countermeasure === undefined && AGENT_CLOSE_REASONS.includes(reason)) return { state, close_reason: reason }
  return null
}

// A fix that isn't a pull request, as one line with credentials taken out. A full commit hash looks like one and is kept.
const fixText = (text) => text.trim().replace(/\s+/gu, " ").split(/(\b[0-9a-f]{40}\b)/u).map((part, index) => (index % 2 === 1 ? part : redactCredentialLikeText(part))).join("")

const FIXED_WITHOUT_PR_NOTE = "Keep this fix's proof on your task card: Desk can check only a GitHub pull request, so it closed the card as fixed_without_pr. What you gave as `countermeasure` is in the desk commit's message."

// Who else had taken the cards an update changed, and when; null when nobody but the caller had.
function claimNote(before, claimId) {
  const taken = before.filter((card) => card.claim !== null && card.claim.claim_id !== claimId)
    .map(({ key, state, claim, countermeasure }) => `${key} (${claim.session === null ? `a session on machine ${claim.machine.slice(0, 8)}` : `session ${claim.session}`}, ${claim.claimed_at}${state === "claimed" ? "" : `, ${state} since`}${countermeasure === null ? "" : ` with ${countermeasure}`})`)
  return taken.length === 0 ? null : `Leave word with whoever took this first, unless it was you. Desk made your update over their claim: ${taken.join("; ")}.`
}

// What the cards said before, where an update replaced an earlier fix or close reason; null when it replaced nothing.
function replacedNote(before, patch) {
  const field = patch.countermeasure === undefined ? "close_reason" : "countermeasure"
  const replaced = before.filter((card) => patch[field] !== undefined && card[field] !== null && card[field] !== patch[field])
  if (replaced.length === 0) return null
  const change = replaced.map((card) => `${card.key} said ${card[field]} and now says ${patch[field]}`).join("; ")
  return `Make sure you meant to replace what was recorded: ${change}.${field === "countermeasure" ? " Desk checks the new pull request from the start." : ""}`
}

// What to call when a card can't make the move asked for. A settled card has no move left; the other one that can't is a card under verification.
const MOVE_FIRST = {
  settled: "Call improvement_open with this card's source and id to reopen it if the problem is back; it is already settled.",
  verifying: "Call improvement_update with `state` \"open\" first if the last fix didn't work, then ship the new one: Desk is still checking the last one.",
}

/**
 * improvement_update({ key, claim_id?, state?, countermeasure?, close_reason?, card_keys?, archive_friction? })
 * -> { status: "updated", state, ... } | { status: "refused", result }
 * Ship (`countermeasure`, with `state` "shipped" or omitted; one that isn't a pull request closes the card as `fixed_without_pr`), release
 * (`state: "open"`) and close (`state: "closed_unverified"` with a `close_reason` from AGENT_CLOSE_REASONS).
 * A claim stops nobody: `claim_note` names who else had taken the card, and when.
 * Pass `card_keys` to ship or close an entire cluster of related cards in ONE atomic desk commit alongside the claimed
 * lead `key`; pass `archive_friction: true` to also mark & archive matching open friction entries in the same commit.
 */
function commitCardsOnly({ deskRoot, cardRelPaths, commitMessage, spawnGit, schedulePush }) {
  if (!isGitRepository(deskRoot, spawnGit)) return { commitOutcome: "not_git", routeAround: null }
  const err = stageAndCommitFiles(deskRoot, cardRelPaths, commitMessage, spawnGit, deskRoot)
  if (err) return { commitOutcome: "commit_failed", routeAround: err.route_around }
  schedulePush({ root: deskRoot })
  return { commitOutcome: "committed", routeAround: null }
}

export async function improvement_update({ deskRoot, input, person = null, search, now, spawnGit = spawnSync, schedulePush = schedulePushDefault }) {
  const values = input ?? {}
  const prefix = prefixOf(deskRoot, person)
  const patch = patchFor(values)
  if (patch === null) return { status: "refused", result: "invalid_patch" }
  if (typeof values.key !== "string") return { status: "refused", result: "not_found" }
  const fix = patch.close_reason === "fixed_without_pr" ? fixText(values.countermeasure) : null
  const withFix = (subject) => (fix === null ? subject : [subject, `Fixed by: ${fix}`].join("\n\n"))
  const withNotes = (answer, before) => {
    const note = claimNote(before, values.claim_id)
    if (note !== null) answer.claim_note = note
    const replaced = replacedNote(before, patch)
    if (replaced !== null) answer.replaced_note = replaced
    if (fix !== null) answer.countermeasure_note = FIXED_WITHOUT_PR_NOTE
    return answer
  }

  const hasClusterKeys = values.card_keys !== undefined
  const archiveFriction = values.archive_friction === true
  if (values.archive_friction !== undefined && typeof values.archive_friction !== "boolean") {
    return { status: "refused", result: "invalid_patch" }
  }
  if (hasClusterKeys) {
    if (!Array.isArray(values.card_keys) || values.card_keys.length > MAX_BATCH_KEYS || values.card_keys.some((k) => typeof k !== "string" || k.trim() === "")) {
      return { status: "refused", result: "invalid_patch" }
    }
    if (patch.state === "open") return { status: "refused", result: "invalid_patch" }
  }
  if (archiveFriction && patch.state === "open") return { status: "refused", result: "invalid_patch" }

  // Ordinary single-card path without cluster batching or friction archiving (preserves exact existing response shape).
  if ((!hasClusterKeys || values.card_keys.length === 0) && !archiveFriction) {
    const { result, commit, left_alone: leftAlone, route_around: routeAround } = await writeCardCommitted({
      deskRoot,
      personPrefix: prefix,
      message: (written) => withFix(messageFor("update")(written)),
      spawnGit,
      schedulePush,
      write: () => updateCard({ deskRoot, personPrefix: prefix, key: values.key, patch, now }),
    })
    if (result.result !== "updated") {
      return withCommit({ status: "refused", result: result.result, ...(result.result === "invalid_move" ? { next: result.allowed.length === 0 ? MOVE_FIRST.settled : MOVE_FIRST.verifying } : {}) }, commit, result.set_aside, leftAlone, routeAround)
    }
    record(search, prefix, result.file_name)
    return withCommit(withNotes({ status: "updated", state: result.card.state }, [result.before]), commit, result.set_aside, leftAlone, routeAround)
  }

  // Cluster batch / friction-archiving path: update all target cards in one call.
  const batchKeys = hasClusterKeys ? values.card_keys : [values.key]
  const verb = patch.state === "shipped" ? "ship" : "close"
  if (!archiveFriction) {
    const { result, commit, left_alone: leftAlone, route_around: routeAround } = await writeCardCommitted({
      deskRoot,
      personPrefix: prefix,
      // A refused batch still commits a card an earlier write left uncommitted.
      message: (written) => written.result === "updated" ? withFix(`improvement: batch ${verb} ${written.updated_keys.length} card(s)`) : "improvement: save cards changed earlier",
      spawnGit,
      schedulePush,
      write: () => updateCardsBatch({ deskRoot, personPrefix: prefix, leadKey: values.key, keys: batchKeys, patch, now }),
    })
    if (result.result === "no_change") return { status: "no_change", skipped_keys: result.skipped }
    if (result.result !== "updated") {
      const refused = { status: "refused", result: result.result }
      if (result.key) refused.key = result.key
      return withCommit(refused, commit, result.set_aside, leftAlone, routeAround)
    }
    for (const file of result.files) search?.noteChange(deskRelativePath(deskRoot, file))
    const answer = withNotes({ status: "updated", state: patch.state, updated_keys: result.updated_keys }, result.before)
    if (result.skipped.length > 0) answer.skipped_keys = result.skipped
    return withCommit(answer, commit, result.set_aside, leftAlone, routeAround)
  }

  // Cluster batch + single-motion friction archiving in ONE atomic git commit.
  const written = await updateCardsBatch({ deskRoot, personPrefix: prefix, leadKey: values.key, keys: batchKeys, patch, now })
  if (written.result === "no_change") return { status: "no_change", skipped_keys: written.skipped }
  if (written.result !== "updated") {
    const refused = { status: "refused", result: written.result }
    if (written.key) refused.key = written.key
    return refused
  }
  const cardRelPaths = written.files.map((abs) => deskRelativePath(deskRoot, abs))
  for (const rel of cardRelPaths) search?.noteChange(rel)

  const updatedKeySet = new Set(written.updated_keys)
  const linkedIssueIds = new Set()
  for (const updatedCard of written.cards) {
    for (const ref of cardGithubRefs(updatedCard)) linkedIssueIds.add(ref.id)
  }
  const scanned = await scanOpenFriction({ deskRoot, personPrefix: prefix })
  const matchingRefs = scanned.entries
    .filter((entry) => (
      (entry.card_key !== null && updatedKeySet.has(entry.card_key))
      || entry.linked_urls.some((ref) => linkedIssueIds.has(ref.id))
    ))
    .map((entry) => ({ path: entry.path, index: entry.index, hash: entry.hash }))

  const commitMsg = withFix(`improvement: ${verb} ${written.updated_keys.length} card(s)${matchingRefs.length > 0 ? ` and archive ${matchingRefs.length} friction entry/entries` : ""}`)
  const statusLine = patch.state === "shipped"
    ? `shipped in ${patch.countermeasure} (awaiting verification).`
    : `closed (${patch.close_reason})${fix === null ? "" : `: ${fix}`}.`

  let archivedCount = 0
  let commitOutcome = "committed"
  let routeAround = null
  let frictionArchiveNote = null

  if (matchingRefs.length > 0) {
    const archived = await archiveFrictionEntries({
      deskRoot,
      personPrefix: prefix,
      targets: matchingRefs,
      statusTextFor: () => statusLine,
      spawnGit,
      schedulePush,
      commit: true,
      extraCommitPaths: cardRelPaths,
      commitMessage: commitMsg,
      search,
    })
    if (archived.status === "refused") {
      frictionArchiveNote = archived.result
      ;({ commitOutcome, routeAround } = commitCardsOnly({
        deskRoot,
        cardRelPaths,
        commitMessage: withFix(`improvement: ${verb} ${written.updated_keys.length} card(s)`),
        spawnGit,
        schedulePush,
      }))
    } else {
      archivedCount = archived.archived_count
      if (typeof archived.commit === "object") {
        commitOutcome = "commit_failed"
        routeAround = archived.commit.route_around
      } else {
        commitOutcome = archived.commit
      }
    }
  } else {
    ;({ commitOutcome, routeAround } = commitCardsOnly({ deskRoot, cardRelPaths, commitMessage: commitMsg, spawnGit, schedulePush }))
  }

  const answer = withNotes({
    status: "updated",
    state: patch.state,
    updated_keys: written.updated_keys,
    archived_entries: archivedCount,
  }, written.before)
  if (written.skipped.length > 0) answer.skipped_keys = written.skipped
  if (frictionArchiveNote !== null) answer.friction_archive = frictionArchiveNote
  return withCommit(answer, commitOutcome, written.set_aside, 0, routeAround)
}

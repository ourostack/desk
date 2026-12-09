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
import { cardKey, openImprovement, claimNext, updateCard, updateCardsBatch, readCards, MAX_CARD_FILES, MAX_BATCH_KEYS } from "../desk/improvement-cards.js"
import { writeCardCommitted, cardCommitMessage, stageAndCommitFiles } from "./_card-commit.js"
import { isGitRepository } from "../util/git-stage.js"
import { schedulePush as schedulePushDefault } from "../runtime/sync-worker.js"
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
  claim_held: "This machine already holds a live claim; finish or release that card first.",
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
 * `title` is never accepted (refused `title_not_allowed`): the library builds every title.
 */
export async function improvement_open({ deskRoot, input, person = null, search, now, spawnGit, schedulePush }) {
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
    personPrefix: prefix,
    message: messageFor("open"),
    spawnGit,
    schedulePush,
    write: () => openImprovement({
      deskRoot, personPrefix: prefix, key, source: values.source, title: values.title,
      evidence: values.evidence ?? [], plugin: values.plugin ?? "desk", signal: values.signal ?? null, now,
    }),
  })
  record(search, prefix, result.file_name)
  const answer = { status: OPENED.has(result.result) ? "ok" : "refused", result: result.result }
  if (result.file_name) answer.file_name = result.file_name
  return withCommit(answer, commit, result.set_aside, leftAlone, routeAround)
}

/**
 * improvement_next({ session?, autonomous?, cluster_id? }) -> { status: "claimed", card, claim_id, authority, cluster? } | { status: <code>, meaning }
 * The codes are the keys of NEXT_REFUSALS, plus the library's own (`invalid_session`, `unreadable_folder`, `lock_busy`,
 * `invalid_location`). Headless evaluator sessions (`DESK_FACTORY_HEADLESS`) are always refused; unattended/scheduled
 * maintenance sessions are permitted when authorized via `DESK_AUTONOMOUS_DRAIN=1` or desk opt-in
 * (`_meta/friction-drain.json` `autonomous_drain: true` with `autonomous: true`), while preserving cluster-level claim
 * exclusion under `_meta/.improvement.lock`.
 */
export async function improvement_next({ deskRoot, input, person = null, search, env = process.env, now, spawnGit, schedulePush }) {
  const values = input ?? {}
  if (isHeadlessFactorySession(env)) return { status: "noninteractive", meaning: NEXT_REFUSALS.noninteractive }
  const prefix = prefixOf(deskRoot, person)
  if (isNoninteractive(env) && !isAutonomousDrainAuthorized({ deskRoot, personPrefix: prefix, env, autonomous: values.autonomous === true })) {
    return { status: "noninteractive", meaning: NEXT_REFUSALS.noninteractive }
  }
  const clusterId = typeof values.cluster_id === "string" && values.cluster_id.trim() !== "" ? values.cluster_id.trim() : null

  // Compute cluster membership locally so (a) `cluster_id` claims only within that cluster and refuses if ANY card in
  // the cluster holds a live claim, and (b) ordinary claims avoid colliding with another machine's active cluster drain.
  let candidateKeys
  let excludeKeys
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
      // Exclude unclaimed sibling cards belonging to a cluster that already has a live claim.
      const contested = new Set()
      for (const c of clustered.clusters) {
        if (c.has_live_claim && c.card_keys.length > 1) {
          for (const key of c.card_keys) contested.add(key)
        }
      }
      if (contested.size > 0) excludeKeys = [...contested]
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
    write: () => claimNext({ env, deskRoot, personPrefix: prefix, now, session: values.session, candidateKeys, excludeKeys }),
  })
  if (result.result !== "claimed") {
    const answer = { status: result.result }
    if (NEXT_REFUSALS[result.result]) answer.meaning = NEXT_REFUSALS[result.result]
    if (result.result === "claim_held") answer.key = result.key
    if (clusterId !== null) answer.cluster_id = clusterId
    return withCommit(answer, commit, result.set_aside, leftAlone, routeAround)
  }
  record(search, prefix, result.file_name)
  const { key, source, title, evidence, state, plugin, signal, countermeasure, kaizen_url: kaizenUrl, recurrences, reopened, checks_run: checksRun } = result.card
  const card = { key, source, title, evidence, state, plugin, signal, countermeasure, kaizen_url: kaizenUrl, recurrences, reopened, checks_run: checksRun }
  const answer = { status: "claimed", card, claim_id: result.claim_id, authority: AUTHORITY }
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

// What the holder of a claim may do, as the library patch it means; null when the input asks for something else.
function holderPatch(values) {
  const { state, countermeasure, close_reason: reason } = values
  if (countermeasure !== undefined && (state === undefined || state === "shipped") && reason === undefined) return { state: "shipped", countermeasure }
  if (state === "open" && countermeasure === undefined && reason === undefined) return { state: "open" }
  if (state === "closed_unverified" && countermeasure === undefined && AGENT_CLOSE_REASONS.includes(reason)) return { state, close_reason: reason }
  return null
}

/**
 * improvement_update({ key, claim_id, state?, countermeasure?, close_reason?, card_keys?, archive_friction? })
 * -> { status: "updated", state, ... } | { status: "refused", result }
 * Allowed for the holder of the card's claim: ship (`countermeasure`, with `state` "shipped" or omitted), release
 * (`state: "open"`) and close (`state: "closed_unverified"` with a `close_reason` from AGENT_CLOSE_REASONS).
 * Pass `card_keys` to ship or close an entire cluster of related cards in ONE atomic desk commit alongside the claimed
 * lead `key`; pass `archive_friction: true` to also mark & archive matching open friction entries in the same commit.
 */
export async function improvement_update({ deskRoot, input, person = null, search, now, spawnGit = spawnSync, schedulePush = schedulePushDefault }) {
  const values = input ?? {}
  const prefix = prefixOf(deskRoot, person)
  const patch = holderPatch(values)
  if (patch === null) return { status: "refused", result: "invalid_patch" }
  if (typeof values.key !== "string" || typeof values.claim_id !== "string") return { status: "refused", result: "not_your_claim" }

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

  const held = await readCards({ deskRoot, personPrefix: prefix, limit: MAX_CARD_FILES })
  if (held.unreadable) return { status: "refused", result: "unreadable_folder" }
  const card = held.cards.find((candidate) => candidate.key === values.key)
  if (!card) return { status: "refused", result: "not_found" }
  if (card.state !== "claimed" || card.claim?.claim_id !== values.claim_id) return { status: "refused", result: "not_your_claim" }

  // Ordinary single-card path without cluster batching or friction archiving (preserves exact existing response shape).
  if ((!hasClusterKeys || values.card_keys.length === 0) && !archiveFriction) {
    const { result, commit, left_alone: leftAlone, route_around: routeAround } = await writeCardCommitted({
      deskRoot,
      personPrefix: prefix,
      message: messageFor("update"),
      spawnGit,
      schedulePush,
      write: () => updateCard({ deskRoot, personPrefix: prefix, key: values.key, claim_id: values.claim_id, patch, now }),
    })
    if (result.result !== "updated") {
      return withCommit({ status: "refused", result: result.result }, commit, result.set_aside, leftAlone, routeAround)
    }
    record(search, prefix, result.file_name)
    return withCommit({ status: "updated", state: result.card.state }, commit, result.set_aside, leftAlone, routeAround)
  }

  // Cluster batch / friction-archiving path: update all target cards atomically under `_meta/.improvement.lock`.
  const batchKeys = hasClusterKeys ? values.card_keys : [values.key]
  if (!archiveFriction) {
    const { result, commit, left_alone: leftAlone, route_around: routeAround } = await writeCardCommitted({
      deskRoot,
      personPrefix: prefix,
      message: (written) => `improvement: batch ${patch.state === "shipped" ? "ship" : "close"} ${(written.updated_keys ?? []).length} card(s)`,
      spawnGit,
      schedulePush,
      write: () => updateCardsBatch({ deskRoot, personPrefix: prefix, leadKey: values.key, claim_id: values.claim_id, keys: batchKeys, patch, now }),
    })
    if (result.result !== "updated") {
      const refused = { status: "refused", result: result.result }
      if (result.key) refused.key = result.key
      return withCommit(refused, commit, result.set_aside, leftAlone, routeAround)
    }
    for (const file of result.files ?? []) search?.noteChange(deskRelativePath(deskRoot, file))
    const answer = { status: "updated", state: patch.state, updated_keys: result.updated_keys }
    if (Array.isArray(result.skipped) && result.skipped.length > 0) answer.skipped_keys = result.skipped
    return withCommit(answer, commit, result.set_aside, leftAlone, routeAround)
  }

  // Cluster batch + single-motion friction archiving in ONE atomic git commit.
  const written = await updateCardsBatch({ deskRoot, personPrefix: prefix, leadKey: values.key, claim_id: values.claim_id, keys: batchKeys, patch, now })
  if (written.result !== "updated") {
    const refused = { status: "refused", result: written.result }
    if (written.key) refused.key = written.key
    if (written.set_aside) refused.set_aside = written.set_aside
    return refused
  }
  const cardRelPaths = [
    ...(written.files ?? []),
    ...(written.set_aside_files ?? []),
  ].map((abs) => deskRelativePath(deskRoot, abs))
  for (const rel of cardRelPaths) search?.noteChange(rel)

  const updatedKeySet = new Set(written.updated_keys)
  const linkedIssueIds = new Set()
  for (const updatedCard of written.cards) {
    for (const ref of cardGithubRefs(updatedCard)) linkedIssueIds.add(ref.id)
  }
  const scanned = await scanOpenFriction({ deskRoot, personPrefix: prefix })
  const matchingRefs = scanned.unreadable
    ? []
    : scanned.entries
      .filter((entry) => (
        (entry.card_key !== null && updatedKeySet.has(entry.card_key))
        || entry.linked_urls.some((ref) => linkedIssueIds.has(ref.id))
      ))
      .map((entry) => ({ path: entry.path, index: entry.index, hash: entry.hash }))

  const verb = patch.state === "shipped" ? "ship" : "close"
  const commitMsg = `improvement: ${verb} ${written.updated_keys.length} card(s)${matchingRefs.length > 0 ? ` and archive ${matchingRefs.length} friction entry/entries` : ""}`
  const statusLine = patch.state === "shipped"
    ? `shipped in ${patch.countermeasure} (awaiting verification).`
    : `closed (${patch.close_reason}).`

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
      archiveTheme: written.cards[0]?.plugin ?? "cluster",
      now,
      spawnGit,
      schedulePush,
      commit: true,
      extraCommitPaths: cardRelPaths,
      commitMessage: commitMsg,
      search,
    })
    if (archived.status === "refused") {
      frictionArchiveNote = archived.result
      if (isGitRepository(deskRoot, spawnGit)) {
        const err = stageAndCommitFiles(deskRoot, cardRelPaths, `improvement: ${verb} ${written.updated_keys.length} card(s)`, spawnGit, deskRoot)
        if (err) {
          commitOutcome = err.status === "failed" ? "commit_failed" : "commit_unknown"
          routeAround = err.route_around ?? null
        } else {
          schedulePush({ root: deskRoot })
        }
      } else {
        commitOutcome = "not_git"
      }
    } else {
      archivedCount = archived.archived_count
      if (archived.commit && typeof archived.commit === "object") {
        commitOutcome = "commit_failed"
        routeAround = archived.commit.route_around ?? null
      } else {
        commitOutcome = archived.commit ?? "committed"
      }
    }
  } else if (!isGitRepository(deskRoot, spawnGit)) {
    commitOutcome = "not_git"
  } else {
    const err = stageAndCommitFiles(deskRoot, cardRelPaths, commitMsg, spawnGit, deskRoot)
    if (err) {
      commitOutcome = "commit_failed"
      routeAround = err.route_around ?? null
    } else {
      schedulePush({ root: deskRoot })
    }
  }

  const answer = {
    status: "updated",
    state: patch.state,
    updated_keys: written.updated_keys,
    archived_entries: archivedCount,
  }
  if (Array.isArray(written.skipped) && written.skipped.length > 0) answer.skipped_keys = written.skipped
  if (frictionArchiveNote !== null) answer.friction_archive = frictionArchiveNote
  return withCommit(answer, commitOutcome, written.set_aside, 0, routeAround)
}

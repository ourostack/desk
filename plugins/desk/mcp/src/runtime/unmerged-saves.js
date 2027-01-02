// A save that went out as a publication pull request is not on the desk's main until that PR merges. This module keeps the
// record of those PRs (in the desk's sync status, so every session on the desk and `drains status` read the same one), says
// loudly which of them has been waiting past ten minutes, and settles them: a PR whose changes are already on main is closed
// as superseded with the evidence, a PR that conflicts with main is rebuilt on the newest main and published again (append-only
// logs and cards merge), a conflict in the content itself stays open and is named with its files, and every open desk/publish/*
// PR of the repository that conflicts is found and settled even when this machine never recorded it.

import { spawnSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { isDeepStrictEqual } from "node:util"

import { localMember } from "../desk/crew-member.js"
import { crewWorkspace } from "../desk/crew-roster.js"
import { ghLogins } from "../desk/gh-logins.js"
import { readToolCommits } from "../util/tool-commits.js"
import { defaultBranchForPublication } from "../util/main-publish.js"
import { crewHistoryHeld, deliveryPaths, removeWorktree, replay, runner, unreadDate, upstreamOf } from "./deliver.js"
import { oldCopyWords } from "./checkout-words.js"
import { resolveDeskStateDir } from "./last-start.js"
import { batchPaths, confirmedUnpublishedError, MAX_PR_COMMITS, publicationDifferences, publicationPolicy, publicationRecovery, publishedChangesMatch, publishPullRequest, repository } from "./pr-publication.js"
import { redactCredentialLikeText } from "../util/redact.js"
import { ghEnvFor, runGhFor } from "./remote-identity.js"
import { ghLoopEnv } from "./gh-loop.js"
import { allSyncWarnings, missingIsAbsence, readCheckedObject, readSyncStatus, readSyncWarnings, recordOldCopies, syncStatusPath, syncStatusState, updateSyncStatus, updateSyncWarnings } from "./sync-worker.js"
import { assertNotRealStateUnderTest } from "./test-state-guard.js"

const STUCK_AFTER_MS = 10 * 60 * 1000
const OBJECT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u
const KEY = "unmerged_saves"
const PENDING_ISOLATIONS_KEY = "pending_isolations"
const MAX_PENDING_ISOLATIONS = 8
const NETWORK_TIMEOUT_MS = 60_000

const entries = (record) => (Array.isArray(record?.[KEY]) ? record[KEY].filter((save) => typeof save?.url === "string" && typeof save.since === "string") : [])

const local = { GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1" }
const failed = read => read.status !== 0 || read.error || read.signal || read.stderr

// Compare whole changes (including the old bytes, modes and paths). Patch IDs
// ignore whitespace and a single upstream patch can hide several local copies.
function crewChanges(git, base, tip, all = false) {
  const log = git(["log", "--first-parent", all ? "--diff-merges=first-parent" : "--no-merges", "--no-show-signature", "--format=%H", "--raw",
    "--no-abbrev", "--no-renames", "--no-relative", "--ignore-submodules=none", "-z", `${base}..${tip}`], undefined, local)
  const fields = log.stdout.split("\0")
  if (failed(log) || fields.pop() !== "" || log.stdout.includes("\uFFFD")) return null
  const changes = new Map()
  for (let i = 0; i < fields.length;) {
    const id = fields[i++]
    if (!OBJECT_ID.test(id) || changes.has(id)) return null
    const files = []
    const start = i
    while (i < fields.length && !OBJECT_ID.test(fields[i])) {
      const entry = /^\n?:([0-7]{6}) ([0-7]{6}) ([0-9a-f]+) ([0-9a-f]+) [ADMT]$/u.exec(fields[i++])
      const file = fields[i++]
      if (!entry || !file || entry[3].length !== tip.length || entry[4].length !== tip.length) return null
      files.push({ file, before: entry[1] + entry[3], after: entry[2] + entry[4] })
    }
    changes.set(id, { files, patch: fields.slice(start, i).join("\0") })
  }
  return changes
}

// A log cut off at a complete NUL record can turn a repeated patch into a
// unique match. Check the commit order and every path independently.
function upstreamChanges(git, base, tip) {
  const changes = crewChanges(git, base, tip)
  const range = `${base}..${tip}`
  const scope = ["--first-parent", "--no-merges"]
  const commits = git(["rev-list", ...scope, range], undefined, local)
  if (!changes || failed(commits) || commits.stdout !== [...changes.keys()].map(id => `${id}\n`).join("")) return null
  const paths = git(["log", ...scope, "--format=", "--no-show-signature", "--name-only", "--no-renames",
    "--no-relative", "--ignore-submodules=none", "-z", range], undefined, local)
  const expected = [...changes.values()].flatMap(change => change.files.map(item => `${item.file}\0`)).join("")
  return !failed(paths) && paths.stdout === expected ? changes : null
}

function uncertainChanges(ours, theirs, known, differences) {
  const positions = new Map()
  let position = 0
  for (const { patch } of theirs.values()) positions.set(patch, positions.has(patch) ? -1 : position++)
  const uncertain = new Set(differences)
  const unmatched = new Set()
  const seen = new Map()
  let last = -1
  // Both logs run newest first. A restored file can hide a local edit and
  // its undo even when every tool id is present and the final trees match.
  for (const [id, { files, patch }] of ours) {
    for (const { file, before, after } of files) {
      if (!seen.has(file)) seen.set(file, new Set())
      if (seen.get(file).add(after).has(before)) uncertain.add(file)
    }
    if (!known.has(id)) {
      const index = positions.get(patch)
      if (index > last) last = index
      else unmatched.add(id)
    }
  }
  const commits = []
  for (const [id, { files }] of ours) if (unmatched.has(id) || files.some(({ file }) => uncertain.has(file))) commits.push(id)
  for (const id of unmatched) for (const { file } of ours.get(id).files) uncertain.add(file)
  return { commits, files: [...uncertain], missingProof: unmatched.size > 0 }
}

function localChanges(git, base, head, commits) {
  const ours = crewChanges(git, base, head)
  const paths = batchPaths(git, base, head)
  if (!ours || ours.size !== commits.size || [...commits].some(id => !ours.get(id)?.files.length) ||
      !paths || paths.join("\0") !== [...ours.values()].flatMap(change => change.files.map(item => item.file)).join("\0")) return null
  return { ours, paths }
}

const hold = detail => ({ state: "diverged", reason: "publication_unverified", detail })

// Only the private replay can attest to a resolution. Bind its inputs and
// actual tree changes to the Git object *before* it leaves the machine. A
// commit message from another checkout never grants that authority.
const replayRefs = "refs/desk/crew-replays/"
const replayRef = ({ onto, head, commits, empty, files, reservation, direct }) => replayRefs +
  createHash("sha256").update(JSON.stringify([onto, head, commits, empty, files, reservation, ...(direct ? ["direct"] : [])])).digest("hex")

function replayPins(git) {
  const read = git(["for-each-ref", "--format=%(refname) %(objectname) %(symref)", replayRefs], undefined, local)
  return new Set(failed(read) ? [] : read.stdout.split("\n"))
}

const pinned = (pins, batch) => pins.has(`${replayRef(batch)} ${batch.head} `)

function batchFiles(picks) {
  const files = new Map()
  for (const pick of [...picks.values()].reverse()) {
    for (const { file, before, after } of pick.files) {
      files.set(file, { file, before: files.get(file)?.before ?? before, after })
    }
  }
  return files
}

export function pinCrewReplay(git, onto, built, { commits = built.replayed, empty = built.empty, direct = false } = {}) {
  const picks = crewChanges(git, onto, built.head)
  const paths = batchPaths(git, onto, built.head)
  if (!picks || !paths || picks.size + empty.length !== commits.length ||
      paths.join("\0") !== [...picks.values()].flatMap(pick => pick.files.map(item => item.file)).join("\0")) return null
  const files = batchFiles(picks)
  const batch = { onto, head: built.head, commits, empty, files: [...files.values()], reservation: randomUUID(), ...(direct ? { direct } : {}) }
  git(["update-ref", "--no-deref", replayRef(batch), built.head, "0".repeat(built.head.length)], undefined, local)
  return pinned(replayPins(git), batch) ? batch : null
}

export function retireCrewReplays(git, batches) {
  const refs = new Map(batches.map(batch => [replayRef(batch), batch.head]))
  if (refs.size) git(["update-ref", "--no-deref", "--stdin"], undefined, local,
    [...refs].map(([ref, id]) => `delete ${ref} ${id}\n`).join(""))
}

// A reservation or its merge can change without moving either Git tip.
// Bind the count to the whole checkpoint without storing a second copy.
export function crewCountSource(delivery, { head, target }, count) {
  return createHash("sha256").update(JSON.stringify([head, target, count, delivery])).digest("hex")
}

function crewTail({ git, checkpoint, countingOpen, changes, theirs, receipt, head, target, known, proof }) {
  const token = `${head}:${target}`
  const batches = checkpoint ? checkpoint.batches : []
  const invalid = hold("Git could not verify which local saves reached the published Crew branch")
  if (!Array.isArray(batches) || (checkpoint && (checkpoint.commits || !changes.ours.has(checkpoint.head)))) return invalid
  const candidate = checkpoint?.candidate
  const proven = candidate && !countingOpen ? [...batches, candidate] : batches
  // One bounded walk, including merge commits, for every prior batch.
  const history = proven.length ? crewChanges(git, receipt.merge, target, true) : theirs
  if (!history) return invalid
  const pins = proven.length && replayPins(git)
  const order = new Map([[receipt.merge, 0]])
  for (const id of [...history.keys()].reverse()) order.set(id, order.size)
  // A direct push can only advance the branch to this exact object. After a
  // lost reply, verify it in fetched history, even if later edits replaced
  // every byte. A missing log row alone cannot authorize another replay.
  let retry
  if (candidate?.direct && !candidate.merge) {
    if (!pinned(pins, candidate) || !order.has(candidate.onto)) return invalid
    if (order.has(candidate.head)) {
      proven[proven.length - 1] = { ...candidate, merge: candidate.head }
      proof.confirmed = candidate.head
    } else {
      const fork = git(["merge-base", candidate.head, target], undefined, local)
      if (failed(fork) || fork.stdout.trim() !== candidate.onto) return invalid
      retry = proven.pop()
    }
  }
  const done = new Map()
  const sources = [...changes.ours.keys()]
  const covered = new Set(sources.slice(sources.indexOf(checkpoint?.head)))
  let previous = receipt.merge
  for (const batch of proven) {
    if (!batch || !pinned(pins, batch) || !(order.get(previous) <= order.get(batch.onto)) ||
        !(batch.head === batch.onto ? batch.merge === batch.onto : order.get(batch.onto) < order.get(batch.merge))) return invalid
    if (batch.head !== batch.merge) {
      if (batch.direct) return invalid
      const merged = new Map(history.get(batch.merge)?.files.map(item => [item.file, item.after]))
      if (!batch.files.length || batch.files.some(({ file, after }) => merged.get(file) !== after)) return invalid
    }
    for (const id of batch.commits) {
      if (!covered.delete(id)) return invalid
      done.set(id, batch.merge)
    }
    previous = batch.merge
  }

  // A hand-published change must follow the last publication already known
  // for an older save. An earlier add/remove pair cannot prove a new add.
  const matches = new Map()
  for (const [id, { patch }] of theirs) {
    matches.set(patch, matches.has(patch) ? null : id)
  }
  const pending = []
  const files = new Set()
  let lower = receipt.merge
  let ambiguous = false
  const overlaps = new Set()
  for (const [id, { patch, files: touched }] of [...changes.ours].reverse()) {
    const match = done.get(id) ?? matches.get(patch)
    if (done.has(id) || order.get(match) > order.get(lower)) {
      if (order.get(match) > order.get(lower)) lower = match
      for (const { file } of touched) if (files.has(file)) overlaps.add(file)
      continue
    }
    if (match !== undefined || !known.has(id)) ambiguous = true
    pending.push(id)
    for (const item of touched) files.add(item.file)
  }
  if (countingOpen) return { waiting: pending.length }
  if (!pending.length) return "published"
  const recovery = { commits: [...pending].reverse(), files: [...files], token: retry ? undefined : token }
  const listed = git(["rev-list", "--right-only", "--cherry-pick", "--no-merges", `${target}...${head}`], undefined, local)
  const waiting = new Set(listed.stdout.split("\n"))
  if (ambiguous || failed(listed) || pending.some(id => !waiting.has(id)))
    return { ...hold("Some later Crew saves lack a tool record or a unique publication order"), recovery }
  const safe = pending.filter(id => {
    const touched = changes.ours.get(id).files
    if (!touched.some(({ file }) => overlaps.has(file))) return true
    for (const { file } of touched) overlaps.add(file)
    return false
  })
  if (!safe.length) return { ...hold("A later published edit overlaps an earlier save. Review the earlier save before retrying"), recovery }
  if (retry?.onto === target) {
    const eligible = new Set(safe)
    if (retry.commits.some(id => !eligible.has(id) || !covered.has(id))) return invalid
  }
  return { state: "diverged", pending: safe, waiting: pending.length, prefix: receipt, batches: proven, checkpoint, retry, recovery: { ...recovery, unpublished: !overlaps.size } }
}

// A squash leaves all the original ids on this side of the fork. Walk the *whole* local
// chain, including commits that cherry-pick would omit, before replacing that history.
export function publishedCrewBatch({ root, env, git, head, target, branch, delivered, inspectOnly, proof = {}, isolationTip }) {
  const fork = git(["merge-base", head, target], undefined, local)
  const base = fork.stdout.trim()
  if (failed(fork) || !OBJECT_ID.test(base)) return hold("The Crew branches have no verified common ancestor; check their history with git merge-base HEAD '@{upstream}'")
  if (base === target) return "local"
  const record = readCheckedObject(syncStatusPath({ root, env }))
  const status = record.value
  if (record.state === "unreadable") return hold("Desk could not read the Crew sync record")
  const checkpoint = status?.crew_delivery
  const countingOpen = inspectOnly && checkpoint?.candidate && !checkpoint.candidate.direct && Array.isArray(status.unmerged_saves) &&
    status.unmerged_saves.length === 1 && status.unmerged_saves[0]?.head === checkpoint.candidate.head
  const quarantine = status?.quarantine
  // A partial publication cannot authorize checkout recovery. For the same
  // local head, count the unsent saves at the checkpoint or after a proved release.
  if (inspectOnly && quarantine?.base_head === head && OBJECT_ID.test(quarantine.remote_tip) &&
      (status.unmerged_saves == null || (Array.isArray(status.unmerged_saves) && status.unmerged_saves.length === 0)) &&
      Array.isArray(quarantine.withheld_commits) && Array.isArray(quarantine.skipped_commits)) {
    const receipts = status.pending_isolations ?? []
    if (Array.isArray(receipts) && receipts.every(entry => OBJECT_ID.test(entry?.candidate) && OBJECT_ID.test(entry.onto) &&
      OBJECT_ID.test(entry.base_head) && Array.isArray(entry.delivered) && entry.released_paths?.length &&
      git(["merge-base", "--is-ancestor", entry.base_head, head], undefined, local).status === 0)) {
      const tips = receipts.map(entry => isolationTip?.(entry))
      const current = quarantine.remote_tip === target || tips.some(tip =>
        tip && git(["merge-base", "--is-ancestor", quarantine.remote_tip, tip], undefined, local).status === 0)
      if (current && tips.every(Boolean)) {
        const published = new Set(receipts.flatMap(entry => entry.delivered))
        const unsent = new Set([...quarantine.withheld_commits.filter(id => !published.has(id)), ...quarantine.skipped_commits])
        if (unsent.size && [...unsent].every(id => OBJECT_ID.test(id)))
          return { state: "diverged", waiting: unsent.size }
      }
    }
  }
  // A direct isolation absent from fetched history can be retried without
  // discarding its receipt. A failed ancestry read is not proof of absence.
  const pending = status?.pending_isolations
  const unresolved = !inspectOnly && Array.isArray(pending)
    ? pending.filter(entry => !entry?.asked_at || git(["merge-base", "--is-ancestor", entry.candidate, target], undefined, local).status !== 1) : pending
  if (status?.partial_delivery || status?.quarantine ||
      [unresolved, countingOpen ? null : status?.unmerged_saves].some(list => list != null && (!Array.isArray(list) || list.length)))
    return hold("Crew publication is partial or still pending")
  const range = git(["rev-list", "--parents", `${target}..${head}`], undefined, local)
  const invalid = hold("Git could not verify one continuous line of local saves back to the common ancestor")
  if (failed(range) || !range.stdout.endsWith("\n")) return invalid
  const commits = new Set()
  let expected = head
  for (const row of range.stdout.trimEnd().split(/\r?\n/u)) {
    const [commit, parent, extra] = row.split(" ")
    if (commit !== expected || !OBJECT_ID.test(parent) || extra !== undefined || commits.has(commit)) return invalid
    commits.add(commit)
    expected = parent
  }
  if (expected !== base) return invalid
  const receipt = checkpoint?.prefix ?? status?.publication
  if (checkpoint != null && receipt == null) return hold("The Crew delivery record is missing its publication receipt")
  const source = receipt?.source_head
  if (source !== head && commits.has(source)) {
    // Prove the prefix exactly as if the next save had not happened. Its
    // receipt says nothing about delivery of any child of source_head.
    if (receipt.base !== branch || receipt.pending_checks || !OBJECT_ID.test(receipt.merge) ||
        !OBJECT_ID.test(receipt.head) || (receipt.head !== source && (commits.has(receipt.head) ||
          failed(git(["cat-file", "-e", `${receipt.head}^{commit}`], undefined, local)))) ||
        (!countingOpen && status.publication?.pending_checks)) return hold("Check the branch, merge and pending checks for the earlier Crew saves")
    const ids = [...commits]
    const cut = ids.indexOf(source)
    const prefix = verifyCrewBatch({ root, env, git, base, head: source, target, branch, delivered, receipt, commits: new Set(ids.slice(cut)) })
    if (prefix !== "published" && !prefix.recovery) return prefix
    const tail = ids.slice(0, cut)
    const changes = localChanges(git, source, head, new Set(tail))
    const theirs = upstreamChanges(git, receipt.merge, target)
    if (!changes || !theirs) return hold("Git could not list the changes after the earlier Crew publication")
    const token = `${head}:${target}`
    if (prefix.recovery) return { ...prefix, recovery: {
      token, commits: [...tail, ...prefix.recovery.commits], files: [...new Set([...changes.paths, ...prefix.recovery.files])],
    } }
    const result = crewTail({ git, checkpoint, countingOpen, changes, theirs, receipt, head, target, known: readToolCommits(root, env), proof })
    if (inspectOnly && result.retry) return hold("The previous push ended without confirmation. Run sync to check the fetched branch before retrying")
    if (checkpoint && result === "published") {
      // A direct push with a lost reply is confirmed in the same write as the count.
      const delivery = proof.confirmed ? { ...checkpoint, candidate: { ...checkpoint.candidate, merge: proof.confirmed } } : checkpoint
      proof.counted = crewCountSource(delivery, { head, target }, 0)
    }
    if (checkpoint && inspectOnly && result.waiting !== undefined) {
      result.counted = crewCountSource(checkpoint, { head, target }, result.waiting)
      result.countedTarget = target
    }
    proof.observed = status
    if (checkpoint && (result === "published" || result.recovery))
      proof.retire = [...checkpoint.batches, ...(checkpoint.candidate ? [checkpoint.candidate] : [])]
    return result
  }
  if (receipt?.head !== head && commits.has(receipt?.head))
    return hold("The publication receipt does not identify the local saves it covers")
  return verifyCrewBatch({ root, env, git, base, head, target, branch, delivered, receipt, commits })
}

function verifyCrewBatch({ root, env, git, base, head, target, branch, delivered, receipt, commits }) {
  const legacy = receipt?.pending_checks || (receipt?.head === head && !receipt.merge)
  const covered = receipt?.source_head === head
  const recorded = covered && receipt.base === branch && !legacy && OBJECT_ID.test(receipt.head)
  const exact = recorded && receipt.head === head
  if (legacy || covered || receipt?.head === head) {
    if ((receipt.base != null && receipt.base !== branch) || (receipt.head === head && receipt.source_head && !covered))
      return hold("The publication receipt names a different branch or local tip")
    if (legacy) {
      if (receipt.head !== head || receipt.merge || receipt.base !== branch)
        return hold("Pending checks do not identify this Crew checkout")
    } else {
      const merge = receipt.merge
      if (!covered || !OBJECT_ID.test(merge) || merge === base ||
          failed(git(["merge-base", "--is-ancestor", base, merge], undefined, local)) ||
          failed(git(["merge-base", "--is-ancestor", merge, target], undefined, local)))
        return hold("The recorded merge could not be verified between the common ancestor and the fetched Crew tip")
    }
  }
  const known = readToolCommits(root, env)
  for (const id of delivered) known.add(id)
  const missing = [...commits].some(id => !known.has(id))
  const tip = covered && !legacy ? receipt.merge : target
  const changes = localChanges(git, base, head, commits)
  const theirs = missing ? upstreamChanges(git, base, tip) : new Map()
  if (!changes || !theirs) return hold("Git could not list the full changes for each Crew save")
  const { ours, paths } = changes
  const touched = new Set(paths)
  const differences = publicationDifferences(git, head, tip, touched)
  // A replayed PR can have a different candidate from its recorded local
  // source. It cannot prove the ordering of later edits on its own.
  const later = !exact && tip !== target ? publicationDifferences(git, head, target, touched) : []
  if (!differences || !later) return hold("Git could not compare the saved files with the published Crew files")
  const { missingProof, ...uncertain } = uncertainChanges(ours, theirs, known, [...differences, ...later])
  const missingDetail = "Some saves lack a tool record and a unique identical change upstream"
  if (legacy) {
    // Older workers forgot the merged PR but left this flag. Require its
    // entire tree in fetched history, plus its files at today's tip.
    if (missingProof) return hold(missingDetail)
    const pending = hold("The pending publication does not match a verified Crew tree and its current files")
    if (uncertain.files.length || !publishedChangesMatch(git, base, head, target)) return pending
    const tree = git(["rev-parse", "--verify", `${head}^{tree}`], undefined, local)
    const history = git(["log", "--first-parent", "--format=%T", "--no-show-signature", `${base}..${target}`], undefined, local)
    return !failed(tree) && OBJECT_ID.test(tree.stdout.trim()) && !failed(history) && history.stdout.split(/\r?\n/u).includes(tree.stdout.trim()) ? "settled" : pending
  }
  if (!uncertain.files.length) {
    if (covered) return "published"
    // Tool records prove authorship, not publication. A squash hides intermediate
    // edits. Keep the older single-card rule only for records predating the field.
    const history = missing ? theirs : upstreamChanges(git, base, target)
    if (!history) return hold("Git could not list the full changes for each Crew save")
    if (paths.length === touched.size || (receipt === undefined && touched.size === 1)) {
      const batch = batchFiles(ours)
      const squashes = [...history.values()].filter(({ files }) =>
        files.length === batch.size && files.every(item => isDeepStrictEqual(batch.get(item.file), item)))
      if (squashes.length === 1) return "published"
    }
    if (!uncertainChanges(ours, history, new Set(), []).missingProof) return "published"
  }
  // Disjoint local saves still go through ordinary delivery.
  if (!covered && !delivered.some(id => commits.has(id))) {
    const upstream = batchPaths(git, base, target)
    if (!upstream) return hold("Git could not list the files changed on the fetched Crew branch")
    if (!upstream.some(file => touched.has(file))) return "local"
  }
  const detail = differences.length ? `Local files differ from the ${covered ? "recorded merge" : "fetched Crew files"}`
    : later.length ? "The receipt does not tie the newer upstream edits to this exact Crew tip and branch"
    : missingProof ? missingDetail : uncertain.files.length ? "A local save restores earlier file contents"
    : "The files match, but the fetched history does not verify every local save"
  const result = hold(detail)
  if (recorded) result.recovery = { ...uncertain, token: `${head}:${target}` }
  if (receipt == null) {
    // Losing the receipt changes what needs review even when both tips stay put.
    // A confirmation for a known batch must not set aside the whole local history.
    result.detail += ". Without a publication receipt, Desk cannot tell which local saves reached the Crew"
    result.recovery = { commits: [...commits], files: [...touched], token: `${head}:${target}:unverified` }
  }
  return result
}

/** Synthetic publication receipts awaiting confirmation on the upstream branch. */
export function readPendingIsolations({ root, env }) {
  const list = readSyncStatus({ root, env })?.[PENDING_ISOLATIONS_KEY]
  return Array.isArray(list) ? list.filter((entry) => entry !== null && typeof entry === "object" && OBJECT_ID.test(String(entry.candidate))) : []
}

/**
 * Durably persists a synthetic-candidate receipt BEFORE publication so a restart can verify what reached upstream.
 * Never silently evicts unresolved receipts: updating an existing candidate replaces in place; a new distinct candidate past
 * `MAX_PENDING_ISOLATIONS` fails closed (`{ ok: false, reason: "cap_full", count, limit }`) so callers stop before pushing. Never throws.
 */
export function recordPendingIsolation({ root, env, entry, attempt }) {
  const writeFailed = { ok: false, reason: "write_failed", count: 0, limit: MAX_PENDING_ISOLATIONS }
  let outcome = writeFailed
  try {
    updateSyncStatus(root, env, (current) => {
      const list = Array.isArray(current?.[PENDING_ISOLATIONS_KEY])
        ? current[PENDING_ISOLATIONS_KEY].filter((item) => item !== null && typeof item === "object" && OBJECT_ID.test(String(item.candidate)))
        : []
      const existingIdx = list.findIndex((item) => item.candidate === entry.candidate)
      if (existingIdx >= 0) {
        const next = [...list]
        const { merge, attempts } = list[existingIdx]
        next[existingIdx] = {
          ...entry, ...(merge ? { merge } : {}),
          ...(attempt ? { attempts: [...(attempts ?? []), attempt] } : attempts ? { attempts } : {}),
        }
        outcome = { ok: true }
        return { [PENDING_ISOLATIONS_KEY]: next }
      }
      if (list.length >= MAX_PENDING_ISOLATIONS) {
        outcome = { ok: false, reason: "cap_full", count: list.length, limit: MAX_PENDING_ISOLATIONS }
        return {}
      }
      outcome = { ok: true }
      return { [PENDING_ISOLATIONS_KEY]: [...list, attempt ? { ...entry, attempts: [attempt] } : entry] }
    })
  } catch {
    return writeFailed
  }
  return outcome
}

/** Removes a synthetic-candidate receipt once accounted for or confirmed not published. Never throws. */
export function clearPendingIsolation({ root, env, candidate, attempt }) {
  try {
    updateSyncStatus(root, env, (current) => {
      const list = Array.isArray(current?.[PENDING_ISOLATIONS_KEY]) ? current[PENDING_ISOLATIONS_KEY] : []
      return { [PENDING_ISOLATIONS_KEY]: list.flatMap((item) => {
        if (item?.candidate !== candidate) return [item]
        if (!attempt) return []
        if (!item.attempts?.includes(attempt)) return [item]
        const attempts = item.attempts.filter(id => id !== attempt)
        return attempts.length > 0 ? [{ ...item, attempts }] : []
      }) }
    })
  } catch { /* best effort */ }
}

/** The registry callers hand to `publishPullRequest` for the desk at `root`. */
export function savesFor({ root, env, now }) {
  return { record: (receipt) => recordUnmerged({ root, env, receipt, at: now() }), clear: (receipt) => clearUnmerged({ root, env, url: receipt.url, receipt }) }
}

// Reserve the exact replay before any push. A lost reply or process exit
// must not turn a delivered change into permission to replay an old draft.
export function bindCrewReplay(root, env, previous, next, observed) {
  try {
    const written = updateSyncStatus(root, env, current =>
      (!observed || isDeepStrictEqual(current, observed)) && isDeepStrictEqual(current.crew_delivery, previous) && (previous || isDeepStrictEqual(current.publication, next.prefix))
        ? { crew_delivery: next } : {})
    return isDeepStrictEqual(written?.crew_delivery, next) && isDeepStrictEqual(readSyncStatus({ root, env })?.crew_delivery, next)
  } catch {
    return false
  }
}

// A sync status writer can replace its entire snapshot. Keep mandatory
// pre-push evidence in an exclusive per-head file that those writers never replace.
// Only a stopped preflight writes a .ready record. Resuming must create the exclusive .checkout
// record and consume .ready before sending anything, so a timeout can never authorize a second push.
const linkedRecord = (root, env, head, pending) => `${syncStatusPath({ root, env })}.${head}.${pending ? "ready" : "checkout"}`

// Only the process that consumes .ready may send. After a crash or failed unlink, continue
// only if both names still refer to the very same receipt, never an older push's record.
export function claimSavedCheckout({ root, env, head }) {
  const ready = linkedRecord(root, env, head, true)
  const active = linkedRecord(root, env, head, false)
  assertNotRealStateUnderTest(path.dirname(ready), { env })
  try {
    linkSync(ready, active)
  } catch (error) {
    if (error.code !== "EEXIST") throw error
    const a = lstatSync(ready, { bigint: true })
    const b = lstatSync(active, { bigint: true })
    if (!a.isFile() || !a.ino || a.dev !== b.dev || a.ino !== b.ino) throw error
  }
  unlinkSync(ready)
}

// Settling a PR can remove it from unmerged_saves before its checkout has caught up.
export function rememberCheckout({ root, env, publication, checkout, pending }) {
  if (!publication || !checkout.branch) return false
  try {
    if (publication.kind === "linked") {
      const file = linkedRecord(root, env, publication.head, pending)
      assertNotRealStateUnderTest(path.dirname(file), { env })
      mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
      writeFileSync(file, JSON.stringify({ ...publication, checkout }), { flag: "wx", mode: 0o600, flush: true })
      return true
    }
    return updateSyncStatus(root, env, (current) => ({
      checkout_recoveries: { ...current.checkout_recoveries, [publication.head]: { ...publication, checkout } },
    })) !== null
  } catch { return false }
}

export function recordedPublication({ root, env, head, pending }) {
  if (!OBJECT_ID.test(head)) return null
  const linked = readCheckedObject(linkedRecord(root, env, head, pending))
  if (pending || linked.state !== "none") {
    const save = linked.value
    return save?.kind === "linked" && save.head === head && save.branch === save.checkout?.branch &&
      OBJECT_ID.test(save.parent) && OBJECT_ID.test(save.baseHead) ? save : null
  }
  const save = readSyncStatus({ root, env })?.checkout_recoveries?.[head]
  return save?.head === head && save.branch === `desk/publish/${head}` ? save : null
}

export function clearCheckout({ root, env, save, pending }) {
  if (save.kind === "linked") return unlinkSync(linkedRecord(root, env, save.head, pending))
  updateSyncStatus(root, env, (current) => {
    const { [save.head]: removed, ...remaining } = current.checkout_recoveries
    return { checkout_recoveries: remaining, [KEY]: entries(current).filter((item) => item.url !== save.url) }
  })
}

/** Notes a publication PR as waiting to merge; the first time it was noted stays its start. Never throws. */
function recordUnmerged({ root, env, receipt, at }) {
  try {
    updateSyncStatus(root, env, (current) => {
      const list = entries(current)
      if (list.some((save) => save.url === receipt.url)) return {}
      return { [KEY]: [...list, { url: receipt.url, head: receipt.head, branch: receipt.branch, base: receipt.base, since: new Date(at).toISOString(), local: true }] }
    })
  } catch {
    // The record only makes a waiting save louder; losing it never fails the save.
  }
}

/** Forgets a PR that merged or was closed. Never throws. */
function clearUnmerged({ root, env, url, receipt, closed, git }) {
  try {
    let retired
    const saved = updateSyncStatus(root, env, current => {
      retired = undefined
      const patch = { [KEY]: entries(current).filter(save => save.url !== url) }
      const delivery = current.crew_delivery
      const candidate = delivery?.candidate
      if (receipt && OBJECT_ID.test(receipt.merge)) {
        const isolated = current[PENDING_ISOLATIONS_KEY]
        if (Array.isArray(isolated) && isolated.some(item => item?.candidate === receipt.head && item.released_paths?.length > 0))
          patch[PENDING_ISOLATIONS_KEY] = isolated.map(item => item?.candidate === receipt.head ? { ...item, merge: receipt.merge } : item)
        if (current.publication?.url === url && current.publication.head === receipt.head)
          patch.publication = { ...current.publication, pending_checks: false, merge: receipt.merge }
        if (candidate && candidate.head === receipt.head)
          patch.crew_delivery = { ...delivery, candidate: { ...candidate, merge: receipt.merge } }
      } else if (closed && candidate?.head === closed && !candidate.merge) {
        retired = candidate
        patch.crew_delivery = { ...delivery, candidate: undefined }
        if (current.publication?.head === closed) patch.publication = delivery.prefix
      }
      return patch
    })
    if (retired && OBJECT_ID.test(retired.head) && pinned(replayPins(git), retired)) retireCrewReplays(git, [retired])
    return saved !== null
  } catch {
    // See recordUnmerged.
    return false
  }
}

const MAX_WARNINGS = 20

/**
 * Keeps a warning that the latest size of `url` could not be saved, in the separate warning record every owner-facing reply reads. At most
 * MAX_WARNINGS are kept; a warning past them is only counted, which is never an all-clear. A repeat for one PR replaces its entry.
 * Throws when the warning cannot be saved either; returns null when nothing was written.
 */
export function recordSizeWarning({ root, env, url, reason, at = new Date() }) {
  return updateSyncWarnings({ root, env }, (current) => {
    const rest = current.entries.filter((entry) => entry.url !== url)
    if (rest.length >= MAX_WARNINGS) return { ...current, overflow: current.overflow + 1, token: randomUUID() }
    return { ...current, entries: [...rest, { id: randomUUID(), url, at: at.toISOString(), reason: redactCredentialLikeText(String(reason)).slice(0, 200) }] }
  })
}

/**
 * Removes the warning of `url` that settlement observed (`observed` is what `readSyncWarnings` returned then), and with `rootLevel` the
 * overflow and lost-history uncertainty, only while it is still the one observed: a warning written since, at any time on any clock, stays.
 */
export function clearSizeWarnings({ root, env, observed, url, rootLevel = false }) {
  if (observed?.state !== "present") return null
  const seen = url === undefined ? undefined : observed.entries.find((entry) => entry.url === url)
  if (seen === undefined && !rootLevel) return null
  return updateSyncWarnings({ root, env }, (current) => {
    const kept = seen === undefined ? current.entries : current.entries.filter((entry) => entry.id !== seen.id)
    const clearRoot = rootLevel && current.token === observed.token && (current.overflow > 0 || current.lost)
    if (kept.length === current.entries.length && !clearRoot) return null
    return clearRoot ? { entries: kept, overflow: 0, lost: false, token: randomUUID() } : { ...current, entries: kept }
  })
}

// The warning that applies to a save: its own entry, or a root-level uncertainty (unreadable, overflowed or lost record) that may include it.
const warningFor = (record, url) => {
  if (record.state === "unreadable") return { at: null, reason: "the record of size warnings is unreadable" }
  if (record.state !== "present") return undefined
  return record.entries.find((entry) => entry.url === url) ?? (record.overflow > 0 || record.lost ? { at: null, reason: "warnings were not kept or were lost" } : undefined)
}
const withWarnings = (saves, record) => saves.map((save) => { const warning = warningFor(record, save.url); return warning === undefined ? save : { ...save, warning } })

const stuckOf = (list, at) => list.map((save) => ({ ...save, minutes: Math.floor((at - Date.parse(save.since)) / 60_000) })).filter((save) => save.minutes * 60_000 >= STUCK_AFTER_MS)

/** Whether fetched main already holds a recorded save of the desk (see `onFetchedMain`), so settling it would close its pull request. Local reads. */
export function hasSettledSave({ root, env, spawnGit = spawnSync }) {
  return entries(readSyncStatus({ root, env })).some((save) => onFetchedMain({ root, save, spawnGit }))
}

/**
 * Whether a recorded save needs background settlement now: fetched main already holds it (so settlement closes its PR), or
 * it has been waiting unconflicted past ten minutes (so boot retries qualification even with nothing new committed locally).
 * Local reads only.
 */
export function hasActionableSave({ root, env, now, spawnGit }) {
  return hasSettledSave({ root, env, spawnGit }) || stuckSaves({ root, env, now, spawnGit }).some((save) => save.conflict === undefined)
}

// Whether the fetched main already holds the save: it is an ancestor, or every path it changed has the same mode and object on main (or
// a deletion is proven absent) because the same content landed as another commit. Looser evidence is left to settlement, which closes with it. Local
// reads only; anything unreadable is "not proven", so the save stays named.
function onFetchedMain({ root, save, spawnGit }) {
  try {
    const git = runner(spawnGit, root, { originalObjects: true })
    const upstream = upstreamOf(git)
    if (upstream === null) return false
    const main = git(["rev-parse", "--verify", "--quiet", `${upstream.tracking}^{commit}`]).stdout.trim()
    if (!OBJECT_ID.test(main) || git(["cat-file", "-e", `${save.head}^{commit}`]).status !== 0) return false
    if (!failed(git(["merge-base", "--is-ancestor", save.head, main]))) return true
    return exactlyOnMain(git, save.head, main)
  } catch {
    return false
  }
}

const isConflictingPr = (pr) => pr?.mergeable === "CONFLICTING" || pr?.mergeStateStatus === "DIRTY"
const prAuthorLogin = (pr) => (typeof pr?.author?.login === "string" && pr.author.login.trim() !== "" ? pr.author.login.trim().toLowerCase() : null)

// Who owns publications for this desk checkout: in a Crew workspace, the resolved member and their roster login(s) (never a
// peer's desk or an unresolved member); on a solo desk, this machine's signed-in gh login(s) when known. Local reads only.
function ownPublicationScope({ root, env }) {
  const workspace = crewWorkspace(root)
  const member = localMember({ deskRoot: root, env, workspace })
  if (member.crew) {
    if (member.person === null) return { mode: "crew_unknown", ownLogins: new Set(), ownPrefix: null }
    const ownLogins = new Set()
    if (typeof member.identity === "string" && member.identity.trim() !== "") ownLogins.add(member.identity.trim().toLowerCase())
    for (const row of workspace.roster) {
      if (typeof row.alias === "string" && row.alias.trim().toLowerCase() === member.person.toLowerCase() &&
          typeof row.identity === "string" && row.identity.trim() !== "") {
        ownLogins.add(row.identity.trim().toLowerCase())
      }
    }
    return { mode: "crew", person: member.person, ownLogins, ownPrefix: `desks/${member.person}/` }
  }
  const ownLogins = new Set(ghLogins({ env }).map((login) => login.trim().toLowerCase()).filter(Boolean))
  return { mode: "solo", person: null, ownLogins, ownPrefix: null }
}

function prBaseCommit(git, head, main) {
  const read = git(["merge-base", main, head])
  const base = read.stdout.trim()
  return !failed(read) && OBJECT_ID.test(base) ? base : null
}

function prChangedPaths(git, head, main) {
  const base = OBJECT_ID.test(String(head)) && OBJECT_ID.test(String(main)) ? prBaseCommit(git, head, main) : null
  if (base === null) return null
  const diff = git(["diff-tree", "-r", "--name-only", "--no-renames", "-z", base, head])
  return diff.status === 0 ? diff.stdout.split("\0").filter(Boolean) : null
}

function touchesPeerDesk(files, ownPrefix) {
  return files.some((file) => file.startsWith("desks/") && !file.startsWith(ownPrefix))
}

function ownsPublication({ scope, pr, git, main }) {
  if (scope.mode === "crew_unknown") return false
  const author = prAuthorLogin(pr)
  if (scope.mode === "crew") {
    if (author !== null && !scope.ownLogins.has(author)) return false
    const files = prChangedPaths(git, pr.headRefOid, main)
    if (author === null) return files !== null && files.length > 0 && files.every((file) => file.startsWith(scope.ownPrefix))
    return files === null || !touchesPeerDesk(files, scope.ownPrefix)
  }
  return author === null || scope.ownLogins.size === 0 || scope.ownLogins.has(author)
}

function isForeignSave({ save, scope, root, spawnGit }) {
  if (save.local === true) return false
  const author = typeof save.author === "string" && save.author.trim() !== "" ? save.author.trim().toLowerCase() : null
  if (scope.mode === "crew_unknown") return save.adopted === true || author !== null
  if (scope.mode === "crew") {
    if (author !== null && !scope.ownLogins.has(author)) return true
    try {
      const git = runner(spawnGit, root, { originalObjects: true })
      const upstream = upstreamOf(git)
      const main = upstream === null ? "" : git(["rev-parse", "--verify", "--quiet", `${upstream.tracking}^{commit}`]).stdout.trim()
      const files = prChangedPaths(git, save.head, main)
      return files !== null && touchesPeerDesk(files, scope.ownPrefix)
    } catch {
      return false
    }
  }
  return author !== null && scope.ownLogins.size > 0 && !scope.ownLogins.has(author)
}

/**
 * The desk's saves still unmerged after ten minutes, oldest first, each `{ url, head, branch, base, since, minutes }`. Local read.
 * A save the fetched main already holds (even as a different commit), or a teammate's save, is not listed.
 */
export function stuckSaves({ root, env, now, spawnGit = spawnSync }) {
  const scope = ownPublicationScope({ root, env })
  return withWarnings(stuckOf(entries(readSyncStatus({ root, env })), now())
    .filter((save) => !isForeignSave({ save, scope, root, spawnGit }) && !onFetchedMain({ root, save, spawnGit })), readSyncWarnings({ root, env }))
    .sort((a, b) => Date.parse(a.since) - Date.parse(b.since))
}

/** The stuck saves of every desk on this machine, for `drains status`. Never throws. */
export function allStuckSaves({ env, now }) {
  try {
    const dir = path.join(resolveDeskStateDir({ env }), "sync")
    const found = []
    const warned = new Map(allSyncWarnings({ env }).map(({ key, record }) => [key, record]))
    for (const name of readdirSync(dir).filter((file) => file.endsWith(".status.json"))) {
      let record = null
      try { record = JSON.parse(readFileSync(path.join(dir, name), "utf8")) } catch { continue }
      found.push(...withWarnings(stuckOf(entries(record), now()), warned.get(name.slice(0, -".status.json".length)) ?? { state: "none" }))
    }
    return found.sort((a, b) => Date.parse(a.since) - Date.parse(b.since))
  } catch {
    return []
  }
}

/** Notes that a save's pull request conflicts with main (naming files and/or why automatic rebase stopped). */
function markConflict({ root, env, url, files, reason }) {
  updateSyncStatus(root, env, (current) => {
    const list = entries(current)
    const target = list.find((save) => save.url === url)
    if (target === undefined) return {}
    return { [KEY]: [...list.filter((save) => save.url !== url), { ...target, conflict: { files, ...(reason ? { reason } : {}) } }] }
  })
}

/** Clears a recorded conflict marker once GitHub reports the pull request is mergeable again. */
function clearConflict({ root, env, url }) {
  updateSyncStatus(root, env, (current) => {
    const list = entries(current)
    return { [KEY]: list.map((save) => { if (save.url !== url) return save; const { conflict: _removed, ...rest } = save; return rest }) }
  })
}

const hasConflict = (save) => save.conflict !== undefined
const conflictFiles = (save) => save.conflict?.files ?? []

// What settlement last measured of a save's size, or that it has not (yet) measured one; a missing measurement is never a normal size.
const sizeOfSave = (save) => save.size ?? { unverified: "not_measured_yet" }
export const sizeClause = (save) => {
  const size = sizeOfSave(save)
  if (save.warning !== undefined) {
    const was = Number.isInteger(size.commits) ? `the earlier count of ${size.commits} (measured ${size.at}) is historical, not current` : "no current count is known"
    const batches = typeof size.root === "string" ? `; run ${publicationRecovery(size.root)} to publish the pending work in batches of at most ${MAX_PR_COMMITS}` : ""
    return `; Desk could not save a fresh measurement of its size against its ${MAX_PR_COMMITS}-commit publication limit${save.warning.at === null ? "" : ` (${save.warning.at})`}, so ${was}${batches}`
  }
  if (size.unverified !== undefined) return `; its size against Desk's ${MAX_PR_COMMITS}-commit publication limit is not verified (${size.unverified})`
  if (!(size.commits > size.limit)) return ""
  const recovery = typeof size.root === "string" ? `; run ${publicationRecovery(size.root)} to publish the pending work in batches of at most ${size.limit}` : ""
  return `; it has ${size.commits} commits (measured ${size.at}), over Desk's ${size.limit}-commit publication limit, and GitHub lists at most 250 commits for a pull request, so a check that reads its commits cannot see all of a larger one${recovery}. Publishing batches does not rerun a check that already failed on this pull request: whoever is authorized for that check must rerun it`
}

/** One plain sentence per stuck save, naming its PR link, and the conflict or files when Desk could not merge them. */
export const stuckLine = (save) => (conflictFiles(save).length > 0
  ? `Desk save not on main after ${save.minutes} min: ${save.url} conflicts with main in ${conflictFiles(save).join(", ")}, which Desk cannot merge by itself; open the pull request, resolve the conflict and merge it`
  : hasConflict(save)
    ? `Desk save not on main after ${save.minutes} min: ${save.url} conflicts with main (DIRTY), which Desk could not rebase automatically${save.conflict.reason ? ` (${save.conflict.reason})` : ""}; open the pull request, resolve the conflict and merge it`
    : `Desk save not on main after ${save.minutes} min: ${save.url} (the pull request is still open; Desk retries qualification and merges it or hands it to the merge-when-green relay only after its checks pass)`) + sizeClause(save)

// What the owner is told about size warnings and unreadable records: null when there is nothing to say. An unreadable record is never "no saves".
function warningFields(savesState, record) {
  const kept = record.state === "present" ? record : { entries: [], overflow: 0, lost: false }
  if (savesState !== "unreadable" && record.state !== "unreadable" && kept.entries.length === 0 && kept.overflow === 0 && !kept.lost) return null
  return {
    ...(savesState === "unreadable" ? { saves_list: "unreadable" } : {}),
    ...(record.state === "unreadable" ? { warnings: "unreadable" } : {}),
    entries: kept.entries.map((entry) => ({ pr: entry.url, at: entry.at, reason: entry.reason })),
    overflow: kept.overflow,
    ...(kept.lost ? { history_lost: true } : {}),
  }
}

const warningText = (fields, root) => [
  ...(fields.saves_list === undefined ? [] : ["Desk's record of unmerged saves is unreadable, so it cannot say there are no unmerged saves"]),
  ...(fields.warnings === undefined ? [] : ["the record of size warnings is unreadable, so Desk cannot say its saves' sizes are verified"]),
  ...fields.entries.map((entry) => `${entry.pr}: its latest size measurement could not be saved (${entry.at}: ${entry.reason}), so its size against Desk's ${MAX_PR_COMMITS}-commit publication limit is unverified`),
  ...(fields.overflow > 0 ? [`${fields.overflow} more size warnings were not listed here`] : []),
  ...(fields.history_lost === true ? ["earlier warnings were lost with an unreadable record"] : []),
].join("; ") + (fields.entries.length + fields.overflow > 0 ? `; run ${publicationRecovery(root)} to publish pending work in batches of at most ${MAX_PR_COMMITS}, which does not rerun a check that already failed` : "")

const ownerWarningFields = ({ root, env }) => warningFields(syncStatusState({ root, env }), readSyncWarnings({ root, env }))

/** The sentence boot shows when size warnings or unreadable records exist for the desk at `root`, or "". Local reads only. */
export function ownerWarningNote({ root, env }) {
  const fields = ownerWarningFields({ root, env })
  return fields === null ? "" : `${warningText(fields, root)}. Tell the operator the size is unverified; do not report it as verified.`
}

/** The `drains status` lines for size warnings and unreadable records on this machine, across desks. Local reads only; never throws. */
export function ownerWarningLines({ env }) {
  const lines = []
  for (const { key, record } of allSyncWarnings({ env })) {
    if (record.state === "unreadable") lines.push(`unmerged saves: the record of size warnings${key === null ? "" : ` (${key})`} is unreadable, so sizes cannot be called verified`)
    if (record.state !== "present") continue
    // The desk's folder is recorded with the warning; one written before that was recorded names the command with a placeholder.
    const recover = record.entries.length > 0 ? `; run ${publicationRecovery(record.root ?? "<the desk folder>")} to publish pending work in batches of at most ${MAX_PR_COMMITS}, which does not rerun a check that already failed` : ""
    for (const entry of record.entries) lines.push(`unmerged save size unverified: ${entry.url}: its latest size measurement could not be saved (${entry.at}: ${entry.reason})${recover}`)
    if (record.overflow > 0) lines.push(`unmerged saves: ${record.overflow} more size warnings were not listed`)
    if (record.lost) lines.push("unmerged saves: earlier size warnings were lost with an unreadable record")
  }
  try {
    const dir = path.join(resolveDeskStateDir({ env }), "sync")
    for (const name of readdirSync(dir).filter((file) => file.endsWith(".status.json"))) {
      if (readCheckedObject(path.join(dir, name)).state === "unreadable") lines.push(`unmerged saves: a desk's status record (${name}) is unreadable, so Desk cannot say there are no unmerged saves`)
    }
  } catch (error) {
    if (error?.code !== "ENOENT" || !missingIsAbsence(path.join(resolveDeskStateDir({ env }), "sync", "x"))) lines.push("unmerged saves: the folder of status records is unreadable, so Desk cannot say there are no unmerged saves")
  }
  return lines
}

/** `reply` with the stuck saves and any size warnings named, when there are any. A reply that is not an object, or a call with no desk, is returned as it is. */
export function withStuckSaves(reply, { root, env, now }) {
  if (typeof root !== "string" || reply === null || typeof reply !== "object" || Array.isArray(reply)) return reply
  const stuck = stuckSaves({ root, env, now })
  const fields = ownerWarningFields({ root, env })
  if (stuck.length === 0 && fields === null) return reply
  const size = (save) => sizeOfSave(save)
  return {
    ...reply,
    ...(stuck.length === 0 ? {} : {
      desk_unmerged_saves: stuck.map((save) => ({
        pr: save.url,
        minutes: save.minutes,
        ...(conflictFiles(save).length > 0
          ? { conflicts: conflictFiles(save) }
          : hasConflict(save)
            ? { conflicts: [], conflict_state: "dirty", ...(save.conflict.reason ? { conflict_reason: save.conflict.reason } : {}) }
            : {}),
        ...(save.warning !== undefined
          ? { ...(Number.isInteger(size(save).commits) ? { commits: size(save).commits, limit: size(save).limit, size_measured_at: size(save).at } : {}), size_unverified: "measurement_not_saved" }
          : { ...(size(save).commits > size(save).limit ? { commits: size(save).commits, limit: size(save).limit, size_measured_at: size(save).at } : {}), ...(size(save).unverified === undefined ? {} : { size_unverified: size(save).unverified }) }),
      })),
    }),
    ...(fields === null ? {} : { desk_unmerged_warnings: fields }),
    desk_unmerged_note: [
      ...(stuck.length === 0 ? [] : [`${stuck.map(stuckLine).join("; ")}. Tell the operator this save is not merged yet; do not report it as merged.`]),
      ...(fields === null ? [] : [`${warningText(fields, root)}. Tell the operator the size is unverified; do not report it as verified.`]),
    ].join(" "),
  }
}

// The lines a save's pull request adds, and the file's text on `commit`, for the supersession check.
const FRONTMATTER_KEY = /^([A-Za-z][\w-]*):(?:\s|$)/u

// The mode, type and object of `file` in `commit`'s tree; null when the tree reads fine and has no such path; undefined when the read failed.
function treeEntry(git, commit, file) {
  const read = git(["ls-tree", "-z", commit, "--", file])
  if (failed(read)) return undefined
  const line = read.stdout.split("\0").find((entry) => entry.endsWith(`\t${file}`))
  if (line === undefined) return null
  const [mode, type, oid] = line.split("\t")[0].split(" ")
  return { mode, type, oid }
}

/**
 * Evidence that everything a pull request commit changes is already on `main`, or null. A file counts when it is the same on
 * main, when every line the commit adds is on main, or when the commit only sets frontmatter fields that a newer commit on
 * main has since set differently.
 */
function supersession(git, head, main, link) {
  const parent = prBaseCommit(git, head, main)
  if (parent === null) return null
  const changed = git(["diff-tree", "-r", "--name-only", "--no-renames", "-z", parent, head])
  const files = changed.stdout.split("\0").filter(Boolean)
  // A failed or empty read of what the commit changes is no evidence at all.
  if (failed(changed) || !changed.stdout.endsWith("\0") || files.length === 0) return null
  const time = (...args) => {
    const read = git(["log", "-1", "--format=%ct", ...args])
    return !failed(read) && /^\d+$/u.test(read.stdout.trim()) ? Number(read.stdout.trim()) : NaN
  }
  const headTime = time(head)
  const evidence = []
  for (const file of files) {
    const mainEntry = treeEntry(git, main, file)
    const headEntry = treeEntry(git, head, file)
    if (mainEntry === undefined || headEntry === undefined) return null
    // Deleted by the save: superseded only when main has it gone too, as read successfully from both trees.
    if (mainEntry === null || headEntry === null) {
      if (mainEntry === null && headEntry === null) { evidence.push(`${file} is absent on main, as the save left it`); continue }
      return null
    }
    // A mode or type change is a change even when the text is the same.
    if (mainEntry.mode !== headEntry.mode || mainEntry.type !== headEntry.type) return null
    const onMain = git(["cat-file", "blob", `${main}:${file}`])
    const onHead = git(["cat-file", "blob", `${head}:${file}`])
    if (failed(onMain) || failed(onHead)) return null
    if (onMain.stdout === onHead.stdout) { evidence.push(`${file} is identical on main (${link(file)})`); continue }
    const had = new Set(git(["cat-file", "blob", `${parent}:${file}`]).stdout.split("\n"))
    const added = onHead.stdout.split("\n").filter((line) => line.trim() !== "" && !had.has(line))
    const mainLines = onMain.stdout.split("\n")
    const missing = added.filter((line) => !mainLines.includes(line))
    if (missing.length === 0) { evidence.push(`every line the save adds to ${file} is already on main (${link(file)})`); continue }
    const newer = time(main, "--", file) > headTime
    const replaced = missing.every((line) => {
      const key = FRONTMATTER_KEY.exec(line)?.[1]
      return key !== undefined && mainLines.some((other) => FRONTMATTER_KEY.exec(other)?.[1] === key)
    })
    if (newer && replaced) { evidence.push(`${file}: the fields the save sets were set again by newer commits on main (${link(file)})`); continue }
    return null
  }
  return evidence
}

// Whether every path the save's pull request changes (across all commits since its merge-base with `main`) has on `main` the same
// mode, type and object, or is proven absent there when deleted. A failed read proves nothing.
function exactlyOnMain(git, head, main) {
  const base = prBaseCommit(git, head, main)
  if (base === null) return false
  const raw = git(["diff-tree", "-r", "--raw", "--no-renames", "-z", base, head])
  if (failed(raw) || !raw.stdout.endsWith("\0")) return false
  const fields = raw.stdout.split("\0")
  let changes = 0
  for (let at = 0; fields[at]; at += 2) {
    const [, mode, , oid, status] = fields[at].split(/[ ]/u)
    const file = fields[at + 1]
    const onMain = git(["ls-tree", "-z", main, "--", file])
    if (failed(onMain)) return false
    const entry = onMain.stdout.split("\0").find((line) => line.endsWith(`\t${file}`))
    const same = status === "D" ? entry === undefined : entry !== undefined && (entry.startsWith(`${mode} blob ${oid}\t`) || entry.startsWith(`${mode} commit ${oid}\t`))
    if (!same) return false
    changes += 1
  }
  return changes > 0
}

const short = (sha) => sha.slice(0, 12)

// The repository a gh command names: a pull request URL, or `--repo` as `<host>/<owner>/<name>`.
export function repositoryOf(args) {
  const flag = args.indexOf("--repo")
  const text = flag >= 0 ? args[flag + 1] : args.find((arg) => /^https:\/\/[^/]+\/[^/]+\/[^/]+\/pull\/\d+/u.test(arg))?.replace(/^https:\/\//u, "")
  const [host, owner, repo] = typeof text === "string" ? text.split("/") : []
  return host && owner && repo ? { host, owner, repo } : null
}

function ghRun(spawnGit, root, args) {
  const loopEnv = ghLoopEnv(process.env, "desk-settlement")
  /* istanbul ignore next -- only the real spawnSync asks gh which account can reach the repository; tests inject a fake. */
  const repo = spawnGit === spawnSync ? repositoryOf(args) : null
  const run = (env) => spawnGit("gh", args, { cwd: root, encoding: "utf8", windowsHide: true, timeout: NETWORK_TIMEOUT_MS, env })
  const about = { ...repo, env: loopEnv, spawn: spawnSync }
  // Closing posts its comment first, which needs no push access, so that one asks which account can push before it runs.
  /* istanbul ignore next -- see above. */
  const result = repo === null ? run(loopEnv) : args[1] === "close" ? run(ghEnvFor(about)) : runGhFor({ ...about, run })
  return { status: result.status, stdout: typeof result.stdout === "string" ? result.stdout : "" }
}

/** Closes a publication PR with the comment saying why, drops its branch and forgets it. Returns whether GitHub closed it. */
export function closeSaved({ spawnGit, root, env, url, comment }) {
  const closed = ghRun(spawnGit, root, ["pr", "close", url, "--delete-branch", "--comment", comment]).status === 0
  if (closed) clearUnmerged({ root, env, url, git: runner(spawnGit, root), closed: entries(readSyncStatus({ root, env })).find(save => save.url === url)?.head })
  return closed
}

const supersededComment = (main, evidence) => `Superseded: this save is already on main (${short(main)}), so this pull request is closed without merging. Evidence: ${evidence.join("; ")}.`

/** Why a publication PR that a rebuild replaced is closed: superseded when its content is on main without it, else rebuilt as `publication`. */
export const abandonedComment = ({ target, branch, publication }) => publication === undefined
  ? supersededComment(target, [`rebuilding the save on the newest ${branch} landed it directly or left nothing to add`])
  : `Rebuilt on the newest ${branch} as ${publication.url} because ${branch} moved or this pull request conflicted; this pull request is closed in its favour.`

/**
 * Settles every recorded save of the desk at `root` against the newest main (a network step; call it where a fetch is
 * expected). `patient`, for a caller nobody waits for, gives a slow answer about history minutes while a save is rebuilt. Returns `{ closed, rebased, waiting }` (PR urls), plus `errors` (a message for each size measurement that could not be saved) when there are any; never throws.
 */
export function settleSaves(options) {
  const errors = []
  try {
    const outcome = settle({ ...options, errors })
    if (errors.length === 0) delete outcome.errors
    if (outcome.merged.length === 0) delete outcome.merged
    if (outcome.pending.length === 0) delete outcome.pending
    return outcome
  } catch {
    // A settle that fails leaves the saves recorded, and named; size failures already found are still reported.
    return { closed: [], rebased: [], waiting: [], ...(errors.length === 0 ? {} : { errors }) }
  }
}

/** The line a caller of `settleSaves` writes on its stderr when a size measurement could not be saved, or "" when every one was. */
export const settlementDiagnostic = (outcome) => ((outcome?.errors ?? []).length === 0 ? "" : `[desk-mcp] unmerged saves: ${outcome.errors.join("; ")}\n`)

// A publication PR is armed by the process that opened it; one still open after this long was stranded (that process stopped, or
// its machine is gone), so any desk may take it up and finish it. Younger ones are left to their publisher.
const STRANDED_AFTER_MS = 10 * 60_000

// Open desk/publish/* pull requests against `base` owned by this person/machine that this desk never recorded (another machine's
// save, or a record lost) and that GitHub reports as conflicting (CONFLICTING/DIRTY) or open past STRANDED_AFTER_MS: recorded
// from the time they were opened, so settlement requalifies/rebases them and surfaces them only to their owner.
function adoptConflicting({ spawnGit, root, env, repo, base, known, scope, git, main }) {
  if (scope.mode === "crew_unknown") return
  const listed = ghRun(spawnGit, root, ["pr", "list", "--repo", repo.full, "--state", "open", "--base", base, "--limit", "200", "--json", "url,headRefName,headRefOid,baseRefName,mergeable,mergeStateStatus,createdAt,author"])
  for (const pr of JSON.parse(listed.stdout)) {
    if (!pr.headRefName.startsWith("desk/publish/") || known.has(pr.url)) continue
    if (!isConflictingPr(pr) && !(Date.now() - Date.parse(pr.createdAt) > STRANDED_AFTER_MS)) continue
    if (!ownsPublication({ scope, pr, git, main })) continue
    const author = prAuthorLogin(pr)
    const entry = {
      url: pr.url, head: pr.headRefOid, branch: pr.headRefName, base, since: pr.createdAt, adopted: true,
      ...(author === null ? {} : { author }),
      ...(isConflictingPr(pr) ? { conflict: { files: [] } } : {}),
    }
    updateSyncStatus(root, env, (current) => ({ [KEY]: [...entries(current), entry] }))
  }
}

/** Records what settlement measured of a save's size, replacing any earlier measurement so a failed lookup never leaves an old count looking current.
 *  A write that fails is added to `outcome.errors` and kept in the warning record, which every owner-facing reply reads; the earlier measurement
 *  then still shows the time it was taken. Returns whether the measurement was saved on a receipt that still exists. */
function recordSize({ root, env, url, size, outcome, previous }) {
  try {
    let found = false
    const written = updateSyncStatus(root, env, (current) => {
      const list = entries(current)
      if (!list.some((save) => save.url === url)) return {}
      found = true
      return { [KEY]: list.map((save) => (save.url === url ? { ...save, size } : save)) }
    })
    return written !== null && found
  } catch (error) {
    const reason = redactCredentialLikeText(String(error.message)).slice(0, 200)
    const shown = Number.isInteger(previous?.commits) ? `Desk still shows the earlier count of ${previous.commits}, measured ${previous.at}` : "no measurement is recorded, so the size stays unverified"
    let kept = false
    try { kept = recordSizeWarning({ root, env, url, reason }) !== null } catch { kept = false }
    ;(outcome.errors ??= []).push(`${url}: size not recorded (${reason}); ${shown} until a later settlement saves a new one${kept ? "" : "; the warning could not be saved either, so nothing durable tells the owner; only this message does"}`)
    return false
  }
}

// The commits of the save's head beyond the base GitHub reports for its pull request, read from local objects only.
function sizeOf({ git, save, view, root }) {
  const base = view.baseRefOid
  if (!OBJECT_ID.test(String(base))) return { unverified: "base_unknown" }
  if (!OBJECT_ID.test(String(view.headRefOid))) return { unverified: "pull_request_head_unreported" }
  if (view.headRefOid !== save.head) return { unverified: "pull_request_head_changed" }
  if (git(["cat-file", "-e", `${base}^{commit}`]).status !== 0) return { unverified: "base_not_local" }
  if (git(["cat-file", "-e", `${save.head}^{commit}`]).status !== 0) return { unverified: "head_not_local" }
  const counted = git(["rev-list", "--count", `${base}..${save.head}`])
  if (counted.status !== 0 || !/^\d+$/u.test(counted.stdout.trim())) return { unverified: "count_failed" }
  return { commits: Number(counted.stdout.trim()), limit: MAX_PR_COMMITS, base, root, at: new Date().toISOString() }
}

function settle({ root, env, spawnGit, clock, errors, patient = false }) {
  const outcome = { closed: [], rebased: [], waiting: [], merged: [], pending: [], errors }
  // Settlement can retire a receipt or close a PR before delivery starts. Check
  // here, and keep reading original objects if a replacement appears mid-run.
  const git = runner(spawnGit, root, { originalObjects: true })
  let list = entries(readSyncStatus({ root, env }))
  if (crewHistoryHeld(root, git)) return { ...outcome, historyHeld: true, waiting: list.map(save => save.url) }
  let upstream = upstreamOf(git)
  if (upstream === null) {
    const base = defaultBranchForPublication(root, spawnGit)
    if (base !== null) upstream = { branch: base, remote: "origin", merge: `refs/heads/${base}`, tracking: `refs/remotes/origin/${base}` }
  }
  const scope = ownPublicationScope({ root, env })
  let repo = null
  if (upstream !== null) {
    try { repo = repository(git(["remote", "get-url", upstream.remote]).stdout.trim()) } catch { repo = null }
  }
  if (repo !== null) {
    try {
      const localMain = git(["rev-parse", "--verify", "--quiet", `${upstream.tracking}^{commit}`]).stdout.trim()
      adoptConflicting({ spawnGit, root, env, repo, base: upstream.merge.replace(/^refs\/heads\//u, ""), known: new Set(list.map((save) => save.url)), scope, git, main: localMain })
      list = entries(readSyncStatus({ root, env }))
    } catch {
      // Finding strays is best effort; the recorded saves are still settled.
    }
  }
  const observed = readSyncWarnings({ root, env })
  const covered = new Set()
  // Removes only the warning this settlement observed for the save, and only once the save is verified or no longer a save.
  const resolved = (url) => {
    covered.add(url)
    try { clearSizeWarnings({ root, env, observed, url }) } catch { /* the warning stays, which is the cautious side */ }
  }
  try {
    return settleList({ root, env, spawnGit, clock, outcome, git, upstream, repo, list, resolved, scope, patient })
  } finally {
    const sound = list.every((save) => covered.has(save.url)) && syncStatusState({ root, env }) === "present"
    if (sound) {
      try { clearSizeWarnings({ root, env, observed, rootLevel: true }) } catch { /* see above */ }
    }
  }
}

// GitHub keeps a pull request's `baseRefOid` at the commit on `main` it was opened against even after `main` moves ahead.
// A non-conflicting PR whose reported base is a proven ancestor of fetched `main` still qualifies against `main`'s newest
// policy and branch rules without failing `baseRefOid !== onto` on every busy-repo commit.
function qualificationOnto(git, view, main) {
  return OBJECT_ID.test(String(view.baseRefOid)) && !failed(git(["merge-base", "--is-ancestor", view.baseRefOid, main]))
    ? view.baseRefOid
    : main
}

function qualifySave({ git, spawnGit, root, env, upstream, save, view, main, clock, finish, outcome }) {
  const tryOnce = (policyCommit, onto) => {
    const policy = publicationPolicy(git, policyCommit)
    if (policy === null) return "waiting"
    const published = publishPullRequest({ git, spawnGit, root, upstream, head: save.head, onto, policy, clock, track: savesFor({ root, env, now: Date.now }) })
    const checkpoint = readSyncStatus({ root, env })?.crew_delivery
    if (checkpoint?.candidate?.head === save.head) published.receipt.source_head = checkpoint.head
    outcome.merged.push(published.receipt)
    return "merged"
  }
  const recordPending = (error) => {
    if (error.publication?.pending_checks === true) outcome.pending.push({ url: save.url, head: save.head, publication: error.publication, error: error.message })
  }
  try {
    return tryOnce(main, qualificationOnto(git, view, main))
  } catch (error) {
    if (error.requalify !== true) { recordPending(error); return "waiting" }
  }
  if (git(["fetch", "--quiet", "--no-tags", upstream.remote, `+${upstream.merge}:${upstream.tracking}`], NETWORK_TIMEOUT_MS).status !== 0) return "waiting"
  const refreshedMain = git(["rev-parse", upstream.tracking]).stdout.trim()
  const reviewed = ghRun(spawnGit, root, ["pr", "view", save.url, "--json", "state,mergeable,mergeStateStatus,baseRefOid,headRefOid,baseRefName,mergeCommit"])
  let refreshedView
  try { refreshedView = JSON.parse(reviewed.stdout) } catch { refreshedView = null }
  if (reviewed.status !== 0 || refreshedView === null) return "waiting"
  if (refreshedView.state !== "OPEN") return finish(refreshedView) ? "merged" : "waiting"
  if (isConflictingPr(refreshedView)) return "conflicting"
  try {
    return tryOnce(refreshedMain, qualificationOnto(git, refreshedView, refreshedMain))
  } catch (error) {
    recordPending(error)
    return "waiting"
  }
}

function prReplayCommits(git, head, main) {
  const base = prBaseCommit(git, head, main)
  if (base === null) return { ok: false, reason: "git merge-base found no common ancestor between main and the pull request head" }
  const merges = git(["rev-list", "--merges", `${base}..${head}`])
  if (failed(merges) || merges.stdout.trim() !== "") return { ok: false, reason: "pull request contains merge commits that cannot be replayed automatically" }
  const listed = git(["rev-list", "--reverse", `${base}..${head}`])
  if (!listed.stdout.trim()) return { ok: false, reason: "git rev-list returned no commits between the merge-base and the pull request head" }
  const commits = listed.stdout.trim().split(/\r?\n/u)
  return !failed(listed) && commits.at(-1) === head && commits.every(sha => OBJECT_ID.test(sha))
    ? { ok: true, commits }
    : { ok: false, reason: "git rev-list did not return the complete history through the pull request head" }
}

function settleList({ root, env, spawnGit, clock, outcome, git, upstream, repo, list, resolved, scope, patient }) {
  if (list.length === 0) return outcome
  if (upstream === null || git(["fetch", "--quiet", "--no-tags", upstream.remote, `+${upstream.merge}:${upstream.tracking}`], NETWORK_TIMEOUT_MS).status !== 0) {
    for (const save of list) recordSize({ root, env, url: save.url, size: { unverified: "fetch_failed" }, outcome, previous: save.size })
    outcome.waiting.push(...list.map((save) => save.url))
    return outcome
  }
  let main = git(["rev-parse", upstream.tracking]).stdout.trim()
  const clearSave = (url, receipt, closed) => { if (clearUnmerged({ root, env, url, receipt, closed, git })) resolved(url) }
  const releases = new Set(readPendingIsolations({ root, env }).filter(entry => entry.released_paths?.length > 0).map(entry => entry.candidate))
  for (const save of list) {
    const needsMerge = save.local === true && (scope.mode === "crew" || releases.has(save.head))
    const fields = "state,mergeable,mergeStateStatus,baseRefOid,headRefOid,author"
    const viewed = ghRun(spawnGit, root, ["pr", "view", save.url, "--json", needsMerge ? `${fields},baseRefName,mergeCommit` : fields])
    let view
    try { view = JSON.parse(viewed.stdout) } catch { view = null }
    if (viewed.status !== 0 || view === null) { recordSize({ root, env, url: save.url, size: { unverified: "pull_request_unreadable" }, outcome, previous: save.size }); outcome.waiting.push(save.url); continue }
    const finish = observed => {
      const exact = needsMerge && observed.headRefOid === save.head && observed.baseRefName === save.base && upstream.merge === `refs/heads/${save.base}`
      const merged = exact && observed.state === "MERGED" && OBJECT_ID.test(observed.mergeCommit?.oid)
      const closed = exact && observed.state === "CLOSED"
      if (needsMerge && !merged && !closed) return false
      clearSave(save.url, merged ? { head: save.head, merge: observed.mergeCommit.oid } : null, closed && save.head)
      return true
    }
    if (view.state !== "OPEN") {
      if (!finish(view)) outcome.waiting.push(save.url)
      continue
    }
    if (git(["cat-file", "-e", `${save.head}^{commit}`]).status !== 0) git(["fetch", "--quiet", "--no-tags", upstream.remote, `refs/heads/${save.branch}`], NETWORK_TIMEOUT_MS)
    // Drop a non-local entry that belongs to another member (for example adopted by an earlier Desk version) without touching their PR.
    if (save.local !== true && !ownsPublication({ scope, pr: { ...view, headRefOid: save.head }, git, main })) { clearSave(save.url); continue }
    const size = sizeOf({ git, save, view, root })
    if (recordSize({ root, env, url: save.url, size, outcome, previous: save.size }) && Number.isInteger(size.commits)) resolved(save.url)
    const ancestor = git(["merge-base", "--is-ancestor", save.head, main])
    if (!failed(ancestor)) {
      clearSave(save.url, needsMerge ? { head: save.head, merge: save.head } : null)
      continue
    }
    if (ancestor.status !== 1 || ancestor.error || ancestor.signal) { outcome.waiting.push(save.url); continue }
    const evidence = supersession(git, save.head, main, (file) => `https://${repo?.full ?? ""}/blob/${main}/${file.split("/").map(encodeURIComponent).join("/")}`)
    if (evidence !== null) {
      if (closeSaved({ spawnGit, root, env, url: save.url, comment: supersededComment(main, evidence) })) { outcome.closed.push(save.url); resolved(save.url) }
      else outcome.waiting.push(save.url)
      continue
    }
    if (!isConflictingPr(view)) {
      if (hasConflict(save)) clearConflict({ root, env, url: save.url })
      const qualified = qualifySave({ git, spawnGit, root, env, upstream, save, view, main, clock, finish, outcome })
      if (qualified === "merged") { main = git(["rev-parse", upstream.tracking]).stdout.trim(); continue }
      if (qualified === "conflicting") main = git(["rev-parse", upstream.tracking]).stdout.trim()
      else { outcome.waiting.push(save.url); continue }
    }
    const rebased = rebaseSave({ git, spawnGit, root, env, upstream, save, main, clock, outcome, patient })
    if (rebased === "rebased") { outcome.rebased.push(save.url); main = git(["rev-parse", upstream.tracking]).stdout.trim() }
    else if (rebased === "closed") { outcome.closed.push(save.url); resolved(save.url) }
    else outcome.waiting.push(save.url)
  }
  return outcome
}

// Builds the save (all of its commits since its base) on the newest main (Desk's card and log conflict rules apply) and publishes
// it again; the old PR is closed once the new one exists. A conflicting PR that cannot be rebased keeps an explicit conflict record.
function rebaseSave({ git, spawnGit, root, env, upstream, save, main, clock, outcome, patient }) {
  const mark = (files, reason) => markConflict({ root, env, url: save.url, files, reason })
  const checkpoint = readSyncStatus({ root, env })?.crew_delivery
  let policy
  try { policy = publicationPolicy(git, main) } catch { mark([], "publication policy could not be read"); return "waiting" }
  if (policy === null) { mark([], "repository has no publication policy"); return "waiting" }
  const plan = prReplayCommits(git, save.head, main)
  if (!plan.ok) { mark(prChangedPaths(git, save.head, main) ?? [], plan.reason); return "waiting" }
  const paths = deliveryPaths({ root, env })
  const prefix = git(["rev-parse", "--show-prefix"]).stdout.replace(/\r?\n$/u, "")
  const unread = []
  const built = replay({ git, spawnGit, paths, onto: main, commits: plan.commits, prefix, unread, originalObjects: true, patient })
  removeWorktree(git, paths)
  const notApplied = "cherry-pick could not apply cleanly"
  if (built.error !== undefined) {
    mark([], built.code === "pick_not_applied" ? notApplied : "could not build rebase worktree")
    return "waiting"
  }
  if (built.skipped.length > 0) {
    const files = [...new Set(built.skipped.flatMap((skip) => skip.paths))]
    mark(files, files.length === 0 ? notApplied : undefined)
    return "waiting"
  }
  if (!OBJECT_ID.test(built.head)) {
    mark([], "could not read rebased commit")
    return "waiting"
  }
  const oldCopies = built.settled ?? []
  recordOldCopies(root, env, oldCopies)
  const kept = oldCopies.length ? ` ${oldCopyWords(oldCopies)}` : ""
  if (built.head === main) {
    const closed = closeSaved({ spawnGit, root, env, url: save.url, comment: abandonedComment({ target: main, branch: upstream.branch }) + kept })
    if (!closed) mark([], "superseded conflict could not be closed")
    return closed ? "closed" : "waiting"
  }
  // Carry forward any pending synthetic-candidate receipt bound to `save.head` BEFORE pushing; fail closed if the unresolved cap is full.
  const pendingMatch = readPendingIsolations({ root, env }).find((entry) => entry.candidate === save.head)
  if (pendingMatch !== undefined) {
    const recorded = recordPendingIsolation({ root, env, entry: { ...pendingMatch, candidate: built.head, onto: main } })
    if (!recorded.ok) {
      const reason = recorded.reason === "cap_full"
        ? `Desk already tracks ${recorded.count}/${recorded.limit} unresolved publication receipt(s)`
        : "Desk could not persist the publication receipt before pushing"
      ;(outcome.errors ??= []).push(`${save.url}: rebase deferred because ${reason}`)
      mark([], "rebase deferred until pending publication receipts clear")
      return "waiting"
    }
  }
  let receipt
  let publishError = null
  let replacement
  if (checkpoint?.candidate?.head === save.head) {
    const original = checkpoint.candidate
    if (!pinned(replayPins(git), original)) return "waiting"
    const candidate = pinCrewReplay(git, main, built, original)
    if (!candidate) return "waiting"
    replacement = { ...checkpoint, target: main, candidate }
    if (!bindCrewReplay(root, env, checkpoint, replacement)) {
      retireCrewReplays(git, [candidate])
      return "waiting"
    }
  }
  try {
    receipt = publishPullRequest({ git, spawnGit, root, upstream, head: built.head, onto: main, policy, clock, track: savesFor({ root, env, now: Date.now }) }).receipt
  } catch (error) {
    publishError = error
    receipt = error.publication
  }
  if (receipt === undefined) {
    if (replacement && confirmedUnpublishedError(publishError) && bindCrewReplay(root, env, replacement, checkpoint))
      retireCrewReplays(git, [replacement.candidate])
    // Clear tentative rebased receipt ONLY on confirmed nonpublication (`pushRefused` or `beforePush`), NEVER on uncertain post-push/readback failures.
    if (pendingMatch !== undefined && confirmedUnpublishedError(publishError)) clearPendingIsolation({ root, env, candidate: built.head })
    mark([], "rebased replacement could not be published")
    return "waiting"
  }
  if (replacement) receipt.source_head = checkpoint.head
  Object.assign(receipt, unreadDate(unread))
  if (publishError === null) outcome.merged.push(receipt)
  else if (receipt.pending_checks === true) {
    outcome.pending.push({ url: receipt.url, replaces: save.url, head: built.head, publication: receipt, error: publishError.message })
  }
  const closed = closeSaved({ spawnGit, root, env, url: save.url, comment: `Rebased onto ${short(main)} as ${receipt.url} because it conflicted with main; this pull request is closed in its favour.${kept}` })
  if (closed && replacement) retireCrewReplays(git, [checkpoint.candidate])
  if (closed && pendingMatch !== undefined && built.head !== save.head) clearPendingIsolation({ root, env, candidate: save.head })
  if (!closed) mark([], `rebased as ${receipt.url} but could not close the conflicting pull request`)
  return closed ? "rebased" : "waiting"
}

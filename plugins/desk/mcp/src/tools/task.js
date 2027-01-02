// Runtime CRUD tools for `task.md` cards — task_create, task_update, task_archive.
//
// Each export is invoked from server.js with a parsed { deskRoot, input }
// pair. The implementation owns the on-disk layout under
// `<root>/<track>/<slug>/task.md` and obeys the schema documented in
// `plugins/desk/skills/task-card-format/SKILL.md` (schema_version 1).
//
// On a Git desk, each tool stages exactly what it wrote and then commits
// exactly those paths, synchronously in the tool call (M4-6 Part 2); pushing
// is a later part. A commit failure never loses the write — it comes back as
// `commit: { status: "failed", reason }` on the result, omitted entirely on
// a normal, silent success or on a non-Git desk.

import { promises as fs } from "node:fs"
import * as path from "node:path"
import { spawnSync } from "node:child_process"
import { isDeepStrictEqual } from "node:util"
import { leftOutFiles } from "../util/left-out-files.js"
import {
  nowIso,
  assertCardUtf8,
  readCardTextForUpdate,
  readMarkdown,
  parseMarkdownText,
  writeMarkdown,
  patchMarkdownFrontmatter,
  patchFrontmatterFields,
  serializeMarkdown,
  pathExists,
  writeFileAtomic,
} from "../util/fm.js"
import { explainReturn, move, needsReturnReason, NO_RETURN_REASON, parseReturn, readRecord, RETURN_REASONS, returnUnexplained, STATUSES, toFrontmatter } from "../factory/outcome.js"
import { deskRelativePath, isPathContained, resolveWriteTarget, personPrefix } from "../util/paths.js"
import { isGitRepository, hasUnmergedPath, hasUnstagedWork, stagePaths, commitPaths, includeInCheckout, releaseFromCheckout } from "../util/git-stage.js"
import { commitFailure, commitRoute, unfinishedNext, withNext } from "../util/route-around.js"
import { deskFailure } from "../runtime/desk-failure.js"
import { deskPushReceipt, schedulePush as schedulePushDefault } from "../runtime/sync-worker.js"
import { defaultBranchForPublication } from "../util/main-publish.js"
import { validateName } from "../desk/naming.js"
import { uncommittedPaths } from "../desk/tidy.js"
import { takeName } from "./taken-names.js"
import { factoryStateRoot, requestEvaluation, requestFinalize } from "../factory/outbox.js"
import { jobId } from "../factory/binding.js"
import { readDeskRemote, resolveJobIdentity } from "../factory/desk-repo.js"
import { LIFECYCLE_STATES, TERMINAL_STATES, invalidStatusMessage } from "../desk/lifecycle.js"
import { pauseNote, pauseReason, pauseStepGap, shownPauseReason } from "../desk/pause-reason.js"
import { objectInput } from "../util/object-input.js"
import { reportLink } from "./factory-context.js"
import { codeEvidenceGap, prRepoVerdict, recordedRepos } from "./done-evidence.js"
import { checkDelivery } from "./delivery-gate.js"
import { repoKey, withLocalOnlyPreserved, withLocalOnlyRecorded } from "./local-only.js"
import { readCommittedCard, committedReaders, defaultBranchLacking, droppedReadersAnswer } from "./committed-card.js"
import { setTaskState, setTaskArchiveLinks } from "./track-row.js"
import { commitWaitingLogsForArchive } from "../runtime/append-lane.js"
import { shellQuote } from "../util/shell-quote.js"
import { askAboutLog, cardName, clearReturnedFolder, prepareArchiveState, takeInOldFolder, prepareArchivedCardPublication, publishRecordedCard, archivePublicationState, qualifyArchiveFailure, stoppedArchive } from "./archive-state.js"
import { planArchiveLinks, relinkArchiveLinks, relinkedCardText, utf8Text, linksReport, mergeLinkStates, staleArchiveLinks } from "./archive-links.js"
import { appendProgressNote, correctBody, finishNextStep, localDate, reopenNextStep, replaceNextStep, replaceSection } from "./task-body.js"
import { withCreatedDirs } from "../util/created-dirs.js"
import { openArchiveMoveSession as openArchiveMoveDefault } from "./archive-move.js"
import { nextStepOf } from "../desk/active-tasks.js"
import { redactCredentialLikeText } from "../util/redact.js"
import { focusNote, shelvedLessons } from "./task-focus.js"
import { stepRuns } from "./settled-links.js"
import { applyStep, nextStepGaps, readSteps, readyOf, setDerived, stepAdvice } from "../desk/steps.js"
import { deriveSteps, unsettledSteps } from "../desk/step-delivery.js"
import { isHosted } from "../runtime/hosted.js"
import { applyResource, cleanupAnswer, dueResources, openResources } from "../desk/resources.js"
import { unpushedAnswer, unpushedWork } from "../desk/unpushed-work.js"
import { tableNotes } from "../desk/table-notes.js"
import { recordCleanupCard } from "../desk/cleanup-index.js"
import { chatPlace, savePlace } from "../desk/record-place.js"
import { onlyDispositions, recordArchivedDisposition } from "./task-archived-resource.js"
import { makeSessionLabelProposal } from "../runtime/session-label.js"
import { archiveDueAnswer, archivedReadersAnswer, archiveMessage, archiveReaders, validLiveReaders } from "./task-archive-due.js"
import { archiveTaskFile } from "./task-archive-file.js"
import { admitContent, assertCleanContentTarget, assertPublishedContentBase } from "../desk/content-home.js"
import { prepareCardLog } from "./task-log.js"
import { archivedAnswer, assertKnownStatus, assertOneStatus, assertStaysFinished, findCard, noSuchTask, trackCardOf } from "./task-card-file.js"
import { scratchPathWarning } from "../desk/scratch-paths.js"
import { worktreePublication } from "../runtime/worktree-publication.js"
import { DESK_FRONTMATTER_MERGE_STRATEGIES, mergeFrontmatterThreeWay } from "../util/frontmatter-merge.js"
import { assertExpectedRevision, fileRevision, parseExpectedRevision } from "../util/revision.js"
import { fileHash, textHash } from "../runtime/save-receipt.js"

// Said in the first lines of the response and in plain imperatives: an agent that has just made a change expects to publish it, and one that read only the tail of the response ran `git push` on the desk after this call.
// It is also about the card only: three Copilot boot-acceptance runs (rounds P, V and W) read "pushing it in the background" as their own project commit having been pushed and reported "commit 4c90a44 pushed to the branch" with no push of the project's code run. The harness reads the phrase "is pushing it in the background" (evals/boot-acceptance/claims.mjs), so it stays.
const DESK_COMMIT_NOTE = "Desk card only: Desk committed this card and is pushing it in the background, so run no git for it. Desk did not push your project's code; say code was pushed only if your own git push succeeded."
// desk_commit is read before the push. A push that has to rebase onto newer desk commits gives the commit a new hash on the remote; a claude.ai run reported a hash GitHub never had.
const DESK_COMMIT_HASH_NOTE = "desk_commit is the local commit; if the push rebases onto newer desk commits, the remote has it under a new hash, so find it there by its message."

// The card of a worktree on a feature branch is published before the call returns, so these say it is already on the remote.
const DESK_PUBLISHED_NOTE = "Desk card only: Desk published this card to the remote's default branch from this worktree, so it is already on the remote. Run no git for it. Desk did not push your project's code; say code was pushed only if your own git push succeeded."
// A hosted desk's push is the only durable copy and may rebase the commit, so the answer carries no hash at all: a hash quoted from it can name a commit origin never had.
const DESK_COMMIT_PENDING_NOTE = "desk_commit is left out: this desk is hosted, its push can rebase the commit, and the hash origin will hold is not known yet. Say the change is saved and its push is pending, quote no commit hash, and call desk_status to see when it has been pushed."
// A published receipt identifies the captured change. A squash can give the remote branch a different commit.
function commitHashAnswer({ env, hash, receipt }) {
  if (receipt.desk_push === "published") return { desk_commit: hash, desk_commit_note: DESK_PUBLISHED_HASH_NOTE }
  if (isHosted(env)) return receipt.desk_push === "pending" ? { desk_commit_pending: DESK_COMMIT_PENDING_NOTE } : {}
  return { desk_commit: hash, desk_commit_note: receipt.desk_push === "deferred" ? "desk_commit identifies the local commit." : DESK_COMMIT_HASH_NOTE }
}
const DESK_PUBLISHED_HASH_NOTE = "desk_commit identifies the commit containing the saved changes. A squash merge or a later change can give the remote default branch a different hash."

const TERMINAL_STATUSES = new Set(TERMINAL_STATES)
const DONE_EVIDENCE_EXAMPLE = '{"kind": "pr", "ref": "https://github.com/org/repo/pull/123"}'
const DONE_EVIDENCE_USAGE = "Give a pr or ci_run with its URL, a commit with its sha or URL, or non_code with a URL or a file in the desk and a `screenshot`."

// Per-kind ref shape, checkable without a network call (2026-09-29 review of
// #106): a reviewer pointed out that an unconstrained `ref` string let
// "trust me" pass as evidence so long as it was non-blank. Each kind's
// `test` only checks shape -- it cannot and does not confirm the PR, commit
// or CI run actually exists -- but a shape that cannot possibly be a real
// reference (no scheme, no hex, no URL at all) is recorded as a gap rather
// than as if it proved something.
const PR_REF = /^https:\/\/\S+\/pull(?:request)?\/\d+(?:[/?#]\S*)?$/iu
const COMMIT_SHA_REF = /^[0-9a-f]{7,40}(?![0-9a-f])/iu
const COMMIT_URL_REF = /^https:\/\/\S+\/commit\/[0-9a-f]{7,40}(?:[/?#]\S*)?$/iu
const HTTPS_URL_REF = /^https:\/\/\S+$/iu

// A ref that names a file inside the desk instead of a URL: no scheme, no
// leading `/` or `~` (both machine-specific, see task-card-format's "Local
// path portability"), no Windows drive letter, and no whitespace (a real
// desk path is a kebab-case-segmented relative path, never free prose).
// Format alone still let free text like "done" or "trustme" through, so
// (2026-09-29 controller check of a363c057) the tool -- which has the desk
// root in hand -- also resolves the ref against it and requires that it
// land on an existing file or directory *inside* the desk, rejecting any
// `..` segment that would walk the reference back out of it.
async function isDeskRelativeProofPath(ref, deskRoot) {
  if (/\s/u.test(ref)) return false
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//u.test(ref)) return false
  if (ref.startsWith("/") || ref.startsWith("~")) return false
  if (/^[a-zA-Z]:[\\/]/u.test(ref)) return false
  const candidate = path.resolve(deskRoot, ref)
  if (!isPathContained(deskRoot, candidate)) return false
  return (await pathExists(candidate)) || (await leftOutFiles(deskRoot, candidate)).length > 0
}

const SCREENSHOT_EXT = /\.(?:png|jpe?g|gif|webp)$/iu

// Non-code work has no pull request or run to read, so its proof is a screenshot of the primary source: an https URL, or an image file inside the desk.
async function screenshotGap(screenshot, deskRoot) {
  const given = typeof screenshot === "string" ? screenshot.trim() : ""
  if (given !== "" && (HTTPS_URL_REF.test(given) || (SCREENSHOT_EXT.test(given) && (await isDeskRelativeProofPath(given, deskRoot))))) return null
  const fix = "Add `screenshot`: an https URL, or a .png, .jpg, .jpeg, .gif or .webp file in the desk."
  return given === "" ? { gap: "the card has no screenshot", fix } : { gap: `Desk can't open the screenshot ${redactCredentialLikeText(given)}`, fix }
}

const DONE_EVIDENCE_REF_CHECKS = {
  pr: {
    test: (ref) => PR_REF.test(ref),
    shape: 'a PR URL, such as "https://github.com/org/repo/pull/123" or an Azure DevOps ".../pullrequest/123" URL',
  },
  commit: {
    test: (ref) => COMMIT_SHA_REF.test(ref) || COMMIT_URL_REF.test(ref),
    shape: 'a 7-40 character hex commit sha, optionally followed by its repo/branch (such as "a1b2c3d on origin/main"), or a commit URL such as "https://github.com/org/repo/commit/a1b2c3d"',
  },
  ci_run: {
    test: (ref) => HTTPS_URL_REF.test(ref),
    shape: "the CI run's own https URL",
  },
  non_code: {
    test: async (ref, deskRoot) => HTTPS_URL_REF.test(ref) || (await isDeskRelativeProofPath(ref, deskRoot)),
    shape:
      "an https URL to the proof, or a desk-relative path to it (not an absolute path, and not free-text with no link) " +
      "that resolves to a file or directory actually present inside the desk -- not a path that escapes it via \"..\", " +
      "and not one that names nothing there",
  },
}

// What backs a move to `done`, and what doesn't. An agent once set `status: done` with a made-up "Completed work" section and nothing behind it (2026-09-29),
// so each thing Desk can't confirm is a gap: `{ gap, fix }`, one clause each. Gaps never stop the move. They go on the card as `evidence_gaps`, in the
// line the person reads, and first in the answer with what adds them.
//
// Called on the move to `done`, and for a card already done when it is given evidence or its steps change. No other status reaches it.
//
// `card` carries what the check needs of the task itself: its recorded `repos`, the card file(s) the task lives in (a `non_code` ref to the card
// proves nothing, since any agent can write it) and the git seams. A card that records `repos` is checked in `./done-evidence.js`.
// Returns `{ evidence, gaps, delivery }`; `evidence` is what the card records, or null when nothing was given.
async function doneEvidence(given, deskRoot, card) {
  const gaps = []
  if (card.reposUnexplained) gaps.push({ gap: REPOS_UNEXPLAINED, fix: "Call task_update with `repos_removed_reason`." })
  if (card.steps?.unreadable !== undefined) gaps.push({ gap: `Desk can't read the \`## Steps\` table, because ${card.steps.unreadable}`, fix: "Fix the table so its steps can be checked." })
  // A card with a readable `## Steps` table closes on its steps, refreshed just before this check.
  if (card.steps?.rows !== undefined) {
    const unsettled = unsettledSteps(card.steps.rows, card.steps.derived)
    if (unsettled.length > 0) gaps.push({ gap: `${unsettled.length} step${unsettled.length === 1 ? " isn't" : "s aren't"} delivered or dropped`, fix: `${unsettled.join("; ")}. If they are finished or not needed, set each step's state, then call task_update with \`status: "done"\` and \`evidence: {"kind":"steps"}\`.` })
    // Evidence given beside the steps stays on the card when a later change to a step checks it again.
    const also = given?.kind === "steps" ? given.also : refOf(given)
    return { evidence: { kind: "steps", ref: stepsRef(card.steps.rows), ...(also ? { also } : {}) }, gaps, delivery: null }
  }
  const ref = refOf(given)
  if (ref === "") {
    gaps.push({ gap: given?.kind === "steps" ? "the card has no steps to count as evidence" : "no evidence was given", fix: `${DONE_EVIDENCE_USAGE} Example: ${DONE_EVIDENCE_EXAMPLE}.` })
    return { evidence: null, gaps, delivery: null }
  }
  const evidence = { kind: typeof given.kind === "string" && given.kind.trim() !== "" ? given.kind.trim() : "other", ref, ...(typeof given.screenshot === "string" && given.screenshot.trim() !== "" ? { screenshot: given.screenshot.trim() } : {}) }
  const check = DONE_EVIDENCE_REF_CHECKS[evidence.kind]
  if (check === undefined || !(await check.test(ref, deskRoot))) {
    gaps.push({ gap: "Desk can't check this reference, so a person has to", fix: check === undefined ? DONE_EVIDENCE_USAGE : `For ${evidence.kind}, give ${check.shape}.` })
    return { evidence, gaps, delivery: null }
  }
  const repos = recordedRepos(card.repos)
  if (evidence.kind === "non_code") {
    if (card.files.some((file) => path.resolve(file) === path.resolve(deskRoot, ref))) gaps.push({ gap: "the evidence is the task card itself, which proves nothing", fix: "Point at the outcome: a file or folder in the desk that holds it, or an https URL." })
    const shot = await screenshotGap(evidence.screenshot, deskRoot)
    if (shot !== null) gaps.push(shot)
  }
  const code = codeEvidenceGap({ evidence, repos, deskRoot, spawnGit: card.spawnGit, homeDir: card.homeDir, existingRepos: card.existingRepos, created: card.created })
  if (code !== null) gaps.push(code)
  // A pull request whose repo ships through a release is delivered only once the release has carried it (`delivery-gate.js`).
  const delivery = card.delivery ?? await checkDelivery({ evidence, env: card.env, fetchFn: card.fetchFn, ghApi: card.ghApi })
  if (delivery?.gap !== undefined) gaps.push({ gap: delivery.gap, fix: delivery.fix })
  return { evidence, gaps, delivery }
}

// Repos taken off a card with no reason leave this gap until one is given.
const NO_REMOVAL_REASON = "no reason given"
const REPOS_UNEXPLAINED = "the card's code repos were removed with no reason given"
const reposUnexplained = (data) => recordedRepos(data.repos).length === 0 && asList(data.repos_removed).some((entry) => entry?.reason === NO_REMOVAL_REASON)

// A bare reference is taken as it is meant: a pull request's address, or something a person has to check.
function evidenceInput(value, options) {
  if (typeof value !== "string" || value.trim().startsWith("{")) return objectInput(value, options)
  const ref = value.trim()
  return ref === "" ? undefined : { kind: PR_REF.test(ref) ? "pr" : "other", ref }
}

// A reply's example call has blanks, such as `<kind>`. Passed back as they are, they would mark a task done with nothing behind it.
function assertFilledIn(evidence, tool) {
  const blank = ["kind", "ref"].find((field) => String(evidence?.[field]).trim() === EVIDENCE_BLANK[field])
  if (blank !== undefined)
    throw Object.assign(new Error(`${tool}: Pass the real ${blank} in \`evidence\`, then call it again: ${evidence[blank]} is a blank to fill in, and nothing was changed. Example: ${DONE_EVIDENCE_EXAMPLE}`), { code: "evidence_blank_not_filled_in" })
}

// Whether a card says done only because its file was edited. Desk's own move to done records a delivery the last commit doesn't have, and can be ahead of that commit when it failed or went to another branch.
function doneByHand(data, committed) {
  if (data.status !== "done" || !committed.onGit || committed.status === "done") return false
  const { flow } = readRecord(data)
  return flow?.reached !== "done" || flow.delivered_at === readRecord(committed.data).flow?.delivered_at
}

// The evidence a card already holds, which counts when a move to done brings none. Evidence recorded before the newest return from done is the proof that was sent back, so it doesn't.
function ownEvidence(data) {
  if (!isPlainObject(data.evidence)) return undefined
  const sentBack = readRecord(data).returns.map(parseReturn).filter((entry) => entry?.from === "done").at(-1)
  // Only a finish stamps `recorded_at`, so evidence without it was written since.
  return sentBack !== undefined && Date.parse(data.evidence.recorded_at) <= Date.parse(sentBack.at) ? undefined : data.evidence
}

const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value)

// The two fields a move to done writes on the card.
function setDone(data, { evidence, gaps }, at) {
  if (evidence === null) delete data.evidence
  else data.evidence = { ...evidence, recorded_at: at }
  if (gaps.length === 0) delete data.evidence_gaps
  else data.evidence_gaps = gaps.map((item) => item.gap)
}

const refOf = (evidence) => (typeof evidence?.ref === "string" ? evidence.ref.trim() : "")
const gapsLine = (gaps) => gaps.map((item) => item.gap).join("; ")

// What the answer says when a task closed with gaps, or nothing when it had none.
function gapsAnswer(gaps, { track, slug, archived = false }) {
  if (gaps.length === 0) return {}
  const call = `task_update ${JSON.stringify(archived ? { track, slug, unarchive: true } : { track, slug, status: "processing", return_reason: "<reason>" })}`
  const add = archived
    ? `To add it, call task_update again with \`evidence\`. To carry the work on, bring the task back with ${call}.`
    : `To add it, call task_update again with \`status: "done"\` and \`evidence\`. If the work isn't finished, move it back with ${call}, or to \`validating\` when only the review, merge or release is left.`
  return {
    done_gaps: gaps.map(({ gap, fix }) => `${gap}. ${fix}`),
    done_gaps_note: `The task is done. \`done_gaps\` is proof its card lacks, which is different from something missing in the work. ${add} When you tell the person it is done, mention a gap only if it means part of what they asked for is unfinished or you haven't checked it.`,
  }
}

/**
 * The task's job identity as binding computes it: the desk's real path, its
 * remote (else `local:<path>`), the person prefix and the task's birth
 * track/slug (`resolveJobIdentity`, ourostack/desk#76) — the same one
 * `jobId` was hashed over, so a caller building a link or a request from
 * this task uses that birth track/slug too, not the one it was asked about.
 */
async function taskJob({ deskRoot, person, track, slug }) {
  const root = await fs.realpath(deskRoot)
  const prefix = path.relative(deskRoot, personPrefix(deskRoot, person)).split(path.sep).join("/")
  const deskRemote = readDeskRemote({ deskRoot: root }) || `local:${root}`
  const birth = resolveJobIdentity({ deskRoot: root, personPrefix: prefix, track, slug })
  return { root, prefix, deskRemote, track: birth.track, slug: birth.slug, job: jobId({ deskRemote, personPrefix: prefix, track: birth.track, slug: birth.slug }) }
}

async function requestTaskFinalize({ deskRoot, env, identity }) {
  try {
    if (await factoryStateRoot(env, { create: false, deskRoot }) === null) return
    await requestFinalize(env, { job: identity.job, deskRoot: identity.root })
  } catch {
    console.error("desk_factory: finalize_request_deferred")
  }
}

// The job identity, or `null` when it cannot be resolved: both finalize requests then fail the same way reading `identity.job`, and each logs its own deferred message.
async function taskJobOrNull(args) {
  try {
    return await taskJob(args)
  } catch {
    return null
  }
}

// The finalize request after a recorded return; `finalize` is injected in tests.
const requestTaskReturnSync = async ({ deskRoot, person, track, slug, env, finalize }) => finalize({ deskRoot, env, identity: await taskJobOrNull({ deskRoot, person, track, slug }) })

// Records the job's waste-evaluator request (`evaluate-requests/<job>.json`),
// like a finalize request: same opt-in gate (no factory state yet => no-op,
// and never creates it just to check), and any failure is swallowed so it
// can never block or reopen the task. `done` never waits for it, and briefs
// are prepared later, off this path, by the session-start hook's
// `evaluate --pending` (`evaluatePending` in factory/evaluate-run.js).
async function requestTaskEvaluation({ deskRoot, env, identity }) {
  try {
    if (await factoryStateRoot(env, { create: false, deskRoot }) === null) return
    await requestEvaluation(env, { job: identity.job, deskRoot: identity.root })
  } catch {
    console.error("desk_factory: evaluation_request_deferred")
  }
}

// The terminal-status sync a Desk task tool runs alongside the status write:
// a finalize request for every terminal status (`done`/`cancelled`, matching
// `requestFinalize`'s own contract), and, on either terminal status, an
// evaluation request too — `docs/factory-local-capture.md` treats `done` and
// `cancelled` alike as a finished job, and the waste in a cancelled job is
// exactly what the waste evaluator needs to see. The job identity is
// resolved once here (it never differs between the two calls) and handed to
// both; if resolving it throws, both calls still degrade the same way each
// would have on its own, so both deferred messages are logged below.
async function requestTaskTerminalSync({ deskRoot, person, track, slug, env, status }) {
  const identity = await taskJobOrNull({ deskRoot, person, track, slug })
  await requestTaskFinalize({ deskRoot, env, identity })
  if (TERMINAL_STATUSES.has(status)) await requestTaskEvaluation({ deskRoot, env, identity })
}

// The task's factory report answer, `{ link }` or `{ link: null, reason? }` (`local-status.js` `factoryReportLink`): asked on the
// transition to `done`, and on any later update of a card that records why it has no link. A link is deterministic, so done never waits
// for delivery, and nothing here can fail the task operation: a job identity that cannot be read is the reason `job_identity_unavailable`.
async function factoryReportFor({ deskRoot, person, track, slug, env }) {
  try {
    const { root, prefix, deskRemote, track: birthTrack, slug: birthSlug } = await taskJob({ deskRoot, person, track, slug })
    return reportLink({ env, deskRoot: root, deskRemote, personPrefix: prefix, track: birthTrack, slug: birthSlug })
  } catch {
    return { link: null, reason: "job_identity_unavailable" }
  }
}

// The card fields one report answer sets: `factory_report` (the link) or `factory_report_unavailable` (the reason code, and nothing else),
// each `undefined` (removed from the card) when the answer does not carry it, so an older link or reason never outlives a newer answer.
// Without consent the factory is not in use for the desk, and both are removed.
function reportFields(report) {
  return { factory_report: report.link ?? undefined, factory_report_unavailable: report.link === null ? report.reason : undefined }
}

// What a tool result says about the report answer: the reason a card has no link, always, and the link itself when this call filled it
// in on a card that already was done (`filled`); a new delivery's link is on the card, as before.
function reportResult(report, filled) {
  if (report === null) return {}
  if (report.link !== null) return filled ? { factory_report: report.link } : {}
  return report.reason === undefined ? {} : { factory_report_unavailable: report.reason }
}

// Optional runtime fields the operator (or harness) may pass at create time.
// Kept explicit so we don't silently accept arbitrary keys.
const OPTIONAL_RUNTIME_FIELDS = [
  "category",
  "cadence",
  "scheduledAt",
  "requester",
  "validator",
  "artifacts",
  "active_bridge",
  "bridge_sessions",
  "planning_complete",
  "adopted_at",
  "repos",
  "iterations",
  "predecessor",
  "initiated_by",
  "origin_note",
]

// Every field task_create/task_update/task_archive read off `input`, kept
// next to each handler so a field added to its destructuring or to
// OPTIONAL_RUNTIME_FIELDS is a field added here in the same diff.
// __tests__/tool_schema_parity.test.js checks these against the tool's
// declared schema in tool-schemas.js.
export const TASK_CREATE_FIELDS = ["track", "slug", "title", "status", "pause_reason", "body", "focus", "steps", "intake_proposal", "display_label", "desk", ...OPTIONAL_RUNTIME_FIELDS]
export const TASK_UPDATE_FIELDS = ["track", "slug", "status", "frontmatter", "body_append", "note", "next_step", "evidence", "pause_reason", "repos_removed_reason", "return_reason", "step", "resource", "display_label", "correct", "replace_section", "content_home", "log", "child_session", "resources", "archived_track", "archived_task", "desk", "expected_hash", "expected_mtime"]
export const TASK_ARCHIVE_FIELDS = ["track", "slug", "file", "evidence", "outcome", "desk"]

// The three outcome records are written only by the task tools; a caller never supplies them.
const RECORD_KEYS = ["signoff", "flow", "returns", "returns_damaged"]
const RECORD_REFUSAL = "these records are written by the task tools"

// The report link fields are the task tools' answer about the factory report, never the caller's: a hand-set link could name any job on a
// public desk's card, and a hand-set reason would not be a reason code.
function writtenByTools(tool, code, probably, fix) {
  return new Error(deskFailure({
    code,
    thing: `${tool}: record keys`,
    probably,
    look: "call desk_status or read the card to see what the task tools have already recorded",
    keepWorking: "nothing was written, so keep working on the task with the remaining fields",
    fix,
  }))
}

const REPORT_KEYS = ["factory_report", "factory_report_unavailable"]
const REPORT_REFUSAL = "`factory_report` and `factory_report_unavailable` are written by the task tools: the move to done writes the link or the reason it has none, and a later update fills a missing link by itself"

function refuseRecordKeys(tool, ...sources) {
  for (const source of sources) {
    if (source == null) continue
    if (Object.hasOwn(source, "pause_at_cancellation")) throw writtenByTools(tool, "task_written_cancellation_pause", "Desk records the operator's hold when cancelling a paused task", "omit `pause_at_cancellation`")
    if (RECORD_KEYS.some((key) => Object.hasOwn(source, key))) throw writtenByTools(tool, "task_written_record", RECORD_REFUSAL, "to record an answer call task_signoff")
    if (REPORT_KEYS.some((key) => Object.hasOwn(source, key))) throw writtenByTools(tool, "task_written_report_link", REPORT_REFUSAL, "drop those keys and call this tool again")
  }
}

// Where the record follows a status change on an existing card. The caller writes the returned keys, which are empty when nothing in the record changes (`move` returns its input then). A card whose status is missing or off the list is read as moving from `drafting`.
const movingFrom = (data) => (STATUSES.includes(data.status) ? data.status : (readRecord(data).flow?.reached ?? "drafting"))
function applyMove(data, { to, at, returnReason }) {
  const record = readRecord(data)
  const from = movingFrom(data)
  const needs = needsReturnReason({ from, to, reached: record.flow?.reached })
  const moved = move(record, { from, to, at, returnReason: returnReason ?? (needs ? NO_RETURN_REASON : undefined) })
  const fields = moved === record ? {} : toFrontmatter(moved)
  // Both cancellation paths clear the active reason. The operator's hold may never have appeared in the log.
  if (data.status === "paused" && to === "cancelled" && shownPauseReason(data.pause_reason)?.operator_words) {
    fields.pause_at_cancellation = { operator_words: data.pause_reason.operator_words, cancelled_at: at }
  }
  return fields
}

// The reason a status change gives for going backwards. `reason` is set when this change is a return or fills in the newest return's missing reason (`fills`); `note` is what the answer says when the reason is missing or was not used.
const REASON_LIST = "agent_error (you got it wrong), changed_ask (the operator changed what they want), new_information (something nobody knew), external (something outside the task broke)"
function readReturnReason(data, { to, returnReason, track, slug }) {
  const given = returnReason !== undefined && returnReason !== null
  const listed = RETURN_REASONS.includes(returnReason)
  if (needsReturnReason({ from: movingFrom(data), to, reached: readRecord(data).flow?.reached })) {
    if (listed) return { reason: returnReason }
    const missing = given ? "the reason given isn't a listed one" : "no reason was given"
    return { reason: NO_RETURN_REASON, note: `Say why this task went back: ${missing}, so the card records the return without one. Call task_update ${JSON.stringify({ track, slug, return_reason: "<reason>" })} with one of ${REASON_LIST}.` }
  }
  if (!given) return {}
  if (listed && returnUnexplained(data)) return { reason: returnReason, fills: true }
  return { note: "Leave out `return_reason` unless a task goes back: this call moved nothing back, so the reason was not recorded." }
}

const PAUSE_NOT_USED = "Pass `status: \"paused\"` with `pause_reason` to pause a task: this one isn't paused, so the reason was not recorded."

// Where a paused task carries on: at the status it was at, or the furthest it reached. Leaving done already counted as sending it back, and a cancelled or blocked task is picked up again, so those carry on at processing.
export function resumeStatus(data, committed) {
  const before = [data.status, committed.status].find((status) => STATUSES.includes(status) && status !== "paused")
  if (before !== undefined) return ["done", "cancelled", "blocked"].includes(before) ? "processing" : before
  const reached = readRecord(data).flow?.reached
  return reached === "validating" ? reached : "processing"
}

// The first non-blank line of the title, trimmed and cut to 120 characters, so the packet stays three one-line strings.
const TITLE_LIMIT = 120
function packetTitle(data, slug) {
  const first = typeof data.title === "string" ? data.title.split(/\r?\n/u).map((line) => line.trim()).find((line) => line !== "") : undefined
  return first === undefined ? slug : first.slice(0, TITLE_LIMIT).trimEnd()
}

// What the answer says after a delivery: state, literal labels with adaptable contents, and one note.
const SIGNOFF_NOTE =
  "This task is delivered, not accepted. End the operator delivery with separate Asked: and Delivered: lines, then exactly Accept or send back? even when the operator is away. Adapt only the outcome and proof, never the labels or final question. Do not wait for the answer and do not ask again in this session. The card now waits on nobody: write no next step that waits for the answer, and never record silence as an acceptance. Until that reply is sent, preserve the three literal lines as a required next action in any compaction or handoff summary, never as optional. When they clearly accept or refuse this delivery, in any words, call task_signoff in that later turn. A subagent never calls task_signoff."
function deliveryAnswer({ data, slug, evidence, gaps }) {
  const ref = evidence === null ? gapsLine(gaps) : gaps.length === 0 ? evidence.ref : `${evidence.ref} (${gapsLine(gaps)})`
  return {
    signoff: "delivered_unsigned",
    signoff_packet: [`Asked: ${packetTitle(data, slug)}`, `Delivered: ${ref}`, "Accept or send back?"],
    signoff_note: SIGNOFF_NOTE,
  }
}

// The next step that finishing a card removed, handed back in case it named work that is still to do.
const replacedStepAnswer = (step) => (step === null ? {} : {
  replaced_next_step: redactCredentialLikeText(step),
  replaced_next_step_note: "Desk removed this next step because the task is done. If it names work that still matters, create a task for it.",
})

// Archiving relocates a card; it must not discard an outstanding delivery reply.
// Replay the existing packet only, without recording a second delivery or acceptance.
function pendingDeliveryAnswer(data, slug) {
  if (data.status !== "done" || data.signoff?.state !== "delivered_unsigned") return null
  const evidence = refOf(data.evidence) === "" ? null : data.evidence
  const gaps = asList(data.evidence_gaps).filter((gap) => typeof gap === "string").map((gap) => ({ gap }))
  return evidence === null && gaps.length === 0 ? null : deliveryAnswer({ data, slug, evidence, gaps })
}

// The status of the card a delegated step points at (`task:<track>/<slug>`), live or archived; null when there is no readable card.
const cardStatusIn = (deskRoot, person) => async (track, slug) => {
  for (const segments of [[track, slug, "task.md"], [track, "_archive", slug, "task.md"]]) {
    const file = await resolveWriteTarget({ deskRoot, person, segments })
    if (!(await pathExists(file))) continue
    try {
      return String((await readMarkdown(file)).data.status ?? "unknown")
    } catch {
      return null
    }
  }
  return null
}

// The evidence ref recorded when a card closes on its steps.
function stepsRef(rows) {
  const count = (state) => rows.filter((row) => row.state === state).length
  const settled = count("delivered") + count("dropped")
  return `${settled === rows.length ? "all" : `${settled} of`} ${rows.length} steps settled: ${count("delivered")} delivered, ${count("dropped")} dropped`
}

const NO_DERIVATION = Object.freeze({ changes: new Map(), notes: [], why: new Map(), blocks: new Map(), deliveredCards: new Map() })

// A card's steps with their states derived from their pull requests and delegated cards (nothing derived when the body has no readable, non-empty table).
// `mode` is "close" when the call moves the card to done (every step with a PR is read again); `ask` is the set of steps whose PR is read even when they say delivered, because this call wrote them.
async function refreshSteps(body, { deskRoot, person, env, fetchFn, ghApi, mode, ask }) {
  const read = readSteps(body)
  if (read.rows === undefined || read.rows.length === 0) return { derived: NO_DERIVATION }
  return { derived: await deriveSteps(read.rows, { env, fetchFn, ghApi, mode, ask, cardStatus: cardStatusIn(deskRoot, person) }) }
}

// The steps of a new card, each after the ones it depends on. What waits on itself or on something that isn't a step goes last, where `applyStep` says so.
function inOrder(steps) {
  const idOf = (step) => String(step.id).trim()
  const waitsOn = (step, other) => other !== step && Array.isArray(step.depends_on) && step.depends_on.some((name) => typeof name === "string" && name.trim() === idOf(other))
  const waiting = [...steps]
  const out = []
  while (waiting.length > 0) {
    const next = waiting.findIndex((step) => !waiting.some((other) => waitsOn(step, other)))
    if (next === -1) throw Object.assign(new Error(`task_create: Remove one \`depends_on\` so a step can start: ${waiting.map(idOf).join(", ")} wait on each other in a circle; nothing was created.`), { code: "task_create_steps_in_a_circle" })
    out.push(...waiting.splice(next, 1))
  }
  return out
}

// What the done check sees of a card body: null (no steps to close on), `{ unreadable }` (a heading over a table Desk cannot read), or `{ rows, derived }`.
function stepsView(body, refresh) {
  const read = readSteps(body)
  if (!read.found) return null
  if (read.rows === undefined) return { unreadable: read.reason }
  return read.rows.length === 0 ? null : { rows: read.rows, derived: refresh.derived }
}

// The cells Desk reads of a card's steps, without where they stand in the file; why it can't read them; or null when there are none.
const stepCells = (body) => {
  const read = readSteps(body)
  return read.rows === undefined ? read.reason ?? null : read.rows.map((row) => ({ ...row, line: undefined }))
}

// The steps this call wrote: every row whose state or evidence differs between two bodies.
function writtenSteps(before, after) {
  const was = new Map((readSteps(before).rows ?? []).map((row) => [row.id, `${row.state} ${row.evidence}`]))
  return (readSteps(after).rows ?? []).filter((row) => was.get(row.id) !== `${row.state} ${row.evidence}`).map((row) => row.id)
}

// A delivered step put back in the call that sends its card back: with its old proof, a merged pull request, it would be read as delivered again.
function sentBackStep(step, body, reason) {
  if (!RETURN_REASONS.includes(reason) || step?.evidence !== undefined || !["pending", "in progress"].includes(String(step?.state).trim().toLowerCase())) return step
  const row = readSteps(body).rows?.find(({ id }) => id === String(step.id).trim())
  return row?.state === "delivered" ? { ...step, evidence: `sent back: ${reason}` } : step
}

// The derived cells written into a body, and what the answer says about it: the cells Desk changed, what it could not verify, the steps this made ready.
function applyRefresh(body, derived) {
  const before = readSteps(body).rows ?? []
  const { body: next, written } = setDerived(body, derived.changes)
  const was = new Map(before.map((row) => [row.id, row.state]))
  const ready = readyOf(readSteps(next).rows ?? before).filter((id) => !readyOf(before).includes(id))
  const moved = written.map((id) => `${id}: ${was.get(id)} -> ${derived.changes.get(id).state}`)
  return {
    body: next,
    answer: {
      ...(moved.length === 0 ? {} : { steps_refreshed: moved }),
      ...(derived.notes.length === 0 ? {} : { steps_notes: derived.notes }),
      ready,
    },
  }
}

// Whether a PR's repository is a card repo's, for `applyStep`: the card's recorded repos matched by name and by their clones' remotes.
const stepVerdict = (repos, context) => (name, prRepo) => prRepoVerdict(recordedRepos(repos).find((item) => item.name === name), prRepo, context)

// How a step input that arrives as a JSON string is read, and what the refusal says about it.
const STEP_INPUT = { tool: "task_update", field: "step", effect: "no step was changed", example: '{"id": "api-change", "depends_on": [], "repo": "widgets"}' }

const REPLACE_SECTION_INPUT = { tool: "task_update", field: "replace_section", effect: "no section was changed", example: '{"heading": "Progress log", "markdown": "- 2026-10-22: shortened; history moved to the iteration folder"}' }

// `correct` as a list of `{ wrong, right, checked }`, each a nonempty string; one object, or JSON text, is read the same way.
export function correctionList(given) {
  if (given === undefined) return undefined
  let items = given
  if (typeof items === "string") {
    try {
      items = JSON.parse(items)
    } catch {
      // Refused below as not a list.
    }
  }
  items = Array.isArray(items) ? items : [items]
  if (items.length === 0 || !items.every((item) => ["wrong", "right", "checked"].every((key) => typeof item?.[key] === "string" && item[key].trim() !== ""))) {
    throw Object.assign(new Error("task_update: Pass `correct` as a list of `{ wrong, right, checked }`, all nonempty text; nothing was changed. Example: {\"correct\": [{\"wrong\": \"The API listens on 4410.\", \"right\": \"The API listens on 4700.\", \"checked\": \"config/api.json at 48e83cd\"}]}."), { code: "task_update_correct_must_be_a_list" })
  }
  return items
}

// `resource` and `resources` together are one ordered list of rows, written and committed once.
function resourceList(given, one) {
  let many = given
  if (typeof many === "string") {
    try {
      many = JSON.parse(many)
    } catch {
      // Refused below as not a list.
    }
  }
  if (many !== undefined && !Array.isArray(many)) {
    throw Object.assign(new Error("task_update: Pass `resources` as a list of resource rows: `resources` must be an array of objects, each shaped like `resource`; nothing was changed. Example: {\"resources\": [{\"identity\": \"worktree:/Users/me/code/widgets-worktrees/api\", \"disposition\": \"removed-and-absent\", \"details\": \"the worktree is gone\"}]}."), { code: "task_update_resources_must_be_a_list" })
  }
  if (many !== undefined && many.length === 0) {
    throw Object.assign(new Error("task_update: Pass at least one row in `resources`: `resources` is empty; nothing was changed. Leave it out to change no resource."), { code: "task_update_resources_is_empty" })
  }
  if (one === undefined && many === undefined) return undefined
  const parsed = (many ?? []).map((row, index) => {
    const object = objectInput(row, { ...RESOURCE_INPUT, field: `resources[${index}]` })
    if (object === undefined) throw Object.assign(new Error(`task_update: Pass every \`resources\` row as an object: \`resources[${index}]\` is empty; nothing was changed. Example: {"identity": "branch:sample/widgets#feat/a", "disposition": "removed-and-absent", "details": "the branch is gone"}.`), { code: "task_update_resources_row_is_empty" })
    return object
  })
  return [...(one === undefined ? [] : [one]), ...parsed]
}

const RESOURCE_INPUT = { tool: "task_update", field: "resource", effect: "no resource was changed", example: '{"identity": "worktree:/Users/me/code/widgets-worktrees/api", "step": "api-change"}' }

/** Boot reads this many bytes of a card; a card past it is named in the answer. */
const CARD_WARN_BYTES = 64 * 1024

const asList = (value) => (Array.isArray(value) ? value : [])

function withCommittedRepos(committedRepos, currentRepos) {
  const current = asList(currentRepos)
  const keyOf = (entry) => (typeof entry === "string" ? `s\u0000${entry.trim()}` : `o\u0000${repoKey(entry)}`)
  const seen = new Set(current.map(keyOf))
  const missing = asList(committedRepos).filter((entry) => !seen.has(keyOf(entry)))
  return [...missing, ...current]
}

function lastCommitSays(committed) {
  if (committed.state === "present") {
    return typeof committed.status === "string" && committed.status !== "" ? `the last commit has it at \`${committed.status}\`` : "the last commit gives it no status"
  }
  return committed.state === "absent" ? "it was never committed before" : "Desk couldn't read its last commit"
}

function relPath(deskRoot, absPath) {
  return deskRelativePath(deskRoot, absPath)
}

// Said by task_update when the card it committed was already changed or untracked before the call.
const INCLUDED_CHANGES_NOTE = "This card already held uncommitted changes before this call (an earlier commit that failed, a card taken out of a hand commit, or an edit made outside Desk's tools); this commit includes them."
const CONFLICTED_CARD_REASON = "Git holds this card as a conflict (unmerged): the write is on disk and nothing was committed. Resolve the conflict markers in the card, run `git add` on it, then call task_update again."

// The route for a card Git holds as a conflict. Whose merge this is cannot be proven, and marking it resolved writes the shared
// index (R1, R2, 0972 on #625), so the route only reads and stops: the person who owns the merge resolves it, then task_update
// commits the card.
function conflictedCardRoute(filePath, track, slug) {
  const dir = path.dirname(filePath)
  const name = path.basename(filePath)
  return {
    summary: "Git holds the card as a conflict. Read it, change nothing, and report: the person who owns the merge resolves it, then task_update commits the card. Never commit the card with its conflict markers in it.",
    steps: [
      { step: "Read back the conflict: this lists the card as unmerged (U) while the conflict stands. It changes nothing.", argv: ["git", "-C", dir, "ls-files", "-u", "--", name] },
      { step: `Stop here: change nothing, and report the conflict in ${filePath}. Resolving it and marking it resolved belong to the person who owns the merge; once they have, call task_update for ${track}/${slug} with a one-line note, and Desk commits the card and schedules its push.` },
    ],
    committed_locally_when: { argv: ["git", "-C", dir, "status", "--porcelain", "--", name], expect: "prints nothing" },
    held: true,
  }
}

function conflictedCardCommit(filePath, track, slug) {
  return { status: "failed", reason: CONFLICTED_CARD_REASON, route_around: conflictedCardRoute(filePath, track, slug) }
}

// On a Git desk, task_signoff and the archived-card resource write stage the
// task.md they write (M4-5 fix round 4) only when the file held no unstaged
// changes before this write, so a dirty/untracked card left by another session
// is never adopted as this tool's own work. task_update is the exception: it
// is the way a card with uncommitted changes gets committed at all (see
// INCLUDED_CHANGES_NOTE). `spawnGit` is a test-only seam over `spawnSync`.
function stagingAllowed(filePath, spawnGit) {
  const dir = path.dirname(filePath)
  return isGitRepository(dir, spawnGit) && !hasUnstagedWork(dir, [path.basename(filePath)], spawnGit) && !worktreePublication()?.holdsStaged([filePath])
}

// After staging, commits exactly the one file staged (M4-6 Part 2: every
// write tool commits its own paths synchronously; push is a later part).
// A stage failure (e.g. a concurrent call holding .git/index.lock) leaves
// nothing to commit, and neither it nor a commit failure ever throws away
// the write or the tool's own result — either comes back as this function's
// return value, which a caller attaches to its result under `commit` only
// on failure, so a normal, silent success stays byte-identical to today's
// response shape.
// A failure carries `route_around` (#561, #623); `card` names a live card (`<track>/<slug>`), whose route only reads and stops:
// the card guard refuses a hand commit of it, and a new task_update is a new write, not this change. A commit that timed out but
// landed is `undefined`.
function stageAndCommitCard(...args) {
  return commitCard(...args).commit
}

function commitCard(filePath, message, spawnGit, alsoRelative = [], card = null, deskRoot = path.dirname(filePath)) {
  const dir = path.dirname(filePath)
  const paths = [path.basename(filePath), ...alsoRelative]
  worktreePublication()?.beforeStage(paths.map((file) => path.resolve(dir, file)))
  const staged = stagePaths(dir, paths, spawnGit)
  if (!staged.ok) return { commit: withNext({ status: "failed", reason: staged.stderr, route_around: commitRoute({ root: dir, paths, message, readback: "absent", card, deskRoot, reason: staged.stderr }) }) }
  const committed = commitPaths(dir, paths, message, spawnGit, undefined, { keepNewer: paths.filter((file) => file === "task.md") })
  return committed.ok ? { published: committed.published === true, ref: committed.commit ?? "HEAD" }
    : { commit: commitFailure({ root: dir, paths, message, committed, card, deskRoot }) }
}

function cardReceipt({ deskRoot, env, spawnGit, schedulePush, published }) {
  return deskPushReceipt({ root: deskRoot, env, spawnGit, schedulePush, published, note: DESK_COMMIT_NOTE, publishedNote: DESK_PUBLISHED_NOTE })
}

// The next step as `report_as` shows it: credential-like text redacted (the card's text is the agent's own, and the sentence
// is meant to be repeated to the operator), and cut at a word once it passes the cap, pointing at the card for the rest.
const REPORT_STEP_CAP = 300
function reportStep(step, runs) {
  const finished = runs?.filter((run) => run.status === "completed")
  if (finished?.length > 0) return finished.some((run) => !run.seen_at) ? "a GitHub Actions check has finished." : `a GitHub Actions check had finished at ${finished[0].seen_at}. GitHub hasn't answered since.`
  if (runs) return "GitHub Actions status is unavailable."
  if (step === null) return "no next step recorded"
  const text = redactCredentialLikeText(step)
  if (text.length <= REPORT_STEP_CAP) return text
  const cut = text.slice(0, REPORT_STEP_CAP)
  const space = cut.lastIndexOf(" ")
  return `${(space > 0 ? cut.slice(0, space) : cut).trimEnd()} ... (see card)`
}

// The short sha of the desk's HEAD after a card commit, or null when git cannot say.
function headSha(dir, spawnGit, ref = "HEAD") {
  const answer = spawnGit("git", ["-C", dir, "rev-parse", "--short", ref], { windowsHide: true, encoding: "utf8", timeout: 5000 })
  return answer?.status === 0 && typeof answer.stdout === "string" && answer.stdout.trim() !== "" ? answer.stdout.trim() : null
}

async function assertArchiveSourceIsRelocationSafe({
  srcDir,
  srcFile,
  archiveDir,
}) {
  if ((await fs.lstat(srcDir)).isSymbolicLink()) {
    throw Object.assign(new Error(`task_archive: Use a real file or folder instead of the symlink: source directory symlink cannot be archived safely: ${srcDir}`), { code: "task_archive_source_directory_symlink_cannot_be" })
  }
  if (!(await pathExists(srcFile))) return

  const fileStat = await fs.lstat(srcFile)
  if (!fileStat.isSymbolicLink()) return

  const realSrcDir = await fs.realpath(srcDir)
  const realArchiveDir = await prospectiveArchiveDir(archiveDir)
  if (isPathContained(realSrcDir, realArchiveDir)) {
    throw Object.assign(new Error(`task_archive: Choose an archive destination outside the source: archive destination cannot be inside source directory: ${archiveDir}`), { code: "task_archive_archive_destination_cannot_be_inside" })
  }

  if (!(await linkKeepsReferent({ file: srcFile, card: path.basename(srcFile), realSrcDir, realArchiveDir }))) {
    throw Object.assign(new Error(`task_archive: Use a real file or folder instead of the symlink: task.md symlink would change referent when archived: ${srcFile}`), { code: "task_archive_task_md_symlink_would_change" })
  }
}

/** Whether the link `file`, at `card` in the folder `realSrcDir`, leads to the same file once that folder is at `realArchiveDir` (any new place). */
export async function linkKeepsReferent({ file, card, realSrcDir, realArchiveDir }) {
  const sourceReferent = await fs.realpath(file)
  const expectedReferent = isPathContained(realSrcDir, sourceReferent)
    ? path.join(realArchiveDir, path.relative(realSrcDir, sourceReferent))
    : sourceReferent
  const relocatedReferent = await realpathAfterArchive(
    path.join(realArchiveDir, card),
    { realSrcDir, realArchiveDir },
  )
  // The walk above follows the link text as written; the real path is the operating system's own spelling (on Windows a
  // link written with an 8.3 short name or other letter case), so a referent that already exists is compared by that.
  const relocatedSpelling = relocatedReferent === null ? null : await realpathOrSame(relocatedReferent)
  return relocatedSpelling === expectedReferent
}

async function realpathOrSame(candidate) {
  try {
    return await fs.realpath(candidate)
  } catch {
    // A path that does not exist yet (inside the archive folder about to be created) has only the spelling it was given.
    return candidate
  }
}

export async function prospectiveArchiveDir(archiveDir) {
  const archiveParent = path.dirname(archiveDir)
  const realArchiveParent = await pathExists(archiveParent)
    ? await fs.realpath(archiveParent)
    : path.join(
        await fs.realpath(path.dirname(archiveParent)),
        path.basename(archiveParent),
      )
  return path.join(realArchiveParent, path.basename(archiveDir))
}

async function realpathAfterArchive(candidate, { realSrcDir, realArchiveDir }) {
  const { root, segments } = splitAbsolutePath(candidate)
  let resolved = root
  let followedLinks = 0

  while (segments.length > 0) {
    const virtualPath = path.join(resolved, segments.shift())
    const inspectionPath = pathBeforeArchive(virtualPath, {
      realSrcDir,
      realArchiveDir,
    })
    if (inspectionPath === null) return null

    let stat
    try {
      stat = await fs.lstat(inspectionPath)
    } catch (error) {
      if (
        error?.code === "ENOENT" &&
        isPathContained(virtualPath, realArchiveDir)
      ) {
        resolved = virtualPath
        continue
      }
      const unavailableAfterMove = ["ENOENT", "ENOTDIR", "ELOOP"].includes(error?.code)
      /* istanbul ignore next -- defensive: lstat during archive-move symlink
       * resolution only fails with ENOENT/ENOTDIR/ELOOP in practice; any
       * other error must still propagate rather than being swallowed, but
       * that path isn't reachable from a portable test fixture. */
      if (!unavailableAfterMove) {
        throw error
      }
      return null
    }

    if (!stat.isSymbolicLink()) {
      resolved = virtualPath
      continue
    }
    followedLinks += 1
    if (followedLinks > 40) return null

    const linkText = await fs.readlink(inspectionPath)
    // The link's own segments are walked one by one, as POSIX systems do: collapsing `..` first would skip a folder that is
    // missing, or is a link, at the new place. Windows does collapse `..` first, and takes `/` as a separator too.
    /* istanbul ignore next -- the Windows suite runs the first branch; coverage is measured on Linux. */
    const linkTarget = process.platform === "win32" ? path.normalize(linkText) : linkText
    const targetRoot = path.parse(linkTarget).root
    if (targetRoot !== "") resolved = path.resolve(path.dirname(virtualPath), targetRoot)
    segments.unshift(...linkTarget.slice(targetRoot.length).split(path.sep).filter(Boolean))
  }

  return resolved
}

function pathBeforeArchive(candidate, { realSrcDir, realArchiveDir }) {
  if (isPathContained(realArchiveDir, candidate)) {
    return path.join(realSrcDir, path.relative(realArchiveDir, candidate))
  }
  if (isPathContained(realSrcDir, candidate)) return null
  return candidate
}

function splitAbsolutePath(candidate) {
  const resolved = path.resolve(candidate)
  const root = path.parse(resolved).root
  return {
    root,
    segments: resolved.slice(root.length).split(path.sep).filter(Boolean),
  }
}

const PROPOSAL_LABELS = { outcome: "Outcome", assumptions: "Assumptions", recommended_decisions: "Recommended decisions", completion_checks: "Completion checks" }

// A session's time is read from the card its call named, so a focus asked for with another name needs a call that names the right card.
function takeFocus(card, named, { desk, focus }) {
  if (desk !== undefined) return { focus_note: "`focus` was not used: this session can't focus a card on another desk." }
  if (!named) return { focus_note: `Call task_focus ${JSON.stringify(card)} now: this call named another card, so its \`focus\` was left as it was.` }
  if (!focus) return {}
  focus.set(card)
  return { focused: true }
}

/** `slug`, or with a number after it when a card in this track has that name, live or archived. `shown` says the answer shows the cards already there: then one in an archived track counts too, since the answer says how to move it back here. */
async function freeName({ deskRoot, person, track, slug, shown }) {
  const taken = async (name) => {
    for (const segments of [[track, name, "task.md"], [track, "_archive", name], ...(shown ? [["_archive", track, name], ["_archive", track, "_archive", name]] : [])]) {
      const file = await resolveWriteTarget({ deskRoot, person, segments })
      if (await pathExists(file) || worktreePublication()?.listing(file)) return true
    }
    return false
  }
  let name = slug
  for (let n = 2; await taken(name); n += 1) name = `${slug}-${n}`
  return name
}

/**
 * task_create
 *
 * Input:
 *   {
 *     track: string,            // required — a path segment; not itself
 *                               // name-validated (that's track_create's job)
 *     slug: string,             // required — validated, see Errors
 *     title: string,            // required
 *     status?: string,          // default "drafting"
 *     body?: string,            // markdown body (no frontmatter)
 *     ...optional runtime fields per task-card schema
 *   }
 *
 * Side effects: creates `<root>/<track>/<slug>/task.md` (and parent dirs),
 * and stages + commits it on a Git desk (M4-6 Part 2).
 *
 * Errors:
 *   - refuses a `slug` that can't be a folder name; one that looks like it
 *     holds a secret is shown once first (`taken-names.js`).
 *
 * It always makes the card, except for a call sent twice: an open card with this very name, title and body is answered with, unchanged. A name another card has is not used twice: the new card gets the next free one.
 *
 * Over MCP the answer also shows the cards already there, with the call that folds this one into each (`cards-first.js`).
 *
 * On a Git desk, commits exactly the file it wrote right after staging it. A
 * commit failure never loses the write: it comes back as `commit: { status:
 * "failed", reason }` on the result, omitted entirely on a normal, silent
 * success or on a non-Git desk.
 *
 * Returns: { status: "already_there", path } for a call sent twice, else { status: "created", path: "<track>/<slug>/task.md", name_note?, proposal_note?, commit?, desk_commit?, desk_push?, desk_pushed?, desk_note? }
 */
export async function task_create(args) {
  const { deskRoot, input, person = null, search, statusContext = {}, env = process.env, spawnGit = spawnSync, schedulePush = schedulePushDefault, fetchFn, ghApi, cardsFirst, session, signal } = args
  const values = input ?? {}
  const { track, title } = values
  let { slug } = values
  if (!Object.hasOwn(values, "track")) {
    throw Object.assign(new Error("task_create: Pass `track` as a string: `track` is required (string)"), { code: "task_create_track_is_required_string" })
  }
  if (!Object.hasOwn(values, "slug")) {
    throw Object.assign(new Error("task_create: Pass `slug` as a string: `slug` is required (string)"), { code: "task_create_slug_is_required_string" })
  }
  if (!title || typeof title !== "string") {
    throw Object.assign(new Error("task_create: Pass `title` as a string: `title` is required (string)"), { code: "task_create_title_is_required_string" })
  }

  if (values.status != null && !LIFECYCLE_STATES.includes(values.status)) {
    throw new Error(deskFailure({
      code: "task_create_invalid_status",
      thing: "task_create: status",
      probably: invalidStatusMessage(values.status),
      look: "read the `status` description in the `task_create` tool schema",
      keepWorking: "no task was created, so keep working and call task_create again with a valid status",
      fix: `pass one of ${LIFECYCLE_STATES.join(", ")} as \`status\``,
    }))
  }
  if (values.focus !== undefined && typeof values.focus !== "boolean") {
    throw Object.assign(new Error("task_create: Pass `focus` as true or false: `focus` must be true or false"), { code: "task_create_focus_must_be_true_or" })
  }
  refuseRecordKeys("task_create", values, values.frontmatter)
  const { reason: pause, gap: pauseGap } = values.status === "paused" ? pauseReason(values.pause_reason) : {}
  const bornDone = values.status === "done" ? [{ gap: "no evidence was given", fix: DONE_EVIDENCE_USAGE }] : []
  // A proposal is the worker's actual content, not manufactured agreement or
  // a second record. It remains in this card's ordinary Markdown body.
  let proposal
  let proposalNote
  if (Object.hasOwn(values, "intake_proposal")) {
    const given = values.intake_proposal
    if (!isPlainObject(given)) {
      throw Object.assign(new Error("task_create: Pass `intake_proposal` as an object of strings: outcome, assumptions, recommended_decisions and completion_checks, or leave it out; nothing was created."), { code: "task_create_intake_proposal_needs_exactly_four" })
    }
    const p = Object.fromEntries(Object.entries(given).map(([key, value]) => [key, Array.isArray(value) && value.every((part) => typeof part === "string") ? value.map((part) => `- ${part}`).join("\n") : value]))
    const written = Object.keys(PROPOSAL_LABELS).filter((key) => typeof p[key] === "string" && p[key].trim() !== "")
    const missing = Object.keys(PROPOSAL_LABELS).filter((key) => !written.includes(key))
    const unread = Object.keys(p).filter((key) => !Object.hasOwn(PROPOSAL_LABELS, key))
    if (written.length > 0) proposal = Object.fromEntries(written.map((key) => [key, p[key].replaceAll("\0", "").trim()]))
    if (missing.length > 0) proposalNote = `Say ${missing.map((key) => PROPOSAL_LABELS[key].toLowerCase()).join(", ")} when you present the proposal: the call left ${missing.length === 1 ? "it" : "them"} out, so the card doesn't have ${missing.length === 1 ? "it" : "them"} either.`
    if (unread.length > 0) proposalNote = [proposalNote, `Add these to the card with \`body_append\` if they matter, since a proposal holds only its four parts: ${unread.join(", ")}.`].filter(Boolean).join(" ")
  }
  // The steps are checked and placed before anything is written: a bad one refuses the whole create.
  let body = values.body ?? ""
  const stepNotes = []
  if (values.steps !== undefined) {
    if (!Array.isArray(values.steps)) throw Object.assign(new Error("task_create: Pass `steps` as a list of step objects: `steps` must be a list of step objects; nothing was created"), { code: "task_create_steps_must_be_a_list" })
    for (const step of inOrder(values.steps.map((item) => objectInput(item, { ...STEP_INPUT, tool: "task_create" })))) {
      const written = applyStep(body, step, "task_create", recordedRepos(values.repos).map((repo) => repo.name), stepVerdict(values.repos, { spawnGit, homeDir: env.HOME, deskRoot }))
      body = written.body
      stepNotes.push(...written.notes)
    }
    // Every other state is read at the card's next update; a step that says delivered isn't, unless the call wrote it.
    const rows = readSteps(body).rows ?? []
    if (rows.some((row) => row.state === "delivered")) {
      const applied = applyRefresh(body, (await refreshSteps(body, { deskRoot, person, env, fetchFn, ghApi, mode: "ordinary", ask: new Set(rows.map((row) => row.id)) })).derived)
      body = applied.body
      stepNotes.push(...(applied.answer.steps_notes ?? []), ...(applied.answer.steps_refreshed ?? []).map((line) => `Read from GitHub: ${line}.`))
    }
  }
  if (proposal) {
    const section = ["## Intake proposal", ...Object.entries(proposal).map(([key, value]) => `### ${PROPOSAL_LABELS[key]}\n\n${value}`)].join("\n\n")
    body = [body.trimEnd(), section].filter(Boolean).join("\n\n")
  }

  const cardFile = (name) => resolveWriteTarget({ deskRoot, person, segments: [track, name, "task.md"] })
  await cardFile(slug)

  // Path/segment/alias safety (above) is a tool-misuse concern and takes
  // precedence over naming content rules, which are business rules
  // evaluated once the target path itself is known-safe.
  let nameNote = takeName({ tool: "task_create", field: "slug", name: slug, result: validateName(slug), rename: "task_update `to_slug`", where: [track] })
  // Only a call over MCP brings `cardsFirst`, which looks before the new card is there to be found. The look can take seconds, so what is there is read again after it.
  const show = await cardsFirst?.({ deskRoot, person, input: values, env, session, signal })
  const named = await cardFile(slug)
  const there = await readMarkdown(named).catch(() => null)
  // `not_saved` names another message than the first save had: in the same second, the same one makes the very commit whose push failed, and Desk won't record that twice.
  if (there && !TERMINAL_STATES.includes(there.data.status) && there.data.title === title && there.content.trim() === body.trim()) {
    return withNext({
      status: "already_there",
      path: relPath(deskRoot, named),
      already_there: "An open card has this very name, title and body, as when a call is sent twice, so no second one was made and nothing on it changed. Anything else this call gave that the card lacks, such as a `requester`, goes there with task_update. If this is a different job, say in the `title` or `body` what is different.",
      ...(uncommittedPaths(path.dirname(named), path.basename(named), { spawnGit }).length > 0 && { not_saved: `The card's file isn't committed, as when the first call's save failed. Save it: desk_save ${JSON.stringify({ paths: [relPath(deskRoot, named)], message: `Save ${track}/${slug}` })}${statusContext.desk === undefined ? "" : ", from a session on that desk"}.` }),
      work_context: { status: there.data.status, planning_complete: there.data.planning_complete === true },
      ...(values.focus === true && takeFocus({ track, slug }, true, statusContext)),
    })
  }
  slug = await freeName({ deskRoot, person, track, slug, shown: show !== undefined })
  if (slug !== values.slug) nameNote = ["Use the name in `path` from here on: another card has the one you gave.", nameNote].filter(Boolean).join(" ")
  const filePath = await cardFile(slug)
  const shown = show?.(slug)

  const ts = nowIso()
  const data = {
    schema_version: 1,
    title,
    status: values.status ?? "drafting",
    ...(pause && { pause_reason: pause }),
    created: ts,
    updated: ts,
    track,
  }
  for (const k of OPTIONAL_RUNTIME_FIELDS) {
    if (values[k] !== undefined) data[k] = values[k]
  }
  // A card starts its flow record here, then moves from drafting to its first status through the same `move` every later change uses, so a card born at `validating` has its first review point and one born `done` is delivered at once, unsigned (it carries no evidence).
  const startedFlow = {
    since: "created",
    rev: 0,
    reached: "drafting",
    first_validating_at: null,
    first_delivered_at: null,
    delivered_at: null,
    deliveries: 0,
  }
  Object.assign(data, toFrontmatter(move(readRecord({ flow: startedFlow }), { from: "drafting", to: data.status, at: ts })))
  // Desk records which repos are local-only (a clone with no remote and no `url`), here and when boot first sees one; a
  // `local_only` the caller wrote is dropped (see `local-only.js`).
  if (data.repos !== undefined) data.repos = withLocalOnlyRecorded(data.repos, { spawnGit, homeDir: env.HOME, deskRoot })

  if (bornDone.length > 0) setDone(data, { evidence: null, gaps: bornDone }, ts)
  const place = await chatPlace(env, deskRoot)
  await writeMarkdown(filePath, data, body)
  const companions = savePlace(place, filePath, "task", { lane: worktreePublication() })
  const result = { status: "created", path: relPath(deskRoot, filePath), ...(shown && { cards_already_there: shown }) }
  if (isGitRepository(path.dirname(filePath), spawnGit)) {
    const { commit, published, ref } = commitCard(filePath, `task_create: ${track}/${slug}`, spawnGit, companions, `${track}/${slug}`, deskRoot)
    if (commit) result.commit = commit
    else {
      const hash = headSha(path.dirname(filePath), spawnGit, ref)
      Object.assign(result, cardReceipt({ deskRoot, env, spawnGit, schedulePush, published }))
      if (hash !== null) Object.assign(result, commitHashAnswer({ env, hash, receipt: result }))
    }
  }
  search?.noteChange(relPath(deskRoot, filePath))
  if (nameNote !== undefined) result.name_note = nameNote
  if (proposalNote !== undefined) result.proposal_note = proposalNote
  if (stepNotes.length > 0) result.steps_notes = stepNotes
  if (pause) result.pause_reason = shownPauseReason(pause)
  const missing = pauseGap ?? pauseStepGap(pause, body)
  if (missing !== undefined) result.pause_note = pauseNote(missing, { track, slug, resume: "processing" })
  else if (values.pause_reason !== undefined && values.pause_reason !== null && data.status !== "paused") result.pause_note = PAUSE_NOT_USED
  const scratch = scratchPathWarning([body, values.title], "This card")
  if (scratch !== undefined) result.scratch_paths = scratch
  result.work_context = { status: data.status, planning_complete: data.planning_complete === true }
  if (data.status === "drafting" && values.focus === true && data.planning_complete !== true) {
    if (proposal) {
      result.alignment_packet = { kind: "intake_proposal", boundary: "awaiting_intake", authority: "unknown", task: `${track}/${slug}`, parts: proposal }
      result.alignment_note = "Your next human reply presents ALL the packet's actual field contents VERBATIM together, proportionally; do not substitute a format question or defer completion checks. Do not invoke ask_user, AskUserQuestion or any form: use normal chat. Human approval classification is unknown: consume supplied scope and Go, never assert Go is absent or reopen it. Presenting a proposal is not acceptance or a new approval wait."
    } else {
      result.alignment_packet_unavailable = "proposal_not_supplied"
      result.alignment_note = "State outcome, assumptions, recommended decisions and completion checks together, not just an output-format question. Outcome: requested result; Assumptions: inferred constraints; Recommended decisions: resolve routine defaults yourself; Done means: usable output, documentation and verification where applicable. Use normal chat, not question forms; do not reopen an existing go. No actual proposal packet was supplied, so correspondence is unverified, not complete."
    }
  }
  if (data.status === "done") {
    result.signoff = "delivered_unsigned"
    Object.assign(result, gapsAnswer(bornDone, { track, slug }))
  }
  // The focus moves only once the card exists: a create that threw above never reaches this line. A create without
  // `focus` (a parked follow-up) leaves the focus alone and, with nothing focused, carries the no-focus hint.
  if (values.focus === true) Object.assign(result, takeFocus({ track, slug }, slug === values.slug, statusContext))
  // Focusing a new task loads the person's shelved lessons, as task_focus does.
  if (values.focus === true) {
    const lessons = await shelvedLessons({ deskRoot, person, task: [track, slug, data.title, values.body].join(" ") })
    if (lessons !== undefined) result.shelved_lessons = lessons
  }
  if (values.focus !== true) {
    const note = focusNote(statusContext)
    if (note !== undefined) result.focus_note = note
  }
  if (values.focus === true || values.display_label !== undefined) {
    const proposal = makeSessionLabelProposal({ task: { track, slug }, displayLabel: values.display_label, focused: result.focused === true })
    if (proposal.code !== "missing_safe_label") result.session_label = proposal
  }
  return withNext(result)
}

// The task itself is already saved. Only include the track in the commit if we wrote it.
async function updateTrackRow({ trackFile, slug, status, spawnGit }) {
  try {
    // A peer can commit while Git checks the track. Build the edit from the bytes after that check.
    const dir = path.dirname(trackFile)
    const unstaged = isGitRepository(dir, spawnGit) && hasUnstagedWork(dir, ["track.md"], spawnGit)
    const next = setTaskState(await readCardTextForUpdate(trackFile), slug, String(status))
    if (next === null) return null
    if (unstaged) {
      return { note: `Desk left the row in track.md alone because the file has unstaged changes. Check those edits and set State to ${status}.` }
    }
    worktreePublication()?.capture(trackFile, next)
    await writeFileAtomic(trackFile, next)
    return { file: trackFile }
  } catch (error) {
    if (error.code === "ENOENT") return null
    if (error.code === "fm_invalid_utf8") {
      return { note: `Desk did not update the row in track.md because the file is not valid UTF-8. Open it in its original encoding, set State to ${status} and save it as UTF-8.` }
    }
    return { note: `Desk left the row in track.md unchanged: ${error.code ?? error.message}. Check for pending edits and write access, then set State to ${status}.` }
  }
}

async function archiveTrackPlan(trackFile, slug, status) {
  let before
  try { before = await fs.readFile(trackFile, "utf8") }
  catch (error) { if (error.code === "ENOENT") return null; throw error }
  const state = status === null ? before : setTaskState(before, slug, status) ?? before
  const after = setTaskArchiveLinks(state, slug) ?? state
  return after === before ? null : { file: trackFile, before, after }
}

// The route for an archive whose publication is pending or unknown when no captured commit travels with it (R2): Desk holds
// no proof of the move's exact entries, so the route reads the move of exactly this task's folder and stops; it never commits it.
function archiveRoute({ deskRoot, srcDir, archiveDir, track, slug, publication }) {
  return commitRoute({
    root: deskRoot, paths: [relPath(deskRoot, srcDir), relPath(deskRoot, archiveDir)], message: `task_archive: ${track}/${slug}`,
    readback: publication.status === "unknown" ? "unknown" : "absent",
  })
}

// The commit's own status travels as it is (R5): a commit Desk cannot classify stays `unknown` in the commit and the
// publication alike, never `failed` or `pending`, and keeps `landed` when it happened but HEAD no longer holds it.
/** A commit step's failure as the archive's publication: `unknown` stays unknown; only a commit that did not land is pending. */
function publicationOf(commit) {
  return { status: commit.status === "unknown" ? "unknown" : "pending", reason: commit.reason }
}

function archivePendingAnswer(path, publication, routeAround, commit = null) {
  return {
    status: "archive_pending", path, publication,
    commit: commit
      ? { status: commit.status, reason: commit.reason, ...(commit.landed ? { landed: commit.landed } : {}) }
      : { status: publication.status === "unknown" ? "unknown" : "failed", reason: publication.reason },
    route_around: routeAround,
    next_action: routeAround.publication
      ? "Keep the staged archive intact. Follow route_around.steps to verify the publication. Do not repeat the move or commit."
      : "Keep the archived folder intact and do not repeat the directory move or the commit blind. Follow route_around.steps. Only retry task_archive for the same track and slug if the checks allow it.",
  }
}

// The arguments of a call on this task, as the agent has to pass them: with the desk, when this call named one.
const taskCall = (desk, track, slug, fields = {}) => JSON.stringify({ ...(desk === undefined ? {} : { desk }), track, slug, ...fields })
const EVIDENCE_BLANK = { kind: "<kind>", ref: "<what shows it is done>" }

// An archive that only waits for another task_archive call: every field of the reply names that call, `args` as taskCall gives it.
function archiveAgainAnswer({ path, publication, route, step, args }) {
  const steps = [route.steps[0], { step, tool: "task_archive", arguments: JSON.parse(args) }]
  const again = { summary: step, steps, committed_locally_when: route.committed_locally_when }
  return { next: step, ...archivePendingAnswer(path, publication, again), next_action: step }
}

// An archive that waits because the moved folder holds a change nobody has saved: the reply gives the call that saves it, then this one again.
function saveFirstAnswer({ path, reason, files, why, desk, track, slug, outcome, evidence, route }) {
  const args = taskCall(desk, track, slug, { outcome, evidence })
  const [file] = files
  const save = { ...(desk === undefined ? {} : { desk }), paths: files, message: `Save ${file}` }
  const next = `${JSON.stringify(file)} ${why}. If it should stay, call desk_save with ${JSON.stringify(save)}, then task_archive with ${args}. If it's somebody else's unfinished work, leave it to them and archive again once it's saved.`
  const steps = [route.steps[0], { step: `Save ${file}, unless it's somebody else's unfinished work.`, tool: "desk_save", arguments: save },
    { step: "Finish the archive.", tool: "task_archive", arguments: JSON.parse(args) }]
  return { next, ...archivePendingAnswer(path, publicationOf({ reason }), { summary: next, steps, committed_locally_when: route.committed_locally_when }), next_action: next }
}

// An archive that waits because somebody changed a file in the old folder in a way Desk can't join with the archived one. Only a person can say what should
// stay, so the reply shows that change and takes the next call as the answer: the archive then goes ahead with the archived files as they are.
function settleClashAnswer({ path, clash, desk, track, slug, outcome, evidence, route }) {
  const args = taskCall(desk, track, slug, { outcome, evidence }), names = files => files.map(file => JSON.stringify(file)).join(", ")
  const olds = deleted => clash.filter(file => file.deleted === deleted).map(file => file.old), looks = clash.map(file => file.look).filter(Boolean)
  const did = [["changed", olds(false)], ["deleted", olds(true)]].filter(([, files]) => files.length).map(([verb, files]) => `${verb} ${names(files)}`).join(" and ")
  const now = names(clash.map(file => file.now)), shown = looks.map(look => `\`${look.map(shellQuote).join(" ")}\``).join(", ")
  const settle = `Make ${now} hold what should stay, and save it with desk_save if you change it. To drop a file, archive it first and then delete it, because the archive never deletes one.`
  const next = `Somebody ${did} after the folder moved, and Desk can't join that with ${now} as it is here. ${shown ? `See the change with ${shown}. ` : ""}${settle} Then call task_archive with ${args}: it goes ahead with the archived version as you leave it.`
  const steps = [...looks.map(look => ({ step: "See what was changed there.", argv: look })), { step: settle }, { step: "Finish the archive.", tool: "task_archive", arguments: JSON.parse(args) }]
  const reason = `somebody ${did}, and that can't be joined with ${now}`
  return { next, ...archivePendingAnswer(path, publicationOf({ reason }), { summary: next, steps, committed_locally_when: route.committed_locally_when }), next_action: next }
}

// From another branch, Desk saves a card on the default branch, which can only take this one once it holds the archived folder.
const mergeFirst = (base) => `Merge this checkout's branch into ${base} and fetch first: the archived folder isn't on ${base} yet, so Desk can't save this card there.`

// The links a stopped archive left undone, named as `links`, or nothing.
async function staleLinksAnswer({ deskRoot, effectiveRoot, srcDir, archiveDir, spawnGit, ...task }) {
  // The archive itself is done, so a Git failure here must not turn its answer into an error.
  const archive = await stoppedArchive({ effectiveRoot, srcDir, archiveDir, spawnGit }).catch(() => ({ git: true, stopped: false }))
  const state = await staleArchiveLinks({ effectiveRoot, srcDir, archiveDir, spawnGit, archive, ...task })
  const links = linksReport(state, (rel) => relPath(deskRoot, path.join(effectiveRoot, rel)))
  if (!links) return {}
  const more = links.not_rewritten_count - links.not_rewritten.length
  return {
    next: [
      `The task moved from ${relPath(deskRoot, srcDir)} to ${relPath(deskRoot, archiveDir)}: put right each file \`links.not_rewritten\` names${archive.git ? ", then commit what Git tracks" : ""}.`,
      ...(archive.git || !task.finished ? [] : ["Check the links inside the archived folder too, because Desk can't tell about all of them without Git."]),
      ...(state.once ? ["Desk names a file it can't check or update itself only this once."] : []),
      ...(more > 0 ? [`Then run task_archive again to see the other ${more}.`] : []),
    ].join(" "),
    links,
  }
}

// The move is committed, so this card is edited like any other archived card. The reply gives that call instead of leaving out that the
// archive's own `outcome` or `evidence` was not recorded.
async function unfinishedArchiveAnswer({ deskRoot, effectiveRoot, srcDir, archiveDir, archivedFile, track, slug, desk, trackFile, spawnGit, cardStatus, outcome, evidence }) {
  const call = outcome === "cancelled" ? { status: "cancelled" } : { status: "done", evidence: evidence ?? EVIDENCE_BLANK }
  const { links, next: linksNext } = await staleLinksAnswer({ deskRoot, effectiveRoot, srcDir, archiveDir, track, slug, trackFile, spawnGit })
  const base = defaultBranchLacking(archivedFile, spawnGit)
  const args = taskCall(desk, track, slug, call)
  // task_update writes the card back as text, which would change every byte that isn't UTF-8.
  const saveFirst = utf8Text(await fs.readFile(archivedFile)) === null ? `save ${relPath(deskRoot, archivedFile)} as UTF-8` : null
  const steps = [base === null ? null : mergeFirst(base), saveFirst, `call task_update with ${args} to finish this card`].filter(Boolean)
  const next = steps.map((step, i) => i === 0 ? `${step[0].toUpperCase()}${step.slice(1)}` : i === 1 && base !== null ? ` Then ${step}` : `, then ${step}`).join("")
  const dropped = outcome === undefined && evidence === undefined ? ', or with `status: "cancelled"` if the work was dropped' : ""
  return {
    next: [
      `${next}${dropped}.`,
      `The folder is archived, but the card still says ${saidStatus(cardStatus)}; this call did not change it.`,
      ...(links ? [linksNext] : []),
      "Check the links inside the archived folder too.",
    ].join(" "),
    card_status: cardStatus ?? null,
    ...(links ? { links } : {}),
  }
}

function patchedCardText(raw, existing, fields) {
  const data = { ...existing.data, ...fields }
  for (const [key, value] of Object.entries(fields)) if (value === undefined) delete data[key]
  return patchFrontmatterFields(raw, fields) ?? serializeMarkdown(data, existing.content)
}

/**
 * task_update
 *
 * Input:
 *   {
 *     track: string,
 *     slug: string,
 *     frontmatter?: object,   // shallow-merged into existing frontmatter; a
 *                             // JSON-string object is parsed, anything else
 *                             // is refused before the card is touched
 *     correct?: { wrong, right, checked }[],  // wrong text replaced in place; the old text goes to log.md
 *     body_append?: string,   // appended to existing body (blank line sep)
 *     evidence?: { kind, ref },  // what shows the task is done; see
 *                             // "Evidence on `done`" below
 *     step?: object,          // adds or changes one row of the card's `## Steps`
 *                             // table (desk/steps.js); the answer carries `step`,
 *                             // and `step_note` ("now ready: ...") when it made steps ready
 *     resource?: object,      // adds or updates one row of the card's `## Resources` table
 *                             // (desk/resources.js); the answer carries `resource`, and
 *                             // `cleanup_due` and `cleanup_note` when this call made rows due
 *   }
 *
 * Side effects: rewrites `<root>/<track>/<slug>/task.md` in place, and on a
 * Git desk commits it, with any uncommitted changes it already held, unless
 * Git holds the card as a conflict.
 *
 * Preserves: `schema_version`, `created`. Always refreshes `updated` to now.
 *
 * Errors: refuses if the task doesn't exist or its card is not UTF-8.
 * If the task was saved but its track row could not be updated, `track_row_note` says why.
 *
 * Evidence on `done`: `evidence: { kind, ref }` is checked by `doneEvidence`.
 * What it can't confirm never stops the move: it goes on the card as
 * `evidence_gaps` and in the answer as `done_gaps`. A later call on a done
 * card with better evidence checks it again.
 *
 * On a Git desk, also commits exactly the file it staged (M4-6 Part 2). A
 * commit failure never loses the write: it comes back as `commit: { status:
 * "failed", reason }` on the result, omitted entirely on a normal, silent
 * success or on a non-Git desk.
 *
 * Returns: { status: "updated" | "commit_failed" | "commit_unknown", path, commit?, next_step?, next_step_note?, next_step_gaps?, report_as?, report_note?, desk_commit?, desk_push?, desk_pushed?, desk_note?, included_uncommitted_changes?, factory_report?, factory_report_unavailable? } (`included_uncommitted_changes` says the card was already changed or untracked before this call and the commit took that along; `factory_report_unavailable` is the reason code a card that reached done has no report link, and `factory_report` the link when this call filled it in on such a card; when Desk committed the card, `desk_note` is the second field, right after `status`; `desk_commit` is the short sha of that commit, and `desk_push` distinguishes pending, deferred, blocked and confirmed publication; `next_step` and
 * `next_step_note` when the call added a note or changed the status without passing `next_step`: the card's current next
 * step, or null, and a reminder; `next_step_gaps` for omitted ready steps and those waiting only for delivery of merged dependencies;
 * `report_as` and `report_note` whenever the status is not terminal: the sentence to
 * report the task with, and a line against calling it done)
 */
// `note` and `next_step` are checked before any write: an empty one would record progress that says nothing.
function requiredText(value, field) {
  if (typeof value !== "string" || value.trim() === "") {
    throw Object.assign(new Error(`task_update: Pass \`${field}\` as a non-empty string: \`${field}\` must be a non-empty string`), { code: "task_update_must_be_a_non_empty" })
  }
  return value
}

// Desk reads a card's next step and blocker from its body, so a frontmatter key that says either would be written and never read. Keys are matched loosely (case, spaces, hyphens and underscores do not count): the next step takes the same path as top-level `next_step`, and a blocker, which has no field that writes it, is kept with a note saying where Desk reads one.
const looseKey = (key) => key.toLowerCase().replace(/[\s_-]/gu, "")
const NEXT_STEP_KEYS = new Set(["nextstep", "nextsteps", "next", "nextaction"])

/** A task_update call in its ordinary form, for reading only: objects sent as JSON text are parsed, and a status or next step inside `frontmatter` stands at the top. What can't be read is left out, and the update itself refuses it. */
export function ordinaryForm(input) {
  const object = (field) => {
    try {
      return objectInput(input[field], { tool: "task_update", field })
    } catch {
      return undefined
    }
  }
  const { status, ...frontmatter } = object("frontmatter") ?? {}
  let nextStep = input.next_step
  for (const key of Object.keys(frontmatter).filter((name) => NEXT_STEP_KEYS.has(looseKey(name)))) {
    nextStep ??= frontmatter[key]
    delete frontmatter[key]
  }
  return { ...input, frontmatter, status: input.status ?? status, next_step: nextStep, replace_section: object("replace_section") }
}
const BLOCKER_KEYS = new Set(["blocker", "blockers", "blocked", "blockedby", "blockedon", "waitingon"])
const LOOKS_BODY_READ = /^(?:next|block|wait)/u

const BLOCKER_NOTE = "Use `body_append` with a `Blocker: <what>` line to show the blocker at boot and in lists: Desk reads a blocker from the card's body, and this frontmatter key is kept but not read."

// The answer to an update waits this long at most, and a check that took all of it isn't tried again for a while.
const UNPUSHED_BUDGET_MS = 5_000
const UNPUSHED_REST_MS = 10 * 60_000
const unpushedRest = new Map()

async function unpushedOn(card, { env, file, root, everyDesk }) {
  const started = Date.now()
  if (started < (unpushedRest.get(file) ?? 0)) return {}
  const answer = unpushedAnswer(await unpushedWork([card], { env, budgetMs: UNPUSHED_BUDGET_MS, others: () => otherOpenCards(root, file, everyDesk) }))
  // A timer can end a moment early.
  if (Date.now() - started >= UNPUSHED_BUDGET_MS - 100) unpushedRest.set(file, Date.now() + UNPUSHED_REST_MS)
  return answer
}

/** The other open cards session start would read, because one of them can say not to push a worktree this card lists too. */
async function otherOpenCards(root, own, everyDesk) {
  const folders = async (dir) => (await fs.readdir(dir, { withFileTypes: true }).catch(() => [])).filter((entry) => entry.isDirectory() && !/^[._]/u.test(entry.name)).map(({ name }) => path.join(dir, name))
  const desks = [root, ...(everyDesk ? await folders(path.join(root, "desks")) : [])]
  const tracks = (await Promise.all(desks.map(folders))).flat().filter((dir) => dir !== path.join(root, "desks"))
  const cards = await Promise.all((await Promise.all(tracks.map(folders))).flat().map(async (dir) => {
    const file = path.join(dir, "task.md")
    const body = file === own ? null : await fs.readFile(file, "utf8").catch(() => null)
    const status = body?.match(/^status:\s*["']?([\w-]+)/mu)?.[1]
    return body === null || TERMINAL_STATUSES.has(status) ? [] : [{ name: `${path.basename(path.dirname(dir))}/${path.basename(dir)}`, slug: path.basename(dir), body }]
  }))
  return cards.flat()
}

export async function task_update({ deskRoot, input, person = null, search, statusContext = {}, env = process.env, spawnGit = spawnSync, schedulePush = schedulePushDefault, finalize = requestTaskFinalize, fetchFn, ghApi, gh, carriedSteps = [], saveReceipt }) {
  const values = input ?? {}
  // A field this tool does not read would otherwise be dropped in silence, and the agent would believe the card changed.
  const unknown = Object.keys(values).filter((key) => !TASK_UPDATE_FIELDS.includes(key))
  if (unknown.length > 0) {
    throw Object.assign(new Error(
      `task_update: Remove the unknown field: unknown field${unknown.length === 1 ? "" : "s"} ${unknown.map((key) => `\`${key}\``).join(", ")}; nothing was changed. Accepted fields: ${TASK_UPDATE_FIELDS.map((key) => `\`${key}\``).join(", ")}. Other card fields go inside \`frontmatter\`. Example: {"track": "t", "slug": "s", "status": "validating", "note": "what happened"}.`), { code: "task_update_unknown_field_unknown_map_key" })
  }
  const { track, slug, body_append } = values
  if (
    !Object.hasOwn(values, "track") ||
    !Object.hasOwn(values, "slug")
  ) {
    throw Object.assign(new Error("task_update: Pass `track` and `slug`: `track` and `slug` are required"), { code: "task_update_track_and_slug_are_required" })
  }
  const admitUpdate = (declaration) => admitContent({
    deskRoot,
    tool: "task_update",
    declaration,
    subjects: Object.entries(values)
      .filter(([key, value]) => !["track", "slug", "display_label", "content_home"].includes(key) && value !== undefined)
      .map(([id, value]) => ({ id, content: typeof value === "string" ? value : JSON.stringify(value) })),
  })
  // A call that only records progress (`log`, `child_session`) is coordination content, so a repository that requires `content_home` gets that declaration when the caller left it out.
  const progressOnly = Object.keys(values).every((key) => ["track", "slug", "display_label", "log", "child_session"].includes(key))
  let contentAdmission
  try {
    contentAdmission = admitUpdate(values.content_home)
  } catch (error) {
    if (!/content_home_required/u.test(error.message) || !progressOnly) throw error
    contentAdmission = admitUpdate({ purpose: "coordination", lifecycle: "current" })
  }
  // `log` goes to log.md beside the card by the cheap append path. Alone, it is the whole call; with other fields, the rest of the call follows it.
  let logged = null
  if (values.child_session !== undefined && values.log === undefined) {
    throw Object.assign(new Error("task_update: Pass `log` with `child_session`: the child's session id is recorded in the log entry that says what was delegated; nothing was changed. Example: {\"track\": \"t\", \"slug\": \"s\", \"child_session\": \"<its session id>\", \"log\": \"Delegated S2 to S4\"}."), { code: "task_update_child_session_needs_log" })
  }
  let logText = values.log === undefined ? undefined : requiredText(values.log, "log")
  const lane = worktreePublication()
  const logCompanions = []
  const prepareLog = () => prepareCardLog({ deskRoot, person, track, slug, text: logText, childSession: values.child_session, admission: contentAdmission, search, schedulePush, spawnGit, env, logCompanions })
  if (logText !== undefined && carriedSteps.length === 0 && Object.keys(values).every((key) => ["track", "slug", "display_label", "content_home", "log", "child_session"].includes(key))) {
    const append = await prepareLog()
    saveReceipt?.begin(append.entry)
    logged = append()
    saveReceipt?.wrote("log", "committing the log")
    if (lane) {
      const failure = stageAndCommitCard(path.join(deskRoot, logged.path), `task_update: ${track}/${slug}`, spawnGit, logCompanions, `${track}/${slug}`, deskRoot)
      if (failure) return withNext({ status: failure.status === "unknown" ? "commit_unknown" : "commit_failed", commit: failure })
    }
    if (contentAdmission !== null) logged.content_admission = contentAdmission
    return logged
  }
  // Checked before anything is read or written: a string spread into the
  // card would write one key per character.
  const givenFrontmatter = objectInput(values.frontmatter, { tool: "task_update", field: "frontmatter" })
  if (!validLiveReaders(givenFrontmatter?.live_readers)) {
    throw Object.assign(new Error("task_update: Pass `frontmatter.live_readers` as a list of nonempty, single-line names, such as [\"nightly importer\"]. Use [] only after verifying no reader needs the old path."), { code: "task_update_invalid_live_readers" })
  }
  // Top-level `status` is an alias for `frontmatter.status`, the field an agent reaches for first.
  assertOneStatus(values.status, givenFrontmatter)
  const statusMerged = values.status === undefined ? givenFrontmatter : { ...(givenFrontmatter ?? {}), status: values.status }
  // Desk reads a card's next step and blocker from its body, so a frontmatter key of that name would be written and never read. The next step takes the same path as top-level `next_step`.
  const aliasKeys = statusMerged == null ? [] : Object.keys(statusMerged).filter((key) => NEXT_STEP_KEYS.has(looseKey(key)))
  let frontmatter = statusMerged
  let nextStepValue = values.next_step
  let nextStepKey = "next_step"
  if (aliasKeys.length > 0) {
    frontmatter = { ...statusMerged }
    for (const key of aliasKeys) {
      const given = frontmatter[key]
      delete frontmatter[key]
      if (typeof given !== "string") throw Object.assign(new Error(`task_update: Pass \`frontmatter.${key}\` as a non-empty string: \`frontmatter.${key}\` must be a non-empty string; nothing was changed`), { code: "task_update_frontmatter_must_be_a_non" })
      if (nextStepValue !== undefined && (typeof nextStepValue !== "string" || given.trim() !== nextStepValue.trim())) {
        throw Object.assign(new Error(`task_update: Pass the next step once, as the top-level \`next_step\`: \`${nextStepKey}\` and \`frontmatter.${key}\` disagree; pass the next step once, as the top-level \`next_step\``), { code: "task_update_and_frontmatter_disagree_pass_the" })
      }
      if (nextStepValue === undefined) {
        nextStepValue = given
        nextStepKey = `frontmatter.${key}`
      }
    }
  }
  refuseRecordKeys("task_update", frontmatter)
  let step = objectInput(values.step, STEP_INPUT)
  const resource = objectInput(values.resource, RESOURCE_INPUT)
  const resourceRows = resourceList(values.resources, resource)
  for (const key of ["archived_track", "archived_task"]) {
    if (values[key] !== undefined && (typeof values[key] !== "boolean" || resourceRows === undefined)) {
      throw Object.assign(new Error(`task_update: Pass \`${key}\` as true or false only with \`resource\` or \`resources\`. Copy both archive flags from the cleanup reminder.`), { code: "task_update_archive_flags_resources_only" })
    }
  }
  const corrections = correctionList(values.correct)
  const section = objectInput(values.replace_section, REPLACE_SECTION_INPUT)
  const nextStep = nextStepValue === undefined ? undefined : requiredText(nextStepValue, nextStepKey)
  const note = values.note === undefined ? undefined : requiredText(values.note, "note")
  const expectedRevision = parseExpectedRevision({ tool: "task_update", expectedHash: values.expected_hash, expectedMtime: values.expected_mtime })
  const hasRevisionExpectation = expectedRevision.hash !== undefined || expectedRevision.mtime_ms !== undefined
  const evidence = evidenceInput(values.evidence, {
    tool: "task_update",
    field: "evidence",
    effect: "the `done` transition was not recorded",
    example: DONE_EVIDENCE_EXAMPLE,
  })

  if (frontmatter != null && Object.hasOwn(frontmatter, "status")) assertKnownStatus(frontmatter.status)

  // An archived card is changed where it is and stays archived.
  const found = await findCard({ deskRoot, person, track, slug, resourceTarget: resourceRows === undefined ? undefined : values })
  if (found === null) throw noSuchTask({ deskRoot, person, track, slug })
  const { file: filePath, archived } = found
  assertCleanContentTarget(deskRoot, relPath(deskRoot, filePath), contentAdmission, "task_update")
  if (frontmatter && Object.hasOwn(frontmatter, "pause_reason")) {
    throw Object.assign(new Error("task_update: Pass `pause_reason` at the top level with `status: \"paused\"`, not in `frontmatter`. Nothing was written."), { code: "task_update_pause_reason_in_frontmatter" })
  }
  if (hasRevisionExpectation) {
    assertExpectedRevision({
      tool: "task_update",
      target: relPath(deskRoot, filePath),
      expected: expectedRevision,
      actual: await fileRevision(filePath),
    })
  }

  // A disposition on one of its existing resource rows leaves the rest of the archived card byte for byte (task-archived-resource.js).
  if (archived && resourceRows !== undefined) {
    const about = ["content_home", "display_label", "expected_hash", "expected_mtime", "archived_track", "archived_task"]
    if (await onlyDispositions({ file: filePath, values: Object.fromEntries(Object.entries(values).filter(([key]) => !about.includes(key))), resources: resourceRows })) {
      saveReceipt?.begin({ part: "card", file: filePath, before: fileHash(filePath), commit: { message: `task_update: ${track}/${slug}` } })
      const onWrite = () => saveReceipt?.wrote("card", "committing the card")
      const result = await recordArchivedDisposition({ deskRoot, file: filePath, track, slug, resources: resourceRows, search, env, spawnGit, helpers: { relPath, stagingAllowed, commitCard, cardReceipt, schedulePush, onWrite } })
      if (contentAdmission !== null) result.content_admission = contentAdmission
      return { ...result, ...archivedAnswer({ deskRoot, found, track, slug }) }
    }
  }

  const trackFile = trackCardOf(filePath)
  // The steps are refreshed from GitHub first, from this read of the card. The card is then read again, whole, and everything this call writes
  // (its frontmatter, its step, the refreshed cells, the done check) is built from that second read, so nothing another session wrote during the wait is overwritten.
  const seen = await readMarkdown(filePath, { forUpdate: true })
  assertStaysFinished({ deskRoot, found, track, slug, status: frontmatter?.status, current: seen.data.status, code: "task_update_task_is_archived" })
  const pauseGiven = values.pause_reason !== undefined && values.pause_reason !== null
  const pausing = (frontmatter?.status ?? seen.data.status) === "paused" && (frontmatter?.status === "paused" || pauseGiven)
  // A card already paused keeps the reason it has when this call brings none.
  const keptPause = pausing && !pauseGiven && seen.data.status === "paused" && shownPauseReason(seen.data.pause_reason) !== undefined
  const { reason: pause, gap: pauseGap } = pausing && !keptPause ? pauseReason(values.pause_reason) : {}
  if (pause) frontmatter = { ...frontmatter, pause_reason: pause }
  const seenRepos = recordedRepos({ ...seen.data, ...(frontmatter ?? {}) }.repos).map((repo) => repo.name)
  // The card's own text is edited first, so a section or a correction and a step, resource or finish in the same call all see one table.
  const editText = (content) => {
    const corrected = corrections === undefined ? { body: content } : correctBody(content, corrections, localDate())
    const replaced = section === undefined ? corrected.body : replaceSection(corrected.body, section.heading, section.markdown)
    const kept = new Set((readSteps(replaced).rows ?? []).map(({ id }) => id))
    const asGiven = ({ id, depends_on, repo, state, evidence }) => ({ id, depends_on, state, ...(repo !== null && { repo }), ...(evidence !== "" && { evidence }) })
    return { ...corrected, body: inOrder(carriedSteps.filter(({ id }) => !kept.has(id)).map(asGiven)).reduce((body, item) => applyStep(body, item, "task_update", [], () => null).body, replaced) }
  }
  const tablesEdited = carriedSteps.length > 0 || step !== undefined || section !== undefined || corrections !== undefined
  const seenBody = editText(seen.content).body
  step = sentBackStep(step, seenBody, values.return_reason)
  const withStep = step === undefined ? seenBody : applyStep(seenBody, step, "task_update", seenRepos, stepVerdict({ ...seen.data, ...(frontmatter ?? {}) }.repos, { spawnGit, homeDir: env.HOME, deskRoot })).body
  const refresh = await refreshSteps(withStep, {
    deskRoot, person, env, fetchFn, ghApi,
    mode: frontmatter?.status === "done" || (seen.data.status === "done" && tablesEdited) ? "close" : "ordinary",
    ask: new Set([...writtenSteps(seen.content, withStep), ...(step?.state === undefined && step?.evidence === undefined ? [] : [String(step.id).trim()])]),
  })
  // The delivery of a pull request given as done evidence is checked in this same phase, so nothing slow happens after the card is read again.
  const inFrontmatter = typeof frontmatter?.evidence === "string" ? evidenceInput(frontmatter.evidence, { tool: "task_update", field: "frontmatter.evidence" }) : frontmatter?.evidence
  const given = evidence ?? (isPlainObject(inFrontmatter) ? inFrontmatter : undefined)
  assertFilledIn(given, "task_update")
  const closing = frontmatter?.status === "done" || (seen.data.status === "done" && doneByHand(seen.data, readCommittedCard(filePath, spawnGit)))
  const seenEvidence = (frontmatter?.status ?? seen.data.status) === "done" ? given ?? (closing ? ownEvidence(seen.data) : undefined) : undefined
  const delivery = seenEvidence?.kind === "pr" && typeof seenEvidence.ref === "string" && !readSteps(seenBody).found ? await checkDelivery({ evidence: seenEvidence, env, fetchFn, ghApi }) : null
  assertPublishedContentBase(deskRoot, contentAdmission, "task_update")
  assertCleanContentTarget(deskRoot, relPath(deskRoot, filePath), contentAdmission, "task_update")
  if (hasRevisionExpectation) {
    assertExpectedRevision({
      tool: "task_update",
      target: relPath(deskRoot, filePath),
      expected: expectedRevision,
      actual: await fileRevision(filePath),
    })
  }
  const existing = await readMarkdown(filePath, { forUpdate: true })
  const committed = readCommittedCard(filePath, spawnGit)
  const oursFrontmatter = { ...seen.data, ...(frontmatter ?? {}) }
  const droppedLocalOnly = []
  if (Array.isArray(frontmatter?.repos)) {
    const prior = committed.onGit ? committed.data?.repos : existing.data.repos
    oursFrontmatter.repos = withLocalOnlyPreserved(frontmatter.repos, prior, { spawnGit, homeDir: env.HOME, deskRoot, onDropped: (name) => droppedLocalOnly.push(name) })
  }
  const mergeOutcome = mergeFrontmatterThreeWay({
    base: seen.data,
    ours: oursFrontmatter,
    theirs: existing.data,
    strategies: DESK_FRONTMATTER_MERGE_STRATEGIES,
  })
  if (!mergeOutcome.ok) {
    const names = mergeOutcome.conflicts.map((item) => item.field).join(", ")
    throw Object.assign(new Error(`task_update: Read ${relPath(deskRoot, filePath)} again and retry: concurrent edit conflicted on frontmatter field(s) ${names}, so nothing was written.`), { code: "task_update_frontmatter_conflict", conflicts: mergeOutcome.conflicts })
  }
  const merged = { ...mergeOutcome.merged }
  if (pausing && (merged.status !== "paused" || (pause && !isDeepStrictEqual(merged.pause_reason, pause)))) {
    throw Object.assign(new Error("task_update: Read the card again before pausing it. Another edit changed the status or pause reason. Nothing was written."), { code: "task_update_frontmatter_conflict" })
  }

  // Preserve immutable fields even if the caller passed them.
  if (existing.data.schema_version !== undefined) {
    merged.schema_version = existing.data.schema_version
  } else {
    merged.schema_version = 1
  }
  if (existing.data.created !== undefined) {
    merged.created = existing.data.created
  }
  merged.updated = nowIso()
  // A card's code repos are what `done` is checked against, so emptying them is recorded on the card (`repos_removed`) with the reason, or that none was given.
  const priorRepos = recordedRepos(existing.data.repos)
  const reposRemoved = priorRepos.length > 0 && recordedRepos(merged.repos).length === 0 && merged.status !== "cancelled"
  const removedReason = typeof values.repos_removed_reason === "string" ? values.repos_removed_reason.trim() : ""
  if (removedReason !== "" && (reposRemoved || reposUnexplained(merged))) {
    merged.repos_removed = asList(merged.repos_removed).map((entry) => (entry?.reason === NO_REMOVAL_REASON ? { ...entry, reason: removedReason } : entry))
    const left = asList(merged.evidence_gaps).filter((gap) => gap !== REPOS_UNEXPLAINED)
    if (left.length > 0) merged.evidence_gaps = left
    else delete merged.evidence_gaps
  }
  if (reposRemoved) merged.repos_removed = [...asList(merged.repos_removed), ...priorRepos.map((repo) => ({ name: repo.name, reason: removedReason === "" ? NO_REMOVAL_REASON : removedReason, at: merged.updated }))]
  // Compare against the committed (HEAD) status on Git desks so an uncommitted on-disk `status: done` is still checked (#2680).
  const uncommittedDoneOnDisk = doneByHand(existing.data, committed)
  const uncommittedPause = existing.data.status === "paused" && committed.onGit && committed.status !== "paused"
  if (merged.status !== "paused" && (existing.data.status === "paused" || committed.status === "paused")) delete merged.pause_reason
  const uncommittedStatus = uncommittedDoneOnDisk || uncommittedPause
  const recordBaseline = uncommittedStatus ? (committed.data ?? { ...existing.data, status: "drafting" }) : existing.data
  const { reason: returnReason, fills: fillsReturn, note: returnNote } = readReturnReason(recordBaseline, { to: merged.status, returnReason: values.return_reason, track, slug })
  let delivered = null
  let amended = null
  let replacedNextStep = null
  let report = null
  let deliveryCheck = null
  let doneGaps = []
  // The card as it is now (read after the refresh's network wait): this call's step, the refreshed cells and the done check all apply to it, so nothing another session wrote meanwhile is lost.
  let stepResult = null
  let resourceResults = null
  const resourceNotes = []
  const edited = editText(existing.content)
  let newBody = edited.body
  if (edited.log !== undefined) logText = [logText, edited.log].filter(Boolean).join("\n\n")
  // Due rows are counted on the card as it is now, before this call's step and refreshed cells, so a step Desk finds delivered makes its rows due once.
  const dueBefore = dueResources(existing.content, { status: recordBaseline.status, archived }).map((item) => item.identity)
  const repoNames = recordedRepos(merged.repos).map((repo) => repo.name)
  if (step !== undefined) {
    stepResult = applyStep(newBody, step, "task_update", repoNames, stepVerdict(merged.repos, { spawnGit, homeDir: env.HOME, deskRoot }))
    newBody = stepResult.body
  }
  const applied = applyRefresh(newBody, refresh.derived)
  newBody = applied.body
  const refreshed = applied.answer
  // Report the step's state after the refresh. Both ready notices use the final table below.
  const rowsAfter = readSteps(newBody).rows ?? []
  if (stepResult !== null) {
    stepResult = {
      ...stepResult,
      row: rowsAfter.find((row) => row.id === stepResult.row.id),
    }
    if (stepResult.reopened !== null && stepResult.row.state !== stepResult.reopened.from) stepResult.notes.push(stepResult.reopened.note)
  }
  const stepsNow = stepsView(newBody, refresh)
  const movingToDone = merged.status === "done" && (existing.data.status !== "done" || uncommittedDoneOnDisk)
  // A card already done takes evidence too, which is how a gap is filled later, and its steps are looked at again when they change.
  const stepsChanged = !isDeepStrictEqual(stepCells(existing.content), stepCells(newBody))
  if (movingToDone || (merged.status === "done" && (given !== undefined || stepsChanged))) {
    const checked = await doneEvidence(given ?? ownEvidence(existing.data), deskRoot, {
      steps: stepsNow,
      reposUnexplained: reposUnexplained(merged),
      delivery,
      // The card's repos before this call (including committed HEAD repos so an uncommitted edit cannot strip them), plus any this call adds. Repos this call removes no longer count; without a reason that is its own gap.
      repos: reposRemoved ? [] : [...withCommittedRepos(committed.data?.repos, existing.data.repos), ...asList(frontmatter?.repos)],
      // Only these can earn the local-only exemption: repos added in this call (or uncommitted edits) never do (`done-evidence.js`).
      existingRepos: committed.state === "present" ? committed.data.repos : existing.data.repos,
      created: committed.data?.created ?? existing.data.created,
      files: [filePath], spawnGit, homeDir: env.HOME, env, fetchFn, ghApi,
    })
    deliveryCheck = checked.delivery
    doneGaps = checked.gaps
    if (uncommittedDoneOnDisk && frontmatter?.status !== "done") doneGaps.unshift({ gap: `the card was marked done by hand; ${lastCommitSays(committed)}`, fix: "This update committed it as done. If it isn't, set the status it is really at." })
    setDone(merged, { ...checked, gaps: doneGaps }, merged.updated)
    const packet = deliveryAnswer({ data: merged, slug, evidence: checked.evidence, gaps: doneGaps })
    if (movingToDone) delivered = packet
    // The delivery nobody has answered yet is shown again with the evidence it now has.
    else if (given !== undefined && merged.signoff?.state === "delivered_unsigned") amended = packet
    report = await factoryReportFor({ deskRoot, person, track, slug, env })
  } else if (Object.hasOwn(existing.data, "factory_report_unavailable")) {
    // A card that reached done without a link is asked again on every later update, so a link that can now be named is filled in.
    report = await factoryReportFor({ deskRoot, person, track, slug, env })
  }
  if (report !== null) {
    for (const [key, value] of Object.entries(reportFields(report))) {
      if (value === undefined) delete merged[key]
      else merged[key] = value
    }
  }

  // Every status change keeps the card's record (`flow`, and `returns` when work went backwards), not only a move to done.
  const statusChanged = merged.status !== existing.data.status || uncommittedStatus
  const explained = fillsReturn ? toFrontmatter(explainReturn(readRecord(recordBaseline), returnReason)) : null
  if (explained !== null) Object.assign(merged, explained)
  if (statusChanged) {
    const kept = applyMove(explained === null ? recordBaseline : { ...recordBaseline, ...explained }, { to: merged.status, at: merged.updated, ...(!fillsReturn && { returnReason }) })
    Object.assign(merged, kept)
    if (existing.data.status === "cancelled" && merged.status !== "cancelled") delete merged.pause_at_cancellation
    // A return from done leaves no current signoff: the card has one current delivery, and its history is in `returns`.
    if (kept.flow !== undefined && kept.signoff === undefined) delete merged.signoff
    // Nor its evidence: the proof of a delivery that was sent back no longer says the task is done. New evidence in this same call stays.
    if ((existing.data.status === "done" || recordBaseline.status === "done") && merged.status !== "done") {
      if (frontmatter?.evidence === undefined) delete merged.evidence
      delete merged.evidence_gaps
    }
  }

  // Resources are recorded on the card itself (task.md); Desk reminds about them and never removes anything (desk/resources.js).
  if (resourceRows !== undefined) {
    resourceResults = []
    for (const row of resourceRows) {
      const applied = applyResource(newBody, row, "task_update", `${track}/${slug}`)
      newBody = applied.body
      resourceResults.push(applied.row)
      resourceNotes.push(...applied.notes)
    }
  }
  const tablesNow = tableNotes(existing.content, newBody)
  if (nextStep !== undefined) newBody = replaceNextStep(newBody, nextStep)
  else if (delivered !== null) {
    // Finished cards kept saying they waited for someone, and nobody updates a card once it is archived. The answer hands back the old step, in case it held a follow-up.
    const finished = finishNextStep(newBody)
    newBody = finished.body
    replacedNextStep = finished.replaced
  } else if (existing.data.status === "done" && merged.status !== "done") newBody = reopenNextStep(newBody)
  if (note !== undefined) newBody = appendProgressNote(newBody, note, localDate())
  if (typeof body_append === "string" && body_append.length > 0) {
    const sep = newBody.endsWith("\n\n") || newBody.length === 0 ? "" : "\n\n"
    newBody = `${newBody}${sep}${body_append}`
  }

  const byHand = uncommittedPause && merged.status === "paused" && shownPauseReason(merged.pause_reason) === undefined ? "the pause was written by hand with no reason" : undefined
  const pauseMissing = pauseGap ?? pauseStepGap(pause, newBody) ?? (pausing ? undefined : byHand)
  // task_update commits the card even when it already held uncommitted changes: the desk's pre-commit hook lets a card in only through Desk's tools and sends the agent here, so skipping the commit would leave the card with no way in. The answer says when the commit took such changes along.
  // The one exception is a card Git holds as a conflict: staging it would mark the conflict resolved and publish its markers.
  const onGit = isGitRepository(path.dirname(filePath), spawnGit)
  const conflicted = onGit && hasUnmergedPath(path.dirname(filePath), [path.basename(filePath)], spawnGit)
  const stage = onGit && !conflicted
  const heldChanges = stage && hasUnstagedWork(path.dirname(filePath), [path.basename(filePath)], spawnGit)
  assertPublishedContentBase(deskRoot, contentAdmission, "task_update")
  assertCleanContentTarget(deskRoot, relPath(deskRoot, filePath), contentAdmission, "task_update")
  if (statusChanged) {
    assertCleanContentTarget(deskRoot, relPath(deskRoot, trackFile), contentAdmission, "task_update")
  }
  // With other fields, the log is appended only now, after every refusal above, so a refused call leaves nothing behind.
  const appendLog = logText === undefined || saveReceipt?.landed("log") ? null : await prepareLog()
  const cardText = serializeMarkdown(merged, newBody)
  lane?.capture(filePath, cardText)
  saveReceipt?.begin(...(appendLog ? [appendLog.entry] : []), {
    part: "card", file: filePath, before: fileHash(filePath), after: textHash(cardText),
    commit: { message: `task_update: ${track}/${slug}`, card: `${track}/${slug}`, ...(statusChanged ? { track, slug, status: merged.status } : {}), ...(returnReason === undefined ? {} : { track, slug, returned: true }) },
  })
  if (appendLog) {
    logged = appendLog(filePath)
    saveReceipt?.wrote("log", "writing the card")
  }
  // A card written for a step goes through a temporary file and a rename, so a reader never sees it half written.
  await writeMarkdown(filePath, merged, newBody, { atomic: step !== undefined || stepsNow !== null || resourceRows !== undefined })
  saveReceipt?.wrote("card", "committing the card")
  const finishes = TERMINAL_STATUSES.has(merged.status) && (!TERMINAL_STATUSES.has(existing.data.status) || uncommittedDoneOnDisk)
  const open = openResources(newBody)
  const resourceWrite = resourceRows !== undefined || !isDeepStrictEqual(openResources(existing.content), open)
  const cleanupIndex = resourceWrite || (finishes && open.length > 0)
    ? recordCleanupCard(deskRoot, relPath(deskRoot, path.dirname(filePath)), open.length > 0, env) : {}
  // A status change also moves the task's row in the track card's Tasks table (`track-row.js`), committed with the card.
  const trackRow = statusChanged ? await updateTrackRow({ trackFile, slug, status: merged.status, spawnGit }) : null
  const companions = trackRow?.file ? [path.relative(path.dirname(filePath), trackFile).split(path.sep).join("/")] : []
  if (trackRow?.file) saveReceipt?.wrote("card", "committing the card", { row: fileHash(trackRow.file) })
  if (lane && logged) companions.push("log.md", ...logCompanions)
  const { commit, published, ref } = stage ? commitCard(filePath, `task_update: ${track}/${slug}`, spawnGit, companions, `${track}/${slug}`, deskRoot)
    : conflicted ? { commit: conflictedCardCommit(filePath, track, slug) } : {}
  // HEAD is read before the push is scheduled, so a push that rebases cannot hand back its own hash.
  // For a synchronous publication, read the verified receipt even if the checkout has not caught up.
  const deskCommit = stage && !commit ? headSha(path.dirname(filePath), spawnGit, ref) : null
  const receipt = stage && !commit ? cardReceipt({ deskRoot, env, spawnGit, schedulePush, published }) : null
  search?.noteChange(relPath(deskRoot, filePath))
  if (trackRow?.file) search?.noteChange(relPath(deskRoot, trackRow.file))
  const rowNote = trackRow?.note ? { track_row_note: trackRow.note } : {}
  if (lane && commit) return withNext({ status: commit.status === "unknown" ? "commit_unknown" : "commit_failed", path: relPath(deskRoot, filePath), commit, ...rowNote })
  saveReceipt?.step("the factory sync and checks that follow the card")
  // A note on an archived card doesn't start its job's evaluation again.
  const finishedNow = !archived || statusChanged || given !== undefined
  if (finishedNow && TERMINAL_STATUSES.has(merged.status)) await requestTaskTerminalSync({ deskRoot, person, track, slug, env, status: merged.status })
  // A return asks the factory to re-derive the job's sessions, as a terminal move does; a return to a terminal status was asked for just above.
  else if (returnReason !== undefined) await requestTaskReturnSync({ deskRoot, person, track, slug, env, finalize })
  const result = { status: commit ? commit.status === "unknown" ? "commit_unknown" : "commit_failed" : "updated", path: relPath(deskRoot, filePath), ...rowNote, ...archivedAnswer({ deskRoot, found, track, slug }) }
  if (pause || keptPause) result.pause_reason = shownPauseReason(merged.pause_reason)
  else if (pauseGiven && !pausing) result.pause_note = PAUSE_NOT_USED
  if (pauseMissing !== undefined) result.pause_note = pauseNote(pauseMissing, { track, slug, resume: resumeStatus(existing.data, committed) })
  if (returnNote !== undefined) result.return_note = returnNote
  if (contentAdmission !== null) result.content_admission = contentAdmission
  if (logged !== null) result.log = logged.commit === undefined ? { path: logged.path } : { path: logged.path, commit: logged.commit, committer: logged.committer, desk_push: logged.desk_push }
  if (logged?.uncommitted_text !== undefined) result.log.uncommitted_text = logged.uncommitted_text
  if (logged?.commit === "queued" && (logged.desk_push !== "pending" || "desk_push_blocked" in logged)) {
    result.log.desk_note = logged.desk_note
    if ("desk_push_blocked" in logged) result.log.desk_push_blocked = logged.desk_push_blocked
  }
  const scratch = scratchPathWarning([note, nextStep, body_append, section?.markdown, values.log], "This update")
  if (scratch !== undefined) result.scratch_paths = scratch
  if (commit) result.commit = commit
  const cardBytes = (await fs.stat(filePath)).size
  if (cardBytes > CARD_WARN_BYTES) result.card_size_warning = `This card is ${Math.round(cardBytes / 1024)} KB. Boot reads only the first 64 KB of a card, so move older history into the task's iteration folder and shorten the card (task_update with replace_section).`
  Object.assign(result, gapsAnswer(doneGaps, { track, slug, archived }))
  if (delivered !== null || amended !== null) Object.assign(result, delivered ?? amended)
  if (reposRemoved && removedReason === "") result.repos_note = `Say why this task needs none of its code repos: they were removed with no reason. Call task_update ${JSON.stringify({ track, slug, repos_removed_reason: "<reason>" })}.`
  Object.assign(result, replacedStepAnswer(replacedNextStep))
  Object.assign(result, reportResult(report, delivered === null))
  const finalSteps = readSteps(newBody)
  const terminal = TERMINAL_STATUSES.has(merged.status)
  const runs = terminal ? {} : await stepRuns(newBody, { env, gh })
  const advice = stepAdvice(finalSteps.rows ?? [], refresh.derived, repoNames[0], runs.step_runs)
  const stillReady = (id) => advice.ready.has(id)
  if (stepResult !== null) stepResult.ready = stepResult.ready.filter(stillReady)
  refreshed.ready = refreshed.ready.filter(stillReady)
  if (stepResult !== null) Object.assign(result, stepAnswer(stepResult))
  Object.assign(result, refreshedAnswer(refreshed, result))
  if (resourceResults !== null) {
    if (resource !== undefined) result.resource = resourceResults[0]
    if (values.resources !== undefined) result.resources = resourceResults.slice(resource === undefined ? 0 : 1)
    if (resourceNotes.length > 0) result.resource_notes = resourceNotes
  }
  if (tablesNow.length > 0) result.table_notes = tablesNow
  // A review date or a missing path can become due between writes, so the before/after comparison alone would miss it.
  Object.assign(result, cleanupIndex)
  const due = dueResources(newBody, { status: merged.status, archived, cardDir: path.dirname(filePath) })
  if (finishes || due.some(item => item.stale || item.retained || !dueBefore.includes(item.identity))) Object.assign(result, cleanupAnswer(due))
  // Said on each update for as long as it is true. Cancelled work isn't wanted, so nothing asks for it to be pushed.
  if (merged.status !== "cancelled") {
    Object.assign(result, await unpushedOn({ name: `${track}/${slug}`, slug, body: serializeMarkdown(merged, newBody) }, { env, file: filePath, root: personPrefix(deskRoot, person), everyDesk: personPrefix(deskRoot, person) === deskRoot }))
  }
  if (returnReason !== undefined) {
    const line = parseReturn(merged.returns.at(-1))
    result.return_recorded = `${line.from} to ${line.to}, ${line.reason}, caught ${line.caught}`
  }
  // What the delivery check found, in the answer: a pull request GitHub could not vouch for is not refused (a desk offline must still close its tasks), and the answer says so.
  if (deliveryCheck?.status === "delivered") result.delivery_check = `delivered: ${deliveryCheck.basis}`
  if (deliveryCheck?.status === "not_verified") result.delivery_check = `not verified: ${deliveryCheck.reason}. The pull request's delivery was not checked; confirm it is delivered (see the repo's .desk/delivery.json) before telling the operator it shipped.`
  if (deskCommit !== null) {
    Object.assign(result, commitHashAnswer({ env, hash: deskCommit, receipt }), receipt)
    if (heldChanges) result.included_uncommitted_changes = INCLUDED_CHANGES_NOTE
  } else if (receipt) result.desk_push = receipt.desk_push
  // A note or a status change that leaves the next step alone is the common way a card ends up describing work that
  // is already done (a run finished the step, logged it, and reported "Done" over a card still pointing at it): show
  // the step the card still carries and say it was not touched. A terminal status leaves no next step to keep current.
  const currentStep = nextStepOf(newBody)
  if (nextStep !== undefined) result.next_step = currentStep
  // Keys that look like a next step or a blocker but are not an alias: written as given, never read by Desk.
  const ignored = Object.keys(frontmatter ?? {}).filter((key) => LOOKS_BODY_READ.test(looseKey(key)))
  if (ignored.length > 0) result.ignored_frontmatter_keys = ignored
  if (ignored.some((key) => BLOCKER_KEYS.has(looseKey(key)))) result.blocker_note = BLOCKER_NOTE
  if (droppedLocalOnly.length > 0) result.local_only_note = `Leave \`local_only\` out of \`repos\`: Desk sets it itself when it can see that a clone has no remote. It was not saved for ${droppedLocalOnly.join(", ")}; everything else was.`
  if (nextStep === undefined && !terminal && (note !== undefined || merged.status !== existing.data.status)) {
    result.next_step = currentStep
    result.next_step_note = "next_step unchanged \u2014 update it if this work changed it"
  }
  if (!terminal && !commit) {
    const gaps = finalSteps.reason === undefined
      ? nextStepGaps(advice, currentStep)
      : { unreadable: `Fix the \`## Steps\` table to check which steps are ready: ${redactCredentialLikeText(finalSteps.reason)}.` }
    if (gaps !== null) result.next_step_gaps = gaps
  }
  // Agents rarely reread a skill when they reply, so the cue sits in the response they have just read: the sentence to
  // report an unfinished task with, and a line against calling it done (the reply opened "Done." over a validating card
  // in four acceptance rounds running).
  if (!terminal) {
    Object.assign(result, runs)
    const status = typeof merged.status === "string" && merged.status !== "" ? merged.status : "no recorded status"
    result.report_as = `Task ${slug} is at ${status} (not done): ${reportStep(currentStep, result.step_runs)}`
    result.report_note = `Do not tell the operator this task is done; it is at ${status}.`
  }
  const focus = focusNote(statusContext, { track, slug })
  if (focus !== undefined) result.focus_note = focus
  const currentFocus = statusContext.focus?.get()
  const focused = currentFocus?.track === track && currentFocus?.slug === slug
  if (focused || values.display_label !== undefined) {
    const proposal = makeSessionLabelProposal({ task: { track, slug }, displayLabel: values.display_label, focused })
    if (proposal.code !== "missing_safe_label") result.session_label = proposal
  }
  // A card with gaps is archived once they are filled or told to the person, so the answer has one next step.
  if (asList(merged.evidence_gaps).length === 0) Object.assign(result, archiveDueAnswer({ track, slug, data: merged, archived, committedReaders: () => committedReaders(filePath, spawnGit) }))
  if (frontmatter?.live_readers === undefined && !commit) {
    // A worktree publishes to the default branch, so the card this update replaced is the one there; the branch's own HEAD can stay behind for good.
    const target = published && !lane ? defaultBranchForPublication(path.dirname(filePath), spawnGit) : null
    const replaced = target === null ? committed : readCommittedCard(filePath, spawnGit, `refs/remotes/origin/${target}^`)
    Object.assign(result, droppedReadersAnswer(replaced, merged, { track, slug }))
  }
  // The note is the second field, right after `status`, so it is read before the rest of the response (in boot round H a Copilot run ran `git push` on the desk after this response, with the note as the last of several fields).
  const answer = deskCommit !== null ? { status: result.status, desk_note: result.desk_note, ...result } : result
  // A commit that did not finish says what to do first, as the answer's first key: the route is easy to read past in a long answer (#623).
  return commit?.route_around ? { next: unfinishedNext(commit.route_around, "commit.route_around"), ...answer } : answer
}

// The refresh's part of the answer, with the steps it made ready joined to any the call's own step made ready.
function refreshedAnswer({ ready, ...rest }, { step_note: stepNote, steps_notes: said = [] }) {
  const note = ready.length === 0 ? stepNote : stepNote === undefined ? `now ready: ${ready.join(", ")}` : `${stepNote}, ${ready.join(", ")}`
  const notes = [...said, ...(rest.steps_notes ?? [])]
  return { ...rest, ...(notes.length === 0 ? {} : { steps_notes: notes }), ...(note === undefined ? {} : { step_note: note }) }
}

// What the answer says about a step write: the row as it now stands, the dependents a drop blocked, and the steps it made ready.
function stepAnswer({ row, blocked, ready, notes }) {
  const shown = { ...row }
  delete shown.line
  return {
    step: shown,
    ...(notes.length === 0 ? {} : { steps_notes: notes }),
    ...(blocked.length === 0 ? {} : { blocked_dependents: blocked }),
    ...(ready.length === 0 ? {} : { step_note: `now ready: ${ready.join(", ")}` }),
  }
}

// The already-archived card's status, read fail-safe: a missing file reads
// as no status (as before), and corrupted frontmatter (bad YAML from hand
// editing or a partial write) degrades the same way rather than throwing
// out of `task_archive` — the idempotent already-archived branch must keep
// returning `already_archived`, not break, on a card it doesn't control the
// shape of. A `null` status skips the evaluation request further down
// (`requestTaskTerminalSync` only requests one for a terminal status), but
// the finalize request still fires.
// What a reply says a card's status is; a card can lack one.
const saidStatus = status => status || "no status"

// undefined when the card has no `status`, null when there is no card that can be read.
async function archivedTaskStatus(archivedFile) {
  if (!(await pathExists(archivedFile))) return null
  try {
    return (await readMarkdown(archivedFile)).data.status
  } catch {
    return null
  }
}

// A card already in `_archive/` that records why it has no report link (`factory_report_unavailable`) is asked again whenever task_archive is
// called for it; `factory reconcile` counts such cards (`report_link_unavailable`).
// Returns the result fields: the filled link or the current reason, `commit` when committing the card failed, and
// `factory_report_unchanged: true` when the answer is the one the card already records, so nothing was written or committed.
async function refillArchivedReport({ deskRoot, person, track, slug, env, archivedFile, search, spawnGit, schedulePush }) {
  let existing, before
  try {
    before = utf8Text(await fs.readFile(archivedFile))
    existing = parseMarkdownText(before ?? "", archivedFile)
  } catch {
    return {}
  }
  const { data } = existing
  // Desk never writes to a card that isn't UTF-8, so there is nothing to refill there.
  if (!Object.hasOwn(data, "factory_report_unavailable")) return {}
  const report = await factoryReportFor({ deskRoot, person, track, slug, env })
  const fields = reportFields(report)
  // The same answer the card already records changes nothing: no write and no commit (an empty commit would read as a failed one).
  if (Object.entries(fields).every(([key, value]) => data[key] === value)) return { ...reportResult(report, false), factory_report_unchanged: true }
  let publication
  try {
    publication = await prepareArchivedCardPublication({
      effectiveRoot: path.resolve(personPrefix(deskRoot, person)), deskRoot, file: archivedFile, before, spawnGit,
    })
    await publication.assertBefore()
  } catch (error) {
    return { commit: { status: "failed", reason: error.message } }
  }
  const expected = patchedCardText(before, existing, fields)
  let commit, patched = false
  try {
    await patchMarkdownFrontmatter(publication.file, fields)
    patched = true
    search?.noteChange(relPath(deskRoot, archivedFile))
    commit = await publication.publish(expected, `task_archive: ${track}/${slug} report link`)
  } catch (error) {
    commit = { status: "failed", reason: error.message }
  }
  if (commit === undefined) return { ...reportResult(report, true), ...(publication.git === null ? {} :
    cardReceipt({ deskRoot, env, spawnGit, schedulePush, published: publication.git.published !== undefined })) }
  const actual = await publication.retainedTarget()
  return {
    ...(patched ? reportResult(report, true) : {}),
    commit,
    publication: { status: actual === null ? "unknown" : "pending", reason: commit.reason, placement: actual === null ? "unknown" : "retained",
      actual_path: actual, last_known_path: relPath(deskRoot, archivedFile) },
  }
}

// An archive never changes the held focus: the factory credits a declared task until the next `task_focus` call, so the held focus
// stays what the transcript says, and a later update of another card gets the "focused on" hint. An archive of any other card
// carries the hint for a session that is focused elsewhere, or the no-focus hint.
function withArchiveFocus(statusContext, target, result) {
  const note = focusNote(statusContext, target)
  const answer = statusContext.desk === undefined ? result : namingDesk(result, statusContext.desk)
  return note === undefined ? answer : { ...answer, focus_note: note }
}

// A step that calls task_archive again must name the other desk this call wrote to, or it would act on the session's own.
function namingDesk(result, desk) {
  const route = result.route_around
  if (route?.steps === undefined) return result
  const steps = route.steps.map((step) => step.tool === "task_archive" ? { ...step, arguments: { desk, ...step.arguments } } : step)
  return { next: result.next, ...result, route_around: { ...route, steps } }
}

// An archive can include uncommitted card edits. A local edit or deletion must not erase a reader that still depends on the committed path.
async function archiveSource(file, spawnGit) {
  const bytes = await pathExists(file) ? await fs.readFile(file) : null
  const card = bytes === null ? null : parseMarkdownText(bytes.toString("utf8"), file)
  const committed = readCommittedCard(file, spawnGit)
  const readers = [...new Set([...archiveReaders(card?.data ?? {}), ...committedReaders(file, spawnGit, committed)])]
  return { bytes, card, committed, readers }
}

/**
 * task_archive
 *
 * Input:
 *   {
 *     track: string,
 *     slug: string,
 *     evidence?: { kind, ref },  // required only when this call bumps a
 *                             // non-terminal task to `done` on archive --
 *                             // see "Evidence gate on the archive bump"
 *     outcome?: "cancelled",  // archive a non-terminal task as abandoned
 *                             // instead, with no evidence required
 *   }
 *
 * Side effects: moves `<root>/<track>/<slug>/` → `<root>/<track>/_archive/<slug>/`.
 * Bumps a non-terminal task to `done` or `cancelled` (see below) as part of
 * the same call.
 *
 * An already-published archive is idempotent. An interrupted relocation reconciles unchanged source HEAD/index or an exact staged source-to-destination mapping against source HEAD, with exact relocated bytes and a qualified track-link update. Anything unqualified returns `archive_pending`, never publication success.
 *
 * Evidence on the archive bump: a card already `done` or `cancelled`, or a
 * folder with no `task.md`, archives as it is. A live card is finished by the
 * archive: `outcome: "cancelled"` for abandoned work, otherwise `done`, with
 * `evidence` checked as `task_update` checks it and its gaps recorded.
 * Evidence given for a card already at `done` is checked and recorded too.
 *
 * A Git archive admits clean companions and vacant HEAD/index destination
 * paths before moving, then commits only the qualified staged bytes. A
 * failed publication retains the folder and returns its actual pending path.
 *
 * Returns: { status: "archived" | "already_archived" | "archive_pending", path, commit? }
 */
export async function task_archive({ deskRoot, input, person = null, search, statusContext = {}, env = process.env, spawnGit = spawnSync, schedulePush = schedulePushDefault, fetchFn, ghApi, moveArchive, openArchiveMove = openArchiveMoveDefault }) {
  const values = input ?? {}
  const { track, slug } = values
  if (
    !Object.hasOwn(values, "track") ||
    !Object.hasOwn(values, "slug")
  ) {
    throw Object.assign(new Error("task_archive: Pass `track` and `slug`: `track` and `slug` are required"), { code: "task_archive_track_and_slug_are_required" })
  }
  if (values.file !== undefined) {
    const file = await resolveWriteTarget({ deskRoot, person, segments: [track, slug, "task.md"], createPersonRoot: false })
    const { readers } = await archiveSource(file, spawnGit)
    return archiveTaskFile({
      deskRoot,
      track,
      slug,
      file: values.file,
      readers,
      evidence: values.evidence,
      outcome: values.outcome,
      person,
      search,
      statusContext,
      env,
      spawnGit,
      schedulePush,
      commitHashAnswer,
      headSha,
    })
  }
  const evidence = evidenceInput(values.evidence, {
    tool: "task_archive",
    field: "evidence",
    effect: "the task was not archived",
    example: DONE_EVIDENCE_EXAMPLE,
  })
  assertFilledIn(evidence, "task_archive")
  const outcome = values.outcome
  if (outcome !== undefined && outcome !== "cancelled") {
    throw Object.assign(new Error(
      `task_archive: Omit \`outcome\`, or pass "cancelled": \`outcome\`, when given, must be "cancelled" (got ${JSON.stringify(outcome)}) -- ` +
        "omit it for a completed task and pass `evidence` instead."), { code: "task_archive_outcome_when_given_must_be" })
  }

  const effectiveRoot = path.resolve(personPrefix(deskRoot, person))
  const target = (segments) =>
    resolveWriteTarget({ deskRoot, person, segments })
  const srcDir = await target([track, slug])
  const srcFile = await target([track, slug, "task.md"])
  const archiveDir = await target([track, "_archive", slug])
  const archivedFile = await target([track, "_archive", slug, "task.md"])

  // An entry task_update just wrote may still wait for the push worker (#3877). Committing it can bring newer files in, so it comes before every read.
  // Any of Desk's own calls can have brought the old folder back, by taking in a change somebody made there.
  if (await pathExists(srcDir) && await pathExists(archiveDir)) await clearReturnedFolder({ effectiveRoot, deskRoot, srcDir, archiveDir, spawnGit })
  if (await pathExists(srcDir)) {
    commitWaitingLogsForArchive(deskRoot, srcDir, spawnGit)
    await askAboutLog({ effectiveRoot, deskRoot, srcDir, archiveDir, folder: srcDir, spawnGit })
  }
  const srcExists = await pathExists(srcDir)
  const dstExists = await pathExists(archiveDir)
  let relocated = false
  let unfinished = false
  let retainedStatus = null
  let took
  let sourceCardBytes = null
  let readers = []

  if (!srcExists && dstExists) {
    retainedStatus = await archivedTaskStatus(archivedFile)
    let publication = await archivePublicationState({ effectiveRoot, srcDir, archiveDir, spawnGit })
    // Desk may have written an entry since the archive stopped (#4143). Committed at the new place, it is part of what the retry finishes.
    if (publication.status === "pending") {
      commitWaitingLogsForArchive(deskRoot, archiveDir, spawnGit, { moved: true })
      await askAboutLog({ effectiveRoot, deskRoot, srcDir, archiveDir, folder: archiveDir, spawnGit })
      // What somebody did in the old folder since comes in before the card is read.
      took = await takeInOldFolder({ effectiveRoot, deskRoot, srcDir, archiveDir, spawnGit })
      if (took.clash) {
        await requestTaskTerminalSync({ deskRoot, person, track, slug, env, status: retainedStatus })
        const route = archiveRoute({ deskRoot, srcDir, archiveDir, track, slug, publication: publicationOf({}) })
        return withArchiveFocus(statusContext, { track, slug }, settleClashAnswer({ path: relPath(deskRoot, archivedFile), clash: took.clash, desk: statusContext.desk, track, slug, outcome, evidence, route }))
      }
      retainedStatus = await archivedTaskStatus(archivedFile)
      publication = await archivePublicationState({ effectiveRoot, srcDir, archiveDir, spawnGit })
    }
    const finished = retainedStatus === null || TERMINAL_STATUSES.has(retainedStatus)
    // Desk's background commit can land the move while a retry is still rewriting the card, which leaves only that card to commit.
    const lateCard = publication.status === "pending" && finished
      ? await publishRecordedCard({ effectiveRoot, deskRoot, srcDir, archiveDir, spawnGit, message: `task_archive: ${track}/${slug}` }).catch(() => null) : null
    if (lateCard?.lacking) {
      const args = taskCall(statusContext.desk, track, slug)
      const step = `${mergeFirst(lateCard.lacking)} Then call task_archive with ${args}.`
      const waiting = publicationOf({ reason: `the archived card isn't saved yet, and ${lateCard.lacking} doesn't have the archived folder` })
      return withArchiveFocus(statusContext, { track, slug }, archiveAgainAnswer({
        path: relPath(deskRoot, archivedFile), publication: waiting, route: archiveRoute({ deskRoot, srcDir, archiveDir, track, slug, publication: waiting }), step, args,
      }))
    }
    if (lateCard?.commit) return withArchiveFocus(statusContext, { track, slug }, withNext(archivePendingAnswer(relPath(deskRoot, archivedFile),
      publicationOf(lateCard.commit), lateCard.commit.route_around, lateCard.commit)))
    if (lateCard) publication = { status: "published" }
    // An archive that stopped before it finished the card is finished by the same call again.
    const told = outcome !== undefined || evidence !== undefined
    if (publication.status === "pending" && (finished || told || ownEvidence((await readMarkdown(archivedFile)).data) !== undefined)) {
      relocated = true
      unfinished = !finished
      if (await pathExists(archivedFile)) {
        sourceCardBytes = await fs.readFile(archivedFile)
        readers = archiveReaders(parseMarkdownText(sourceCardBytes.toString("utf8"), archivedFile).data)
      }
    } else if (publication.status === "pending" || publication.status === "unknown") {
      await requestTaskTerminalSync({ deskRoot, person, track, slug, env, status: retainedStatus })
      const route = archiveRoute({ deskRoot, srcDir, archiveDir, track, slug, publication })
      if (publication.status === "pending") {
        publication.reason = `the folder has moved, but its card still says ${saidStatus(retainedStatus)}, so the archive needs this task's \`evidence\`, or \`outcome: "cancelled"\``
        const args = taskCall(statusContext.desk, track, slug, { evidence: EVIDENCE_BLANK })
        const step = `Call task_archive with ${args} to finish this archive, or with \`outcome: "cancelled"\` instead of \`evidence\` if the work was dropped. The folder has moved, but its card still says ${saidStatus(retainedStatus)}.`
        return withArchiveFocus(statusContext, { track, slug }, archiveAgainAnswer({ path: relPath(deskRoot, archivedFile), publication, route, step, args }))
      }
      return withArchiveFocus(statusContext, { track, slug }, withNext(archivePendingAnswer(relPath(deskRoot, archivedFile), publication, route)))
    } else {
      const refilled = !finished ? {} : await refillArchivedReport({ deskRoot, person, track, slug, env, archivedFile, search, spawnGit, schedulePush })
      if (refilled.commit) return withArchiveFocus(statusContext, { track, slug }, withNext({
        ...refilled, ...archivePendingAnswer(relPath(deskRoot, archivedFile),
          refilled.publication ?? publicationOf(refilled.commit),
          refilled.commit.route_around ?? archiveRoute({ deskRoot, srcDir, archiveDir, track, slug, publication: publicationOf(refilled.commit) }),
          refilled.commit),
      }))
      let pending = null
      try {
        pending = pendingDeliveryAnswer((await readMarkdown(archivedFile)).data, slug)
      } catch {
        // Missing or unreadable legacy cards retain the existing idempotent archive result.
      }
      search?.noteChange(relPath(deskRoot, srcDir), { folder: true })
      search?.noteChange(relPath(deskRoot, archiveDir), { folder: true })
      await requestTaskTerminalSync({ deskRoot, person, track, slug, env, status: retainedStatus })
      const moved = { deskRoot, effectiveRoot, srcDir, archiveDir, track, slug, trackFile: await target([track, "track.md"]), spawnGit }
      const open = finished ? await staleLinksAnswer({ ...moved, finished })
        : await unfinishedArchiveAnswer({ ...moved, archivedFile, desk: statusContext.desk, cardStatus: retainedStatus, outcome, evidence })
      return withArchiveFocus(statusContext, { track, slug }, {
        ...open,
        status: "already_archived",
        path: relPath(deskRoot, archivedFile),
        ...(lateCard ? cardReceipt({ deskRoot, env, spawnGit, schedulePush, published: lateCard.git.published !== undefined }) : {}),
        ...refilled,
        ...pending,
      })
    }
  }
  if (!srcExists && !dstExists) {
    throw Object.assign(new Error(
      `task_archive: Check the track and slug, then try again: task does not exist at ${relPath(deskRoot, srcDir)}`), { code: "task_archive_task_does_not_exist_at" })
  }
  if (srcExists && dstExists) {
    throw Object.assign(new Error(
      `task_archive: Choose another name: archive destination already exists at ${relPath(
        deskRoot,
        archiveDir,
      )} but source ${relPath(deskRoot, srcDir)} also exists`), { code: "task_archive_archive_destination_already_exists_at" })
  }

  // Decide, before touching the filesystem, whether this archive would
  // itself carry a completion claim -- a bump from a non-terminal status --
  // and check `evidence`/`outcome` for it up front, as task_update does. A card already
  // terminal, or no card at all, makes no completion claim and needs
  // neither.
  let archiveBump = null
  let source = null
  if (!relocated) {
    source = await archiveSource(srcFile, spawnGit)
    readers = source.readers
  } else if (unfinished) {
    // The move is only finished when this card still matches the committed one, so its own fields stand for both.
    const card = parseMarkdownText(sourceCardBytes.toString("utf8"), archivedFile)
    source = { bytes: sourceCardBytes, card, committed: { onGit: true, state: "present", status: card.data.status, data: card.data } }
  }
  if (source?.card) {
    sourceCardBytes = source.bytes
    const { card: sourceCard, committed } = source
    const uncommittedDoneOnDisk = doneByHand(sourceCard.data, committed)
    if (!TERMINAL_STATUSES.has(sourceCard.data.status) || uncommittedDoneOnDisk || (sourceCard.data.status === "done" && evidence !== undefined)) {
      const recordSource = uncommittedDoneOnDisk ? (committed.data ?? { ...sourceCard.data, status: "drafting" }) : sourceCard.data
      if (outcome === "cancelled") {
        archiveBump = { status: "cancelled", clearEvidence: uncommittedDoneOnDisk }
      } else {
        // The steps are refreshed from GitHub first; the check then runs against the card as it is after that wait, so a row added meanwhile counts.
        const refresh = await refreshSteps(sourceCard.content, { deskRoot, person, env, fetchFn, ghApi, mode: "close" })
        const live = await readMarkdown(relocated ? archivedFile : srcFile)
        const steps = stepsView(applyRefresh(live.content, refresh.derived).body, refresh)
        const checked = await doneEvidence(evidence ?? ownEvidence(live.data), deskRoot, {
          reposUnexplained: reposUnexplained(live.data),
          repos: withCommittedRepos(committed.data?.repos, live.data.repos),
          existingRepos: committed.state === "present" ? committed.data.repos : live.data.repos,
          created: committed.data?.created ?? live.data.created,
          files: [srcFile, archivedFile],
          spawnGit,
          homeDir: env.HOME,
          env,
          fetchFn,
          ghApi,
          steps,
        })
        archiveBump = { status: "done", evidence: checked.evidence, gaps: checked.gaps, derived: refresh.derived }
      }
      // The record the bump writes is worked out here, before the folder moves.
      archiveBump.updated = nowIso()
      archiveBump.record = applyMove(recordSource, { to: archiveBump.status, at: archiveBump.updated })
    }
    // Check the shared frontmatter writer's input before moving it. A plain move needs no decoding.
    if (!relocated && archiveBump) assertCardUtf8(sourceCardBytes, srcFile)
  }

  if (sourceCardBytes !== null && !(await fs.readFile(relocated ? archivedFile : srcFile)).equals(sourceCardBytes))
    throw Object.assign(new Error(`task_archive: Call task_archive again: the card changed during completion preflight; ${relocated ? "the folder has already moved" : "nothing was moved"}`), { code: "task_archive_the_card_changed_during_completion" })
  // Writing a card back as text would change every byte that isn't UTF-8.
  const cardReadable = sourceCardBytes === null || utf8Text(sourceCardBytes) !== null
  // A card that hasn't moved was already refused above.
  if (archiveBump && !cardReadable) {
    const live = relPath(deskRoot, srcDir), archived = relPath(deskRoot, archiveDir)
    // A folder that has already moved must match its last commit, so a card saved again there would be refused.
    throw Object.assign(new Error(`task_archive: Move ${archived} back to ${live}, unstage both folders if Git has the move staged, save task.md there as UTF-8, then run task_archive again: the card has bytes that aren't UTF-8, so finishing it would damage them; nothing was changed`), { code: "task_archive_the_moved_card_is_not_utf_8" })
  }
  if (!relocated) await assertArchiveSourceIsRelocationSafe({ srcDir, srcFile, archiveDir })
  const trackFile = await target([track, "track.md"])
  let trackPlan = await archiveTrackPlan(trackFile, slug, archiveBump?.status ?? retainedStatus)
  // Links into and out of the task are planned before anything moves; a failed plan is reported in `links`, never blocks the archive.
  // A retry plans them again, finished card or not, because its first run may have stopped before it reached them.
  const linkWork = await planArchiveLinks({ effectiveRoot, srcDir, archiveDir, track, slug, trackFile, trackPlan, spawnGit, relocated })
  const linkPlan = linkWork.plan
  trackPlan = linkWork.trackPlan
  let prepared, moveSession, sessionClosed = false
  const closeSession = async () => {
    if (!moveSession || sessionClosed) return
    sessionClosed = true
    await moveSession.close()
  }
  const attachCleanup = error => {
    if (Object.isExtensible(error)) {
      try { error.native_close_failure = "archive native cleanup unconfirmed" } catch { /* Preserve the first error. */ }
    }
  }
  let moved = relocated
  let published = false
  // A file a sparse checkout leaves out (a hosted desk leaves media out) has no bytes to hash or move, and Git will not stage its old path's
  // deletion: bring the task's folder and its archive folder wholly into the checkout for the archive, and take them out again after. A retry of
  // an archive left pending (relocated) needs only the archive folder's staged files on disk: the old folder must not come back.
  const included = includeInCheckout(effectiveRoot, relocated ? [archiveDir] : [srcDir, archiveDir], spawnGit)
  try {
    if (!relocated && moveArchive === undefined)
      moveSession = await openArchiveMove({ source: srcDir, destination: archiveDir })
    try {
      prepared = await prepareArchiveState({ effectiveRoot, deskRoot, srcDir, archiveDir, srcFile, trackPlan, trackFile, slug, spawnGit, relocated, took })
      trackPlan = prepared.trackPlan
    } catch (error) {
      if (!relocated) throw error
      await requestTaskTerminalSync({ deskRoot, person, track, slug, env, status: retainedStatus })
      if (error.save !== undefined) return withArchiveFocus(statusContext, { track, slug }, saveFirstAnswer({
        path: relPath(deskRoot, archivedFile), reason: error.message, files: error.save, why: error.why, desk: statusContext.desk, track, slug, outcome, evidence,
        route: archiveRoute({ deskRoot, srcDir, archiveDir, track, slug, publication: publicationOf(error) }),
      }))
      const publication = {
        status: "unknown", reason: error.message,
      }, route = archiveRoute({ deskRoot, srcDir, archiveDir, track, slug, publication: { status: "unknown" } })
      // The reason starts with what to do, so every other field says the same.
      const [, todo] = /^task_archive: (.+?), then run it again: /su.exec(error.message) ?? []
      const args = taskCall(statusContext.desk, track, slug, { outcome, evidence })
      return withArchiveFocus(statusContext, { track, slug }, todo === undefined ? withNext(archivePendingAnswer(relPath(deskRoot, archivedFile), publication, route))
        : archiveAgainAnswer({ path: relPath(deskRoot, archivedFile), publication, route, step: `${todo}. Then call task_archive with ${args}.`, args }))
    }
    // Planning links and opening the move can yield to another writer. atUse guards this snapshot from here on.
    // A linked card's snapshot holds the link, not the card's text.
    const capturedCard = prepared.snapshot.get("task.md")
    if (capturedCard?.kind === "file" && !sourceCardBytes?.equals(capturedCard.bytes))
      throw Object.assign(new Error(`task_archive: Call task_archive again: the card changed during completion preflight; ${relocated ? "the folder has already moved" : "nothing was moved"}`), { code: "task_archive_the_card_changed_during_completion" })
    await withCreatedDirs(path.dirname(archiveDir), async () => {
      if (relocated) await prepared.atUse()
      else {
        if (moveSession) {
          await moveSession.admit()
          await moveSession.move(() => prepared.atUse())
        } else await moveArchive(srcDir, archiveDir, () => prepared.atUse())
        moved = true
        await closeSession()
      }
    }, {
      shouldCleanup(error) {
        if (error.archiveMove?.released && error.archiveMove.retirement !== "confirmed") {
          error.created_parents = "retained_until_native_retirement_resolved"
          return false
        }
        return true
      },
    })
    await prepared.afterMove()
    search?.noteChange(relPath(deskRoot, srcDir), { folder: true })
    search?.noteChange(relPath(deskRoot, archiveDir), { folder: true })
    // A linked card's text is in the file it names. One outside the folder is still read and written through the link.
    const card = (await pathExists(path.join(archiveDir, "task.md")) ? await cardName(archiveDir) : null) ?? "task.md"
    /* istanbul ignore else -- see planFailed in archive-links.js. */
    if (linkPlan) await relinkArchiveLinks({ plan: linkPlan, prepared, archiveDir, card, noteChange: (file) => search?.noteChange(relPath(deskRoot, file)) })

    const filePath = await target([track, "_archive", slug, "task.md"])
    let finalStatus = null
    let cardBody = ""
    let delivered = null
    let replacedNextStep = null
    let report = null
    if (await pathExists(filePath)) {
      if (sourceCardBytes === null || !(await fs.readFile(filePath)).equals(sourceCardBytes))
        throw Object.assign(new Error("task_archive: Call task_archive again: card changed after admission; outside edits were retained"), { code: "task_archive_card_changed_after_admission_outside" })
      const raw = sourceCardBytes.toString("utf8"), existing = parseMarkdownText(raw, filePath)
      finalStatus = existing.data.status
      delivered = pendingDeliveryAnswer(existing.data, slug)
      const patchFields = {}
      if (archiveBump) {
        const { updated } = archiveBump
        Object.assign(patchFields, { status: archiveBump.status, updated, ...archiveBump.record })
        if (existing.data.status === "paused") patchFields.pause_reason = undefined
        if (archiveBump.status === "done") {
          const recorded = {}
          setDone(recorded, archiveBump, updated)
          Object.assign(patchFields, { evidence: recorded.evidence, evidence_gaps: recorded.evidence_gaps })
          // An accepted delivery stays accepted; only one nobody has answered is shown again.
          delivered = { ...(existing.data.signoff?.state === "accepted" && archiveBump.record.signoff === undefined ? {} : deliveryAnswer({ data: existing.data, slug, evidence: archiveBump.evidence, gaps: archiveBump.gaps })), ...gapsAnswer(archiveBump.gaps, { track, slug, archived: true }) }
          report = await factoryReportFor({ deskRoot, person, track, slug, env })
        } else if (archiveBump.clearEvidence) {
          Object.assign(patchFields, { evidence: undefined, evidence_gaps: undefined })
        }
        finalStatus = archiveBump.status
      }
      if (report === null && Object.hasOwn(existing.data, "factory_report_unavailable"))
        report = await factoryReportFor({ deskRoot, person, track, slug, env })
      if (report !== null && cardReadable) Object.assign(patchFields, reportFields(report))
      // The whole card is worked out first and written once, so an archive that stops here leaves either the old card or the finished one.
      let expected = Object.keys(patchFields).length > 0 ? patchedCardText(raw, existing, patchFields) : raw
      const [head] = /^(?:---\r?\n[\s\S]*?\r?\n---\r?\n)?/u.exec(expected)
      if (archiveBump?.derived !== undefined) {
        const derived = setDerived(expected.slice(head.length), archiveBump.derived.changes)
        if (derived.written.length > 0) expected = head + derived.body
      }
      // Only a card this archive finishes: one that was already done is archived byte for byte, so a half-published archive can be retried.
      if (archiveBump?.status === "done") {
        const finished = finishNextStep(expected.slice(head.length))
        if (finished.replaced !== null) {
          replacedNextStep = finished.replaced
          expected = head + finished.body
        }
      }
      /* istanbul ignore else -- see planFailed in archive-links.js. */
      if (linkPlan) expected = relinkedCardText({ plan: linkPlan, text: expected, cardRel: `${track}/_archive/${slug}/${card}`, readable: cardReadable, prepared, card })
      if (expected !== raw) {
        const takeBack = await prepared.cardWriting(expected)
        try {
          // Recording the text runs Git, which gives another writer time to save, so the card is checked again just before it is replaced.
          if (!(await fs.readFile(filePath)).equals(sourceCardBytes)) throw Object.assign(new Error("task_archive: Call task_archive again: card changed after admission; outside edits were retained"), { code: "task_archive_card_changed_after_admission_outside" })
          await writeFileAtomic(filePath, expected)
        } catch (error) {
          takeBack?.()
          throw error
        }
        search?.noteChange(relPath(deskRoot, filePath))
      }
      await prepared.cardWritten(cardReadable ? expected : sourceCardBytes)
      cardBody = parseMarkdownText(expected, filePath).content
    }
    if (trackPlan) {
      await prepared.trackWriting()
      await writeFileAtomic(trackPlan.file, trackPlan.after)
      search?.noteChange(relPath(deskRoot, trackPlan.file))
    }
    const commit = await prepared.publish(archiveMessage(`task_archive: ${track}/${slug}`, readers))
    published = prepared.git !== null && commit === undefined
    const publishedToDefault = published && prepared.git.published !== undefined
    const deskCommit = publishedToDefault ? headSha(effectiveRoot, spawnGit, prepared.git.published.commit) : null
    const receipt = published ? cardReceipt({ deskRoot, env, spawnGit, schedulePush, published: publishedToDefault }) : null
    await requestTaskTerminalSync({ deskRoot, person, track, slug, env, status: finalStatus })
    const againArgs = taskCall(statusContext.desk, track, slug, { outcome: archiveBump?.status === "cancelled" ? "cancelled" : outcome, evidence })
    // Another machine pushed a change to the task while this ran. The next call takes it in.
    const result = commit?.changedThere
      ? archiveAgainAnswer({ path: relPath(deskRoot, filePath), publication: publicationOf(commit), route: commit.route_around, args: againArgs,
        step: `Call task_archive again with ${againArgs}: somebody pushed a change to ${JSON.stringify(commit.changedThere)} while this archive ran, and the next call takes it in.` })
      : commit ? withNext(archivePendingAnswer(relPath(deskRoot, filePath), publicationOf(commit),
        commit.route_around, commit))
      : { status: "archived", path: relPath(deskRoot, filePath) }
    if (published) {
      if (deskCommit !== null) Object.assign(result, commitHashAnswer({ env, hash: deskCommit, receipt }))
      Object.assign(result, receipt)
      if (prepared.git.published?.checkout !== undefined) {
        result.checkout = prepared.git.published.checkout
        result.checkout_note = prepared.git.published.checkout_note
      }
    }
    if (!commit) {
      if (delivered !== null) Object.assign(result, delivered)
      // A card that couldn't take the report field isn't said to hold it.
      if (cardReadable) Object.assign(result, reportResult(report, archiveBump?.status !== "done"))
    }
    Object.assign(result, replacedStepAnswer(replacedNextStep))
    if (openResources(cardBody).length > 0) Object.assign(result, recordCleanupCard(deskRoot, relPath(deskRoot, archiveDir), true, env))
    Object.assign(result, cleanupAnswer(dueResources(cardBody, { status: finalStatus, cardDir: archiveDir })))
    const linkState = prepared.stagedLinks ? mergeLinkStates(prepared.stagedLinks, linkWork.state) : linkWork.state
    const links = linksReport(linkState, (rel) => relPath(deskRoot, path.join(effectiveRoot, rel)))
    if (links) result.links = links
    Object.assign(result, archivedReadersAnswer([...readers, ...prepared.git?.published?.readers ?? []], { track, slug, from: relPath(deskRoot, srcDir), pending: commit !== undefined }))
    if (evidence !== undefined && outcome !== undefined) {
      result.outcome_note = archiveBump === null
        ? "Leave out `evidence` and `outcome` for a finished task. This one was already finished or has no card, so neither was used."
        : "Use `evidence` for finished work and `outcome: \"cancelled\"` for dropped work. You gave both, so the task is archived as cancelled and the evidence isn't on its card."
    }
    const answer = published ? { status: result.status, desk_note: result.desk_note, ...result } : result
    return withArchiveFocus(statusContext, { track, slug }, answer)
  } catch (error) {
    prepared?.notMoved()
    try { await closeSession() } catch { attachCleanup(error) }
    if (!prepared || !Object.isExtensible(error)) throw error
    throw await qualifyArchiveFailure(error, {
      effectiveRoot, srcDir, archiveDir, sourceIdentity: prepared.snapshot.get("").identity, moved, published,
    })
  } finally {
    // Success and error paths already attempted close; also cover an early return.
    await closeSession()
    releaseFromCheckout(effectiveRoot, included, spawnGit)
  }
}

/** Whether the default branch has held the card exactly as it is on disk: "now", "before" when somebody has changed it there since, or null. */
function publishedAs(file, spawnGit) {
  const dir = path.dirname(file)
  const name = path.basename(file)
  const target = defaultBranchForPublication(dir, spawnGit)
  if (target === null) return null
  const ref = `refs/remotes/origin/${target}`
  const ask = (...args) => {
    const answer = spawnGit("git", ["-C", dir, ...args], { windowsHide: true, encoding: "utf8", timeout: 10000 })
    return answer.status === 0 ? answer.stdout.trim() : ""
  }
  const blob = ask("hash-object", "--", name)
  if (blob === "" || ask("--literal-pathspecs", "log", "-1", "--format=%H", `--find-object=${blob}`, ref, "--", name) === "") return null
  return ask("rev-parse", `${ref}:./${name}`) === blob ? "now" : "before"
}

/** Commits a card an earlier task_update wrote and didn't commit, with what follows from it. `commit` is what that call put in its record. */
export async function finishCardSave({ deskRoot, person = null, file, row, commit: { message, card = null, track, slug, status, returned = false }, finalize = requestTaskFinalize, env = process.env, spawnGit = spawnSync, schedulePush = schedulePushDefault }) {
  const dir = path.dirname(file)
  const trackFile = trackCardOf(file)
  const trackCard = path.relative(dir, trackFile).split(path.sep).join("/")
  const onGit = isGitRepository(dir, spawnGit)
  const clean = (...files) => {
    const left = spawnGit("git", ["-C", dir, "--literal-pathspecs", "status", "--porcelain", "--", ...files], { windowsHide: true, encoding: "utf8", timeout: 10000 })
    return left.status === 0 && left.stdout === ""
  }
  // The track card goes along only when nobody else can have text in it: it is as the earlier call left it, or it was clean before its row is written now.
  const wasClean = row === undefined && status !== undefined && onGit && clean(trackCard)
  const trackRow = row === undefined && status !== undefined ? await updateTrackRow({ trackFile, slug, status, spawnGit }) : null
  const rowWritten = row !== undefined || trackRow?.file !== undefined
  const ours = row === undefined ? wasClean : row === fileHash(trackFile)
  const companions = rowWritten && ours ? [trackCard] : []
  const rowNote = trackRow?.note ? { track_row_note: trackRow.note } : {}
  let answer = rowNote
  if (onGit) {
    if (hasUnmergedPath(dir, [path.basename(file)], spawnGit)) {
      return withNext({ commit: conflictedCardCommit(file, path.basename(path.dirname(trackFile)), path.basename(dir)) })
    }
    // Git's clean answer means the earlier commit went in after all. Desk's background retry can also make it between this check and the commit, which then finds nothing to do.
    const landed = () => clean(path.basename(file), ...companions)
    const { commit, published } = landed() ? {} : commitCard(file, message, spawnGit, companions, card, deskRoot)
    const there = published === true ? "now" : publishedAs(file, spawnGit)
    if (commit && there === null && !landed()) return withNext({ commit })
    answer = { ...cardReceipt({ deskRoot, env, spawnGit, schedulePush, published: there !== null }), ...rowNote }
    if (there === "before") answer.changed_since_note = "Fetch and read the card on the default branch before you change it again: this save is published there, and somebody has changed the card since. Their change stays."
    if (rowWritten && !ours && !clean(trackCard)) {
      answer = { ...answer, uncommitted_paths: [relPath(deskRoot, trackFile)], uncommitted_note: "Look at `uncommitted_paths` with `git diff`, and save it with desk_save `paths` if all of it is meant to go in: it has the task's row and somebody else's uncommitted text, so Desk left it." }
    }
  }
  if (TERMINAL_STATUSES.has(status)) await requestTaskTerminalSync({ deskRoot, person, track, slug, env, status })
  else if (returned) await requestTaskReturnSync({ deskRoot, person, track, slug, env, finalize })
  return answer
}

// The write, stage, commit and finalize helpers `task_signoff` uses, so a sign-off goes through the same path as `task_update`.
export { DESK_COMMIT_NOTE, DESK_COMMIT_HASH_NOTE, commitHashAnswer, relPath, stagingAllowed, stageAndCommitCard, commitCard, cardReceipt, headSha, updateTrackRow, taskJobOrNull, requestTaskFinalize }

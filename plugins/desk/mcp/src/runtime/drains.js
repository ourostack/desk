// Issue drains: the deterministic poll behind `scripts/drains.js`. It lists each configured repository's open issues with no model
// turn and records which ones are new or changed since the last poll. It never wakes anyone: it returns the wakes, and whatever
// runs it (a launchd job, an always-on agent runtime) delivers them and reports back with `ack`. See docs/issue-drains.md.
//
// `updated_at` alone is not a revision: the drain's own label edits and status comment move it too. An issue is news only when
// something other than the drain changed it since the revision last recorded for that issue.
import { createHash, randomUUID } from "node:crypto"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import * as os from "node:os"
import * as path from "node:path"
import { setTimeout as pause } from "node:timers/promises"
import { reservePoll, withheldPoll } from "../../scripts/drains-launcher.mjs"
import { deskFailure } from "./desk-failure.js"
import { causeObservation, causeReport, causeSummary, stampPoll } from "./drain-causes.js"
import { ACTIVITY_PAGE, aliasFailures, carriable, CARRY, checkClaims, checkPulls, claimAtRest, claimDue, claimOwner, claimsMoved, claimsToJudge, claimLasts, claimsUnlisted, claimSource, claimText, drainProgress, DRAIN_STATUS_MARKER, workPushes, includeClaims, isFree, lostTo, markLocalOnly, offeredDaily, offersNow, ownClaimComment, pullWarning, readClaim, readClaimRefs, readIssuePickup, readKeptClaims, RELEASED, releasedWork, releaseRests, signedRequest, statusNames, standingClaim, settleDue, takesIssue, trustedIssueNotes, withinIssueTime, ownClaimName } from "./issue-claims.js"
import { ackDraft, draftNote, draftOffer, draftWakes, draftWarnings, issuesNamed, pollDrafts, settleDraft } from "./held-drafts.js"
import { ackPickup, checkPickup, holdDelivery, isFencedPickup, openPickupJournal, operatePickup, pickupNews, pollPickup, readPickupReceipt, releasePickups, retryPickupReview, sameIssueTitle, seedField, seedRevision, validatePickup, validSeedWindow } from "./issue-pickup.js"
import { pickupSnapshot } from "./issue-snapshot.js"
import { hasReview, HOLD_ACTION, HOLD_SOURCE, PARTLY_HELD, WHO_HAS_IT, holdText, issueWaits, liveReviews, needsWaitInventory, priorReviewEdit, recordReviewOffer, recoverReviewOffers, remainingReview, REVIEW, REVIEW_ACTION, REVIEW_HAND_ON, REVIEW_ONLY, reviewKeys, reviewReason, setReviews, validHoldKey, waitWarnings, startWorker } from "./issue-waits.js"
import { alertDestination, refusedBeforeDelivery, sameSession } from "./keepers.js"
import { drainsHome, readStates, savePolled, updateStates } from "./poll-state.js"
import { assertNotRealStateUnderTest } from "./test-state-guard.js"
import { activeLogin, ledgeredFetch, SpendHeld } from "./spend-ledger.js"
import { checkpointFile, handedOutAt, hasNotice, leaveNotice, owesCheckpoint, savedCheckpoint, stillWorking, wasTold, withdrawNotice } from "./replaced-drain.cjs"
import { firstReplyProblem, sessionSetup } from "./successor-setup.cjs"

/** A drain's own status comment carries this marker, so its creation and edits do not wake the drain again. */
export { DRAIN_STATUS_MARKER }
/** The drain moves an issue through labels in this namespace (`drain: triaged`, `drain: in progress`); changing them is not news. */
const DRAIN_LABEL_PREFIX = "drain:"
const CROSS_REFERENCE_SLACK_MS = 120_000
const CLAIM_SLACK_MS = 60_000
const HISTORY = 200
/** The drain's turn: from a wake's delivery (a minute of lead, for a drain that acts before the delivery is acknowledged) to this long after. A label or state change by the polling account inside it is the drain's own work. */
const TURN_LEAD_MS = 60_000
const TURN_MS = 90 * 60_000
const TURNS_KEPT = 50
/** A closed issue's record is kept this long, so one that comes back unchanged is not mistaken for a new issue. */
const GONE_MS = 30 * 24 * 3_600_000
const MAX_TITLES = 20
const PAGE = 100
const ALL_COMMENTS_SINCE = "1970-01-01T00:00:00Z"
/** A comment-history lookup (`repeatsPrevious`, `selfCaused`) stops after this many newest pages, so a long issue with no match is never paged whole. */
const COMMENT_LOOKBACK_PAGES = 3
const EDIT_FIELDS = "totalCount pageInfo { hasNextPage hasPreviousPage startCursor endCursor } nodes { id editedAt deletedAt editor { __typename login } }"
const EDITS_FORWARD = `query($owner: String!, $name: String!, $number: Int!, $cursor: String) { rateLimit { cost } repository(owner: $owner, name: $name) { issue(number: $number) { updatedAt userContentEdits(first: 100, after: $cursor) { ${EDIT_FIELDS} } } } }`
const PICKUP_EDITS = `query($owner: String!, $name: String!, $number: Int!, $cursor: String) { rateLimit { cost } repository(owner: $owner, name: $name) { issue(number: $number) { id title body state updatedAt userContentEdits(first: 100, after: $cursor) { ${EDIT_FIELDS} } } } }`
const EDITS_BACKWARD = `query($owner: String!, $name: String!, $number: Int!, $cursor: String) { rateLimit { cost } repository(owner: $owner, name: $name) { issue(number: $number) { updatedAt userContentEdits(last: 100, before: $cursor) { ${EDIT_FIELDS} } } } }`
/** A full listing of the open issues is read again this often; between them only issues updated since the last change are read. */
const FULL_SYNC_MS = 3_600_000
/** The list is read from a little before the newest change it knew, so an update GitHub lists late is still seen. */
const DELTA_SLACK_MS = 120_000
// A poll a little early still counts as due, so a launcher that fires every minute reaches an `everySeconds` of 180 on its third run.
const POLL_SLACK_MS = 10_000
// The runner stops the launcher at two minutes. Leave time for state writes, JSON and callback protection.
const POLL_MS = 90_000
const REPOSITORY_MS = 40_000
const CHECKPOINT_MS = 5_000
/** How long a poll waits to hear what became of its claims' pull requests. The next check asks again, so a quarter of the turn is plenty. */
const PULL_ANSWER_MS = 10_000
/** How long a poll waits for drafts whose holds may have ended. They come after every issue, and the next poll carries on. */
const DRAFTS_MS = 20_000
/** How long a drain without a name waits for the list of claims kept in git, which it can do without. */
const LIST_ANSWER_MS = 5_000
const READ_PAUSE = { kind: "deferred", message: "Wait for the next poll to finish this check. There was too little time for another read.", code: "drains_issues_deferred" }
/** What the edit histories leave of a poll's time, so the issues they settle can still be judged in it. */
const JUDGING_MS = 10_000
/** The longest a poll waits for issues it reads side by side. */
const BATCH_MS = 10_000
const LOGIN_MS = 24 * 3_600_000
/** At or below this many calls left in the window a drain stops polling until the window resets. */
const QUOTA_RESERVE = 25
/** Below 10% of the window or this many calls (whichever is more), a drain polls at most every `QUOTA_SLOW_MS`. */
const QUOTA_LOW = 200
const QUOTA_SLOW_MS = 15 * 60_000

/** What the app says when a wake's session is archived, has lost its workspace folder or no longer exists: waiting never fixes it, so the drain gets a successor. */
// A whole word: Shepherd's hold "the plain list did not confirm the exact local, unarchived drain" names a live session (2026-12-30).
const SESSION_GONE = /\barchived\b|workspace folder\b[^.]{0,20}\bmissing|no such (?:session|workspace)|(?:session|workspace)\b[^.]{0,40}(?:not found|does not exist|no longer exists)/iu
const LIST_CHECK = /\bheld: issue-list-[a-z-]+:/u
/**
 * What the app says when it will not resume a session it shut down, and loses the send (`history_preserved`; Shepherd calls the delivery unknown).
 * One refusal can pass, so the session counts as gone only after this many in a row, spanning at least this long, with no delivery between.
 */
const UNRESUMABLE = /history[_ ]preserved/iu
const UNRESUMABLE_WAKES = 3
const UNRESUMABLE_MS = 15 * 60_000
const CLAIMED_BATCH = /^held: (?:issue-delivery-unknown: )?this issue batch was already claimed\b/iu
/**
 * What Shepherd says when a session's history is over its resume cap ("history is over the 500 MB resume cap"). It never resumes
 * such a session and refuses the wake without sending it, so the first refusal makes the session gone: no streak, and no delivery to doubt.
 */
const OVER_CAP = /\bover the [\d.]+ ?[KMG]B resume cap\b/iu
// How long a start is repeated under one key. Shepherd never repeats a request the app may have received, so one the app lost, or refused, needs a new key.
// A loaded Mac has taken 12 minutes to open a session (ourostack/shepherd#1184), and a new key before that would leave a spare one.
const CREATE_KEY_MS = 30 * 60_000
/** How long issues wait for a drain to be replaced before the alert session is told. */
const OWED_ALERT_MS = 30 * 60_000
/** How many tries to give the drain a checkpoint, each a `TURN_MS` long, fail or go unreported before `poll` and `status` warn and the alert session is told. */
const UNDELIVERED_TRIES = 2
const SHEPHERD_MS = 90_000
/** `gh auth token` reads the keyring, which can be slow or busy under load: three tries, each given this long, with a pause between. */
const TOKEN_TRIES = 3
const TOKEN_MS = 20_000
const TOKEN_PAUSE_MS = 2_000
const NO_TOKEN = /no oauth token|not logged in|no accounts? |not signed in/iu

const SETUP_UNVERIFIED = "Verify the previous drain's root usage, effort and context on its host before starting a successor."

const blank = () => ({ seeded: false, seen: {}, pending: [] })

/** The session a drain's wakes go to: the successor started for it when its configured session was archived or gone, else the configured one. A new configured session retires the successor. */
function sessionOf(drain, state) {
  const successor = state?.successor
  const replacing = state?.targetGone?.session
  if (drain.session && replacing && sameAlertTarget([drain], state, drain.session, replacing)) {
    return drain.session.length > replacing.length ? drain.session : replacing
  }
  if (drain.session && successor && [successor.from, successor.to].some(id => sameAlertTarget([drain], state, drain.session, id))) return successor.to
  return drain.session
}
/**
 * Every session the current one follows, latest first, also once the config names it. Any of them can start working again. `checkpointAt` is the
 * checkpoint a drain since then was given. `owed` means no drain since then has had an issue wake, so the current one still takes over from it directly.
 * `handed` is the latest work handed out there that the current one has been told of. `offered` ties its warning to the wakes that carried it.
 */
const handoversOf = (drain, state) => (state?.successor && sessionOf(drain, state) === state.successor.to ? state.successor.handovers ?? [] : [])

export { drainsHome }

export function drainPaths(options = {}) {
  const home = drainsHome(options)
  return { config: path.join(home, "config.json"), state: path.join(home, "state.json") }
}

const LAUNCHER_SOURCE = fileURLToPath(new URL("../../scripts/drains-launcher.mjs", import.meta.url))
const pickupCommand = env => [process.execPath, path.join(drainsHome({ env }), "run.mjs")]

/**
 * Keeps `run.mjs` in Desk's drains folder identical to the launcher this Desk ships, the one stable path a wake runner needs.
 * Every command refreshes it, so a new machine gets it from its first `drains.js status` and a Desk update replaces it.
 */
export function installLauncher({ env = process.env, homeDir = os.homedir(), source = LAUNCHER_SOURCE } = {}) {
  const target = path.join(drainsHome({ env, homeDir }), "run.mjs")
  const wanted = readFileSync(source)
  const sha256 = createHash("sha256").update(wanted).digest("hex")
  let current = ""
  try {
    current = createHash("sha256").update(readFileSync(target)).digest("hex")
  } catch {
    // Not installed yet.
  }
  if (current !== sha256) {
    assertNotRealStateUnderTest(path.dirname(target), { env })
    mkdirSync(path.dirname(target), { recursive: true })
    const temporary = `${target}.${process.pid}.tmp`
    writeFileSync(temporary, wanted)
    renameSync(temporary, target)
  }
  return { path: target, sha256, changed: current !== sha256 }
}

/** Why wakes were made for one issue: its recorded events, newest first, the marker the poll keeps for it and whether a wake is still waiting. */
export function whyOf(states, repo, number) {
  const canonical = states[repo.toLowerCase()]
  const state = canonical?.pickupPin ? canonical : states[repo]
  const pickup = state?.pickupState?.find(entry => entry.number === number)
  const wakes = (state?.history ?? []).filter((event) => event.number === number).reverse().slice(0, 10)
  return {
    repo,
    number,
    ...(pickup && { pickup }),
    wakes,
    waiting: Boolean(state?.pending.some((event) => event.number === number)),
    seen: state?.seen[String(number)] ?? null,
    ...(wakes.length || pickup ? {} : { note: `no wake is recorded for ${repo}#${number}; each drain keeps its last ${HISTORY} events` }),
  }
}

/**
 * The Desk a `drains.js` command runs from: its version (the plugin.json two folders above the script), the release commit the
 * launcher fetched it at (`DESK_DRAINS_RELEASE`, set only for the launcher's own copy) and the script, as one status line.
 */
export function deskInUse({ script, env = process.env }) {
  let version = "unknown"
  try {
    version = JSON.parse(readFileSync(path.join(path.dirname(script), "..", "..", "plugin.json"), "utf8")).version ?? version
  } catch {
    // A script run outside a plugin folder has no version to show.
  }
  const release = env.DESK_DRAINS_RELEASE || null
  return { version, release, script, line: `desk ${version} (${release ? `ourostack/desk@release ${release.slice(0, 8)}, the launcher's own copy` : script})` }
}

function problem(code, thing, probably, look, fix) {
  return new Error(deskFailure({ code, thing, probably, look, keepWorking: "no seen marker moved and no wake was lost", fix }))
}

// ── Config ──

const isText = (value) => typeof value === "string" && value.trim() !== ""
const textList = (value) => Array.isArray(value) && value.every(isText)

function checkIgnoreComments(rules, where, bad) {
  if (!Array.isArray(rules)) throw bad(`${where} is not a list of {"author", "match"} rules`)
  rules.forEach((rule, i) => {
    if (rule === null || typeof rule !== "object" || !isText(rule.author)) throw bad(`${where}[${i}].author is not a comment author's login such as "some-bot[bot]"`)
    if (rule.match === undefined) return
    if (!isText(rule.match)) throw bad(`${where}[${i}].match is not a regular expression`)
    try {
      new RegExp(rule.match, "u")
    } catch {
      throw bad(`${where}[${i}].match is not a valid regular expression`)
    }
  })
}

function checkIgnoreLabels(patterns, where, bad) {
  if (!textList(patterns)) throw bad(`${where} is not a list of regular expressions for label names such as "^waiting:"`)
  patterns.forEach((pattern, i) => {
    try {
      new RegExp(pattern, "iu")
    } catch {
      throw bad(`${where}[${i}] is not a valid regular expression`)
    }
  })
}

/** The drains in a config file's text, validated. A bad entry is an error, not a silent drop: a dropped drain would stop watching its repository. */
export function parseDrainConfig(raw, file) {
  const bad = (what) => problem("desk_drains_config_invalid", "drains config", `${file} ${what}, probably a hand edit`, "open the file and compare it with docs/issue-drains.md", "correct the entry and run the command again")
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw bad("is not valid JSON")
  }
  const list = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed.drains : undefined
  if (!Array.isArray(list)) throw bad('has no "drains" array')
  const { endedHolds } = parsed
  if (endedHolds !== undefined && (!Array.isArray(endedHolds) || !endedHolds.every(validHoldKey))) throw bad('endedHolds must list exact hold parts such as ["h7:build"]')
  const shared = new Set(list.filter(entry => entry?.pickupJournal !== undefined && typeof entry.repo === "string").map(entry => entry.repo.toLowerCase()))
  const seen = new Set()
  return list.map((entry, index) => {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) throw bad(`drains[${index}] is not an object`)
    const { repo, session, alertSession, account, useGhToken, claimAs, ignoredBodyTrailers, ignoredLabels, ignoreLabels, ignoreComments, everySeconds, causeOfferSeconds } = entry
    if (typeof repo !== "string" || !/^[\w.-]+\/[\w.-]+$/u.test(repo)) throw bad(`drains[${index}].repo is not "owner/name"`)
    if (entry.pickupJournal !== undefined) validatePickup(entry, `drains[${index}]`, bad)
    else if (!isText(session)) throw bad(`drains[${index}].session is not a session id`)
    if (alertSession !== undefined && (entry.pickupJournal || !isText(alertSession))) throw bad(`drains[${index}].alertSession needs a named drain and an owner session id`)
    if (account !== undefined && !isText(account)) throw bad(`drains[${index}].account is not a GitHub login`)
    if (useGhToken !== undefined && typeof useGhToken !== "boolean") throw bad(`drains[${index}].useGhToken must be true or false`)
    if (useGhToken && !/^[\w-]+$/u.test(account ?? "")) throw bad(`drains[${index}].useGhToken needs an explicit account`)
    if (claimAs !== undefined && (entry.pickupJournal || !account || typeof claimAs !== "string" || !/^[\w-][\w.-]*$/u.test(claimAs) || !/^[\w-]+\/[\w-][\w.-]*$/u.test(repo))) throw bad(`drains[${index}].claimAs needs a named session, an explicit account and the name used with gh ouro-pr claim --as`)
    if (ignoredBodyTrailers !== undefined && (!textList(ignoredBodyTrailers) || ignoredBodyTrailers.some((key) => key.includes(":")))) throw bad(`drains[${index}].ignoredBodyTrailers is not a list of trailer keys such as "Active-at"`)
    if (ignoredLabels !== undefined && !textList(ignoredLabels)) throw bad(`drains[${index}].ignoredLabels is not a list of label names such as "agent:drain"`)
    if (everySeconds !== undefined && (!Number.isInteger(everySeconds) || everySeconds < 60)) throw bad(`drains[${index}].everySeconds is not a whole number of seconds, 60 or more`)
    if (causeOfferSeconds !== undefined && (!Number.isInteger(causeOfferSeconds) || causeOfferSeconds < 1 || causeOfferSeconds > 2147483647)) throw bad(`drains[${index}].causeOfferSeconds must be a whole number of seconds from 1 to 2147483647`)
    if (ignoreLabels !== undefined) checkIgnoreLabels(ignoreLabels, `drains[${index}].ignoreLabels`, bad)
    if (ignoreComments !== undefined) checkIgnoreComments(ignoreComments, `drains[${index}].ignoreComments`, bad)
    const key = shared.has(repo.toLowerCase()) ? repo.toLowerCase() : repo
    if (seen.has(key)) throw bad(`drains[${index}].repo ${repo} is listed twice`)
    seen.add(key)
    return {
      repo: key,
      ...(endedHolds?.length && { endedHolds }),
      ...(entry.pickupJournal ? { pickupJournal: entry.pickupJournal } : { session: session.trim() }),
      ...(alertSession !== undefined && { alertSession: alertSession.trim() }),
      ...(account === undefined ? {} : { account: account.trim() }),
      ...(useGhToken && { useGhToken }),
      ...(claimAs && { claimAs }),
      ...(ignoredBodyTrailers === undefined ? {} : { ignoredBodyTrailers: ignoredBodyTrailers.map((key) => key.trim()) }),
      ...(ignoredLabels === undefined ? {} : { ignoredLabels: ignoredLabels.map((name) => name.trim()) }),
      ...(everySeconds === undefined ? {} : { everySeconds }),
      ...(causeOfferSeconds === undefined ? {} : { causeOfferSeconds }),
      ...(ignoreLabels === undefined ? {} : { ignoreLabels: ignoreLabels.map((pattern) => pattern.trim()) }),
      ...(ignoreComments === undefined ? {} : { ignoreComments: ignoreComments.map(({ author, match }) => ({ author: author.trim(), ...(match === undefined ? {} : { match }) })) }),
    }
  })
}

export function readDrainConfig(file) {
  let raw
  try {
    raw = readFileSync(file, "utf8")
  } catch (error) {
    if (error.code !== "ENOENT") throw problem("desk_drains_config_unreadable", "drains config", `${file} cannot be read (${error.code}), probably because its owner or permissions changed`, "check the file's permissions", "fix them and run the command again")
    return []
  }
  return parseDrainConfig(raw, file)
}

// ── State ──

const seenIssue = (entry) => {
  if (typeof entry === "string") return { updatedAt: entry }
  // Desk 3.2.1643 and earlier kept only `true`.
  return entry?.unjudged === true ? { ...entry, unjudged: { since: entry.updatedAt } } : entry
}

export const readDrainStates = readStates

// ── Polling ──

const oneLine = (text) => {
  const flat = text.replace(/\s+/gu, " ").trim()
  return flat.length > 120 ? `${flat.slice(0, 119)}…` : flat
}

/** What every wake for a repository starts with: a runner uses it to take older undelivered wakes back before it sends a newer one. */
const wakePrefix = (repo) => `New or changed issues in ${repo}:`

const DRAIN_ACTION = [
  "Drain them. Open the `draining-issues` skill and follow it before you answer.",
  "An issue or comment written by a bot can still be work.",
  "If this machine can't do it, say on the issue what it needs.",
  '"No action" in this chat reaches nobody.',
].join(" ")

const RENEW_CLAIM = "Run `gh ouro-pr claim <issue link> --as <the claim's name> --renew`. In the claim's last hour, or once it has lapsed, that gives it a fresh two hours. Before then it posts nothing and says when it can: check on the worker again a minute after that time, and renew if it is still going. Never renew on a timer alone. If it refuses, read why: someone else has the issue, or it was released. If someone else has it, leave it to them."

const COPY_REPORT = "For unfinished work, write the next step on the claim and end the notes with `Saved copy: <commit URL>` or `Saved copy: coordinator verified transfer <SHA-256>` on its own line. Only for finished work, use `Ready for review:` instead. Share a digest only if allowed. When releasing unfinished work, give the release command the commit URL and next step in quotes, so whoever claims it sees them."

const CARRY_ACTION = [
  "If a newer claim on the issue is under another drain's or agent's name, link your saved work there for its owner, then release yours.",
  "Check that a worker or reviewer is on each claim now. This wake does not mean one is, and is no reason on its own to claim again.",
  "If the only copy of the work is with its worker, save it somewhere else before anything else.",
  COPY_REPORT,
  "If a model provider refused a request on content grounds, that is not a finding that the work breaks a rule. Carry on with the rest by another route and keep the claim while someone is working. Do not resend or reword the refused request to get it past the check, or hand it to another agent or model to do that. On the issue, say what is done, what is left, which part a refusal stopped (without its private details), its category and what happens next. Keep the request ID, the raw request and the reply off it. Tell the agent that coordinates the work too.",
  "If somebody is on it, do not start another writer.",
  RENEW_CLAIM,
  "Run it without `--renew` only if nobody has the issue and the work should go on. Editing the claim does not renew it.",
  "If nobody is, start one for the step that is left: see https://github.com/ourostack/desk/blob/main/plugins/desk/docs/issue-drains.md#start-a-worker. Unless you may not push the work, save it where others can fetch it and release the claim with that step first, because the new worker gets a claim of its own in the same command. If that says someone else has the issue, leave it to them.",
  "For anything you write on a claim, use the name it has now, which `gh ouro-pr status <issue link>` shows.",
  "If you will not start one now, hand it on: push only if authorized, verify that a successor can retrieve the work, write the step that is left and its commit URL on the claim, then run `gh ouro-pr release <issue link> --as <the claim's name>`. If the change is ready, put the commit on its own line as `Ready for review: <commit URL>`, in place of any transfer line, so the next claim finds it.",
  "Others cannot fetch a transfer only you hold, so do not release that claim until its commit is pushed.",
  "If a person put the work on hold or asked to wait, or a rule stops everyone, push only if authorized, verify that a successor can retrieve the work, note the hold and its `Look again by:` time on the issue, then release the claim. Offer the held work to nobody.",
  "If only another machine can do what is left, ask on the issue for a worker that can, and hand it on the same way.",
  "Keep a claim that waits for something you follow up yourself, such as an answer a person or a live worker owes you.",
  "Check the notes before reviewing: older transfers can say `Ready for review:` while work remains. Review only the finished change.",
  "If it already has a pull request, write `Pull request: <URL>` on its own line in the claim and do not open another.",
  "Before opening it, check which results the merge needs.",
  "Once a review accepts the whole current change with nothing left to fix, you or your worker open the pull request the repository's usual way, without waiting for anyone else to.",
  "If a running worker says your brief omits pushing or opening a pull request, check the recorded authority. If it covers that step, correct your brief privately with that worker: cite the authority, its source and limits. Seek approval only for a step it doesn't cover, and name that step.",
  "Correcting the brief never overrides a hold, an explicit stop or a refusal from a tool, host or permission check. An app's pull request tool that couldn't sign in hasn't refused.",
  "If the claim says it belongs in another pull request, take it there.",
  "Publish only a clean copy without private history.",
  "If a test needs the merge or release, or only decides when to close the issue, record it on the open issue. Use `Relates to #n` instead of `Fixes #n` and merge when everything else is clear.",
  "For an evaluation required before merging, look for its run or result first. If there is none and nothing on the issue says to wait, start it yourself the way the repository's docs say, or join the group that runs it. Those docs are enough: do not wait for anyone to authorize it unless they name who must.",
  "If you cannot run it, say why. Open the pull request with auto-merge off from the start, report the pending evaluation there and do not merge until it passes.",
  "If the work waits for something you follow up yourself, write `Waiting for <one thing>` on its own line in the claim: `#12` or a link, `a release:`, `a person:`, `a date:` or `something outside GitHub:`, then what it is, who can clear it and where you asked them. Give the worker's own reason. Put `Look again by: YYYY-MM-DDTHH:MMZ` on the next line. For a run or check you started, that one thing is its link: `Waiting for <the run's link>`. A time without such a line above it, or an estimate of when something finishes, keeps no claim. Any other wait keeps nothing. Without that time the claim comes back with other news, at most once a day.",
  "A role or an approval with no name behind it, such as \"the release owner\", \"the sandbox operator\" or \"needs approval\", is nobody. Find out who holds it and ask them where they will see it; an issue comment alone may reach nobody.",
  "If nobody and no rule asks for the approval, it is not a reason to wait. A refusal from a tool, sandbox or permission check still stands: do not work around it. The app's pull request tool failing as described below is not a refusal. Give its exact words and ask whoever can change it.",
  "If you give the work up, hand it on the same way.",
].join(" ")

// A cloud worker's app tool could not sign in, and its drain's own took only its session's branch. Both read that as a refusal and
// released reviewed fixes to "an authorized publisher", who was nobody.
export const openPull = repo => [
  "If a change for one of these issues is pushed, and someone who didn't write it has read the whole of it, up to its newest commit, with nothing left to fix, opening its pull request is your step, whoever wrote it.",
  "First read the issue and every comment on it, and open nothing if you can't. Then do it in this turn if nobody else has the issue, no open or merged pull request from any branch already supplies the fix, and no person's stop, rule, risk or hold covers opening it. If the issue isn't yours, claim it first, and leave it if somebody else has it. If its claim says it belongs in another pull request, take it there.",
  `Use the repository's own publishing command if its docs name one, from a checkout of the branch if it needs one. Otherwise \`gh pr create --repo ${repo} --head <its branch> --title "<title>" --body-file <file>\` opens it from what is pushed, with no checkout or session on that branch.`,
  "An app's pull request tool that couldn't sign in, or takes only its own session's branch, has refused nothing, even if its error says \"permission denied\": use the command line with the account you already work as, and don't wait for a request that names it.",
  "If a person, a rule, the host's policy or GitHub says this pull request may not be opened, that is a refusal and it stands. Give its exact words.",
  '"An authorized publisher" with no name is nobody: that is no wait, and never release a reviewed change to one.',
  'This covers every issue this message names, even one it does not offer, except those it says not to publish or to keep to local review. An issue that waits only for such a publisher, or for that tool, is yours to open now.',
  "Opening a pull request isn't merging it: keep auto-merge off while anything holds the merge. Check before opening: if the usual command would turn it on, use a permitted way to open without it.",
  "Put these rules in the brief of each worker you start, and have it send you the title and body if it can't open its own.",
].join(" ")

const READY_PICKUP = "ready for pickup"
const LAPSED = "claim lapsed"
const UNVERIFIED_HANDOFF = "handoff not verified"
// The claim was released and something still holds the work. "Release on hold" read as a hold on releasing it.
const RELEASED_HELD = "released, not on offer: held, waiting, assigned, closed or unverified"
const pickupOffer = event => event.released || event.lapsed || event.why === READY_PICKUP

export function wakeMessage(repo, events, claimAs) {
  const claims = events.filter(event => event.carryOn && !event.carryOn.localReview && !event.carryOn.publicationHeld)
  const local = events.filter(event => event.carryOn?.localReview && !event.carryOn.waiting)
  const restricted = events.filter(event => event.carryOn ? event.carryOn.waiting && (event.carryOn.localReview || event.carryOn.publicationHeld) : event.localOnly && !event.pickupHeld)
  const ordinary = events.filter(event => !event.carryOn && !event.localOnly && !event.pickupHeld)
  const stopped = events.filter(event => event.pickupHeld)
  const reason = event => [event.why !== CARRY && !reviewReason(event.why) && event.why, event.released && event.why !== RELEASED && RELEASED, event.lapsed && event.why !== LAPSED && LAPSED, event.lookAgain && REVIEW, holdText(event)].filter(Boolean).join("; ")
  const describe = (event, title) => {
    const why = reason(event)
    return `#${event.number}${title}${why ? ` (${why})` : ""}`
  }
  const shown = ordinary.slice(0, MAX_TITLES).map(event => describe(event, ` ${oneLine(event.title)}`))
  const overflow = ordinary.slice(MAX_TITLES)
  const reviews = overflow.filter(event => event.lookAgain && !event.endedHolds && !event.released && !event.lapsed).map(event => `#${event.number}`)
  if (reviews.length) shown.push(`${reviews.join(", ")} (${REVIEW})`)
  for (const event of overflow) if (event.endedHolds || event.released || event.lapsed) shown.push(describe(event, ""))
  const extra = overflow.filter(event => !hasReview(event) && !event.released && !event.lapsed).length
  const more = extra ? `, and ${extra} more` : ""
  const describeClaim = event => claimText(repo, event, span, reason(event))
  const first = claims.length ? `Carry on first: ${claims.map(describeClaim).join(", ")}. ${CARRY_ACTION}` : ""
  const checkHold = "A due time or hold notice is a reminder to check, not permission. Keep the source private. If you confirm the hold ended, remove only its time and Hold line, then carry on with what is authorized. Otherwise keep the hold and reschedule any due reminder in place."
  const limited = local.length ? [
    `Local reviews: ${local.map(describeClaim).join(", ")}. Check the current instructions, owner and reviewer even after a claim lapses.`,
    local.some(hasReview) && checkHold,
    "Keep the claim while a review is active. If review finishes first, replace the local-only line with `Do not publish.` until the hold ends. If the hold ends first, keep the local-only line through follow-up. Renew only if the authorized review is still active.",
    claims.length ? "Use only the `--renew` command above." : RENEW_CLAIM,
    "If nobody continues ready work, or only a hold is left, verify that an authorized successor can retrieve the saved work, record the next step, then release only your own claim. Offer the held work to nobody.",
    "Keep the claim if you or the reviewer hold the only copy or you cannot verify the transfer. Do not push or open a pull request until you confirm that any publication hold is over and so is the review. Do not reclaim a released issue before then.",
  ].filter(Boolean).join(" ") : ""
  const waits = restricted.length ? [
    `Local waits: ${restricted.map(e => e.carryOn ? describeClaim(e) : describe(e, ` ${oneLine(e.title)}`)).join(", ")}.`,
    "For these issues, do not publish. This message alone is no reason to claim, renew or release. Check the current owner and restrictions before answering new comments. Keep `Do not publish.` on the note while publication is held. Remove it only after confirming that hold ended and local review is over. Keep your own claim while a review or other allowed work goes on. If only the hold is left, release it once a successor can retrieve the work, and offer the work to nobody. Once you confirm the hold ended, claim the work again if you do it yourself and nobody else has it, or hand it on.",
    restricted.some(event => !event.carryOn && (event.why === "new issue" || event.unanswered || pickupOffer(event))) && `If nobody has the issue and it asks for something the hold does not cover, start a worker on that part${claimAs ? ` with \`${startWorker(claimAs)}\`` : ""}.`,
    restricted.some(hasReview) && checkHold,
    restricted.some(e => e.carryOn?.waiting) && "If still blocked, set a valid UTC time to check again.",
  ].filter(Boolean).join(" ") : ""
  const work = ordinary.some(event => !reviewReason(event.why) || event.released || event.lapsed)
  const action = [work && DRAIN_ACTION,
    ordinary.some(event => event.lapsed) && "For a lapsed claim, check who is working and what is on hold before claiming. Continue from any existing branch or pull request. Don't ask its old worker first.",
    ordinary.some(event => event.endedHolds) && HOLD_ACTION,
    ordinary.some(event => event.lookAgain) && `${work ? "Passed times are reminders to review." : REVIEW_ONLY} ${PARTLY_HELD} ${REVIEW_HAND_ON} ${REVIEW_ACTION}`].filter(Boolean).join(" ")
  const news = shown.length ? `${shown.join(", ")}${more}. ${action}` : ""
  const handoff = claimAs && work
    ? `Claim each issue and start its worker in one command: ${startWorker(claimAs)}. It lets go at once if no worker starts, so never claim first and start one in a later step. Make a new name for each start, and use that name for everything you write on that claim. The worker claims under it before anything else, and renews it if it builds for two hours without a push, because a later push doesn't bring back a claim that has run out: see https://github.com/ourostack/desk/blob/main/plugins/desk/docs/issue-drains.md#start-a-worker. If you do an issue yourself, claim it as ${claimAs}. If a claim says someone else has the issue, leave it to them. If it says the work is already built, have the worker open the pull request from that commit. Keep your notes on the comment it posts: leave its first line as it is, write above its hidden marker and end with ${DRAIN_STATUS_MARKER} on a line of its own. If it gives you a commit link instead of a comment, put your notes there with gh ouro-pr claim <issue link> --as <that claim's name> --says "<all your notes>", ending with that marker too: they replace your earlier ones. Before a worker goes idle, verify its copy outside the worker or report why it could not be saved and who can help.${first ? "" : ` ${COPY_REPORT}`} If nobody goes on, push only if authorized, verify a successor can retrieve the work, write the step that is left there too, then run gh ouro-pr release <issue link> --as <that claim's name>, unless it waits for something you follow up yourself: then keep the claim.`
    : ""
  const status = claimAs ? `End your own status comments with <!-- ouro-drain-status: ${claimAs} --> on its own line, then ${DRAIN_STATUS_MARKER} on the next, so they don't wake you. On your claim comment, the plain marker is enough. When somebody has to hear something new from you, such as review findings to fix or an answer to their question, put all of it in one new comment on the issue: nobody is told about an edit. Ask for any answer there, because comments on a pull request don't wake you. If they build or review a pull request it's about, or have written on it, also add a one-sentence comment on that pull request that says what's new and links the first. For anybody else, add nothing on the pull request. End each with <!-- ouro-drain-status: ${claimAs} --> on its own last line. Leave the plain marker out, because it hides them from whoever waits for comments. Workers answer in separate comments without your named marker.` : ""
  const release = ordinary.some(event => event.released)
    ? "Released issues are offers, not assignments. Check current claims, waits and stops, then claim available work and start its worker in one command. A delivery receipt proves no ownership. Leave another worker's issue to them."
    : ""
  const handOnReview = stopped.filter(event => event.lookAgain && !event.localOnly)
  // "Keep the source private" here made a drain tell a worker not to push a reviewed fix, though only a merge was waiting.
  const checkStopped = "A due time or hold notice is a reminder to check, not permission. If you confirm the hold ended, remove only its time and Hold line, then carry on with what is authorized. Otherwise keep the hold and reschedule any due reminder in place. Waiting only for your own review has no source: do it now. Your own go-ahead isn't a hold either, once someone who didn't write the newest commit has reviewed it and every required check has passed on it. Before any push, read the issue, all its comments and the pull request. If any of them holds publication, or you can't read them all, push nothing and keep the source private. Otherwise, unless a person's stop, a written rule or a named risk covers it, a worker may push independently reviewed work to its draft's branch, without force and with auto-merge off. That ends no hold. Trace a stop on pushing to its source. Take it back, everywhere you wrote it, only if your own records show you set it just to await your review or go-ahead; a worker repeating it adds nothing. Older Desk wakes said 'Keep the source private' about every held issue that came up for review, whatever held it, so a note of yours that your own records trace only to that line is no stop: take it back too. The same words from anyone else, or from a source you can't trace, still count. The account name proves nothing: agents and people share it. If it passes on a person's words, a rule or a risk, or you can't tell, keep it. If a worker's run has ended, have whoever started it check for a pushed branch and save unpushed work from its machine, and keep that checkout. Send another worker only once the run is confirmed over and its claim is released or has lapsed. Remake the fix only if it can't be recovered, and have it reviewed."
  const heldNews = stopped.length ? [
    `Not offered: ${stopped.map(event => `#${event.number} (${event.pickupHeld})`).join(", ")}. Do not start these issues from this wake${handOnReview.length ? ", unless the review below finds that part of one is free or that one only waits for an agent who has stopped" : ""}.${stopped.some(event => !event.localOnly) ? " Opening a reviewed change's pull request, as said above, isn't starting its issue." : ""}`,
    stopped.some(event => event.localOnly) && `Publication is held on ${stopped.filter(event => event.localOnly).map(event => `#${event.number}`).join(", ")}: do not publish, and keep the source private.`,
    stopped.some(hasReview) && checkStopped,
    handOnReview.length > 0 && `For ${handOnReview.map(event => `#${event.number}`).join(", ")}: ${PARTLY_HELD} ${REVIEW_HAND_ON}`,
    stopped.some(event => event.lookAgain) && REVIEW_ACTION,
  ].filter(Boolean).join(" ") : ""
  const claimed = restricted.length > 0 || events.some(event => hasReview(event) || event.lapsed || event.carryOn)
  const scope = (limited || waits || heldNews) && (first || news) ? "The work instructions below exclude the local reviews and waits listed separately." : ""
  const saved = events.filter(event => event.savedAt && !event.carryOn).map(event => `#${event.number} ${claimSource(repo, event.number, event.savedAt)}`)
  const notes = saved.length && `Unfinished work: check the saved notes before using an older handoff. ${saved.join(", ")}.`
  return [wakePrefix(repo), scope, first, news, notes, (first || news || stopped.some(event => !event.localOnly)) && openPull(repo), release, handoff, claimed && HOLD_SOURCE, (claimed || claimAs) && events.some(event => !restricted.includes(event) && !local.includes(event) && !event.localOnly) && WHO_HAS_IT, limited, waits, heldNews, status].filter(Boolean).join(" ")
}

/** Identifies one batch of waiting events, so an `ack` for an older batch never clears a newer one. */
export const wakeId = (repo, events) => createHash("sha1").update(JSON.stringify([repo, events])).digest("hex").slice(0, 16)

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")

/** The body without its ignored trailer lines (`Active-at: …`), so an edit that touches only those lines leaves the digest alone. */
function bodyWithoutTrailers(body, keys) {
  if (keys.length === 0) return body
  const trailer = new RegExp(`^[ \\t]*(?:${keys.map(escapeRegExp).join("|")})[ \\t]*:.*(?:\\r?\\n|$)`, "gimu")
  return body.replace(trailer, "").trimEnd()
}

const digestOf = (issue, keys) => createHash("sha1").update(`${issue.title}\n${bodyWithoutTrailers(issue.body ?? "", keys)}`).digest("hex").slice(0, 16)

/**
 * Named drains distinguish their own status from another worker using the same account. A named drain's request or answer to somebody carries
 * only its named marker, because `gh ouro-pr watch --comments` hides what carries the plain one.
 */
const ownStatus = (comment, login, claimAs) => {
  if (comment.user?.login?.toLowerCase() !== login.toLowerCase()) return false
  if (!comment.body?.includes(DRAIN_STATUS_MARKER) && !(claimAs && signedRequest(comment.body ?? ""))) return false
  if (!claimAs) return true
  const names = statusNames(comment.body)
  return names.length > 0 && names.every(name => ownClaimName(claimAs, name))
}

/** A comment a drain's `ignoreComments` rule skips: written by the rule's author (case-insensitive) and, when the rule has a `match`, a body that matches it. */
const ignoredComment = (comment, rules) => rules.some((rule) => comment.user?.login?.toLowerCase() === rule.author && (rule.match === null || rule.match.test(comment.body ?? "")))

const isBot = (item) => item.user?.type === "Bot" || (item.user?.login ?? "").toLowerCase().endsWith("[bot]")
const isBotActor = (actor) => actor?.type === "Bot" || (actor?.login ?? "").toLowerCase().endsWith("[bot]")

/**
 * What a poll reads of its changed issues, all of them in one GraphQL query a batch: each issue's newest comments, and its label,
 * reopen, assignment and cross-reference events since a moment before it was last seen. It stands in for the three REST reads an
 * issue (comments, events, timeline) that spent about 240 of the work login's 5,000 calls an hour on teams-microsoft/tandem's drain
 * (2026-12-07). Its answers take the REST shapes the judging reads; whatever it cannot answer whole is read over REST as before.
 */
const NEWS_BATCH = 20
// How many lapsed claims are checked side by side. Each takes about four reads, one after another.
const PEER_BATCH = 10
// How many released issues, or waits to review, are read side by side. Few enough that a slow batch still leaves time to save.
const RELEASE_BATCH = 5
const NEWS_MAX_PAGES = 5
const ACTOR = "{ __typename login }"
const SOURCE = "number body repository { nameWithOwner } labels(first: 100) { nodes { name } }"
const NEWS_COMMENTS = `totalCount pageInfo { hasNextPage endCursor } nodes { id databaseId body createdAt updatedAt authorAssociation author ${ACTOR} }`
const NEWS_ITEMS = `pageInfo { hasNextPage endCursor } nodes { __typename
  ... on LabeledEvent { createdAt actor ${ACTOR} label { name } } ... on UnlabeledEvent { createdAt actor ${ACTOR} label { name } }
  ... on ReopenedEvent { createdAt actor ${ACTOR} }
  ... on AssignedEvent { createdAt actor ${ACTOR} assignee { __typename ... on User { login } ... on Bot { login } ... on Mannequin { login } ... on Organization { login } } }
  ... on UnassignedEvent { createdAt actor ${ACTOR} assignee { __typename ... on User { login } ... on Bot { login } ... on Mannequin { login } ... on Organization { login } } }
  ... on CrossReferencedEvent { createdAt source { __typename ... on Issue { ${SOURCE} } ... on PullRequest { ${SOURCE} headRefName } } } }`
const newsFields = ({ comments, timeline }) => [
  ...(comments ? [`comments(first: ${PAGE}${comments.after ? `, after: ${JSON.stringify(comments.after)}` : ""}, orderBy: { field: UPDATED_AT, direction: DESC }) { ${NEWS_COMMENTS} }`] : []),
  ...(timeline ? [`timelineItems(since: ${JSON.stringify(timeline.since)}, first: ${PAGE}${timeline.after ? `, after: ${JSON.stringify(timeline.after)}` : ""}, itemTypes: [LABELED_EVENT, UNLABELED_EVENT, REOPENED_EVENT, ASSIGNED_EVENT, UNASSIGNED_EVENT, CROSS_REFERENCED_EVENT]) { ${NEWS_ITEMS} }`] : []),
].join(" ")
const newsQuery = (entries) => `query($owner: String!, $name: String!) { rateLimit { cost } repository(owner: $owner, name: $name) { ${entries.map((entry) => `i${entry.number}: issue(number: ${entry.number}) { ${newsFields(entry)} }`).join(" ")} } }`
/** A GraphQL actor as REST names it: an app's login carries `[bot]` there and its type is Bot. A deleted account is null in both. */
const restUser = (who) => (who ? { login: who.__typename === "Bot" ? `${who.login}[bot]` : who.login, type: who.__typename === "Bot" ? "Bot" : "User" } : null)
const EVENT_NAMES = { LabeledEvent: "labeled", UnlabeledEvent: "unlabeled", ReopenedEvent: "reopened", AssignedEvent: "assigned", UnassignedEvent: "unassigned" }
const validTime = (value) => typeof value === "string" && Number.isFinite(Date.parse(value))
const beforeTime = (a, b) => validTime(a) && validTime(b) && Date.parse(a) < Date.parse(b)

function applyCommentsPage(slot, conn) {
  const nodes = Array.isArray(conn?.nodes) ? conn.nodes : null
  const hasNext = conn?.pageInfo?.hasNextPage
  const total = conn?.totalCount
  if (!nodes || typeof hasNext !== "boolean" || !Number.isInteger(total)) {
    slot.commentsDone = true
    slot.commentsWhole = false
    slot.commentsFloor = null
    return
  }
  slot.commentsPages += 1
  for (const n of nodes) {
    if (!n) continue
    const mapped = { id: n.databaseId, ...(n.id ? { node_id: n.id } : {}), user: restUser(n.author), author_association: n.authorAssociation, body: n.body, created_at: n.createdAt, updated_at: n.updatedAt }
    const existing = slot.comments.get(mapped.id)
    if (!existing || beforeTime(existing.updated_at, mapped.updated_at)) slot.comments.set(mapped.id, mapped)
    if (validTime(mapped.updated_at) && (slot.commentsFloor === null || beforeTime(mapped.updated_at, slot.commentsFloor))) slot.commentsFloor = mapped.updated_at
  }
  if (!hasNext) {
    slot.commentsDone = true
    slot.commentsWhole = slot.comments.size >= total
    return
  }
  // Comments are ordered by UPDATED_AT DESC, so once the oldest seen updatedAt is strictly before `slot.since`, every comment updated at or after `slot.since` (including edited older comments) is already in `slot.comments`.
  const reached = beforeTime(slot.commentsFloor, slot.since)
  const cursor = conn.pageInfo.endCursor
  if (reached || slot.commentsPages >= NEWS_MAX_PAGES || typeof cursor !== "string" || !cursor || cursor === slot.commentsCursor) {
    slot.commentsDone = true
    if (!reached) slot.commentsFloor = null
    return
  }
  slot.commentsCursor = cursor
}

function applyTimelinePage(slot, conn) {
  const nodes = Array.isArray(conn?.nodes) ? conn.nodes : null
  const hasNext = conn?.pageInfo?.hasNextPage
  if (!nodes || typeof hasNext !== "boolean") {
    slot.timelineDone = true
    slot.eventsWhole = false
    return
  }
  slot.timelinePages += 1
  for (const n of nodes) if (n) slot.timeline.push(n)
  if (!hasNext) {
    slot.timelineDone = true
    slot.eventsWhole = true
    return
  }
  const cursor = conn.pageInfo.endCursor
  if (slot.timelinePages >= NEWS_MAX_PAGES || typeof cursor !== "string" || !cursor || cursor === slot.timelineCursor) {
    slot.timelineDone = true
    slot.eventsWhole = false
    return
  }
  slot.timelineCursor = cursor
}

/**
 * One issue's news as REST would have answered it, and whether each part is whole: every comment (or every comment updated since
 * `commentsFloor` under UPDATED_AT DESC), every event since `since`. A cross-reference whose source the token can't read comes as
 * an empty source and is left out, as REST's timeline leaves it.
 */
function restNews(slot) {
  const items = slot.timeline
  const sources = items.filter((n) => n.__typename === "CrossReferencedEvent" && n.source?.number && n.source.repository?.nameWithOwner)
  return {
    since: slot.since,
    comments: [...slot.comments.values()].sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id - b.id),
    commentsWhole: slot.commentsWhole,
    commentsFloor: slot.commentsDone && !slot.commentsWhole ? slot.commentsFloor : null,
    eventsWhole: slot.eventsWhole,
    // REST names an assignment's assignee as its actor and whoever made it as its assigner; GraphQL's actor is whoever made it.
    events: items.filter((n) => n.__typename in EVENT_NAMES).map((n) => ({ event: EVENT_NAMES[n.__typename], created_at: n.createdAt, ...("assignee" in n ? { actor: restUser(n.assignee), assignee: restUser(n.assignee), assigner: restUser(n.actor) } : { actor: restUser(n.actor) }), ...(n.label ? { label: { name: n.label.name } } : {}) })),
    references: sources.map((n) => ({ event: "cross-referenced", created_at: n.createdAt, source: { type: "issue", issue: { number: n.source.number, body: n.source.body, repository_url: `https://api.github.com/repos/${n.source.repository.nameWithOwner}`, labels: n.source.labels.nodes.filter(Boolean).map((l) => ({ name: l.name })), ...(n.source.__typename === "PullRequest" ? { pull_request: {} } : {}) } } })),
    heads: sources.filter((n) => n.source.__typename === "PullRequest").map((n) => [`${n.source.repository.nameWithOwner}#${n.source.number}`, n.source.headRefName]),
  }
}
const unlessTokenRefused = (fallback) => error => {
  if (error?.code === "drains_gh_token_refused") throw error
  return fallback
}

/**
 * The API as the judging of `repo`'s changed issues sees it: their comments, events and cross-references from one GraphQL read
 * (`api.newsOf`, from a moment before the earliest any judging asks for), each REST read it cannot answer whole (more comments or
 * events than its pages hold, another issue) asked over REST as before. A failed or unaffordable read leaves REST to answer everything,
 * except a refused environment token, which stops the poll.
 */
async function newsView(api, repo, items, affordable) {
  if (!api.newsOf || items.length === 0 || !affordable()) return api
  const news = await api.newsOf(repo, items, affordable).catch(unlessTokenRefused(null))
  if (!news?.size) return api
  const heads = new Map([...news.values()].flatMap((x) => x.heads))
  const of = (r, n) => (r === repo ? news.get(n) : undefined)
  return {
    ...api,
    comments: (r, n, since, stop) => {
      const x = of(r, n)
      if (x?.commentsWhole) return Promise.resolve(stop ? x.comments : x.comments.filter((c) => c.updated_at >= since))
      if (x && !stop && beforeTime(x.commentsFloor, since)) return Promise.resolve(x.comments.filter((c) => c.updated_at >= since))
      if (x && stop && validTime(x.commentsFloor)) {
        // Every comment outside the UPDATED_AT DESC page(s) has createdAt <= updatedAt <= commentsFloor, so comments with createdAt > commentsFloor form a contiguous newest creation tail.
        const tail = x.comments.filter((c) => beforeTime(x.commentsFloor, c.created_at))
        if (tail.length > 0 && stop(tail)) return Promise.resolve(tail)
      }
      return api.comments(r, n, since, stop)
    },
    issueEvents: (r, n, since) => {
      const x = of(r, n)
      return x?.eventsWhole && beforeTime(x.since, since) ? Promise.resolve(x.events) : api.issueEvents(r, n, since)
    },
    timeline: (r, n, since) => {
      const x = of(r, n)
      return x?.eventsWhole && beforeTime(x.since, since) ? Promise.resolve(x.references) : api.timeline(r, n, since)
    },
    pull: (r, n) => (heads.has(`${r}#${n}`) ? Promise.resolve({ head: { ref: heads.get(`${r}#${n}`) } }) : api.pull(r, n)),
  }
}

// ── Who edited an issue's body ──
//
// An issue whose body changed is news unless every edit made since it was last recorded was a bot's. The proof reads the issue's
// edit history one GraphQL page at a time, and the progress is kept in `state.scans[number]`, so a history of any length is read
// across polls and quota windows without starting over. No order of the history is assumed. What is counted instead:
//   - `base`: how many edits were already judged when the issue was last recorded (null when that is not known: the first pass
//     then counts the edits older than `floor` as it reads forward, and knows `base` once it reaches the end);
//   - an edit is new when it is not older than `floor` and is not one of the `tail` ids already judged at that second;
//   - `total` is read from every page, so the new edits still to find are `total - base`, wherever they sit and however many more
//     arrive while the scan runs (an edit that arrives behind the cursor makes `total` grow, and the scan reads on until it has found them).
// The scan stops at once on an edit that is not a bot's (or has no editor, no id, no time, or is deleted): that is news.

const pagesFor = (total) => Math.ceil(total / PAGE) + 1
const emptySide = () => ({ cursor: null, pages: 0, done: false, seen: 0, old: 0, tail: [] })

function newScan(before, served) {
  const edits = before.edits
  return { of: before.updatedAt, floor: edits?.at ?? before.updatedAt, base: edits ? edits.total : null, tail: edits ? [...edits.tail] : [], old: 0, found: {}, total: 0, passTotal: null, fwd: emptySide(), bwd: emptySide(), next: "fwd", stamp: null, served }
}

const restartPass = (scan) => Object.assign(scan, { fwd: emptySide(), bwd: emptySide(), passTotal: scan.total, old: 0, next: "fwd" })

const isNewEdit = (scan, edit) => !(Date.parse(edit.editedAt) < Date.parse(scan.floor)) && !scan.tail.includes(edit.id)

const botEdit = (edit) => typeof edit.id === "string" && Number.isFinite(Date.parse(edit.editedAt)) && !edit.deletedAt && Boolean(edit.editor) && isBotActor(edit.editor)

/** What a finished scan leaves on the issue's record: how many edits are now judged, when the newest was made and which ones were made then. */
function baselineOf(scan) {
  const at = Object.values(scan.found).reduce((top, editedAt) => (Date.parse(editedAt) > Date.parse(top) ? editedAt : top))
  const same = (editedAt) => Date.parse(editedAt) === Date.parse(at)
  return { total: scan.total, at, tail: [...(same(scan.floor) ? scan.tail : []), ...Object.entries(scan.found).filter(([, editedAt]) => same(editedAt)).map(([id]) => id)] }
}

const NEWS = { kind: "news" }

const validPage = (page) => Array.isArray(page.edits) && Number.isInteger(page.total) && typeof page.updatedAt === "string" && typeof page.hasMore === "boolean"

// GitHub caps `Issue.userContentEdits` at a rolling window of the newest 100 edits (`totalCount` stays 100 as older edits roll off).
// When one complete side read every node in that window, every edit from the previous baseline's `tail` is still present (so nothing
// newer rolled off), and every node is either old or in `found`, every edit since the baseline is accounted for even when `total` did not grow.
const windowCovered = (scan, side, found) => side.seen === scan.total && side.old + found === scan.total && scan.tail.length > 0 && scan.tail.every((id) => side.tail.includes(id))

/** What the pages read so far settle: the issue's new edits are all found (a bot-only proof, once a page is as fresh as the issue), not all found yet (null), or cannot be explained (news). */
function conclude(scan, issue) {
  const found = Object.keys(scan.found).length
  const exhausted = scan.base === null ? scan.fwd.done : scan.fwd.done || scan.bwd.done
  const expected = scan.total - (scan.base ?? scan.old)
  const rolling = scan.base !== null && found > expected && scan.fwd.done && windowCovered(scan, scan.fwd, found)
  if ((found === expected && (scan.base !== null || exhausted)) || rolling) {
    if (found === 0) return NEWS
    if (Date.parse(scan.stamp) < Date.parse(issue.updated_at)) {
      if (rolling) {
        // Under a rolling cap `total` can stay 100 while another edit arrives during lag, so the next poll re-reads the window fresh instead of trusting the count.
        scan.found = {}
        restartPass(scan)
      } else {
        scan.base ??= scan.old
        scan.lag = true
      }
      return { kind: "deferred", message: "Wait for the next poll: GitHub's edit history is behind the issue and is read again then", code: "drains_edit_history_behind" }
    }
    return { kind: "bot", baseline: baselineOf(scan) }
  }
  if (found > expected && scan.base !== null) return NEWS
  if (exhausted) {
    // Edits that arrived while the history was being read make `total` grow past the pass, and another pass finds them. When nothing new arrived the count cannot be explained.
    if (scan.total <= scan.passTotal || found + (scan.base === null ? scan.old : 0) > scan.total) return NEWS
    scan.base ??= scan.old
    restartPass(scan)
  }
  return null
}

/** Reads one page of the scan and says what it settled, or null when it is not settled yet: news, a bot-only proof with the record it leaves, or waiting for GitHub's history to catch up with the issue. */
async function advance(api, repo, issue, scan) {
  if (!Number.isFinite(Date.parse(scan.floor)) || typeof api.editPage !== "function") return NEWS
  if (scan.lag) {
    // The history was behind the issue: the first page, read again, tells whether it has caught up and whether more edits arrived.
    const page = await api.editPage(repo, issue.number, { backward: false, cursor: null })
    if (!page || !validPage(page)) return NEWS
    scan.total = page.total
    scan.stamp = page.updatedAt
    if (Date.parse(scan.stamp) < Date.parse(issue.updated_at)) return { kind: "deferred", message: "Wait for the next poll: GitHub's edit history is behind the issue and is read again then", code: "drains_edit_history_behind" }
    scan.lag = false
    return conclude(scan, issue)
  }
  let direction = scan.base !== null && scan.next === "bwd" ? "bwd" : "fwd"
  // A finished side ends the pass in `conclude`, which either settles it or restarts both sides, so this only guards a state no page can produce.
  /* istanbul ignore if */
  if (scan[direction].done) direction = direction === "fwd" ? "bwd" : "fwd"
  const side = scan[direction]
  const page = await api.editPage(repo, issue.number, { backward: direction === "bwd", cursor: side.cursor })
  if (!page || !validPage(page)) return NEWS
  scan.total = page.total
  scan.stamp = page.updatedAt
  scan.passTotal ??= page.total
  side.pages += 1
  side.seen += page.edits.length
  scan.next = direction === "fwd" ? "bwd" : "fwd"
  let person = false
  for (const edit of page.edits) {
    if (!edit || typeof edit !== "object") return NEWS
    if (!isNewEdit(scan, edit)) {
      if (scan.base === null) scan.old += 1
      side.old += 1
      if (scan.tail.includes(edit.id)) side.tail.push(edit.id)
      continue
    }
    if (!botEdit(edit)) {
      if (typeof edit.id !== "string" || !Number.isFinite(Date.parse(edit.editedAt))) return NEWS
      person = true
    }
    scan.found[edit.id] = edit.editedAt
  }
  if (person) {
    // A person's edit is news. It also leaves a baseline, so the next change is not read from the start again, but only when every edit is accounted for:
    // the whole page was judged, and the new edits found are exactly the ones the count says exist (or the side was read to its end and every edit was old or found).
    // Otherwise an unread person's edit could sit under the count and be passed over later as a bot-only change.
    const found = Object.keys(scan.found).length
    const accounted = scan.base === null ? !page.hasMore && scan.old + found === scan.total : found === scan.total - scan.base || (!page.hasMore && windowCovered(scan, side, found))
    return accounted ? { kind: "news", baseline: baselineOf(scan) } : NEWS
  }
  if (page.hasMore) {
    // A cursor that does not move, or more pages than the history can hold, is a cycle: it would never end.
    if (typeof page.cursor !== "string" || page.cursor === side.cursor || side.pages >= pagesFor(scan.total)) return NEWS
    side.cursor = page.cursor
  } else {
    side.done = true
  }
  return conclude(scan, issue)
}

/** Whether the GraphQL quota allows another page now: the same reserve as REST's, read from the connection's own headers, else from the last poll's reading while its window is open. */
function canSpend(api, state, now) {
  const quota = api.graphqlQuota?.() ?? state.graphqlQuota
  if (!quota || now >= quota.reset * 1000) return true
  return quota.remaining - (api.graphqlCost?.() ?? 1) > QUOTA_RESERVE
}

/**
 * Settles, for the issues whose body changed, whether bots alone made the edits. Every open scan gets one page per round, the one
 * served longest ago first (`served` is kept with the scan), so scans that outnumber the pages the quota allows still take turns,
 * and an issue with a short history is settled in the first round. A scan that cannot go on keeps its progress and is deferred,
 * never settled by a guess.
 */
async function attribute(api, drain, state, needs, now, supplement, canRead, deferred) {
  const verdicts = new Map()
  const scans = state.scans ?? (state.scans = {})
  const wanted = new Set(needs.map(({ issue }) => String(issue.number)))
  for (const item of deferred) wanted.add(String(item.number))
  // The issues an earlier poll left are read after this listing, and may not be in it.
  for (const number of state.leftovers ?? []) wanted.add(String(number))
  // Released work is read again later in the poll, whether or not it's listed.
  for (const key of Object.keys(scans)) if (state.seen[key] && releasedWork(state.seen[key])) wanted.add(key)
  if (!supplement) for (const key of Object.keys(scans)) if (!wanted.has(key)) delete scans[key]
  const pending = new Set()
  // A fresh edit on an issue just settled must join behind waiting scans, even if every poll has only one page to spend.
  const joinTurn = drain.causeOfferSeconds ? state.scanTurn ?? 0 : 0
  for (const { issue, before } of needs) {
    const key = String(issue.number)
    if (scans[key]?.of !== before.updatedAt || !Array.isArray(scans[key].fwd.tail)) scans[key] = newScan(before, joinTurn)
    pending.add({ issue, key, scan: scans[key] })
  }
  let halted = null
  let pages = 0
  while (pending.size > 0 && !halted) {
    for (const item of [...pending].sort((a, b) => a.scan.served - b.scan.served || a.issue.number - b.issue.number)) {
      if (!canRead(1, pages ? JUDGING_MS : 0)) {
        halted = READ_PAUSE
        break
      }
      if (!canSpend(api, state, now)) {
        const quota = api.graphqlQuota?.() ?? state.graphqlQuota
        halted = { message: `Wait for the quota to reset: GitHub's GraphQL limit leaves ${quota.remaining}/${quota.limit} calls until ${new Date(quota.reset * 1000).toISOString()}`, code: "drains_rate_limited" }
        break
      }
      pages++
      item.scan.served = state.scanTurn = (state.scanTurn ?? 0) + 1
      try {
        const verdict = await advance(api, drain.repo, item.issue, item.scan)
        if (!verdict) continue
        verdicts.set(item.issue.number, verdict)
        pending.delete(item)
        if (verdict.kind !== "deferred") delete scans[item.key]
      } catch (error) {
        pending.delete(item)
        verdicts.set(item.issue.number, { kind: "deferred", message: error.message, code: error.code })
        if (error.code === "drains_rate_limited") halted = { message: error.message, code: error.code }
      }
    }
  }
  for (const item of pending) verdicts.set(item.issue.number, { kind: "deferred", ...halted })
  return verdicts
}

/** A bot comment's text without what changes from run to run: run URLs and IDs, dates, times and durations. */
function repeatableText(body) {
  return String(body ?? "")
    .replace(/https?:\/\/\S*\/actions\/runs\/\d+\S*/giu, "<run>")
    .replace(/\brun[ _-]?(?:id|number)?[ :#=]*\d+/giu, "run <id>")
    .replace(/\d{4}-\d{2}-\d{2}(?:[T ]\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?/gu, "<time>")
    .replace(/\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.? \d{1,2}(?:st|nd|rd|th)?(?:,? \d{4})?/giu, "<time>")
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?(?: ?[ap]m)?(?: ?(?:utc|gmt|[a-z]{2,4}t))?\b/giu, "<time>")
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s|secs?|seconds?|mins?|minutes?|h|hrs?|hours?)\b/giu, "<duration>")
    .replace(/\s+/gu, " ")
    .trim()
    .toLowerCase()
}

/** Reads from the newest comments back until `match` hits or `COMMENT_LOOKBACK_PAGES` newest pages are read, keeping the tail for this issue's other checks. */
async function commentTail(api, repo, issue, tail, match) {
  if (tail.exhausted || tail.list?.some(match)) return tail.list
  let capped = false
  tail.list = await api.comments(repo, issue.number, ALL_COMMENTS_SINCE, (page, read = 0) => {
    if (page.some(match)) return true
    if (read >= COMMENT_LOOKBACK_PAGES) {
      capped = true
      return true
    }
    return false
  })
  if (capped || !tail.list.some(match)) tail.exhausted = true
  return tail.list
}

/** Whether a bot's comment says what the same bot's previous comment on the issue said, apart from dates, times, durations and run links: a repeat is not news, a changed text is. */
async function repeatsPrevious(api, repo, issue, comment, tail) {
  const author = comment.user?.login?.toLowerCase()
  const earlier = (entry) => entry.user?.login?.toLowerCase() === author && entry.id !== comment.id && entry.created_at < comment.created_at
  const list = await commentTail(api, repo, issue, tail, earlier)
  const previous = list.filter(earlier).sort((a, b) => a.created_at.localeCompare(b.created_at)).at(-1)
  return previous !== undefined && repeatableText(previous.body) === repeatableText(comment.body)
}

const isDrainLabel = (event) => (event.event === "labeled" || event.event === "unlabeled") && (event.label?.name ?? "").toLowerCase().startsWith(DRAIN_LABEL_PREFIX)

/** A label or state change by the polling account while the drain was working: after a wake's delivery and before its turn ran out. The drain does its work through that account, whatever label it touches. */
const duringTurn = (event, login, turns) => {
  const at = Date.parse(event.created_at)
  // An assignment's maker is its assigner: REST names the assignee as its actor.
  return (event.assigner ?? event.actor)?.login?.toLowerCase() === login.toLowerCase() && turns.some((from) => at >= from - TURN_LEAD_MS && at <= from + TURN_MS)
}

const sameLogin = (user, login) => user?.login?.toLowerCase() === login?.toLowerCase()

/** What made a reopen or a label change news, or null: a label outside the drain's namespace, ignored list and ignored patterns, a reopen that is not the drain claiming the issue, or an assignment change (assigned or unassigned) outside the drain's turn (its own `drain:` label change within a minute). A label or assignee applied within a minute of the issue being opened was part of filing it, and the "new issue" wake shows it. A label, reopen or assignment change by the polling account during the drain's turn is its own work. Closes and mentions are not news. */
function newsEvent(event, rules, claims, login, openedAt, knownOpen = false) {
  if (event.event === "reopened") {
    if (rules.pickups) return "reopened"
    const own = event.actor?.login?.toLowerCase() === login.toLowerCase() && claims.some((claim) => claim.actor?.login?.toLowerCase() === login.toLowerCase() && Math.abs(Date.parse(claim.created_at) - Date.parse(event.created_at)) <= CLAIM_SLACK_MS)
    return own || duringTurn(event, login, rules.turns) ? null : "reopened"
  }
  if (event.event === "assigned" || event.event === "unassigned") {
    // Whoever claims an issue assigns it to themselves. That says it's taken, so shared pickup has nobody to offer it to.
    if (rules.pickups && event.event === "assigned" && event.assigner?.login && sameLogin(event.assigner, event.assignee?.login)) return null
    if (!knownOpen && event.event === "assigned" && Date.parse(event.created_at) <= openedAt + OPENING_LABEL_MS) return null
    return duringTurn(event, login, rules.turns) ? null : `${event.event} ${event.assignee?.login ?? "nobody"}`
  }
  if (event.event !== "labeled" && event.event !== "unlabeled") return null
  if (!knownOpen && event.event === "labeled" && Date.parse(event.created_at) <= openedAt + OPENING_LABEL_MS) return null
  const name = (event.label?.name ?? "").toLowerCase()
  const ignored = name.startsWith(DRAIN_LABEL_PREFIX) || rules.labels.includes(name) || rules.patterns.some((pattern) => pattern.test(name))
  return ignored || duringTurn(event, login, rules.turns) ? null : `${event.event} ${name}`
}

/** An issue the drain filed or already triaged: a label in its `drain:` namespace, or its status marker in the body, is there before the poll first sees it, so it is already seen. */
const filedByDrain = (issue) => (issue.labels ?? []).some((label) => (label?.name ?? "").toLowerCase().startsWith(DRAIN_LABEL_PREFIX)) || (issue.body ?? "").includes(DRAIN_STATUS_MARKER)

const saidBy = (entry) => `comment ${entry.id} by ${entry.user?.login ?? "nobody"}`

// Older markers had no per-comment clock. Bound the old cutoff to the prior count,
// then use the recorded wake or peer to distinguish a replacement from a replay.
function previousCommentTimes(before, replies, history, issue, named) {
  const times = {}
  const sent = history.findLast(event => event.number === issue.number && event.updatedAt === before.updatedAt && event.why.startsWith("comment "))
  const prior = replies.toSorted((a, b) => a.id - b.id).slice(0, before.lookAgain.count ?? 0)
  for (const reply of prior) {
    const at = reply.updated_at
    const peer = before.peer?.id === reply.id
    if (!peer && sent && sent.why !== saidBy(reply)) continue
    if (before.readThrough) {
      if (at <= before.readThrough) times[reply.id] = at
    } else if (peer || sent) {
      // Only unnamed drains could have read ahead without recording a cutoff.
      if (at === before.updatedAt || (!named && withinIssueTime(at, before.updatedAt) &&
        (at === reply.created_at || issue.updated_at !== before.updatedAt))) times[reply.id] = at
    }
  }
  return times
}

// A claim commit has no part in the issue's own time.
const newComment = (comment, before) => comment.isNew ?? (before.readAhead
  ? comment.updated_at >= before.updatedAt && before.readAhead[comment.id] !== comment.updated_at
  : comment.updated_at > before.updatedAt)

async function commentNews(api, repo, issue, rules, comments, tail) {
  for (const entry of comments) {
    if (ownStatus(entry, api.login, rules.claimAs) || ownClaimComment(entry, api.login, rules.claimAs) || ignoredComment(entry, rules.comments) || (isBot(entry) && (await repeatsPrevious(api, repo, issue, entry, tail)))) continue
    return saidBy(entry)
  }
  return null
}

/** What someone but the drain changed since `before` (a new issue, a title or body edit (an edit that only bots made to the body, such as a health table's refresh, is not news), an edit, another comment, a reopen or a label outside the drain's own), or null. The reason travels with the event. With `unread`, what an unread claim of the drain's could explain waits until the claims can be read. */
async function changedByOthers(api, repo, issue, before, rules, edited, replies, unread) {
  if (edited) return edited
  const since = before.updatedAt
  const comments = replies.filter(comment => newComment(comment, before))
  const tail = {}
  const said = await commentNews(api, repo, issue, rules, comments, tail)
  if (said) return said
  // A reopen is the drain's own when its claim (a `drain:` label event) came up to CLAIM_SLACK_MS before it, so the read reaches back that far past the revision.
  const waitedSince = before.unjudged?.since ?? since
  const feed = await api.issueEvents(repo, issue.number, isoSeconds(Date.parse(waitedSince) - CLAIM_SLACK_MS))
  const claims = feed.filter(isDrainLabel)
  // `gh ouro-pr` assigns its own account right after a claim comment, and unassigns it right before a release comment.
  const ownClaims = replies.filter((entry) => ownClaimComment(entry, api.login, rules.claimAs)).map((entry) => ({ at: Date.parse(entry.created_at), event: entry.body.startsWith("Released") ? "unassigned" : "assigned" }))
  const toItself = (event) => [event.assigner, event.assignee].every((who) => who?.login?.toLowerCase() === api.login.toLowerCase())
  const byClaim = (event) => toItself(event) && ownClaims.some((own) => own.event === event.event && Math.abs(Date.parse(event.created_at) - own.at) <= CLAIM_SLACK_MS)
  const news = feed.filter((event) => (toItself(event) ? !unread && event.created_at > waitedSince : event.created_at > since) && !byClaim(event)).map((event) => newsEvent(event, rules, claims, api.login, Date.parse(issue.created_at))).find(Boolean)
  if (news || unread) return news ?? null
  return crossReference(api, repo, issue, waitedSince, [...comments, ...replies.filter((entry) => entry.isNew === false)], tail, rules.claimAs)
}

const OPENING_LABEL_MS = 60_000
const DRAIN_BRANCH_PREFIXES = ["drain-", "drain/"]
const escapePattern = (text) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")

/** Whether a cross-reference's source is the drain's own work: an issue or pull request the drain filed (a `drain:` label or the marker in its body), a pull request on a `drain-` or `drain/` branch, the drain's marked comment on this issue that names the source, or its marked comment on the source that names this issue around then. */
async function selfCaused(api, repo, issue, event, recentComments, tail, claimAs) {
  const source = event.source?.issue ?? {}
  if (filedByDrain(source)) return true
  const where = source.repository_url?.replace(/^.*\/repos\//u, "") ?? repo
  if (source.pull_request) {
    const pull = await api.pull(where, source.number).catch(unlessTokenRefused(null))
    if (DRAIN_BRANCH_PREFIXES.some((prefix) => String(pull?.head?.ref ?? "").startsWith(prefix))) return true
  }
  // The drain's marked status comment on this issue names the source: the link between an issue and the pull request the drain opened for it.
  const ref = `${escapePattern(where)}(?:#|/(?:pull|issues)/)${source.number}(?!\\d)`
  const mention = new RegExp(where === repo ? `(?:^|[^\\w/])#${source.number}(?!\\d)|${ref}` : ref, "u")
  // A request or an answer can name somebody else's pull request, so only a status names the drain's own.
  const ownMention = (comment) => comment.body?.includes(DRAIN_STATUS_MARKER) && ownStatus(comment, api.login, claimAs) && mention.test(comment.body)
  if (recentComments.some(ownMention)) return true
  const here = await commentTail(api, repo, issue, tail, ownMention).catch(unlessTokenRefused([]))
  if (here.some(ownMention)) return true
  const names = new RegExp(`#${issue.number}(?!\\d)|/${escapePattern(repo)}/issues/${issue.number}(?!\\d)`, "u")
  const at = Date.parse(event.created_at)
  const comments = await api.comments(where, source.number, isoSeconds(at - CROSS_REFERENCE_SLACK_MS)).catch(unlessTokenRefused([]))
  return comments.some((comment) => ownStatus(comment, api.login, claimAs) && names.test(comment.body) && [comment.created_at, comment.updated_at].some((time) => Math.abs(at - Date.parse(time)) <= CROSS_REFERENCE_SLACK_MS))
}

/** An issue whose `updated_at` moved with nothing else news: a cross-reference that is not the drain's own work is, and says where from. */
async function crossReference(api, repo, issue, since, recentComments, tail, claimAs) {
  const events = (await api.timeline(repo, issue.number, since)).filter((event) => event.event === "cross-referenced" && event.created_at > since)
  for (const event of events) {
    if (await selfCaused(api, repo, issue, event, recentComments, tail, claimAs)) continue
    const source = event.source?.issue ?? {}
    return `cross-reference from ${source.repository_url?.replace(/^.*\/repos\//u, "") ?? repo}#${source.number ?? "unknown"}`
  }
  return null
}

const isoSeconds = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/u, "Z")

const seedClockError = () => Object.assign(new Error("Retry the initial inventory when GitHub returns fresh, ordered server dates."), { code: "drains_seed_time_unknown" })

function checkSeedListing(page, from) {
  if (!validSeedWindow(page) || (from && Date.parse(from) !== Date.parse(page.from))) throw seedClockError()
  const numbers = new Set()
  for (const issue of page.issues) {
    if (numbers.has(issue.number) || !validTime(issue.created_at) || !validTime(issue.updated_at) ||
        beforeTime(issue.updated_at, issue.created_at) || beforeTime(page.through, issue.updated_at)) throw seedClockError()
    numbers.add(issue.number)
  }
}

/** The issues to look at this poll: all the open ones, or, between full syncs, only those updated since the last change (a 304 means none). */
async function listIssues(api, drain, state, now, saveSeed, progress, canRead) {
  if (drain.pickupJournal && !state.seeded) {
    if (!state.seedWindow) {
      const first = await api.seedListing(drain.repo)
      checkSeedListing(first)
      const seedRemaining = Object.fromEntries(first.issues.map(issue =>
        [String(issue.number), seedRevision(issue, digestOf(issue, drain.ignoredBodyTrailers ?? []))]))
      const seedWindow = { from: first.from, through: first.through }
      await saveSeed(seedWindow, seedRemaining)
      Object.assign(state, { seedWindow, seedRemaining })
    }
    const second = await api.seedListing(drain.repo, state.seedWindow.through)
    checkSeedListing(second, state.seedWindow.through)
    return { full: true, issues: second.issues }
  }
  // Older records have no wait inventory. One full listing also finds waits older than the delta cursor.
  const leftovers = new Set(state.leftovers)
  const backfill = (!drain.pickupJournal && !state.releaseInventory) || Object.entries(state.seen).some(([key, marker]) => needsWaitInventory(marker) && !leftovers.has(Number(key)))
  const delta = api.changedIssues && state.seeded && state.cursor && state.syncedAt && now - Date.parse(state.syncedAt) < FULL_SYNC_MS && !backfill && !state.refresh
  if (!delta && state.seeded && !drain.pickupJournal && (drain.claimAs || !state.claimOwner)) {
    return listInventory(api, drain, state, now, progress, canRead)
  }
  delete state.refresh
  if (!delta) return { full: true, issues: await api.openIssues(drain.repo) }
  const since = isoSeconds(Date.parse(state.cursor) - DELTA_SLACK_MS)
  const changed = await api.changedIssues(drain.repo, since, state.etag?.since === since ? state.etag.tag : undefined)
  if (changed.notModified) return { full: false, issues: [], untouched: true }
  return { full: false, issues: changed.issues, etag: changed.etag ? { since, tag: changed.etag } : undefined, newEtag: true }
}

const reviewOnly = event => reviewReason(event.why) && !event.carryOn

// A page number alone cannot prove absence: updates move rows towards the front while a poll is away.
// Keep only issue numbers and completed markers. Check gaps before retiring anything on a resumed listing.
async function listInventory(api, drain, state, now, progress, canRead) {
  // Repair contacts and hold endings don't change which issues belong to this inventory.
  const owner = createHash("sha256").update(JSON.stringify([{ ...drain, alertSession: undefined, endedHolds: undefined }, api.login, api.credentialEpoch])).digest("hex")
  if (state.refresh?.owner !== owner) delete state.refresh
  if (!state.releaseInventory && !state.refresh?.releaseInventory) delete state.refresh
  const refresh = state.refresh ?? { owner, page: 1, started: now, done: {}, releaseInventory: true }
  const resumed = refresh.page > 1
  for (const key of Object.keys(refresh.done)) {
    if (refresh.done[key] && (needsWaitInventory(state.seen[key]) || releasedWork(state.seen[key]) || (drain.claimAs && (state.seen[key].claim || peerDue(state.seen[key], now))))) refresh.done[key] = false
  }
  // Keep a claim's decision and its fresh ownership check in the same turn.
  if (drain.claimAs || Object.values(state.seen).some(releasedWork) || state.pending.some(pickupOffer)) {
    progress.original = state.seen
    for (const event of state.pending) if (!reviewOnly(event)) refresh.done[event.number] = false
  }
  const earlier = new Map()
  if (resumed) {
    for (const [key, done] of Object.entries(refresh.done)) {
      if (done) earlier.set(key, { number: Number(key), updated_at: state.seen[key].updatedAt })
    }
  }
  Object.assign(progress, { refresh, completed: {}, recorded: [] })
  const deferred = []
  const recordPage = async issues => {
    await recordChanges(api, drain, state, { issues, deferred }, { now, canRead, supplement: true, page: true, progress })
    for (const { number, updated_at, state } of issues) earlier.set(String(number), { number, updated_at, state })
  }
  for (;;) {
    if (api.openIssuePage) checkReserve(api, now)
    const { body, next } = api.openIssuePage
      ? await api.openIssuePage(drain.repo, refresh.page)
      : { body: await api.openIssues(drain.repo) }
    const issues = body.filter(issue => !issue.pull_request)
    if (!next) {
      const present = new Set(issues.map(issue => String(issue.number)))
      // Issues on no page read since this listing began may have moved ahead of it, so each is read by itself before it counts as closed.
      const missing = refresh.page === 1 ? [] : [...new Set([...Object.keys(state.seen), ...Object.keys(refresh.done), ...(state.leftovers ?? []).map(String)])].filter(key =>
        !present.has(key) && !earlier.has(key) && !(state.seen[key]?.goneAt !== undefined && refresh.done[key] !== false))
      for (const key of missing) if (state.seen[key]) earlier.set(key, { number: Number(key), updated_at: state.seen[key].updatedAt })
      const prior = [...earlier.values()].filter(issue => !present.has(String(issue.number)))
      return { full: true, issues: [...issues, ...prior], prior: new Set(prior), deferred, missing: missing.map(Number) }
    }
    await recordPage(issues)
    refresh.page++
  }
}

function checkReserve(api, now) {
  const hold = quotaHold(api.quota?.(), null, now)
  if (hold) throw Object.assign(new Error(`Wait for GitHub's quota to reset: ${hold}`), { code: "drains_rate_limited" })
}

/** A failure that stops the judging of a few issues, such as a refused list of claims, leaves only those for the next poll. */
async function judgeBatch(issues, deferred, judge) {
  try {
    return await judge()
  } catch (error) {
    const left = new Set(deferred.map(item => item.number))
    for (const { number } of issues) if (!left.has(number)) deferred.push({ number, message: error.message, code: error.code })
    return { recorded: [] }
  }
}

/**
 * Reads `items` side by side, and stops waiting after a while: a read GitHub is slow to answer is left for the next poll, so it can't take
 * the time the others need or keep this poll from saving. `read` passes each request through `inTime`.
 */
async function sideBySide(canRead, items, read) {
  let timer
  const controller = new AbortController()
  const late = canRead && new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error("Wait for the next poll: GitHub took too long to answer."), { code: "drains_issues_deferred" })),
      Math.max(0, Math.min(BATCH_MS, canRead.left() - CHECKPOINT_MS)))
  })
  late?.catch(() => {})
  try {
    return await Promise.all(items.map(item => read(item, answer => late ? Promise.race([answer, late]) : answer, controller.signal)))
  } finally {
    clearTimeout(timer)
    // Nobody waits for what's still unanswered, so it mustn't keep the process running either.
    controller.abort()
  }
}

async function currentIssue(api, drain, state, key, now, stop) {
  checkReserve(api, now)
  const { body } = await api.get(`/repos/${drain.repo}/issues/${key}`, { observe: true, ...(stop ? { stop } : {}) })
  // GitHub answers for an issue moved to another repository with the one it became there.
  if (isText(body?.repository_url) && Number.isSafeInteger(body.number) && body.number !== Number(key) &&
      !body.repository_url.toLowerCase().endsWith(`/${drain.repo.toLowerCase()}`)) {
    throw Object.assign(new Error(`Look for #${key} in the repository it was moved to: it is no longer in ${drain.repo}.`), { code: "drains_issues_deferred", status: 410 })
  }
  if (body?.number !== Number(key) || body.pull_request || !["open", "closed"].includes(body.state) || !validTime(body.updated_at) ||
      beforeTime(body.updated_at, state.seen[key]?.updatedAt) || (drain.claimAs && !completeClaimIssue(body)) ||
      ((state.seen[key]?.released || state.seen[key]?.peer) && !Array.isArray(body.assignees))) {
    throw Object.assign(new Error(`Check #${key} on the next poll before finishing the inventory.`), { code: "drains_issues_deferred" })
  }
  return body
}

const completeClaimIssue = body => Array.isArray(body.labels) && Number.isSafeInteger(body.comments) && body.comments >= 0 &&
  typeof body.title === "string" && (body.body === null || typeof body.body === "string")

function dueReviews(drain, state, key, now, pickups) {
  const marker = state.seen[key]
  if (marker.goneAt !== undefined || !marker.lookAgain?.times) return []
  const pickup = pickups?.[key]
  const cutoff = now - TURN_MS
  const due = marker.lookAgain.times.filter(time => {
    if (!(Date.parse(time) <= now)) return false
    if (!state.reviewed?.[key]?.includes(time)) return true
    if (pickup?.status === "unconfirmed" && pickup.lookAgain?.includes(time)) {
      return retryPickupReview(state.pickupAttempts?.[key], pickup, cutoff)
    }
    // An undelivered wake already retries with its original id, however old it is.
    const offeredAt = state.reviewOffers?.[key]?.[time] ?? Date.parse(pickup?.offeredAt ?? state.lastWakeAt)
    return offeredAt <= cutoff && !state.pending.some(event => event.number === Number(key) && event.lookAgain?.includes(time))
  })
  for (const part of marker.lookAgain.holds) {
    if (!part.offered && drain.endedHolds?.includes(part.key) && !due.includes(part.key)) due.push(part.key)
  }
  return due
}

// Finish the inventory independently of review delivery. A review saved on an earlier turn
// needs a fresh read before its offer, but an unacknowledged prefix must not block later checks.
async function refreshReviews(api, drain, state, listed, progress, recorded, deferred, now, canRead) {
  const rows = new Map(listed.issues.map((issue, index) => [issue.number, index]))
  if (state.refresh) {
    const pending = new Set(state.pending.filter(hasReview).map(event => event.number))
    state.reviewChecks = Object.keys(state.seen).filter(key => state.refresh.done[key] && !progress.completed[key] &&
      (pending.has(Number(key)) || dueReviews(drain, state, key, now).length)).map(Number)
  } else {
    // Claim drains reverify even undelivered reviews on a delta. Put retries behind
    // those still waiting for their first check; assignments keep their own checks.
    const waiting = new Set(state.reviewChecks)
    if (drain.claimAs) for (const event of state.pending) if (reviewOnly(event)) waiting.add(event.number)
    state.reviewChecks = [...waiting].filter(number => !rows.has(number))
  }
  const turn = state.reviewChecks.slice(0, NEWS_BATCH)
  canRead.batch.begin()
  for (let at = 0; at < turn.length && canRead() && canRead.batch(); at += RELEASE_BATCH) {
    const batch = turn.slice(at, at + RELEASE_BATCH)
    const read = await sideBySide(canRead, batch, (number, inTime, stop) => {
      const row = listed.issues[rows.get(number)]
      return row && !listed.prior?.has(row) ? row : inTime(currentIssue(api, drain, state, number, now, stop)).catch(error => { deferred.push({ number, message: error.message, code: error.code }) })
    })
    const issues = read.filter(Boolean)
    // A batch is read side by side, so its time can't count as the pace of one.
    canRead.begin()
    const check = await judgeBatch(issues, deferred, () => recordChanges(api, drain, state, { issues, deferred }, { now, supplement: true, canRead }))
    canRead.begin()
    recorded.push(...check.recorded)
    for (const issue of issues) listed.issues[rows.get(issue.number) ?? listed.issues.length] = issue
    if (issues.length) listed.untouched = false
    state.reviewChecks.splice(0, batch.length)
  }
  if (!state.reviewChecks.length) delete state.reviewChecks
}

/**
 * Reads the issues an earlier poll left, each by number, so nobody has to list the whole repository or replay its changes to find them.
 * An issue not reached, or not answered, stays left. It goes before the claims and releases every poll reads again.
 */
async function readLeftovers(api, drain, state, listed, recorded, deferred, now, canRead, progress) {
  const left = new Set(deferred.map(item => item.number))
  const rows = new Map(listed.issues.map((issue, index) => [issue.number, index]))
  const unread = ((listed.full ? listed.missing : state.leftovers) ?? []).filter(number => {
    const row = listed.issues[rows.get(number)]
    return !left.has(number) && (!row || listed.prior?.has(row))
  })
  canRead.batch.begin()
  for (let at = 0; at < unread.length; at += NEWS_BATCH) {
    if (!canRead() || !canRead.batch()) {
      for (const number of unread.slice(at)) deferred.push({ number, message: READ_PAUSE.message, code: READ_PAUSE.code })
      return
    }
    const issues = []
    await sideBySide(canRead, unread.slice(at, at + NEWS_BATCH), async (number, inTime, stop) => {
      try {
        issues.push(await inTime(currentIssue(api, drain, state, number, now, stop)))
      } catch (error) {
        if (error.code === "drains_gh_token_refused") throw error
        // An issue that was deleted or moved away has nothing left to read.
        if ([404, 410].includes(error.status)) issues.push({ number, state: "closed", updated_at: state.seen[number]?.updatedAt ?? isoSeconds(now) })
        else deferred.push({ number, message: error.message, code: error.code })
      }
    })
    // A batch is read side by side, so its time can't count as the pace of one.
    canRead.begin()
    if (!issues.length) continue
    issues.sort((a, b) => a.number - b.number)
    const result = await recordChanges(api, drain, state, { issues, deferred }, { now, canRead, supplement: true, releaseCheck: true, progress })
    // Judging a batch takes many reads, so its time can't count as the pace of one.
    canRead.begin()
    if (result.recorded !== recorded) recorded.push(...result.recorded)
    for (const issue of issues) {
      const index = rows.get(issue.number) ?? listed.issues.length
      listed.issues[index] = issue
      rows.set(issue.number, index)
    }
    listed.untouched = false
  }
}

/** Takes out of a delta the issues its two minutes of overlap list again exactly as they were read, so they can't hold up what nobody has read. */
function takeReread(drain, state, listed) {
  if (listed.full) return []
  const left = new Set([...(state.leftovers ?? []), ...state.pending.map(event => event.number)])
  const reread = listed.issues.filter(issue => {
    const before = seenIssue(state.seen[issue.number])
    return !issue.pull_request && issue.state !== "closed" && !left.has(issue.number) && before && before.goneAt === undefined && !before.released && before.updatedAt === issue.updated_at &&
      before.digest === digestOf(issue, drain.ignoredBodyTrailers ?? []) && (before.lookAgain?.count ?? 0) === (issue.comments ?? 0)
  })
  const again = new Set(reread)
  listed.issues = listed.issues.filter(issue => !again.has(issue))
  return reread
}

/** An edit in the second of the last one shows in neither the time nor the comment count, so the overlap is read again last, while there's time. What isn't was read before, and the hourly listing reads it once more. */
async function readAgain(api, drain, state, listed, reread, recorded, deferred, now, canRead) {
  const read = new Set([...listed.issues, ...deferred].map(item => item.number))
  const again = reread.filter(issue => !read.has(issue.number))
  let found = false
  for (let at = 0; at < again.length && canRead(); at += NEWS_BATCH) {
    const issues = again.slice(at, at + NEWS_BATCH)
    const result = await recordChanges(api, drain, state, { issues }, { now, canRead, supplement: true })
    canRead.begin()
    recorded.push(...result.recorded)
    const unread = new Set(result.deferred.filter(item => item.message === READ_PAUSE.message).map(item => item.number))
    deferred.push(...result.deferred.filter(item => !unread.has(item.number)))
    listed.issues.push(...issues.filter(issue => !unread.has(issue.number)))
    found ||= result.recorded.length > 0 || issues.some(issue => claimDue(state.seen[issue.number]) || dueReviews(drain, state, String(issue.number), now).length > 0)
  }
  return found
}

/** What the next poll reads by number: first what this one had no time for, then what GitHub didn't answer. Released work is read again on every poll that reads only changes. */
function leftoversOf(state, deferred) {
  const unreached = deferred.filter(item => item.message === READ_PAUSE.message)
  const numbers = new Set([...unreached, ...deferred].map(item => item.number))
  return [...numbers].filter(number => !(state.seen[number] && releasedWork(state.seen[number])))
}

// Deadlines and claim retries can fall outside the delta. Re-read those issues without moving
// the repository cursor; a failure holds only that issue.
async function includeWakeIssues(api, drain, state, listed, now, { extra, pickups, canRead, left = [] }) {
  const present = new Set([...listed.issues, ...left].map(issue => issue.number))
  // The claim supplement must not undo the review batch limit.
  if (extra) for (const number of state.reviewChecks ?? []) present.add(number)
  const deferred = []
  const wanted = Object.entries(state.seen).filter(([key]) => !present.has(Number(key)) &&
    (extra?.has(Number(key)) || ((pickups || drain.claimAs) && dueReviews(drain, state, key, now, pickups).length)))
  const read = async ([key, marker], inTime, stop) => {
    const number = Number(key)
    try {
      const hold = quotaHold(api.quota?.(), null, now)
      if (hold) throw Object.assign(new Error(hold), { code: "drains_rate_limited" })
      const { body } = await inTime(api.get(`/repos/${drain.repo}/issues/${key}`, { observe: true, ...(canRead ? { stop } : {}) }))
      if (body?.number !== number || body.pull_request || beforeTime(body.updated_at, marker.updatedAt) ||
          (extra && (!validTime(body.updated_at) || !["open", "closed"].includes(body.state) || !completeClaimIssue(body))) ||
          ((marker.released || marker.peer) && (!Array.isArray(body.assignees) || !completeClaimIssue(body)))) {
        throw Object.assign(new Error(`Check #${key} on the next poll before offering its review.`), { code: "drains_pickup_stale" })
      }
      return body
    } catch (error) {
      deferred.push({ number, message: error.message, code: error.code })
    }
  }
  // A shared pickup reads one at a time, so it stops at the quota its last answer left.
  const size = pickups ? 1 : NEWS_BATCH
  for (let at = 0; at < wanted.length; at += size) {
    listed.untouched = false
    // One of the drain's own lapsed claims needs more reads after this one.
    const batch = wanted.slice(at, at + size).filter(([key, marker]) => {
      if (!canRead || canRead(extra && marker.claim && !marker.renewedAt ? 3 : 1)) return true
      deferred.push({ number: Number(key), message: READ_PAUSE.message, code: READ_PAUSE.code })
      return false
    })
    listed.issues.push(...(await sideBySide(canRead, batch, read)).filter(Boolean))
  }
  return deferred
}

// A 304 is a statement about the listing, not the contents of a claim. A same-second edit can
// replace the handoff or add a hold without changing the listing's timestamp or comment count.
async function refreshClaimInputs(api, drain, state, listed, recorded, deferred, now, canRead, turns, released) {
  const extra = new Set(state.pending.filter(event => !event.released && (drain.claimAs || pickupOffer(event))).map(event => event.number))
  const entries = Object.entries(state.seen)
  const listing = await claimRefs(api, drain, state, now)
  for (const [key, marker] of entries) if (marker.goneAt === undefined && (marker.releaseUnread || claimsMoved(listing, key, marker))) extra.add(Number(key))
  // Each lapsed claim takes several more reads to check, so a poll takes only as many as it can finish. The others keep their turn.
  for (const number of turns.slice(0, NEWS_BATCH)) extra.add(number)
  if (released || extra.size || recorded.length || entries.some(([key, marker]) => marker.goneAt === undefined &&
      ((claimDue(marker) && !claimAtRest(marker, now)) || dueReviews(drain, state, key, now).length))) {
    // Lapsed PRs get a budgeted issue and discussion check after branch activity,
    // not a second, unbounded pass over the whole PR backlog here.
    for (const [key, marker] of entries) if ((carriable(marker) || (marker.claim && !marker.renewedAt)) &&
        marker.goneAt === undefined && !claimAtRest(marker, now)) extra.add(Number(key))
  }
  const offset = listed.issues.length
  deferred.push(...await includeWakeIssues(api, drain, state, listed, now, { extra, canRead, left: deferred }))
  for (let start = offset; start < listed.issues.length; start += NEWS_BATCH) {
    if (!canRead()) {
      for (const { number } of listed.issues.slice(start)) deferred.push({ number, message: READ_PAUSE.message, code: READ_PAUSE.code })
      break
    }
    const supplement = { issues: listed.issues.slice(start, start + NEWS_BATCH), full: false, deferred }
    const result = await recordChanges(api, drain, state, supplement, { now, supplement: true, canRead })
    // Judging them all took many reads, so its time can't count as the pace of one.
    canRead.begin()
    recorded.push(...result.recorded)
  }
}

// Before Desk kept a clock, a peer left just `claimed`. Revisit those markers once,
// without making an upgrade wait for the next hourly inventory.
const peerDue = (marker, now) => marker?.peer ? marker.peer.due <= now && marker.notifiedLapse !== marker.peer.id :
  marker?.peer === undefined && marker?.claimed && !marker.claim && !marker.released && !marker.claimUnread

/** The claims by others that are due for a check, the next one in turn first. */
function duePeers(state, now) {
  const due = Object.entries(state.seen).filter(([, marker]) => marker.goneAt === undefined && peerDue(marker, now)).map(([key]) => Number(key))
  const start = due.findIndex(number => number >= state.nextPeer)
  return start > 0 ? [...due.slice(start), ...due.slice(0, start)] : due
}

const peerRevision = (issue, comments) => createHash("sha256").update(JSON.stringify([
  issue.state, issue.updated_at, issue.comments, issue.body, issue.labels.map(label => label.name ?? label), issue.assignees.map(user => user.login),
  comments.map(reply => [reply.id, reply.updated_at, reply.body]).sort(([a], [b]) => a - b),
])).digest("hex")

// `until` is when a pull request closed: what came to its branch after that isn't its own.
async function branchPushes(api, ref, check, until = Infinity) {
  check()
  const cut = ref.indexOf("#")
  const { body } = await api.get(`/repos/${ref.slice(0, cut)}/activity?ref=${encodeURIComponent(`refs/heads/${ref.slice(cut + 1)}`)}&per_page=${ACTIVITY_PAGE}`)
  const page = workPushes(body)
  if (!page) throw Object.assign(new Error("Check the last push before offering this issue."), { code: "drains_claim_unverified" })
  return { times: page.times.filter(at => at <= until), more: Math.min(page.more, until) }
}

// A pull request's pushes came before it closed. Where its branch can't be read any more, such as in a deleted fork, they may have come until then.
async function closedPushes(api, pull, check) {
  const closed = Date.parse(pull.closed_at)
  if (!isText(pull.head?.repo?.full_name) || !isText(pull.head?.ref)) return { times: [], more: closed }
  return branchPushes(api, `${pull.head.repo.full_name}#${pull.head.ref}`, check, closed).catch(error => {
    if (!closedToUs(error) && !(error.status >= 500)) throw error
    return { times: [], more: closed }
  })
}

// The pushes to a branch named in a note. The name can have punctuation after it, or a folder on the branch, so each shorter name is tried until one has
// pushes, as `gh ouro-pr` does. Everybody's merges move the default branch, so it shows nothing. GitHub also
// answers 404 for a repository the drain may not see, so one the claim still names (`shown`) leaves the claim unknown. One it named before keeps nothing.
// What nobody here may read stays so, unlike a limit that passes.
const closedToUs = error => [404, 451].includes(error.status) || (error.status === 403 && !["drains_rate_limited", READ_PAUSE.code].includes(error.code) && !/rate limit|abuse/iu.test(error.message))

async function linkedPushes(api, repo, ref, peer, check, shown = false) {
  const [where, written] = [ref.slice(0, ref.indexOf("#")), ref.slice(ref.indexOf("#") + 1)]
  for (let end = written.length; end > 0; end--) {
    if (!/^[._]*(?:$|[/,;!('*‘’“”…–—]|%2f)/iu.test(written.slice(end))) continue
    let name
    try { name = decodeURIComponent(written.slice(0, end)) } catch { name = written.slice(0, end) } // a name can have a bare % in it
    if (/[/.]$/u.test(name)) continue
    const page = await branchPushes(api, `${where}#${name}`, check).catch(error => { if (shown || error.status !== 404) throw error })
    if (!page) return []
    if (!page.times.length && !page.more) continue
    if (page.times.some(at => at >= peer.since)) {
      check()
      const main = (await api.get(`/repos/${where}`)).body?.default_branch
      if (!isText(main)) throw Object.assign(new Error(`Wait for the next poll: GitHub didn't say which branch of ${where} is its default.`), { code: "drains_claim_unverified" })
      if (main === name) return []
    }
    return [page]
  }
  return []
}

async function closedOnes(api, repo, check) {
  check()
  const { body } = await api.get(`/repos/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=${PAGE}`)
  // An answer without a field these readings rest on is a failed read, not one that says there is nothing.
  if (!Array.isArray(body) || !body.every(pull => pull && validTime(pull.updated_at) && validTime(pull.closed_at) && "body" in pull && "head" in pull)) throw Object.assign(new Error("Check the closed pull requests before offering this issue."), { code: "drains_claim_unverified" })
  return body
}

/** The pushes to pull requests for the issue that have closed since its claim, and to `branches`. What a full page of closed ones leaves out is no newer than its last entry. */
async function morePushes(api, repo, number, peer, closed, branches, named, check, affordable) {
  const pages = closed.length < PAGE ? [] : [{ times: [], more: Date.parse(closed.at(-1).updated_at) }]
  for (const pull of closed) {
    if (!(Date.parse(pull.closed_at) >= peer.since) || !issuesNamed(repo, pull.number, pull.body?.replace(/\s+/gu, " ")).includes(number)) continue
    pages.push(await closedPushes(api, pull, check))
  }
  for (const ref of branches) pages.push(...await linkedPushes(api, repo, ref, peer, check))
  // A pull request the claim named before, which its text has replaced since. A number can be an issue's, which has none.
  for (const name of named) {
    const [where, id] = name.split("#")
    check()
    const pull = await api.pull(where, Number(id)).catch(error => { if (!closedToUs(error)) throw error; return "none" })
    if (pull === "none") continue
    if (!["open", "closed"].includes(pull?.state) || !("head" in pull) || (pull.state === "closed" && !validTime(pull.closed_at))) throw Object.assign(new Error(`Wait for the next poll: GitHub gave no state for ${name}.`), { code: "drains_claim_unverified" })
    if (pull?.state === "closed" && Date.parse(pull.closed_at) >= peer.since) pages.push(await closedPushes(api, pull, check))
    if (pull?.state !== "open") continue
    // A deleted fork's pushes can't be read.
    if (!isText(pull.head?.repo?.full_name) || !isText(pull.head?.ref)) {
      if (!validTime(pull.updated_at)) throw Object.assign(new Error(`Wait for the next poll: GitHub didn't say when ${name} last changed.`), { code: "drains_claim_unverified" })
      pages.push({ times: [], more: Date.parse(pull.updated_at) })
    } else pages.push(await branchPushes(api, `${pull.head.repo.full_name}#${pull.head.ref}`, check))
  }
  pages.push(...await rewrittenPushes(api, repo, number, peer, check, affordable))
  return pages
}

// The pushes to pull requests whose description named the issue and no longer does, until it stopped. Only the issue's timeline still has those.
async function rewrittenPushes(api, repo, number, peer, check, affordable) {
  check()
  const events = await api.timeline(repo, number)
  const fits = ({ event, source: { issue } = {} }) => isText(event) && (event !== "cross-referenced" || (issue && (!issue.pull_request || (isText(issue.node_id) && validTime(issue.updated_at) && isText(issue.repository?.full_name)))))
  if (!Array.isArray(events) || !events.every(item => item && fits(item))) throw Object.assign(new Error("Wait for the next poll: GitHub gave only part of the issue's timeline."), { code: "drains_claim_unverified" })
  const seen = events.filter(({ event, source }) => event === "cross-referenced" && source?.issue?.pull_request && isText(source.issue.node_id) &&
    source.issue.repository?.full_name?.toLowerCase() === repo.toLowerCase() && Date.parse(source.issue.updated_at) >= peer.since)
  const ids = [...new Set(seen.map(({ source }) => source.issue.node_id))].slice(-PAGE)
  if (!ids.length) return []
  if (!affordable()) throw Object.assign(new Error("Wait for GitHub's quota to reset before checking the claims."), { code: "drains_rate_limited" })
  const names = ({ number: pull }, text) => issuesNamed(repo, pull, (text ?? "").replace(/\s+/gu, " ")).includes(number)
  const pages = []
  const changed = id => Math.max(...seen.filter(({ source }) => source.issue.node_id === id).map(({ source }) => Date.parse(source.issue.updated_at)))
  const texts = await api.pullTexts(ids)
  // One GitHub doesn't give may have named the issue until it last changed.
  for (const { source: { issue } } of seen) if (!texts.some(({ id }) => id === issue.node_id)) pages.push({ times: [], more: Date.parse(issue.updated_at) })
  for (const pull of texts) {
    if (names(pull, pull.body)) continue
    const said = (pull.textEdits?.nodes ?? []).toSorted((a, b) => Date.parse(a.editedAt) - Date.parse(b.editedAt))
    const last = said.findLastIndex(({ diff }) => names(pull, diff))
    const until = Math.min(...[said[last + 1]?.editedAt, pull.closedAt].filter(Boolean).map(time => Date.parse(time)))
    // Without every edit GitHub counts, and the words of each, it may have named the issue until it last changed.
    const whole = typeof pull.body === "string" && "closedAt" in pull && "headRepository" in pull && "headRefName" in pull && Array.isArray(pull.textEdits?.nodes) && said.length < PAGE && pull.textEdits.totalCount === said.length && said.every(({ diff, editedAt }) => typeof diff === "string" && validTime(editedAt))
    if (!whole) pages.push({ times: [], more: changed(pull.id) })
    if (last < 0 || !(until >= peer.since)) continue
    // A deleted fork's pushes can't be read, and may have come until then.
    if (!isText(pull.headRepository?.nameWithOwner) || !isText(pull.headRefName)) pages.push({ times: [], more: Math.min(until, changed(pull.id)) })
    else pages.push(await branchPushes(api, `${pull.headRepository.nameWithOwner}#${pull.headRefName}`, check, until))
  }
  return pages
}

async function claimPushes(api, repo, peer, pulls, linked, check) {
  const refs = new Set()
  const pushes = []
  for (const name of new Set(linked)) {
    const [where, id] = name.split("#")
    let pull = pulls.get(name)
    if (!pull) {
      check()
      pull = await api.pull(where, Number(id))
      if (pull?.state === "closed" && validTime(pull.closed_at)) {
        if (Date.parse(pull.closed_at) >= peer.since) pushes.push(await closedPushes(api, pull, check))
        continue
      }
    }
    if (pull?.state !== "open" || !isText(pull.head?.repo?.full_name) || !isText(pull.head?.ref)) {
      throw Object.assign(new Error("Check the pull request's branch before offering this issue."), { code: "drains_claim_unverified", lasting: true })
    }
    refs.add(`${pull.head.repo.full_name}#${pull.head.ref}`)
  }
  for (const ref of refs) pushes.push(await branchPushes(api, ref, check))
  for (const ref of peer.branches) if (!refs.has(ref)) pushes.push(...await linkedPushes(api, repo, ref, peer, check, !peer.replaced?.includes(ref)))
  return pushes
}

// Only a fresh issue and claim can qualify. Check the repository's open PRs once:
// a body saying "Relates to" need not appear among GitHub's closing references.
async function checkPeerClaims(api, drain, state, before, unread, deferred, now, canRead, turns) {
  // The turn moves past every claim this poll took, read or not, so some that can't be read never hold up the rest.
  const next = turns[NEWS_BATCH]
  if (next === undefined) delete state.nextPeer
  else state.nextPeer = next
  const lapses = new Map()
  const left = new Set([...unread.map(item => item.number), ...(state.reviewChecks ?? [])])
  const candidates = []
  for (const [key, marker] of Object.entries(state.seen)) {
    if (!marker.peer || marker === before[key] || marker.goneAt !== undefined || !peerDue(marker, now) || left.has(Number(key))) continue
    if (marker.claimUnread || marker.peer.unverified || state.claimRefs.unlisted) {
      deferred.push({ number: Number(key), code: "drains_claims_unread", message: "Wait for the next poll: GitHub did not return the current claims in git." })
      continue
    }
    candidates.push({ number: Number(key), updatedAt: marker.updatedAt, claim: marker.peer, pulls: marker.peer.pulls, peer: true })
  }
  if (!candidates.length) return lapses
  // A claim with no turn goes last.
  const turnOf = ({ number }) => [...turns, number].indexOf(number)
  candidates.sort((a, b) => turnOf(a) - turnOf(b))
  const check = () => {
    if (!canRead()) throw Object.assign(new Error(READ_PAUSE.message), { code: READ_PAUSE.code })
    checkReserve(api, now)
  }
  const pulls = new Map()
  const named = new Map()
  let links
  let closedPulls
  try {
    check()
    for (const pull of await api.openPulls(drain.repo)) {
      const ref = `${drain.repo.toLowerCase()}#${pull.number}`
      pulls.set(ref, pull)
      for (const issue of issuesNamed(drain.repo, pull.number, pull.body?.replace(/\s+/gu, " "))) {
        if (!named.has(issue)) named.set(issue, [])
        named.get(issue).push(ref)
      }
    }
    links = await api.claimChecks(drain.repo, candidates, drain.account, () => canRead() && canSpend(api, state, now), deferred)
  } catch (error) {
    if (error.status === 401 || error.code === "drains_claim_account" || error.code === "drains_gh_token_refused") throw error
    for (const { number } of candidates) deferred.push({ number, message: error.message, code: error.code })
    return lapses
  }
  const paused = new Set()
  const judge = async ({ number, claim: peer }) => {
    if (!links.has(number)) return
    try {
      if (peer.assignment) {
        check()
        const events = await api.issueEvents(drain.repo, number, isoSeconds(peer.since))
        // A replacement can assign itself too. A person's assignment between the
        // two hand-outs isn't part of either one, even on the same GitHub login.
        const separate = events.some((event, index) => {
          if (event.event !== "assigned") return false
          const by = (event.assigner ?? event.actor)?.login?.toLowerCase()
          const at = Date.parse(event.created_at)
          const near = times => times?.some(time => Math.abs(at - time) <= CLAIM_SLACK_MS)
          // GitHub lists the events from before this claim too. One that has ended, or that an earlier claim made, isn't a person's.
          if (at < peer.since - CLAIM_SLACK_MS && events.slice(index + 1).some(later => later.event === "unassigned" && later.assignee?.login &&
              later.assignee.login === event.assignee?.login && Date.parse(later.created_at) >= at)) return false
          return (by && by !== peer.assignment.login) || !(near(peer.assignment.claims) || near(peer.assignment.earlier))
        })
        if (separate) {
          state.seen[number].peer = null
          return
        }
      }
      const linked = [...(links.get(number) || []), ...(named.get(number) ?? [])]
      const endedAt = async ({ kind, repo, number: id }) => {
        check()
        const { body } = await api.get(`/repos/${repo}/${kind === "run" ? "actions/runs" : "issues"}/${id}`, { observe: true })
          .catch(error => { throw Object.assign(error, { looked: true }) })
        const [over, at] = kind === "run" ? [body?.status === "completed", body?.updated_at] : [body?.state === "closed", body?.closed_at]
        if (!isText(kind === "run" ? body?.status : body?.state) || (over && !validTime(at))) {
          throw Object.assign(new Error("Wait for the next poll: GitHub didn't say whether what the claim waits for has ended."), { code: "drains_claim_unverified", looked: true })
        }
        return over ? Date.parse(at) : undefined
      }
      const refused = error => error.status === 401 || ["drains_gh_token_refused", "drains_rate_limited", READ_PAUSE.code].includes(error.code)
      const pushes = await claimPushes(api, drain.repo, peer, pulls, linked, check).catch(error => {
        // What nobody here may read stays so, and is asked for again within the hour, not on every poll.
        if (error.lasting || closedToUs(error)) peer.due = now + 3_600_000
        throw error
      })
      await settleDue(peer, pushes, now, {
        endedAt,
        // What GitHub doesn't give is asked for again within the hour, not on every poll.
        textsOf: async ids => {
          check()
          if (!canSpend(api, state, now)) throw Object.assign(new Error("Wait for GitHub's quota to reset before checking the claims."), { code: "drains_rate_limited" })
          return api.earlierTexts(ids).catch(error => {
            if (refused(error)) throw error
          })
        },
        morePushes: async (branches, named) => {
          try {
            closedPulls ??= closedOnes(api, drain.repo, check)
            return await morePushes(api, drain.repo, number, peer, await closedPulls, branches, named, check, () => canSpend(api, state, now))
          } catch (error) {
            closedPulls = undefined
            if (refused(error)) throw error
            return [{ times: [], more: now }]
          }
        },
      })
      if (peer.due > now) return
      check()
      // The worker can start in a comment while we're checking its branches.
      const issue = await currentIssue(api, drain, state, number, now)
      const comments = issue.comments ? await api.comments(drain.repo, number, ALL_COMMENTS_SINCE) : []
      if (peerRevision(issue, comments) !== peer.revision) {
        return { number, code: "drains_claim_unverified", message: "Wait for the next poll: the issue changed while Desk checked the claim." }
      }
      lapses.set(number, peer.id)
    } catch (error) {
      if (error.status === 401 || error.code === "drains_gh_token_refused") throw error
      if (error.code === READ_PAUSE.code) paused.add(number)
      return { number, message: error.message, code: error.code }
    }
  }
  // The one whose turn it is goes alone, so a slow neighbour can't use up its time.
  for (let at = 0, size = 1; at < candidates.length; at += size, size = PEER_BATCH) {
    deferred.push(...(await Promise.all(candidates.slice(at, at + size).map(judge))).filter(Boolean))
  }
  // The next poll starts at the first claim this one had no time for. If that was the very first, its neighbour goes first.
  const stopped = candidates.findIndex(item => paused.has(item.number))
  const resume = candidates[stopped || 1]?.number
  if (stopped >= 0 && resume !== undefined) state.nextPeer = resume
  if (lapses.size) {
    const latest = await claimRefs(api, drain, state, now)
    for (const number of lapses.keys()) {
      if (latest.unlisted || claimsMoved(latest, number, state.seen[number])) {
        lapses.delete(number)
        deferred.push({ number, code: "drains_claims_unread", message: "Wait for the next poll: GitHub no longer confirms the same claim in git." })
      }
    }
  }
  return lapses
}

// Timestamps alone miss a stop edited in the same second. REST and GraphQL can return the same replies in different orders.
const claimDiscussion = (issue, comments) => createHash("sha256").update(JSON.stringify([
  issue.body, issue.labels?.map(label => label?.name ?? label).sort(),
  comments.map(reply => [reply.id, reply.user?.login, reply.author_association, reply.created_at, reply.updated_at, reply.body]).sort(([a], [b]) => a - b),
])).digest("hex")

// A commit written last week can have been pushed a minute ago. Use GitHub's branch
// activity clock, as `gh ouro-pr` does, only for open PRs on otherwise quiet claims.
async function verifyLapses(api, drain, state, open, now, lapse, canRead, deferred) {
  const verified = new Map()
  const check = () => {
    if (!canRead(2)) throw READ_PAUSE
    checkReserve(api, now)
  }
  for (const [number, pulls] of open) {
    const marker = state.seen[number]
    const branches = new Set()
    delete marker.pushUnread
    for (const { name, pull } of pulls) {
      const repo = pull?.headRepository?.nameWithOwner
      if (pull?.state !== "OPEN" || !isText(pull.headRefName) || !/^[\w.-]+\/[\w.-]+$/u.test(repo) ||
          !/^[\w.-]+\/[\w.-]+#\d+$/u.test(name) || typeof pull.isDraft !== "boolean") {
        marker.pushUnread = true
        break
      }
      branches.add(`/repos/${repo}/activity?ref=${encodeURIComponent(`refs/heads/${pull.headRefName}`)}&per_page=${ACTIVITY_PAGE}`)
    }
    if (marker.pushUnread || pulls.some(({ name, pull }) => pull.isDraft && draftReserved(drain, state, name))) continue
    try {
      const pushes = []
      for (const route of branches) {
        check()
        const { body } = await api.get(route, { observe: true })
        const page = workPushes(body)
        // As before, a full page of the merge keeper's pushes says nothing of this drain's own work.
        if (!page || !body.length || (page.more && !page.times.length)) {
          marker.pushUnread = true
          break
        }
        pushes.push(page)
      }
      if (marker.pushUnread || pushes.some(({ times, more }) => [more, ...times].some(at => now - at <= lapse))) continue
      check()
      const issue = await currentIssue(api, drain, state, number, now)
      if (issue.state !== "open" || issue.updated_at !== marker.updatedAt || !Array.isArray(issue.assignees) ||
          issue.assignees.some(user => user?.login?.toLowerCase() !== api.login.toLowerCase())) continue
      check()
      const comments = issue.comments ? await api.comments(drain.repo, number, ALL_COMMENTS_SINCE) : []
      if (comments.length !== issue.comments || claimDiscussion(issue, comments) !== marker.claimDiscussion) continue
      verified.set(number, [...new Set(pulls.map(ref => ref.name))].sort().join(","))
    } catch (error) {
      if (error.status === 401 || error.code === "drains_gh_token_refused") throw error
      marker.pushUnread = true
      deferred.push({ number, message: error.message, code: error.code })
    }
  }
  if (verified.size && canRead()) {
    const before = state.claimRefs.refs
    try {
      checkReserve(api, now)
      const latest = await claimRefs(api, drain, state, now)
      for (const number of verified.keys()) {
        const moved = open.get(number).some(({ name, pull }) => {
          const [repo, id] = name.split("#")
          if (!pull.isDraft || repo !== drain.repo.toLowerCase()) return false
          const related = state.drafts?.seen[id]?.issues ?? []
          return [id, ...related].some(key => latest.refs[key] !== before[key])
        })
        if (latest.unlisted || moved || claimsMoved(latest, number, state.seen[number])) verified.delete(number)
      }
    } catch (error) {
      if (error.status === 401 || error.code === "drains_gh_token_refused") throw error
      for (const number of verified.keys()) deferred.push({ number, message: error.message, code: error.code })
      verified.clear()
    }
  } else verified.clear()
  return verified
}

function draftReserved(drain, state, name) {
  const [repo, number] = name.split("#")
  if (!drain.endedHolds || repo !== drain.repo.toLowerCase()) return false
  const entry = state.drafts?.seen[number]
  const unreadClaim = entry?.issues && [number, ...entry.issues].some(key => {
    const ref = state.claimRefs?.refs?.[key]
    return ref && state.seen[key]?.goneAt === undefined && entry.git?.[key]?.ref !== ref
  })
  return !state.drafts?.syncedAt || (entry && entry.goneAt === undefined && (entry.unread || unreadClaim || entry.waiting || entry.owed ||
    entry.last?.unconfirmed || entry.waits.holds.length || entry.waits.other || entry.waits.restriction || entry.waits.labels.length ||
    Object.entries(entry.git ?? {}).some(([key, claim]) => state.seen[key]?.goneAt === undefined &&
      (claim.holds.length || claim.restriction || claim.other !== false)) ||
    entry.issues.some(issue => {
      const marker = state.seen[issue]
      const waits = marker?.lookAgain
      return marker?.goneAt === undefined && (marker?.issueHeld !== false || waits?.times || waits?.problem || waits?.publicationHeld || waits?.localReviews)
    })))
}

async function refreshReleasedInputs(api, drain, state, listed, recorded, deferred, now, canRead) {
  const extra = new Set(state.pending.filter(event => event.released).map(event => event.number))
  for (const [key, marker] of Object.entries(state.seen)) if (releasedWork(marker)) extra.add(Number(key))
  const present = new Set([...listed.issues.map(issue => issue.number), ...deferred.map(item => item.number)])
  const numbers = [...extra].filter(number => !present.has(number))
  if (!numbers.length) return
  const start = numbers.indexOf(state.nextRelease)
  if (start > 0) numbers.push(...numbers.splice(0, start))
  if (start >= 0) delete state.nextRelease
  // The one whose turn it is goes alone, so a slow neighbour can't use up its time.
  canRead.batch.begin()
  for (let at = 0, size = 1; at < numbers.length; at += size, size = RELEASE_BATCH) {
    if (!canRead(4) || !canRead.batch()) {
      state.nextRelease ??= numbers[at]
      for (const number of numbers.slice(at)) deferred.push({ number, message: READ_PAUSE.message, code: READ_PAUSE.code })
      break
    }
    listed.untouched = false
    const read = await sideBySide(canRead, numbers.slice(at, at + size), (number, inTime, stop) =>
      inTime(currentIssue(api, drain, state, number, now, stop)).catch(error => { deferred.push({ number, message: error.message, code: error.code }) }))
    const issues = read.filter(Boolean)
    // A batch is read side by side, so its time can't count as the pace of one.
    canRead.begin()
    const settled = deferred.length
    const result = await judgeBatch(issues, deferred, () => recordChanges(api, drain, state, { issues, deferred }, { now, supplement: true, releaseCheck: true, canRead }))
    canRead.begin()
    const unread = new Set(deferred.map(item => item.number))
    listed.issues.push(...issues.filter(issue => !unread.has(issue.number)))
    recorded.push(...result.recorded)
    const paused = new Set(deferred.slice(settled).filter(item => item.message === READ_PAUSE.message).map(item => item.number))
    const stopped = numbers.findIndex(number => paused.has(number))
    if (stopped >= 0) {
      // The next poll starts at the first one this poll had no time for. If that was the very first, its neighbour goes first.
      state.nextRelease = numbers[(stopped || 1) % numbers.length]
      for (const number of numbers.slice(at + size)) deferred.push({ number, message: READ_PAUSE.message, code: READ_PAUSE.code })
      break
    }
  }
}

/** The lower of two quota readings while the earlier one's window is open: GitHub keeps two counts for one token, answers carry one or the other, and which one it enforces is not known. */
const lowerQuota = (had, read, now) => (had && now < had.reset * 1000 && had.remaining < read.remaining ? had : read)

/** What the account's quota says to do about this drain now: null to poll, or why not (until the window resets, or for a while). */
export function quotaHold(quota, lastPollAt, now) {
  if (!quota || now >= quota.reset * 1000) return null
  const until = new Date(quota.reset * 1000).toISOString()
  if (quota.remaining <= QUOTA_RESERVE) return `${quota.remaining}/${quota.limit} calls left, paused until ${until}`
  const slow = Math.max(QUOTA_LOW, quota.limit / 10)
  if (quota.remaining <= slow && lastPollAt && now - Date.parse(lastPollAt) < QUOTA_SLOW_MS) return `${quota.remaining}/${quota.limit} calls left, polling every ${QUOTA_SLOW_MS / 60_000}m until ${until}`
  return null
}

/** GitHub can refuse a used-up GH_TOKEN before saying whose it is. That pauses only its own drain, until the reset or another token. */
function tokenHold({ useGhToken }, { tokenPause }, env, now) {
  if (!useGhToken || !tokenPause || now >= tokenPause.until) return null
  try {
    if (tokenMark(environmentToken(env, process.platform)) !== tokenPause.token) return null
  } catch {
    // The poll says what is wrong with the token.
    return null
  }
  return `GH_TOKEN's hourly GitHub limit is used up, paused until ${new Date(tokenPause.until).toISOString()}`
}

// Budget a whole history page or pickup check at the slowest pace seen this turn. Leave time to save the result, including a journal swap.
// `judging` keeps its own pace, so one slow history page doesn't stop the much quicker reads that judge an issue.
function readBudget(remaining) {
  const pace = () => {
    let start
    let longest = 0
    const canRead = (reads = 1, room = 0) => {
      const left = remaining()
      if (start !== undefined) longest = Math.max(longest, start - left)
      start = left
      return left > reads * longest + CHECKPOINT_MS + room
    }
    return Object.assign(canRead, { begin: () => { start = remaining() } })
  }
  return Object.assign(pace(), { judging: pace(), batch: pace(), left: remaining })
}

// Whatever becomes of the drafts, the poll goes on to save and deliver its issues.
async function readDrafts(api, drain, state, listed, now, remaining, canRead) {
  const limit = Math.min(remaining() - 2 * CHECKPOINT_MS, DRAFTS_MS)
  let timer
  const slow = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error("Wait for the next poll to finish the drafts: GitHub took too long to answer."), { code: "drains_drafts_timeout" })), Math.max(0, limit))
  })
  try {
    const read = pollDrafts(api, drain, state, { listed, now, canRead, canSpend: () => canSpend(api, state, now), successor: sessionOf(drain, state) })
    await Promise.race([read, slow])
    return null
  } catch (error) {
    // A read still running keeps the original, so nothing it does later reaches this poll's state.
    state.drafts = structuredClone(state.drafts)
    return error
  } finally {
    clearTimeout(timer)
  }
}

/** Poll one drain's repository and record what changed. An unfinished issue keeps its previous marker. */
export async function pollDrain(drain, states, { connect, now, desk, pickups, verifyLogin, saveSeed, remaining = () => REPOSITORY_MS, progress = {} }) {
  const state = states[drain.repo] ?? (states[drain.repo] = blank())
  let api = null
  let left = null
  let observation
  // A shared pickup keeps its own journal, and nothing is news before the first inventory.
  const started = !drain.pickupJournal && state.seeded ? structuredClone(state) : null
  let found = []
  try {
    const sameAccount = state.loginAccount === undefined ? !drain.account || state.login === drain.account : state.loginAccount === (drain.account ?? null)
    const knownLogin = !verifyLogin && sameAccount && (drain.account || state.loginEpoch) && state.loginAt && now - Date.parse(state.loginAt) < LOGIN_MS ? state.login : undefined
    api = await connect(drain.account, verifyLogin ? { verifyLogin } : { login: knownLogin })
    // The active account can switch without a config edit. A cached connection has made no
    // requests yet; re-resolve the login only when its existing credential fingerprint changed.
    if (knownLogin && state.loginEpoch && api.credentialEpoch !== state.loginEpoch) {
      api = await connect(drain.account, { verifyLogin: true })
    }
    if (state.waitLogin && !isText(api.login)) throw Object.assign(new Error("Run gh auth status --hostname github.com, then retry the poll: Desk has no usable GitHub username for the polling account, so it kept the previous issue inventory."), { code: "drains_login_unknown" })
    if (drain.pickupJournal && (!pickups || api.login?.toLowerCase() !== drain.account.toLowerCase())) throw Object.assign(new Error("Check the shared pickup account and run drains poll again. No issue was offered."), { code: "drains_pickup_account" })
    if (drain.claimAs && api.login?.toLowerCase() !== drain.account.toLowerCase()) throw Object.assign(new Error("Check the polling account before resuming its claims, then retry drains poll."), { code: "drains_claim_account" })
    if (!knownLogin || api.login !== knownLogin || state.loginEpoch !== api.credentialEpoch) {
      state.loginAccount = drain.account ?? null
      state.loginEpoch = api.credentialEpoch
      state.login = api.login
      state.loginAt = new Date(now).toISOString()
    }
    if (!pickups && (state.waitLogin !== api.login || state.claimOwner !== claimOwner(drain))) delete state.syncedAt
    const previous = new Map(state.pending.filter(event => event.carryOn).map(event => [event.number, event]))
    const before = state.seen
    const upgrade = state.seeded && !state.releaseInventory
    const releases = new Map(Object.entries(state.seen).filter(([, marker]) => marker.released).map(([key, marker]) => [Number(key), marker.released]))
    const canRead = readBudget(remaining)
    const listed = await listIssues(api, drain, state, now, saveSeed, progress, canRead)
    if (pickups && !listed.full) listed.deferred = await includeWakeIssues(api, drain, state, listed, now, { pickups })
    const reread = pickups ? [] : takeReread(drain, state, listed)
    const { deferred, recorded } = listed.untouched
      ? { deferred: [], recorded: [] }
      : await recordChanges(api, drain, state, listed, { now, pickups, canRead, progress })
    found = recorded
    if (!pickups) await readLeftovers(api, drain, state, listed, recorded, deferred, now, canRead, progress)
    if (!pickups && (state.refresh || state.reviewChecks)) {
      await refreshReviews(api, drain, state, listed, progress, recorded, deferred, now, canRead)
    } else delete state.reviewChecks
    // The listing is done. What it left is kept by number.
    delete state.refresh
    if (!pickups && !listed.full) await refreshReleasedInputs(api, drain, state, listed, recorded, deferred, now, canRead)
    const turns = drain.claimAs && !pickups ? duePeers(state, now) : []
    if (!pickups && !listed.full) await refreshClaimInputs(api, drain, state, listed, recorded, deferred, now, canRead, turns,
      [...releases.keys()].some(number => releasedWork(state.seen[number]) && !releaseRests(state.seen[number], now) && !deferred.some(item => item.number === number)))
    const again = await readAgain(api, drain, state, listed, reread, recorded, deferred, now, canRead)
    // Every wake carries the drain's own claims. If the overlap brought the first reason for one, they still need their check.
    if (again && drain.claimAs) await refreshClaimInputs(api, drain, state, listed, recorded, deferred, now, canRead, turns)
    if (!pickups && listed.full) state.releaseInventory = true
    if (upgrade) for (const [key, marker] of Object.entries(state.seen)) if (marker.released) releases.set(Number(key), marker.released)
    if (!pickups) state.waitLogin = api.login
    recoverReviewOffers(state, pickups, now)
    const activity = []
    const lapses = drain.claimAs && !pickups ? await checkPeerClaims(api, drain, state, before, deferred, activity, now, canRead, turns) : undefined
    if (!pickups || (state.seeded && !listed.untouched)) recordEvents(state, recorded, deferred, now, desk, pickups, drain, releases, lapses)
    // Check draft holds and offers before an issue can carry the same draft to a second writer.
    if (progress.deferDrafts) progress.draftListing = listed
    const unread = progress.deferDrafts ? null : await readDrafts(api, drain, state, listed, now, remaining, canRead)
    if (drain.claimAs) {
      const affordable = () => {
        if (!canRead()) throw READ_PAUSE
        return canSpend(api, state, now)
      }
      await includeClaims(api, drain, state, previous, deferred, now, desk, affordable,
        (open, lapse) => verifyLapses(api, drain, state, open, now, lapse, canRead, deferred))
      state.history = state.history.slice(-HISTORY)
      const spare = remaining() - 2 * CHECKPOINT_MS
      if (spare > 0) await checkPulls(api, drain, state, now, () => canSpend(api, state, now), Math.min(spare, PULL_ANSWER_MS))
    }
    if (!pickups) state.claimOwner = claimOwner(drain)
    if (!listed.untouched || deferred.length) {
      if (drain.causeOfferSeconds || pickups || drain.useGhToken) observation = causeObservation(listed, [...deferred, ...activity])
      // The tag of the list is kept only once every change in it is recorded: a failed poll, or an issue left for the next one, asks for the same list again, never a 304 for it.
      if (deferred.length > 0) delete state.etag
      else if (listed.newEtag) state.etag = listed.etag
      if (deferred.length > 0) {
        if (pickups) delete state.syncedAt
        const refusal = drain.useGhToken && deferred.find(item => item.code === "drains_gh_token_refused")
        const examples = refusal && !deferred.slice(0, 3).includes(refusal) ? [...deferred.slice(0, 2), refusal] : deferred.slice(0, 3)
        const shown = examples.map((item) => `#${item.number} (${item.message})`).join(", ")
        left = { message: `Wait for the next poll: ${deferred.length} issue(s) were left for it: ${shown}${deferred.length > 3 ? ", …" : ""}`, code: "drains_issues_deferred" }
        const specific = refusal?.code ?? deferred.find((item) => item.code)?.code
        if (specific) left.code = specific
      }
    } else if (drain.causeOfferSeconds || pickups || drain.useGhToken) observation = { cycle: "unchanged" }
    if (activity.length && !left) {
      left = { message: `Check #${activity[0].number} before taking it. ${activity[0].message}`, code: "drains_claim_unverified" }
      if (isText(activity[0].code)) left.code = activity[0].code
    }
    if (unread && (!left || unread.code === "drains_gh_token_refused")) left = { message: unread.message, code: unread.code }
    if (!state.refresh && (!pickups || state.seeded)) state.lastOkAt = new Date(now).toISOString()
    delete state.lastError
    delete state.lastErrorCode
    if (left) {
      state.lastError = left.message
      state.lastErrorCode = left.code
    }
    if (!pickups) {
      state.leftovers = leftoversOf(state, deferred)
      if (!state.leftovers.length) delete state.leftovers
    }
    progress.unread = [...deferred, ...activity].map(item => item.number)
  } catch (error) {
    if (progress.refresh) keepInventory(state, progress, now, desk)
    else if (started) keepUntold(state, started, found)
    // The listing may have moved on past a draft this poll never reached.
    delete state.drafts?.syncedAt
    failedPoll(drain, state, error)
    // A failed second pass must not replace a successful first listing with a later one.
    if (pickups && !state.seeded && state.seedRemaining && state.seedWindow) observation = { cycle: "failed" }
  }
  finishPoll(state, api, now)
  return observation
}

const READ_STATE = ["login", "loginAccount", "loginEpoch", "loginAt", "claimRefs", "scans", "scanTurn"]

/** After a failed poll: as if it hadn't run, so the next one finds the same news again. An issue first seen without news keeps its marker, or what follows on it would be lost. */
function keepUntold(state, started, found) {
  // Anything but "new issue" that a first sight told stays pending, because the marker it leaves can't tell it again.
  const first = found.filter(event => !started.seen[event.number])
  const kept = first.filter(event => event.why !== "new issue").map(event => ({ ...event, ...(event.why === CARRY ? { firstClaim: true } : {}), waitForRead: true }))
  const untold = new Set(first.filter(event => event.why === "new issue").map(event => String(event.number)))
  const quiet = Object.entries(state.seen).filter(([key]) => !started.seen[key] && !untold.has(key))
  const seen = { ...started.seen, ...Object.fromEntries(quiet) }
  for (const key of Object.keys(state)) if (!READ_STATE.includes(key)) delete state[key]
  for (const key of Object.keys(started)) if (!READ_STATE.includes(key)) state[key] = started[key]
  state.seen = seen
  state.pending.push(...kept)
}

function keepInventory(state, progress, now, desk) {
  state.refresh = progress.refresh
  delete state.etag
  if (progress.original) {
    // No new assignment, pending delivery or claim can use a partial ownership check.
    state.seen = { ...progress.original }
    const pending = new Set([...state.pending, ...progress.recorded].filter(event => !reviewOnly(event)).map(event => event.number))
    for (const [key, marker] of Object.entries(progress.completed)) {
      if (pending.has(Number(key)) || releasedWork(marker) || releasedWork(state.seen[key]) || marker.claim || state.seen[key]?.claim) {
        delete progress.completed[key]
        state.refresh.done[key] = false
      }
    }
  }
  Object.assign(state.seen, progress.completed)
  for (const key of Object.keys(progress.completed)) delete state.scans?.[key]
  state.openCount = Object.values(state.seen).filter(marker => marker.goneAt === undefined).length
  // Ordinary news is durable with its marker. A review still needs a successful read.
  if (!progress.original) recordEvents(state, progress.recorded, Object.keys(state.seen).map(key => ({ number: Number(key) })), now, desk)
}

function failedPoll(drain, state, error) {
  const needsRead = event => hasReview(event) || event.carryOn || pickupOffer(event) ||
    (drain.claimAs && (event.why === "new issue" || error.status === 401 || error.code === "drains_gh_token_refused"))
  if (!drain.pickupJournal && state.pending.some(needsRead)) {
    // Each needs a fresh read before it's offered. Releases get one on every poll; the rest are read by number.
    state.leftovers = [...new Set([...(state.leftovers ?? []), ...state.pending.filter(event => needsRead(event) && !event.released).map(event => event.number)])]
    state.pending = state.pending.map(event => needsRead(event) ? { ...event, waitForRead: true } : event)
  }
  noteError(state, error)
}

function noteError(state, error) {
  state.lastError = error.message
  if (typeof error.code === "string") state.lastErrorCode = error.code
  else delete state.lastErrorCode
}

function finishPoll(state, api, now) {
  const quota = api?.quota?.()
  if (quota) state.quota = lowerQuota(state.quota, quota, now)
  const graphqlQuota = api?.graphqlQuota?.()
  if (graphqlQuota) state.graphqlQuota = graphqlQuota
  state.calls = api?.calls?.() ?? { total: 0, notModified: 0 }
  delete state.hold
  delete state.tokenPause
  if (api?.tokenPause) state.tokenPause = api.tokenPause
  state.lastPollAt = new Date(now).toISOString()
}

const lastEdit = added => added.filter(edit => !botEdit(edit)).map(edit => edit.editedAt).sort().at(-1)

/** Whether whoever made a mention already had the issue, by its assignments. In the same second nothing says which came first, so the mention counts. */
const hadIssue = (events, { actor, created_at: at }) => {
  const since = ({ created_at: time }) => Date.parse(time) - Date.parse(at)
  const turns = events.filter(event => ["assigned", "unassigned"].includes(event.event) && isText(actor?.login) && sameLogin(event.assignee, actor.login) && since(event) <= 0)
    .sort((a, b) => since(a) - since(b) || a.id - b.id)
  return turns.at(-1)?.event === "assigned" && since(turns.at(-1)) < 0
}

// The first reason is for the worker. All meaningful differences, bound to the previous observation, identify the admission.
async function pickupChanges(api, repo, issue, before, marker, rules, evidence) {
  if (!before && filedByDrain(issue)) return null
  const changes = []
  if (!before) changes.push(["new issue", marker.digest, lastEdit(evidence.added) ?? issue.created_at])
  else if (before.digest !== marker.digest) {
    const title = !sameIssueTitle(before, issue.title)
    if (!title && !evidence.added.length) {
      throw Object.assign(new Error(`Wait for GitHub to return the edits behind the change to #${issue.number}.`), { code: "drains_edit_revision_changed" })
    }
    const human = evidence.added.filter(edit => !botEdit(edit)).map(edit => edit.id).sort()
    if (title || human.length) changes.push(["title or body edited", marker.digest, title ? issue.updated_at : lastEdit(evidence.added), human])
  }
  const tail = { exhausted: true, list: evidence.comments }
  for (const comment of evidence.changes) {
    if (ownStatus(comment, api.login, rules.claimAs) || takesIssue(rules, comment) || ignoredComment(comment, rules.comments) ||
        (isBot(comment) && (comment.body.includes(DRAIN_STATUS_MARKER) ||
          (!before?.snapshot?.comments[comment.id] && await repeatsPrevious(api, repo, issue, comment, tail))))) continue
    changes.push([`comment ${comment.id} by ${comment.user.login}`, marker.snapshot.comments[comment.id], comment.updated_at])
  }
  for (const event of evidence.newEvents) {
    const why = newsEvent(event, rules, [], api.login, Date.parse(issue.created_at), evidence.fieldChanges?.has(event.id))
    if (why) changes.push([why, event.id, event.created_at])
  }
  for (const event of evidence.newReferences) {
    // Whoever has the issue mentions it in their own pull request and in what they file on the way.
    if (hadIssue(evidence.events, event)) continue
    if (await selfCaused(api, repo, issue, event, evidence.comments, tail, rules.claimAs)) continue
    const source = event.source.issue
    changes.push([`cross-reference from ${source.repository_url?.replace(/^.*\/repos\//u, "") ?? repo}#${source.number}`, source.id, event.created_at, event.created_at])
  }
  if (!changes.length) return null
  // A claim made after the newest of these covers them all. A new title has no time of its own.
  const times = changes.map(([, , at]) => at)
  rules.newsAt.set(issue.number, isoSeconds(Math.max(...times.map(at => Date.parse(at)))))
  return pickupReason(before?.change, marker, changes.map(([why, id, , ...rest]) => [why, id, ...rest]))
}

function pickupReason(previousChange, marker, changes) {
  if (!changes.length) return null
  marker.change = createHash("sha256").update(JSON.stringify([marker.snapshot.issueId, previousChange, changes.map(item => JSON.stringify(item)).sort()])).digest("hex")
  return changes[0][0]
}

function seedUnknown(current, snapshot) {
  const held = current && { updatedAt: current.updatedAt, titleHash: current.titleHash, digest: current.digest, snapshot }
  return Object.assign(new Error("Check the issue history against the initial listing before continuing pickup. The intervening changes cannot be separated."), { code: "drains_seed_history_unknown", held })
}

// A row's update time is not the time we saw it. Events in the server observation interval need independent evidence.
function sinceSeed(seed, evidence, rules, current, window) {
  const from = Date.parse(window.from)
  const through = Date.parse(window.through)
  const later = value => Date.parse(value) > through
  const tiedToRead = value => Date.parse(value) >= from && Date.parse(value) <= through
  const hold = () => seedUnknown(current, evidence.snapshot)
  const added = evidence.added.filter(edit => Date.parse(edit.editedAt) >= from)
  if (added.length === PAGE) throw hold()
  if (seed.digest !== current.digest && seed.titleHash === current.titleHash &&
      (added.some(edit => tiedToRead(edit.editedAt) && !botEdit(edit)) || (!added.length && tiedToRead(seed.updatedAt)))) throw hold()
  const earlier = evidence.comments.filter(comment => Date.parse(comment.created_at) < from).length
  const tied = evidence.comments.filter(comment => tiedToRead(comment.created_at)).length
  if (seed.comments < earlier || evidence.comments.some(comment =>
    !validTime(comment.created_at) || beforeTime(comment.updated_at, comment.created_at))) throw seedUnknown()
  // A complete list cannot restore deleted replies or place a partial group of tied replies before the listing.
  if (seed.comments !== earlier && seed.comments !== earlier + tied) throw hold()
  const changes = evidence.comments.filter(comment => {
    if (!seed.comments || later(comment.created_at) || (tiedToRead(comment.created_at) && seed.comments === earlier)) return true
    if (ownStatus(comment, rules.account, rules.claimAs) || ignoredComment(comment, rules.comments) ||
        (isBot(comment) && comment.body.includes(DRAIN_STATUS_MARKER))) return false
    if (tiedToRead(comment.updated_at)) throw hold()
    if (!later(comment.updated_at)) return false
    if (isBot(comment)) throw hold()
    return true
  })
  const fieldChanges = new Set()
  const pending = new Set()
  for (const field of ["labels", "assignees"]) {
    for (const key of [...seed[field], ...current[field]]) {
      if (seed[field].includes(key) !== current[field].includes(key)) pending.add(`${field}:${key}`)
    }
  }
  const newEvents = evidence.newEvents.filter(event => {
    if (Date.parse(event.created_at) < from) return false
    if (event.event === "reopened" || event.event === "closed") {
      if (tiedToRead(event.created_at)) throw hold()
      return true
    }
    const label = event.event === "labeled" || event.event === "unlabeled"
    const value = label ? event.label?.name : event.assignee?.login
    if (!value) throw seedUnknown()
    const key = seedField(value)
    const field = label ? "labels" : "assignees"
    const present = current[field].includes(key)
    const matches = present === ["labeled", "assigned"].includes(event.event)
    if (matches && pending.delete(`${field}:${key}`)) fieldChanges.add(event.id)
    if (later(event.created_at)) return true
    if (!matches && !isDrainLabel(event)) throw hold()
    return fieldChanges.has(event.id)
  })
  if (pending.size) throw seedUnknown()
  if (evidence.newReferences.some(event => tiedToRead(event.created_at))) throw hold()
  return {
    ...evidence, changes, added, newEvents, fieldChanges,
    newReferences: evidence.newReferences.filter(event => later(event.created_at)),
  }
}

async function inspectPickup(api, drain, state, item, rules, seen, now) {
  const { key, before, missing, seed } = item
  const { repo } = drain
  const issue = missing ? (await api.get(`/repos/${repo}/issues/${key}`)).body : item.issue
  if (issue?.number !== item.issue.number || (seed && seed.id !== issue.id) || (missing && issue.state !== "closed") || beforeTime(issue.updated_at, (before ?? seed)?.updatedAt)) {
    throw Object.assign(new Error(`Wait for GitHub to return the current revision of #${key}, then run drains poll again.`), { code: "drains_pickup_stale" })
  }
  const affordable = () => canSpend(api, state, now) && !quotaHold(api.quota?.(), null, now)
  const evidence = await pickupSnapshot(api, repo, issue, before, affordable, comment => isBot(comment) ? repeatableText(comment.body) : undefined)
  const queued = before?.pickupNews
  const marker = {
    updatedAt: issue.updated_at, title: issue.title, digest: digestOf(issue, drain.ignoredBodyTrailers ?? []),
    snapshot: evidence.snapshot, lookAgain: issueWaits(issue, evidence.comments, api.login, before?.lookAgain),
    ...(before?.change && { change: before.change }),
    ...(before?.pickupWorkers && { pickupWorkers: before.pickupWorkers }),
    ...(before?.priorClaim && { priorClaim: before.priorClaim }),
  }
  let why = null
  if (issue.state === "closed") marker.goneAt = before?.goneAt ?? now
  else if (seed?.unlisted || (state.seeded && !before && !beforeTime(state.seedWindow.through, issue.created_at))) {
    // An old issue omitted from the first list is not a new arrival. A later reopen is evidence in either phase.
    const reopens = evidence.newEvents.filter(event => event.event === "reopened" && beforeTime(state.seedWindow.through, event.created_at))
    if (!reopens.length && !beforeTime(issue.updated_at, state.seedWindow.from)) throw seedUnknown(seed && seedRevision(issue, marker.digest), marker.snapshot)
    why = pickupReason(before?.change, marker, reopens.map(event => ["reopened", event.id]))
  } else if (state.seeded) {
    why = await pickupChanges(api, repo, issue, queued ? { ...before, change: queued.change } : before, marker, rules, evidence)
    if (!why && queued) {
      marker.change = queued.change
      why = queued.why
    }
    if (!why && before?.seedPending) why = "changed during initial inventory"
  } else {
    const current = seedRevision(issue, marker.digest)
    why = await pickupChanges(api, repo, issue, seed, marker, rules, sinceSeed(seed, evidence, rules, current, state.seedWindow))
  }
  if (why && seed) marker.seedPending = true
  // A receipt may settle the previous admission in the very read that brings the next change.
  const pickup = rules.pickups[key]
  const unconfirmed = pickup?.status === "unconfirmed"
  const reviews = unconfirmed ? pickup.lookAgain : pickup?.lookAgain?.filter(time => state.reviewOffers?.[key]?.[time] === undefined)
  if (unconfirmed || reviews?.length) {
    // A legacy confirmation must predate the snapshot that recorded it. Later edits cannot reset the clock.
    const confirmedAt = readPickupReceipt(pickup, evidence.comments, api.login, Math.min(now, Date.parse(before?.updatedAt)))
    // If the original comment is gone, allow one turn from this verified read without changing the receipt.
    const retryFrom = confirmedAt ?? (unconfirmed ? undefined : now)
    if (retryFrom !== undefined && reviews?.length) recordReviewOffer(state, key, reviews, retryFrom)
  }
  if (!isFencedPickup(pickup) && !pickup?.ancestorReceipt && pickup?.dispatchChange &&
      before?.pickupNews?.change === pickup.dispatchChange && marker.change === pickup.dispatchChange) {
    marker.change = before.change
    why = null
  }
  if (pickup?.status !== "unconfirmed" && pickup?.dispatchReviews) {
    if (!pickup.ancestorReceipt) {
      const live = liveReviews(pickup.dispatchReviews, marker.lookAgain)
      const times = live.filter(item => !validHoldKey(item))
      if (times.length) {
        state.reviewed ??= {}
        state.reviewed[key] = [...new Set([...(state.reviewed[key] ?? []), ...times])]
        recordReviewOffer(state, key, times, now)
      }
      for (const part of marker.lookAgain.holds ?? []) {
        if (live.includes(part.key)) part.offered = true
      }
    }
    delete pickup.dispatchReviews
  }
  // Verify new activity now, but carry it to the successor (or past a marked reply), not to a parallel worker.
  if (isFencedPickup(pickup)) {
    if (why) marker.pickupNews = pickupNews(marker.change, why)
    else if (queued) marker.pickupNews = queued
    marker.change = before.change
    why = null
  }
  // A peer cannot tell whether the winner released the hold for review.
  // Leave the change unread for the winner, without delaying other issues.
  if (marker.goneAt === undefined && !isFencedPickup(pickup) && holdDelivery(state.pickupAttempts?.[key], pickup) === "unknown") {
    const outstanding = reviewKeys(pickup)
    const live = liveReviews(outstanding, marker.lookAgain)
    if ((why || live.length !== outstanding.length) && live.some(validHoldKey)) {
      throw Object.assign(new Error(`Run drains poll on the winning observer to check the pending hold pickup for #${key}.`), { code: "drains_issues_deferred" })
    }
  }
  seen[key] = marker
  return why
}

/** Freeze membership at the first listing. Only unread members can still be part of the baseline. */
async function seedPickups(api, drain, state, issues, rules, now, canRead) {
  const listed = new Map(issues.filter(issue => !issue.pull_request).map(issue => [String(issue.number), issue]))
  const project = issue => seedRevision(issue, digestOf(issue, drain.ignoredBodyTrailers ?? []))
  const remaining = state.seedRemaining
  const seen = { ...state.seen }
  for (const [key, issue] of listed) {
    if (seen[key] || remaining[key] || beforeTime(state.seedWindow.through, issue.created_at)) continue
    const revision = project(issue)
    if (!beforeTime(issue.updated_at, state.seedWindow.from)) revision.unlisted = true
    remaining[key] = revision
  }
  const completed = new Map()
  const deferred = []
  let held
  for (const [key, revision] of Object.entries(remaining)) {
    const number = Number(key)
    const issue = listed.get(key)
    if (!held && !canRead()) held = READ_PAUSE
    if (!held) {
      try {
        if (revision.held) throw seedUnknown()
        const why = await inspectPickup(api, drain, state, { key, seed: revision, issue: issue ?? { number }, missing: !issue }, rules, seen, now)
        completed.set(key, why)
        delete remaining[key]
        continue
      } catch (error) {
        if (error.code === "drains_seed_history_unknown" && error.held) remaining[key] = { ...revision, held: error.held }
        if (error.code !== "drains_rate_limited" && !error.rateLimited) {
          deferred.push({ number, message: error.message, code: error.code })
          continue
        }
        held = error
      }
    }
    deferred.push({ number, message: held.message, code: held.code })
  }
  state.seen = seen
  state.openCount = listed.size
  if (deferred.length) state.seedRemaining = remaining
  else {
    delete state.seedRemaining
    state.seeded = true
  }
  return { completed, deferred }
}

function distinctComments(replies, since) {
  return new Set(replies.filter(c => Number.isSafeInteger(c.id) && c.id > 0 && (!since || beforeTime(since, c.created_at))).map(c => c.id)).size
}

// Asked again whenever claims are judged, after the issues were listed, so a claim is never newer here than its assignment.
// GitHub answers 304 at no cost while no claim in the repository has changed.
async function claimRefs(api, drain, state, now) {
  const known = state.claimRefs ?? { refs: {} }
  // One hung read can take most of a poll's time, so a drain without a name asks once.
  if (known.askedAt === now) return known
  const read = await (drain.claimAs ? api.claimRefs(drain.repo, known.etag) : promptList(api, drain.repo, known.etag)).catch(error => {
    // A refusal can last, and claims in comments still count. The last list stands, and each wake and `status` say it does.
    if (!error.rateLimited && [403, 404].includes(error.status)) return { ...known, unlisted: error.message }
    // A drain without a name holds no claim to protect, so its news doesn't wait for the list.
    if (drain.claimAs || error.code === "drains_gh_token_refused") throw error
    return { ...known, unlisted: error.message, askedAt: now }
  })
  state.claimRefs = read.notModified ? { refs: known.refs, etag: known.etag } : read
  return state.claimRefs
}

async function promptList(api, repo, etag) {
  const stop = new AbortController()
  let timer
  const slow = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(Object.assign(new Error(`Wait for the next poll: GitHub took more than ${LIST_ANSWER_MS / 1000} seconds to list them`), { code: "drains_claims_slow" }))
      stop.abort()
    }, LIST_ANSWER_MS)
  })
  try {
    return await Promise.race([slow, api.claimRefs(repo, etag, stop.signal)])
  } finally {
    clearTimeout(timer)
  }
}

/** The marker of a new issue whose claims in git aren't read yet. What people write on it from here on is still news. */
const unreadAtFirstSight = (marker, ref, known) => ({ ...marker, claimed: true, claimUnread: true, unjudged: { claims: ref, since: marker.updatedAt, known } })

/** The issues with a claim commit this poll didn't know of when it judged them. Nothing it found on them is offered until those claims are read. */
function holdNewClaims({ had, claims, read, state }) {
  const held = new Set()
  for (const [key, marker] of Object.entries(state.seen)) {
    if (marker.goneAt !== undefined || read.refs[key] === claims.refs[key] || !claimsMoved(read, key, marker)) continue
    const number = Number(key)
    held.add(number)
    if (had.seen[key] || !state.pending.some(event => event.number === number)) continue
    // It was told as new, so it's judged again as of now.
    const others = event => event.number !== number
    const ended = new Set(state.pending.filter(event => event.number === number).flatMap(event => event.endedHolds ?? []))
    state.seen[key] = unreadAtFirstSight(marker, read.refs[key], false)
    if (ended.size && marker.lookAgain) state.seen[key].lookAgain = {
      ...marker.lookAgain,
      holds: marker.lookAgain.holds.map(part => ended.has(part.key) ? { ...part, offered: false } : part),
    }
    state.pending = state.pending.filter(others)
    state.history = state.history.filter(others)
    delete state.reviewed?.[key]
  }
  state.pending = state.pending.map(event => event.released && held.has(event.number) ? { ...event, waitForRead: true } : event)
  return held
}

async function recordChanges(api, drain, state, { full, issues, prior, deferred = [] }, { now, pickups, supplement, releaseCheck, page, canRead, progress }) {
  const trailers = drain.ignoredBodyTrailers ?? []
  const ignored = trailers.join(",")
  const labels = (drain.ignoredLabels ?? []).map((name) => name.toLowerCase())
  const quiet = (drain.ignoreComments ?? []).map(({ author, match }) => ({ author: author.toLowerCase(), match: match === undefined ? null : new RegExp(match, "u") }))
  const rules = { newsAt: new Map(), pickups, account: api.login, claimAs: drain.claimAs, labels, comments: quiet, patterns: (drain.ignoreLabels ?? []).map((pattern) => new RegExp(pattern, "iu")), turns: (state.turns ?? []).map((at) => Date.parse(at)).filter(Number.isFinite) }
  const seed = pickups && !state.seeded ? await seedPickups(api, drain, state, issues, rules, now, canRead) : null
  if (seed?.deferred.length) return seed
  const listing = pickups ? { refs: {} } : await claimRefs(api, drain, state, now)
  const { refs, unlisted } = listing
  // What an earlier poll left may have been left before the polling account changed, so its comments are read whole.
  const left = new Set(state.leftovers)
  const seen = full ? {} : { ...state.seen }
  const recorded = progress?.recorded ?? []
  const recording = recorded.length
  const order = new Map(issues.map((issue, index) => [issue.number, index]))
  const refresh = progress?.refresh
  const complete = key => {
    if (!refresh) return
    refresh.done[key] = true
    progress.completed[key] = seen[key]
  }
  const todo = []
  let held = null
  let cursor = state.cursor ?? ""
  for (const issue of issues) {
    if (!full && issue.updated_at > cursor) cursor = issue.updated_at
    if (issue.pull_request) continue
    const key = String(issue.number)
    const before = seenIssue(state.seen[key])
    if (pickups) {
      if (full && issue.updated_at > cursor) cursor = issue.updated_at
      // Recheck the earlier windows against their original snapshots, and treat arrivals as new.
      if (seed?.completed.has(key)) {
        const why = seed.completed.get(key)
        if (why) recorded.push({ number: issue.number, title: issue.title, updatedAt: issue.updated_at, seenAt: new Date(now).toISOString(), ...(rules.newsAt.has(issue.number) && { newsAt: rules.newsAt.get(issue.number) }), why })
        delete before.seedPending
        seen[key] = before
      } else if (before || issue.state !== "closed") todo.push({ issue, key, before })
      continue
    }
    if (prior?.has(issue)) {
      if (before) seen[key] = before
      if (issue.updated_at > cursor) cursor = issue.updated_at
      continue
    }
    if (issue.state === "closed") {
      if (before) {
        seen[key] = { ...before, goneAt: before.goneAt ?? now }
        if (refresh) progress.completed[key] = seen[key]
      }
      if (refresh) delete refresh.done[key]
      delete state.scans?.[key]
      continue
    }
    if (full && issue.updated_at > cursor) cursor = issue.updated_at
    const digest = digestOf(issue, trailers)
    const moved = claimsMoved(listing, key, before)
    if (refresh?.done[key] && !moved && (beforeTime(issue.updated_at, before.updatedAt) ||
        (before.updatedAt === issue.updated_at && before.digest === digest && (before.lookAgain.count ?? 0) === (issue.comments ?? 0)))) {
      seen[key] = before
      continue
    }
    if (refresh) refresh.done[key] = false
    seen[key] = { updatedAt: issue.updated_at, digest, title: issue.title, ...(ignored ? { ignored } : {}), ...(before?.edits && before.digest === digest ? { edits: before.edits } : {}) }
    if (before?.notifiedHandoffs) seen[key].notifiedHandoffs = before.notifiedHandoffs
    if (before?.notifiedMerges) seen[key].notifiedMerges = before.notifiedMerges
    if (before?.notifiedLapse) seen[key].notifiedLapse = before.notifiedLapse
    if (typeof before?.pull === "string") seen[key].pull = before.pull
    if (before?.dailyOffer) seen[key].dailyOffer = before.dailyOffer
    // To a drain without a name, a claim commit is no news in itself.
    const baseline = !state.seeded || (before?.updatedAt === issue.updated_at && !(moved && (drain.claimAs || before.unjudged)))
    // Timestamps and counts cannot distinguish an in-place comment edit in the same second.
    // Recheck listed comments even on a refresh. A 304 still skips this path entirely.
    // An uncounted listing establishes no same-second boundary. A count of zero establishes an empty one.
    if (issue.comments === undefined) seen[key].readAhead = null
    if (issue.comments === 0) seen[key].readAhead = {}
    if (baseline && !issue.comments && !refs[key] && !before?.quietHandoff) {
      seen[key].lookAgain = issueWaits(issue, [], api.login, before?.lookAgain)
      if (drain.claimAs) seen[key].issueHeld = readIssuePickup(drain, issue, [], seen[key].lookAgain).reason === "on hold"
      complete(key)
      continue
    }
    // A body that changed is news unless bots alone edited it, whoever created the issue.
    const bodyChanged = !baseline && Boolean(before?.digest) && (before.ignored ?? "") === ignored && before.digest !== digest
    // A record from before titles were kept cannot show the title is unchanged, so its first changed poll is news as it always was.
    const edited = bodyChanged && before.title !== issue.title ? "title or body edited" : null
    todo.push({ issue, key, before, baseline, edited, scan: bodyChanged && !edited })
  }
  if (pickups && full) {
    const present = new Set(issues.filter(issue => !issue.pull_request).map(issue => String(issue.number)))
    for (const [key, before] of Object.entries(state.seen)) {
      if (!present.has(key) && (before.goneAt === undefined || pickups[key]?.status === "unconfirmed")) {
        todo.push({ issue: { number: Number(key), updated_at: before.updatedAt }, key, before, missing: true })
      }
    }
  }
  // After seeding, even a verified member needs a fresh read to qualify for an offer. Rotate long rechecks so the same prefix cannot use every turn.
  if (pickups && state.nextPickup) {
    const start = todo.findIndex(item => item.key === state.nextPickup)
    if (start > 0) todo.push(...todo.splice(0, start))
    delete state.nextPickup
  }
  let releaseTurn = true
  const laterReleases = new Set()
  if (state.nextRelease !== undefined && !todo.some(item => item.issue.number === state.nextRelease && item.before?.released) &&
      !releasedWork(seen[state.nextRelease])) delete state.nextRelease
  if (!pickups && !releaseCheck && todo.some(item => item.before?.released)) {
    const releases = todo.filter(item => item.before?.released)
    const start = releases.findIndex(item => item.issue.number === state.nextRelease)
    if (start > 0) {
      for (const item of releases.slice(0, start)) laterReleases.add(item.issue.number)
      releases.push(...releases.splice(0, start))
    }
    releaseTurn = state.nextRelease === undefined || start >= 0
    if (start >= 0) delete state.nextRelease
    todo.splice(0, todo.length, ...todo.filter(item => !item.before?.released), ...releases)
  }
  const verdicts = pickups ? new Map() : await attribute(api, drain, state, todo.filter((item) => item.scan), now, supplement, canRead, deferred)
  const needsNews = item => !item.baseline && item.before && !item.edited && verdicts.get(item.issue.number)?.kind !== "news"
  const reads = pickups ? [] : todo.filter(item => verdicts.get(item.issue.number)?.kind !== "deferred" && (item.issue.comments > 0 || needsNews(item)))
  // Finish each GraphQL batch before requesting the next. A timeout must not discard earlier answers.
  let view = api
  let nextRead = 0
  let kept = new Map()
  let keptThrough = 0
  let paused = false
  const leave = ({ issue, key, before, baseline, heldBack }, error) => {
    // This issue's marker stays where it was, so the next poll judges the same change again; the others go on.
    if (before) seen[key] = before
    else if (heldBack) seen[key] = heldBack
    else if (!baseline) delete seen[key]
    deferred.push({ number: issue.number, message: error.message, code: error.code })
    if (!held || issue.updated_at < held) held = issue.updated_at
  }
  const canJudge = pickups || page || (refresh && !supplement) || !state.seeded ? null : canRead.judging
  canJudge?.begin()
  for (const [index, item] of todo.entries()) {
    const { issue, key, before } = item
    // A page of a listing saves each issue it finishes, and the first listing has to read them all. Any other read stops while there's still time to save.
    paused ||= Boolean(canJudge) && !canJudge()
    if (paused) {
      leave(item, READ_PAUSE)
      continue
    }
    if (!pickups && index === keptThrough) {
      const batch = todo.slice(index, index + NEWS_BATCH)
      keptThrough += batch.length
      const numbers = batch.filter(({ key }) => refs[key]).map(({ issue }) => issue.number)
      kept = numbers.length ? await api.keptClaims(drain.repo, numbers, () => canSpend(api, state, now), Boolean(unlisted)) : new Map()
    }
    if (!pickups && before?.released && (!releaseTurn || laterReleases.has(issue.number) || !canRead(4))) {
      if (!laterReleases.has(issue.number)) state.nextRelease ??= issue.number
      seen[key] = before
      deferred.push({ number: issue.number, message: READ_PAUSE.message, code: READ_PAUSE.code })
      if (!held || issue.updated_at < held) held = issue.updated_at
      continue
    }
    if (item === reads[nextRead]) {
      const batch = reads.slice(nextRead, nextRead + NEWS_BATCH)
      nextRead += batch.length
      // GraphQL excludes the cutoff second, so start a second before the REST window.
      view = await newsView(api, drain.repo, batch.map(({ issue, before }) => ({ number: issue.number, since: isoSeconds(Date.parse(before?.updatedAt ?? issue.updated_at) - CLAIM_SLACK_MS - 1000) })), () => canSpend(api, state, now))
    }
    // Unlike an unchanged issue, a changed pickup needs a second matching snapshot.
    const verdict = pickups && !canRead(2) ? READ_PAUSE : verdicts.get(issue.number)
    if (verdict === READ_PAUSE) state.nextPickup ??= key
    try {
      if (verdict?.kind === "deferred") throw Object.assign(new Error(verdict.message), { code: verdict.code })
      if (verdict?.kind === "news") item.edited = "title or body edited"
      if (verdict?.baseline) seen[key].edits = verdict.baseline
      let why
      if (pickups) why = await inspectPickup(api, drain, state, item, rules, seen, now)
      else {
        // Once a comment contains a wait, a deletion can only be distinguished from an untouched old
        // comment by reading the whole set. Otherwise the normal updated-comments window is sufficient.
        const previousCount = before?.lookAgain?.count ?? 0
        let whole = Boolean(drain.claimAs || before?.released || before?.quietHandoff || refs[key]) || left.has(issue.number) || item.baseline || !previousCount || !before.readAhead || before.lookAgain.replies || before.goneAt !== undefined || state.waitLogin !== api.login
        const since = whole && issue.comments > 0 ? ALL_COMMENTS_SINCE : before?.updatedAt
        let replies = issue.comments > 0 || (issue.comments === undefined && needsNews(item)) ? await view.comments(drain.repo, issue.number, since) : []
        // The update window includes the cutoff itself and edits of old comments. Only
        // distinct creations strictly after the cutoff prove growth without a full count.
        const growth = issue.comments - previousCount
        if (!whole && growth > 0 && distinctComments(replies, since) < growth) {
          replies = await view.comments(drain.repo, issue.number, ALL_COMMENTS_SINCE)
          whole = true
        }
        // Without a name of its own, a drain asks who has an issue only once a claim on it was released.
        const judgesClaims = () => drain.claimAs || before?.released || replies.some(reply => reply.body?.includes("<!-- ouro-claim-release:"))
        const claims = refs[key] || judgesClaims()
        const self = { ...drain, account: api.login }
        const partial = whole ? null : readIssuePickup(self, issue, replies, {})
        if (!whole && (claims || partial.drainWait || [...partial.notes].some(note => beforeTime(note.created_at, note.updated_at)))) {
          replies = await view.comments(drain.repo, issue.number, ALL_COMMENTS_SINCE)
          whole = true
        }
        const unreadClaim = claims && replies.some(reply => typeof reply.body !== "string" || (reply.user !== null && !isText(reply.user?.login)) || !validTime(reply.updated_at))
        // An uncounted news window can include later writes alongside current news. A claim or counted listing needs the whole set.
        // An unnamed drain checks its own edited status for a removed wait even if the issue clock never moved.
        const inWindow = replies.filter(reply => !validTime(reply.updated_at) || withinIssueTime(reply.updated_at, issue.updated_at) ||
          (!claims && ownStatus(reply, api.login, drain.claimAs) && beforeTime(reply.created_at, reply.updated_at) &&
            !issueWaits(issue, [reply], api.login).replies))
        const incompleteWindow = inWindow.length !== replies.length && (claims || issue.comments !== undefined || !inWindow.length)
        if (unreadClaim || incompleteWindow || (whole && issue.comments > 0 && (replies.length !== issue.comments || distinctComments(replies) !== issue.comments))) {
          throw Object.assign(new Error("Wait for GitHub to return all the issue comments on the next poll."), { code: "drains_comments_incomplete" })
        }
        replies = inWindow
        const previous = before?.lookAgain && before.readAhead === undefined && issue.comments > 0
          ? { ...before, readAhead: previousCommentTimes(before, replies, state.history ?? [], issue, drain.claimAs) } : before
        // A new comment can share the previous issue time. Keep the IDs at that boundary until it passes them.
        if (issue.comments > 0) {
          const readAhead = {}
          if (!whole) for (const [id, at] of Object.entries(before.readAhead)) {
            if (at >= issue.updated_at) readAhead[id] = at
          }
          for (const reply of replies) if (reply.updated_at >= issue.updated_at) readAhead[reply.id] = reply.updated_at
          seen[key].readAhead = readAhead
        }
        const comments = replies
        let unread = false
        let stale = false
        if (refs[key]) {
          const judged = claimsToJudge(listing, key, before, kept.get(issue.number))
          if (!judged && !before && !item.baseline) {
            item.heldBack = unreadAtFirstSight({ ...seen[key], lookAgain: issueWaits(issue, replies, api.login) }, refs[key], filedByDrain(issue))
            if (issue.comments > 0) item.heldBack.lookAgain.count = issue.comments
          }
          if (!judged) throw kept.refused ?? Object.assign(new Error("Wait for the next poll: GitHub did not say who has the issue."), { code: "drains_claims_unread" })
          replies = [...replies, ...judged.replies]
          Object.assign(seen[key], judged.marker)
          unread = judged.unread
          stale = judged.stale
          // While GitHub refuses the list, a claim can turn up in a read made for another reason.
          if (before && state.seeded && !unread && (before.unjudged || judged.replies.some(reply => reply.isNew))) item.baseline = false
        }
        const progressNotes = drainProgress(self, replies)
        const waitSources = progressNotes.size || before?.quietHandoff || before?.released || judgesClaims() && replies.some(reply => reply.body?.includes("<!-- ouro-claim-release:"))
          ? trustedIssueNotes(self, replies) : undefined
        seen[key].lookAgain = issueWaits(issue, replies, api.login, before?.lookAgain, waitSources)
        if (issue.comments > 0) seen[key].lookAgain.count = issue.comments
        if (unread) seen[key].claimed = true
        let source
        const pickup = readIssuePickup(self, issue, replies, seen[key].lookAgain)
        let relevant = Boolean(before?.quietHandoff && before.quietHandoff !== UNVERIFIED_HANDOFF) || pickup.drainWait
        if (!relevant && !seen[key].claimed && !replies.some(reply => reply.body?.includes("<!-- ouro-claim-release:")) &&
            whole && !seen[key].lookAgain.times) {
          // A worker can replace the only wait in place. A cold observer has no previous text;
          // the drain's removal of the waiting label after its edit is independent evidence.
          const editedNotes = [...pickup.notes].filter(note => beforeTime(note.created_at, note.updated_at))
          // Nothing on the issue or in those notes has changed since GitHub answered that no wait was removed.
          const revision = createHash("sha256").update(JSON.stringify([issue.updated_at, editedNotes.map(note => [note.id, note.updated_at])])).digest("hex").slice(0, 16)
          if (editedNotes.length && !seen[key].lookAgain.labels?.length && before?.noWaitRemoved === revision) {
            Object.assign(seen[key], { quietHandoff: UNVERIFIED_HANDOFF, noWaitRemoved: revision })
          } else if (editedNotes.length && !seen[key].lookAgain.labels?.length) {
            const since = editedNotes.reduce((at, note) => beforeTime(note.updated_at, at) ? note.updated_at : at, editedNotes[0].updated_at)
            const events = await view.issueEvents(drain.repo, issue.number, isoSeconds(Date.parse(since) - 1000))
            relevant = events.some(event => event.event === "unlabeled" && event.label?.name?.toLowerCase() === "waiting" &&
              isText(event.actor?.login) && editedNotes.some(note => event.actor.login.toLowerCase() === note.user?.login?.toLowerCase() &&
                validTime(event.created_at) && !beforeTime(event.created_at, note.updated_at)))
            if (!relevant) {
              seen[key].quietHandoff = UNVERIFIED_HANDOFF
              if (api.commentsRemovedWait) {
                // History can be unavailable independently of the readable current discussion.
                const removed = await api.commentsRemovedWait(editedNotes, () => canRead() && canSpend(api, state, now)).catch(error => {
                  if (["drains_graphql_failed", "drains_rate_limited"].includes(error.code) ||
                      (error.code === "drains_github_refused" && [403, 404].includes(error.status))) return undefined
                  throw error
                })
                relevant = removed === true
                // GitHub's times are whole seconds, so a change can still come in the one just read.
                if (removed === false && ![issue, ...editedNotes].some(({ updated_at }) => now - Date.parse(updated_at) < 2000)) seen[key].noWaitRemoved = revision
              }
            }
          }
        }
        if ((judgesClaims() || relevant) && pickup.releaseBodyCheck) {
          const page = await api.editPage(drain.repo, issue.number, { snapshot: true })
          if (!page || !validPage(page) || page.updatedAt !== issue.updated_at || page.body !== issue.body) {
            throw Object.assign(new Error("Check the body's stop and its edit history on the next poll before treating a lift as permission."), { code: "drains_issues_deferred" })
          }
          // With edits, the reporter alone cannot identify who imposed the body's current stop.
          if (page.total === 0 && page.edits.length === 0 && !page.hasMore && validTime(issue.created_at) && isText(issue.user?.login)) {
            source = { login: issue.user.login, at: issue.created_at }
          }
        }
        const current = source ? readIssuePickup(self, issue, replies, seen[key].lookAgain, source) : pickup
        if (judgesClaims()) {
          const { releaseBodyCheck, ...claim } = readClaim(self, issue, replies, seen[key].lookAgain, source)
          if (claim.peer !== undefined && issue.state === "open" && (!Array.isArray(issue.assignees) || issue.assignees.some(user => !isText(user?.login)))) {
            throw Object.assign(new Error("Check the issue's assignees before offering a lapsed claim."), { code: "drains_claim_unverified" })
          }
          if (claim.claim && current.held) relevant = true
          if (drain.claimAs) seen[key].issueHeld = current.reason === "on hold"
          // Somebody can have claimed the issue since the release, in a commit Desk couldn't read or doesn't know of.
          Object.assign(seen[key], claim, stale && claim.released ? { releaseHeld: true, releaseUnread: true } : {})
          // A corrected premature handoff may later be ready with the very same contents.
          if (claim.savedAt && !stale) delete seen[key].notifiedHandoffs
          if (drain.claimAs && claim.claimed) {
            seen[key].peer ??= null
            if (claim.peer) claim.peer.revision = peerRevision(issue, comments)
            if (claim.peer && (stale || unlisted)) claim.peer.unverified = true
            if (claim.peer && before?.peer?.id === claim.peer.id && before.peer.renewed === claim.peer.renewed &&
                JSON.stringify([before.peer.waits, before.peer.said]) === JSON.stringify([claim.peer.waits, claim.peer.said])) {
              claim.peer.due = Math.max(before.peer.due, claim.peer.due)
            }
          }
          if (claim.claim) seen[key].claimDiscussion = claimDiscussion(issue, comments)
        }
        if (seen[key].released) {
          const release = seen[key].released
          const same = before?.released?.id === release.id
          let assigned = same && before.releaseTaken
          // `gh ouro-pr release` comments first and unassigns after it, so whoever is still assigned may be the one who left. That
          // only holds the release for now (readClaim). The events say whether somebody was assigned after it.
          if (!assigned) {
            const assignments = (await view.issueEvents(drain.repo, issue.number, release.createdAt)).filter(event => event.event === "assigned")
            assigned = assignments.some(event => beforeTime(release.createdAt, event.created_at))
            const sameSecond = assignments.some(event => event.created_at === release.createdAt)
            // A release kept in git isn't on the timeline, so which came first can't be told. It's somebody's if they still have it.
            if (!assigned && sameSecond && !Number.isInteger(release.id)) assigned = issue.assignees?.length > 0
            else if (!assigned && sameSecond) {
              const timeline = await api.timeline(drain.repo, issue.number, isoSeconds(Date.parse(release.createdAt) - 1000))
              const index = timeline.findIndex(event => event.event === "commented" && event.id === release.id)
              if (index < 0) throw Object.assign(new Error("Check the release and assignment order on the next poll before offering this issue."), { code: "drains_issues_deferred" })
              assigned = timeline.slice(index + 1).some(event => event.event === "assigned")
            }
          }
          if (assigned) {
            seen[key].releaseTaken = true
            seen[key].releaseHeld = true
          }
        }
        // An issue whose claims couldn't be read at first sight is judged as of then, once they can be. What changed since is judged as on any other.
        const { unjudged } = before ?? {}
        const firstSight = !item.baseline && (!before || unjudged)
        const known = unjudged?.known || filedByDrain(issue)
        // Released work that is on hold is free, but not to be started: it's offered when the hold ends.
        const onHold = seen[key].releaseHeld && issue.assignees
        if (unjudged && !unread && !onHold && isFree(self, replies)) delete seen[key].claimed
        const lost = drain.claimAs && lostTo(self, replies)
        if (firstSight && !known && !seen[key].claimed) why = "new issue"
        else if (!item.baseline) {
          if (before) why = await changedByOthers(view, drain.repo, issue, previous, rules, item.edited, drain.claimAs ? replies : comments, Boolean(unjudged) && unread)
          if (firstSight && lost) why ??= saidBy(lost)
          if (firstSight && !known && offersNow(seen[key])) why ??= CARRY
        } else if (state.seeded && previous.lookAgain) {
          // A peer claiming an undelivered assignment withdraws it; a separate reply is still news.
          const retrying = state.pending.some(event => event.number === issue.number && event.why === "new issue")
          const fresh = comments.filter(reply => validTime(reply.created_at) && newComment(reply, previous) && (!retrying || isFree(self, [reply])))
          why = await commentNews(view, drain.repo, issue, rules, fresh, {})
        }
        if (relevant && !seen[key].released) {
          const incomplete = replies.some(reply => typeof reply.body !== "string" || !validTime(reply.updated_at))
          const reason = !whole || incomplete || unread || unlisted ? "claim or discussion not verified" : current.reason ??
            (seen[key].claimed ? "claim not verified" : undefined)
          if (!seen[key].claim || reason !== "claimed") seen[key].quietHandoff = reason ?? READY_PICKUP
          if (!reason && (before?.quietHandoff !== READY_PICKUP || state.pending.some(event => event.number === issue.number && event.why === READY_PICKUP))) {
            why = READY_PICKUP
          }
          if (current.held) {
            delete seen[key].claim
            if (why === CARRY) why = undefined
          }
        }
        if (unread && (unjudged || firstSight)) seen[key].unjudged = { claims: refs[key], since: issue.updated_at, ...unjudged, known: known || offersNow(seen[key]) }
      }
      if (why) recorded.push({ number: issue.number, title: issue.title, updatedAt: issue.updated_at, seenAt: new Date(now).toISOString(), ...(rules.newsAt.has(issue.number) && { newsAt: rules.newsAt.get(issue.number) }), why })
      complete(key)
    } catch (error) {
      leave(item, error)
    }
  }
  for (const [key, entry] of Object.entries(state.seen)) {
    const gone = seenIssue(entry)
    const goneAt = gone.goneAt ?? now
    if (full && !(key in seen) && now - goneAt < GONE_MS) seen[key] = { ...gone, goneAt }
  }
  state.seen = seen
  state.seeded = true
  state.openCount = Object.values(seen).filter((entry) => !seenIssue(entry).goneAt).length
  // A shared pickup finds what it left through the next delta. Any other drain keeps those issues by number.
  if (pickups && held && (!cursor || held < cursor)) cursor = held
  if (!supplement) {
    // A change can move into a page we already read. The next delta must overlap the start of the listing.
    if (state.refresh && cursor > isoSeconds(refresh.started)) cursor = isoSeconds(refresh.started)
    state.cursor = cursor || isoSeconds(now)
    if (full) state.syncedAt = new Date(now).toISOString()
  }
  const additions = recorded.splice(recording)
  additions.sort((a, b) => order.get(a.number) - order.get(b.number))
  recorded.push(...additions)
  return { recorded, deferred }
}

function recordEvents(state, recorded, deferred, now, desk, pickups, drain = {}, releases = new Map(), lapses = new Map()) {
  const order = new Map(state.pending.map((event, index) => [event.number, index]))
  const retryingRelease = state.pending.some(event => event.released)
  const left = new Set([...deferred.map(item => item.number), ...(state.reviewChecks ?? [])])
  const pending = new Map()
  for (let event of state.pending) {
    const marker = state.seen[event.number]
    if (!marker || marker.goneAt !== undefined) continue
    if (event.lapsed && event.lapsed !== lapses.get(event.number)) {
      // An unanswered read isn't a withdrawal. Keep a rejected wake's original id.
      if (drain.claimAs && event.why === LAPSED && (left.has(event.number) || (marker.peer?.id === event.lapsed && peerDue(marker, now)))) {
        pending.set(event.number, { ...event, waitForRead: true })
        continue
      }
      const { lapsed, ...rest } = event
      event = event.why === LAPSED ? remainingReview(rest) : rest
      if (!event) continue
    }
    if (event.released && (!releasedWork(marker) || event.released.id !== marker.released.id || event.released.at !== marker.released.at)) {
      const { released, ...rest } = event
      event = event.why === RELEASED ? remainingReview(rest) : rest
      if (!event) continue
    }
    if ((event.why === CARRY && !event.firstClaim) || (event.firstClaim && !offersNow(marker))) {
      event = remainingReview(event)
      if (!event) continue
    }
    if ((drain.claimAs || hasReview(event) || pickupOffer(event)) && left.has(event.number)) {
      pending.set(event.number, { ...event, waitForRead: true })
      continue
    }
    // Judged as a new issue once its claims can be read.
    const unjudged = { claims: marker.claimListed, since: marker.updatedAt, known: false }
    if (event.why === "new issue" && marker.claimed && !offersNow(marker)) {
      if (marker.claimUnread) marker.unjudged = unjudged
      event = remainingReview(event)
      if (!event) continue
    }
    delete event.waitForRead
    if (event.why === READY_PICKUP && marker.quietHandoff !== READY_PICKUP) {
      event = remainingReview(event)
      if (!event) continue
    }
    if (event.unanswered && marker.claimed) {
      if (marker.claimUnread) marker.unjudged = unjudged
      event = { ...event }
      delete event.unanswered
    }
    if (event.carryOn) {
      event = { ...event }
      delete event.carryOn
    }
    if (hasReview(event)) {
      const live = liveReviews(reviewKeys(event), marker.lookAgain)
      if (!live.length && reviewOnly(event)) continue
      setReviews(event, live)
    }
    pending.set(event.number, event)
  }
  const news = new Map(recorded.map(event => [event.number, event]))
  for (const [key, marker] of Object.entries(state.seen)) {
    const number = Number(key)
    if (left.has(number) || marker.goneAt !== undefined) continue
    if (isFencedPickup(pickups?.[key])) continue
    const due = dueReviews(drain, state, key, now, pickups)
    const prior = pickups?.[key]?.status === "unconfirmed" ? pickups[key] : undefined
    const outstanding = reviewKeys(prior)
    const live = liveReviews(outstanding, marker.lookAgain)
    const withdrawn = live.length !== outstanding.length
    if (!due.length && !withdrawn && !(live.length && news.has(number))) continue
    // A second reminder cannot supersede a still-unsaved hold pickup. The winner
    // retries its original receipt first; new deadlines and parts stay due.
    const delivery = holdDelivery(state.pickupAttempts?.[key], prior)
    if (delivery && delivery !== "offered" && !withdrawn && !news.has(number)) continue
    const times = due.filter(time => marker.lookAgain.times.includes(time))
    if (times.length) {
      // `reviewed` stays compatible with older observers. It means offered, not answered.
      state.reviewed ??= {}
      state.reviewed[key] = [...new Set([...(state.reviewed[key] ?? []), ...times])]
    }
    // News or a withdrawal invalidates the old token. Carry only live deadlines and still-unsaved parts.
    const reviews = [...new Set([...live.filter(key => delivery === "pending" || !validHoldKey(key)), ...due])]
    const ordinary = prior?.news ?? (prior && !hasReview(prior) ? "issue changed" : undefined)
    if (!reviews.length && !ordinary && !news.has(number)) {
      // Withdrawing a review fences its offer, not the last confirmed claimant.
      if (prior.priorClaim) marker.priorClaim = prior.priorClaim
      delete pickups[key]
      continue
    }
    const event = news.get(number) ?? { number, title: marker.title, updatedAt: marker.updatedAt, seenAt: new Date(now).toISOString(), why: ordinary ?? pending.get(number)?.why ?? REVIEW }
    // A receipt can settle the ordinary part of a rejected mixed draft without changing its times.
    if (pickups) pickupReason(marker.change, marker, [[REVIEW, reviews, event.why]])
    if (reviews.length) {
      setReviews(event, reviews)
      if (event.lookAgain) recordReviewOffer(state, key, event.lookAgain, now)
      if (event.endedHolds) {
        // A timeout can save the inventory without its pending wake. Leave that checkpoint unoffered.
        const holds = marker.lookAgain.holds.map(part => event.endedHolds.includes(part.key) ? { ...part, offered: true } : part)
        state.seen[key] = { ...marker, lookAgain: { ...marker.lookAgain, holds } }
      }
    }
    news.set(number, event)
  }
  for (const [number, id] of lapses) {
    const marker = state.seen[number]
    delete marker.quietHandoff
    const event = news.get(number) ?? pending.get(number)
    if (event) event.lapsed = id
    else news.set(number, { number, title: marker.title, updatedAt: marker.updatedAt, seenAt: new Date(now).toISOString(), why: LAPSED, lapsed: id })
  }
  for (const event of news.values()) {
    const prior = pending.get(event.number)
    if (prior && hasReview(prior)) setReviews(event, [...reviewKeys(prior), ...reviewKeys(event)])
    // Later news replaces a new issue nobody has answered yet, so the wake still has to offer it.
    if ((prior?.why === "new issue" || prior?.unanswered) && !state.seen[event.number].claimed) event.unanswered = true
    pending.delete(event.number)
  }
  if (!pickups) for (const [number, release] of releases) {
    const marker = state.seen[number]
    if (!releasedWork(marker) || left.has(number) || release.id !== marker.released.id || release.at !== marker.released.at || releaseRests(marker, now)) continue
    const event = news.get(number) ?? pending.get(number) ??
      { number, title: marker.title, updatedAt: marker.updatedAt, seenAt: new Date(now).toISOString(), why: RELEASED }
    event.released = marker.released
    delete event.waitForRead
    pending.delete(number)
    news.set(number, event)
  }
  state.pending = [...pending.values(), ...news.values()]
  if (!pickups) {
    markLocalOnly(state, state.pending)
    for (const event of state.pending) {
      const marker = state.seen[event.number]
      const savedAt = event.lapsed ? marker.peer?.savedAt : marker.savedAt
      if (savedAt) event.savedAt = savedAt
      else delete event.savedAt
      if (marker.quietHandoff && ![READY_PICKUP, UNVERIFIED_HANDOFF].includes(marker.quietHandoff) && !marker.claim) event.pickupHeld = marker.quietHandoff
      else if (marker.releaseHeld) event.pickupHeld = RELEASED_HELD
      else delete event.pickupHeld
    }
  }
  if (retryingRelease) state.pending.sort((a, b) => (order.get(a.number) ?? Infinity) - (order.get(b.number) ?? Infinity))
  state.history = [...(state.history ?? []), ...[...news.values()].map(event => desk ? { ...event, desk } : event)].slice(-HISTORY)
}

// An unread change may have withdrawn the wait. Keep its delivery pending without holding up siblings.
const deliverable = state => state.pending.filter(event => !event.waitForRead)

function span(ms) {
  const minutes = Math.max(0, Math.round(ms / 60_000))
  return minutes < 1 ? "under 1m" : minutes < 90 ? `${minutes}m` : `${Math.round(minutes / 60)}h`
}

function ago(iso, now) {
  const text = span(now - Date.parse(iso))
  return text === "under 1m" ? "just now" : `${text} ago`
}

// Only the alert history can follow a shortened ID. Never resolve the wake or its receipt by prefix.
const SESSION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu
const uuidPrefix = id => id.length >= 8 && SESSION_ID.test(id + "00000000-0000-0000-0000-000000000000".slice(id.length))
function sameAlertTarget(drains, state, a, b) {
  if (a === b) return true
  const [prefix, longer] = a.length < b.length ? [a, b] : [b, a]
  if (!sameSession(prefix, longer) || !uuidPrefix(prefix)) return false
  if (prefix.length !== longer.length && !SESSION_ID.test(longer)) return false
  const candidates = [longer, state.successor?.from, state.successor?.to, state.targetGone?.session, state.targetGone?.candidate?.session, ...drains.flatMap(drain => [drain.session, drain.alertSession]),
    ...(state.wakeAlerts ?? []).flatMap(alert => [alert.session, alert.recipient])]
  const matches = candidates.filter(id => SESSION_ID.test(id) && sameSession(prefix, id))
  return new Set(matches.map(id => id.toLowerCase())).size <= 1
}

const noticeFor = (drains, state, watch) => state.wakeAlerts?.find(alert => alert.wake === watch.id && sameAlertTarget(drains, state, alert.session, watch.session))
const waitingBatch = (watch, now) => `${watch.numbers.map(n => `#${n}`).join(", ")}: delivery unconfirmed for ${Math.max(0, Math.floor((now - watch.since) / 60_000))}m`
const NEEDS_OWNER = "set alertSession to a different, reachable owner in the drain config"

function wakeWarning(drains, state, session, now) {
  const watch = state.wakeWatch
  if (!watch || !session || !sameAlertTarget(drains, state, watch.session, session)) return ""
  const notice = noticeFor(drains, state, watch)
  if (!notice && !watch.needsOwner && !watch.refusal) return ""
  let action = "check shepherd wakes status --json"
  if (watch.needsOwner || notice?.refused) action = NEEDS_OWNER
  else if (notice) action = notice.deliveredAt ? "owner notified" : `owner alert unconfirmed; check session ${notice.recipient} before taking action`
  return `, ${waitingBatch(watch, now)}; ${action}`
}

// Saved with every offer, so a refusal can be matched to the batch and session it answers.
function saveOffer(drains, state, { id, session, events }, now) {
  const watch = state.wakeWatch
  if (watch?.id !== id || !sameAlertTarget(drains, state, watch.session, session)) {
    state.wakeWatch = { id, session, offeredSession: session, since: now, numbers: events.map(event => event.number) }
    return true
  }
  watch.offeredSession = session
  if (session.length > watch.session.length) watch.session = session
  return false
}

// A runner can keep an old reservation without calling done at all. A second offer after
// one drain turn warrants a check, never a new batch, a receipt or a successor.
function watchWake({ paths, drains, drain, state, wake, now, done, env, recovered }) {
  if (!state.pending.length) delete state.wakeWatch
  if (!wake) return
  const { repo, id, session, events } = wake
  if (saveOffer(drains, state, wake, now)) return
  const watch = state.wakeWatch
  // Throttled polls still offer a wake. Duplicate callbacks without another offer count only once.
  if (watch.refusal === "first") watch.refusal = "reoffered"
  const repeated = watch.refusal === "repeated"
  if (!repeated && now - watch.since < TURN_MS) return
  const prior = noticeFor(drains, state, watch)
  if (prior && watch.session.length > prior.session.length) prior.session = watch.session
  const home = drainsHome({ env })
  const withheld = prior && withheldPoll(home, prior.runner, "issue")
  if (prior && !prior.refused && !withheld) return
  const current = readDrainConfig(paths.config).find(entry => entry.repo === repo)
  if (current?.session !== drain.session || current.alertSession !== drain.alertSession) return
  const recipient = alertDestination(path.dirname(paths.config), drain.alertSession)
  if (!recipient || sameSession(recipient, session) || sameSession(recipient, drain.session) ||
      (prior?.refused && sameSession(recipient, prior.recipient))) {
    watch.needsOwner = true
    return
  }
  delete watch.needsOwner
  if (withheld) recovered.add(withheld)
  // Each attempt has its own callback. An old refusal cannot release a replacement.
  const alert = `alert-${randomUUID()}`
  const runner = reservePoll(home, env.DESK_DRAINS_RUNNER)
  const notices = (state.wakeAlerts ?? []).filter(entry => entry !== prior)
  state.wakeAlerts = [...notices, { id: alert, wake: id, session: watch.session, recipient, runner }].slice(-HISTORY)
  // Without a distinct prefix Shepherd holds a second notice behind any queued owner wake.
  const replaces = `Issue wake alert for ${repo} (batch ${id}):`
  const reason = repeated ? " Shepherd repeatedly held this batch as already claimed." : ""
  const review = events.some(hasReview)
    ? " If a receipt is impossible, check current claims and have the existing owner review any still-due waits on GitHub and record the findings there."
    : ""
  const message = `${replaces} ${waitingBatch(watch, now)}.${reason} Check shepherd wakes status --json and the history of session ${session}. Keep the reservation. Do not resend or acknowledge this batch.${review}`
  return { id: alert, occurrence: alert, repo, session: recipient, fallback: { session: recipient }, replaces,
    seenAt: new Date(watch.since).toISOString(), message, done: done(repo, alert, recipient) }
}

/** When the last poll that read GitHub without an error finished. A state from before this was recorded counts its last poll when that had no error. */
const lastOk = (state) => state.lastOkAt ?? (state.lastError ? null : state.lastPollAt)

/** The lowest quota reading whose window is open among the drains that poll with `account` (its quota is shared by all of them), else the newest. */
function accountQuota(drains, states, account, now) {
  const reads = drains.filter((drain) => drain.account === account).map((drain) => states[drain.repo]?.quota).filter(Boolean).sort((a, b) => b.at.localeCompare(a.at))
  return reads.filter((read) => now < read.reset * 1000).sort((a, b) => a.remaining - b.remaining)[0] ?? reads[0] ?? null
}

/** One line per account: the calls left in its window, when it resets, and what the last cycle spent. */
export function quotaLines(drains, states, now, observations) {
  // Skipped entries keep their last reading. Outside a poll, the newest attempt identifies the last cycle.
  const latest = !observations && drains.map(({ repo }) => states[repo]?.lastPollAt).filter(Boolean).sort().at(-1)
  const attempted = drains.filter(({ repo }) => observations ? observations.has(repo) : states[repo]?.lastPollAt === latest)
  return [...new Set(drains.map((drain) => drain.account))].flatMap((account) => {
    const quota = accountQuota(drains, states, account, now)
    if (!quota) return []
    const calls = attempted.filter((drain) => drain.account === account).map((drain) => states[drain.repo]?.calls ?? { total: 0, notModified: 0 })
    const spent = calls.reduce((sum, entry) => sum + entry.total, 0)
    const free = calls.reduce((sum, entry) => sum + entry.notModified, 0)
    return [`quota ${account ?? "the active account"}: ${quota.remaining}/${quota.limit} calls left, resets ${new Date(quota.reset * 1000).toISOString()} (read ${ago(quota.at, now)}); the last cycle used ${spent} calls, ${free} of them not modified`]
  })
}

/** Each checkpoint wake tried for hours without confirmed delivery. */
const undelivered = (drain, state) => (state?.targetGone ? [] : handoversOf(drain, state).filter(({ wake }) => wake?.tries >= UNDELIVERED_TRIES))
const undeliveredText = (drain, state, { session, wake }) =>
  `delivery of the checkpoint wake from ${session} to the drain ${sessionOf(drain, state)} is unconfirmed since ${wake.since}${wake.error ? `: ${wake.error}` : ""}`

/** The first sign that a handoff failed: each replaced session that is still at work without a current checkpoint. */
function overlapWarning(drain, state, now, env) {
  // A shared pickup names no session, so it has no successor either.
  if (!drain.session) return null
  const sessions = [...(state?.handoff ? [state.handoff.session] : []), ...handoversOf(drain, state).map(({ session }) => session)]
  return sessions.map(session => stillWorking(drainsHome({ env }), session, drain.repo, now, env)).filter(Boolean).join("; ")
}

/** One line per drain: its last successful poll and how far behind that is, the last attempt, open issues, events waiting and for how long, last wake and last error. Quota lines come first. */
export function drainStatusLines(drains, states, now, causeState = {}, observations, env = process.env) {
  return [...quotaLines(drains, states, now, observations), ...drains.map((drain) => {
    const state = states[drain.repo]
    const session = sessionOf(drain, state)
    const unconfirmed = state?.pickupState?.filter(entry => entry.status === "unconfirmed") ?? []
    const pending = unconfirmed.filter(entry => entry.runnerSave === "pending").length
    const saved = unconfirmed.filter(entry => entry.runnerSave === "saved").length
    const head = drain.pickupJournal ? `issue drain ${drain.repo} -> shared pickup (${unconfirmed.length} unconfirmed${pending ? `, ${pending} waiting for runner save` : ""}${saved ? `, ${saved} saved by runner` : ""})` :
      `issue drain ${drain.repo} -> ${session.slice(0, 8)}${session === drain.session || session !== state?.successor?.to ? "" : ` (succeeds ${state.successor.predecessor.slice(0, 8)})`}`
    const working = overlapWarning(drain, state, now, env)
    const lost = undelivered(drain, state).map(entry => `, warning: ${undeliveredText(drain, state, entry)}`).join("")
    const notOffered = Object.entries(state?.seen ?? {}).flatMap(([number, marker]) => {
      if (marker.goneAt !== undefined || marker.quietHandoff === READY_PICKUP) return []
      const reason = marker.quietHandoff ?? (marker.releaseHeld ? RELEASED_HELD : marker.claim?.waiting ? "claim waiting" : marker.pushUnread ? "push not verified" : undefined)
      return reason ? [`#${number} (${reason})`] : []
    })
    const causes = (working ? `, warning: ${working}` : "") + lost +
      causeSummary(causeState[drain.repo]) + (state ? waitWarnings(state) + draftWarnings(state) + (drain.claimAs ? pullWarning(state, span, now, FULL_SYNC_MS) : "") + (state.claimRefs?.unlisted ? `, ${claimsUnlisted(drain.repo, state)}` : "") + wakeWarning(drains, state, session, now) : "") +
      (notOffered.length ? `, not offered: ${notOffered.join(", ")}` : "")
    if (!state?.lastPollAt) return `${head}: not polled yet${state?.hold ? `, held: ${state.hold}` : ""}${causes}`
    const ok = lastOk(state)
    const stale = ok && now - Date.parse(ok) >= FULL_SYNC_MS
    const reason = stale && !state.lastError && !state.hold ? ", no recent poll" : ""
    const good = ok ? `${stale ? "stale: " : ""}last ok poll ${ok} (lag ${span(now - Date.parse(ok))})${reason}` : "no ok poll recorded"
    if (drain.pickupJournal) {
      const progress = state.seedRemaining ? `, initial inventory: ${Object.keys(state.seen).length} verified, ${Object.keys(state.seedRemaining).length} left` : ""
      return `${head}: ${good}, ${state.openCount ?? "?"} open${progress}${state.hold ? `, held: ${state.hold}` : ""}${state.lastError ? `, last error: ${state.lastError}` : ""}${causes}`
    }
    const since = state.pending.map((event) => Date.parse(event.seenAt)).filter(Number.isFinite)
    const left = Object.values(state.seen ?? {}).filter(needsWaitInventory).length
    const progress = `${left ? `, look-again: ${left} left to check` : ""}${state.refresh ? `, inventory resumes at page ${state.refresh.page} (${Object.values(state.refresh.done).filter(Boolean).length} checked)` : ""}${state.reviewChecks ? `, reviews left to verify: ${state.reviewChecks.length}` : ""}`
    const waiting = `${state.pending.length} waiting${since.length ? ` (oldest ${span(now - Math.min(...since))})` : ""}${progress}`
    const wake = state.lastWakeAt ? `${ago(state.lastWakeAt, now)} (${state.lastWakeCount} issue${state.lastWakeCount === 1 ? "" : "s"})` : "never"
    return `${head}: ${good}, polled ${ago(state.lastPollAt, now)}, ${state.openCount ?? "?"} open, ${waiting}, last wake ${wake}${state.hold ? `, held: ${state.hold}` : ""}${state.lastError ? `, last error: ${state.lastError}` : ""}${state.unresumable && !state.targetGone ? `, the app would not resume ${state.unresumable.session.slice(0, 8)} for ${state.unresumable.count} wake${state.unresumable.count === 1 ? "" : "s"} since ${ago(state.unresumable.since, now)}; a successor starts after ${UNRESUMABLE_WAKES} in a row over ${span(UNRESUMABLE_MS)}` : ""}${state.targetGone ? `, session archived or gone, starting a successor: ${state.targetGone.error}` : ""}${causes}`
  })]
}

export function drainReport(paths, drains, states, now, poll, env) {
  const enabled = drains.filter(drain => drain.causeOfferSeconds)
  const causeState = enabled.length ? causeReport(paths.state, enabled, states, now, FULL_SYNC_MS, poll) : undefined
  const shared = drains.filter(drain => drain.pickupJournal)
  const pickupState = shared.length ? Object.fromEntries(shared.map(({ repo }) => [repo, states[repo]?.pickupState ?? []])) : undefined
  return { status: drainStatusLines(drains, states, now, causeState, poll?.observations, env), ...(causeState && { causeState }), ...(pickupState && { pickupState }) }
}

const CHECK_REASONS = new Set(["drains_pickup_claimed", "drains_pickup_not_saved", "drains_pickup_changed", "drains_pickup_obsolete", "drains_pickup_moved", "drains_pickup_unverified",
  "drains_pickup_posting_paused", "drains_pickup_wrong_worker",
  "drains_pickup_journal_invalid", "drains_pickup_snapshot_incomplete", "drains_pickup_account", "drains_rate_limited", "drains_poll_timeout",
  "drains_sign_in_the_github_cli", "drains_check_gh_auth_status_then", "drains_github_refused", "work_journal_history_mismatch", "work_journal_sign_in", "work_journal_unreachable"])

async function recheckPickup({ drains, paths, connect, now, env, openPickup, resume, budget, pickupOperation }) {
  const [repo, key] = resume.split("#")
  const drain = drains.find(entry => entry.repo === repo)
  const states = readDrainStates(paths.state, null)
  const state = states?.[repo]
  const result = { at: new Date(now).toISOString(), wakes: [], pickups: [], status: [], errors: [] }
  try {
    const checked = await budget.run(async (signal, remaining) => {
      if (!states) {
        const code = "drains_pickup_unverified"
        throw Object.assign(problem(code, "shared pickup", "the observer state is unreadable", "check the file selected by --state", "restore the original state and rerun the same pickup check"), { code })
      }
      const open = async () => {
        const hold = state?.hold || quotaHold(accountQuota(drains, states, drain.account, now), state?.lastPollAt, now)
        if (hold) throw Object.assign(new Error(`Wait for GitHub’s quota to reset, then recheck the pickup. ${hold}`), { code: "drains_rate_limited" })
        const api = await connect(drain.account, { verifyLogin: true, useGhToken: drain.useGhToken, signal, remaining })
        signal.throwIfAborted()
        if (api.login?.toLowerCase() !== drain.account.toLowerCase()) throw Object.assign(new Error("Check the shared pickup account and run drains poll again. No issue was offered."), { code: "drains_pickup_account" })
        if (drain.useGhToken) checkReserve(api, now)
        return api
      }
      const verified = drain?.pickupJournal && drain.useGhToken && (pickupOperation || state?.pickupAttempts?.[key]?.receipt) ? await open() : null
      const checkIssue = async seen => {
        const api = verified ?? await open()
        const { body: issue } = await api.get(`/repos/${repo}/issues/${key}`, { observe: true })
        const affordable = () => !signal.aborted && canSpend(api, state ?? {}, now) && !quotaHold(api.quota?.(), null, now)
        const evidence = await pickupSnapshot(api, repo, issue, seen, affordable, comment => isBot(comment) ? repeatableText(comment.body) : undefined)
        signal.throwIfAborted()
        return { ...evidence, issue }
      }
      // Somebody can have taken the issue after the news in this offer, in a comment or a commit. Whoever claimed it earlier hasn't read that news yet.
      const claimedSince = async (event, comments) => {
        const news = Date.parse(event.newsAt ?? event.seenAt)
        const api = verified ?? await open()
        if (!canSpend(api, state, now) || quotaHold(api.quota?.(), null, now)) throw Object.assign(new Error("Wait for GitHub’s quota to reset, then recheck the pickup."), { code: "drains_rate_limited" })
        const kept = (await api.keptClaims(repo, [Number(key)]).catch(() => new Map())).get(Number(key))
        signal.throwIfAborted()
        if (!kept) {
          // A claim that can't be read holds the pickup no longer than one that can. Its message tells the worker to check who has the issue.
          if (!claimLasts(news, now)) return false
          throw Object.assign(new Error("Check it again: GitHub did not say who has the issue."), { code: "drains_pickup_unverified" })
        }
        const claim = standingClaim(drain, [...comments, ...kept.claims])
        if (!claim || !claimLasts(claim.renewed, now)) return false
        // An issue is there before its claim, even in the same second. Before Desk kept `newsAt`, a claim's own assignment was offered as news.
        return claim.since > news || (event.why === "new issue" && claim.since === news) || (!event.newsAt && event.why.startsWith("assigned "))
      }
      const context = { drain, key, state, states, paths, command: pickupCommand(env), env, openPickup, signal, checkIssue, claimedSince, now,
        configured: () => readDrainConfig(paths.config).find(entry => entry.repo === repo) }
      return pickupOperation ? operatePickup({ ...context, operation: pickupOperation }) : checkPickup(context)
    })
    if (pickupOperation) return { ...result, pickupOperation: checked }
    const { offer, dispatch } = checked
    return { ...result, ...(dispatch ? { pickupDispatch: { offer, ...dispatch } } : { resumed: offer }),
      pickupState: { [repo]: state.pickupState.filter(item => String(item.number) === key) } }
  } catch (error) {
    // Any other error may quote GitHub, Git or a local file.
    const known = CHECK_REASONS.has(error.code) ? error
      : Object.assign(new Error("Check it again: GitHub, Git or a local file failed during the check. Its own words are left out because they may be private."), { code: "drains_pickup_unverified" })
    result.resumeNote = `No pickup for ${resume} was verified. ${known.message.replace(/\.?$/u, ".")} Keep the saved operation.`
    result.errors.push({ repo, code: error.code ?? known.code, error: error instanceof GhTokenError ? error.message : result.resumeNote,
      ...(known.code === "drains_pickup_posting_paused" && { retryAt: known.retryAt }) })
    return result
  }
}

// Abort real requests and also stop waiting for a reader that never handles cancellation.
function pollWindow(clock, launched) {
  const end = clock() + POLL_MS - Math.max(0, Date.now() - Number(launched) || 0)
  const left = () => Math.ceil(end - clock())
  const run = async (work, started = clock()) => {
    const timeout = Object.assign(new Error("Wait for the next poll: this repository ran out of time. Desk will check its issues again."), { code: "drains_poll_timeout" })
    const until = Math.min(end, started + REPOSITORY_MS)
    const ms = Math.ceil(until - clock())
    if (ms <= 0) throw timeout
    const remaining = () => Math.max(1, Math.ceil(until - clock()))
    const controller = new AbortController()
    let timer
    const expired = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(timeout)
        controller.abort(timeout)
      }, ms)
    })
    try {
      return await Promise.race([expired, work(controller.signal, remaining)])
    } finally {
      clearTimeout(timer)
    }
  }
  return { left, run }
}

/**
 * Poll due drains oldest attempt first. Checkpoint each result, leaving events pending until their `done` command reports delivery.
 * Repositories dropped from the config lose their state.
 */
export async function pollDrains({ paths, connect, now, ackCommand, desk, recover = recoverDrainTarget, env = process.env, openPickup = openPickupJournal, resume, pickupReceipts, pickupOperation, clock = () => performance.now() }) {
  const budget = pollWindow(clock, env.DESK_DRAINS_POLL_STARTED_AT)
  const drains = readDrainConfig(paths.config)
  if (pickupReceipts && resume) return recheckPickup({ drains, paths, connect, now, env, openPickup, resume, budget, pickupOperation })
  const read = () => {
    const states = readDrainStates(paths.state, pickupReceipts ? null : {})
    if (!states) throw problem("desk_drains_state_invalid", "drains poll", "the observer state is unreadable", "check the file selected by --state", "restore the original state and retry the poll")
    return states
  }
  const before = read()
  const stored = { ...before }
  for (const [repo, state] of Object.entries(stored)) {
    if (state?.pickupPin && drains.some(drain => drain.repo.toLowerCase() === repo.toLowerCase() && !drain.pickupJournal)) {
      throw problem("drains_pickup_changed", "drains poll", `${repo} was using a shared pickup journal`, "check the shared observer configuration", "restore pickupJournal before running drains poll")
    }
  }
  const polled = Object.fromEntries(drains.map(({ repo }) => [repo, stored[repo]]))
  const skipped = new Set()
  const unvisited = new Set()
  const observations = new Map()
  const shared = new Map()
  const configured = () => readDrainConfig(paths.config)
  const readRepository = async (drain, state, started, deferDrafts) => {
    const { repo } = drain
    let checkpoint
    let api
    const progress = { deferDrafts }
    try {
      return await budget.run(async (signal, remaining) => {
        signal.addEventListener("abort", () => { checkpoint = structuredClone(progress) }, { once: true })
        // A journal's Git credential helper may also use GH_TOKEN. Check it before opening the journal.
        if (drain.useGhToken) {
          try {
            api = await connect(drain.account, { useGhToken: true, verifyLogin: true, signal, remaining })
            signal.throwIfAborted()
            checkReserve(api, now)
          } catch (error) {
            failedPoll(drain, state, error)
            finishPoll(state, api ?? error.usage, now)
            return { state, observation: { cycle: "failed" } }
          }
        }
        const open = async (account, options) => {
          if (!drain.useGhToken) api = await connect(account, { ...options, signal, remaining })
          signal.throwIfAborted()
          return api
        }
        // A late answer can only change this private copy, never a checkpoint or a later repository.
        const poll = (pickups, saveSeed) => pollDrain(drain, { [repo]: state }, { connect: open, now, desk, pickups, saveSeed, remaining, progress, verifyLogin: drain.useGhToken || (drain.pickupJournal && pickupReceipts) })
        if (!drain.pickupJournal) return { state, observation: await poll() ?? { cycle: "failed" }, api, unread: progress.unread, draftListing: progress.draftListing }
        // An active writer or an unreadable journal can stop here, before pollDrain reports its meter.
        if (drain.useGhToken) finishPoll(state, api, now)
        else state.calls = { total: 0, notModified: 0 }
        if (resume?.startsWith(`${repo}#`)) delete state.syncedAt
        return pollPickup({ drain, state, stored, paths, now, env, openPickup, pickupReceipts, resume, command: pickupCommand(env), signal, poll,
          configured: () => configured().find(entry => entry.repo === repo) })
      }, started)
    } catch (error) {
      if (error.code !== "drains_poll_timeout") throw error
      const prior = structuredClone(stored[repo]) ?? blank()
      // A scan's cursor moves only after a whole page. Keep it apart from the unfinished issue markers.
      if (!drain.pickupJournal && Object.keys(state.scans ?? {}).length) {
        prior.scans = { ...prior.scans, ...structuredClone(state.scans) }
        prior.scanTurn = state.scanTurn
        delete prior.etag
      }
      if (checkpoint?.refresh) keepInventory(prior, checkpoint, now, desk)
      failedPoll(drain, prior, error)
      finishPoll(prior, api, now)
      return { state: prior, observation: { cycle: "failed" } }
    }
  }
  const turn = Math.min(REPOSITORY_MS, budget.left())
  let reserved = 0
  const unasked = []
  const attempted = ({ repo }) => Date.parse(stored[repo]?.lastPollAt) || 0
  for (const drain of drains.toSorted((a, b) => attempted(a) - attempted(b))) {
    const { repo } = drain
    const started = clock()
    let asked
    const available = budget.left() - reserved
    // Shared pickups may need another turn for the final journal read. Leave short turns for the next poll.
    if (available <= 0 || (observations.size && available < (drain.pickupJournal ? 2 : 1) * turn)) {
      skipped.add(repo)
      unvisited.add(repo)
      continue
    }
    if (!drain.pickupJournal && stored[repo]?.targetGone) {
      recover({ paths, repo, now, env, timeout: Math.min(REPOSITORY_MS, available) })
      stored[repo] = read()[repo]
    }
    // The configured session can become the drain again, so a notice that it was replaced no longer holds.
    if (!drain.pickupJournal) {
      const session = sessionOf(drain, stored[repo])
      withdrawNotice(drainsHome({ env }), session, repo, () => {
        const live = read()[repo]
        return !live?.targetGone && sessionOf(drain, live) === session
      })
    }
    const state = structuredClone(stored[repo]) ?? blank()
    polled[repo] = state
    const last = state.lastPollAt
    const hold = tokenHold(drain, state, env, now) ?? quotaHold(accountQuota(drains, polled, drain.account, now), last, now)
    // A drain with `everySeconds` is polled no more often than that; its last answers and state stay as they were.
    if (drain.everySeconds && last && now - Date.parse(last) < drain.everySeconds * 1000 - POLL_SLACK_MS) skipped.add(repo)
    else if (hold) Object.assign(state, { hold, calls: { total: 0, notModified: 0 } })
    else {
      const claims = { refs: {}, ...state.claimRefs }
      const later = !drain.claimAs && !drain.pickupJournal && state.seeded
      // The list can hang, so it's asked for once every drain's news is safe. Until then the last one stands.
      if (later) state.claimRefs = { ...claims, askedAt: now }
      const had = stored[repo]
      const result = await readRepository(drain, state, started, Boolean(later && drain.endedHolds))
      if (later) result.state.claimRefs = claims
      polled[repo] = result.state
      observations.set(repo, result.observation)
      if (result.release) shared.set(repo, result)
      if (later && result.unread) asked = { drain, had, claims, ...result }
    }
    stampPoll(drain, polled[repo], stored[repo], now)
    const saved = savePolled(paths.state, stored, { [repo]: polled[repo] }, undefined, { partial: true, keepRemovals: true })
    // Keep the exact checkpoint as the comparison for the final save. An intervening receipt or poll still wins.
    if (saved.moved.has(repo)) shared.delete(repo)
    else {
      if (shared.get(repo)?.verify) reserved += turn
      if (asked) unasked.push(asked)
      stored[repo] = structuredClone(polled[repo])
      // The observation belongs to this checkpoint. Its offer deadline only starts when we return a wake.
      if (drain.causeOfferSeconds) causeReport(paths.state, [drain], saved.states, now, FULL_SYNC_MS,
        { observations, moved: saved.moved, stored: before, wakes: [], configured })
    }
  }
  const releases = await releasePickups(shared, budget.run)
  // Check a draft only after the last issue read: a newly listed claim can require a second read of its issue.
  const deferredDrafts = async ({ drain, draftListing }, api, state, remaining) => {
    if (!draftListing) return
    const error = await readDrafts(api, drain, state, draftListing, now, remaining, readBudget(remaining))
    if (error && (!state.lastError || error.code === "drains_gh_token_refused")) noteError(state, error)
  }
  await Promise.all(unasked.map(async asked => {
    const { drain, state, api } = asked
    try {
      asked.read = await claimRefs(api, drain, state, now)
      asked.held = holdNewClaims(asked)
      if (!asked.held.size) await deferredDrafts(asked, api, state, budget.left)
    } catch (error) {
      // What this poll found stays pending for the next one with a token GitHub takes.
      delete state.drafts?.syncedAt
      failedPoll(drain, state, error)
      observations.set(drain.repo, { cycle: "failed" })
    }
    finishPoll(state, api, now)
  }))
  for (const asked of unasked) {
    const { drain, state, held, unread } = asked
    const { calls } = state
    if (!held?.size) continue
    // The rest of the poll stands whatever these reads do, so they work on a copy.
    const draft = structuredClone(state)
    const deferred = []
    let api
    try {
      await budget.run(async (signal, remaining) => {
        api = await connect(drain.account, { ...(drain.useGhToken ? { useGhToken: true, verifyLogin: true } : { login: state.login }), signal, remaining })
        const recorded = []
        await refreshClaimInputs(api, drain, draft, { issues: [] }, recorded, deferred, now, readBudget(remaining), [])
        // What the first pass couldn't read still waits, unless it was read just now.
        const waiting = unread.filter(number => !held.has(number)).map(number => ({ number }))
        recordEvents(draft, recorded, [...deferred, ...waiting], now, desk, undefined, drain)
        await deferredDrafts(asked, api, draft, remaining)
      }, clock())
      polled[drain.repo] = draft
    } catch (error) {
      delete state.drafts?.syncedAt
      api ??= error.usage
      deferred.push(error)
    }
    const result = polled[drain.repo]
    finishPoll(result, api, now)
    result.calls = { total: calls.total + result.calls.total, notModified: calls.notModified + result.calls.notModified }
    if (deferred.length) noteError(result, deferred[0])
  }
  const done = (repo, id, session) => [...ackCommand, "ack", "--repo", repo, "--wake", id, `--session=${session}`, "--config", path.resolve(paths.config), "--state", path.resolve(paths.state)]
  const named = drains.filter(drain => !drain.pickupJournal && !unvisited.has(drain.repo))
  const home = drainsHome({ env })
  const alertWake = (drain, session, key, replaces, seenAt, text) => {
    const id = `alert-${createHash("sha1").update(JSON.stringify([drain.repo, session, ...key])).digest("hex").slice(0, 16)}`
    return { id, occurrence: id, repo: drain.repo, session, fallback: { session }, replaces, seenAt, message: `${replaces} ${text}`, done: done(drain.repo, id, session) }
  }
  const owes = (drain, session) => owesCheckpoint(home, session, drain.repo, now, env)
  /** The working session this drain's wakes wait for: nothing may set its successor going until that session has handed over. */
  const waitsFor = (drain, state) => {
    if (state?.handoff?.session === sessionOf(drain, state)) return state.handoff.session
    return state?.successor?.unmet && handoversOf(drain, state).find(({ session, owed }) => owed && owes(drain, session))?.session
  }
  /** Why its issues wait, as `{ kind, why }`: the new drain's first reply, its start, or the old one's checkpoint. Null when they don't wait. */
  const waitReason = (drain, state) => {
    if (state.targetGone?.candidate) return { kind: "reply", why: `Desk can't yet verify the first reply of its new drain ${state.targetGone.error}` }
    const session = waitsFor(drain, state)
    // A session that isn't working delays nothing, but its successor's start can still keep failing.
    if (state.targetGone && (state.recoverAt || !session)) return { kind: "start", why: state.targetGone.error }
    if (!session) return null
    return { kind: session, why: owes(drain, session) && `the replaced drain ${session} is still working and hasn't saved a current checkpoint. ` +
      "Desk asks it for one on its next command. Don't send it a message, because messages to it now go to its successor. " +
      `To end the wait sooner, open that session in the app and have it write its open work in ${checkpointFile(home, session, drain.repo)}, or stop it there` }
  }
  /** What the successor hasn't been told about a checkpoint: that it exists, or, before its first issue wake, that work was handed out after it was saved. */
  const checkpointNews = (drain, state, handover) => {
    const saved = savedCheckpoint(home, handover.session, drain.repo)
    // The kickoff already said so of its direct predecessor.
    if (!saved) return handover.owed && handover.session !== state.successor.predecessor ? { text: `Session ${handover.session}, a drain before you, ${noCheckpoint(handover.session)} Check those claims before you hand out work.` } : null
    const late = saved.at !== handover.checkpointAt
    if (!late && !(saved.after && handover.owed)) return null
    return { late, at: saved.at, handed: Boolean(saved.after), text: `Session ${handover.session}, a drain before you, saved a checkpoint of its open work: ${saved.file}. Read it before you hand out work.` +
      (saved.after ? ` Work was handed out from there at ${saved.after}, after it was saved, so check the latest claims and sessions too.` : "") }
  }
  // A late checkpoint has a wake of its own, because no issue may change for hours and its delivery is not an issue wake's.
  const checkpointWakes = (drain, state) => state.targetGone || waitsFor(drain, state) ? [] : handoversOf(drain, state).flatMap(handover => {
    const news = checkpointNews(drain, state, handover)
    if (!news?.late) return []
    if (handover.wake?.at !== news.at) delete handover.wake
    if (now - Date.parse(handover.wake?.failedAt) < TURN_MS) return []
    const wake = alertWake(drain, sessionOf(drain, state), [handover.session, news.at], `Drain checkpoint for ${drain.repo} from ${handover.session}:`, news.at,
      news.text + predecessorNews(drain, state, undefined, handover))
    const at = new Date(now).toISOString()
    const tried = { since: at, triedAt: at, tries: 0, ...handover.wake, id: wake.id, at: news.at }
    // Counted when the next try starts, so hours without a poll, or held back for a working session, are no failure.
    handover.wake = now - Date.parse(tried.triedAt) >= TURN_MS ? { ...tried, triedAt: at, tries: tried.tries + 1 } : tried
    return [wake]
  })
  // Nobody may be reading `poll` or `status`, so what lasts too long is told once to the session that gets this drain's alerts.
  const tellOwner = (drain, state, holder, key, replaces, seenAt, text) => {
    if (holder.alert?.deliveredAt || now - Date.parse(holder.alert?.failedAt) < TURN_MS) return []
    const current = configured().find(entry => entry.repo === drain.repo)
    if (current?.session !== drain.session || current.alertSession !== drain.alertSession) return []
    const recipient = alertDestination(path.dirname(paths.config), drain.alertSession)
    if (!recipient || [sessionOf(drain, state), drain.session, state.targetGone?.candidate?.session, ...handoversOf(drain, state).map(({ session }) => session)].some(other => other && sameSession(recipient, other))) return []
    const wake = alertWake(drain, recipient, key, replaces, seenAt, text)
    holder.alert = { id: wake.id, recipient }
    return [wake]
  }
  const forDrain = (drain, state, offer) => offer.role === "successor" || sameSession(sessionOf(drain, state), offer.session) ||
    (state.targetGone?.candidate?.session && sameSession(state.targetGone.candidate.session, offer.session))
  const waitAlert = (drain, state) => {
    const drafts = Object.entries(state.drafts?.seen ?? {}).filter(([, entry]) =>
      entry.goneAt === undefined && entry.waiting && forDrain(drain, state, entry.offers[entry.waiting]))
    const reason = state.pending.length || drafts.length ? waitReason(drain, state) : null
    if (!reason) {
      delete state.owed
      return []
    }
    // Edits and changes of recipient don't restart a wait. Closing the work or restoring its hold does.
    const at = new Date(now).toISOString()
    const began = state.handoff?.at ?? state.targetGone?.at ?? at
    const work = {}
    for (const { number, seenAt } of state.pending) {
      work[number] = state.owed?.work?.[number] ?? (seenAt > began ? seenAt : began)
    }
    const from = Object.values(work).sort()
    for (const [number] of drafts) {
      const key = `draft-${number}`
      work[key] = state.owed?.work?.[key] ?? at
    }
    const since = Object.values(work).sort()[0]
    if (state.owed?.since !== since) state.owed = { since, alerts: {} }
    state.owed.work = work
    if (now - Date.parse(since) < OWED_ALERT_MS || !reason.why) return []
    const count = from.length === 1 ? "1 issue has" : `${from.length} issues have`
    const waited = since !== from[0] ? `A draft has waited since ${since}` :
      from[0] === from.at(-1) ? `${count} waited since ${from[0]}` : `${count} been waiting, the first since ${from[0]}`
    return tellOwner(drain, state, state.owed.alerts[reason.kind] ??= {}, [reason.kind, since], `Drain handover for ${drain.repo}:`, since, `${waited}, because ${reason.why}.`)
  }
  const undeliveredAlert = (drain, state) => undelivered(drain, state).flatMap(lost =>
    tellOwner(drain, state, lost.wake, [lost.session, "undelivered", lost.wake.since], `Unconfirmed drain checkpoint for ${drain.repo} from ${lost.session}:`, lost.wake.since,
      `${undeliveredText(drain, state, lost)}. Check shepherd wakes status --json and the drain's history before acting. The checkpoint is in ${checkpointFile(home, lost.session, drain.repo)}.`))
  /** Work handed out from there that no checkpoint covers and the successor hasn't been told of. That session may have stopped since. */
  const handedNews = (drain, handover, said, wake) => {
    const at = handedOutAt(home, handover.session, drain.repo)
    const saved = savedCheckpoint(home, handover.session, drain.repo)
    if (!at || saved?.current || at === handover.handed) return ""
    if (wake) {
      if (handover.offered?.at !== at) handover.offered = { at, ids: [] }
      handover.offered.ids = [...new Set([...handover.offered.ids, wake])].slice(-HISTORY)
    }
    return said || stillWorking(home, handover.session, drain.repo, now, env) ? ""
      : ` Session ${handover.session}, a drain before you, handed out work at ${at}, ${saved ? `after it saved its checkpoint in ${saved.file}` : "after it was replaced, and saved no checkpoint"}. Check the latest claims and sessions before you hand out work.`
  }
  const predecessorNews = (drain, state, wake, included) => {
    const news = handoversOf(drain, state).filter(handover => handover !== included).map(handover => {
      const checkpoint = checkpointNews(drain, state, handover)
      return (checkpoint ? ` ${checkpoint.text}` : "") + handedNews(drain, handover, checkpoint?.handed, wake)
    })
    const working = overlapWarning(drain, state, now, env)
    return news.join("") + (working ? ` Before you hand out work, check each issue's latest claim: ${working}.` : "")
  }
  const namedWake = (drain, state, moved) => {
    if (!state?.pending.length || state.targetGone?.candidate) return
    if (waitsFor(drain, state)) return
    // A queued wake can outlive its credential. A partial listing can still deliver its verified siblings.
    if (drain.useGhToken) {
      const read = observations.get(drain.repo)
      if (!read || moved || read.cycle === "failed" || read.cycle === "unknown" || state.lastErrorCode === "drains_gh_token_refused") return
      const current = configured().find(entry => entry.repo === drain.repo)
      if (!current?.useGhToken || current.account !== drain.account || current.session !== drain.session) return
    }
    const events = deliverable(state).filter(event => !pickupOffer(event) ||
      (!state.hold && !skipped.has(drain.repo) && !moved))
    if (!events.length) return
    if ((drain.claimAs || state.claimOwner) && (state.hold || skipped.has(drain.repo) || moved ||
        state.claimOwner !== claimOwner(drain) || claimOwner(readDrainConfig(paths.config).find(item => item.repo === drain.repo)) !== state.claimOwner)) return
    const id = wakeId(drain.repo, events)
    const session = sessionOf(drain, state)
    const unconfirmed = state.successor?.unconfirmed && session === state.successor.to
      ? ` Session ${state.successor.unconfirmed} may already have seen some of these, because Desk could not confirm what reached it or what it did with them, so check each issue's latest comments and labels before acting on it.`
      : ""
    const unlisted = (drain.claimAs || events.some(event => event.released)) && claimsUnlisted(drain.repo, state)
    // A batch can shrink back to an earlier ID. Its receipt may be for a version before the warning.
    const previous = handoversOf(drain, state).length && (state.successor.batches ??= {})
    const fresh = previous && !previous[id]
    if (fresh) previous[id] = events.map(event => event.number)
    const message = wakeMessage(drain.repo, events, drain.claimAs) + unconfirmed + predecessorNews(drain, state, fresh && id) + draftNote(state, events) + (unlisted ? ` Before you start an issue, run \`gh ouro-pr status <issue link>\`: ${unlisted}.` : "")
    return { id, repo: drain.repo, session, message, replaces: wakePrefix(drain.repo), events, done: done(drain.repo, id, session) }
  }
  // Reserve notices only in the final save. A checkpoint alone never counts as an
  // offer, and a competing poll or callback wins over this poll's proposed notice.
  const prepared = new Map()
  const notices = []
  const checkpoints = []
  const recovered = new Set()
  for (const drain of named) {
    const state = polled[drain.repo]
    checkpoints.push(...checkpointWakes(drain, state))
    notices.push(...waitAlert(drain, state), ...undeliveredAlert(drain, state))
    const wake = namedWake(drain, state, false)
    prepared.set(drain.repo, wake)
    const notice = watchWake({ paths, drains, drain, state, wake, now, done, env, recovered })
    if (notice) notices.push(notice)
    // A draft can be the first work the successor sees, even when no issue changed.
    notices.push(...draftWakes(drain, state, now, () => configured().find(entry => entry.repo === drain.repo), done, (offer, id) => {
      if (!forDrain(drain, state, offer)) return ""
      return state.targetGone || waitsFor(drain, state) ? null : predecessorNews(drain, state, !offer.firstAt && id)
    }))
  }
  const { states, moved } = savePolled(paths.state, stored, polled, undefined, { keepRemovals: true })
  if (recovered.size) {
    // Other drains in this withheld poll may still need the very same proof.
    for (const state of Object.values(states)) {
      for (const notice of state?.wakeAlerts ?? []) recovered.delete(withheldPoll(drainsHome({ env }), notice.runner, "issue"))
    }
    for (const file of recovered) rmSync(file, { force: true })
  }
  const offered = releases.filter(batch => !moved.has(batch.repo))
  // Another writer won these. Rebuild each wake from the state its offer is saved in, or a third writer could part them.
  const contested = named.filter(drain => moved.has(drain.repo))
  if (contested.length) {
    const rebuilt = updateStates(paths.state, live => {
      const before = JSON.stringify(live)
      const result = contested.map(drain => {
        const state = live[drain.repo]
        // The other writer may be a poll that already offers this work to a newly configured session.
        // A config that can't be read right now leaves this wake to the next poll, not every wake.
        let current
        try {
          current = configured().find(entry => entry.repo === drain.repo)
        } catch { /* current stays unset */ }
        const wake = current?.session === drain.session ? namedWake(drain, state, true) : undefined
        if (wake) saveOffer(drains, state, wake, now)
        return { repo: drain.repo, state, wake }
      })
      return { result, write: JSON.stringify(live) !== before }
    })
    for (const { repo, state, wake } of rebuilt) {
      prepared.set(repo, wake)
      if (state) states[repo] = state
      else delete states[repo]
    }
  }
  const wakes = named.map(drain => prepared.get(drain.repo)).filter(Boolean)
  const errors = drains.filter((drain) => states[drain.repo]?.lastError).map((drain) => ({ repo: drain.repo, error: states[drain.repo].lastError, ...(states[drain.repo].lastErrorCode ? { code: states[drain.repo].lastErrorCode } : {}) }))
  for (const drain of drains) {
    const working = overlapWarning(drain, states[drain.repo], now, env)
    if (working) errors.push({ repo: drain.repo, code: "drains_replaced_session_working", error: `Check each issue's latest claim before handing out work: ${working}.` })
    for (const lost of undelivered(drain, states[drain.repo])) {
      errors.push({ repo: drain.repo, code: "drains_checkpoint_undelivered", error: `Check that the drain can still be reached: ${undeliveredText(drain, states[drain.repo], lost)}.` })
    }
  }
  const calls = drains.reduce((sum, drain) => sum + (observations.has(drain.repo) ? states[drain.repo]?.calls?.total ?? 0 : 0), 0)
  const report = drainReport(paths, drains, states, now, { observations, moved, stored: before, wakes: [...wakes, ...offered], configured }, env)
  for (const wake of wakes) {
    const info = report.causeState?.[wake.repo]
    if (info) {
      const current = new Map(info.causes.map(cause => [cause.number, cause.updatedAt]))
      const stale = info.lastCompleteAt && wake.events.some(event => current.get(event.number) !== event.updatedAt)
      wake.causeState = { freshness: stale ? "stale" : info.freshness, lastCompleteAt: info.lastCompleteAt }
    }
  }
  wakes.unshift(...checkpoints.filter(wake => !moved.has(wake.repo)))
  wakes.push(...notices.filter(notice => !moved.has(notice.repo)))
  const resumed = offered.find(batch => batch.resumed)?.resumed
  return { at: new Date(now).toISOString(), wakes, errors, calls, ...report, ...(report.pickupState && { pickups: offered.flatMap(batch => batch.events) }),
    ...(resume && (resumed ? { resumed } : { resumeNote: `No prior pickup for ${resume} was verified for this observer. Check status, errors and the original observer's state.` })) }
}

/** Count one more `history_preserved` refusal by `session`, and say why the session is gone once the run of them is long enough, else null. */
function unresumableStreak(state, session, error, now) {
  const at = new Date(now).toISOString()
  if (state.unresumable?.session !== session) state.unresumable = { session, since: at, count: 0 }
  state.unresumable.count += 1
  state.unresumable.lastAt = at
  const lasted = now - Date.parse(state.unresumable.since)
  if (state.unresumable.count < UNRESUMABLE_WAKES || lasted < UNRESUMABLE_MS) return null
  return `the app would not resume it for ${state.unresumable.count} wakes in a row over ${span(lasted)}, so its wakes were lost: ${error}`.slice(0, 200)
}

/** Record how a wake went: delivered clears its events, failed keeps them and records why. A batch that has since changed is left alone. */
export function ackWake({ paths, repo, session: expected, wake, error, now, env = process.env, openPickup = openPickupJournal }) {
  if (wake.startsWith("pickup-")) return ackPickup({ paths, repo, wake, session: expected, error, now, env, openPickup,
    command: pickupCommand(env), configured: () => readDrainConfig(paths.config).find(entry => entry.repo === repo) })
  return updateStates(paths.state, states => {
    const state = states[repo]
    const before = JSON.stringify(state)
    const result = ackNamed(state, paths, repo, expected, wake, error, now)
    return { result, write: JSON.stringify(state) !== before }
  })
}

/** The successor has had an issue wake, which also told it about every session it takes over from. */
function tookOver(successor, wake) {
  delete successor.unmet
  for (const handover of successor.handovers ?? []) {
    delete handover.owed
    if (handover.offered?.ids.includes(wake)) {
      handover.handed = handover.offered.at
      delete handover.offered
    }
  }
}

// A draft and an issue can both be refused in either order before the next inventory.
function rememberWaiting(state, since, draft) {
  const { work } = state.owed ??= { since, alerts: {}, work: {} }
  for (const { number } of state.pending) work[number] ??= since
  if (draft) work[`draft-${draft.number}`] ??= since
}

function ackNamed(state, paths, repo, expected, wake, error, now) {
  if (state?.pickupPin) return { ok: true, changed: false, reason: "Shared pickup checks the issue itself. Run drains poll after posting the claim or answer." }
  if (error !== undefined && !isText(error)) throw problem("desk_drains_ack_error", "drains ack", "--error has no delivery result", "check the runner's delivery report", "retry the callback with --error and the reason, or omit --error only for confirmed delivery")
  if (wake.startsWith("alert-")) {
    const handover = state?.successor?.handovers?.find(entry => entry.wake?.id === wake)
    const holders = [...Object.values(state?.owed?.alerts ?? {}), ...(state?.successor?.handovers ?? []).map(entry => entry.wake)]
    const told = handover?.wake ?? holders.find(holder => holder?.alert?.id === wake)?.alert
    if (told && (!expected || expected === (handover ? state.successor.to : told.recipient))) {
      told[error ? "failedAt" : "deliveredAt"] = new Date(now).toISOString()
      if (error) told.error = error.slice(0, 200)
      else if (handover) {
        handover.checkpointAt = told.at
        delete handover.wake
        // Any wake sets the successor going, so its issues no longer wait for the old session.
        delete state.successor.unmet
      }
      return { ok: true, changed: true, reason: error ? "not delivered; a later poll offers it again" : "recorded the delivery" }
    }
    const notice = state?.wakeAlerts?.find(alert => alert.id === wake && alert.recipient === expected)
    if (!notice || notice.deliveredAt || notice.refused) return { ok: true, changed: false, reason: "no matching owner alert is waiting" }
    delete notice.runner
    if (error) {
      // A fallback failure can mean a second send. Only strip a fallback that never ran.
      const primary = error.replace(/; fallback (?:unavailable|resolved to the same session) \(.+\)$/u, "")
      if (!notice.uncertain && (primary === "session archived" || refusedBeforeDelivery(primary, expected))) {
        notice.refused = true
        return { ok: true, changed: true, reason: `Owner alert refused; ${NEEDS_OWNER}.` }
      }
      notice.uncertain = true
      return { ok: true, changed: true, reason: "Owner alert unconfirmed. Check the recipient before taking action." }
    }
    notice.deliveredAt = new Date(now).toISOString()
    return { ok: true, changed: true, reason: "recorded only the owner alert's delivery" }
  }
  const draft = wake.startsWith("draft-") ? draftOffer(state, wake, expected, error) : undefined
  if (draft === null) {
    const settled = settleDraft(state, wake, expected, error)
    if (settled.changed && !error && state.successor?.to === expected) tookOver(state.successor, wake)
    return settled
  }
  const toAuthor = draft?.offer.role === "author"
  const claimed = error && CLAIMED_BATCH.test(error)
  // Shepherd's own list checks ("held: issue-list-archive: a live entry is also marked archived") say the app's session list
  // couldn't be trusted, not that this drain is gone.
  const listCheck = error && LIST_CHECK.test(error)
  const terminal = error && !claimed && !listCheck && (SESSION_GONE.test(error) || OVER_CAP.test(error))
  const refused = terminal || (error && !claimed && UNRESUMABLE.test(error))
  let session
  if (state && !toAuthor && (expected || refused || claimed)) {
    if (!paths.config) throw problem("desk_drains_ack_target", "drains ack", `--state alone does not identify which config sent the wake for ${repo}`, "check the original poll command", "retry this command with --config <file> using the poll's config")
    const drain = readDrainConfig(paths.config).find((entry) => entry.repo === repo)
    session = drain && sessionOf(drain, state)
    // A draft's offer belongs to the session it was sent to, so its receipt counts, and says nothing about the drain's new session.
    if (draft && expected && session !== expected) return ackDraft(draft, { error, claimed, now })
    // A batch can move to a new session without changing its id. Older commands without --session can still report an archive, but a refusal streak needs a session.
    if ((expected && session !== expected) || (!session && !terminal)) {
      const why = session ? `the session for ${repo} changed after this wake was made` : `${paths.config} has no drain for ${repo}`
      throw problem("desk_drains_ack_target", "drains ack", why, "check the poll's config and session", "restore the poll's --config file and retry this command, or repeat the original poll for the new session")
    }
  }
  if (toAuthor) return ackDraft(draft, { error, claimed, gone: refused && (terminal || unresumableStreak(draft.offer, draft.offer.session, error, now)), now })
  // A delivery sets the successor going, also when its events have changed since.
  if (state?.successor && !error && expected === state.successor.to) tookOver(state.successor, wake)
  if (state && refused) {
    const gone = terminal ? error.slice(0, 200) : unresumableStreak(state, session, error, now)
    // A successor being started or checked keeps its record; a later failed wake must not replace it and start a second one.
    if (gone && state.targetGone && state.targetGone.session === session && (state.recoverAt || state.handoff || state.targetGone.candidate)) state.targetGone.at = new Date(now).toISOString()
    // `unconfirmed` names the session the waiting events may have reached: the app lost those sends without saying whether they arrived.
    else if (gone) {
      // What an earlier replacement that was called off left behind says nothing about this one.
      delete state.recoverAt
      delete state.recoverCheckpoint
      delete state.handoff
      state.targetGone = { session, at: new Date(now).toISOString(), error: gone, ...(state.unresumable?.session === session ? { unconfirmed: session } : {}) }
    }
    if (gone && draft) rememberWaiting(state, state.targetGone.at, draft)
  }
  // A session told to stop took this wake just before the notice. It may do nothing with it, so its successor gets these events too.
  if (state?.targetGone && (state.handoff || state.targetGone.candidate) && !error) {
    state.targetGone.unconfirmed = state.targetGone.session
    return { ok: true, changed: true, reason: "the session was being replaced, so its successor gets these events too" }
  }
  // Any delivery shows the session resumes: a run of refusals starts again from nothing, and a successor not yet started for it is called off.
  if (state && !error && state.unresumable) {
    delete state.unresumable
    if (state.targetGone?.unconfirmed && !state.recoverAt && !state.targetGone.candidate) delete state.targetGone
  }
  if (draft) {
    if (!error) delete state.targetGone
    return ackDraft(draft, { error, claimed, now })
  }
  if (!state) return { ok: true, changed: false, reason: "nothing is waiting" }
  // `over` says these events are gone, so this callback is finished with. A lost list, or events only held back for a read, prove nothing.
  const over = !error && Array.isArray(state.pending) && !state.pending.some(event => event.waitForRead)
  if (state.pending.length === 0) return { ok: true, changed: false, ...(over && { over }), reason: "nothing is waiting" }
  let events = deliverable(state)
  if (wakeId(repo, events) !== wake && state.wakeWatch?.id === wake) {
    const offered = new Set(state.wakeWatch.numbers)
    events = events.filter(event => offered.has(event.number))
  }
  if (wakeId(repo, events) !== wake) return { ok: true, changed: false, ...(over && { over }), reason: "the waiting events changed after this wake was made, so the next poll sends them again" }
  if (events.some(event => event.carryOn || event.lapsed) && (!paths.config || claimOwner(readDrainConfig(paths.config).find(item => item.repo === repo)) !== state.claimOwner)) return { ok: true, changed: false, reason: "the claim owner changed; run drains poll again" }
  if (claimed) {
    const watch = state.wakeWatch
    if (watch?.id === wake && watch.offeredSession === session) {
      watch.refusal ??= "first"
      if (watch.refusal === "reoffered") watch.refusal = "repeated"
    }
    state.lastError = `wake delivery unconfirmed: ${error}`
    return { ok: true, changed: true, reason: "delivery unconfirmed; kept the original batch pending" }
  }
  delete state.wakeWatch
  if (error) {
    state.lastError = `the wake was not delivered: ${error}`
  } else {
    if (state.lastError?.startsWith("wake delivery unconfirmed:")) delete state.lastError
    delete state.targetGone
    if (state.successor) {
      delete state.successor.unconfirmed
      tookOver(state.successor, wake)
    }
    state.lastWakeCount = events.length
    recoverReviewOffers(state, undefined, now)
    for (const event of events) {
      if (event.lookAgain) recordReviewOffer(state, event.number, event.lookAgain, now)
      if (event.lapsed) state.seen[event.number].notifiedLapse = event.lapsed
      if (offeredDaily(event.carryOn)) {
        const { id, at } = event.carryOn
        state.seen[event.number].dailyOffer = { id, at, offeredAt: new Date(now).toISOString() }
      }
      if (event.released && event.localOnly) {
        const { id, at } = event.released
        state.seen[event.number].dailyOffer = { id, at, offeredAt: new Date(now).toISOString() }
      }
      if (event.carryOn?.merged) {
        const told = state.seen[event.number].notifiedMerges ??= []
        if (!told.includes(event.carryOn.merged)) told.push(event.carryOn.merged)
      }
      if (!event.carryOn?.handoff) continue
      const sent = state.seen[event.number].notifiedHandoffs ??= []
      if (!sent.includes(event.carryOn.handoff)) sent.push(event.carryOn.handoff)
    }
    state.lastWakeAt = new Date(now).toISOString()
    state.turns = [...(state.turns ?? []), state.lastWakeAt].filter((at) => now - Date.parse(at) <= 2 * TURN_MS).slice(-TURNS_KEPT)
    const delivered = new Set(events)
    state.pending = state.pending.filter(event => !delivered.has(event))
    // Only a batch made entirely of still-pending events can return after a partial delivery.
    if (state.successor?.batches) {
      const pending = new Set(state.pending.map(event => event.number))
      for (const [id, numbers] of Object.entries(state.successor.batches)) {
        if (!numbers.every(number => pending.has(number))) delete state.successor.batches[id]
      }
    }
  }
  return { ok: true, changed: true, reason: error ? "recorded the failed delivery; the events stay waiting" : "cleared the delivered events" }
}

// ── A drain whose session is archived or gone ──

export function shepherdCommand({ env, homeDir }) {
  const installed = path.join(homeDir, "Library", "Application Support", "housesitter", "releases", "shepherd", "current", "bin", "shepherd.mjs")
  if (env.DESK_DRAINS_SHEPHERD) return [env.DESK_DRAINS_SHEPHERD]
  if (existsSync(installed)) return [process.execPath, installed]
  return ["shepherd"]
}

const noCheckpoint = (session) => `left no checkpoint of its open work. The record is its claims and status comments on the open issues and pull requests, and its history in \`session-state/${session}/events.jsonl\` under the Copilot home (\`events.jsonl.gz\` if it was compressed). Search that file for what you need, because it can be too large to load.`

/** The first message of a drain's successor. Its first line is what Shepherd reads to archive the predecessor once the successor has taken over. */
export function successorKickoff({ repo, predecessor, account, checkpoint }) {
  return [
    `Succeeds: ${predecessor}`,
    `You are the long-running issue drain for ${repo}, taking over from session ${predecessor}, which was archived or can no longer be resumed. Desk's poller delivers new and changed issues to you as wakes and keeps the ones it could not deliver, so the first wake carries what was waiting.`,
    checkpoint
      ? `Session ${predecessor} saved a checkpoint of its open work: ${checkpoint}. After your first wake, read it before you hand out work. Its claims, workers and reviewers are now yours to follow.`
      : `Session ${predecessor} ${noCheckpoint(predecessor)} After your first wake, check those claims before you hand out work.`,
    "Load and follow the `draining-issues` skill exactly: post a visible acknowledgement on every issue, preserve other owners' claims, and close an issue only when its promise is verified.",
    "Keep exactly one of these labels on each issue you touch, creating them if missing: `drain: triaged`, `drain: in progress`, `drain: blocked`, `drain: needs ari`. Use `drain: needs ari` only for a real human decision or right, and say exactly what he must decide.",
    ...(account ? [`Work on GitHub as ${account}.`] : []),
    "Reply only to acknowledge this handoff. Wait for the first wake before acting so Desk can verify your first response. Then read the open issues and drain what is waiting. When the backlog is empty, go idle.",
  ].join("\n\n")
}

/**
 * Starts the successor, or carries on with the start an earlier call with this `key` began: Shepherd makes one session a key and sends its first
 * message once, however often it is asked and whoever asks. A launch is a candidate until its first reply confirms the requested setup.
 */
export function startSuccessor({ repo, predecessor, account, key, checkpoint }, { spawn = spawnSync, env = process.env, homeDir = os.homedir(), readSetup = sessionSetup, timeout = SHEPHERD_MS } = {}) {
  const expected = readSetup(predecessor, env)
  if (!expected) return { ok: false, code: "drain_setup_unverified", error: SETUP_UNVERIFIED }
  const [program, ...lead] = shepherdCommand({ env, homeDir })
  const result = spawn(program, [...lead, "create", "--project", repo, "--name", `Drain: ${repo}`, "--prompt", successorKickoff({ repo, predecessor, account, checkpoint }), "--mode", "autopilot",
    "--model", expected.model, "--reasoning-effort", expected.reasoning_effort, "--context-tier", expected.context_tier, "--idempotency-key", key,
    "--why", `Desk starts the successor of the archived drain ${predecessor} for ${repo}`, "--json"], { encoding: "utf8", timeout, env, windowsHide: true })
  let out = null
  try {
    out = JSON.parse(String(result.stdout))
  } catch {}
  // A session without its first message never replies, and the drain would wait on it for good. When Shepherd can't say, the session's own record does.
  if (out?.session_id && (out.ok || readSetup(out.session_id, env, "kickoff")?.id === predecessor)) return { ok: true, session: String(out.session_id), expected }
  // Without the key a repeat could make a second session, and Shepherd refused this call before it sent anything.
  if (out?.error?.code === "unknown-flag") return { ok: false, code: "shepherd_outdated", error: "Update Shepherd to 0.22.24 or later. The next poll then starts the successor." }
  const why = out?.error?.message || out?.error || String(result.stderr ?? "").trim().split("\n")[0] || result.error?.message || "shepherd create printed no session"
  return { ok: false, error: String(why).slice(0, 200) }
}

/**
 * A drain whose wake failed because its session is archived or gone starts a successor session and sends its wakes there from then on,
 * so nothing waits for a person. The successor's first line says `Succeeds: <old id>`. The drain config stays as it is: the pointer is
 * kept in the drain's state and lapses if the configured session changes. A start that hasn't finished is carried on at every poll, by whichever
 * process gets there: `recoverAt`, saved before the first try, is when its key was made.
 *
 * A session that is still working is told first (replaced-drain.cjs), and its successor waits until its checkpoint is saved or it stops.
 */
export function recoverDrainTarget({ paths, repo, now, start = startSuccessor, timeout, env = process.env, readSetup = sessionSetup }) {
  const drain = paths.config && readDrainConfig(paths.config).find((entry) => entry.repo === repo)
  let state = readDrainStates(paths.state)[repo]
  if (!drain || drain.pickupJournal || !state?.targetGone) return { ok: true, changed: false, reason: "the drain's session is not known to be archived" }
  let prior = JSON.stringify(state)
  const moved = { ok: true, changed: false, reason: "another process changed this drain; the next poll looks again" }
  const save = result => updateStates(paths.state, (states, broken) => {
    if (broken || JSON.stringify(states[repo]) !== prior) return { result: moved }
    states[repo] = state
    return { write: true, result }
  })
  const predecessor = sessionOf(drain, state)
  if (state.targetGone.session && state.targetGone.session.length < predecessor.length && sameAlertTarget([drain], state, predecessor, state.targetGone.session)) {
    // Setup and notices live under the full ID. No start with only a prefix could verify that setup.
    state.targetGone.session = predecessor
    delete state.recoverAt
  }
  if (state.targetGone.session !== predecessor) {
    delete state.targetGone
    delete state.recoverAt
    delete state.recoverCheckpoint
    delete state.handoff
    delete state.owed
    return save({ ok: true, changed: false, reason: "the configured drain session changed" })
  }
  // Recovery can begin in the receipt callback. Save the waiting issues before a later poll can replace their timestamps.
  if (state.pending.length) rememberWaiting(state, new Date(now).toISOString())
  const home = drainsHome({ env })
  let started = state.targetGone.candidate
  if (!started) {
    let since = state.recoverAt
    // Without its setup no successor can start, so nobody would take over from a session stopped now.
    const startable = hasNotice(home, predecessor, repo) || Boolean(readSetup(predecessor, env))
    // A start already begun is carried on under its key. Its first wake then waits for the checkpoint instead.
    if (!since && startable) {
      const owed = owesCheckpoint(home, predecessor, repo, now, env)
      if (owed && !state.handoff) {
        state.handoff = { session: predecessor, at: new Date(now).toISOString() }
        const conflict = save()
        if (conflict) return conflict
        prior = JSON.stringify(state)
      }
      if (owed) {
        leaveNotice(home, predecessor, repo, now)
        state.targetGone.error = `waiting since ${state.handoff.at} for session ${predecessor} to save its checkpoint or stop working; it ${wasTold(home, predecessor, repo) ? "has" : "hasn't yet"} seen the notice`
        return save({ ok: true, changed: false, reason: state.targetGone.error })
      }
    }
    if (startable) leaveNotice(home, predecessor, repo, now)
    if (!(now - Date.parse(since) < CREATE_KEY_MS)) {
      since = new Date(now).toISOString()
      state.recoverAt = since
      // Shepherd refuses a key whose kickoff changed, so what it says about the checkpoint is settled with the key.
      const saved = savedCheckpoint(home, predecessor, repo)
      if (saved) state.recoverCheckpoint = { file: saved.file, at: saved.at }
      else delete state.recoverCheckpoint
      const conflict = save()
      if (conflict) return conflict
    }
    const checkpoint = state.recoverCheckpoint?.file
    started = start({ repo, predecessor, account: drain.account, key: `desk drain ${repo} ${predecessor} ${since}`, ...(checkpoint ? { checkpoint } : {}) }, { timeout, env })
    state = readDrainStates(paths.state)[repo]
    if (state?.recoverAt !== since) return { ok: true, changed: false, reason: "another process finished this start meanwhile" }
    prior = JSON.stringify(state)
    state.targetGone ??= { session: predecessor }
  }
  if (started.ok) {
    // Its setup may have become readable only for the start itself.
    leaveNotice(home, predecessor, repo, now)
    const problem = firstReplyProblem(started.session, started.expected, env)
    if (problem) {
      delete state.recoverAt
      state.targetGone.candidate = started
      state.targetGone.error = `${started.session}: ${problem}`
      return save({ ok: false, changed: false, error: state.targetGone.error })
    }
    // Wakes the app lost may still have reached the predecessor (or, after a second handoff, the session before it), so the successor's first wake says so.
    const unconfirmed = state.targetGone.unconfirmed ?? (state.successor?.to === predecessor ? state.successor.unconfirmed : undefined)
    // Earlier drains stay listed, because any of them can still be working. What the predecessor was told of one it still took over from is told again.
    const earlier = state.successor?.to === predecessor ? state.successor.handovers ?? [] : []
    const handovers = [{ session: predecessor, owed: true, ...(state.recoverCheckpoint ? { checkpointAt: state.recoverCheckpoint.at } : {}) },
      ...earlier.map(({ session, owed, checkpointAt }) => (owed ? { session, owed } : { session, checkpointAt }))]
    state.successor = { from: drain.session, to: started.session, predecessor, at: new Date(now).toISOString(), ...(unconfirmed ? { unconfirmed } : {}), unmet: true, handovers }
    delete state.recoverCheckpoint
    delete state.handoff
    delete state.unresumable
    delete state.targetGone
    delete state.recoverAt
    delete state.lastError
  } else {
    state.targetGone.error = `starting its successor failed: ${started.error}`
  }
  return save({ ok: started.ok, changed: started.ok, ...(started.ok ? { session: started.session, predecessor } : { error: started.error }) })
}

// ── GitHub ──

/** What a non-OK answer means: GitHub's own server failing (5xx) clears by itself; only a 401 (a refused credential) is for the person to fix; any other refusal is reported as the answer GitHub gave, with no credential diagnosis. */
function failedAnswer(status, route, useGhToken) {
  if (status >= 500) return Object.assign(new Error(`Wait for the next poll: GitHub's server answered HTTP ${status} for ${route} (asked twice); this usually clears on its own and needs nothing from you`), { code: "drains_github_server_error", status })
  if (useGhToken && (status === 401 || (route === "/user" && status === 403))) return new GhTokenError("refused", `GitHub refused GH_TOKEN (HTTP ${status} for ${route}). Set a user token for the configured account and retry drains poll.`, status)
  if (status === 401) return Object.assign(new Error(`Check gh auth status, then try again: GitHub answered HTTP ${status} for ${route}, which means the token was refused`), { code: "drains_check_gh_auth_status_then", status })
  return Object.assign(new Error(`Read GitHub's answer, then fix its cause: GitHub refused the request with HTTP ${status} for ${route}; that is not by itself a credential problem`), { code: "drains_github_refused", status })
}

/** What GitHub said about when to come back: its Retry-After (seconds) and its window reset, kept as milliseconds when they are numbers, with when the answer arrived. */
function retrySignals(headers, receivedAt) {
  const after = headers.get("retry-after")
  const reset = Number(headers.get("x-ratelimit-reset"))
  return { receivedAt, exhausted: headers.get("x-ratelimit-remaining") === "0", ...(after !== null && after.trim() !== "" && Number.isFinite(Number(after)) ? { retryAfterMs: Number(after) * 1000 } : {}), ...(Number.isFinite(reset) && reset > 0 ? { resetAt: reset * 1000 } : {}) }
}

export const rateLimitMessage = (message) => /\brate limit exceeded\b|\bexceeded (?:a |the |your )?(?:secondary |api )?rate limit\b/iu.test(message)

/** A page of an oldest-first list reaches back to `since` when any of its dated items is not newer: nothing before it can be news. */
const reachesBack = (since) => (page) => page.some((item) => typeof item.created_at === "string" && item.created_at <= since)

const GH_ENV_OVERRIDES = new Set(["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GH_HOST"])

/** Environment for running `gh` against its keyring: strips ambient token/host overrides (case-insensitively on Windows) and adds POSIX Homebrew/local bin folders without corrupting Windows' `;`-delimited `Path`/`PATH`. */
export function ghCliEnv(env, platform = process.platform) {
  const cleaned = {}
  for (const [key, value] of Object.entries(env)) {
    if (GH_ENV_OVERRIDES.has(platform === "win32" ? key.toUpperCase() : key)) continue
    cleaned[key] = value
  }
  if (platform !== "win32") cleaned.PATH = ["/opt/homebrew/bin", "/usr/local/bin", cleaned.PATH].filter(Boolean).join(":")
  return cleaned
}

async function savedToken(account, { spawn, env, pauseMs, signal, remaining }) {
  const tokenArgs = ["auth", "token", "--hostname", "github.com", ...(account ? ["--user", account] : [])]
  const cleaned = ghCliEnv(env)
  let token = ""
  let transient = ""
  for (let attempt = 1; attempt <= TOKEN_TRIES && !token; attempt++) {
    signal?.throwIfAborted()
    const result = spawn("gh", tokenArgs, { encoding: "utf8", timeout: Math.min(TOKEN_MS, remaining()), env: cleaned, windowsHide: true })
    token = result.status === 0 ? String(result.stdout ?? "").trim() : ""
    if (token) break
    const said = String(result.stderr ?? "").trim().split("\n")[0]
    // Only gh's own "no oauth token" (or a clean empty answer) means the account is not signed in; a timeout, a signal, a keyring that is busy or locked, or any other message is a read that failed and is tried again.
    transient = (result.status === null && result.error?.code !== "ENOENT") || (result.status !== 0 && said && !NO_TOKEN.test(said)) ? (said || result.error?.message || `gh stopped (${result.signal ?? "no status"})`) : ""
    if (!transient) break
    if (attempt < TOKEN_TRIES) await pause(pauseMs * attempt, undefined, { signal })
  }
  if (!token && transient) throw Object.assign(new Error(`Wait for the next poll, which reads the token again: the GitHub CLI's token read for ${account ?? "its active account"} gave no answer, probably because the keyring was busy or slow (${transient.slice(0, 160)})`), { code: "drains_github_cli_token_unavailable", transient: true })
  if (!token) throw Object.assign(new Error(`Sign in the GitHub CLI: the GitHub CLI has no token for ${account ?? "its active account"} (run \`gh auth login --hostname github.com\`)`), { code: "drains_sign_in_the_github_cli" })
  return token
}

class GhTokenError extends Error {
  constructor(reason, message, status) {
    super(message)
    this.code = `drains_gh_token_${reason}`
    this.status = status
  }
}

function environmentToken(env, platform) {
  // A Windows environment copied into a plain object can contain several spellings of one name.
  const names = Object.keys(env).filter(key => ["GH_TOKEN", "GITHUB_TOKEN"].includes(platform === "win32" ? key.toUpperCase() : key))
  if (names.length > 1) throw new GhTokenError("ambiguous", "Set only GH_TOKEN and retry drains poll. More than one GitHub token variable is set.")
  const token = names.length && names[0].toUpperCase() === "GH_TOKEN" && env[names[0]]
  if (!isText(token) || !/^[!-~]+$/u.test(token)) throw new GhTokenError("missing", "Set GH_TOKEN to a single user token without spaces in the runner’s environment, then retry drains poll.")
  return token
}

// Tells one token from the next without keeping it.
const tokenMark = token => createHash("sha256").update(token).digest("hex")

/** Only saved logins may use the daily login cache. An opted-in drain verifies this run's token against its configured account. */
export async function connectGithub(account, { spawn = spawnSync, fetchImpl: rawFetch = fetch, env = process.env, platform = process.platform, useGhToken, login: knownLogin, verifyLogin, pauseMs = TOKEN_PAUSE_MS, clock = Date.now, signal, remaining = () => TOKEN_MS } = {}) {
  const token = useGhToken ? environmentToken(env, platform) : await savedToken(account, { spawn, env, pauseMs, signal, remaining })
  // Every answer is also one line in the host's gh spend ledger (when it has one), and a read is held under its quota floor.
  const fetchImpl = ledgeredFetch(rawFetch, { env: useGhToken ? { ...env, GH_TOKEN: token } : env, login: () => account || knownLogin || activeLogin(env), verifyUser: useGhToken, label: "desk-drain" })
  // What this connection spent and what GitHub says is left in the account's window; a 304 answer costs nothing against it.
  const meter = { total: 0, notModified: 0, quota: null, graphqlQuota: null, graphqlCost: 1 }
  // Transport diagnostics and JSON parse errors may echo a header or part of a response.
  const readError = error => {
    if (error instanceof SpendHeld) throw Object.assign(new Error(error.message), { code: "drains_rate_limited", status: 429, rateLimited: true, held: true })
    if (useGhToken) throw new GhTokenError("unverified", "GitHub did not return a readable answer. Check the connection and retry drains poll.")
    throw error
  }
  // A read that GitHub answers with a 5xx is asked once more, at once: its own server failing usually clears. Only reads are repeated, never a write.
  const readSignal = stop => {
    signal?.throwIfAborted()
    return AbortSignal.any([signal, stop, AbortSignal.timeout(30_000)].filter(Boolean))
  }
  const readTwice = async (url, init) => {
    let response = await fetchImpl(url, init())
    meter.total += 1
    if (response.status >= 500) {
      response = await fetchImpl(url, init())
      meter.total += 1
    }
    return response
  }
  const get = async (route, { etag, observe = false, stop } = {}) => {
    const response = await readTwice(`https://api.github.com${route}`, () => ({
      headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "desk-issue-drains", ...(etag ? { "If-None-Match": etag } : {}), ...(observe ? { "Cache-Control": "no-cache" } : {}) },
      signal: readSignal(stop),
    })).catch(readError)
    const remaining = response.headers.get("x-ratelimit-remaining")
    if (remaining !== null && response.headers.get("x-ratelimit-resource") !== "graphql") meter.quota = lowerQuota(meter.quota, { remaining: Number(remaining), limit: Number(response.headers.get("x-ratelimit-limit")), reset: Number(response.headers.get("x-ratelimit-reset")), at: new Date().toISOString() }, clock())
    if (response.status === 304) {
      meter.notModified += 1
      return { notModified: true }
    }
    if (!response.ok) {
      // A 429, or a 403 that GitHub says is the rate limit, is the hourly quota running out, not a refused token.
      const said = response.status === 403 ? await response.text().catch(() => "") : ""
      if (response.status === 429 || (response.status === 403 && (remaining === "0" || response.headers.has("retry-after") || /rate limit/iu.test(said)))) {
        const reset = Number(response.headers.get("x-ratelimit-reset"))
        const until = Number.isFinite(reset) && reset > 0 ? new Date(reset * 1000).toISOString() : "the next window"
        const signals = retrySignals(response.headers, clock())
        const wording = signals.exhausted ? `GitHub's hourly API limit is used up, rate limited until ${until}` : Number.isFinite(signals.retryAfterMs) ? `GitHub asked to wait ${Math.ceil(signals.retryAfterMs / 1000)}s before this read is retried` : remaining === null ? `GitHub rate limited this read, rate limited until ${until}` : "GitHub rate limited this read (not the hourly pool)"
        throw Object.assign(new Error(`Wait for the quota to reset: ${wording} (HTTP ${response.status} for ${route.split("?")[0]})`), { code: "drains_rate_limited", status: response.status, rateLimited: true, ...signals })
      }
      throw failedAnswer(response.status, route.split("?")[0], useGhToken)
    }
    const link = response.headers.get("link") ?? ""
    const last = Number(/<[^>]*[?&]page=(\d+)[^>]*>;\s*rel="last"/u.exec(link)?.[1])
    if (observe && Number(response.headers.get("age")) !== 0) {
      if (useGhToken && route === "/user") throw new GhTokenError("unverified", "Retry drains poll when GitHub can return a fresh account check for GH_TOKEN.")
      throw seedClockError()
    }
    return { body: await response.json().catch(readError), next: /rel="next"/u.test(link), last: Number.isInteger(last) ? last : null, etag: response.headers.get("etag"),
      ...(observe ? { observedAt: response.headers.get("date") } : {}) }
  }
  const all = async (route, keepReserve = false) => {
    const items = []
    const join = route.includes("?") ? "&" : "?"
    let more = true
    for (let page = 1; more; page++) {
      const hold = keepReserve && quotaHold(meter.quota, null, clock())
      if (hold) throw Object.assign(new Error(`Wait for GitHub's quota to reset: ${hold}`), { code: "drains_rate_limited" })
      const { body, next } = await get(`${route}${join}per_page=${PAGE}&page=${page}`).catch(error => { throw Object.assign(error, { page }) })
      if (!Array.isArray(body)) throw Object.assign(new Error(`Wait for the next poll: GitHub gave no list for ${route}.`), { code: "drains_list_incomplete", page })
      items.push(...body)
      more = next
    }
    return items
  }
  // The newest part of an oldest-first list, which GitHub cannot filter by time: the first page says where the list ends, then pages
  // are read from the end backwards until `stop(page)` says the page reaches back far enough. The cost follows what is new, not the
  // length of the history. A page that cannot be read is an error, never an empty answer; a list whose end is not known is read whole.
  const recent = async (route, stop) => {
    const join = route.includes("?") ? "&" : "?"
    const first = await get(`${route}${join}per_page=${PAGE}&page=1`)
    if (!first.next) return first.body
    if (first.last === null) return all(route)
    const pages = []
    // The list may have grown since the first answer: the named last page is read as it is now, and any page its answer links on to is followed, as `all` would.
    let top = await get(`${route}${join}per_page=${PAGE}&page=${first.last}`)
    pages.push(top.body)
    for (let page = first.last + 1; top.next; page++) {
      top = await get(`${route}${join}per_page=${PAGE}&page=${page}`)
      pages.push(top.body)
    }
    if (!stop(pages[0], 1)) {
      for (let page = first.last - 1, read = 2; page >= 1; page--, read++) {
        const { body } = page === 1 ? first : await get(`${route}${join}per_page=${PAGE}&page=${page}`)
        pages.unshift(body)
        if (page === 1 || stop(body, read)) break
      }
    }
    return pages.flat()
  }
  // A write: the answer is returned, never thrown on, because a refused merge or dispatch is an outcome the caller reports.
  const send = async (method, route, payload) => {
    const response = await fetchImpl(`https://api.github.com${route}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "desk-issue-drains", ...(payload === undefined ? {} : { "Content-Type": "application/json" }) },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
      signal: AbortSignal.timeout(30_000),
    })
    meter.total += 1
    const body = await response.json().catch(() => ({}))
    const throttled = response.status === 429 || (response.status === 403 && (response.headers.has("retry-after") || response.headers.get("x-ratelimit-remaining") === "0" || rateLimitMessage(body?.message)))
    const timing = throttled ? { rateLimited: true, ...retrySignals(response.headers, clock()) } : {}
    return { ok: response.ok, status: response.status, body, ...timing }
  }
  // GraphQL has its own quota window: its headers are kept apart from the REST reading, and a failure names this API.
  const graphql = async (query, variables, { allowPartial = false, stop } = {}) => {
    const response = await readTwice("https://api.github.com/graphql", () => ({
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "desk-issue-drains", "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
      signal: readSignal(stop),
    })).catch(readError)
    const remaining = response.headers.get("x-ratelimit-remaining")
    if (remaining !== null) meter.graphqlQuota = { remaining: Number(remaining), limit: Number(response.headers.get("x-ratelimit-limit")), reset: Number(response.headers.get("x-ratelimit-reset")), at: new Date().toISOString() }
    const payload = response.ok ? await response.json().catch(() => null) : null
    const errors = Array.isArray(payload?.errors) ? payload.errors : []
    const limited = response.status === 429 || (response.status === 403 && remaining === "0") || errors.some((error) => error?.type === "RATE_LIMITED")
    if (limited) {
      const reset = Number(response.headers.get("x-ratelimit-reset"))
      const until = Number.isFinite(reset) && reset > 0 ? new Date(reset * 1000).toISOString() : "the next window"
      throw Object.assign(new Error(`Wait for the quota to reset: GitHub's hourly GraphQL limit is used up, rate limited until ${until} (HTTP ${response.status} for /graphql)`), { code: "drains_rate_limited", status: response.status, rateLimited: true })
    }
    if (!response.ok) throw failedAnswer(response.status, "/graphql", useGhToken)
    if (!payload || typeof payload.data !== "object" || payload.data === null || (!allowPartial && errors.length > 0)) {
      const said = errors.length > 0 && !useGhToken ? errors.map((error) => String(error?.message ?? "")).join("; ").slice(0, 160) : "no data"
      throw Object.assign(new Error(`Read GitHub's answer, then retry on the next poll: its GraphQL answer for the issue's edit history was refused or unreadable (${said}); that is not by itself a credential problem`), { code: "drains_graphql_failed" })
    }
    return allowPartial ? { data: payload.data, errors } : payload.data
  }
  // One page of an issue's edit history, from its start or, with `backward`, from its end, after `cursor`. `hasMore` says whether
  // more lies beyond in that direction; `total` and `updatedAt` are the issue's as this page saw them.
  const editPage = async (repo, number, { backward = false, cursor = null, snapshot = false } = {}) => {
    const [owner, name] = repo.split("/")
    const data = await graphql(snapshot ? PICKUP_EDITS : backward ? EDITS_BACKWARD : EDITS_FORWARD, { owner, name, number, cursor })
    if (Number.isFinite(data.rateLimit?.cost)) meter.graphqlCost = data.rateLimit.cost
    const found = data.repository?.issue
    if (!found) return null
    const connection = found.userContentEdits
    const info = connection?.pageInfo
    if (!Array.isArray(connection?.nodes) || typeof info?.[backward ? "hasPreviousPage" : "hasNextPage"] !== "boolean") return { edits: null }
    return {
      updatedAt: found.updatedAt,
      ...(snapshot ? { nodeId: found.id, title: found.title, body: found.body, state: found.state?.toLowerCase() } : {}),
      total: connection.totalCount,
      edits: connection.nodes.map((node) => ({ id: node?.id ?? null, editedAt: node?.editedAt ?? null, deletedAt: node?.deletedAt ?? null, editor: node?.editor ? { type: node.editor.__typename ?? null, login: node.editor.login ?? null } : null })),
      hasMore: backward ? info.hasPreviousPage : info.hasNextPage,
      cursor: backward ? info.startCursor : info.endCursor,
    }
  }
  // Who the token really is decides which comments are the drain's own, so each drain's account is resolved from the token that polls its repository.
  const usage = { quota: () => meter.quota, calls: () => ({ total: meter.total, notModified: meter.notModified }) }
  let login
  if (useGhToken) {
    try {
      login = (await get("/user", { observe: true })).body?.login
      if (!isText(login) || login.toLowerCase() !== account?.toLowerCase()) throw new GhTokenError("account", "GH_TOKEN did not identify the configured account. Set that account’s user token and retry drains poll.")
    } catch (error) {
      // Count the attempt, but never put a different or unidentified user's quota on this account.
      const tokenPause = error.exhausted && error.resetAt ? { until: error.resetAt, token: tokenMark(token) } : undefined
      throw Object.assign(error, { usage: { calls: usage.calls, tokenPause } })
    }
  } else {
    login = verifyLogin ? (await get("/user", { observe: true })).body.login :
      knownLogin || (await get("/user").then(({ body }) => String(body.login ?? ""), () => "")) || account || ""
  }
  return {
    login,
    ...usage,
    // Names this login and token together without holding the token, so a refreshed credential for the same login is told apart.
    credentialEpoch: createHash("sha256").update(`${login}\0${token}`).digest("hex"),
    openIssuePage: (repo, page) => get(`/repos/${repo}/issues?state=open&sort=updated&direction=desc&per_page=${PAGE}&page=${page}`),
    openIssues: async (repo) => (await all(`/repos/${repo}/issues?state=open&sort=updated&direction=desc`)).filter((issue) => !issue.pull_request),
    seedListing: async (repo, from) => {
      const route = `/repos/${repo}/issues?state=open&sort=updated&direction=desc`
      const observe = { observe: true }
      from ??= (await get(`${route}&per_page=1`, observe)).observedAt
      if (!validTime(from)) throw seedClockError()
      const issues = []
      let through = from
      for (let page = 1; ; page++) {
        const result = await get(`${route}&per_page=${PAGE}&page=${page}`, observe)
        if (!validTime(result.observedAt) || beforeTime(result.observedAt, through)) throw seedClockError()
        through = result.observedAt
        const rows = result.body.filter(issue => !issue.pull_request)
        if (rows.some(issue => beforeTime(through, issue.updated_at))) throw seedClockError()
        issues.push(...rows)
        if (!result.next) return { issues, from, through }
      }
    },
    comments: (repo, issue, since, stop) => {
      const route = `/repos/${repo}/issues/${issue}/comments?since=${encodeURIComponent(since)}`
      return stop ? recent(route, stop) : all(route, since === ALL_COMMENTS_SINCE)
    },
    issueEvents: (repo, issue, since) => (since ? recent(`/repos/${repo}/issues/${issue}/events`, reachesBack(since)) : all(`/repos/${repo}/issues/${issue}/events`)),
    changedIssues: async (repo, since, etag) => {
      const route = `/repos/${repo}/issues?state=all&sort=updated&direction=desc&since=${encodeURIComponent(since)}&per_page=${PAGE}`
      const first = await get(`${route}&page=1`, { etag })
      if (first.notModified) return { notModified: true }
      const items = [...first.body]
      for (let page = 2, more = first.next; more; page++) {
        const { body, next } = await get(`${route}&page=${page}`)
        items.push(...body)
        more = next
      }
      return { issues: items, etag: first.etag }
    },
    get,
    send,
    graphqlQuota: () => meter.graphqlQuota,
    editPage,
    // What each pull request's description says and has said.
    pullTexts: async ids => {
      const { data } = await graphql(`query($ids: [ID!]!) { nodes(ids: $ids) { ... on PullRequest { id number body closedAt headRefName headRepository { nameWithOwner } textEdits: userContentEdits(first: 100) { totalCount nodes { diff editedAt } } } } }`, { ids }, { allowPartial: true })
      if (!Array.isArray(data?.nodes)) throw Object.assign(new Error("Wait for the next poll: GitHub didn't give the texts of the pull requests that referenced it."), { code: "drains_claim_unverified" })
      return data.nodes.filter(Boolean)
    },
    // The texts each comment had before its newest, oldest first. One is left out when GitHub didn't give them all. At 100 it may have dropped some.
    earlierTexts: async ids => {
      const known = ids.filter(id => isText(id))
      const texts = new Map()
      for (let at = 0; at < known.length; at += NEWS_BATCH) {
        const { data } = await graphql(`query($ids: [ID!]!) { nodes(ids: $ids) { ... on IssueComment { id userContentEdits(first: 100) { totalCount nodes { diff editedAt } } } } }`, { ids: known.slice(at, at + NEWS_BATCH) }, { allowPartial: true })
        for (const node of data?.nodes ?? []) {
          const edits = node?.userContentEdits
          if (!edits?.nodes?.length || edits.nodes.length >= PAGE || edits.totalCount !== edits.nodes.length || edits.nodes.some(edit => typeof edit?.diff !== "string" || !validTime(edit.editedAt))) continue
          texts.set(node.id, edits.nodes.toSorted((a, b) => Date.parse(a.editedAt) - Date.parse(b.editedAt)).slice(0, -1).map(edit => ({ body: edit.diff, at: edit.editedAt })))
        }
      }
      return texts
    },
    // True or false once every note's history was read, and undefined when GitHub didn't answer for all of them.
    commentsRemovedWait: async (notes, affordable) => {
      const candidates = notes.filter(note => isText(note.node_id) && isText(note.user?.login))
      if (candidates.length !== notes.length) return undefined
      let removed = false
      let incomplete = false
      let unanswered = false
      for (let at = 0; at < candidates.length; at += NEWS_BATCH) {
        if (!affordable()) return undefined
        const batch = candidates.slice(at, at + NEWS_BATCH)
        const { data } = await graphql(`query($ids: [ID!]!) { nodes(ids: $ids) { ... on IssueComment { id body updatedAt userContentEdits(last: 20) { nodes { diff editedAt deletedAt editor { login } } } } } }`,
          { ids: batch.map(note => note.node_id) }, { allowPartial: true })
        if (!Array.isArray(data.nodes)) return undefined
        for (const note of batch) {
          const node = data.nodes.find(value => value?.id === note.node_id)
          if (!node || typeof node.body !== "string" || !validTime(node.updatedAt)) {
            incomplete = true
            continue
          }
          if (node.body !== note.body || Date.parse(node.updatedAt) !== Date.parse(note.updated_at)) {
            throw Object.assign(new Error("Check the comment's current revision on the next poll before offering its handoff."), { code: "drains_issues_deferred" })
          }
          const edits = node?.userContentEdits?.nodes
          if (!Array.isArray(edits)) unanswered = true
          if (!Array.isArray(edits) || removed) continue
          let body = note.body
          for (const edit of edits.toSorted((a, b) => Date.parse(b?.editedAt) - Date.parse(a?.editedAt))) {
            if (edit?.deletedAt) break
            if (typeof edit?.diff !== "string") {
              unanswered = true
              break
            }
            const prior = priorReviewEdit(edit.diff, body)
            if (!prior) break
            if (prior.removedTime && edit.editor?.login?.toLowerCase() === note.user.login.toLowerCase()) {
              removed = true
              break
            }
            body = prior.body
          }
        }
      }
      return incomplete || (unanswered && !removed) ? undefined : removed
    },
    graphqlCost: () => meter.graphqlCost,
    claimRefs: (repo, etag, stop) => readClaimRefs(get, repo, etag, stop),
    keptClaims: (repo, numbers, affordable = () => true, once = false) => readKeptClaims({ graphql, all, affordable, unlessRefused: unlessTokenRefused }, repo, numbers, once),
    claimChecks: (repo, candidates, account, affordable, deferred, stop) => checkClaims((query, variables, options) => graphql(query, variables, { ...options, stop }), repo, candidates, account, NEWS_BATCH, affordable, deferred),
    // A batch is read only while `affordable()` (the GraphQL quota above its reserve). Each issue's comments and timeline follow
    // independent cursors across bounded follow-up rounds; alias-scoped GraphQL errors leave only the failed issue(s) to REST while
    // keeping sibling issues and remaining batches; a batch-wide or transport failure ends the read and keeps earlier completed answers.
    newsOf: async (repo, items, affordable = () => true) => {
      const [owner, name] = repo.split("/")
      const out = new Map()
      for (let at = 0; at < items.length && affordable(); at += NEWS_BATCH) {
        const batch = items.slice(at, at + NEWS_BATCH).map(({ number, since }) => ({
          number, since,
          comments: new Map(), commentsWhole: false, commentsFloor: null, commentsDone: false, commentsCursor: null, commentsPages: 0,
          timeline: [], eventsWhole: false, timelineDone: false, timelineCursor: null, timelinePages: 0,
          touched: false,
        }))
        const byNumber = new Map(batch.map((slot) => [slot.number, slot]))
        let aborted = false
        while (affordable()) {
          const entries = batch
            .filter((slot) => !slot.commentsDone || !slot.timelineDone)
            .map((slot) => ({
              number: slot.number,
              comments: slot.commentsDone ? null : { after: slot.commentsCursor },
              timeline: slot.timelineDone ? null : { since: slot.since, after: slot.timelineCursor },
            }))
          if (entries.length === 0) break
          const answer = await graphql(newsQuery(entries), { owner, name }, { allowPartial: true }).catch(unlessTokenRefused(null))
          if (!answer) { aborted = true; break }
          if (Number.isFinite(answer.data.rateLimit?.cost)) meter.graphqlCost = answer.data.rateLimit.cost
          const failed = aliasFailures(answer.errors)
          const repository = answer.data.repository
          if (!failed || !repository) { aborted = true; break }
          for (const entry of entries) {
            const slot = byNumber.get(entry.number)
            const alias = `i${entry.number}`
            const found = failed.has(alias) ? null : repository[alias]
            if (!found) {
              if (entry.comments) { slot.commentsDone = true; slot.commentsWhole = false; slot.commentsFloor = null }
              if (entry.timeline) { slot.timelineDone = true; slot.eventsWhole = false }
              continue
            }
            slot.touched = true
            if (entry.comments) applyCommentsPage(slot, found.comments)
            if (entry.timeline) applyTimelinePage(slot, found.timelineItems)
          }
        }
        for (const slot of batch) if (slot.touched) out.set(slot.number, restNews(slot))
        if (aborted) break
      }
      return out
    },
    timeline: (repo, issue, since) => (since ? recent(`/repos/${repo}/issues/${issue}/timeline`, reachesBack(since)) : all(`/repos/${repo}/issues/${issue}/timeline`)),
    pull: async (repo, number) => (await get(`/repos/${repo}/pulls/${number}`)).body,
    issue: async (repo, number) => (await get(`/repos/${repo}/issues/${number}`)).body,
    openPulls: repo => all(`/repos/${repo}/pulls?state=open&sort=updated&direction=desc`, true),
    pullCommits: (repo, number) => all(`/repos/${repo}/pulls/${number}/commits`),
  }
}

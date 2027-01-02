// The Desk-problem filer: turns one failure of a Desk mechanism into a
// public issue on `ourostack/desk`, or recognizes an already-known one --
// the desk-problem skill's "Check for a known issue before filing" and
// "File, or mark known" steps (spec.md §1). A sibling module to
// `kaizen-file.js`, reusing its scrub, cap and client primitives rather than
// duplicating them (ruling 5): a Desk problem is a defect report with a
// different audience than a kaizen card (the operator's own friction
// opinion), so it never routes through `friction_add` or `fileKaizenCard`.
//
// Account selection (ruling 4): never a managed or Enterprise Managed User
// account, and never an account that cannot see `ourostack/desk`. This
// reuses `flush.js`'s `chooseAccount` -- which already asks every signed-in
// account about the store and rejects a managed login (`deliveryRoute`'s
// `MANAGED_LOGIN` check) or one the store refuses -- instead of
// re-implementing that check. The account recorded in this machine's own
// consent for `ourostack/desk`, if any, is preferred when `chooseAccount`
// also reports it as able to deliver; otherwise `chooseAccount`'s own pick
// (the active signed-in account, direct push preferred over a fork) is used.
// No suitable account is `not_filed: no_suitable_account`, carrying a
// paste-ready issue title and body so the agent can file it by hand. No new
// consent prompt is needed (ruling 4): reporting that Desk's own shared tool
// broke is not the operator's private data, and the target is always this
// one fixed public infrastructure repo, never a routed private store. A
// token is never logged, thrown or returned -- only ever passed to
// `issuesClient` and to `gh` as `GH_TOKEN` (`ghRunner`).
//
// Dedup (ruling 5): by the fingerprint marker embedded in the issue body,
// via `listIssues({ state: "all" })` -- never by title, since titles drift
// and the marker does not, and a closed-as-shipped or closed-as-wontfix
// issue is still "known" (refiling it would be pure noise).
//
// A known hit also maintains this account's recurrence comment on that issue (`recordRecurrence`): one comment per account, updated in
// place, so a drain can see whether the problem still happens.
//
// Rate limit: the same shape as `kaizen-file.js`'s `MAX_CARDS_PER_DAY`, a
// `desk_problem_filed` counter recorded in the same `status.json`
// (`outbox.js`'s `readStatus`/`updateStatus`), over cap is `held_cap`, never
// an error, never a retry loop.
//
// `src/factory/**` imports only `node:` built-ins and other `src/factory/`
// files.

import { defineCli, defineCommand } from "../lib/ouro-ui/registry/ouro/ax/ax-command.ts"
import { runCli } from "../lib/ouro-ui/registry/ouro/ax/cli.ts"
import { deskVersion } from "../package-metadata.js"

import { deskProblemFingerprint, normalizeErrorSignature } from "./desk-problem-fingerprint.js"
import { FINGERPRINT_PREFIX, deskProblemCard } from "./desk-problem-template.js"
import { beginFiling, compareVersions, endFiling, recordKnownHit, recordLostHit } from "./desk-problem-known.js"
import { endLaunch } from "./filer-launch.js"
import { pushesHeld } from "../runtime/push-hold.js"
import { chooseAccount, ghRunner } from "./flush.js"
import { isHeadlessFactorySession } from "./headless-flag.js"
import { readConsent, readStatus, updateStatus } from "./outbox.js"
import { fileOnce, issueWithMarker, issuesClient } from "./store-issues.js"

export const STORE = "ourostack/desk"
export const LABEL = "desk-problem"
export const MAX_PROBLEMS_PER_DAY = 5
const DAY_MS = 24 * 60 * 60 * 1000
// The whole filing attempt's own hard deadline (ruling 3, spec.md §1): callers that reach this from a
// bounded context (the detached filer script; a future caller with its own budget) pass their own
// `deadlineMs`. It bounds `chooseAccount` and every `gh` call this function itself makes afterward
// (`auth token`, the dedup listing, the create), never just the account lookup, so a hanging runner
// never leaves this function running past it -- see `desk_problem_file.test.js`'s deadline test.
// Each `gh` call gets only the time that is left, so several slow ones can't add up to more.
// The default is the detached filer's: nobody waits for it, so its limit only has to end an attempt that hangs.
const DEFAULT_DEADLINE_MS = 5 * 60_000
// The mechanism `mcp/call-outcomes.cjs` files under. It measures a whole computer, so its one fixed fingerprint can come back for a new cause:
// a closed issue stays the known one only while computers still move to the release that fixed it. One closed as not planned stays known. One closed
// as a duplicate doesn't, because the issue it points to can be fixed and closed later.
const CALLS_MECHANISM = "desk-calls"
const FIXED_SETTLES_MS = 7 * DAY_MS
const RECURRENCE_MARKER = "<!-- desk-problem-recurrence -->"
const RECURRENCE_LINES = {
  count: /^- Hits recorded from this account: (\d+)$/u,
  highest: /^- Highest Desk version seen: (\S+)$/u,
  host: /^- Latest hit host: `([^`]+)`$/u,
  date: /^- Last seen \(UTC\): (\d{4}-\d{2}-\d{2})$/u,
  closed: /^- Came back after its fix: yes, hit after the issue was closed$/u,
}

function recentFilings(status, now) {
  const filed = status.desk_problem_filed ?? {}
  const times = Array.isArray(filed[STORE]) ? filed[STORE].filter((at) => typeof at === "string" && now - Date.parse(at) < DAY_MS) : []
  return { filed, times }
}

const isVersion = (text) => compareVersions(text, text) !== null

// The higher of two recorded Desk versions; an unreadable one never beats a readable one.
function higherVersion(current, candidate) {
  if (current === undefined) return candidate
  if (!isVersion(candidate)) return current
  return !isVersion(current) || compareVersions(candidate, current) === 1 ? candidate : current
}

function recurrenceBody({ count, highest, host, date, closedHit }) {
  return [
    RECURRENCE_MARKER,
    "Desk problem recurrence recorded by one account. Each machine's own count is in its Desk status.",
    "",
    `- Hits recorded from this account: ${count}`,
    `- Highest Desk version seen: ${highest}`,
    `- Latest hit host: \`${host}\``,
    `- Last seen (UTC): ${date}`,
    ...(closedHit ? ["- Came back after its fix: yes, hit after the issue was closed"] : []),
  ].join("\n")
}

// The recurrence comment's values, or `null` when the body is not exactly one this function wrote.
function parseRecurrence(body) {
  const lines = body.split("\n")
  if (lines[0] !== RECURRENCE_MARKER) return null
  const values = {}
  for (const line of lines.slice(1)) {
    for (const [key, pattern] of Object.entries(RECURRENCE_LINES)) {
      const match = pattern.exec(line)
      if (match === null) continue
      if (values[key] !== undefined) return null
      values[key] = match[1] ?? true
    }
  }
  const count = Number(values.count)
  if (!Number.isSafeInteger(count) || count < 1 || values.host === undefined || values.date === undefined) return null
  if (values.highest !== "unknown" && !isVersion(values.highest)) return null
  return { count, highest: values.highest, date: values.date, closedHit: values.closed === true }
}

/**
 * Maintains this account's one recurrence comment on a known issue: created on the first hit, otherwise updated in place (never a new
 * comment per hit). A write happens at most once per UTC day, unless the running Desk version is higher than the comment's recorded one
 * or the issue is closed and the comment does not yet say it came back after its fix. Skipped writes are fine: each machine's local
 * `status.json` count stays authoritative. Never throws: `{ recorded: true }` or `{ recorded: false, code }`.
 */
async function recordRecurrence(env, { runner, token, number, closed, account, host, version, now }) {
  if (isHeadlessFactorySession(env)) return { recorded: false, code: "headless_session" }
  try {
    const client = issuesClient({ runner, repo: STORE, token })
    const date = new Date(now()).toISOString().slice(0, 10)
    const mine = (await client.listComments(number)).find((comment) => typeof comment.author === "string"
      && comment.author.toLowerCase() === account.toLowerCase() && comment.body.includes(RECURRENCE_MARKER))
    const previous = mine === undefined ? null : parseRecurrence(mine.body)
    if (previous !== null && previous.date === date && higherVersion(previous.highest, version) === previous.highest && (!closed || previous.closedHit)) {
      return { recorded: true }
    }
    const body = recurrenceBody({
      count: (previous?.count ?? 0) + 1,
      highest: higherVersion(previous?.highest, version),
      host,
      date,
      closedHit: (previous?.closedHit ?? false) || closed,
    })
    if (mine === undefined) await client.createComment(number, body)
    else await client.updateComment(mine.id, body)
    return { recorded: true }
  } catch (error) {
    return { recorded: false, code: typeof error?.code === "string" ? error.code : "record_failed" }
  }
}

/**
 * The account that may file to `ourostack/desk` (ruling 4), or the reason none can:
 * `{ account }` or `{ account: null, reason }`, `reason` being one of `chooseAccount`'s own
 * `ACCOUNT_RESULTS` (`"deadline"` included -- surfaced as-is rather than folded into
 * `no_suitable_account`, so a caller can tell a hanging runner from a genuinely unusable account).
 * Never prints a token: `chooseAccount` keeps every token in memory and this function never reads
 * one out of it. `chooseAccount` itself already converts every failure (no signed-in account, only
 * a managed login, the store unreachable, a misbehaving runner, its own deadline) into a `result`
 * other than `"account_found"` rather than throwing, given a valid `store` string -- and `STORE` is
 * a fixed, valid literal -- so there is nothing further to catch here.
 */
async function selectAccount(env, { runner, now, deadlineMs }) {
  const chosen = await chooseAccount({ store: STORE, runner, now, deadlineMs })
  if (chosen.result !== "account_found") return { account: null, reason: chosen.result }
  const consentAccount = (await readConsent(env)).stores[STORE]?.account
  if (typeof consentAccount === "string") {
    const preferred = chosen.accounts.find((entry) => entry.account === consentAccount && (entry.route === "direct" || entry.route === "fork"))
    if (preferred !== undefined) return { account: preferred.account }
  }
  return { account: chosen.account }
}

/**
 * `fileDeskProblem(env, { mechanism, rawText, fixAttempt, host, runner, now, deadlineMs })
 * -> { result: "filed" | "known" | "held_cap" | "not_filed", url?, reason?, body? }`. A `not_filed` attempt, a known hit that could
 * not be recorded, and an unexpected throw each count a drop (`recordLostHit`), since a recurrence may be among them.
 * `url` is the issue URL for `"filed"`/`"known"`; `reason` (`"deadline"` when the whole attempt ran out
 * of time, `"no_suitable_account"`, or a `gh`/HTTP error code) and a paste-ready `body` (title and body
 * joined) come with `"not_filed"`. Never throws.
 *
 * `deadlineMs` (default five minutes, ruling 3) bounds the whole attempt -- account selection and every `gh`
 * call this function makes afterward -- so a hanging runner or a slow network never keeps this running
 * past its bound; the caller most exposed to that is the detached filer
 * (`mcp/scripts/file-desk-problem.js`, `runFileDeskProblemCli` below), started off a boot check's own
 * critical path for exactly this reason.
 *
 * Two sessions that meet the same new problem at once may both create an issue: each looks again after creating, and the newer one is
 * closed as a duplicate (`fileOnce`).
 */
export async function fileDeskProblem(env, options = {}) {
  const { now = Date.now, recordLost = recordLostHit, begin = beginFiling, end = endFiling } = options
  // Any attempt that neither filed a new issue, nor recorded a known hit, nor held a new problem at the cap may have lost a recurrence of a
  // known issue: it is counted as a drop, so the verify step never reads it as a measured "no hit" (`desk-problem-known.js`).
  const lost = async () => {
    const counted = await Promise.resolve().then(() => recordLost(env, { now })).catch(() => ({ recorded: false, code: "record_failed" }))
    if (!counted.recorded && counted.code !== "headless_session") process.stderr.write(`desk-problem: Run it again to record this hit: lost_hit_not_recorded ${counted.code}\n`)
  }
  // The attempt is recorded before any network step and cleared once its outcome is recorded, so a filer killed part way is a drop too.
  const token = await begin(env, { now })
  let outcome
  try {
    outcome = await attemptFiling(env, options)
  } catch (error) {
    await lost()
    await end(env, token)
    throw error
  }
  if (outcome.result === "not_filed" || outcome.hitLost === true) await lost()
  await end(env, token)
  const { hitLost, ...result } = outcome
  return result
}

async function attemptFiling(env, {
  mechanism, rawText = "", fixAttempt = "not recorded", host = "unknown", runner = ghRunner({ env }), now = Date.now, deadlineMs = DEFAULT_DEADLINE_MS, recordKnown = recordKnownHit,
}) {
  const signature = normalizeErrorSignature(rawText)
  const fingerprint = deskProblemFingerprint(mechanism, signature)
  const runningVersion = deskVersion() ?? "unknown"
  const { title, body } = deskProblemCard({ mechanism, deskVersion: runningVersion, host, rawText, fixAttempt, fingerprint })
  const pasteReady = `${title}\n\n${body}`
  const deadline = now() + deadlineMs
  const remaining = () => Math.max(0, deadline - now())
  const timed = async (args, options) => {
    const timeoutMs = remaining()
    return timeoutMs > 0 ? runner(args, { ...options, timeoutMs }) : { code: null, stdout: "", stderr: "", timedOut: true }
  }

  const selected = await selectAccount(env, { runner, now, deadlineMs: remaining() })
  if (selected.account === null) {
    return { result: "not_filed", reason: selected.reason === "deadline" ? "deadline" : "no_suitable_account", body: pasteReady }
  }
  if (remaining() <= 0) return { result: "not_filed", reason: "deadline", body: pasteReady }

  try {
    const auth = await timed(["auth", "token", "--user", selected.account])
    const token = auth.code === 0 ? String(auth.stdout ?? "").trim() : ""
    if (token === "") return { result: "not_filed", reason: "no_suitable_account", body: pasteReady }

    const client = issuesClient({ runner: timed, repo: STORE, token })
    const marker = `${FINGERPRINT_PREFIX}${fingerprint} -->`
    const known = { marker, label: LABEL, state: "all", counts: (issue) => mechanism !== CALLS_MECHANISM || issue.state === "open" || issue.state_reason === "not_planned" || now() - Date.parse(issue.closed_at) < FIXED_SETTLES_MS }
    const existing = await issueWithMarker(client, known)
    if (existing !== undefined) {
      // A known problem is hit again: count it, with the running Desk version, so a recurrence after the fix is visible.
      // The count never changes the result; a failed write leaves one stable code on stderr.
      const recorded = await Promise.resolve().then(() => recordKnown(env, existing.number, { version: runningVersion, now })).catch(() => ({ recorded: false, code: "record_failed" }))
      const hitLost = !recorded.recorded && recorded.code !== "headless_session"
      if (hitLost) process.stderr.write(`desk-problem: Run it again to record this hit: known_hit_not_recorded ${recorded.code}\n`)
      // The public trace of the hit: one comment per account, which never changes the result either.
      const noted = remaining() > 0
        ? await recordRecurrence(env, { runner: timed, token, number: existing.number, closed: existing.state === "closed", account: selected.account, host, version: runningVersion, now })
        : { recorded: false, code: "deadline" }
      if (!noted.recorded && noted.code !== "headless_session") process.stderr.write(`desk-problem: Run it again to add the recurrence comment: recurrence_comment_failed ${noted.code}\n`)
      return { result: "known", url: existing.url, hitLost }
    }

    const at = now()
    if (recentFilings(await readStatus(env), at).times.length >= MAX_PROBLEMS_PER_DAY) return { result: "held_cap" }

    const outcome = await fileOnce(client, { title, body, labels: [LABEL, "bug"] }, known)
    if (outcome.result === "filed") await updateStatus(env, (status) => {
      const { filed, times } = recentFilings(status, at)
      return { ...status, desk_problem_filed: { ...filed, [STORE]: [...times, new Date(at).toISOString()] } }
    }).catch(({ code }) => process.stderr.write(`desk-problem: Check that Desk can write its status file, code="filing_not_counted" cause=${code}\n`))
    return outcome
  } catch (error) {
    if (typeof error.code === "string") return { result: "not_filed", reason: error.code, body: pasteReady }
    throw error
  }
}

/**
 * The detached filer's whole CLI surface (`mcp/scripts/file-desk-problem.js`), defined with Ouro AX and kept here so it is unit-tested
 * directly: `--mechanism <m> [--reason <text>] [--host <h>] [--fix-attempt <text>]`, `--mechanism` the only required flag. Any boot
 * check that wants filing off its own critical path launches it detached. Nothing reads its output -- it is started with ignored stdio --
 * so a usage error is one stderr line and exit 2, and a run is silent and exits 0; `fileDeskProblem` beneath it never throws, and the
 * fingerprint dedup and the daily cap make it safe to run again at the next session start if this attempt is lost.
 */
export async function runFileDeskProblemCli({ argv = process.argv.slice(2), env = process.env, io = process } = {}) {
  const text = { type: "string" }
  const cli = defineCli({
    name: "file-desk-problem",
    about: "Files one failure of a Desk mechanism as a public issue on ourostack/desk, or recognizes the known one.",
    command: defineCommand({
      name: "file",
      summary: "File the problem, or record that it is known.",
      effect: "private",
      output: "nothing: it is silent",
      text: () => "",
      flags: {
        mechanism: { ...text, required: true, placeholder: "<name>", description: "The Desk mechanism that failed." },
        reason: { ...text, description: "Why it failed: the error text." },
        host: { ...text, description: "The host the session ran on." },
        "fix-attempt": { ...text, description: "What was tried to repair it." },
      },
      run: async (input) => {
        // A session told to send nothing files nothing. The launch stamp stays pending, which the verify step reads as a drop.
        if (pushesHeld(env)) return
        const reason = input.reason ?? ""
        try {
          await fileDeskProblem(env, { mechanism: input.mechanism, rawText: reason, fixAttempt: input["fix-attempt"] ?? "not recorded", host: input.host ?? "unknown" })
        } finally {
          // The outcome (or the drop for a failed attempt) is recorded: the launcher's stamp is no longer a pending launch (`filer-launch.js`).
          endLaunch(env, { mechanism: input.mechanism, signature: reason })
        }
      },
    }),
  })
  return runCli(cli, argv, { stdout: io.stdout, stderr: io.stderr })
}

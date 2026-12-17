// Schedules: a prompt a session wants every N minutes, owned by the always-on runtime instead of the app's session automations.
// The app queues every run it misses while a session is busy and replays them back to back; a schedule here never does. It is
// the same contract as `drains.js poll`: no model turn, the wakes are printed and the runner delivers them and reports back
// with `ack`. A schedule is due once however many intervals went by, and its next run is counted from the delivery that
// landed, so missed runs fold into one. A schedule may carry a `when` gate, an argv the poll runs when the schedule is due so
// that an unchanged world costs no model turn. See docs/schedules.md.
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { readFileSync, mkdirSync, renameSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { deskFailure } from "./desk-failure.js"
import { drainsHome } from "./drains.js"
import { inspectLeaseTransfer, leasePaths } from "./leases.js"
import { assertNotRealStateUnderTest } from "./test-state-guard.js"

const MINUTE_MS = 60_000
const GATE_OUTPUT_CAP = 2048
const GATE_STDERR_CAP = 200
const GATE_DEFAULT_TIMEOUT_S = 30
const GATE_SKIPPED = "skipped (when: nothing to do)"
const FORBIDDEN_ROOT_KEYS = ["cutover", "cutovers"]
const FORBIDDEN_ENTRY_KEYS = ["cutover", "cutovers", "from", "to", "confirmedAt", "transferredFrom", "leaseToken", "transferToken"]

export function schedulePaths(options) {
  const home = drainsHome(options)
  return { config: path.join(home, "schedules.json"), state: path.join(home, "schedules-state.json"), lock: path.join(home, "schedule.lock") }
}

function problem(code, thing, probably, look, fix) {
  return new Error(deskFailure({ code, thing, probably, look, keepWorking: "no schedule moved and nothing was sent", fix }))
}

const isText = (value) => typeof value === "string" && value.trim() !== ""

/** The schedules in a config file's text, validated. A bad entry is an error, never a silent drop: a dropped schedule would stop a safety net. */
export function parseScheduleConfig(raw, file) {
  const bad = (what) => problem("desk_schedules_config_invalid", "schedules config", `${file} ${what}, probably a hand edit`, "open the file and compare it with docs/schedules.md", "correct the entry and run the command again")
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw bad("is not valid JSON")
  }
  const list = parsed?.schedules
  if (!Array.isArray(list)) throw bad('has no "schedules" array')
  for (const field of FORBIDDEN_ROOT_KEYS) {
    if (Object.prototype.hasOwnProperty.call(parsed, field)) {
      throw bad(`sets "${field}"; cutover routing comes only from a verified exclusive Git lease transfer, never from schedules.json`)
    }
  }
  const names = new Set()
  return list.map((entry, index) => {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) throw bad(`schedules[${index}] is not an object`)
    for (const field of FORBIDDEN_ENTRY_KEYS) {
      if (Object.prototype.hasOwnProperty.call(entry, field)) {
        throw bad(`schedules[${index}] sets "${field}"; cutover routing comes only from a verified exclusive Git lease transfer, never from schedules.json`)
      }
    }
    const { session, prompt, everyMinutes, name } = entry
    if (!isText(session)) throw bad(`schedules[${index}].session is not a session id`)
    if (!isText(prompt)) throw bad(`schedules[${index}].prompt is not the text to send`)
    if (!Number.isInteger(everyMinutes) || everyMinutes < 1) throw bad(`schedules[${index}].everyMinutes is not a whole number of minutes, 1 or more`)
    if (name !== undefined && !isText(name)) throw bad(`schedules[${index}].name is not a name`)
    const { when, whenEveryMinutes, whenTimeoutSeconds } = entry
    if (when === undefined && (whenEveryMinutes !== undefined || whenTimeoutSeconds !== undefined)) throw bad(`schedules[${index}] sets whenEveryMinutes or whenTimeoutSeconds without a "when" command`)
    if (when !== undefined && (!Array.isArray(when) || !when.every((part) => typeof part === "string") || !isText(when[0]))) throw bad(`schedules[${index}].when is not an argv array of strings starting with the program to run (never a shell string)`)
    for (const [field, value] of [["whenEveryMinutes", whenEveryMinutes], ["whenTimeoutSeconds", whenTimeoutSeconds]]) {
      if (value !== undefined && (!Number.isInteger(value) || value < 1)) throw bad(`schedules[${index}].${field} is not a whole number, 1 or more`)
    }
    let lease
    if (entry.lease !== undefined) {
      if (entry.lease === null || typeof entry.lease !== "object" || Array.isArray(entry.lease)) {
        throw bad(`schedules[${index}].lease must be an object with { "card": "<card>" }`)
      }
      const extraKeys = Object.keys(entry.lease).filter((field) => field !== "card")
      if (extraKeys.length > 0) {
        throw bad(`schedules[${index}].lease sets unsupported field(s) ${extraKeys.join(", ")}; only "card" is allowed`)
      }
      if (!isText(entry.lease.card)) throw bad(`schedules[${index}].lease.card is not a lease card id`)
      lease = { card: entry.lease.card.trim() }
    }
    const key = (name ?? session).trim()
    if (names.has(key)) throw bad(`schedules[${index}] reuses the name ${key}; give each schedule on one session its own "name"`)
    names.add(key)
    return {
      name: key,
      session: session.trim(),
      prompt,
      everyMinutes,
      ...(when === undefined ? {} : { when: [...when], ...(whenEveryMinutes === undefined ? {} : { whenEveryMinutes }), ...(whenTimeoutSeconds === undefined ? {} : { whenTimeoutSeconds }) }),
      ...(lease === undefined ? {} : { lease }),
    }
  })
}

export function readScheduleConfig(file) {
  let raw
  try {
    raw = readFileSync(file, "utf8")
  } catch (error) {
    if (error.code !== "ENOENT") throw problem("desk_schedules_config_unreadable", "schedules config", `${file} cannot be read (${error.code}), probably because its owner or permissions changed`, "check the file's permissions", "fix them and run the command again")
    return []
  }
  return parseScheduleConfig(raw, file)
}

export function readScheduleStates(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"))
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function writeScheduleStates(file, states) {
  assertNotRealStateUnderTest(path.dirname(file))
  mkdirSync(path.dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.tmp`
  writeFileSync(temporary, `${JSON.stringify(states, null, 2)}\n`)
  renameSync(temporary, file)
}

const clip = (text, cap) => {
  const trimmed = String(text).trim()
  return trimmed.length > cap ? `${trimmed.slice(0, cap).trimEnd()} … (cut at ${cap} characters)` : trimmed
}

/** Runs a schedule's `when` argv with no shell. Resolves `{ exit, stdout, stderr, timedOut, startError, signal }` and never rejects. */
function runWhenGate(argv, timeoutSeconds) {
  return new Promise((resolve) => {
    let stdout = ""
    let stderr = ""
    let finished = false
    const finish = (result) => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      resolve({ stdout, stderr, ...result })
    }
    let child
    try {
      child = spawn(argv[0], argv.slice(1), { shell: false, stdio: ["ignore", "pipe", "pipe"], windowsHide: true })
    } catch (error) {
      resolve({ stdout, stderr, startError: error.code })
      return
    }
    const keep = (current, chunk) => (current + chunk).slice(0, GATE_OUTPUT_CAP * 2)
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout = keep(stdout, chunk) })
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr = keep(stderr, chunk) })
    const timer = setTimeout(() => {
      child.kill("SIGKILL")
      finish({ timedOut: timeoutSeconds })
    }, timeoutSeconds * 1000)
    child.on("error", (error) => finish({ startError: error.code }))
    child.on("close", (exit, signal) => finish({ exit, signal }))
  })
}

/** What a gate run means: whether to send, the text added to the prompt and the record kept for status. */
function judgeGate(run, now) {
  const at = new Date(now).toISOString()
  if (run.exit === 0) {
    const why = clip(run.stdout, GATE_OUTPUT_CAP)
    return { send: true, addition: why ? `Why now: ${why}` : "", record: { at, result: "delivered (when: exit 0)", ...(why ? { why: clip(why.split("\n")[0], GATE_STDERR_CAP) } : {}) } }
  }
  const stderr = run.stderr.trim()
  if (run.exit === 1 && !stderr) return { send: false, record: { at, result: GATE_SKIPPED } }
  const how = run.timedOut ? `timed out after ${run.timedOut}s` : run.startError ? `could not start (${run.startError})` : run.signal ? `ended by signal ${run.signal}` : `exited ${run.exit}`
  const detail = clip(stderr.split("\n")[0], GATE_STDERR_CAP)
  const reason = `${how}${detail ? `: ${detail}` : ""}`
  return { send: true, addition: `Note: this schedule's \`when\` gate failed (${reason}), so the prompt is delivered anyway.`, record: { at, result: `gate failed (${reason}), prompt delivered anyway` } }
}

const scheduleWakeId = (schedule, nextAt, cutover) => createHash("sha1")
  .update(JSON.stringify(cutover
    ? [schedule.name, schedule.session, schedule.prompt, nextAt, cutover.from, cutover.to, cutover.confirmedAt]
    : [schedule.name, schedule.session, schedule.prompt, nextAt]))
  .digest("hex")
  .slice(0, 16)

function span(ms) {
  const minutes = Math.max(0, Math.round(ms / MINUTE_MS))
  return minutes < 1 ? "under 1m" : minutes < 90 ? `${minutes}m` : `${Math.round(minutes / 60)}h`
}

/** One line per schedule: its cadence, when it last landed, when it runs next, and any bound lease hold or verified cutover. */
export function scheduleStatusLines(schedules, states, now) {
  return schedules.map((schedule) => {
    const state = states[schedule.name]
    const gated = schedule.when ? `, gated by when${schedule.whenEveryMinutes ? ` (checked every ${schedule.whenEveryMinutes}m)` : ""}` : ""
    const bound = schedule.lease ? `, lease ${schedule.lease.card}` : ""
    const head = `schedule ${schedule.name} -> ${schedule.session.slice(0, 8)}: every ${schedule.everyMinutes}m${gated}${bound}`
    if (!state?.nextAt) return `${head}, not polled yet`
    const sent = state.lastSentAt ? `last sent ${span(now - Date.parse(state.lastSentAt))} ago` : "never sent"
    const due = Math.max(Date.parse(state.nextAt), state.notBefore ? Date.parse(state.notBefore) : 0)
    const wait = due - now
    const next = wait <= 0 ? "due now" : `next run in ${span(wait)} (${new Date(due).toISOString()})`
    const gate = state.lastGate ? `, last gate: ${state.lastGate.result}${state.lastGate.why ? ` (${state.lastGate.why})` : ""} ${span(now - Date.parse(state.lastGate.at))} ago` : ""
    const matchingHold = schedule.lease && state.lastHold && state.lastHold.card === schedule.lease.card && state.lastHold.session === schedule.session ? state.lastHold : null
    const matchingCutover = schedule.lease && state.lastCutover && state.lastCutover.card === schedule.lease.card && state.lastCutover.from === schedule.session ? state.lastCutover : null
    const lease = matchingHold
      ? `, held (${matchingHold.code}): ${matchingHold.reason}`
      : matchingCutover
        ? `, cutover -> ${matchingCutover.to.slice(0, 8)} (confirmed ${matchingCutover.confirmedAt})`
        : ""
    return `${head}, ${sent}, ${next}${gate}${lease}${state.lastError ? `, last error: ${state.lastError}` : ""}`
  })
}

/**
 * Print the schedules that are due. A new schedule is first due one interval after it is first seen. A due schedule is offered
 * once per poll with the same id until a delivery lands, so a runner that holds it (the session still has the last prompt
 * queued) leaves exactly one prompt waiting, never a pile. Each wake names its own text as `replaces`, so a runner takes an
 * older copy still queued in the session back before it sends the new one. A schedule bound to a shared Git lease card reads
 * the authoritative ref read-only, emits verified single-hop `wake.cutover` after a completed planned handoff, and holds
 * fail-closed with a Shepherd-compatible `decisions` entry on active handoffs, unverified evidence, or authority errors.
 */
export async function pollSchedules({ paths, now, ackCommand, ackFlags = [], env = process.env, gate = runWhenGate, inspectLease = inspectLeaseTransfer }) {
  const schedules = readScheduleConfig(paths.config)
  const stored = readScheduleStates(paths.state)
  const nowIso = new Date(now).toISOString()
  const states = {}
  for (const schedule of schedules) {
    const previous = stored[schedule.name]
    const reseed = !previous?.nextAt || previous.everyMinutes !== schedule.everyMinutes || previous.whenEveryMinutes !== schedule.whenEveryMinutes
    const { lastSentAt, lastGate } = previous ?? {}
    states[schedule.name] = reseed
      ? { lastSentAt, lastGate, everyMinutes: schedule.everyMinutes, whenEveryMinutes: schedule.whenEveryMinutes, nextAt: new Date(now + (schedule.whenEveryMinutes ?? schedule.everyMinutes) * MINUTE_MS).toISOString() }
      : { ...previous }
    if (!schedule.when) {
      delete states[schedule.name].lastGate
      delete states[schedule.name].notBefore
    }
    if (!schedule.lease) {
      delete states[schedule.name].lastHold
      delete states[schedule.name].lastCutover
    } else {
      const s = states[schedule.name]
      if (s.lastHold && (s.lastHold.card !== schedule.lease.card || s.lastHold.session !== schedule.session)) delete s.lastHold
      if (s.lastCutover && (s.lastCutover.card !== schedule.lease.card || s.lastCutover.from !== schedule.session)) delete s.lastCutover
    }
  }
  const wakes = []
  const decisions = []
  for (const schedule of schedules) {
    const state = states[schedule.name]
    if (Math.max(Date.parse(state.nextAt), state.notBefore ? Date.parse(state.notBefore) : 0) > now) continue
    const baseId = scheduleWakeId(schedule, state.nextAt)
    let message = schedule.prompt
    if (schedule.when && state.owedKey === baseId && typeof state.offeredMessage === "string") {
      message = state.offeredMessage
    } else if (schedule.when) {
      const judged = judgeGate(await gate(schedule.when, schedule.whenTimeoutSeconds ?? GATE_DEFAULT_TIMEOUT_S), now)
      state.lastGate = judged.record
      if (!judged.send) {
        delete state.offered
        delete state.offeredMessage
        delete state.owedKey
        delete state.owedAt
        delete state.lastHold
        state.nextAt = new Date(now + (schedule.whenEveryMinutes ?? schedule.everyMinutes) * MINUTE_MS).toISOString()
        continue
      }
      if (judged.addition) message = `${schedule.prompt}\n\n${judged.addition}`
      state.offeredMessage = message
    }
    if (state.owedKey !== baseId) {
      state.owedKey = baseId
      state.owedAt = nowIso
    }
    let cutover
    if (schedule.lease) {
      const checked = inspectLease({ paths: leasePaths({ env }), card: schedule.lease.card, expectedPredecessor: schedule.session, expectedSchedule: schedule.name, now, env })
      if (checked.state === "held") {
        delete state.offered
        delete state.lastCutover
        state.lastHold = { at: nowIso, code: checked.code, reason: checked.reason, card: schedule.lease.card, session: schedule.session }
        decisions.push({
          decision: "held",
          schedule: schedule.name,
          card: schedule.lease.card,
          session: schedule.session,
          seenAt: state.owedAt,
          at: nowIso,
          code: checked.code,
          reason: `held: ${schedule.name}: ${checked.reason}`,
        })
        continue
      }
      delete state.lastHold
      if (checked.state === "cutover") {
        cutover = { ...checked.cutover, schedule: schedule.name }
        state.lastCutover = { from: cutover.from, to: cutover.to, confirmedAt: cutover.confirmedAt, card: schedule.lease.card }
      } else {
        delete state.lastCutover
      }
    }
    const id = cutover ? scheduleWakeId(schedule, state.nextAt, cutover) : baseId
    state.offered = id
    wakes.push({
      id,
      name: schedule.name,
      session: schedule.session,
      seenAt: state.owedAt,
      message,
      replaces: schedule.prompt,
      ...(cutover ? { cutover } : {}),
      done: [...ackCommand, "schedule", "ack", "--name", schedule.name, "--wake", id, ...ackFlags],
    })
  }
  writeScheduleStates(paths.state, states)
  const errors = schedules.filter((schedule) => states[schedule.name].lastError).map((schedule) => ({ name: schedule.name, error: states[schedule.name].lastError }))
  return { at: nowIso, wakes, decisions, errors, status: scheduleStatusLines(schedules, states, now) }
}

/** Record how a wake went. A delivery that landed moves the next run one interval on from now; a failed one keeps the schedule due. A wake that is not the one offered last is left alone. */
export function ackSchedule({ paths, name, wake, error, now }) {
  const states = readScheduleStates(paths.state)
  const state = states[name]
  if (!state || state.offered !== wake) return { ok: true, changed: false, reason: "this wake is not the one waiting, so the next poll offers the current one" }
  if (error) {
    state.lastError = `the prompt was not delivered: ${error}`
  } else {
    delete state.lastError
    delete state.offered
    delete state.offeredMessage
    delete state.owedKey
    delete state.owedAt
    delete state.lastHold
    states[name] = {
      ...state,
      lastSentAt: new Date(now).toISOString(),
      nextAt: new Date(now + (state.whenEveryMinutes ?? state.everyMinutes) * MINUTE_MS).toISOString(),
      ...(state.whenEveryMinutes ? { notBefore: new Date(now + state.everyMinutes * MINUTE_MS).toISOString() } : {}),
    }
  }
  writeScheduleStates(paths.state, states)
  return { ok: true, changed: true, reason: error ? "recorded the failed delivery; the schedule stays due" : "recorded the delivery and moved the next run one interval on" }
}

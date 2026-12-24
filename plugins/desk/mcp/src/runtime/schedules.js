// Schedules: a prompt a session wants every N minutes, owned by the always-on runtime instead of the app's session automations.
// The app queues every run it misses while a session is busy and replays them back to back; a schedule here never does. It is
// the same contract as `drains.js poll`: no model turn, the wakes are printed and the runner delivers them and reports back
// with `ack`. A schedule is due once however many intervals went by, and its next run is counted from the delivery that
// landed, so missed runs fold into one. A schedule may carry a `when` gate, an argv the poll runs when the schedule is due so
// that an unchanged world costs no model turn. See docs/schedules.md.
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import * as path from "node:path"
import { deskFailure } from "./desk-failure.js"
import { drainsHome } from "./drains.js"
import { readKeeperConfig } from "./keepers.js"
import { readStates, savePolled, writeStates } from "./poll-state.js"

const MINUTE_MS = 60_000
const GATE_OUTPUT_CAP = 2048
const GATE_STDERR_CAP = 200
const GATE_DEFAULT_TIMEOUT_S = 30
const GATE_SKIPPED = "skipped (when: nothing to do)"

export function schedulePaths(options) {
  const home = drainsHome(options)
  return { config: path.join(home, "schedules.json"), state: path.join(home, "schedules-state.json") }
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
  const names = new Set()
  return list.map((entry, index) => {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) throw bad(`schedules[${index}] is not an object`)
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
    const key = (name ?? session).trim()
    if (names.has(key)) throw bad(`schedules[${index}] reuses the name ${key}; give each schedule on one session its own "name"`)
    names.add(key)
    return {
      name: key,
      session: session.trim(),
      prompt,
      everyMinutes,
      ...(when === undefined ? {} : { when: [...when], ...(whenEveryMinutes === undefined ? {} : { whenEveryMinutes }), ...(whenTimeoutSeconds === undefined ? {} : { whenTimeoutSeconds }) }),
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

export const readScheduleStates = readStates

/** The archive and verified handoff hooks only advise. The operator chooses where the work goes. */
export function scheduleWarning(session, successor, options) {
  try {
    const schedules = readScheduleConfig(schedulePaths(options).config).filter(entry => entry.session === session)
    if (!schedules.length) return ""
    const names = schedules.map(entry => JSON.stringify(entry.name)).join(", ")
    return `Check ${names} in schedules.json. The destination is still session ${session}. Before archiving it, offer to switch to ${successor ?? "a verified successor"}.`
  } catch {
    return "Check schedules.json before archiving this session. Desk could not read its schedules."
  }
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

const scheduleWakeId = (schedule, nextAt) => createHash("sha1").update(JSON.stringify([schedule.name, schedule.session, schedule.prompt, nextAt])).digest("hex").slice(0, 16)

function span(ms) {
  const minutes = Math.max(0, Math.round(ms / MINUTE_MS))
  return minutes < 1 ? "under 1m" : minutes < 90 ? `${minutes}m` : `${Math.round(minutes / 60)}h`
}

// Only a refusal about the destination counts. A held wake, a closed app or a missing session list proves nothing.
function recordGone(state, session) {
  const refusal = state.lastError.replace(/^the prompt was not delivered: (?:Failed to send message: (?:invalid argument: )?)?/iu, "")
  // Shepherd reports a short id, sometimes as `"title" (id, project-session alias)` or `id (project-session alias)`.
  const target = (/^(?:this |the )?(?:session|workspace) (.+)$/iu.exec(refusal)?.[1] ?? "")
    .replace(/^".+" \(([^)]+)\) /u, "$1 ")
    .replace(/^\S+ \(?project-session ([^ )]+)\)? /u, "$1 ")
  const [id] = target.split(" ", 1)
  const detail = id === session || id === session.slice(0, 8) ? target.slice(id.length + 1) : target
  const reason = /^(?:is |was |has been )?(archived(?: or missing)?|deleted|not found|does not exist|no longer exists)(?:[.!]|; fallback|$)/iu.exec(detail)?.[1]
  if (!reason && !/^no such session\b/iu.test(refusal)) return
  state.targetGone = { session, reason: reason ?? "not found", fix: "Change the session in schedules.json to a live successor." }
  delete state.offered
}

function clearOffer(state) {
  delete state.lastError
  delete state.targetGone
  delete state.offered
  delete state.offeredSession
  delete state.offeredMessage
  delete state.owedKey
  delete state.owedAt
}

function currentState(schedule, stored) {
  const state = { ...stored }
  if (!state.owedKey || state.targetGone?.session === schedule.session) return state
  if (state.owedKey !== scheduleWakeId(schedule, state.nextAt)) clearOffer(state)
  // Older versions kept just the error. The matching wake id proves which session refused it.
  else if (state.lastError && !state.offeredSession) recordGone(state, schedule.session)
  return state
}

const alertPrefix = name => `Schedule ${JSON.stringify(name)} has been blocked for `

function alertMessage(name, state, now) {
  const { session, reason, fix } = state.targetGone
  return `${alertPrefix(name)}${span(now - Date.parse(state.owedAt))}. Session ${session}: ${reason}. ${fix}`
}

function alertDestination(paths, session) {
  try {
    const owner = readKeeperConfig(path.join(path.dirname(paths.config), "keepers.json")).session
    if (owner && owner !== session) return { session: owner, fallbackRole: "owner" }
  } catch {
    // Shepherd can still resolve the owner role when keepers.json is unavailable.
  }
  return { role: "owner" }
}

/** One line per schedule: its cadence, when it last landed and when it runs next. */
export function scheduleStatusLines(schedules, states, now) {
  return schedules.map((schedule) => {
    const state = currentState(schedule, states[schedule.name])
    if (state.targetGone) {
      const alert = state.targetGone.alertedAt ? "Owner notified." : state.targetGone.alertFailed ? "Owner alert failed. Check the owner session in keepers.json." : "Owner alert pending."
      return `${alertMessage(schedule.name, state, now)} ${alert}`
    }
    const gated = schedule.when ? `, gated by when${schedule.whenEveryMinutes ? ` (checked every ${schedule.whenEveryMinutes}m)` : ""}` : ""
    const head = `schedule ${schedule.name} -> ${schedule.session.slice(0, 8)}: every ${schedule.everyMinutes}m${gated}`
    if (!state.nextAt) return `${head}, not polled yet`
    const sent = state.lastSentAt ? `last sent ${span(now - Date.parse(state.lastSentAt))} ago` : "never sent"
    const due = Math.max(Date.parse(state.nextAt), state.notBefore ? Date.parse(state.notBefore) : 0)
    const wait = due - now
    const next = wait <= 0 ? "due now" : `next run in ${span(wait)} (${new Date(due).toISOString()})`
    const gate = state.lastGate ? `, last gate: ${state.lastGate.result}${state.lastGate.why ? ` (${state.lastGate.why})` : ""} ${span(now - Date.parse(state.lastGate.at))} ago` : ""
    return `${head}, ${sent}, ${next}${gate}${state.lastError ? `, last error: ${state.lastError}` : ""}`
  })
}

/**
 * Print the schedules that are due. A new schedule is first due one interval after it is first seen. A due schedule is offered
 * once per poll with the same id until a delivery lands, so a runner that holds it (the session still has the last prompt
 * queued) leaves exactly one prompt waiting, never a pile. Each wake names its own text as `replaces`, so a runner takes an
 * older copy still queued in the session back before it sends the new one.
 */
export async function pollSchedules({ paths, now, ackCommand, ackFlags = [], gate = runWhenGate }) {
  const schedules = readScheduleConfig(paths.config)
  const stored = readScheduleStates(paths.state)
  const nowIso = new Date(now).toISOString()
  const polled = {}
  for (const schedule of schedules) {
    const previous = currentState(schedule, stored[schedule.name])
    const reseed = !previous.nextAt || previous.everyMinutes !== schedule.everyMinutes || previous.whenEveryMinutes !== schedule.whenEveryMinutes
    const { lastSentAt, lastGate } = previous
    polled[schedule.name] = reseed && !previous.targetGone
      ? { lastSentAt, lastGate, everyMinutes: schedule.everyMinutes, whenEveryMinutes: schedule.whenEveryMinutes, nextAt: new Date(now + (schedule.whenEveryMinutes ?? schedule.everyMinutes) * MINUTE_MS).toISOString() }
      : previous
    if (!schedule.when) {
      delete polled[schedule.name].lastGate
      delete polled[schedule.name].notBefore
    }
  }
  const wakes = new Map()
  for (const schedule of schedules) {
    const state = polled[schedule.name]
    const done = id => [...ackCommand, "schedule", "ack", "--name", schedule.name, "--wake", id, ...ackFlags]
    if (state.targetGone) {
      if (!state.targetGone.alertedAt) {
        const id = `alert-${state.owedKey}`
        state.offered = id
        wakes.set(schedule.name, {
          id, name: `Schedule alert: ${schedule.name}`, ...alertDestination(paths, schedule.session),
          seenAt: state.owedAt, message: alertMessage(schedule.name, state, now), replaces: alertPrefix(schedule.name), done: done(id),
        })
      }
      continue
    }
    if (Math.max(Date.parse(state.nextAt), state.notBefore ? Date.parse(state.notBefore) : 0) > now) continue
    const id = scheduleWakeId(schedule, state.nextAt)
    let message = schedule.prompt
    if (schedule.when && state.owedKey === id && typeof state.offeredMessage === "string") {
      message = state.offeredMessage
    } else if (schedule.when) {
      const judged = judgeGate(await gate(schedule.when, schedule.whenTimeoutSeconds ?? GATE_DEFAULT_TIMEOUT_S), now)
      state.lastGate = judged.record
      if (!judged.send) {
        clearOffer(state)
        state.nextAt = new Date(now + (schedule.whenEveryMinutes ?? schedule.everyMinutes) * MINUTE_MS).toISOString()
        continue
      }
      if (judged.addition) message = `${schedule.prompt}\n\n${judged.addition}`
      state.offeredMessage = message
    }
    if (state.owedKey !== id) {
      state.owedKey = id
      state.owedAt = nowIso
    }
    state.offered = id
    state.offeredSession = schedule.session
    wakes.set(schedule.name, {
      id,
      name: schedule.name,
      session: schedule.session,
      seenAt: state.owedAt,
      message,
      replaces: schedule.prompt,
      done: done(id),
    })
  }
  const { states, moved } = savePolled(paths.state, stored, polled)
  for (const name of moved) wakes.delete(name)
  const errors = schedules.filter(({ name }) => states[name].lastError).map(({ name }) => ({ name, error: states[name].targetGone ? alertMessage(name, states[name], now) : states[name].lastError }))
  return { at: nowIso, wakes: [...wakes.values()], errors, status: scheduleStatusLines(schedules, states, now) }
}

/** Record how a wake went. A delivery that landed moves the next run one interval on from now; a failed one keeps the schedule due. A wake that is not the one offered last is left alone. */
export function ackSchedule({ paths, name, wake, error, now }) {
  const states = readScheduleStates(paths.state)
  const state = states[name]
  if (!state || state.offered !== wake) return { ok: true, changed: false, reason: "this wake is not the one waiting, so the next poll offers the current one" }
  if (state.targetGone) {
    if (error) state.targetGone.alertFailed = true
    else {
      state.targetGone.alertedAt = new Date(now).toISOString()
      delete state.targetGone.alertFailed
      delete state.offered
    }
    writeStates(paths.state, states)
    return { ok: true, changed: true, reason: error ? "owner alert failed; the next poll retries it" : "owner notified; the prompt still needs a live session" }
  }
  if (error) {
    state.lastError = `the prompt was not delivered: ${error}`
    if (state.offeredSession) recordGone(state, state.offeredSession)
  } else {
    clearOffer(state)
    states[name] = {
      ...state,
      lastSentAt: new Date(now).toISOString(),
      nextAt: new Date(now + (state.whenEveryMinutes ?? state.everyMinutes) * MINUTE_MS).toISOString(),
      ...(state.whenEveryMinutes ? { notBefore: new Date(now + state.everyMinutes * MINUTE_MS).toISOString() } : {}),
    }
  }
  writeStates(paths.state, states)
  if (state.targetGone) return { ok: true, changed: true, reason: alertMessage(name, state, now) }
  return { ok: true, changed: true, reason: error ? "recorded the failed delivery; the schedule stays due" : "recorded the delivery and moved the next run one interval on" }
}

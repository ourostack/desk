// Schedules: a prompt a session wants every N minutes, owned by the always-on runtime instead of the app's session automations.
// The app queues every run it misses while a session is busy and replays them back to back; a schedule here never does. It is
// the same contract as `drains.js poll`: no model turn, the wakes are printed and the runner delivers them and reports back
// with `ack`. A schedule is due once however many intervals went by, and its next run is counted from the delivery that
// landed, so missed runs fold into one. A schedule may carry a `when` gate, an argv the poll runs when the schedule is due so
// that an unchanged world costs no model turn. See docs/schedules.md.
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { constants, lstatSync, readdirSync, readFileSync } from "node:fs"
import * as path from "node:path"
import { deskFailure } from "./desk-failure.js"
import { drainsHome } from "./drains.js"
import { readKeeperDefaults } from "./keepers.js"
import { foldPath, samePath } from "./native-path.js"
import { readStates, recordReceipt, savePolled } from "./poll-state.js"

const MINUTE_MS = 60_000
const GATE_OUTPUT_CAP = 2048
const GATE_STDERR_CAP = 200
const GATE_DEFAULT_TIMEOUT_S = 30
const GATE_SKIPPED = "skipped (when: nothing to do)"
const checkInterval = schedule => (schedule.whenEveryMinutes ?? schedule.everyMinutes) * MINUTE_MS
const DEFAULT_SOURCE = "schedules.json"
const OWNER_DIR = "schedules.d"
const isOwnerFile = file => samePath(path.basename(path.dirname(file)), OWNER_DIR)

export function schedulePaths(options) {
  const home = drainsHome(options)
  return { config: path.join(home, DEFAULT_SOURCE), state: path.join(home, "schedules-state.json") }
}

function problem(code, thing, probably, look, fix) {
  return new Error(deskFailure({ code, thing, probably, look, keepWorking: "no schedule moved and nothing was sent", fix }))
}

const isText = (value) => typeof value === "string" && value.trim() !== ""

// Shepherd accepts a full id or an unambiguous prefix of at least eight characters.
function sameSession(a, b) {
  const left = a.toLowerCase()
  const right = b.toLowerCase()
  return left === right || (Math.min(left.length, right.length) >= 8 && (left.startsWith(right) || right.startsWith(left)))
}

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
    const { session, prompt, everyMinutes, name, alertSession, alertOnly } = entry
    if (!isText(session)) throw bad(`schedules[${index}].session is not a session id`)
    if (alertOnly !== undefined && typeof alertOnly !== "boolean") throw bad(`schedules[${index}].alertOnly is not true or false`)
    if (alertSession !== undefined && !isText(alertSession)) throw bad(`schedules[${index}].alertSession is not a session id`)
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
      ...(alertSession === undefined ? {} : { alertSession: alertSession.trim() }),
      prompt,
      everyMinutes,
      ...(alertOnly ? { alertOnly: true } : {}),
      ...(when === undefined ? {} : { when: [...when], ...(whenEveryMinutes === undefined ? {} : { whenEveryMinutes }), ...(whenTimeoutSeconds === undefined ? {} : { whenTimeoutSeconds }) }),
    }
  })
}

function readConfigPath(file, read, optional = false) {
  try {
    return read()
  } catch (error) {
    // A listed or explicitly selected owner disappearing is not an empty schedule list.
    if (optional && error.code === "ENOENT") return null
    throw problem("desk_schedules_config_unreadable", "schedules config", `${file} cannot be read (${error.code})`, "check that the path exists and is readable", "restore read access and run the command again")
  }
}

function readScheduleFile(file, owner = false) {
  if (owner && !readConfigPath(file, () => lstatSync(file)).isFile()) {
    throw problem("desk_schedules_config_unreadable", "schedules config", `${file} is not a regular file`, "check the entry in schedules.d", "use a regular file instead of a directory or link and run the command again")
  }
  const options = owner ? { encoding: "utf8", flag: constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK } : "utf8"
  const raw = readConfigPath(file, () => readFileSync(file, options), !owner)
  return raw === null ? [] : parseScheduleConfig(raw, file)
}

function ownerFiles(folder, selected) {
  const info = readConfigPath(folder, () => lstatSync(folder, { throwIfNoEntry: false }))
  if (info && !info.isDirectory()) {
    throw problem("desk_schedules_config_unreadable", "schedules config", `${folder} is not a directory`, "check the path beside schedules.json", "use a directory instead of a file or link and run the command again")
  }
  if (selected) return [selected]
  if (!info) return []
  return readConfigPath(folder, () => readdirSync(folder)).filter(name => !name.startsWith(".") && foldPath(name).endsWith(".json")).sort()
}

/** Inspection can isolate a broken owner. Polls share names and must validate the collection before selecting deliveries. */
export function readScheduleConfig(file, { forPoll = false } = {}) {
  const selected = isOwnerFile(file) ? path.basename(file) : null
  const folder = selected ? path.dirname(file) : path.join(path.dirname(file), OWNER_DIR)
  const primary = selected ? path.join(path.dirname(folder), DEFAULT_SOURCE) : file
  const base = path.basename(primary)
  const inspectOnly = forPoll ? null : selected
  const schedules = inspectOnly ? [] : readScheduleFile(primary)
  if (!samePath(base, DEFAULT_SOURCE)) return schedules.map(entry => ({ ...entry, source: base }))
  let source = OWNER_DIR
  try {
    const files = ownerFiles(folder, inspectOnly)
    if (selected && !files.some(name => samePath(name, selected))) {
      throw problem("desk_schedules_config_unreadable", "schedules config", `${file} cannot be read as a schedule owner`, "check the filename in schedules.d", "select an existing, visible .json file and run the command again")
    }
    if (!files.length) return schedules
    const owners = new Map()
    for (const entry of schedules) {
      entry.source = base
      owners.set(entry.name, base)
    }
    for (const name of files) {
      source = `${OWNER_DIR}/${name}`
      for (const entry of readScheduleFile(path.join(folder, name), true)) {
        if (owners.has(entry.name)) {
          source = `${owners.get(entry.name)} and ${source}`
          throw problem("desk_schedules_config_invalid", "schedules config", `${source} both use the schedule name ${JSON.stringify(entry.name)}`, "check both files, including schedules named by their session", "keep the name in only one file and run the command again")
        }
        entry.source = source
        owners.set(entry.name, source)
        schedules.push(entry)
      }
    }
    return selected ? schedules.filter(entry => samePath(entry.source, `${OWNER_DIR}/${selected}`)) : schedules
  } catch (error) {
    error.scheduleSource = source
    throw error
  }
}

export const readScheduleStates = readStates

/** The archive and verified handoff hooks only advise. The operator chooses where the work goes. */
export function scheduleWarning(session, successor, options) {
  try {
    const schedules = readScheduleConfig(schedulePaths(options).config).filter(entry => sameSession(entry.session, session))
    if (!schedules.length) return ""
    const groups = Map.groupBy(schedules, entry => entry.source ?? DEFAULT_SOURCE)
    const names = Array.from(groups, ([file, entries]) => `${entries.map(entry => JSON.stringify(entry.name)).join(", ")} in ${file}`)
    return `Check ${names.join("; ")} before archiving session ${session}. Confirm any shortened ID, then offer to switch to ${successor ?? "a verified successor"}. If name is missing, set it to the old session value first.`
  } catch (error) {
    return `Check ${error.scheduleSource ?? DEFAULT_SOURCE} before archiving this session. Desk could not read its schedules.`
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
  const at = now === null ? null : new Date(now).toISOString()
  if (run.exit === 0) {
    const why = clip(run.stdout, GATE_OUTPUT_CAP)
    return { send: true, addition: why ? `Why now: ${why}` : "", record: { at, result: "gate passed", ...(why ? { why: clip(why.split("\n")[0], GATE_STDERR_CAP) } : {}) } }
  }
  const stderr = run.stderr.trim()
  if (run.exit === 1 && !stderr) return { send: false, record: { at, result: GATE_SKIPPED } }
  const how = run.timedOut ? `timed out after ${run.timedOut}s` : run.startError ? `could not start (${run.startError})` : run.signal ? `ended by signal ${run.signal}` : `exited ${run.exit}`
  const detail = clip(stderr.split("\n")[0], GATE_STDERR_CAP)
  const reason = `${how}${detail ? `: ${detail}` : ""}`
  return { send: true, addition: `Note: this schedule's \`when\` gate failed (${reason}), so the prompt is delivered anyway.`, record: { at, result: `gate failed (${reason})` } }
}

// An alert-only wake goes to a session that must get a notification and nothing it could act on, so its text comes from this
// template alone: never the prompt, never gate output beyond one sanitized line, never stderr.
const ALERT_CONDITION_CAP = 160
const alertOnlyStem = (name) => `Alert from schedule ${JSON.stringify(name)}`
const alertOnlyHead = (schedule, nextAt) => `${alertOnlyStem(schedule.name)} (occurrence ${scheduleOccurrence(schedule, nextAt)}, due ${nextAt}). `
const alertOnlyMessage = (schedule, nextAt, reason) => `${alertOnlyHead(schedule, nextAt)}${reason} This is a notification only: it carries no instruction or authority.`
const cachedAlert = (schedule, state) => typeof state.offeredMessage === "string" && state.offeredMessage.startsWith(alertOnlyHead(schedule, state.nextAt))

function alertCondition(stdout) {
  const line = String(stdout).split(/\r\n|\r|\n/u).find((part) => part.trim() !== "") ?? ""
  let text = line.normalize("NFKC")
    // ANSI escape sequences go whole, so no "[31m" residue is left.
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]|\u001b[@-_]/gu, "")
    .replace(/\s/gu, " ")
    .replace(/[^\x20-\x7e]/gu, "")
    .replace(/[`<>[\]|*_!]/gu, "")
    .replace(/ +/gu, " ")
    .trim()
  if (text.length > ALERT_CONDITION_CAP) text = `${text.slice(0, ALERT_CONDITION_CAP - 3).trimEnd()}...`
  return text ? `Condition: ${text}.` : "Condition: (the gate gave no reason)."
}

function alertOnlyReason(run, at) {
  // A retry must replay the original offer. Its due slot can predate the check.
  if (run.exit === 0) return `${at ? `Gate checked at ${at}` : "Gate check time unknown"}. The condition may have changed. ${alertCondition(run.stdout)}`
  const kind = run.timedOut ? "timeout" : Number.isInteger(run.exit) ? `exit ${run.exit}` : "error"
  return `${at ? `Gate attempt finished at ${at}` : "Gate check time unknown"}. The gate could not be evaluated (${kind}); its output is withheld.`
}

const scheduleWakeId = (schedule, nextAt) => createHash("sha1").update(JSON.stringify([schedule.name, schedule.session, schedule.prompt, nextAt])).digest("hex").slice(0, 16)
// A prompt keeps its due slot across edits. Shepherd pins an alert's recipient by occurrence, even after an uncertain send.
const scheduleOccurrence = (schedule, key) => createHash("sha1").update(JSON.stringify([schedule.name, key])).digest("hex").slice(0, 16)

function span(ms) {
  const minutes = Math.max(0, Math.round(ms / MINUTE_MS))
  return minutes < 1 ? "under 1m" : minutes < 90 ? `${minutes}m` : `${Math.round(minutes / 60)}h`
}

// Shepherd's "archived or missing" can also mean a live session absent from the sidebar.
function goneReason(error, session) {
  // Shepherd reports a short id, sometimes as `"title" (id, project-session alias)` or `id (project-session alias)`.
  const refusal = error.split("; fallback ", 1)[0].replace(/^the prompt was not delivered: /u, "")
    .replace(/^Failed to send message: (?:invalid argument: )?/iu, "")
    .replace(/^no such session:? ([\w-]+)\.?$/iu, "session $1 does not exist")
    .replace(/^session ".+" \(([^)]+)\) /iu, "session $1 ")
    .replace(/^session \S+ \(?project-session ([^ )]+)\)? /iu, "session $1 ")
  const match = /^session ([\w-]+) (?:is |was |has been )?(archived|deleted|does not exist|no longer exists)[.!]?$/iu.exec(refusal)
  return match && sameSession(match[1], session) ? match[2] : null
}

function recordGone(state, session) {
  const reason = goneReason(state.lastError, session)
  if (!reason) return
  state.targetGone = { session, reason }
  delete state.offered
}

// Moving a schedule changes the repair advice, never the reservation for an unconfirmed alert.
function refreshFix(state, name, source = DEFAULT_SOURCE) {
  const keepName = name === state.targetGone.session ? `Keep the waiting run by setting "name": ${JSON.stringify(name)} first. ` : ""
  const fix = `${keepName}Change the session in ${source} to a live successor.`
  if (state.targetGone.fix !== fix) {
    state.targetGone = { ...state.targetGone, fix }
    delete state.targetGone.message
  }
}

function receiptSource(paths, name) {
  try {
    const schedule = readScheduleConfig(paths.config).find(entry => entry.name === name)
    if (schedule) return schedule.source
  } catch {
    // A config being repaired must not prevent the runner recording a delivery.
  }
  return "the schedule file (run schedule status to locate it)"
}

function clearOffer(state) {
  delete state.lastError
  delete state.receipt
  delete state.notBefore
  delete state.targetGone
  delete state.offered
  delete state.offeredSession
  delete state.offeredMessage
  delete state.owedKey
  delete state.owedAt
}

function currentState(schedule, stored) {
  const state = { ...stored }
  if (state.lastError) state.lastError = deliveryReport(state.lastError)
  if (state.owedKey && state.targetGone?.session !== schedule.session) {
    if (state.owedKey !== scheduleWakeId(schedule, state.nextAt)) clearOffer(state)
    // Older versions kept just the error. The matching wake id proves which session refused it.
    else if (state.lastError && !state.offeredSession) recordGone(state, schedule.session)
  }
  if (state.owedKey) {
    // A skipped retry keeps the original slot. Move its deadline from the poll that skipped it,
    // even if the gate's completion time is unknown.
    if (!schedule.when) delete state.notBefore
    else if (state.notBefore && state.lastGate?.result === GATE_SKIPPED) {
      const skippedAt = Date.parse(state.notBefore) - checkInterval(state)
      state.notBefore = new Date(skippedAt + checkInterval(schedule)).toISOString()
    }
    state.whenEveryMinutes = schedule.whenEveryMinutes
    if (schedule.alertOnly) state.everyMinutes = schedule.everyMinutes
  }
  if (state.targetGone) refreshFix(state, schedule.name, schedule.source)
  return state
}

function alertMessage(name, state, now) {
  const { session, reason, fix } = state.targetGone
  const uncertainty = deliveryUnconfirmed(state) ? " Prompt delivery unconfirmed. An earlier attempt may have landed." : ""
  return `Schedule ${JSON.stringify(name)} has been blocked for ${span(now - Date.parse(state.owedAt))}. Session ${session}: ${reason}.${uncertainty} ${fix}`
}

function alertDestination(paths, schedule) {
  try {
    const dir = path.dirname(paths.config)
    const home = isOwnerFile(paths.config) ? path.dirname(dir) : dir
    return schedule.alertSession ?? readKeeperDefaults(path.join(home, "keepers.json")).session
  } catch {
    return null
  }
}

function alertStatus(state, source = DEFAULT_SOURCE) {
  const { alertedAt, recipient, needsOwner } = state.targetGone
  if (alertedAt) return "Owner notified."
  if (state.offered) return `Owner alert unconfirmed. Check session ${recipient} before retrying.`
  if (needsOwner) return `No owner available. Set alertSession in ${source} to a reachable owner.`
  return "Owner alert pending."
}

const NOT_DELIVERED = "the prompt was not delivered: "
const UNCONFIRMED = "delivery unconfirmed: "
const MISSING_RECEIPT = `${UNCONFIRMED}an earlier attempt has no receipt`

// Older receipts prefixed even an uncertain send with a claim of non-delivery.
function deliveryReport(message) {
  if (typeof message !== "string" || !message.startsWith(NOT_DELIVERED)) return message
  const error = message.slice(NOT_DELIVERED.length)
  return alertDeliveryUnknown(error) ? UNCONFIRMED + error : message
}

function deliveryUnconfirmed(state) {
  const earlier = deliveryReport(state.lastError)
  return state.receipt === "missing" || (typeof earlier === "string" && earlier.startsWith(UNCONFIRMED))
}

function alertDeliveryUnknown(error) {
  // Shepherd reports uncertain sends verbatim. Only refusals, holds and lookup errors carry a session title.
  const primary = error.split("; fallback ", 1)[0]
  if (/^(?:session "|role "|held:)/iu.test(primary)) return false
  return /delivery is unknown|history_preserved|delivery may have started|session_message_delivery_unknown|the app did not answer in time/iu.test(primary)
}

function gateStatus(schedule, state, now) {
  const gate = state.lastGate
  const pending = schedule.alertOnly && state.owedKey && (schedule.when || gate || cachedAlert(schedule, state)) && gate?.result !== GATE_SKIPPED
  if (state.targetGone && !pending) return ""
  const label = state.targetGone ? "Pending alert" : "pending alert"
  if (!gate) return pending ? `${label}: check time unknown` : ""
  const age = now - Date.parse(gate.at)
  const why = gate.why ? ` (${gate.why})` : ""
  // Older gate results described the decision to offer as a delivery.
  const result = String(gate.result ?? "result unknown").replace(/^delivered \(when: exit 0\)$/u, "gate passed").replace(/, prompt delivered anyway$/u, "")
  const unknown = !Number.isFinite(age) || age < 0
  if (!pending) return `last gate: ${result}${why} ${unknown ? "check time unknown" : `${span(age)} ago`}`
  const stale = age >= checkInterval(schedule)
  const report = unknown ? "check time unknown" : `${stale ? "stale " : ""}gate report from ${span(age)} ago`
  return `${label}: ${report}${state.targetGone ? "" : `, ${result}${why}`}`
}

/** One line per schedule: its cadence, when it last landed and when it runs next. */
export function scheduleStatusLines(schedules, states, now) {
  return schedules.map((schedule) => {
    const state = currentState(schedule, states[schedule.name])
    const gate = gateStatus(schedule, state, now)
    if (state.targetGone) return `${alertMessage(schedule.name, state, now)} ${alertStatus(state, schedule.source)}${gate ? ` ${gate}.` : ""}`
    const gated = schedule.when ? `, gated by when${schedule.whenEveryMinutes ? ` (checked every ${schedule.whenEveryMinutes}m)` : ""}` : ""
    const head = `schedule ${schedule.name}${schedule.source ? ` in ${schedule.source}` : ""} -> ${schedule.session.slice(0, 8)}: every ${schedule.everyMinutes}m${schedule.alertOnly ? ", alert only" : ""}${gated}`
    if (!state.nextAt) return `${head}, not polled yet`
    const sent = state.lastSentAt ? `last sent ${span(now - Date.parse(state.lastSentAt))} ago` : state.owedKey ? "no confirmed delivery" : "never sent"
    const due = Math.max(Date.parse(state.nextAt), state.notBefore ? Date.parse(state.notBefore) : 0)
    const wait = due - now
    const next = wait <= 0 ? "due now" : `next run in ${span(wait)} (${new Date(due).toISOString()})`
    return `${head}, ${sent}, ${next}${gate ? `, ${gate}` : ""}${state.lastError ? `, last error: ${state.lastError}` : ""}`
  })
}

/**
 * Print the schedules that are due. A new schedule is first due one interval after it is first seen. A due schedule is offered
 * once per poll with the same id until a delivery lands, so a runner that holds it (the session still has the last prompt
 * queued) leaves exactly one prompt waiting, never a pile. Each wake names its own text as `replaces`, so a runner takes an
 * older copy still queued in the session back before it sends the new one.
 */
export async function pollSchedules({ paths, now, ackCommand, ackFlags = [], passConfig, gate = runWhenGate, clock = Date.now }) {
  // Keep the due-slot clock fixed. Gates run in sequence, so their results can be minutes apart.
  const started = clock()
  let latest = started
  const observationTime = () => {
    const reading = clock()
    if (!Number.isFinite(reading) || reading < latest) return null
    latest = reading
    return now + (reading - started)
  }
  let schedules = readScheduleConfig(paths.config, { forPoll: true })
  const stored = readScheduleStates(paths.state)
  const nowIso = new Date(now).toISOString()
  const polled = Object.create(null)
  // A copy-first move can land in a file we already read before we read the old file. Only prune
  // names absent from both reads; use the newer one for delivery, even if another owner moves meanwhile.
  const seen = new Set(schedules.map(schedule => schedule.name))
  const known = Object.keys(stored)
  const partial = isOwnerFile(paths.config)
  if (!partial && known.some(name => !seen.has(name))) {
    for (const name of known) if (seen.has(name)) polled[name] = stored[name]
    schedules = readScheduleConfig(paths.config, { forPoll: true })
  }
  for (const schedule of schedules) {
    const previous = currentState(schedule, stored[schedule.name])
    const reseed = !previous.nextAt || previous.everyMinutes !== schedule.everyMinutes || previous.whenEveryMinutes !== schedule.whenEveryMinutes
    const { lastSentAt, lastGate } = previous
    polled[schedule.name] = reseed && !previous.targetGone
      ? { lastSentAt, lastGate, everyMinutes: schedule.everyMinutes, whenEveryMinutes: schedule.whenEveryMinutes, nextAt: new Date(now + checkInterval(schedule)).toISOString() }
      : previous
    if (!schedule.when) {
      if (!schedule.alertOnly || !polled[schedule.name].owedKey) delete polled[schedule.name].lastGate
      delete polled[schedule.name].notBefore
    }
  }
  const wakes = new Map()
  for (const schedule of schedules) {
    const state = polled[schedule.name]
    const done = id => [...ackCommand, "schedule", "ack", ...(passConfig ? ["--config", paths.config] : []), "--name", schedule.name, "--wake", id, ...ackFlags]
    if (state.targetGone) {
      // Shepherd discards wake ids. Persist the offer before printing it; no receipt is not a refusal.
      if (state.targetGone.alertedAt || state.offered) continue
      const gone = { ...state.targetGone }
      state.targetGone = gone
      const recipient = alertDestination(paths, schedule)
      if (!recipient || sameSession(recipient, gone.session) || (gone.deadRecipient && sameSession(recipient, gone.deadRecipient))) {
        gone.needsOwner = true
        continue
      }
      delete gone.needsOwner
      gone.recipient = recipient
      gone.message ??= alertMessage(schedule.name, state, now)
      const id = `alert-${scheduleWakeId({ ...schedule, session: recipient }, state.owedKey)}`
      state.offered = id
      wakes.set(schedule.name, {
        id, name: `Schedule alert: ${schedule.name}`, session: recipient,
        occurrence: scheduleOccurrence(schedule, ["alert", state.owedKey, recipient]),
        // Pin the recipient even when the runner has a broad fallback. Shepherd refuses a second send to the same id.
        fallback: { session: recipient }, seenAt: state.owedAt, message: gone.message, done: done(id),
      })
      continue
    }
    if (Math.max(Date.parse(state.nextAt), state.notBefore ? Date.parse(state.notBefore) : 0) > now) continue
    const id = scheduleWakeId(schedule, state.nextAt)
    // Retries share a wake id. A refusal can only settle the latest attempt.
    const unanswered = state.offered === id && (state.receipt || !state.lastError || deliveryUnconfirmed(state))
    if (unanswered && state.lastError?.startsWith(NOT_DELIVERED)) state.lastError = MISSING_RECEIPT
    let message = schedule.prompt
    // A cached text from before alertOnly was switched on must never go to an alert-only session.
    const cachedFits = !schedule.alertOnly || cachedAlert(schedule, state)
    if ((schedule.when || schedule.alertOnly) && state.owedKey === id && typeof state.offeredMessage === "string" && cachedFits) {
      message = state.offeredMessage
    } else if (schedule.when) {
      const run = await gate(schedule.when, schedule.whenTimeoutSeconds ?? GATE_DEFAULT_TIMEOUT_S)
      const judged = judgeGate(run, observationTime())
      state.lastGate = judged.record
      if (!judged.send) {
        const recheck = new Date(now + checkInterval(schedule)).toISOString()
        if (unanswered) {
          // A newly added gate can suppress the retry, but the original receipt is still valid.
          state.lastError ??= MISSING_RECEIPT
          state.notBefore = recheck
        } else {
          clearOffer(state)
          state.nextAt = recheck
        }
        continue
      }
      if (schedule.alertOnly) message = alertOnlyMessage(schedule, state.nextAt, alertOnlyReason(run, judged.record.at))
      else if (judged.addition) message = `${schedule.prompt}\n\n${judged.addition}`
      state.offeredMessage = message
    } else if (schedule.alertOnly) {
      message = alertOnlyMessage(schedule, state.nextAt, "It is due.")
    }
    if (state.owedKey !== id) {
      state.owedKey = id
      state.owedAt = nowIso
    }
    state.receipt = unanswered ? "missing" : "pending"
    state.offered = id
    state.offeredSession = schedule.session
    wakes.set(schedule.name, {
      id,
      name: schedule.name,
      session: schedule.session,
      nextAt: state.nextAt,
      occurrence: scheduleOccurrence(schedule, state.nextAt),
      seenAt: state.owedAt,
      message,
      replaces: schedule.alertOnly ? alertOnlyStem(schedule.name) : schedule.prompt,
      ...(schedule.alertOnly ? { alertOnly: true } : {}),
      done: done(id),
    })
  }
  const { states, moved } = savePolled(paths.state, stored, polled, undefined, { partial })
  for (const name of moved) wakes.delete(name)
  const errors = schedules.filter(({ name }) => states[name].lastError).map(({ name }) => ({ name, error: states[name].targetGone ? alertMessage(name, states[name], now) : states[name].lastError }))
  return { at: nowIso, wakes: [...wakes.values()], errors, status: scheduleStatusLines(schedules, states, observationTime() ?? now) }
}

/** Record how a wake went. A delivery that landed moves the next run one interval on from now; a failed one keeps the schedule due. A wake that is not the one offered last is left alone. */
export function ackSchedule({ paths, name, wake, error, now }) {
  const source = error || wake.startsWith("alert-") ? receiptSource(paths, name) : undefined
  return recordReceipt(paths.state, states => applyReceipt(states, { name, wake, error, now, source }))
}

function applyReceipt(states, { name, wake, error, now, source }) {
  const state = states[name]
  // After an archive refusal, `offered` belongs to the owner alert, not the original prompt.
  const lateSuccess = state?.targetGone && !error && state.owedKey === wake && deliveryUnconfirmed(state)
  if (!state || (state.offered !== wake && !lateSuccess)) return { ok: true, changed: false, reason: "this wake is not the one waiting, so the next poll offers the current one" }
  if (state.targetGone && !lateSuccess) {
    if (error) {
      if (alertDeliveryUnknown(error)) return { ok: true, changed: false, reason: alertStatus(state) }
      if (goneReason(error, state.targetGone.recipient)) {
        state.targetGone.deadRecipient = state.targetGone.recipient
        state.targetGone.needsOwner = true
      }
    } else {
      state.targetGone.alertedAt = new Date(now).toISOString()
    }
    delete state.offered
    refreshFix(state, name, source)
    return { ok: true, changed: true, reason: alertStatus(state, source) }
  }
  if (error) {
    const unresolved = deliveryUnconfirmed(state)
    delete state.receipt
    state.lastError = deliveryReport(NOT_DELIVERED + error)
    if (state.offeredSession) recordGone(state, state.offeredSession)
    if (unresolved && !state.lastError.startsWith(UNCONFIRMED)) state.lastError = `${UNCONFIRMED}an earlier attempt may have landed; latest attempt: ${error}`
    if (state.targetGone) refreshFix(state, name, source)
    else if (state.lastError.startsWith(UNCONFIRMED)) return { ok: true, changed: true, reason: "delivery unconfirmed; the schedule stays due" }
  } else {
    clearOffer(state)
    states[name] = {
      ...state,
      lastSentAt: new Date(now).toISOString(),
      nextAt: new Date(now + checkInterval(state)).toISOString(),
      ...(state.whenEveryMinutes ? { notBefore: new Date(now + state.everyMinutes * MINUTE_MS).toISOString() } : {}),
    }
  }
  if (state.targetGone) return { ok: true, changed: true, reason: alertMessage(name, state, now) }
  return { ok: true, changed: true, reason: error ? "recorded the failed delivery; the schedule stays due" : "recorded the delivery and moved the next run one interval on" }
}

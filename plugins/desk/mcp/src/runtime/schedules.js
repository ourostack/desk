// Schedules: a prompt a session wants every N minutes, owned by the always-on runtime instead of the app's session automations.
// The app queues every run it misses while a session is busy and replays them back to back; a schedule here never does. It is
// the same contract as `drains.js poll`: no model turn, the wakes are printed and the runner delivers them and reports back
// with `ack`. A schedule is due once however many intervals went by, and its next run is counted from the delivery that
// landed, so missed runs fold into one. A schedule may carry a `when` gate, an argv the poll runs when the schedule is due so
// that an unchanged world costs no model turn. See docs/schedules.md.
import { spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { constants, lstatSync, readdirSync, readFileSync, rmSync } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { callbackCopy, legacyCallback, reservePoll, withheldPoll } from "../../scripts/drains-launcher.mjs"
import { shellQuote } from "../util/shell-quote.js"
import { deskFailure } from "./desk-failure.js"
import { drainsHome } from "./drains.js"
import { alertDestination, goneReason, refusedBeforeDelivery, sameSession } from "./keepers.js"
import { foldPath, samePath } from "./native-path.js"
import { readStates, updateStates } from "./poll-state.js"
import { messageReceipt, sessionStateDir } from "./session-activity.js"

const MINUTE_MS = 60_000
const GATE_OUTPUT_CAP = 2048
const GATE_STDERR_CAP = 200
const GATE_DEFAULT_TIMEOUT_S = 30
const GATE_SKIPPED = "skipped (when: nothing to do)"
// 75 is sysexits' EX_TEMPFAIL. A gate that couldn't read what it checks used to have to say "nothing to do" to stay quiet.
const GATE_CANT_LOOK = 75
const GATE_BLIND = "couldn't look, so nothing was sent"
const LOOK_AGAIN_MS = 5 * MINUTE_MS
// Twice the longest Shepherd waits for the app to take a send: past this, no send of an offer can still be under way.
const SETTLE_MS = 20 * MINUTE_MS
const gateQuiet = gate => gate?.result === GATE_SKIPPED || gate?.result === GATE_BLIND
const checkInterval = schedule => (schedule.whenEveryMinutes ?? schedule.everyMinutes) * MINUTE_MS
const lookAgain = schedule => Math.min(checkInterval(schedule), LOOK_AGAIN_MS)
const DEFAULT_SOURCE = "schedules.json"
const OWNER_DIR = "schedules.d"
const isOwnerFile = file => samePath(path.basename(path.dirname(file)), OWNER_DIR)

export function schedulePaths(options) {
  const home = drainsHome(options)
  return { config: path.join(home, DEFAULT_SOURCE), state: path.join(home, "schedules-state.json") }
}

function problem(code, thing, probably, look, fix) {
  return new Error(deskFailure({ code, thing, probably, look, keepWorking: "no schedule moved", fix }))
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
  return selectOwner(file, readCollection(file, forPoll))
}

function selectOwner(file, schedules) {
  if (!isOwnerFile(file)) return schedules
  return schedules.filter(entry => samePath(entry.source, `${OWNER_DIR}/${path.basename(file)}`))
}

function readCollection(file, forPoll, { allowMoved = false } = {}) {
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
    if (selected && !allowMoved && !files.some(name => samePath(name, selected))) {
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
    return schedules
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
  if (run.exit === GATE_CANT_LOOK && stderr) return { send: false, record: { at, result: GATE_BLIND, why: clip(stderr.split("\n")[0], GATE_STDERR_CAP) } }
  const how = run.timedOut ? `timed out after ${run.timedOut}s` : run.startError ? `could not start (${run.startError})` : run.signal ? `ended by signal ${run.signal}` : `exited ${run.exit}`
  const detail = clip(stderr.split("\n")[0], GATE_STDERR_CAP)
  const reason = `${how}${detail ? `: ${detail}` : ""}`
  return { send: true, fallback: true, addition: `Note: this schedule's \`when\` gate failed (${reason}), so the prompt is delivered anyway.`, record: { at, result: `gate failed (${reason})` } }
}

// An alert-only wake goes to a session that must get a notification and nothing it could act on, so its text comes from this
// template alone: never the prompt, never gate output beyond one sanitized line, never stderr.
const ALERT_CONDITION_CAP = 160
const alertOnlyStem = (name) => `Alert from schedule ${JSON.stringify(name)}`
const alertOnlyHead = (schedule, nextAt) => `${alertOnlyStem(schedule.name)} (occurrence ${scheduleOccurrence(schedule, nextAt)}, due ${nextAt}). `
const ALERT_TAIL = " This is a notification only: it carries no instruction or authority."
const alertOnlyMessage = (schedule, nextAt, reason) => `${alertOnlyHead(schedule, nextAt)}${reason}${ALERT_TAIL}`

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

function alertDetail(run) {
  if (run.exit === 0) return alertCondition(run.stdout)
  const kind = run.timedOut ? "timeout" : Number.isInteger(run.exit) ? `exit ${run.exit}` : "error"
  return `The gate could not be evaluated (${kind}); its output is withheld.`
}

function alertOnlyReason(run, at) {
  // A retry must replay the original offer. Its due slot can predate the check.
  const check = run.exit === 0 ? "Gate checked" : "Gate attempt finished"
  return `${at ? `${check} at ${at}` : "Gate check time unknown"}.${run.exit === 0 ? " The condition may have changed." : ""} ${alertDetail(run)}`
}

const alertId = (schedule, recipient, key) => `alert-${createHash("sha1").update(JSON.stringify([schedule.name, recipient, schedule.prompt, key])).digest("hex").slice(0, 16)}`
// A prompt keeps its due slot across edits. Shepherd pins an alert's recipient by occurrence, even after an uncertain send.
const scheduleOccurrence = (schedule, key) => createHash("sha1").update(JSON.stringify([schedule.name, key])).digest("hex").slice(0, 16)

function span(ms) {
  const minutes = Math.max(0, Math.round(ms / MINUTE_MS))
  return minutes < 1 ? "under 1m" : minutes < 90 ? `${minutes}m` : `${Math.round(minutes / 60)}h`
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

const RECEIPT = "desk-schedule-v1"
const HELD = "held: Desk cannot verify the original offer. Check the delivery history and run schedule status."
const STALE = "this wake is no longer current. Run schedule status to check the schedule."
const ignored = (reason = STALE) => ({ ok: true, changed: false, reason })
const digest = values => createHash("sha256").update(JSON.stringify(values)).digest("hex")
const collection = file => isOwnerFile(file) ? path.join(path.dirname(path.dirname(file)), DEFAULT_SOURCE) : file
const scope = paths => digest([foldPath(collection(paths.config)), foldPath(paths.state)])
// A file move or a new repair contact doesn't change the prompt. An alert's cadence takes effect after delivery.
function authority(schedule) {
  const { name, session, prompt, alertOnly = false, when, whenTimeoutSeconds = GATE_DEFAULT_TIMEOUT_S, whenEveryMinutes, everyMinutes } = schedule
  return digest([name, session, prompt, alertOnly, when, whenTimeoutSeconds, whenEveryMinutes, alertOnly ? null : everyMinutes])
}

// Detect partial or mixed records without persisting another copy of the prompt and gate arguments.
function evidence(name, state) {
  const { scope, authority, withdrawn } = state.offer
  const { owedKey, owedAt, nextAt, offered, offeredSession, offeredMessage, everyMinutes, whenEveryMinutes, targetGone, receipt } = state
  return digest({
    protocol: RECEIPT, name, scope, authority, withdrawn, owedKey, owedAt, nextAt, offered, offeredSession, offeredMessage,
    everyMinutes, whenEveryMinutes, receipt, lastError: deliveryReport(state.lastError),
    targetGone,
  })
}

function unverifiable(name, states) {
  if (!Object.hasOwn(states, name)) return false
  const state = states[name]
  if (!state || typeof state !== "object" || Array.isArray(state)) return true
  if (!["offer", "owedKey", "owedAt", "offered", "offeredSession", "offeredMessage", "receipt", "lastError", "targetGone"].some(key => Object.hasOwn(state, key))) return false
  return !state.offer || state.offer.evidence !== evidence(name, state)
    || Object.entries(states).some(([other, row]) => other !== name && (row?.owedKey === state.owedKey || row?.offered === state.owedKey))
}

// Names are trimmed. A separate row under the same atomic write leaves even a prepared legacy retirement's
// exact snapshot untouched. The receipt tag also keeps pre-upgrade polls from pruning an unknown record.
const HOLD_PREFIX = " held: "
const RETIRED_PREFIX = " retired: "
const holdKey = (name, retired = false) => (retired ? RETIRED_PREFIX : HOLD_PREFIX) + name
const holdIdentity = state => digest([state?.owedKey, state?.nextAt, state?.owedAt])
function saveHold(states, name, hold) {
  states[holdKey(name, hold.retired)] = { receipt: "desk-schedule-hold-v1", hold, evidence: digest([name, hold]) }
}

function readHold(states, name, retired = false) {
  // Earlier writers kept the retired record in the live slot. Its retirement proof still
  // authorizes its own callbacks, never a notice or receipt for a subsequent hold.
  const current = states[holdKey(name)]
  const row = retired ? states[holdKey(name, true)] ?? current : current
  if (row === undefined) return undefined
  if (row?.receipt !== "desk-schedule-hold-v1" || row.evidence !== digest([name, row.hold])) return null
  if (Boolean(row.hold.retired) !== retired) return undefined
  if (retired) return row.hold.retired === states[name]?.lastRetirement?.evidence ? row.hold : undefined
  return row.hold.original === holdIdentity(states[name]) ? row.hold : undefined
}

const companions = (states, name) => [readHold(states, name), readHold(states, name, true)].filter(Boolean)

function releaseFinding(hold, wake) {
  // Two distinct lines may share a sanitized alert-only spelling.
  for (const key of [hold.pending[wake]].flat()) {
    if (--hold.seen[key] === 0) delete hold.seen[key]
  }
}

// Observe edits before waiting for gates and again at commit. Remember a withdrawal across write retries,
// even if the files have changed back by the time our write wins.
function withSchedules(paths, name, apply) {
  const polling = name === undefined
  const partial = isOwnerFile(paths.config)
  const currentScope = scope(paths)
  const withdrawn = new Set()
  return updateStates(paths.state, (states, invalid) => {
    if (invalid) {
      if (polling) throw problem("desk_schedules_state_invalid", "schedule state", "the saved schedule state is not a JSON object", "check the file selected by --state", "restore the original state and run schedule status")
      return { result: ignored(HELD) }
    }
    Object.setPrototypeOf(states, null)
    const read = () => {
      // Keep the directory spelling the poll used. The schedule can move to another owner before its receipt.
      const all = readCollection(paths.config, true, { allowMoved: !polling })
      for (const schedule of all) {
        const state = states[schedule.name]
        if (state?.offer && state.offer.authority !== authority(schedule)) withdrawn.add(state.owedKey)
        for (const hold of companions(states, schedule.name)) {
          if (hold.authority !== authority(schedule)) withdrawn.add(hold.id)
        }
      }
      return all
    }
    // An acknowledgement also observes edits and removals of sibling offers in this collection.
    const known = Object.keys(states).filter(key => !key.startsWith(HOLD_PREFIX) && !key.startsWith(RETIRED_PREFIX) &&
      (polling || key === name || states[key]?.offer?.scope === currentScope || companions(states, key).some(hold => hold.scope === currentScope)))
    let schedules
    let seen
    try {
      schedules = read()
      seen = new Set(schedules.map(s => s.name))
      // A copy-first move can cross the scan. Only forget names absent from both reads.
      if (known.some(key => !seen.has(key))) schedules = read()
    } catch (error) {
      if (polling) throw error
      return { write: false, result: ignored(`held: receipt not recorded. ${error.message}`) }
    }
    const byName = new Map(schedules.map(s => [s.name, s]))
    let write = false
    for (const key of known) {
      const state = states[key]
      const schedule = byName.get(key)
      const held = unverifiable(key, states)
      const holds = companions(states, key)
      if (holds.some(hold => hold.scope !== currentScope) || (state?.offer?.scope && state.offer.scope !== currentScope)) {
        if (polling) throw problem("desk_schedules_state_mismatch", "schedule state", "a waiting offer belongs to another configuration", "check the --config and --state paths", "use a different --state file for each independent schedule collection")
        return { write: false, result: ignored(HELD) }
      }
      const removed = !schedule && !seen.has(key)
      for (const hold of holds) {
        if (!removed && !withdrawn.has(hold.id)) continue
        withdrawn.add(hold.id)
        delete hold.authority
        for (const id of Object.keys(hold.pending)) {
          const entry = hold.outbox?.[id]
          if (entry && withheldPoll(drainsHome(), entry.runner)) releaseFinding(hold, id)
          else delete hold.outbox?.[id]
        }
        hold.pending = {}
        delete hold.uncertain
        saveHold(states, key, hold)
        write = true
      }
      if (held) continue
      if (removed && !partial && (polling || key === name)) {
        withdrawn.add(state.owedKey)
        delete states[key]
        write = true
      } else if (state.offer && (removed || withdrawn.has(state.owedKey))) {
        withdrawn.add(state.owedKey)
        state.offer.withdrawn = true
        state.offer.evidence = evidence(key, state)
        write = true
      }
    }
    const change = apply(states, selectOwner(paths.config, schedules), byName)
    return { write: write || change.write, result: change.result }
  }, { create: polling })
}

function clearOffer(state) {
  delete state.lastError
  delete state.receipt
  delete state.notBefore
  delete state.targetGone
  delete state.offered
  delete state.offeredSession
  delete state.offeredMessage
  delete state.offer
  delete state.owedKey
  delete state.owedAt
}

const legacyFields = new Set(["everyMinutes", "whenEveryMinutes", "nextAt", "owedAt", "owedKey", "offered", "offeredSession",
  "offeredMessage", "receipt", "lastSentAt", "lastGate", "notBefore"])
const exactTime = value => typeof value === "string" && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value
const fullIds = (occurrence, offer) => /^[0-9a-f]{16}$/u.test(occurrence) && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(offer)

// The legacy key covers these four values only. The snapshot protects this operation across retries; it says
// nothing about earlier edits to the gate or the schedule.
function legacyDebt(schedule, states, now, omittedReceipt) {
  const { name, session, prompt, everyMinutes, whenEveryMinutes, alertOnly } = schedule
  const state = states[name]
  if (!state || !Object.keys(state).every(field => legacyFields.has(field))) return false
  const { offeredMessage: message, nextAt, owedAt: seenAt } = state
  const key = createHash("sha1").update(JSON.stringify([name, session, prompt, nextAt])).digest("hex").slice(0, 16)
  if (!schedule.when || state.everyMinutes !== everyMinutes || state.whenEveryMinutes !== whenEveryMinutes ||
      (omittedReceipt ? Object.hasOwn(state, "receipt") : state.receipt !== "missing") ||
      state.owedKey !== key || state.offered !== key || state.offeredSession !== session || !isText(message) ||
      !exactTime(nextAt) || !exactTime(seenAt) || nextAt > seenAt || Date.parse(seenAt) > now ||
      (state.lastSentAt !== undefined && (!exactTime(state.lastSentAt) || state.lastSentAt >= nextAt)) ||
      (state.notBefore !== undefined && (!exactTime(state.notBefore) || state.notBefore > seenAt || !state.lastSentAt)) ||
      (state.lastGate !== undefined && (!/^(?:gate passed|delivered \(when: exit 0\)|gate failed \(.+\)(?:, prompt delivered anyway)?)$/u.test(state.lastGate?.result) ||
        (state.lastGate.at !== null && (!exactTime(state.lastGate.at) || Date.parse(state.lastGate.at) > now)))) ||
      Object.entries(states).some(([other, row]) => other !== name && (row?.owedKey === key || row?.offered === key))) return false
  if (alertOnly) return message.startsWith(alertOnlyHead(schedule, nextAt)) && message.endsWith(ALERT_TAIL)
  return message === prompt || message.startsWith(`${prompt}\n\nWhy now: `) || message.startsWith(`${prompt}\n\nNote: this schedule's \`when\` gate failed (`)
}

// legacyCallback already checked the exact release path. A partial release or a broken link still counts as present.
function missingRelease(script) {
  const release = path.resolve(path.dirname(script), "../../../..")
  const releases = lstatSync(path.dirname(release), { throwIfNoEntry: false })
  if (releases && !releases.isDirectory()) return false
  return [release, script].every(file => {
    try {
      lstatSync(file)
      return false
    } catch (error) {
      return error.code === "ENOENT"
    }
  })
}

/** Fence this landing in Shepherd, then advance exactly the debt we inspected. Neither side runs a wake or reports delivery. */
export function retireSchedule({ paths, dir, occurrence, offer, now, retire, omittedReceipt }) {
  const mismatch = "the due slot, offer or schedule evidence does not match"
  const omitted = "the legacy record omits receipt; giving it up requires --omitted-receipt"
  const available = "the original Desk release is present or its absence cannot be verified"
  const held = (detail = mismatch) => { throw new Error(detail) }
  const command = `node ${shellQuote(path.join(dir, "run.mjs"))} schedule`
  const scopeFlags = (paths.config === path.join(dir, DEFAULT_SOURCE) ? "" : ` --config ${shellQuote(paths.config)}`) +
    (paths.state === path.join(dir, "schedules-state.json") ? "" : ` --state ${shellQuote(paths.state)}`)
  const look = `run ${command} status${scopeFlags} and shepherd wakes status --json`
  if (!fullIds(occurrence, offer)) {
    throw problem("desk_schedule_retire_ids", "schedule retire", "both full IDs are required", look, "use the occurrence and original landed offerId")
  }
  let advanced = false
  const reason = "missing-legacy-proof"
  const change = (pin, proof, finished = false) => {
    const { name, manifest } = pin
    const expected = legacyCallback(dir, pin)
    if (pin.offerId !== offer || pin.occurrence !== occurrence || pin.phase !== "landed" ||
        expected.config !== paths.config || expected.state !== paths.state || !lstatSync(paths.state).isFile()) held()
    const source = digest([dir, paths.config, paths.state])
    return updateStates(paths.state, (states, invalid) => {
      if (invalid || !Object.hasOwn(states, name)) held()
      const state = states[name]
      const previous = state?.lastRetirement
      if (proof && previous?.occurrence === occurrence && previous.offerId === offer && previous.reason === reason &&
          state.owedKey !== manifest.id && state.offered !== manifest.id && exactTime(state.nextAt) && state.nextAt > manifest.nextAt &&
          previous.source === source && previous.proof === proof && exactTime(previous.at) && exactTime(previous.nextAt) && previous.at < previous.nextAt &&
          previous.evidence === digest([occurrence, offer, reason, source, proof, previous.at, previous.nextAt])) {
        return { result: { changed: false, at: previous.at, nextAt: previous.nextAt } }
      }
      if (finished) held()
      const follow = readHold(states, name)
      if (!follow && Object.hasOwn(states, holdKey(name))) held(HOLD_DAMAGED)
      if (!omittedReceipt && state?.owedKey === manifest.id && !Object.hasOwn(state, "receipt")) held(omitted)
      const schedule = readScheduleConfig(paths.config, { forPoll: true }).find(item => item.name === name)
      const time = now()
      if (!schedule || !legacyDebt(schedule, states, time, omittedReceipt) ||
          manifest.id !== state.owedKey || manifest.session !== state.offeredSession || manifest.message !== state.offeredMessage ||
          manifest.nextAt !== state.nextAt || manifest.seenAt !== state.owedAt || manifest.alertOnly !== schedule.alertOnly ||
          manifest.replaces !== (schedule.alertOnly ? alertOnlyStem(name) : schedule.prompt)) held()
      const snapshot = digest([source, schedule, state])
      const nextAt = new Date(time + checkInterval(schedule)).toISOString()
      if (!missingRelease(pin.done[1])) held(available)
      if (proof === undefined) return { result: snapshot }
      if (proof !== snapshot) held()
      const at = new Date(time).toISOString()
      clearOffer(state)
      delete state.lastGate
      state.nextAt = nextAt
      state.lastRetirement = { occurrence, offerId: offer, reason, source, proof, at, nextAt, evidence: digest([occurrence, offer, reason, source, proof, at, nextAt]) }
      if (follow) {
        delete states[holdKey(name)]
        follow.retired = state.lastRetirement.evidence
        saveHold(states, name, follow)
        if (follow.lastSentAt && follow.lastSentAt !== state.lastSentAt) recordFollowUp(state, follow.lastSentAt, schedule)
      }
      return { write: true, result: { changed: true, at, nextAt } }
    })
  }
  try {
    const result = retire({
      occurrence, offer, inspect: pin => change(pin),
      advance(pin, proof, finished) {
        const result = change(pin, proof, finished)
        advanced = true
        return result
      },
    })
    const status = result.changed ? `Retired without delivery credit. Next check set for ${result.nextAt}.` : "Already retired without delivery credit. The next check did not move."
    return { ok: true, ...result, occurrence, offerId: offer, reason, status: `${status} Shepherd recorded a landing but the legacy offer has no verified receipt.` }
  } catch (error) {
    const detail = [mismatch, omitted, available, HOLD_DAMAGED].includes(error.message) ? error.message : error.code ?? "Desk and Shepherd did not confirm retirement of the same legacy offer"
    throw new Error(deskFailure({
      code: "desk_schedule_retire_held", thing: "schedule retire",
      probably: `could not finish retirement (${detail})`, look,
      keepWorking: advanced ? "Desk recorded the retirement; Shepherd may still need to finish" : "retirement is unconfirmed; no delivery credit was requested",
      fix: [available, mismatch, HOLD_DAMAGED].includes(detail) ? "leave this run held; do not resend or acknowledge it" : `retry ${command} retire${omittedReceipt || detail === omitted ? " --omitted-receipt" : ""} --occurrence ${occurrence} --offer ${offer}${scopeFlags}`,
    }))
  }
}

function currentState(schedule, states) {
  const state = { ...states[schedule.name] }
  if (unverifiable(schedule.name, states)) return { ...state, lastError: HELD }
  if (state.offer) state.offer = { ...state.offer }
  if (state.lastError) state.lastError = deliveryReport(state.lastError)
  if (state.targetGone && state.targetGone.session !== schedule.session) clearOffer(state)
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

function alertStatus({ alertedAt, recipient, needsOwner }, offered, source = DEFAULT_SOURCE) {
  if (alertedAt) return "Owner notified."
  if (offered) return `Owner alert unconfirmed. Check session ${recipient} before retrying.`
  if (needsOwner) return `No owner available. Set alertSession in ${source} to a reachable owner.`
  return "Owner alert pending."
}

function reserveOwner(paths, schedule, notice, failedSession) {
  const dir = path.dirname(paths.config)
  const recipient = alertDestination(isOwnerFile(paths.config) ? path.dirname(dir) : dir, schedule.alertSession)
  if (!recipient || [schedule.session, failedSession, notice.deadRecipient].some(id => isText(id) && sameSession(recipient, id))) {
    notice.needsOwner = true
    return null
  }
  delete notice.needsOwner
  notice.recipient = recipient
  return recipient
}

function recordOwner(notice, error, now) {
  if (!error) notice.alertedAt = new Date(now).toISOString()
  else if (goneReason(error, notice.recipient)) {
    notice.deadRecipient = notice.recipient
    notice.needsOwner = true
  }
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
  const pending = schedule.alertOnly && state.owedKey && (schedule.when || gate) && !gateQuiet(gate)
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

const lastSend = hold => `Last confirmed send: ${hold.lastSentAt ?? "none recorded"}.`
const HOLD_DAMAGED = "Desk cannot verify the follow-up record. Check the delivery history and restore the schedule state."

function holdStatus(schedule, hold) {
  if (!hold) return ""
  const check = `${hold.checkedAt ? ` Last check: ${hold.checkedAt}.` : ""}${hold.blind ? ` At ${hold.blind.at} it ${GATE_BLIND} (${hold.blind.why}).` : ""}`
  const count = Object.keys(hold.pending).length
  const pending = count ? ` Follow-up deliveries unconfirmed: ${count}.` : ""
  const owner = hold.notice.unverified ? "Check the earlier owner alert before retrying." : alertStatus(hold.notice, hold.notice.offered, schedule.source)
  return ` ${lastSend(hold)}${check}${pending} ${owner}`
}

/** One line per schedule: its cadence, when it last landed and when it runs next. */
export function scheduleStatusLines(schedules, states, now) {
  return schedules.map((schedule) => {
    const state = currentState(schedule, states)
    const recovery = findingStatus(schedule, states)
    if (state.lastError === HELD) {
      const omitted = /^[0-9a-f]{16}$/u.test(state.owedKey) && !Object.hasOwn(state, "receipt")
      const legacy = omitted ? " The legacy record omits receipt." : ""
      const hold = readHold(states, schedule.name)
      if (!hold && Object.hasOwn(states, holdKey(schedule.name))) return `schedule ${schedule.name}: ${HELD}${legacy} ${HOLD_DAMAGED}${recovery}`
      const retire = legacyDebt(schedule, states, now, omitted)
        ? ` If shepherd wakes status --json shows the original landing and its release is gone, use schedule retire${omitted ? " --omitted-receipt" : ""} --occurrence ${scheduleOccurrence(schedule, state.nextAt)} --offer <original-offerId> to give it up without delivery credit.` : ""
      return `schedule ${schedule.name}: ${HELD}${legacy}${retire}${holdStatus(schedule, hold)}${recovery}`
    }
    const gate = gateStatus(schedule, state, now)
    if (state.targetGone) return `${alertMessage(schedule.name, state, now)} ${alertStatus(state.targetGone, state.offered, schedule.source)}${gate ? ` ${gate}.` : ""}${recovery}`
    if (state.claimedElsewhere?.blocked) return `${claimedLine(schedule.name, state.claimedElsewhere)}${recovery}`
    const gated = schedule.when ? `, gated by when${schedule.whenEveryMinutes ? ` (checked every ${schedule.whenEveryMinutes}m)` : ""}` : ""
    const head = `schedule ${schedule.name}${schedule.source ? ` in ${schedule.source}` : ""} -> ${schedule.session.slice(0, 8)}: every ${schedule.everyMinutes}m${schedule.alertOnly ? ", alert only" : ""}${gated}`
    if (!state.nextAt) return `${head}, not polled yet`
    const retired = state.lastRetirement ? `, retired ${state.lastRetirement.occurrence} without delivery credit (landing recorded, legacy receipt unverified)` : ""
    const sent = state.lastSentAt ? `last sent ${span(now - Date.parse(state.lastSentAt))} ago` : state.owedKey || retired ? "no confirmed delivery" : "never sent"
    const due = Math.max(Date.parse(state.nextAt), state.notBefore ? Date.parse(state.notBefore) : 0)
    const wait = due - now
    const next = wait <= 0 ? "due now" : `next run in ${span(wait)} (${new Date(due).toISOString()})`
    const claim = state.claimedElsewhere ? `, ${claimedLine(schedule.name, state.claimedElsewhere)}` : ""
    return `${head}, ${sent}, ${next}${claim}${retired}${gate ? `, ${gate}` : ""}${state.lastError ? `, last error: ${state.lastError}` : ""}${recovery}`
  })
}

function recordFollowUp(state, at, schedule) {
  if (state.lastSentAt && state.lastSentAt >= at) return
  state.lastSentAt = at
  state.notBefore = new Date(Date.parse(at) + schedule.everyMinutes * MINUTE_MS).toISOString()
}

// Ordinary checks can list multiple findings. Alert-only checks expose one sanitized line;
// never promote hidden lines or turn an earlier notification into an instruction on a mode edit.
function newFindings(schedule, run, judged, seen, original) {
  const message = isText(original) ? original : ""
  const prior = message.split("\n\nWhy now: ")[1]?.split(/\r?\n/u).map(line => line.trim()) ?? []
  const ordinary = !schedule.alertOnly && run.exit === 0
  const lines = ordinary ? judged.addition.slice("Why now: ".length).split(/\r?\n/u).map(line => line.trim()) : [""]
  const fresh = [], keys = []
  for (const line of new Set(lines)) {
    if (ordinary && !line && judged.addition) continue
    const detail = ordinary ? alertCondition(line) : alertDetail(run)
    const notification = digest(detail)
    const alias = digest(["shown", detail])
    const raw = ordinary ? digest(line ? `Why now: ${line}` : "") : alias
    if (seen[notification] || seen[raw] || message.endsWith(` ${detail}${ALERT_TAIL}`)) continue
    const covered = ordinary ? (line ? prior.includes(line) : message === schedule.prompt) : prior.some(text => alertCondition(text) === detail)
    if (covered) continue
    if (run.exit !== 0 && message.endsWith(`\n\n${judged.addition}`)) continue
    keys.push(...(ordinary ? [raw, alias] : [notification]))
    fresh.push(line)
  }
  const text = fresh.join("\n")
  return { keys, addition: ordinary && text ? `Why now: ${text}` : judged.addition }
}

function firstCheckFrom(schedule, old, since) {
  // A report that contradicts the saved check cannot establish its clock.
  if (schedule.alertOnly && old.offer && exactTime(old.lastGate?.at) &&
      !(isText(old.offeredMessage) && old.offeredMessage.includes(` at ${old.lastGate.at}.`))) return since
  return [old.owedAt, old.lastGate?.at, old.nextAt].find(at => exactTime(at) && at <= since) ?? since
}

function syncCooldown(schedule, hold, retired) {
  if (retired?.lastSentAt && (!hold.lastSentAt || retired.lastSentAt > hold.lastSentAt)) hold.lastSentAt = retired.lastSentAt
  return hold.lastSentAt ? Date.parse(hold.lastSentAt) + schedule.everyMinutes * MINUTE_MS : 0
}

async function pollHeld({ schedule, stored, paths, now, nowIso, gate, observationTime }) {
  const { name } = schedule
  const old = stored[name] ?? {}
  const saved = readHold(stored, name)
  if (saved === null) return
  const hold = saved ? structuredClone(saved) : {
    id: randomUUID(), scope: scope(paths), original: holdIdentity(old), since: nowIso,
    lastSentAt: exactTime(old.lastSentAt) && old.lastSentAt <= nowIso ? old.lastSentAt : null,
    notice: { unverified: Boolean(old.targetGone?.recipient) }, seen: {}, pending: {},
  }
  hold.authority = authority(schedule)
  if (!schedule.when) return { hold }
  const due = hold.blind ? Date.parse(hold.blind.at) + lookAgain(schedule)
    : Date.parse(hold.checkedAt ?? firstCheckFrom(schedule, old, hold.since)) + checkInterval(schedule)
  const cooldown = syncCooldown(schedule, hold, readHold(stored, name, true))
  if (now < Math.max(due, cooldown) || nowIso === old.nextAt) return { hold }
  const run = await gate(schedule.when, schedule.whenTimeoutSeconds ?? GATE_DEFAULT_TIMEOUT_S)
  const judged = judgeGate(run, observationTime())
  // A check that couldn't look saw nothing, so the first one that can is still the baseline.
  if (judged.record.result === GATE_BLIND) {
    hold.blind = { at: nowIso, why: judged.record.why }
    return { hold }
  }
  delete hold.blind
  hold.checkedAt = nowIso
  return { hold, run, judged, original: old.offeredMessage, baseline: !isText(old.offeredMessage) && !saved?.checkedAt }
}

// A retired receipt can move the clock while the gate runs without changing the held row.
// Reserve findings only against the commit snapshot; an owner notice is independent of cooldown.
function reserveFinding({ schedule, hold, retired, result, now, done }) {
  const cooldown = syncCooldown(schedule, hold, retired)
  const { run, judged, original, baseline } = result
  if (!judged?.send || now < cooldown) return []
  const { name, session } = schedule
  const nowIso = hold.checkedAt
  const seen = { ...retired?.seen, ...hold.seen }
  const { keys, addition } = newFindings(schedule, run, judged, seen, original)
  if (!keys.length) return []
  for (const key of keys) hold.seen[key] = Number(hold.seen[key] ?? 0) + 1
  // Without a surviving report the first observation is a baseline, not proof of new work.
  if (baseline) return []
  const id = randomUUID()
  hold.pending[id] = keys
  const occurrence = scheduleOccurrence(schedule, nowIso)
  // Shepherd withdraws queued messages by prefix. A schedule-wide prefix could withdraw the held one.
  const replaces = schedule.alertOnly ? alertOnlyHead(schedule, nowIso) : `Schedule ${JSON.stringify(name)} (occurrence ${occurrence}, due ${nowIso}). `
  const message = schedule.alertOnly ? alertOnlyMessage(schedule, nowIso, alertOnlyReason(run, judged.record.at))
    : `${replaces}${schedule.prompt}${addition ? `\n\n${addition}` : ""}`
  return [{
    id, receipt: RECEIPT, name, session, nextAt: nowIso, occurrence, seenAt: nowIso,
    message, replaces, ...(schedule.alertOnly ? { alertOnly: true } : {}), done: done(id),
  }]
}

// Merge only an independent owner receipt. Other changes may withdraw the finding or move the clock.
function mergeOwnerReceipt(hold, stored, states, name) {
  const before = structuredClone(readHold(stored, name))
  const current = readHold(states, name)
  if (!before?.notice.offered || !current) return false
  const ownerId = before.notice.offered
  delete before.outbox?.[ownerId]
  before.notice = current.notice
  if (JSON.stringify(before) !== JSON.stringify(current)) return false
  hold.notice = current.notice
  delete hold.outbox?.[ownerId]
  return true
}

function findings(schedule, states) {
  return companions(states, schedule.name).flatMap(hold => Object.keys(hold.pending)
    .filter(id => hold.outbox?.[id])
    .map(id => ({ id, hold, entry: hold.outbox[id] })))
}

function findingStatus(schedule, states) {
  const pending = findings(schedule, states)
  if (!pending.length) return ""
  const commands = pending.map(({ entry }) => `schedule confirm --occurrence ${entry.manifest.occurrence} --offer <original-offerId>`)
  return ` For findings marked landed in shepherd wakes status --json only: ${commands.join("; ")}.`
}

const callbackFor = ({ ackCommand, passConfig, paths, ackFlags }, name, id) =>
  [...ackCommand, "schedule", "ack", ...(passConfig ? ["--config", paths.config] : []), "--name", name, "--wake", id, ...ackFlags]
const UNVERIFIED_FINDING = "Desk cannot match one outstanding finding to the original landing"
function outstandingFinding({ paths, dir, occurrence }) {
  if (!lstatSync(paths.state).isFile()) throw new Error(UNVERIFIED_FINDING)
  const states = readScheduleStates(paths.state)
  const matches = readScheduleConfig(paths.config, { forPoll: true }).flatMap(schedule =>
    findings(schedule, states).filter(({ entry }) => entry.manifest.occurrence === occurrence).map(item => ({ schedule, ...item })))
  if (matches.length !== 1) throw new Error(UNVERIFIED_FINDING)
  const { schedule, hold, id, entry } = matches[0]
  const { manifest } = entry
  const { nextAt } = manifest
  const claimed = Object.values(states).some(row => row?.owedKey === id || row?.offered === id ||
    (row?.hold?.id !== hold.id && row?.hold?.pending?.[id]))
  if (claimed || hold.notice.offered === id ||
      (!hold.retired && !unverifiable(schedule.name, states)) || hold.scope !== scope(paths) || hold.authority !== authority(schedule) ||
      !fullIds(occurrence, id) || manifest.receipt !== RECEIPT || manifest.id !== id ||
      manifest.session !== schedule.session || manifest.name !== schedule.name || !exactTime(nextAt) ||
      manifest.seenAt !== nextAt || occurrence !== scheduleOccurrence(schedule, nextAt) || withheldPoll(dir, entry.runner)) {
    throw new Error(UNVERIFIED_FINDING)
  }
  return { manifest, holdId: hold.id }
}

// A settled finding leaves `pending`, so the hold remembers which offer settled it for a caller that lost the first reply.
function confirmedBefore({ paths, occurrence, offer }) {
  if (!lstatSync(paths.state).isFile()) return false
  const states = readScheduleStates(paths.state)
  return readScheduleConfig(paths.config, { forPoll: true }).some(({ name }) => companions(states, name).some((hold) => {
    const past = hold.confirmed?.[occurrence]
    return past?.offer === offer && hold.scope === scope(paths) && !Object.hasOwn(hold.pending, past.id)
  }))
}

function rememberConfirmed({ paths, occurrence, offer }, name, holdId, id) {
  try {
    updateStates(paths.state, (states) => {
      const hold = companions(states, name).find(item => item.id === holdId)
      hold.confirmed = { ...hold.confirmed, [occurrence]: { offer, id } }
      saveHold(states, name, hold)
      return { write: true, result: true }
    })
  } catch { /* The receipt already stands; without the note, such as when the hold is gone, a repeat only gets the older refusal. */ }
}

// This is a read-only authorization, never a poll offer. Only Shepherd can fence a landing
// at consumption, check the original destination without dispatch and run the pinned callback.
export async function confirmSchedule(options) {
  const { dir, occurrence, offer, confirm } = options
  try {
    if (!fullIds(occurrence, offer)) throw new Error(UNVERIFIED_FINDING)
    if (confirmedBefore(options)) return { ok: true, changed: false, occurrence, offerId: offer, status: "This finding was already confirmed. No message was sent." }
    const { manifest, holdId } = outstandingFinding(options)
    const { id, name, session } = manifest
    const done = callbackFor(options, name, id)
    let authorized = false
    const authorize = pin => {
      const current = outstandingFinding(options)
      const script = pin.done[1]
      authorized = current.holdId === holdId && JSON.stringify(current.manifest) === JSON.stringify(manifest) &&
        pin.occurrence === occurrence && pin.offerId === offer && pin.phase === "landed" &&
        pin.name === name && pin.session === session && pin.message === manifest.message &&
        JSON.stringify(pin.manifest) === JSON.stringify(manifest) && Boolean(callbackCopy(dir, script)) &&
        JSON.stringify(done.with(1, script)) === JSON.stringify(pin.done) && lstatSync(script).isFile()
      return authorized
    }
    const result = await confirm({ occurrence, offerId: offer, authorize })
    const settled = companions(readScheduleStates(options.paths.state), name).find(hold => hold.id === holdId)
    if (!authorized || result.ok !== true || result.changed !== true || result.id !== id ||
        result.occurrence !== occurrence || result.offerId !== offer || !settled || Object.hasOwn(settled.pending, id) ||
        !exactTime(settled.lastSentAt) || settled.lastSentAt < manifest.seenAt) throw new Error(UNVERIFIED_FINDING)
    rememberConfirmed(options, name, holdId, id)
    return { ok: true, changed: true, occurrence, offerId: offer, status: "Confirmed this finding only. No message was sent." }
  } catch {
    throw new Error(deskFailure({
      code: "desk_schedule_confirm_held", thing: "schedule confirm", probably: UNVERIFIED_FINDING,
      look: "check schedule status and shepherd wakes status --json",
      keepWorking: "the receipt is unconfirmed", fix: "leave it held; do not resend it or run its callback",
    }))
  }
}

function publishFollowUps({ hold, wakes, done, recovered, paths, schedule, original }) {
  const printing = []
  const { notice } = hold
  for (const [id, entry] of Object.entries(hold.outbox ?? {})) {
    const file = withheldPoll(drainsHome(), entry.runner)
    if (!file) continue
    recovered.add(file)
    delete hold.outbox[id]
    if (notice.offered === id) delete notice.offered
    else if (Object.hasOwn(hold.pending, id)) printing.push({ ...entry.manifest, done: done(id) })
  }
  // A withheld notice was never sent. Resolve the owner again at publication, including keeper edits.
  if (!hold.retired && !notice.unverified && !notice.alertedAt && !notice.offered) {
    const recipient = reserveOwner(paths, schedule, notice, original?.offeredSession)
    if (recipient) {
      const id = alertId(schedule, recipient, hold.id)
      notice.offered = id
      notice.message ??= `Schedule ${JSON.stringify(schedule.name)} has a held alert. ${lastSend(hold)} Check the delivery history and run schedule status. Do not resend the held alert.`
      printing.unshift({
        id, name: `Schedule alert: ${schedule.name}`, session: recipient, fallback: { session: recipient },
        occurrence: scheduleOccurrence(schedule, ["alert", hold.id, recipient]),
        seenAt: hold.since, message: notice.message, done: done(id),
      })
    }
  }
  printing.push(...wakes)
  if (printing.length) {
    const runner = reservePoll(drainsHome(), process.env.DESK_SCHEDULE_RUNNER)
    if (runner) for (const { done, ...manifest } of printing) {
      hold.outbox ??= {}
      hold.outbox[manifest.id] = { runner, manifest }
    }
  }
  return printing
}

// Runners on several hosts can share one claims folder (`paths.claims`). Each schedule name has one claim there: the runner
// that holds it is the only one that offers that schedule's due run, and its acknowledgement records the delivery in the claim
// before its own state, so a runner whose receipt went missing, and every other runner, reconcile against it before sending.
// Without a claims folder nothing here runs.
const CLAIMS_FILE = "schedule-claims.json"
const claimsFile = paths => paths.claims ? path.join(paths.claims, CLAIMS_FILE) : null
const claimant = paths => digest([os.hostname(), foldPath(paths.state)])
// A runner that stopped polling gives up its claim, so a live one can carry the schedule on.
const claimLease = schedule => Math.max(2 * checkInterval(schedule), 60 * MINUTE_MS)
const claimFree = (claim, schedule, now, lastSentAt) => claim.sent
  ? Boolean(lastSentAt) && claim.sent <= lastSentAt
  : !(now - Date.parse(claim.at) < claimLease(schedule))

// A prompt a failed gate sent anyway reports no finding, so its cooldown (fallbackUntil) holds back only another failed gate's
// prompt, and the next check that can look still runs on time: on 2027-01-02 a stale-cards gate that timed out at 30 s sent its
// prompt anyway, and the day's cooldown that followed kept every real check off until the next morning.
// The offer's own text says so, never this runner's latest gate: a re-check or another runner's gate can run before the receipt.
const fallbackOffer = message => isText(message) &&
  (/\n\nNote: this schedule's `when` gate failed \(.*\), so the prompt is delivered anyway\.$/su.test(message) ||
    (message.endsWith(ALERT_TAIL) && message.slice(0, -ALERT_TAIL.length).endsWith("; its output is withheld.")))

function recordLanding(state, at, fallback) {
  clearOffer(state)
  delete state.fallbackUntil
  const confirmed = exactTime(state.lastSentAt) ? Math.max(at, Date.parse(state.lastSentAt)) : at
  const cooldown = new Date(confirmed + state.everyMinutes * MINUTE_MS).toISOString()
  return {
    ...state,
    lastSentAt: new Date(confirmed).toISOString(),
    nextAt: new Date(confirmed + checkInterval(state)).toISOString(),
    ...(state.whenEveryMinutes ? (fallback ? { fallbackUntil: cooldown } : { notBefore: cooldown }) : {}),
  }
}

/**
 * Takes or refreshes this runner's claim. Refused while another runner holds it, and whenever the claim records a delivery
 * this runner hasn't counted, its own included: an acknowledgement can land while a poll is still working from older state.
 */
function takeClaim(paths, schedule, { wake, slot, at, now, lastSentAt, blocked }) {
  const me = claimant(paths)
  return updateStates(claimsFile(paths), (claims, invalid) => {
    const claim = claims[schedule.name]
    const free = !claim || (claim.sent ? claim.wake !== wake && claimFree(claim, schedule, now, lastSentAt) : claim.by === me || claimFree(claim, schedule, now, lastSentAt))
    if (invalid || !free) return { result: { ok: false, claim } }
    claims[schedule.name] = { by: me, wake, slot, at, ...(blocked ? { blocked } : {}) }
    return { write: true, result: { ok: true } }
  }, { create: true })
}

function settleClaim(paths, name, wake, sent, fallback) {
  const me = claimant(paths)
  updateStates(claimsFile(paths), claims => {
    const claim = claims[name]
    if (claim?.by !== me || claim.wake !== wake) return { result: false }
    claim.sent = sent
    // Other runners take the cooldown from the claim: only the sender knows what its prompt said.
    if (fallback) claim.fallback = true
    delete claim.blocked
    return { write: true, result: true }
  }, { create: true })
}

/**
 * What the shared claim says about a schedule before this runner acts: its own delivery whose receipt went missing here,
 * another runner's delivery, or another runner still working on the run. Returns the state to keep and whether to stand down.
 */
function reconcileClaim(paths, schedule, state, claim, now) {
  const me = claimant(paths)
  delete state.claimedElsewhere
  if (!claim) return { state }
  if (claim.sent) {
    const mine = claim.by === me && claim.wake === state.owedKey
    const newer = !state.lastSentAt || claim.sent > state.lastSentAt
    return { state: mine || newer ? recordLanding(state, Date.parse(claim.sent), claim.fallback === true) : state }
  }
  if (claim.by === me || claimFree(claim, schedule, now, state.lastSentAt)) return { state }
  // Another runner owns this run. An offer of ours from before its claim can no longer confirm delivery.
  if (state.offer) state.offer.withdrawn = true
  state.claimedElsewhere = { since: claim.at, ...(claim.blocked ? { blocked: claim.blocked } : {}) }
  return { state, standDown: true }
}

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu

/** What the destination session's own history says about one offered message. Reads only; never sends or acknowledges. */
function historyReceipt({ session, message, since }) {
  if (!SESSION_ID.test(session)) return { state: "unavailable" }
  return messageReceipt(path.join(sessionStateDir(process.env), session, "events.jsonl"), { since, message })
}

function claimedLine(name, { since, blocked }) {
  if (!blocked) return `claimed by another runner since ${since}`
  return `Schedule ${JSON.stringify(name)} is blocked on another runner. Session ${blocked.session}: ${blocked.reason}. No owner was told. ${blocked.fix} Set alertSession on the schedule to a reachable owner.`
}

/**
 * Print the schedules that are due. A new schedule is first due one interval after it is first seen. A due schedule is offered
 * once per poll with the same id until a delivery lands, so a runner that holds it (the session still has the last prompt
 * queued) leaves exactly one prompt waiting, never a pile. Each wake names its own text as `replaces`, so a runner takes an
 * older copy still queued in the session back before it sends the new one.
 */
export async function pollSchedules({ paths, now, ackCommand, ackFlags = [], passConfig, gate = runWhenGate, receipt = historyReceipt, clock = Date.now }) {
  // Keep the due-slot clock fixed. Gates run in sequence, so their results can be minutes apart.
  const started = clock()
  let latest = started
  const observationTime = () => {
    const reading = clock()
    if (!Number.isFinite(reading) || reading < latest) return null
    latest = reading
    return now + (reading - started)
  }
  const { schedules, stored } = withSchedules(paths, undefined, (states, schedules) => ({ result: { stored: states, schedules } }))
  const nowIso = new Date(now).toISOString()
  const polled = Object.create(null)
  const holds = new Map()
  const wakes = new Map()
  const callback = callbackFor.bind(null, { ackCommand, passConfig, paths, ackFlags })
  const sharing = Boolean(claimsFile(paths))
  const claimed = sharing ? readStates(claimsFile(paths), null) : null
  if (sharing && !claimed) throw problem("desk_schedules_claims_invalid", "schedule claims", `${claimsFile(paths)} is not a JSON object`, "check the folder given as the claims location", "restore the claims file from the runner that wrote it last, then poll again")
  for (const schedule of schedules) {
    const done = id => callback(schedule.name, id)
    const previous = currentState(schedule, stored)
    if (previous.lastError === HELD) {
      const result = await pollHeld({ schedule, stored, paths, now, nowIso, gate, observationTime })
      if (result) holds.set(schedule.name, result)
      continue
    }
    const reseed = !previous.nextAt || previous.everyMinutes !== schedule.everyMinutes || previous.whenEveryMinutes !== schedule.whenEveryMinutes
    const { lastSentAt, lastGate, lastRetirement } = previous
    polled[schedule.name] = reseed && !previous.targetGone
      ? { lastSentAt, lastGate, lastRetirement, everyMinutes: schedule.everyMinutes, whenEveryMinutes: schedule.whenEveryMinutes, nextAt: new Date(now + checkInterval(schedule)).toISOString() }
      : previous
    if (!schedule.when) {
      delete polled[schedule.name].lastGate
      delete polled[schedule.name].notBefore
      delete polled[schedule.name].fallbackUntil
    }
    if (!sharing) delete polled[schedule.name].claimedElsewhere
    let state = polled[schedule.name]
    if (state.targetGone) {
      // A withdrawn prompt can still have a blocked destination. The owner alert has its own reservation.
      const waiting = state.targetGone.alertedAt || state.offered
      const gone = waiting ? state.targetGone : (state.targetGone = { ...state.targetGone })
      const recipient = waiting ? null : reserveOwner(paths, schedule, gone, gone.session)
      if (recipient) {
        gone.message ??= alertMessage(schedule.name, state, now)
        const id = alertId(schedule, recipient, state.owedKey)
        state.offered = id
        wakes.set(schedule.name, {
          id, name: `Schedule alert: ${schedule.name}`, session: recipient,
          occurrence: scheduleOccurrence(schedule, ["alert", state.owedKey, recipient]),
          // Pin the recipient even when the runner has a broad fallback. Shepherd refuses a second send to the same id.
          fallback: { session: recipient }, seenAt: state.owedAt, message: gone.message, done: done(id),
        })
      }
      // Keep the run claimed while its destination is blocked, and tell the other runners when nobody else was told.
      if (sharing && state.owedKey) {
        const blocked = gone.needsOwner ? { session: gone.session, reason: gone.reason, fix: gone.fix } : undefined
        takeClaim(paths, schedule, { wake: state.owedKey, slot: state.nextAt, at: nowIso, now, lastSentAt: state.lastSentAt, blocked })
      }
      continue
    }
    if (sharing) {
      const reconciled = reconcileClaim(paths, schedule, state, claimed[schedule.name], now)
      state = polled[schedule.name] = reconciled.state
      if (reconciled.standDown) continue
    }
    if (Math.max(Date.parse(state.nextAt), state.notBefore ? Date.parse(state.notBefore) : 0) > now) continue
    const before = sharing ? structuredClone(state) : null
    const follow = readHold(stored, schedule.name, true)
    // A gated offer is retried as it was for a bounded time, then its gate is checked again instead of replaying an old report.
    // Shared runners stop after one check, since a second sender may act on it; one runner waits long enough for a send to end.
    const age = now - Date.parse(state.owedAt)
    const resendFor = sharing ? checkInterval(schedule) : Math.max(checkInterval(schedule), SETTLE_MS)
    const stale = schedule.when && state.offer && !(age < resendFor)
    const retry = state.offer && !state.offer.withdrawn && !stale
    // Retries share a wake id. A refusal can only settle the latest attempt.
    let unanswered = state.offered && (state.receipt || !state.lastError || deliveryUnconfirmed(state))
    if (unanswered && state.lastError?.startsWith(NOT_DELIVERED)) state.lastError = MISSING_RECEIPT
    if (stale && unanswered && !state.offer.withdrawn) {
      // The destination's own history settles an offer nobody confirmed: it arrived, or, once no send of it can still be
      // under way, it never did and is released. Anything less certain stays unconfirmed, and the old offer is never sent again.
      const seen = await receipt({ session: state.offeredSession, message: state.offeredMessage, since: state.owedAt })
      if (seen?.state === "received" && exactTime(seen.at)) {
        const wake = state.owedKey
        state = polled[schedule.name] = recordLanding(state, Date.parse(seen.at))
        if (sharing) settleClaim(paths, schedule.name, wake, state.lastSentAt)
        continue
      }
      if (seen?.state === "not_observed" && !(age < resendFor + SETTLE_MS)) {
        clearOffer(state)
        unanswered = false
      }
    }
    let message = schedule.prompt
    if (retry && schedule.when) {
      message = state.offeredMessage
    } else if (schedule.when) {
      const run = await gate(schedule.when, schedule.whenTimeoutSeconds ?? GATE_DEFAULT_TIMEOUT_S)
      const judged = judgeGate(run, observationTime())
      state.lastGate = judged.record
      if (!(now < Date.parse(state.fallbackUntil))) delete state.fallbackUntil
      else if (judged.fallback) judged.send = false
      if (judged.send && follow) {
        const fresh = newFindings(schedule, run, judged, follow.seen)
        judged.send = fresh.keys.length > 0
        judged.addition = fresh.addition
      }
      if (!judged.send) {
        const recheck = new Date(now + (judged.record.result === GATE_BLIND ? lookAgain(schedule) : checkInterval(schedule))).toISOString()
        if (unanswered) {
          // The gate didn't settle the withdrawn offer. Keep its due slot and uncertainty.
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
    } else if (schedule.alertOnly) {
      message = alertOnlyMessage(schedule, state.nextAt, "It is due.")
    }
    if (!retry) {
      clearOffer(state)
      state.owedKey = randomUUID()
      state.owedAt = nowIso
      state.offeredSession = schedule.session
      if (schedule.when) state.offeredMessage = message
      state.offer = { scope: scope(paths), authority: authority(schedule) }
    }
    const id = state.owedKey
    if (sharing) {
      const taken = takeClaim(paths, schedule, { wake: id, slot: state.nextAt, at: nowIso, now, lastSentAt: state.lastSentAt })
      if (!taken.ok) {
        polled[schedule.name] = reconcileClaim(paths, schedule, before, taken.claim, now).state
        continue
      }
    }
    state.receipt = retry && unanswered ? "missing" : "pending"
    state.offered = id
    wakes.set(schedule.name, {
      id,
      receipt: RECEIPT,
      name: schedule.name,
      session: schedule.session,
      nextAt: state.nextAt,
      occurrence: scheduleOccurrence(schedule, state.nextAt),
      seenAt: state.owedAt,
      message,
      replaces: schedule.alertOnly ? (follow ? alertOnlyHead(schedule, state.nextAt) : alertOnlyStem(schedule.name)) : schedule.prompt,
      ...(schedule.alertOnly ? { alertOnly: true } : {}),
      done: done(id),
    })
  }
  const { states, visible, accepted, recovered } = withSchedules(paths, undefined, (states, latest, byName) => {
    const accepted = []
    const recovered = new Set()
    for (const schedule of schedules) {
      const { name } = schedule
      // Compare the names we polled, including any a concurrent writer has since deleted.
      if (JSON.stringify(states[name]) !== JSON.stringify(stored[name]) || JSON.stringify(byName.get(name)) !== JSON.stringify(schedule)) continue
      const done = callback.bind(null, name)
      const publish = (hold, wakes) => {
        accepted.push(...publishFollowUps({ hold, wakes, done, recovered, paths, schedule, original: states[name] }))
        saveHold(states, name, hold)
      }
      const retired = readHold(states, name, true)
      if (retired) publish(retired, [])
      if (unverifiable(name, states)) {
        const result = holds.get(name)
        if (!result) continue
        const hold = structuredClone(result.hold)
        if (JSON.stringify(states[holdKey(name)]) !== JSON.stringify(stored[holdKey(name)]) &&
            !mergeOwnerReceipt(hold, stored, states, name)) continue
        publish(hold, reserveFinding({ schedule, hold, retired, result, now, done }))
        continue
      }
      if (!polled[name]) continue
      states[name] = polled[name]
      if (states[name].offer) states[name].offer.evidence = evidence(name, states[name])
      if (wakes.has(name)) accepted.push(wakes.get(name))
    }
    return { write: true, result: { states, visible: latest, accepted, recovered } }
  })
  if (recovered.size) {
    for (const row of Object.values(states)) {
      for (const entry of Object.values(row?.hold?.outbox ?? {})) recovered.delete(withheldPoll(drainsHome(), entry.runner))
    }
    for (const file of recovered) rmSync(file, { force: true })
  }
  const errors = []
  for (const schedule of visible) {
    const { name } = schedule
    const state = currentState(schedule, states)
    if (state.lastError) errors.push({ name, error: state.targetGone && state.lastError !== HELD ? alertMessage(name, state, now) : state.lastError })
    else if (state.claimedElsewhere?.blocked) errors.push({ name, error: claimedLine(name, state.claimedElsewhere) })
  }
  return { at: nowIso, wakes: accepted, errors, status: scheduleStatusLines(visible, states, observationTime() ?? now) }
}

function ackHeld(states, schedule, hold, wake, error, now) {
  const { name, source } = schedule
  if (!hold || Object.values(states).some(row => row?.owedKey === wake || row?.offered === wake)) return { result: ignored(HELD) }
  const { notice, pending } = hold
  const owner = notice.offered === wake
  if (!owner && !Object.hasOwn(pending, wake)) return { result: ignored(HELD) }
  delete hold.outbox?.[wake]
  const uncertain = error && !refusedBeforeDelivery(error, owner ? notice.recipient : schedule.session)
  let result
  if (owner && error && (uncertain || (notice.uncertain && error !== "not delivered"))) {
    notice.uncertain = true
    result = { ok: true, changed: true, reason: alertStatus(notice, wake) }
  } else if (owner) {
    delete notice.uncertain
    recordOwner(notice, error, now)
    delete notice.offered
    result = { ok: true, changed: true, reason: alertStatus(notice, false, source) }
  } else if (uncertain) {
    hold.uncertain ??= {}
    hold.uncertain[wake] = true
    result = { ok: true, changed: true, reason: "Delivery unconfirmed. Check the recipient before retrying." }
  } else {
    if (error && (!pending[wake] || (hold.uncertain?.[wake] && error !== "not delivered"))) return { result: ignored("Delivery still unconfirmed. Check the recipient before retrying.") }
    if (error) {
      releaseFinding(hold, wake)
    } else {
      const at = new Date(now).toISOString()
      if (!hold.lastSentAt || at > hold.lastSentAt) hold.lastSentAt = at
      if (hold.retired && !unverifiable(name, states)) recordFollowUp(states[name], hold.lastSentAt, schedule)
    }
    delete hold.uncertain?.[wake]
    delete pending[wake]
    result = error
      ? { ok: true, changed: true, reason: "Delivery failed. The next check can offer this finding again." }
      : { ok: true, changed: true, id: wake, reason: hold.retired ? "Recorded delivery of this finding only." : "Recorded delivery of this finding only. The original alert remains held." }
  }
  saveHold(states, name, hold)
  return { write: true, result }
}

/** Record how a wake went. A delivery that landed moves the next run one interval on from now; a failed one keeps the schedule due. A wake that is not the one offered last is left alone. */
export function ackSchedule({ paths, name, wake, error, now }) {
  return withSchedules(paths, name, (states, schedules, byName) => {
    const schedule = byName.get(name)
    const state = states[name]
    if (!schedule || !Object.hasOwn(states, name) || !isText(wake) || (error !== undefined && !isText(error))) return { result: ignored() }
    const retired = readHold(states, name, true)
    if (retired && (retired.notice.offered === wake || Object.hasOwn(retired.pending, wake))) {
      return ackHeld(states, schedule, retired, wake, error, now)
    }
    if (unverifiable(name, states)) return ackHeld(states, schedule, readHold(states, name), wake, error, now)
    const owner = state.targetGone?.session === schedule.session && wake.startsWith("alert-")
    if (!owner && (state.offer?.withdrawn || state.owedKey !== wake)) return { result: ignored() }
    const fallback = fallbackOffer(state.offeredMessage)
    const result = applyReceipt(states, { name, wake, error, now, source: schedule.source })
    if (state.offer && result.changed) state.offer.evidence = evidence(name, state)
    // The shared record comes first: if this runner's own write is lost, the claim still says the run landed.
    if (claimsFile(paths) && !owner && !error && result.changed) settleClaim(paths, name, wake, states[name].lastSentAt, fallback)
    if (!owner && !error && result.changed) result.id = wake
    return { write: result.changed, result }
  })
}

function applyReceipt(states, { name, wake, error, now, source }) {
  const state = states[name]
  // After an archive refusal, `offered` belongs to the owner alert, not the original prompt.
  const lateSuccess = state?.targetGone && !error && state.owedKey === wake && deliveryUnconfirmed(state)
  if (state.offered !== wake && !lateSuccess) return ignored()
  if (state.targetGone && !lateSuccess) {
    if (error && alertDeliveryUnknown(error)) return ignored(alertStatus(state.targetGone, state.offered))
    recordOwner(state.targetGone, error, now)
    delete state.offered
    refreshFix(state, name, source)
    return { ok: true, changed: true, reason: alertStatus(state.targetGone, false, source) }
  }
  if (error) {
    const unresolved = deliveryUnconfirmed(state)
    delete state.receipt
    state.lastError = deliveryReport(NOT_DELIVERED + error)
    recordGone(state, state.offeredSession)
    if (unresolved && !state.lastError.startsWith(UNCONFIRMED)) state.lastError = `${UNCONFIRMED}an earlier attempt may have landed; latest attempt: ${error}`
    if (state.targetGone) refreshFix(state, name, source)
    else if (state.lastError.startsWith(UNCONFIRMED)) return { ok: true, changed: true, reason: "delivery unconfirmed; the schedule stays due" }
  } else {
    states[name] = recordLanding(state, now, fallbackOffer(state.offeredMessage))
  }
  if (state.targetGone) return { ok: true, changed: true, reason: alertMessage(name, state, now) }
  return { ok: true, changed: true, reason: error ? "recorded the failed delivery; the schedule stays due" : "recorded the delivery and moved the next run one interval on" }
}

// The state files the drains, schedules, stalled, keepers, relays and hooks polls keep: one JSON object, one entry per id.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { updateFileSync } from "../util/update-file.js"
import { assertNotRealStateUnderTest } from "./test-state-guard.js"

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value)
const textOf = (states) => `${JSON.stringify(states, null, 2)}\n`
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

/** Where the drain config and state live: Desk's state folder (`$XDG_STATE_HOME`, else `~/.local/state`). */
export function drainsHome({ env = process.env, homeDir = os.homedir() } = {}) {
  const configured = typeof env.XDG_STATE_HOME === "string" ? env.XDG_STATE_HOME.trim() : ""
  const stateHome = path.isAbsolute(configured) ? configured : path.join(homeDir, ".local", "state")
  return path.join(stateHome, "ouroboros-skills", "desk", "drains")
}

function parse(text, invalid) {
  try {
    const parsed = JSON.parse(text)
    return isObject(parsed) ? parsed : invalid
  } catch {
    return invalid
  }
}

/** A missing file starts empty. Receipt consumers can distinguish unreadable state from a new observer. */
export function readStates(file, invalid = {}) {
  try {
    return parse(readFileSync(file, "utf8"), invalid)
  } catch (error) {
    return error.code === "ENOENT" ? {} : invalid
  }
}

/** Replaces the file whole, for a change that reads and writes without waiting on anything in between. */
export function writeStates(file, states) {
  assertNotRealStateUnderTest(path.dirname(file))
  mkdirSync(path.dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.tmp`
  writeFileSync(temporary, textOf(states))
  renameSync(temporary, file)
}

/** Recompute against the latest state on every write conflict. A write can withdraw an offer without accepting a receipt. */
export function updateStates(file, apply, { create = false } = {}) {
  assertNotRealStateUnderTest(path.dirname(file))
  if (create) mkdirSync(path.dirname(file), { recursive: true })
  let result
  updateFileSync(file, text => {
    const parsed = text === null ? {} : parse(text, null)
    const states = parsed ?? {}
    const change = apply(states, parsed === null)
    result = change.result
    return change.write ? textOf(states) : null
  }, { newestWins: true })
  return result
}

export function recordReceipt(file, apply) {
  return updateStates(file, states => {
    const receipt = apply(states)
    return { write: receipt.changed, result: receipt }
  })
}

/**
 * Saves what a poll that waited on something made of `before`. An entry an ack or another poll wrote meanwhile keeps what they wrote, and
 * the next poll looks at it again. Returns the entries as saved and the ids of those. `key` names the field the file keeps its entries under.
 * A partial poll can only update entries it saw; only a full poll can forget removed entries.
 */
export function savePolled(file, before, after, key, { partial = false, keepRemovals = false } = {}) {
  assertNotRealStateUnderTest(path.dirname(file))
  mkdirSync(path.dirname(file), { recursive: true })
  let saved
  updateFileSync(file, (text) => {
    const parsed = text === null ? {} : parse(text, null)
    if (!parsed && [...Object.values(after), ...Object.values(before)].some(state => state?.pickupPin)) {
      saved = { states: before, moved: new Set(Object.keys(after)) }
      return null
    }
    const now = (key ? parsed?.[key] : parsed) ?? {}
    const moved = Object.keys(now).filter((id) => !same(now[id], before[id]))
    saved = { states: { ...(partial ? now : {}), ...after, ...Object.fromEntries(moved.map((id) => [id, now[id]])) }, moved: new Set(moved) }
    // A checkpoint must not recreate a drain another poll removed. A removed shared observer always fences a release.
    for (const id of Object.keys(before)) if ((keepRemovals || before[id]?.pickupPin) && !Object.hasOwn(now, id)) {
      delete saved.states[id]
      saved.moved.add(id)
    }
    return textOf(key ? { [key]: saved.states } : saved.states)
  }, { newestWins: true })
  return saved
}

/** Whether another process has written this entry since `before` was read. */
export const movedSince = (file, before, id) => !same(readStates(file)[id], before[id])

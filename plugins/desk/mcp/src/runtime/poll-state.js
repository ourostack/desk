// The state files the drains, schedules, stalled, keepers, relays and hooks polls keep: one JSON object, one entry per id.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { updateFileSync } from "../util/update-file.js"
import { assertNotRealStateUnderTest } from "./test-state-guard.js"

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value)
const textOf = (states) => `${JSON.stringify(states, null, 2)}\n`
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

function parse(text) {
  try {
    const parsed = JSON.parse(text)
    return isObject(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/** The file's entries; none when it is missing or is not a JSON object. */
export function readStates(file) {
  try {
    return parse(readFileSync(file, "utf8"))
  } catch {
    return {}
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

/**
 * Saves what a poll that waited on something made of `before`. An entry an ack or another poll wrote meanwhile keeps what they wrote, and
 * the next poll looks at it again. Returns the entries as saved and the ids of those. `key` names the field the file keeps its entries under.
 */
export function savePolled(file, before, after, key) {
  assertNotRealStateUnderTest(path.dirname(file))
  mkdirSync(path.dirname(file), { recursive: true })
  let saved
  updateFileSync(file, (text) => {
    const now = key ? parse(text)[key] ?? {} : parse(text)
    const moved = Object.keys(now).filter((id) => !same(now[id], before[id]))
    saved = { states: { ...after, ...Object.fromEntries(moved.map((id) => [id, now[id]])) }, moved: new Set(moved) }
    return textOf(key ? { [key]: saved.states } : saved.states)
  }, { newestWins: true })
  return saved
}

/** Whether another process has written this entry since `before` was read. */
export const movedSince = (file, before, id) => !same(readStates(file)[id], before[id])

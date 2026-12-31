// The record of a commit Desk could not finish: what the call meant to commit (the HEAD and branch it read, the captured
// entries, the paths and the message), kept in Desk's own state folder under `pending-captures/<id>.json`. Only Desk writes it.
// A route names the record by its id, so a card's change is finished only from a record Desk wrote, never from bytes or entries
// a caller supplies on the command line (the card guard lets such a finish through, so this is what keeps it to Desk's own changes).
// The background worker finishes the change by itself (`runtime/waiting-saves.js`) and marks the record settled, so a route that names it
// still reads back `committed`. The route's own finish removes it. A record older than a week is pruned when the next one is written.

import { randomUUID } from "node:crypto"
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { renameWithRetry } from "./rename-retry.js"
import { assertNotRealStateUnderTest } from "../runtime/test-state-guard.js"
import { processIsAlive } from "../readiness/leftovers.js"

export const CAPTURE_DIR = "pending-captures"
const KEEP_MS = 7 * 24 * 60 * 60 * 1000
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u

const dirOf = (stateDir) => path.join(stateDir, CAPTURE_DIR)
const fileOf = (stateDir, id) => path.join(dirOf(stateDir), `${id}.json`)

function pruneOld(dir, now) {
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json")) continue
    const file = path.join(dir, name)
    try {
      if (now - statSync(file).mtimeMs > KEEP_MS) rmSync(file, { force: true })
    } catch {
      // Another process removed it first.
    }
  }
}

/** Writes the record of a captured change and returns its id; `id` replaces the record this call already wrote. `capture.wrote` lists the entries an archive itself changed, and `capture.found` those a retry found committed in the moved folder. Throws when the state folder cannot be written. */
export function writeCaptureRecord({ stateDir, root, paths, message, capture, deskRoot = root, id = null, writerPid, phase, prepared = false, prior, now = Date.now() }) {
  assertNotRealStateUnderTest(stateDir)
  mkdirSync(dirOf(stateDir), { recursive: true, mode: 0o700 })
  if (id === null) pruneOld(dirOf(stateDir), now)
  id ??= randomUUID()
  const record = { schema_version: 1, id, root, desk_root: deskRoot, paths, message, before: capture.before, branch: capture.branch, expected: capture.expected, wrote: capture.wrote, found: capture.found, ...(writerPid === undefined ? {} : { writer_pid: writerPid }), ...(phase === undefined ? {} : { phase }), ...(prepared ? { prepared, prior } : {}), created: new Date(now).toISOString() }
  replaceRecord(stateDir, record)
  return id
}

function replaceRecord(stateDir, record) {
  const file = fileOf(stateDir, record.id)
  const temporary = `${file}.${process.pid}.tmp`
  writeFileSync(temporary, `${JSON.stringify(record)}\n`, { mode: 0o600, flag: "wx" })
  renameWithRetry(temporary, file)
}

/** The records of changes to the desk at `deskRoot` that still wait for their commit, oldest first. A record with `wrote` is left out: only `task_archive` finishes that move. */
export function waitingCaptures({ stateDir, deskRoot, includeActive = false }) {
  let names
  try {
    names = readdirSync(dirOf(stateDir))
  } catch {
    return []
  }
  return names.filter((name) => name.endsWith(".json"))
    .map((name) => readCaptureRecord({ stateDir, id: name.slice(0, -".json".length) }).record)
    .filter((record) => record !== undefined && record.wrote === undefined && record.settled === undefined && (includeActive || record.phase !== "active" || !Number.isInteger(record.writer_pid) || !processIsAlive(record.writer_pid)) && (record.desk_root ?? record.root) === deskRoot)
    .sort((a, b) => Date.parse(a.created) - Date.parse(b.created))
}

/** Marks a record as needing no commit any more. It stays readable, because an agent may still be following a route that names it. */
export function settleCapture({ stateDir, record, now = Date.now() }) {
  replaceRecord(stateDir, { ...record, settled: new Date(now).toISOString() })
}

/** Updates a capture's writer phase without changing its recorded commit. */
export function updateCapturePhase({ stateDir, id, phase }) {
  const { record } = readCaptureRecord({ stateDir, id })
  if (record === undefined) return false
  replaceRecord(stateDir, { ...record, phase })
  return true
}

/** Keeps what a person has been told about this record, so it is said once. */
export function noteTold({ stateDir, record, told }) {
  replaceRecord(stateDir, { ...record, told })
}

const isText = (value) => typeof value === "string" && value.length > 0
const isRecord = (record) => record !== null && typeof record === "object" && record.schema_version === 1 && ID.test(record.id ?? "") &&
  isText(record.root) && Array.isArray(record.paths) && record.paths.length > 0 && record.paths.every(isText) &&
  typeof record.message === "string" && typeof record.before === "string" && isText(record.branch) &&
  Array.isArray(record.expected) && record.expected.every(isText) &&
  (record.writer_pid === undefined || Number.isInteger(record.writer_pid) && record.writer_pid > 0) &&
  (record.phase === undefined || record.phase === "active" || record.phase === "waiting") &&
  (record.prepared === undefined || record.prepared === true && Array.isArray(record.prior) && record.prior.length === 1 && (record.prior[0] === "" || isText(record.prior[0]))) &&
  (record.wrote === undefined || (Array.isArray(record.wrote) && record.wrote.every(isText) && isText(record.created))) &&
  (record.found === undefined || (Array.isArray(record.found) && record.found.every(isText)))

/** The record for `id`: `{ record }`, or `{ error }` saying why Desk cannot use it. */
export function readCaptureRecord({ stateDir, id }) {
  if (typeof id !== "string" || !ID.test(id)) return { code: "capture_id_not_issued", error: "Pass a capture id Desk issued: the capture id is not one Desk issues" }
  let text
  try {
    text = readFileSync(fileOf(stateDir, id), "utf8")
  } catch {
    return { code: "capture_record_missing", error: "Pass the id of a change Desk still holds: Desk has no record of this change: it was never written here, or it was removed once the commit landed" }
  }
  let record
  try {
    record = JSON.parse(text)
  } catch {
    return { code: "capture_record_unreadable", error: "Check that Desk's record of this change can be read: Desk's record of this change is unreadable" }
  }
  return isRecord(record) && record.id === id ? { record } : { code: "capture_record_malformed", error: "Remove the malformed record of this change, then run it again: Desk's record of this change is malformed" }
}

/** Every record of what archiving `source` to `destination` in the checkout `root` wrote, newest first. */
export function archiveCaptureRecords({ stateDir, root, source, destination }) {
  let names
  try {
    names = readdirSync(dirOf(stateDir))
  } catch {
    return []
  }
  return names.filter((name) => name.endsWith(".json")).map((name) => readCaptureRecord({ stateDir, id: name.slice(0, -5) }).record)
    .filter((record) => record?.wrote && record.root === root && record.paths[0] === source && record.paths[1] === destination)
    .sort((a, b) => b.created.localeCompare(a.created))
}

/** The newest of those records that `usable` accepts; else null. */
export function archiveCaptureRecord({ usable, ...move }) {
  return archiveCaptureRecords(move).find(usable) ?? null
}

/** What the archives recorded in the checkout `root` wrote to `file`: `[{ was, before, sha }]`, `was` its path in the commit `before`, which differs only for a file in the folder that moved. */
export function archiveWrites({ stateDir, root, file }) {
  let names
  try {
    names = readdirSync(dirOf(stateDir))
  } catch {
    return []
  }
  return names.filter((name) => name.endsWith(".json")).map((name) => readCaptureRecord({ stateDir, id: name.slice(0, -5) }).record)
    .filter((record) => record?.wrote && record.root === root)
    .flatMap((record) => record.wrote.filter((line) => line.slice(line.indexOf("\t") + 1) === file)
      .map((line) => ({ was: file.startsWith(`${record.paths[1]}/`) ? `${record.paths[0]}${file.slice(record.paths[1].length)}` : file, before: record.before, sha: line.split(/[ \t]/u)[1] })))
}

/** Removes the record for `id`, a valid id Desk issued; a missing record is already removed. */
export function removeCaptureRecord({ stateDir, id }) {
  rmSync(fileOf(stateDir, id), { force: true })
}

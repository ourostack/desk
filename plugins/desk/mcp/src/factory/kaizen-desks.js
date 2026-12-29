// Which public kaizen issues the other desks on this machine still use. Two desks with the same friction class and title get one issue
// (`fingerprintOf` in `kaizen-file.js` knows the machine, not the desk), so before the verify step closes an issue it asks here.
//
// A desk is known from a session's marker or derivation receipt, the machine's desk registry, the person's own settings, or `status.json`
// `kaizen_desks`: `{ <folder that holds the cards' _meta>: [issue URL, ...] }`, written when a card is filed and by each verify run.
// It stays on this machine.
//
// Not knowing is never "free". A desk that can't be read, or doesn't answer in time, makes every issue `unknown`. A desk whose folder is gone
// makes only its recorded issues `unknown`; with none recorded it is a deleted desk, unless its drive isn't attached.

import { promises as fs } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"

import { MAX_CARD_FILES, readCards } from "../desk/improvement-cards.js"
import { machineRegistries, registeredFolders } from "../desk/machine-desks.js"
import { listMarkers, updateStatus } from "./outbox.js"
import { ownDesk } from "./route-desk.js"

const READ_TIMEOUT_MS = 30_000
const REMOVABLE = /^\/(?:Volumes|mnt|media|run\/media)\//u

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value)

/** The issues that cards which aren't closed point at. */
export const unfinishedIssues = (cards) => new Set(cards.filter((card) => card.kaizen_url !== null && !card.state.startsWith("closed_")).map((card) => card.kaizen_url))

/** Whether a `readCards` answer may lack a card. A `foreign` file, such as a `.DS_Store` or a save's temporary folder, isn't one. */
export const cardsMissing = (read) => read.unreadable === true || read.truncated === true || Object.keys(read.skipped).some((kind) => kind !== "foreign")

/** Records in `status.json` the issues this desk's unfinished cards use, for when its folder can't be found. Never throws. */
export async function recordDeskIssues(env, { deskRoot, personPrefix, status, urls }) {
  const scope = path.join(deskRoot, personPrefix)
  const next = [...urls].sort()
  const known = isObject(status?.kaizen_desks) ? status.kaizen_desks[scope] : undefined
  if (JSON.stringify(known ?? []) === JSON.stringify(next)) return
  try {
    await updateStatus(env, (current) => ({ ...current, kaizen_desks: { ...current.kaizen_desks, [scope]: next } }))
  } catch {
    // The desk is still found the other ways, and the next run writes it again.
  }
}

const works = (attempt) => attempt.then(() => true, () => false)

// The folder's real path; null when it is gone.
async function located(folder) {
  try {
    return await fs.realpath(folder)
  } catch (error) {
    if (error.code !== "ENOENT") throw error
  }
  const link = await works(fs.lstat(folder))
  const drive = await works(fs.stat(path.parse(folder).root))
  if (link || !drive || REMOVABLE.test(folder)) throw new Error("desk_away")
  return null
}

// The folders of one desk that hold cards: its root, and each person's folder on a crew desk.
async function scopesOf(root) {
  let people = []
  try {
    people = await fs.readdir(path.join(root, "desks"))
  } catch (error) {
    if (error.code !== "ENOENT") throw error
  }
  return [root, ...people.filter((name) => !name.startsWith(".")).map((name) => path.join(root, "desks", name))]
}

// A folder on a network drive that went away never answers.
function inTime(work, ms) {
  let timer
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("desk_silent")), ms) })
  return Promise.race([work, late]).finally(() => clearTimeout(timer))
}

// The desks to look at, and whether a list of them couldn't be read.
async function knownDesks(env, { deskRoot, status, homeDir }) {
  const own = ownDesk(env, { homeDir })
  const roots = [deskRoot, own]
  let unknown = status === null
  if (isObject(status?.derivations)) roots.push(...Object.values(status.derivations).map((receipt) => receipt?.desk_root))
  try {
    roots.push(...(await listMarkers(env)).map((marker) => marker.desk_root))
  } catch {
    unknown = true
  }
  const declared = machineRegistries({ homeDir, env })
  const files = new Set([...declared, ...[deskRoot, own].filter(Boolean).flatMap((root) => machineRegistries({ homeDir, env, root }))])
  for (const file of files) {
    try {
      await inTime(fs.readFile(file), READ_TIMEOUT_MS)
      roots.push(...registeredFolders([file], { homeDir }))
    } catch (error) {
      // A desk need not have a registry, but one the machine names should be there.
      if (error.code !== "ENOENT" || declared.includes(file)) unknown = true
    }
  }
  return { roots: [...new Set(roots.filter((root) => typeof root === "string" && path.isAbsolute(root)))], unknown }
}

/** `issuesElsewhere(env, { deskRoot, personPrefix, status }) -> (url) => "used" | "unknown" | "free"`: whether a card outside this one card folder that isn't closed uses the issue. `status` is `status.json`, or null when it couldn't be read. Never throws. */
export async function issuesElsewhere(env, { deskRoot, personPrefix, status, homeDir = env.HOME || os.homedir(), timeoutMs = READ_TIMEOUT_MS }) {
  const used = new Set()
  const lost = new Set()
  const found = await knownDesks(env, { deskRoot, status, homeDir })
  let { unknown } = found
  const seen = new Set()
  const readScope = async (scope) => {
    const real = await located(scope)
    if (real === null || seen.has(real)) return real
    seen.add(real)
    if (!(await fs.stat(real)).isDirectory()) return real
    const read = await readCards({ deskRoot: real, personPrefix: "", limit: MAX_CARD_FILES })
    if (cardsMissing(read)) unknown = true
    for (const url of unfinishedIssues(read.cards)) used.add(url)
    return real
  }
  const tryRead = async (work) => {
    try {
      await inTime(work(), timeoutMs)
    } catch {
      unknown = true
    }
  }
  await tryRead(async () => seen.add(await located(path.join(deskRoot, personPrefix))))
  for (const root of found.roots) {
    await tryRead(async () => {
      const real = await located(root)
      if (real !== null) for (const scope of await scopesOf(real)) await readScope(scope)
    })
  }
  for (const [scope, urls] of Object.entries(isObject(status?.kaizen_desks) ? status.kaizen_desks : {})) {
    if (!path.isAbsolute(scope) || !Array.isArray(urls)) continue
    await tryRead(async () => {
      if ((await readScope(scope)) === null) for (const url of urls) lost.add(url)
    })
  }
  return (url) => (used.has(url) ? "used" : unknown || lost.has(url) ? "unknown" : "free")
}

// Origins belong to records, not to the session that last edited their Markdown.
// Only the host supplies lineage. Neither a tool argument nor the desk is a source.
import { createHash, createHmac, randomUUID } from "node:crypto"
import { lstatSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { placeState } from "../factory/outbox.js"
import { isHosted } from "../runtime/hosted.js"

const HOSTS = ["COPILOT_AGENT_SESSION_ID", "CLAUDE_CODE_SESSION_ID", "AGENCY_SESSION_ID", "CODEX_THREAD_ID"]
const UNKNOWN = Object.freeze({ status: "unknown" })
const token = value => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value)
const keyed = (key, ...parts) => createHmac("sha256", key).update(JSON.stringify(parts)).digest("hex")
const sessionKey = (key, host, id) => keyed(key, "session", host, id)
const parentFile = (root, child) => path.join(root, `${child}.parent`)
const edge = (key, child, parent) => `${parent}:${keyed(key, "parent", child, parent)}`

// A scheduled child is created by the same host call. A later wake of that
// session follows the same chain, even if its parent has since closed.
export async function recordHandoff(env, cwd, parentId, childId) {
  try {
    const { recordParent, key } = await placeState(env, cwd)
    const child = sessionKey(key, "COPILOT_AGENT_SESSION_ID", childId)
    const parent = sessionKey(key, "COPILOT_AGENT_SESSION_ID", parentId)
    await recordParent(child, edge(key, child, parent))
  } catch {
    // Private state can be unavailable. Never suppress the hook's normal answer.
    return UNKNOWN
  }
}

function originalChat({ root, key }, session) {
  const seen = new Set()
  while (!seen.has(session) && seen.size < 64) {
    seen.add(session)
    const file = parentFile(root, session)
    const stat = lstatSync(file, { throwIfNoEntry: false })
    if (!stat) return session
    if (!stat.isFile() || stat.nlink !== 1 || stat.size !== 129) return null
    const link = readFileSync(file, "utf8")
    const parent = link.slice(0, 64)
    if (!token(parent) || link !== edge(key, session, parent)) return null
    session = parent
  }
  return null
}

export async function chatPlace(env, deskRoot, scope = "desk") {
  // A hosted MCP connection can serve several chats. Inherited, conflicting
  // host identities aren't evidence of a handoff either.
  const hosts = HOSTS.filter(name => env[name] !== undefined)
  if (isHosted(env) || hosts.length !== 1) return UNKNOWN
  const [host] = hosts
  const id = env[host]
  if (typeof id !== "string" || !id.trim() || id === "unknown") return UNKNOWN
  try {
    const state = await placeState(env, deskRoot)
    const session = originalChat(state, sessionKey(state.key, host, id))
    return session ? { status: "known", session: keyed(state.key, "chat", scope, session), machine: keyed(state.key, "machine", scope) } : UNKNOWN
  } catch {
    // A refused private state directory is never a reason to use an unkeyed
    // digest, disclose the ID, or save a machine key beside a card.
    return UNKNOWN
  }
}

// The directory travels with a card. One line on a shared shelf, or one
// occurrence of a repeated log entry, needs a finer address than its file.
export function recordAddress(file, kind, part, occurrence) {
  const base = path.basename(file)
  const name = kind === "task" && base === "merged-task.md" ? "task.md" : base
  return createHash("sha256").update(JSON.stringify([kind, name, part.replaceAll("\r\n", "\n"), occurrence])).digest("hex")
}
const prefix = (kind, address) => `.desk-place-${kind}-${address}-`

export function placeNames(file, kind, part = "", occurrence = 1) {
  const start = prefix(kind, recordAddress(file, kind, part, occurrence))
  return readdirSync(path.dirname(file)).filter(name => name.startsWith(start) && /^[0-9a-f-]{36}\.json$/u.test(name.slice(start.length)))
}

export function placeText(record, { session, machine, at }) {
  return `${JSON.stringify({ version: 1, record, session, machine, at })}\n`
}

export function savePlace(place, file, kind, { part = "", occurrence = 1, offset, lane, queue } = {}) {
  if (place.status !== "known") return []
  const record = recordAddress(file, kind, part, occurrence)
  const name = `${prefix(kind, record)}${randomUUID()}.json`
  const target = path.join(path.dirname(file), name)
  const text = placeText(record, { ...place, at: new Date().toISOString() })
  lane?.capture(target, text)
  const write = () => writeFileSync(target, text, { flag: "wx", mode: 0o600 })
  if (queue) queue(target, Buffer.from(text), { length: part.length, occurrence, offset }, write)
  else write()
  return [name]
}

export function validPlace(row, record) {
  return row.version === 1 && row.record === record && token(row.machine) && token(row.session) && new Date(row.at).toISOString() === row.at
}

// Read only an exact address. Multiple writers, a newer schema or a damaged
// copy are not a vote for whichever origin happens to sort first.
export function readPlace(file, kind, part = "", occurrence = 1) {
  const record = recordAddress(file, kind, part, occurrence)
  const folder = path.dirname(file)
  try {
    const names = placeNames(file, kind, part, occurrence)
    if (names.length !== 1) return UNKNOWN
    const target = path.join(folder, names[0])
    const stat = lstatSync(target)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024) return UNKNOWN
    const row = JSON.parse(readFileSync(target, "utf8"))
    if (!validPlace(row, record)) return UNKNOWN
    return { status: "known", session: row.session, machine: row.machine, at: row.at }
  } catch {
    return UNKNOWN
  }
}

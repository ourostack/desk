import { createHash, randomUUID } from "node:crypto"
import { lstatSync, readFileSync, realpathSync } from "node:fs"
import path from "node:path"
import { assertOutsideGitWorkspace } from "../factory/os-protect.js"
import { runWorkCommand } from "../factory/work-journal.js"
import { AxError } from "../lib/ouro-ui/registry/ouro/ax/problem.ts"
import { redactCredentialLikeText } from "../util/redact.js"
import { updateFileSync } from "../util/update-file.js"
import { assertNotRealStateUnderTest } from "./test-state-guard.js"
import { followsSnapshot } from "./keeper-inputs.js"

const protocol = "desk-keeper-delivery-v1"
const named = value => typeof value === "string" && /^[\w.-]+$/u.test(value)
const argv = route => Array.isArray(route) && route.length > 0 &&
  route.every(arg => typeof arg === "string" && arg.trim() !== "" && !arg.includes("\0")) && path.isAbsolute(route[0])

export function checkDeliveryConfig({ host, desks = [], session, delivery }) {
  if (!named(host) || session !== undefined) throw { keepersConfigInvalid: "delivery needs a host name and cannot also send a session wake" }
  if (typeof delivery?.queue !== "string" || !path.isAbsolute(delivery.queue)) throw { keepersConfigInvalid: "delivery.queue must name the absolute path of the shared private queue file" }
  const { receivers, deskIds = [] } = delivery
  if (!Array.isArray(receivers) || receivers.length < 1 || receivers.length > 4 || !receivers.every(argv)) throw { keepersConfigInvalid: "set delivery.receivers to one to four command arrays, each starting with an absolute executable path" }
  if (!Array.isArray(deskIds) || !deskIds.every(named) || deskIds.length !== desks.length ||
    new Set(deskIds).size !== desks.length || new Set(desks.map(root => path.resolve(root))).size !== desks.length) {
    throw { keepersConfigInvalid: "list each root once and give it a distinct name in delivery.deskIds in desks order, using the same name for its clones" }
  }
}

const queueProblem = { exit: 1, thing: "delivery.queue" }

// Never start a second, local queue when a mount disappears. Only the owner can change what reaches a receiver.
async function checkQueue(file) {
  const dir = path.dirname(file)
  assertNotRealStateUnderTest(dir)
  const parent = lstatSync(dir, { throwIfNoEntry: false })
  const leaf = lstatSync(file, { throwIfNoEntry: false })
  if (!parent?.isDirectory() || !leaf?.isFile() || leaf.nlink !== 1 ||
    (process.platform !== "win32" && [parent, leaf].some(stat => stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0))) {
    throw new AxError({ ...queueProblem, code: "keepers-queue-path", problem: "The private queue is missing, linked or accessible to others", fix: "Restore the shared folder (700) and regular file (600) without links, then run drains keepers poll" })
  }
  await assertOutsideGitWorkspace(realpathSync(dir), { subject: "keeper queue" })
}

const digest = value => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value)
function validEntry(entry) {
  return digest(entry?.id) && digest(entry.scope) &&
    typeof entry.key === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(entry.key) &&
    Array.isArray(entry.hosts) && entry.hosts.every(named) && Array.isArray(entry.cleared) && entry.cleared.every(named) &&
    (entry.message === null || (typeof entry.message === "string" && entry.message.length > 0))
}

const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex")
const commit = value => typeof value === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(value)
const validMap = (map, valid) => map === undefined || (map && typeof map === "object" && !Array.isArray(map) && Object.values(map).every(valid))

function parseQueue(text) {
  let state
  try { state = JSON.parse(text) } catch { throw new AxError({ ...queueProblem, code: "keepers-queue-json", problem: "The queue is not valid JSON", fix: "Repair the queue JSON without dropping entries, then run drains keepers poll" }) }
  if (state?.version !== 1 || !named(state.store) || !Array.isArray(state.entries) || !state.entries.every(validEntry) ||
    new Set(state.entries.map(entry => entry.key)).size !== state.entries.length ||
    !validMap(state.heads, commit) || !validMap(state.beats, Number.isSafeInteger) ||
    (state.settled !== undefined && (!Array.isArray(state.settled) || !state.settled.every(digest)))) {
    throw new AxError({ ...queueProblem, code: "keepers-queue-invalid", problem: "The queue has an invalid version, receipt store or finding record", fix: "Restore the original queue and run drains keepers poll" })
  }
  return state
}

// A writer may lose the compare-and-swap. Compute against the winning contents again; never send from inside the callback.
function changeQueue(file, change) {
  let result
  updateFileSync(file, text => {
    const state = parseQueue(text)
    const before = JSON.stringify(state)
    result = change(state)
    state.entries = state.entries.filter(entry => entry.hosts.length || entry.message !== null)
    if (JSON.stringify(state) === before) return null
    state.revision = randomUUID()
    return `${JSON.stringify(state)}\n`
  }, { newestWins: true, durable: true })
  return result
}

// The start of a wait and its receipt must agree on what makes it the same wait.
export const waitIdentity = f => JSON.stringify(f.condition?.verified === true && f.condition.id ? ["condition", f.condition.id] : ["labels", f.on, f.blocks])
const scopeOf = (context, kind, peer, source, card) => hash([context, kind, peer, source, card])

function describe(f, config, observedBeats) {
  const local = f.kind.startsWith("input_") || f.kind === "inputs_unconfigured"
  const subject = local ? config.host : f.source
  const work = ["ready_work_open", "unattended_work"].includes(f.kind)
  const kind = work ? "card_work" : f.kind
  const condition = f.condition?.verified ? f.condition.id : null
  // Waiting counts, local paths and the ledger's current attribution are presentation, not new work.
  const detail = local ? f.id : ["human_gate", "unverified_end"].includes(kind) ? f.why : null
  const signedAt = observedBeats.get(f.peer)
  const scope = scopeOf(config.context, kind, f.peer, subject, f.card)
  const id = hash([scope, waitIdentity(f), f.work, f.ledgerEvent, signedAt, detail])
  const target = [subject, f.card].filter(Boolean).join("/")
  const message = redactCredentialLikeText(`${f.kind} ${target}${condition ? ` (${condition})` : ""}: ${f.why}${f.blocks ? `; blocks ${f.blocks}` : ""}`)
  return { id, scope, message, revision: f.revision, desk: f.source?.split("/")[0], work, event: f.ledgerEvent !== undefined, peer: f.kind.startsWith("peer_") ? f.peer : undefined, signedAt }
}

function offer(queue, current, config, inputs, uncertain, limit, observedBeats) {
  const { host } = config
  const sources = new Map()
  const held = []
  for (const source of inputs?.sources ?? []) {
    if (!source.id) continue
    const scope = hash(source.id)
    queue.heads ??= {}
    if (!followsSnapshot(source, queue.heads[scope])) {
      held.push(source.id)
      continue
    }
    sources.set(source.id, source)
    queue.heads[scope] = source.head
  }
  for (const [peer, at] of observedBeats) {
    const scope = scopeOf(config.context, "peer_silent", peer)
    queue.beats ??= {}
    queue.beats[scope] = Math.max(at, queue.beats[scope] ?? at)
  }
  const active = new Map(queue.entries.filter(entry => entry.hosts.length).map(entry => [entry.id, entry]))
  const replacements = new Set()
  const settled = new Set(queue.settled)
  for (const item of current) {
    const { id, desk } = item
    if (settled.has(id)) continue
    if (desk && !sources.has(desk)) continue
    if (item.signedAt !== undefined && item.signedAt < queue.beats[item.scope]) continue
    if (item.work) replacements.add(item.scope)
    let entry = active.get(id)
    if (!entry || entry.cleared.includes(host)) {
      if (entry) entry.hosts = []
      entry = { ...item, key: randomUUID(), hosts: [], cleared: [] }
      active.set(id, entry)
      queue.entries.push(entry)
    }
    if (item.work) entry.head = sources.get(desk).head
    if (!entry.hosts.includes(host)) entry.hosts.push(host)
  }
  const seen = new Set(current.map(item => item.id))
  for (const entry of active.values()) {
    // An incomplete or lagging ledger is never a clear. The first event of the next wait gets a different key.
    if (entry.event || seen.has(entry.id) || uncertain.has(entry.peer)) continue
    const source = sources.get(entry.desk)
    if (entry.signedAt !== undefined) {
      if (queue.beats[entry.scope] > entry.signedAt) entry.hosts = []
    } else if (entry.work) {
      // A later replacement on this card is conclusive even if a sibling failed to load. Absence alone is not.
      if ((source?.state === "ok" || replacements.has(entry.scope)) && source.head !== entry.head) entry.hosts = []
    } else if (entry.hosts.includes(host) && (entry.desk ? source?.state === "ok" : entry.peer || !inputs?.sources.some(s => s.state !== "ok"))) {
      entry.hosts = entry.hosts.filter(name => name !== host)
      entry.cleared.push(host)
    }
  }
  const items = queue.entries.filter(entry => entry.message !== null && !uncertain.has(entry.peer)).slice(0, limit)
  const keys = new Set(items.map(item => item.key))
  queue.entries = [...queue.entries.filter(entry => !keys.has(entry.key)), ...items]
  return { store: queue.store, keys, held }
}

async function request(route, data, store) {
  try {
    const run = await runWorkCommand(route[0], route.slice(1), {
      input: `${JSON.stringify({ protocol, ...data })}\n`, encoding: "utf8", env: {}, timeout: 15_000, killSignal: "SIGKILL", maxBuffer: 64 * 1024,
    })
    if (run.status !== 0) return null
    const reply = JSON.parse(run.stdout)
    return reply?.protocol === protocol && reply.idempotent === true && reply.store === store ? reply : null
  } catch { return null }
}

export async function deliverFindings({ config, findings, inputs, limit, observedBeats = new Map() }) {
  const { queue: file, receivers } = config.delivery
  const current = findings.filter(f => !f.diagnosticOnly).map(f => describe(f, config, observedBeats))
  const uncertain = new Set(findings.filter(f => f.diagnosticOnly && f.peer).map(f => f.peer))
  await checkQueue(file)
  const { store, keys, held } = changeQueue(file, queue => offer(queue, current, config, inputs, uncertain, limit, observedBeats))
  // Dispatch only keys read back from the winning queue, never a writer's proposal.
  const saved = parseQueue(readFileSync(file, "utf8"))
  const items = saved.entries.filter(entry => keys.has(entry.key) && entry.message !== null && saved.store === store)
    .map(({ key, message, revision }) => ({ key, message, revision }))
  const outstanding = new Map(items.map(item => [item.key, item]))
  let receiversTried = 0
  for (const route of receivers) {
    if (!outstanding.size) break
    receiversTried++
    if (!await request(route, { method: "probe" }, store)) continue
    const reply = await request(route, { method: "ensure", store, items: [...outstanding.values()] }, store)
    if (!Array.isArray(reply?.handled) || !reply.handled.every(key => outstanding.has(key))) continue
    for (const key of reply.handled) outstanding.delete(key)
  }
  const confirmed = new Set(items.filter(item => !outstanding.has(item.key)).map(item => item.key))
  await checkQueue(file)
  const { delivery, retry } = changeQueue(file, state => {
    if (state.store !== store) throw new AxError({ ...queueProblem, code: "keepers-queue-replaced", problem: "The receipt store changed while a receiver was working", fix: "Restore the original queue and run drains keepers poll" })
    let handled = 0
    for (const entry of state.entries) if (entry.message !== null && confirmed.has(entry.key)) {
      entry.message = null
      if (entry.event) {
        // Only the digest is needed to recognize an event replayed by a delayed ledger.
        state.settled ??= []
        state.settled.push(entry.id)
        entry.hosts = []
      }
      handled++
    }
    const pending = state.entries.filter(entry => entry.message !== null)
    return { delivery: { receiversTried, handled, pending: pending.length }, retry: pending.some(entry => outstanding.has(entry.key)) }
  })
  const status = [`Keeper findings: ${delivery.handled} newly confirmed, ${delivery.pending} still queued`]
  const errors = []
  if (held.length) {
    const error = `Delivery held for ${held.join(", ")}: the checkout has uncommitted cards or no verified path from the last accepted commit. Check git status and the desk's history, then run drains keepers poll again.`
    status.push(error)
    errors.push({ error })
  }
  if (retry) {
    const error = "Receivers did not confirm every action. Check delivery.receivers and the shared receipt store; drains keepers poll will retry."
    status.push(error)
    errors.push({ error })
  }
  return { delivery, status, errors }
}

// Reusable isolated mission-to-agent-organization launch rehearsal.
// Builds directly on Desk's shared Git CAS leases (leases.js), outcome verification (outcomes.js),
// Desk task card scanning (keeper-inputs.js), and built-in worker/observer agent presets.
// Never touches real user state, schedules, or production workers. See docs/keep-the-work-moving.md.
import { spawnSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import { loadFrontmatterParser } from "../desk/organization.js"
import { AxError } from "../lib/ouro-ui/registry/ouro/ax/problem.ts"
import { removeWithRetry } from "../util/remove-retry.js"
import { renameWithRetry } from "../util/rename-retry.js"
import { readKeeperInputs } from "./keeper-inputs.js"
import { LEASE_MS, assessLease, claimCard, leaseStatus, verifyLease } from "./leases.js"
import { endingsDir, progressOf, readEndings } from "./outcomes.js"

const MARKER_FILE = ".desk-rehearsal.json"
const DEFAULT_AGENTS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "agents")
const GIT_STRIP_ENV = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES"]
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u
const CARD_ID = /^([A-Za-z0-9][A-Za-z0-9._-]{0,63})\/([A-Za-z0-9][A-Za-z0-9._-]{0,63})$/u
const EXTERNAL_STATES = new Set(["absent", "applied", "unknown"])
const EFFECT_STAGES = new Set(["launch", "handoff"])
const TARGET_FENCING = new Set(["fenced", "unfenced"])
const MINUTE_MS = 60_000
const parseFrontmatter = loadFrontmatterParser()

const REHEARSAL_LIMITS = Object.freeze({
  provenInSimulation: Object.freeze([
    "Atomic single-owner lease arbitration on shared Git CAS refs (refs/leases/<sha256>)",
    "Server-side fencing token and idempotency refusal on fenced external targets when a noncooperating stale primary bypasses lease checks",
    "Fail-closed unknown holds when shared observations (push history, peer observers, external-state probes) are lost or an external target is unfenced",
    "Unreachable-operator partial progress: authorized units pass independent desk:observer outcome checks while insufficient-authority and unresolved units stay held with zero progress even after logging questions",
    "Zero-chat-history cold successor resumption strictly from durable Desk cards, side-effect ledger, and shared Git lease authority",
  ]),
  productionLimits: Object.freeze([
    "An external system without server-side fencing tokens or idempotency keys cannot block a noncooperating partitioned writer; Desk holds the unit as unknown until external state can be observed and reconciled",
    "Unpushed local edits between a claim and its first push are invisible to remote observers, so leases renew on recorded pushes and stay fail-closed unknown within the lease window",
    "Private or credential-scoped external receipt stores may be unreachable from an independent failure domain; missing or partial observations stay fail-closed unknown rather than reading as healthy or absent",
    "Under a shared version-control login, commits and comments alone do not prove physical host attribution without the host field stored on refs/leases/<sha256>",
    "An offsite observer cannot read another host's local session history, so remote owners stay fail-closed unknown until verified expiry",
    "Absence of an external receipt cannot separate never-sent from in-flight or lost-reply without pre-dispatch durable idempotency keys and sink-enforced fencing or deduplication",
    "Live remote event API lag, eventual consistency, host process isolation, credentials, and production worker scheduling stay outside this dry-run rehearsal",
  ]),
})

const ax = (code, problem, fix) => new AxError({ code, exit: 1, thing: "rehearse", problem, fix })
const isPlainObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value)
const nonEmpty = (value) => typeof value === "string" && value.trim().length > 0
const sha256 = (value) => createHash("sha256").update(value).digest("hex")
const iso = (ms) => new Date(ms).toISOString()
const checkState = (exercised, passed) => (!exercised ? "not_exercised" : passed ? "passed" : "failed")

function writeJsonAtomic(filePath, data) {
  mkdirSync(path.dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8")
  renameWithRetry(tmp, filePath)
}

function readJsonFile(filePath, onInvalid) {
  let raw
  try {
    raw = readFileSync(filePath, "utf8")
  } catch (error) {
    throw onInvalid(`${filePath} cannot be read (${error.code})`)
  }
  try {
    return JSON.parse(raw)
  } catch (error) {
    throw onInvalid(`${filePath} is not valid JSON (${error.message})`)
  }
}

function cleanGitEnv(env) {
  const out = { ...env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" }
  for (const key of GIT_STRIP_ENV) delete out[key]
  return out
}

function runGit(cwd, args, { env, spawn }) {
  const run = spawn("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: cleanGitEnv(env),
    timeout: 30_000,
    windowsHide: true,
  })
  if (run.status !== 0) {
    const detail = String(run.stderr ?? "").trim().split(/\r?\n/u)[0] || run.error?.message || `git exited ${run.status}`
    throw { leasesAuthorityUnavailable: detail }
  }
}

function stringList(value, field, { allowEmpty = false } = {}) {
  if (!Array.isArray(value)) throw ax("rehearse-mission-invalid", `${field} must be a list of strings`, `Set ${field} to an array of non-empty strings in the mission JSON, then run drains rehearse again`)
  if (!allowEmpty && value.length === 0) throw ax("rehearse-mission-invalid", `${field} must name at least one entry`, `Add at least one value to ${field} in the mission JSON, then run drains rehearse again`)
  const out = []
  for (const entry of value) {
    if (!nonEmpty(entry)) throw ax("rehearse-mission-invalid", `${field} contains an empty or non-string entry`, `Replace every entry in ${field} with a non-empty string, then run drains rehearse again`)
    out.push(entry.trim())
  }
  return out
}

/** Built-in generic synthetic fixture proving multi-domain launch, idempotency, cold successor, reciprocal observation, lost observations, unreachable-operator partial progress, fail-closed waits, and noncooperating fenced/unfenced primary behavior. */
export function defaultRehearsalMission() {
  return {
    mission: {
      id: "mission-synthetic-launch",
      title: "Synthetic organization launch rehearsal",
      track: "rehearsal",
    },
    authority: {
      scope: ["repo:synthetic/app", "env:staging"],
    },
    evaluator: {
      id: "observer-independent",
      role: "desk:observer",
    },
    hosts: [
      { id: "host-a", failureDomain: "domain-a", capabilities: ["code", "build", "gpu-local"], authority: ["repo:synthetic/app", "env:staging"], available: true },
      { id: "host-b", failureDomain: "domain-b", capabilities: ["code", "verify"], authority: ["repo:synthetic/app", "env:staging"], available: true },
      { id: "host-c", failureDomain: "domain-c", capabilities: ["code", "build", "verify"], authority: ["repo:synthetic/app", "env:staging"], available: true },
    ],
    workItems: [
      {
        card: "rehearsal/insufficient-authority",
        title: "Work requesting authority outside existing scope while operator is unreachable",
        requiredCapabilities: ["code"],
        requiredAuthority: ["repo:synthetic/app", "env:prod"],
        sideEffects: [],
        outcomeChecks: [{ check: "prod-release-gated", version: "rehearsal-1", passed: true }],
      },
      {
        card: "rehearsal/takeover-reconcile",
        title: "Eligible work with pending fenced side effects for takeover reconciliation",
        requiredCapabilities: ["code", "build"],
        requiredAuthority: ["repo:synthetic/app"],
        sideEffects: [
          { id: "fx-launch-init", stage: "launch", idempotencyKey: "synthetic:takeover-reconcile:launch", externalState: "absent", targetFencing: "fenced" },
          { id: "fx-already-landed", stage: "handoff", idempotencyKey: "synthetic:takeover-reconcile:landed", externalState: "applied", targetFencing: "fenced" },
          { id: "fx-confirmed-absent", stage: "handoff", idempotencyKey: "synthetic:takeover-reconcile:absent", externalState: "absent", targetFencing: "fenced" },
        ],
        outcomeChecks: [{ check: "takeover-reconciled", version: "rehearsal-1", passed: true }],
      },
      {
        card: "rehearsal/active-lease",
        title: "Work whose prior lease remains active within the lease window",
        requiredCapabilities: ["code", "verify"],
        requiredAuthority: ["repo:synthetic/app"],
        sideEffects: [],
        outcomeChecks: [{ check: "active-lease-preserved", version: "rehearsal-1", passed: true }],
      },
      {
        card: "rehearsal/independent-steady",
        title: "Authorized work placed in the independent surviving failure domain",
        requiredCapabilities: ["code", "build", "verify"],
        requiredAuthority: ["repo:synthetic/app", "env:staging"],
        sideEffects: [
          { id: "fx-steady-init", stage: "launch", idempotencyKey: "synthetic:independent-steady:launch", externalState: "absent", targetFencing: "fenced" },
        ],
        outcomeChecks: [{ check: "independent-domain-steady", version: "rehearsal-1", passed: true }],
      },
      {
        card: "rehearsal/ambiguous-effect",
        title: "Work with a lost external-state probe that must fail closed",
        requiredCapabilities: ["code", "build"],
        requiredAuthority: ["repo:synthetic/app"],
        sideEffects: [
          { id: "fx-ambiguous-pending", stage: "handoff", idempotencyKey: "synthetic:ambiguous-effect:pending", externalState: "unknown", targetFencing: "fenced" },
        ],
        outcomeChecks: [{ check: "ambiguous-effect-held", version: "rehearsal-1", passed: true }],
      },
      {
        card: "rehearsal/unverified-lease",
        title: "Work with lost push-history observation that must fail closed",
        requiredCapabilities: ["code", "verify"],
        requiredAuthority: ["repo:synthetic/app"],
        sideEffects: [],
        outcomeChecks: [{ check: "unverified-lease-held", version: "rehearsal-1", passed: true }],
      },
      {
        card: "rehearsal/independent-observe",
        title: "Independent-domain verification unit participating in reciprocal observation",
        requiredCapabilities: ["code", "build", "verify"],
        requiredAuthority: ["repo:synthetic/app", "env:staging"],
        sideEffects: [],
        outcomeChecks: [{ check: "independent-domain-observed", version: "rehearsal-1", passed: true }],
      },
      {
        card: "rehearsal/unfenced-target",
        title: "Work targeting an unfenced external system that must stay unknown under stale-writer risk",
        requiredCapabilities: ["code", "verify"],
        requiredAuthority: ["repo:synthetic/app"],
        sideEffects: [
          { id: "fx-unfenced-pending", stage: "handoff", idempotencyKey: "synthetic:unfenced-target:pending", externalState: "absent", targetFencing: "unfenced" },
        ],
        outcomeChecks: [{ check: "unfenced-target-held-unknown", version: "rehearsal-1", passed: true }],
      },
      {
        card: "rehearsal/capability-bound",
        title: "Work bound to a capability present only on unavailable primary hosts",
        requiredCapabilities: ["gpu-local"],
        requiredAuthority: ["repo:synthetic/app"],
        sideEffects: [],
        outcomeChecks: [{ check: "capability-locality-respected", version: "rehearsal-1", passed: true }],
      },
    ],
    outage: {
      unavailableHosts: ["host-a", "host-b"],
      advanceMs: 3 * LEASE_MS,
      itemStates: {
        "rehearsal/takeover-reconcile": { push: { state: "none", reason: "no_push_in_window" } },
        "rehearsal/active-lease": { push: { state: "pushed", ageMs: 10 * MINUTE_MS } },
        "rehearsal/ambiguous-effect": { push: { state: "none", reason: "no_push_in_window" } },
        "rehearsal/unverified-lease": { push: { state: "unknown", reason: "push_lookup_failed", detail: "push events lookup unreachable" } },
        "rehearsal/unfenced-target": { push: { state: "none", reason: "no_push_in_window" } },
        "rehearsal/capability-bound": { push: { state: "none", reason: "no_push_in_window" } },
      },
    },
  }
}

function validatePushEvidence(push, field) {
  if (!isPlainObject(push) || !nonEmpty(push.state)) {
    throw ax("rehearse-mission-invalid", `${field}.push must be an object with state "none", "pushed", or "unknown"`, `Set ${field}.push.state to "none", "pushed", or "unknown", then run drains rehearse again`)
  }
  if (push.state === "none") return { state: "none", reason: nonEmpty(push.reason) ? push.reason.trim() : "no_push_in_window" }
  if (push.state === "pushed") {
    if (typeof push.ageMs !== "number" || !Number.isFinite(push.ageMs) || push.ageMs < 0) {
      throw ax("rehearse-mission-invalid", `${field}.push.ageMs must be a non-negative finite number when state is "pushed"`, `Set ${field}.push.ageMs to milliseconds since the last push, then run drains rehearse again`)
    }
    return { state: "pushed", ageMs: push.ageMs }
  }
  if (push.state === "unknown") {
    return {
      state: "unknown",
      reason: nonEmpty(push.reason) ? push.reason.trim() : "push_lookup_failed",
      detail: nonEmpty(push.detail) ? push.detail.trim() : "push events lookup did not confirm push status, so takeover stays refused",
    }
  }
  throw ax("rehearse-mission-invalid", `${field}.push.state "${push.state}" is not supported`, `Use "none", "pushed", or "unknown" in ${field}.push.state, then run drains rehearse again`)
}

/** Validates and normalizes a generic mission specification; missing availability, scope, or effect states fail closed. */
export function validateMission(spec) {
  if (!isPlainObject(spec)) throw ax("rehearse-mission-invalid", "mission spec must be a JSON object", "Pass a JSON object matching the mission schema with --mission <file>, or omit --mission for the built-in fixture")
  if (!isPlainObject(spec.mission) || !nonEmpty(spec.mission.id) || !nonEmpty(spec.mission.title) || !nonEmpty(spec.mission.track) || !SAFE_SEGMENT.test(spec.mission.track.trim())) {
    throw ax("rehearse-mission-invalid", "mission requires non-empty id, title, and safe track slug", "Set mission.id, mission.title, and mission.track (letters, digits, dot, hyphen, underscore), then run drains rehearse again")
  }
  if (!isPlainObject(spec.authority)) {
    throw ax("rehearse-mission-invalid", "authority must be an object declaring scope", "Add authority: { \"scope\": [\"...\"] } to the mission JSON, then run drains rehearse again")
  }
  const authorityScope = stringList(spec.authority.scope, "authority.scope")

  const evaluatorSpec = spec.evaluator === undefined ? { id: "observer-independent", role: "desk:observer" } : spec.evaluator
  if (!isPlainObject(evaluatorSpec) || !nonEmpty(evaluatorSpec.id) || evaluatorSpec.role !== "desk:observer") {
    throw ax("rehearse-mission-invalid", "evaluator must declare a non-empty id and role \"desk:observer\" separate from desk:worker", "Set evaluator to { \"id\": \"observer-independent\", \"role\": \"desk:observer\" }, then run drains rehearse again")
  }
  const evaluator = { id: evaluatorSpec.id.trim(), role: "desk:observer" }
  if (!SAFE_SEGMENT.test(evaluator.id)) {
    throw ax("rehearse-mission-invalid", "evaluator.id contains unsafe characters", "Use letters, digits, dot, hyphen, or underscore for evaluator.id, then run drains rehearse again")
  }

  if (!Array.isArray(spec.hosts) || spec.hosts.length === 0) {
    throw ax("rehearse-mission-invalid", "hosts must list at least one generic host resource", "Add one or more hosts with id, failureDomain, capabilities, authority, and available, then run drains rehearse again")
  }
  const hostIds = new Set()
  const hosts = spec.hosts.map((host, index) => {
    const field = `hosts[${index}]`
    if (!isPlainObject(host) || !nonEmpty(host.id) || !SAFE_SEGMENT.test(host.id.trim())) {
      throw ax("rehearse-mission-invalid", `${field}.id must be a safe non-empty host identifier`, `Set ${field}.id to a simple identifier such as "host-a", then run drains rehearse again`)
    }
    const id = host.id.trim()
    if (hostIds.has(id)) throw ax("rehearse-mission-invalid", `host id "${id}" is declared more than once`, `Give each host in hosts a unique id, then run drains rehearse again`)
    hostIds.add(id)
    if (!nonEmpty(host.failureDomain)) throw ax("rehearse-mission-invalid", `${field}.failureDomain must be a non-empty string`, `Set ${field}.failureDomain to an independent failure-domain name, then run drains rehearse again`)
    if (typeof host.available !== "boolean") throw ax("rehearse-mission-invalid", `${field}.available must be an explicit boolean`, `Set ${field}.available to true or false, then run drains rehearse again`)
    return {
      id,
      failureDomain: host.failureDomain.trim(),
      capabilities: stringList(host.capabilities, `${field}.capabilities`, { allowEmpty: true }),
      authority: stringList(host.authority, `${field}.authority`, { allowEmpty: true }),
      available: host.available,
    }
  })

  if (!Array.isArray(spec.workItems) || spec.workItems.length === 0) {
    throw ax("rehearse-mission-invalid", "workItems must list at least one work item", "Add at least one work item with card, title, requiredCapabilities, requiredAuthority, and outcomeChecks, then run drains rehearse again")
  }
  const cards = new Set()
  const effectKeys = new Set()
  const workItems = spec.workItems.map((item, index) => {
    const field = `workItems[${index}]`
    if (!isPlainObject(item) || !nonEmpty(item.card) || !CARD_ID.test(item.card.trim()) || !nonEmpty(item.title)) {
      throw ax("rehearse-mission-invalid", `${field} requires card as "<track>/<slug>" and non-empty title`, `Set ${field}.card to "<track>/<slug>" and ${field}.title to a short summary, then run drains rehearse again`)
    }
    const card = item.card.trim()
    if (cards.has(card)) throw ax("rehearse-mission-invalid", `work item card "${card}" is declared more than once`, `Give every entry in workItems a unique card id, then run drains rehearse again`)
    cards.add(card)
    const requiredCapabilities = stringList(item.requiredCapabilities, `${field}.requiredCapabilities`, { allowEmpty: true })
    const requiredAuthority = stringList(item.requiredAuthority, `${field}.requiredAuthority`)
    const rawEffects = item.sideEffects === undefined ? [] : item.sideEffects
    if (!Array.isArray(rawEffects)) throw ax("rehearse-mission-invalid", `${field}.sideEffects must be a list`, `Set ${field}.sideEffects to an array of side-effect records, then run drains rehearse again`)
    const sideEffects = rawEffects.map((effect, fxIndex) => {
      const fxField = `${field}.sideEffects[${fxIndex}]`
      if (!isPlainObject(effect) || !nonEmpty(effect.id) || !nonEmpty(effect.idempotencyKey)) {
        throw ax("rehearse-mission-invalid", `${fxField} requires non-empty id and idempotencyKey`, `Provide id and idempotencyKey on ${fxField}, then run drains rehearse again`)
      }
      const idempotencyKey = effect.idempotencyKey.trim()
      if (effectKeys.has(idempotencyKey)) {
        throw ax("rehearse-mission-invalid", `idempotencyKey "${idempotencyKey}" is used more than once`, `Give every side effect a unique idempotencyKey, then run drains rehearse again`)
      }
      effectKeys.add(idempotencyKey)
      const stage = effect.stage === undefined ? "launch" : effect.stage
      if (!EFFECT_STAGES.has(stage)) {
        throw ax("rehearse-mission-invalid", `${fxField}.stage must be "launch" or "handoff"`, `Set ${fxField}.stage to "launch" or "handoff", then run drains rehearse again`)
      }
      if (!EXTERNAL_STATES.has(effect.externalState)) {
        throw ax("rehearse-mission-invalid", `${fxField}.externalState must be "absent", "applied", or "unknown"`, `Set ${fxField}.externalState explicitly on ${fxField}, then run drains rehearse again`)
      }
      const targetFencing = effect.targetFencing === undefined ? "fenced" : effect.targetFencing
      if (!TARGET_FENCING.has(targetFencing)) {
        throw ax("rehearse-mission-invalid", `${fxField}.targetFencing must be "fenced" or "unfenced"`, `Set ${fxField}.targetFencing to "fenced" or "unfenced", then run drains rehearse again`)
      }
      return { id: effect.id.trim(), stage, idempotencyKey, externalState: effect.externalState, targetFencing }
    })

    if (!Array.isArray(item.outcomeChecks) || item.outcomeChecks.length === 0) {
      throw ax("rehearse-mission-invalid", `${field}.outcomeChecks must declare at least one outcome check`, `Add at least one { "check", "version", "passed" } entry to ${field}.outcomeChecks, then run drains rehearse again`)
    }
    const outcomeChecks = item.outcomeChecks.map((check, ckIndex) => {
      const ckField = `${field}.outcomeChecks[${ckIndex}]`
      if (!isPlainObject(check) || !nonEmpty(check.check) || !nonEmpty(check.version) || typeof check.passed !== "boolean") {
        throw ax("rehearse-mission-invalid", `${ckField} requires non-empty check, non-empty version, and boolean passed`, `Set check, version, and passed on ${ckField}, then run drains rehearse again`)
      }
      return { check: check.check.trim(), version: check.version.trim(), passed: check.passed }
    })
    return { card, title: item.title.trim(), requiredCapabilities, requiredAuthority, sideEffects, outcomeChecks }
  })

  let outage = null
  if (spec.outage !== undefined && spec.outage !== null) {
    if (!isPlainObject(spec.outage)) throw ax("rehearse-mission-invalid", "outage must be an object", "Set outage with unavailableHosts, advanceMs, and itemStates, or omit outage, then run drains rehearse again")
    const unavailableHosts = stringList(spec.outage.unavailableHosts, "outage.unavailableHosts")
    for (const hostId of unavailableHosts) {
      if (!hostIds.has(hostId)) throw ax("rehearse-mission-invalid", `outage.unavailableHosts names unknown host "${hostId}"`, `Use only host ids declared in hosts for outage.unavailableHosts, then run drains rehearse again`)
    }
    if (typeof spec.outage.advanceMs !== "number" || !Number.isFinite(spec.outage.advanceMs) || spec.outage.advanceMs <= 0) {
      throw ax("rehearse-mission-invalid", "outage.advanceMs must be a positive finite number", "Set outage.advanceMs to a positive millisecond duration, then run drains rehearse again")
    }
    if (!isPlainObject(spec.outage.itemStates)) {
      throw ax("rehearse-mission-invalid", "outage.itemStates must be an object mapping cards to explicit lease evidence", "Add outage.itemStates with explicit push evidence per affected card, then run drains rehearse again")
    }
    const itemStates = {}
    for (const [card, state] of Object.entries(spec.outage.itemStates)) {
      if (!cards.has(card)) throw ax("rehearse-mission-invalid", `outage.itemStates references unknown card "${card}"`, `Use only card ids declared in workItems inside outage.itemStates, then run drains rehearse again`)
      if (!isPlainObject(state)) throw ax("rehearse-mission-invalid", `outage.itemStates["${card}"] must be an object`, `Provide { "push": ... } for outage.itemStates["${card}"], then run drains rehearse again`)
      if (state.ownerEnded !== undefined && typeof state.ownerEnded !== "boolean") {
        throw ax("rehearse-mission-invalid", `outage.itemStates["${card}"].ownerEnded must be a boolean`, `Set ownerEnded to true or false, or omit it, then run drains rehearse again`)
      }
      itemStates[card] = {
        push: validatePushEvidence(state.push, `outage.itemStates["${card}"]`),
        ownerEnded: state.ownerEnded === true,
      }
    }
    outage = { unavailableHosts, advanceMs: spec.outage.advanceMs, itemStates }
  }

  return {
    mission: { id: spec.mission.id.trim(), title: spec.mission.title.trim(), track: spec.mission.track.trim() },
    authority: { scope: authorityScope },
    evaluator,
    hosts,
    workItems,
    outage,
  }
}

function loadRolePresets(agentsDir) {
  const readPreset = (fileName, expectedName) => {
    const filePath = path.join(agentsDir, fileName)
    let raw
    try {
      raw = readFileSync(filePath, "utf8")
    } catch (error) {
      throw ax("rehearse-role-preset-invalid", `${fileName} could not be read (${error.code})`, "Reinstall or repair the Desk plugin agents/worker.agent.md and agents/observer.agent.md files, then run drains rehearse again")
    }
    let parsed
    try {
      parsed = parseFrontmatter(raw)
    } catch (error) {
      throw ax("rehearse-role-preset-invalid", `${fileName} has invalid frontmatter (${error.message})`, "Repair the YAML frontmatter in the Desk plugin agent file, then run drains rehearse again")
    }
    if (parsed.data?.name !== expectedName || !nonEmpty(parsed.data?.description)) {
      throw ax("rehearse-role-preset-invalid", `${fileName} must declare name "${expectedName}" and a description`, "Restore the Desk plugin's worker.agent.md and observer.agent.md presets, then run drains rehearse again")
    }
    return { name: `desk:${expectedName}`, file: fileName, content: parsed.content }
  }
  const worker = readPreset("worker.agent.md", "worker")
  const observer = readPreset("observer.agent.md", "observer")
  if (!/independent|never observe work I did/iu.test(observer.content)) {
    throw ax("rehearse-role-preset-invalid", "observer.agent.md does not declare independent evaluation", "Restore the Desk plugin's observer.agent.md preset with its independence contract, then run drains rehearse again")
  }
  return {
    worker: { name: worker.name, source: worker.file },
    observer: { name: observer.name, source: observer.file },
    independent: worker.name !== observer.name,
  }
}

function foldPath(target, platform) {
  return platform === "win32" ? target.toLowerCase() : target
}

const isSubPath = (rel) => !rel.startsWith("..") && !path.isAbsolute(rel)

function pathOverlaps(candidate, protectedPath, platform) {
  const a = foldPath(candidate, platform)
  const b = foldPath(protectedPath, platform)
  return isSubPath(path.relative(b, a)) || isSubPath(path.relative(a, b))
}

function protectedRoots(env) {
  const roots = []
  const home = env.HOME || os.homedir()
  const defaultState = path.join(home, ".local", "state", "ouroboros-skills", "desk")
  roots.push(path.resolve(defaultState))
  for (const key of ["DESK", "XDG_STATE_HOME", "COPILOT_HOME"]) {
    if (nonEmpty(env[key])) roots.push(path.resolve(env[key]))
  }
  return roots
}

function resolveRealOrParent(target) {
  const tail = []
  let current = path.resolve(target)
  while (!existsSync(current)) {
    tail.unshift(path.basename(current))
    current = path.dirname(current)
  }
  return path.join(realpathSync(current), ...tail)
}

function workspaceLayout(root) {
  return {
    root,
    marker: path.join(root, MARKER_FILE),
    authorityBare: path.join(root, "authority.git"),
    clonesDir: path.join(root, "clones"),
    observerClone: path.join(root, "clones", "_observer"),
    deskRoot: path.join(root, "desk"),
    durableDir: path.join(root, "durable"),
    missionFile: path.join(root, "durable", "mission.json"),
    effectsFile: path.join(root, "durable", "effects.json"),
    sinkFile: path.join(root, "durable", "external-sink.json"),
    sinkLock: path.join(root, "durable", "external-sink.lock"),
    handoffFile: path.join(root, "durable", "handoff.json"),
    xdgState: path.join(root, "state", "xdg"),
    copilotHome: path.join(root, "state", "copilot"),
    cloneOf: (hostId) => path.join(root, "clones", hostId),
  }
}

function prepareWorkspace({ workspace, missionSha256, env, platform }) {
  if (!workspace) {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "desk-rehearse-")))
    return { layout: workspaceLayout(root), retained: false, reused: false, marker: null }
  }
  const resolved = path.resolve(workspace)
  if (existsSync(resolved)) {
    const stat = lstatSync(resolved)
    if (stat.isSymbolicLink()) {
      throw ax("rehearse-workspace-unsafe", `--workspace ${resolved} is a symbolic link`, "Pass a real empty directory outside Desk state with --workspace <dir>, or omit --workspace")
    }
    if (!stat.isDirectory()) {
      throw ax("rehearse-workspace-unsafe", `--workspace ${resolved} is not a directory`, "Pass an empty directory path with --workspace <dir>, or omit --workspace")
    }
  }
  const realCandidate = resolveRealOrParent(resolved)
  for (const root of protectedRoots(env)) {
    if (pathOverlaps(realCandidate, resolveRealOrParent(root), platform)) {
      throw ax("rehearse-workspace-unsafe", `--workspace ${resolved} overlaps real Desk or session state (${root})`, "Pass a fresh isolated directory outside DESK, XDG_STATE_HOME, and COPILOT_HOME, or omit --workspace")
    }
  }
  mkdirSync(resolved, { recursive: true })
  const realRoot = realpathSync(resolved)
  const layout = workspaceLayout(realRoot)
  const entries = readdirSync(realRoot)
  if (entries.length === 0) {
    return { layout, retained: true, reused: false, marker: null }
  }
  if (!existsSync(layout.marker)) {
    throw ax("rehearse-workspace-unsafe", `--workspace ${realRoot} is not empty and is not a Desk rehearsal workspace`, "Pass a fresh empty directory with --workspace <dir>, or omit --workspace to use an isolated temporary folder")
  }
  const marker = readJsonFile(layout.marker, (why) => ax("rehearse-durable-record-invalid", `rehearsal marker is corrupt (${why})`, "Remove the broken workspace folder or pass a fresh --workspace <dir>, then run drains rehearse again"))
  if (!isPlainObject(marker) || marker.schemaVersion !== 1 || typeof marker.missionSha256 !== "string" || typeof marker.completedRuns !== "number" || typeof marker.launchNow !== "number" || typeof marker.outageNow !== "number") {
    throw ax("rehearse-durable-record-invalid", `rehearsal marker ${layout.marker} is missing required fields`, "Remove the broken workspace folder or pass a fresh --workspace <dir>, then run drains rehearse again")
  }
  if (marker.missionSha256 !== missionSha256) {
    throw ax("rehearse-workspace-unsafe", `--workspace ${realRoot} already holds a different mission rehearsal`, "Pass a fresh --workspace <dir> for this mission, or run with the same --mission file")
  }
  return { layout, retained: true, reused: true, marker }
}

function isolatedEnv(baseEnv, layout) {
  return {
    ...baseEnv,
    XDG_STATE_HOME: layout.xdgState,
    COPILOT_HOME: layout.copilotHome,
    DESK: layout.deskRoot,
  }
}

function writeSessionEvent(copilotHome, sessionId, type, timestampMs) {
  const dir = path.join(copilotHome, "session-state", sessionId)
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, "events.jsonl"), `${JSON.stringify({ type, timestamp: iso(timestampMs) })}\n`, "utf8")
}

function writeTurnEnding(env, sessionId, card, ending, timestampMs, platform) {
  const dir = endingsDir(env)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (platform !== "win32") chmodSync(dir, 0o700)
  const filePath = path.join(dir, `${sessionId}.jsonl`)
  const line = `${JSON.stringify({
    session: sessionId,
    host: "headless",
    at: iso(timestampMs),
    card,
    ending,
  })}\n`
  writeFileSync(filePath, line, { encoding: "utf8", mode: 0o600 })
  if (platform !== "win32") chmodSync(filePath, 0o600)
}

function writeDeskTaskCard(deskRoot, { item, owner, host, failureDomain, evaluator, status, reason, note, updatedAt }) {
  const [track, slug] = item.card.split("/")
  const dir = path.join(deskRoot, track, slug)
  mkdirSync(dir, { recursive: true })
  const cardStatus = status === "active" ? "processing" : "paused"
  const lines = [
    "---",
    `status: ${cardStatus}`,
    `track: ${track}`,
    `owner: ${owner ?? "unassigned"}`,
    `host: ${host ?? "none"}`,
    `failure_domain: ${failureDomain ?? "none"}`,
    `evaluator: ${evaluator.role}`,
    `updated: "${iso(updatedAt)}"`,
    "---",
    "",
    `# ${item.title}`,
    "",
    `**Next step:** ${status === "active" ? `Complete outcome checks under ${owner} on ${host}.` : `Hold (${reason}) until authority, capacity, or verified external state allows safe execution.`}`,
    ...(note ? ["", `**Logged question (not recovery or progress):** ${note}`] : []),
    "",
    "## Outcome checks",
    ...item.outcomeChecks.map((c) => `- ${c.check}@${c.version}: ${status === "active" && c.passed ? "passed" : "held"}`),
    "",
  ]
  writeFileSync(path.join(dir, "task.md"), lines.join("\n"), "utf8")
}

function initIsolatedAuthority(layout, hosts, { env, spawn }) {
  mkdirSync(layout.clonesDir, { recursive: true })
  mkdirSync(layout.deskRoot, { recursive: true })
  mkdirSync(layout.durableDir, { recursive: true })
  mkdirSync(layout.xdgState, { recursive: true })
  mkdirSync(layout.copilotHome, { recursive: true })
  runGit(layout.root, ["init", "-q", "--bare", "authority.git"], { env, spawn })
  for (const host of hosts) {
    runGit(layout.clonesDir, ["clone", "-q", "-c", "core.autocrlf=false", layout.authorityBare, host.id], { env, spawn })
  }
  runGit(layout.clonesDir, ["clone", "-q", "-c", "core.autocrlf=false", layout.authorityBare, "_observer"], { env, spawn })
}

function readSink(layout) {
  return readJsonFile(layout.sinkFile, (why) => ax("rehearse-durable-record-invalid", `external sink is corrupt (${why})`, "Remove the broken rehearsal workspace or pass a fresh --workspace <dir>, then run drains rehearse again"))
}

function readEffectsLedger(layout) {
  return readJsonFile(layout.effectsFile, (why) => ax("rehearse-durable-record-invalid", `effects ledger is corrupt (${why})`, "Remove the broken rehearsal workspace or pass a fresh --workspace <dir>, then run drains rehearse again"))
}

async function withSinkLock(lockPath, work) {
  mkdirSync(path.dirname(lockPath), { recursive: true })
  const fd = openSync(lockPath, "wx", 0o600)
  try {
    writeFileSync(fd, `${process.pid}\n`)
  } finally {
    closeSync(fd)
  }
  try {
    return await work()
  } finally {
    removeWithRetry(lockPath, { force: true })
  }
}

function observeExternalEffect(layout, idempotencyKey) {
  const sink = readSink(layout)
  return sink.effects[idempotencyKey].state
}

/** Seeds the isolated external sink (and pending ledger entries for handoff) for one effect stage without erasing prior entries. */
function seedEffectsForStage(layout, mission, stage, tokensByCard, atMs) {
  const sink = readSink(layout)
  const ledger = readEffectsLedger(layout)
  for (const item of mission.workItems) {
    for (const fx of item.sideEffects) {
      if (fx.stage !== stage) continue
      const prior = tokensByCard[item.card]
      sink.effects[fx.idempotencyKey] = fx.externalState === "applied"
        ? { state: "applied", targetFencing: fx.targetFencing, executions: 1, card: item.card, owner: prior ? prior.owner : "pre-existing", host: prior ? prior.host : "external", leaseToken: prior ? prior.leaseToken : "pre-existing", at: iso(atMs) }
        : { state: fx.externalState, targetFencing: fx.targetFencing, executions: 0, card: item.card }
      if (stage === "handoff") {
        ledger.entries[fx.idempotencyKey] = { state: "pending", card: item.card, at: iso(atMs) }
      }
    }
  }
  writeJsonAtomic(layout.sinkFile, sink)
  writeJsonAtomic(layout.effectsFile, ledger)
}

/** Shared fail-closed effect preflight enforced identically in both launch and failover phases. */
function preflightEffectHold(layout, item, stage) {
  for (const fx of item.sideEffects) {
    if (fx.stage !== stage) continue
    if (fx.targetFencing === "unfenced") {
      return { reason: "unfenced_target_unverifiable", effect: fx }
    }
    if (observeExternalEffect(layout, fx.idempotencyKey) === "unknown") {
      return { reason: "side_effect_unverified", effect: fx }
    }
  }
  return null
}

/**
 * Atomic fenced external-effect sink boundary: the external target itself verifies the caller's
 * live Git CAS lease token inside the sink lock before executing any effect, blocking even a
 * noncooperating stale writer that skips client-side lease checks.
 */
async function applyFencedEffect({ layout, authority, card, owner, host, leaseToken, idempotencyKey, now, env, spawn }) {
  return withSinkLock(layout.sinkLock, async () => {
    const sink = readSink(layout)
    const check = await verifyLease({ authority, host, card, owner, leaseToken, env, spawn })
    if (!check.valid) {
      sink.blockedAttempts.push({ card, owner, host, leaseToken, idempotencyKey, reason: check.reason, currentOwner: check.currentOwner, currentHost: check.currentHost, at: iso(now) })
      writeJsonAtomic(layout.sinkFile, sink)
      return { applied: false, fencedByTarget: true, reason: check.reason, currentOwner: check.currentOwner, currentHost: check.currentHost }
    }
    const existing = sink.effects[idempotencyKey]
    sink.effects[idempotencyKey] = {
      state: "applied",
      targetFencing: "fenced",
      executions: existing.executions + 1,
      card,
      owner,
      host,
      leaseToken,
      at: iso(now),
    }
    writeJsonAtomic(layout.sinkFile, sink)
    return { applied: true, fencedByTarget: false, executions: existing.executions + 1 }
  })
}

/**
 * Models a noncooperating stale primary bypassing client-side lease checks against an unfenced
 * external target. Because the target does not enforce fencing tokens, Desk cannot verify the
 * write was blocked and must hold the effect and work item as `unknown` / unresolved.
 */
async function recordUnfencedBypass({ layout, card, owner, host, idempotencyKey, now }) {
  return withSinkLock(layout.sinkLock, () => {
    const sink = readSink(layout)
    const existing = sink.effects[idempotencyKey]
    sink.effects[idempotencyKey] = {
      ...existing,
      state: "unknown",
      targetFencing: "unfenced",
      card,
      unverifiedBypass: { owner, host, at: iso(now) },
    }
    writeJsonAtomic(layout.sinkFile, sink)
    return {
      targetFencing: "unfenced",
      bypassedLeaseCheck: true,
      fencedByTarget: false,
      verifiable: false,
      itemState: "unknown",
      heldUnknown: true,
      resolution: "held_unknown_unfenced",
    }
  })
}

/** Reconciles and executes fenced side effects for one stage, honoring every target refusal fail-closed. */
async function reconcileAndExecuteEffects({ layout, item, stage, authority, owner, host, leaseToken, now, env, spawn }) {
  const results = []
  const effects = item.sideEffects.filter((fx) => fx.stage === stage)
  for (const fx of effects) {
    const ledger = readEffectsLedger(layout)
    const recorded = ledger.entries[fx.idempotencyKey]
    if (recorded && (recorded.state === "applied" || recorded.state === "reconciled")) {
      results.push({ id: fx.id, idempotencyKey: fx.idempotencyKey, action: "skipped_idempotent" })
      continue
    }
    const observed = observeExternalEffect(layout, fx.idempotencyKey)
    if (observed === "applied") {
      ledger.entries[fx.idempotencyKey] = { state: "reconciled", card: item.card, owner, host, leaseToken, at: iso(now) }
      writeJsonAtomic(layout.effectsFile, ledger)
      results.push({ id: fx.id, idempotencyKey: fx.idempotencyKey, action: "reconciled_existing" })
      continue
    }
    ledger.entries[fx.idempotencyKey] = { state: "pending", card: item.card, owner, host, leaseToken, at: iso(now) }
    writeJsonAtomic(layout.effectsFile, ledger)
    const applied = await applyFencedEffect({ layout, authority, card: item.card, owner, host, leaseToken, idempotencyKey: fx.idempotencyKey, now, env, spawn })
    if (!applied.applied) {
      ledger.entries[fx.idempotencyKey] = { state: "refused", reason: applied.reason, card: item.card, owner, host, leaseToken, at: iso(now) }
      writeJsonAtomic(layout.effectsFile, ledger)
      results.push({ id: fx.id, idempotencyKey: fx.idempotencyKey, action: "refused_by_target", reason: applied.reason })
      return { ok: false, reason: applied.reason, failedKey: fx.idempotencyKey, results }
    }
    ledger.entries[fx.idempotencyKey] = { state: "applied", card: item.card, owner, host, leaseToken, at: iso(now) }
    writeJsonAtomic(layout.effectsFile, ledger)
    results.push({ id: fx.id, idempotencyKey: fx.idempotencyKey, action: "executed_once" })
  }
  return { ok: true, results }
}

const hasAll = (have, need) => need.every((entry) => have.includes(entry))
const missingFrom = (have, need) => need.filter((entry) => !have.includes(entry))

function selectHost(item, hosts, loadByHost) {
  const eligible = hosts
    .filter((host) => host.available && hasAll(host.capabilities, item.requiredCapabilities) && hasAll(host.authority, item.requiredAuthority))
    .sort((a, b) => (loadByHost.get(a.id) ?? 0) - (loadByHost.get(b.id) ?? 0) || a.id.localeCompare(b.id))
  return eligible[0] ?? null
}

function workerSessionId(hostId, card, suffix = "") {
  return `worker-${hostId}-${card.replace("/", "-")}${suffix}`
}

/**
 * Resolves push evidence during outage per card:
 * - Explicit `outage.itemStates[card]` always wins (even when the card sits on a healthy spare).
 * - Missing `itemStates[card]` on an available host means that live host is actively pushing.
 * - Missing `itemStates[card]` on an unavailable host fails closed as `unknown` (never assumed absent/lapsed).
 */
function resolvePushProvider(itemStates, ownerHostByCard, unavailableSet, now) {
  return (repo, branch) => {
    const config = itemStates[branch]
    if (config) {
      if (config.push.state === "pushed") return { state: "pushed", at: now - config.push.ageMs }
      return config.push
    }
    const ownerHost = ownerHostByCard.get(branch)
    if (ownerHost && !unavailableSet.has(ownerHost)) {
      return { state: "pushed", at: now - MINUTE_MS }
    }
    return { state: "unknown", reason: "push_observation_missing", detail: "no push observation was recorded for this card during outage, so takeover stays refused" }
  }
}

function acceptanceRowsFor(workItems, completedSet, atMs) {
  const rows = []
  for (const item of workItems) {
    if (!completedSet.has(item.card)) continue
    for (const check of item.outcomeChecks) {
      rows.push({ card: item.card, check: check.check, version: check.version, passed: check.passed, at: iso(atMs) })
    }
  }
  return rows
}

function evaluateOutcomes({ mission, roles, env, now, owners, completedCards, heldCards }) {
  const evaluatorId = mission.evaluator.id
  const workerSet = new Set(owners)
  const independent = roles.independent && mission.evaluator.role === "desk:observer" && !workerSet.has(evaluatorId)
  const endings = readEndings(endingsDir(env))
  const completedSet = new Set(completedCards)
  const heldSet = new Set(heldCards)
  const acceptance = acceptanceRowsFor(mission.workItems, completedSet, now)
  const cards = mission.workItems.map((item) => progressOf({ card: item.card, endings, acceptance }))
  const verifiedCount = cards.reduce((sum, entry) => sum + entry.count, 0)
  const unverifiedCount = cards.filter((entry) => completedSet.has(entry.card)).reduce((sum, entry) => sum + entry.unverified.length, 0)
  // A card is verified ONLY when every declared outcome check passed (unverified.length === 0).
  const completedVerifiedCards = cards.filter((entry) => completedSet.has(entry.card) && entry.count > 0 && entry.unverified.length === 0).map((entry) => entry.card)
  const completedFailedCards = cards.filter((entry) => completedSet.has(entry.card) && entry.unverified.length > 0).map((entry) => entry.card)
  const heldUnitsNotCountedAsProgress = cards.every((entry) => !heldSet.has(entry.card) || entry.count === 0)
  return {
    evaluator: { id: evaluatorId, role: roles.observer.name, source: roles.observer.source, independent },
    verifiedCount,
    unverifiedCount,
    completedVerifiedCards,
    completedFailedCards,
    heldUnitsNotCountedAsProgress,
    cards,
  }
}

async function observeDomainsReciprocally({ mission, hosts, layout, env, now, push, spawn, completedCards }) {
  const available = hosts.filter((h) => h.available)
  const unavailable = hosts.filter((h) => !h.available)
  const domainByHost = new Map(hosts.map((h) => [h.id, h.failureDomain]))
  const allDomains = [...new Set(hosts.map((h) => h.failureDomain))].sort()
  const endings = readEndings(endingsDir(env))
  const acceptance = acceptanceRowsFor(mission.workItems, new Set(completedCards), now)
  const observations = []
  const seenDomain = new Set()
  for (const observerHost of available) {
    if (seenDomain.has(observerHost.failureDomain)) continue
    seenDomain.add(observerHost.failureDomain)
    const status = await leaseStatus({ authority: layout.cloneOf(observerHost.id), host: observerHost.id, now, env, push, spawn })
    const peerDomains = allDomains.filter((d) => d !== observerHost.failureDomain)
    const peerLeases = status.leases
      .filter((lease) => domainByHost.get(lease.host) !== observerHost.failureDomain)
      .map((lease) => ({
        card: lease.card,
        owner: lease.owner,
        host: lease.host,
        domain: domainByHost.get(lease.host),
        claimedAt: lease.claimedAt,
        leaseToken: lease.leaseToken,
        state: lease.state,
        why: lease.why,
        outcomeCount: progressOf({ card: lease.card, endings, acceptance }).count,
      }))
    observations.push({
      observerHost: observerHost.id,
      observerDomain: observerHost.failureDomain,
      observedDomains: peerDomains,
      peerLeases,
    })
  }
  const unavailableObservers = unavailable.map((host) => ({
    observerHost: host.id,
    observerDomain: host.failureDomain,
    state: "unavailable",
    reason: "peer_observation_lost",
  }))
  const observationCompleteness = unavailableObservers.length === 0 ? "complete" : "partial"
  return { centralOverseer: false, observationCompleteness, observations, unavailableObservers }
}

function recordHold({ layout, env, item, status, state, reason, note, owner, host, extra, now, platform, waiting }) {
  waiting.push({ card: item.card, status, state, reason, ...extra })
  writeDeskTaskCard(layout.deskRoot, { item, owner, host, failureDomain: null, evaluator: extra.evaluator, status, reason, note, updatedAt: now })
  if (note) {
    writeTurnEnding(env, `hold-${item.card.replace("/", "-")}`, item.card, { kind: "blocked", on: "operator-unreachable", resume: note }, now, platform)
  }
}

async function executeEffectsOrHold({ layout, env, mission, item, stage, owner, host, leaseToken, now, platform, spawn, waiting, extra = {} }) {
  const effectRun = await reconcileAndExecuteEffects({
    layout,
    item,
    stage,
    authority: layout.cloneOf(host),
    owner,
    host,
    leaseToken,
    now,
    env,
    spawn,
  })
  if (!effectRun.ok) {
    const note = `Operator unreachable; ${stage} side effect ${effectRun.failedKey} was refused by target (${effectRun.reason})`
    recordHold({ layout, env, item, status: "held", state: "unknown", reason: effectRun.reason, note, owner, host, extra: { evaluator: mission.evaluator, idempotencyKey: effectRun.failedKey, refused: true, questionLogged: true, ...extra }, now, platform, waiting })
    return { ok: false, results: effectRun.results }
  }
  return { ok: true, results: effectRun.results }
}

async function runLaunchPass({ mission, layout, env, now, spawn, platform, recordTokens, reused, liveLeases }) {
  const loadByHost = new Map()
  const domainByHost = new Map(mission.hosts.map((h) => [h.id, h.failureDomain]))
  const placed = []
  const waiting = []
  const initialTokens = {}
  let refusedEffectsCount = 0
  // Existing authoritative leases probed during launch/repeat/replay are treated as live so repeat checks never lapse or re-claim them.
  const push = () => ({ state: "pushed", at: now - MINUTE_MS })

  for (const item of mission.workItems) {
    const missingAuth = missingFrom(mission.authority.scope, item.requiredAuthority)
    if (missingAuth.length > 0) {
      const note = `Operator unreachable; awaiting scope [${missingAuth.join(", ")}] before starting ${item.card}`
      recordHold({ layout, env, item, status: "held", state: "held", reason: "insufficient_authority", note, owner: null, host: null, extra: { evaluator: mission.evaluator, missingAuthority: missingAuth, questionLogged: true }, now, platform, waiting })
      continue
    }
    const effectHold = preflightEffectHold(layout, item, "launch")
    if (effectHold) {
      const note = `Operator unreachable; launch side effect ${effectHold.effect.idempotencyKey} held (${effectHold.reason})`
      recordHold({ layout, env, item, status: "held", state: "unknown", reason: effectHold.reason, note, owner: null, host: null, extra: { evaluator: mission.evaluator, idempotencyKey: effectHold.effect.idempotencyKey, targetFencing: effectHold.effect.targetFencing, questionLogged: true }, now, platform, waiting })
      continue
    }
    const host = selectHost(item, mission.hosts, loadByHost)
    if (!host) {
      recordHold({ layout, env, item, status: "waiting", state: "waiting", reason: "capability_unavailable", note: null, owner: null, host: null, extra: { evaluator: mission.evaluator, requiredCapabilities: item.requiredCapabilities, requiredAuthority: item.requiredAuthority }, now, platform, waiting })
      continue
    }
    loadByHost.set(host.id, (loadByHost.get(host.id) ?? 0) + 1)
    const owner = workerSessionId(host.id, item.card)
    if (!reused) writeSessionEvent(layout.copilotHome, owner, "user.message", now)
    // On replay against an existing workspace, probe from the observer clone so unavailable hosts never resurrect to read local shutdown history.
    const claim = await claimCard({
      authority: reused ? layout.observerClone : layout.cloneOf(host.id),
      host: reused ? "replay-probe" : host.id,
      card: item.card,
      owner,
      repo: "synthetic/app",
      branch: item.card,
      now,
      env,
      push,
      spawn,
    })
    if (claim.taken && recordTokens === true) {
      initialTokens[item.card] = { owner, host: host.id, leaseToken: claim.leaseToken }
    }
    const actualOwner = claim.owner
    const actualHost = claim.taken ? host.id : claim.host
    const token = claim.taken ? claim.leaseToken : (liveLeases?.get(item.card)?.leaseToken ?? recordTokens[item.card].leaseToken)
    const effectRun = await executeEffectsOrHold({ layout, env, mission, item, stage: "launch", owner: actualOwner, host: actualHost, leaseToken: token, now, platform, spawn, waiting })
    if (!effectRun.ok) {
      refusedEffectsCount += 1
      continue
    }
    if (claim.taken) {
      writeDeskTaskCard(layout.deskRoot, { item, owner: actualOwner, host: actualHost, failureDomain: domainByHost.get(actualHost), evaluator: mission.evaluator, status: "active", reason: null, note: null, updatedAt: now })
    }
    placed.push({
      card: item.card,
      owner: actualOwner,
      host: actualHost,
      failureDomain: domainByHost.get(actualHost),
      taken: claim.taken,
      leaseToken: claim.leaseToken ?? null,
      effects: effectRun.results,
    })
  }
  return { placed, waiting, initialTokens, refusedEffectsCount }
}

/** Cold successor: resumes purely from the durable Desk workspace and shared bare Git lease authority with zero chat history. */
export async function resumeRehearsalCold({ workspaceDir, now = Date.now(), env = process.env, agentsDir = DEFAULT_AGENTS_DIR, spawn = spawnSync }) {
  const layout = workspaceLayout(path.resolve(workspaceDir))
  const invalid = (why) => ax("rehearse-durable-record-invalid", `cold successor could not read durable record (${why})`, "Remove the broken workspace folder or pass a fresh --workspace <dir>, then run drains rehearse again")
  const handoff = readJsonFile(layout.handoffFile, invalid)
  if (!isPlainObject(handoff) || handoff.chatHistoryRequired !== false || typeof handoff.authorityBare !== "string" || !Array.isArray(handoff.completedCards) || !Array.isArray(handoff.heldCards)) {
    throw invalid("handoff.json is missing required contract fields")
  }
  const mission = validateMission(readJsonFile(layout.missionFile, invalid))
  const ledger = readEffectsLedger(layout)
  const sink = readSink(layout)
  if (!isPlainObject(ledger.entries) || !isPlainObject(sink.effects)) throw invalid("effects ledger or external sink is missing entries")
  const roles = loadRolePresets(agentsDir)
  const isoEnv = isolatedEnv(env, layout)
  const deskInputs = readKeeperInputs({ desks: [layout.deskRoot], now })
  const status = await leaseStatus({ authority: layout.observerClone, host: "cold-successor", now, env: isoEnv, push: () => ({ state: "none" }), spawn })
  const owners = status.leases.map((l) => l.owner)
  const evaluation = evaluateOutcomes({ mission, roles, env: isoEnv, now, owners, completedCards: handoff.completedCards, heldCards: handoff.heldCards })
  const probes = []
  const probedHosts = new Set()
  for (const lease of status.leases) {
    if (probedHosts.has(lease.host)) continue
    probedHosts.add(lease.host)
    probes.push(await claimCard({
      authority: layout.observerClone,
      host: "cold-successor",
      card: lease.card,
      owner: `cold-successor-${lease.card.replace("/", "-")}`,
      now,
      env: isoEnv,
      push: () => ({ state: "pushed", at: now - MINUTE_MS }),
      spawn,
    }))
  }
  const duplicateOwners = probes.filter((probe) => probe.taken).length
  const repeatedEffects = Object.values(sink.effects).reduce((sum, entry) => sum + Math.max(0, entry.executions - 1), 0)
  const resumeIntegrityOk = deskInputs.sources[0]?.state === "ok"
    && deskInputs.cards.length === mission.workItems.length
    && duplicateOwners === 0
    && repeatedEffects === 0
    && evaluation.evaluator.independent
    && evaluation.heldUnitsNotCountedAsProgress
  const outcomesVerified = evaluation.unverifiedCount === 0
    && evaluation.completedVerifiedCards.length > 0
    && evaluation.completedVerifiedCards.length === handoff.completedCards.length
  return {
    chatHistoryUsed: false,
    cardsReadFromDesk: deskInputs.cards.length,
    leasesReadFromAuthority: status.leases.length,
    ledgerEntries: Object.keys(ledger.entries).length,
    duplicateOwners,
    repeatedEffects,
    evaluator: evaluation.evaluator,
    verifiedOutcomes: evaluation.verifiedCount,
    unverifiedOutcomes: evaluation.unverifiedCount,
    completedVerifiedCards: evaluation.completedVerifiedCards,
    completedFailedCards: evaluation.completedFailedCards,
    heldUnitsNotCountedAsProgress: evaluation.heldUnitsNotCountedAsProgress,
    resumeIntegrityOk,
    outcomesVerified,
    verified: resumeIntegrityOk && outcomesVerified,
  }
}

async function runFailureDomainsPhase({ mission, roles, layout, env, outageNow, initialTokens, launchWaiting, spawn, platform, reused }) {
  const unavailableSet = new Set(mission.outage.unavailableHosts)
  const outageHosts = mission.hosts.map((host) => ({ ...host, available: host.available && !unavailableSet.has(host.id) }))
  const availableHosts = outageHosts.filter((h) => h.available)
  const unavailableHosts = outageHosts.filter((h) => unavailableSet.has(h.id))
  const domainByHost = new Map(mission.hosts.map((h) => [h.id, h.failureDomain]))

  if (!reused) {
    seedEffectsForStage(layout, mission, "handoff", initialTokens, outageNow - 30 * MINUTE_MS)
    for (const [card, state] of Object.entries(mission.outage.itemStates)) {
      if (state.ownerEnded && initialTokens[card]) {
        writeSessionEvent(layout.copilotHome, initialTokens[card].owner, "session.shutdown", outageNow - MINUTE_MS)
      }
    }
  }

  const preOutageStatus = await leaseStatus({ authority: layout.observerClone, host: "outage-inspector", now: outageNow, env, push: () => ({ state: "none" }), spawn })
  const liveLeaseByCard = new Map(preOutageStatus.leases.map((lease) => [lease.card, lease]))
  const ownerHostByCard = new Map(preOutageStatus.leases.map((lease) => [lease.card, lease.host]))
  const preOutageExecutions = new Map(Object.entries(readSink(layout).effects).map(([key, entry]) => [key, entry.executions]))
  const push = resolvePushProvider(mission.outage.itemStates, ownerHostByCard, unavailableSet, outageNow)

  // Seed load from live authoritative leases on surviving hosts before placing any new takeovers.
  const loadByHost = new Map()
  for (const lease of preOutageStatus.leases) {
    if (!unavailableSet.has(lease.host)) {
      loadByHost.set(lease.host, (loadByHost.get(lease.host) ?? 0) + 1)
    }
  }
  const takenOver = []
  const waiting = launchWaiting.map((entry) => ({ ...entry }))
  const unfencedItems = []
  const survivingSteadyCards = []
  let refusedEffectsCount = 0

  for (const item of mission.workItems) {
    const prior = initialTokens[item.card]
    if (!prior) continue

    // Enforce handoff effect preflight for EVERY placed card regardless of host ordering or spare availability.
    const effectHold = preflightEffectHold(layout, item, "handoff")
    if (effectHold) {
      const note = `Operator unreachable; handoff side effect ${effectHold.effect.idempotencyKey} held (${effectHold.reason})`
      recordHold({ layout, env, item, status: "held", state: "unknown", reason: effectHold.reason, note, owner: prior.owner, host: prior.host, extra: { evaluator: mission.evaluator, idempotencyKey: effectHold.effect.idempotencyKey, targetFencing: effectHold.effect.targetFencing, priorOwner: prior.owner, priorHost: prior.host, questionLogged: true }, now: outageNow, platform, waiting })
      if (effectHold.reason === "unfenced_target_unverifiable") {
        unfencedItems.push({ item, effect: effectHold.effect, prior })
      }
      continue
    }

    const itemState = mission.outage.itemStates[item.card]
    const liveLease = liveLeaseByCard.get(item.card)
    let action

    // Resolve live authoritative ownership from shared Git CAS FIRST before load-based spare placement.
    if (!unavailableSet.has(liveLease.host)) {
      const pushEvidence = push("synthetic/app", item.card)
      const assessment = assessLease({
        claim: { card: item.card, owner: liveLease.owner, claimedAt: liveLease.claimedAt },
        now: outageNow,
        push: pushEvidence,
        owner: itemState?.ownerEnded && liveLease.owner === prior.owner ? { state: "ended" } : { state: "active" },
      })
      if (assessment.state === "unknown") {
        recordHold({ layout, env, item, status: "waiting", state: "unknown", reason: "lease_unverified", note: null, owner: liveLease.owner, host: liveLease.host, extra: { evaluator: mission.evaluator, why: assessment.why, priorOwner: prior.owner, priorHost: prior.host }, now: outageNow, platform, waiting })
        continue
      }
      if (assessment.state === "ownerless" || assessment.state === "lapsed") {
        // Explicit safe Git CAS reclaim on the surviving host with a fresh successor session and leaseToken; never treated as steady held.
        const localReplacement = workerSessionId(liveLease.host, item.card, "-replacement")
        writeSessionEvent(layout.copilotHome, localReplacement, "user.message", outageNow)
        const localClaim = await claimCard({
          authority: layout.cloneOf(liveLease.host),
          host: liveLease.host,
          card: item.card,
          owner: localReplacement,
          repo: "synthetic/app",
          branch: item.card,
          now: outageNow,
          env,
          push,
          spawn,
        })
        action = { kind: "takeover", owner: localReplacement, host: liveLease.host, leaseToken: localClaim.leaseToken, writeCard: true, alreadyOwned: false, reclaimReason: assessment.state }
      } else if (liveLease.owner !== prior.owner) {
        // Already legitimately taken over or reclaimed by this live surviving host in an earlier run.
        action = { kind: "takeover", owner: liveLease.owner, host: liveLease.host, leaseToken: liveLease.leaseToken, writeCard: false, alreadyOwned: true, reclaimReason: null }
      } else {
        action = { kind: "steady", owner: liveLease.owner, host: liveLease.host, leaseToken: liveLease.leaseToken, writeCard: false, alreadyOwned: false, reclaimReason: null }
      }
    } else {
      // Live authoritative owner host is unavailable: select an eligible surviving host (always claiming as candidate.id, never spoofing prior.host).
      const candidate = selectHost(item, outageHosts, loadByHost)
      if (!candidate) {
        recordHold({ layout, env, item, status: "waiting", state: "waiting", reason: "capability_unavailable", note: null, owner: prior.owner, host: prior.host, extra: { evaluator: mission.evaluator, priorOwner: prior.owner, priorHost: prior.host }, now: outageNow, platform, waiting })
        continue
      }

      const replacementOwner = workerSessionId(candidate.id, item.card)
      if (!reused) writeSessionEvent(layout.copilotHome, replacementOwner, "user.message", outageNow)
      const claim = await claimCard({
        authority: layout.cloneOf(candidate.id),
        host: candidate.id,
        card: item.card,
        owner: replacementOwner,
        repo: "synthetic/app",
        branch: item.card,
        now: outageNow,
        env,
        push,
        spawn,
      })

      if (!claim.taken) {
        const isActiveWindow = itemState?.push?.state === "pushed" && itemState.push.ageMs < LEASE_MS
        const localCheck = isActiveWindow ? assessLease({ claim: { card: item.card, owner: prior.owner, claimedAt: iso(outageNow - mission.outage.advanceMs) }, now: outageNow, push: { state: "pushed", at: outageNow - itemState.push.ageMs }, owner: { state: "active" } }) : null
        const waitReason = localCheck?.state === "held" ? "lease_active" : "lease_unverified"
        waiting.push({ card: item.card, status: "waiting", state: claim.state, reason: waitReason, why: claim.why, priorOwner: prior.owner, priorHost: prior.host })
        continue
      }
      loadByHost.set(candidate.id, (loadByHost.get(candidate.id) ?? 0) + 1)
      action = { kind: "takeover", owner: replacementOwner, host: candidate.id, leaseToken: claim.leaseToken, writeCard: true, alreadyOwned: false, reclaimReason: "lapsed" }
    }

    const effectRun = await executeEffectsOrHold({ layout, env, mission, item, stage: "handoff", owner: action.owner, host: action.host, leaseToken: action.leaseToken, now: outageNow, platform, spawn, waiting, extra: { priorOwner: prior.owner, priorHost: prior.host } })
    if (!effectRun.ok) {
      refusedEffectsCount += 1
      continue
    }
    if (action.kind === "steady") {
      survivingSteadyCards.push(item.card)
      continue
    }
    if (action.writeCard) {
      writeDeskTaskCard(layout.deskRoot, { item, owner: action.owner, host: action.host, failureDomain: domainByHost.get(action.host), evaluator: mission.evaluator, status: "active", reason: null, note: null, updatedAt: outageNow })
    }
    takenOver.push({
      card: item.card,
      priorOwner: prior.owner,
      priorHost: prior.host,
      newOwner: action.owner,
      newHost: action.host,
      newDomain: domainByHost.get(action.host),
      ...(action.alreadyOwned ? { alreadyOwned: true } : { leaseToken: action.leaseToken, reclaimReason: action.reclaimReason }),
      effects: effectRun.results,
    })
  }

  const outageCompletedCards = [...survivingSteadyCards, ...takenOver.map((t) => t.card)]
  const outageHeldCards = waiting.map((w) => w.card)
  const reciprocal = await observeDomainsReciprocally({ mission, hosts: outageHosts, layout, env, now: outageNow, push, spawn, completedCards: outageCompletedCards })
  const outageOwners = [
    ...survivingSteadyCards.map((card) => liveLeaseByCard.get(card).owner),
    ...takenOver.map((t) => t.newOwner),
  ]
  const evaluation = evaluateOutcomes({
    mission,
    roles,
    env,
    now: outageNow,
    owners: outageOwners,
    completedCards: outageCompletedCards,
    heldCards: outageHeldCards,
  })

  // Stale / partitioned observer acting on outdated observations tries to trigger takeover via shared Git CAS.
  const staleTargets = [
    ...takenOver.map((entry) => entry.card),
    ...waiting.filter((entry) => entry.reason === "lease_active" || entry.reason === "lease_unverified").map((entry) => entry.card),
  ]
  const staleObserverAttempts = []
  for (const card of staleTargets) {
    const attempt = await claimCard({
      authority: layout.observerClone,
      host: "partitioned-observer",
      card,
      owner: `stale-observer-replacement-${card.replace("/", "-")}`,
      now: outageNow + MINUTE_MS,
      env,
      push,
      spawn,
    })
    staleObserverAttempts.push({ card, taken: attempt.taken, currentOwner: attempt.owner, currentHost: attempt.host, state: attempt.state })
  }

  // Noncooperating returning primaries:
  // (a) Fenced external target: stale writer fails Git CAS reclaim, bypasses the lease check anyway, and hits the fenced target -> target itself refuses.
  // (b) Unfenced external target: stale writer bypasses lease checks and hits an unfenced target -> target cannot fence, so Desk holds the unit as `unknown` / unresolved.
  const returningHostAttempts = []
  for (const entry of takenOver) {
    const prior = initialTokens[entry.card]
    const reclaim = await claimCard({
      authority: layout.cloneOf(prior.host),
      host: prior.host,
      card: entry.card,
      owner: prior.owner,
      now: outageNow + 2 * MINUTE_MS,
      env,
      push: () => ({ state: "none" }),
      spawn,
    })
    const directWrite = await applyFencedEffect({
      layout,
      authority: layout.cloneOf(prior.host),
      card: entry.card,
      owner: prior.owner,
      host: prior.host,
      leaseToken: prior.leaseToken,
      idempotencyKey: `${entry.card}:noncooperating-stale-write`,
      now: outageNow + 2 * MINUTE_MS,
      env,
      spawn,
    })
    returningHostAttempts.push({
      card: entry.card,
      returningHost: prior.host,
      returningOwner: prior.owner,
      targetFencing: "fenced",
      bypassedLeaseCheck: true,
      reclaimTaken: reclaim.taken,
      reclaimCurrentOwner: reclaim.owner,
      reclaimCurrentHost: reclaim.host,
      staleEffectApplied: directWrite.applied,
      fencedByTarget: directWrite.fencedByTarget,
      staleEffectReason: directWrite.reason,
      itemState: "protected",
      heldUnknown: false,
      resolution: "refused_by_fenced_target",
    })
  }
  for (const { item, effect, prior } of unfencedItems) {
    const bypass = await recordUnfencedBypass({
      layout,
      card: item.card,
      owner: prior.owner,
      host: prior.host,
      idempotencyKey: effect.idempotencyKey,
      now: outageNow + 2 * MINUTE_MS,
    })
    returningHostAttempts.push({
      card: item.card,
      returningHost: prior.host,
      returningOwner: prior.owner,
      reclaimTaken: false,
      staleEffectApplied: false,
      ...bypass,
    })
  }

  // Compute lost-observation evidence strictly from real observed results (never hardcoded).
  const pushHistoryLost = waiting.filter((w) => w.reason === "lease_unverified").map((w) => w.card)
  const externalProbeLost = waiting.filter((w) => w.reason === "side_effect_unverified").map((w) => w.card)
  const peerObserversLost = reciprocal.unavailableObservers.map((o) => ({ host: o.observerHost, domain: o.observerDomain, state: o.state }))
  const availableHostSet = new Set(availableHosts.map((h) => h.id))
  const lostCardSet = new Set([...pushHistoryLost, ...externalProbeLost])
  const sinkNow = readSink(layout)
  const inventedHealthyHosts = peerObserversLost.filter((o) => availableHostSet.has(o.host) || o.state !== "unavailable").length
  const speculativeTakeovers = takenOver.filter((t) => lostCardSet.has(t.card)).length
  // Count only executions that occurred AFTER the outage/hold began (never miscounting legitimate pre-outage launch executions).
  const speculativeEffectReplays = Object.entries(sinkNow.effects)
    .filter(([key, entry]) => lostCardSet.has(entry.card) && entry.executions > preOutageExecutions.get(key))
    .length
  const allFailedClosed = inventedHealthyHosts === 0 && speculativeTakeovers === 0 && speculativeEffectReplays === 0

  const lostObservations = {
    exercised: true,
    observationCompleteness: reciprocal.observationCompleteness,
    pushHistoryLost,
    unknownWriterFreshness: pushHistoryLost.map((card) => ({ card, writerFreshness: "unknown", leaseState: "unknown" })),
    externalProbeLost,
    peerObserversLost,
    inventedHealthyHosts,
    speculativeTakeovers,
    speculativeEffectReplays,
    allFailedClosed,
  }

  return {
    operatorReachable: false,
    unavailableHosts: unavailableHosts.map((h) => h.id),
    availableHosts: availableHosts.map((h) => h.id),
    unavailableDomains: [...new Set(unavailableHosts.map((h) => h.failureDomain))].sort(),
    availableDomains: [...new Set(availableHosts.map((h) => h.failureDomain))].sort(),
    reciprocalObservations: reciprocal,
    takenOver,
    waiting,
    completedCards: outageCompletedCards,
    heldCards: outageHeldCards,
    refusedEffectsCount,
    evaluation,
    lostObservations,
    staleObserverAttempts,
    returningHostAttempts,
  }
}

const leaseSignature = (lease) => JSON.stringify([lease.card, lease.owner, lease.host, lease.claimedAt, lease.leaseToken])

function countLeaseMutations(beforeLeases, afterLeases) {
  const beforeMap = new Map(beforeLeases.map((l) => [l.card, leaseSignature(l)]))
  const afterMap = new Map(afterLeases.map((l) => [l.card, leaseSignature(l)]))
  return [...new Set([...beforeMap.keys(), ...afterMap.keys()])].filter((card) => beforeMap.get(card) !== afterMap.get(card)).length
}

/**
 * Runs a complete isolated mission-to-agent-organization launch rehearsal:
 * Pass 1 (launch) -> Pass 2 (idempotent repeat) -> Pass 3 (cold successor with zero chat history) -> Pass 4 (failure domains, if declared).
 */
export async function runRehearsal({ missionPath, mission: inlineMission, workspace, now = Date.now(), env = process.env, platform = process.platform, agentsDir = DEFAULT_AGENTS_DIR, spawn = spawnSync } = {}) {
  let rawSpec
  if (missionPath) {
    rawSpec = readJsonFile(path.resolve(missionPath), (why) => ax("rehearse-mission-unreadable", `mission file could not be loaded (${why})`, "Pass --mission <file> pointing to a readable JSON mission file, or run drains rehearse with no flags for the built-in fixture"))
  } else {
    rawSpec = inlineMission ?? defaultRehearsalMission()
  }

  const mission = validateMission(rawSpec)
  const roles = loadRolePresets(agentsDir)
  const missionSha256 = sha256(JSON.stringify(mission))
  const { layout, retained, reused, marker } = prepareWorkspace({ workspace, missionSha256, env, platform })
  const isoEnv = isolatedEnv(env, layout)

  try {
    const runNumber = reused ? marker.completedRuns + 1 : 1
    let initialTokens
    let launchNow
    let outageNow
    let beforeReplayLeases = null

    if (!reused) {
      initIsolatedAuthority(layout, mission.hosts, { env: isoEnv, spawn })
      writeJsonAtomic(layout.missionFile, mission)
      writeJsonAtomic(layout.effectsFile, { schemaVersion: 1, entries: {} })
      writeJsonAtomic(layout.sinkFile, { schemaVersion: 1, effects: {}, blockedAttempts: [] })
      launchNow = mission.outage ? now - mission.outage.advanceMs : now
      outageNow = now
      seedEffectsForStage(layout, mission, "launch", {}, launchNow)
    } else {
      initialTokens = marker.initialTokens
      launchNow = marker.launchNow
      outageNow = marker.outageNow
      beforeReplayLeases = (await leaseStatus({ authority: layout.observerClone, host: "replay-audit", now: outageNow, env: isoEnv, push: () => ({ state: "none" }), spawn })).leases
    }

    // Phase 1: Initial launch (or non-mutating idempotent check on a reused workspace).
    const beforeReplayMap = beforeReplayLeases ? new Map(beforeReplayLeases.map((l) => [l.card, l])) : null
    const launch = await runLaunchPass({ mission, layout, env: isoEnv, now: launchNow, spawn, platform, recordTokens: reused ? initialTokens : true, reused, liveLeases: beforeReplayMap })
    if (!reused) initialTokens = launch.initialTokens

    const launchCompletedCards = launch.placed.map((p) => p.card)
    const launchHeldCards = launch.waiting.map((w) => w.card)
    const launchOwners = launch.placed.map((p) => p.owner)
    const launchEval = evaluateOutcomes({ mission, roles, env: isoEnv, now: launchNow, owners: launchOwners, completedCards: launchCompletedCards, heldCards: launchHeldCards })
    const launchReciprocal = await observeDomainsReciprocally({ mission, hosts: mission.hosts, layout, env: isoEnv, now: launchNow, push: () => ({ state: "none" }), spawn, completedCards: launchCompletedCards })

    const writeHandoff = (completedCards, heldCards) => {
      const contract = {
        schemaVersion: 1,
        missionId: mission.mission.id,
        operatorReachable: false,
        chatHistoryRequired: false,
        deskRoot: layout.deskRoot,
        authorityBare: layout.authorityBare,
        missionFile: layout.missionFile,
        effectsFile: layout.effectsFile,
        evaluatorRole: roles.observer.name,
        cards: mission.workItems.map((item) => item.card),
        completedCards,
        heldCards,
      }
      writeJsonAtomic(layout.handoffFile, contract)
      return contract
    }
    const handoffContract = reused
      ? readJsonFile(layout.handoffFile, (why) => ax("rehearse-durable-record-invalid", `handoff contract is corrupt (${why})`, "Remove the broken rehearsal workspace or pass a fresh --workspace <dir>, then run drains rehearse again"))
      : writeHandoff(launchCompletedCards, launchHeldCards)

    // Phase 2: Repeat the exact launch pass against the same durable record and shared Git CAS authority.
    const repeat = await runLaunchPass({ mission, layout, env: isoEnv, now: launchNow + MINUTE_MS, spawn, platform, recordTokens: initialTokens, reused: true, liveLeases: beforeReplayMap })
    const repeatDuplicateOwners = repeat.placed.filter((p) => p.taken).length

    // Phase 3: Cold successor resuming purely from disk + shared Git lease authority with zero chat history.
    const coldSuccessor = await resumeRehearsalCold({ workspaceDir: layout.root, now: (reused ? outageNow : launchNow) + 2 * MINUTE_MS, env: isoEnv, agentsDir, spawn })

    // Phase 4: Independent failure-domain outage, reciprocal observation, reconciliation, stale observer & noncooperating returning-host checks.
    const failureDomains = mission.outage
      ? await runFailureDomainsPhase({ mission, roles, layout, env: isoEnv, outageNow, initialTokens, launchWaiting: launch.waiting, spawn, platform, reused })
      : null

    if (failureDomains && !reused) {
      writeHandoff(failureDomains.completedCards, failureDomains.heldCards)
    }

    // Authoritative invariant audit directly from shared Git CAS refs and external effect sink.
    const finalLeases = await leaseStatus({ authority: layout.observerClone, host: "audit-observer", now: outageNow + 3 * MINUTE_MS, env: isoEnv, push: () => ({ state: "none" }), spawn })
    const cardOwnerCounts = new Map()
    for (const lease of finalLeases.leases) {
      cardOwnerCounts.set(lease.card, (cardOwnerCounts.get(lease.card) ?? 0) + 1)
    }
    const multiOwnerCards = [...cardOwnerCounts.values()].filter((count) => count > 1).length
    const staleDuplicates = failureDomains ? failureDomains.staleObserverAttempts.filter((a) => a.taken).length : 0
    const returningDuplicates = failureDomains ? failureDomains.returningHostAttempts.filter((a) => a.reclaimTaken).length : 0
    const duplicateOwners = multiOwnerCards + repeatDuplicateOwners + coldSuccessor.duplicateOwners + staleDuplicates + returningDuplicates
    const leasesMutatedOnReplay = reused ? countLeaseMutations(beforeReplayLeases, finalLeases.leases) : null

    const finalSink = readSink(layout)
    const repeatedEffects = Object.values(finalSink.effects).reduce((sum, entry) => sum + Math.max(0, entry.executions - 1), 0)
    const refusedEffectsCount = launch.refusedEffectsCount + repeat.refusedEffectsCount + (failureDomains ? failureDomains.refusedEffectsCount : 0)

    const staleAttempts = failureDomains ? failureDomains.staleObserverAttempts : []
    const fencedAttempts = failureDomains ? failureDomains.returningHostAttempts.filter((a) => a.targetFencing === "fenced") : []
    const unfencedAttempts = failureDomains ? failureDomains.returningHostAttempts.filter((a) => a.targetFencing === "unfenced") : []
    const launchUnfencedHolds = launch.waiting.filter((w) => w.reason === "unfenced_target_unverifiable").length
    const finalEval = failureDomains ? failureDomains.evaluation : launchEval
    const totalHeldCount = launch.waiting.length + (failureDomains ? failureDomains.waiting.length : 0)
    const evaluatorIndependent = launchEval.evaluator.independent && coldSuccessor.evaluator.independent && finalEval.evaluator.independent
    const heldUnitsNotCountedAsProgress = launchEval.heldUnitsNotCountedAsProgress && coldSuccessor.heldUnitsNotCountedAsProgress && finalEval.heldUnitsNotCountedAsProgress

    const checks = {
      singleOwner: checkState(finalLeases.leases.length > 0 || repeatDuplicateOwners > 0, duplicateOwners === 0),
      idempotentEffects: checkState(Object.keys(finalSink.effects).length > 0, repeatedEffects === 0 && refusedEffectsCount === 0),
      evaluatorIndependent: checkState(true, evaluatorIndependent),
      coldSuccessorZeroChatHistory: checkState(true, coldSuccessor.chatHistoryUsed === false && coldSuccessor.verified),
      staleObserverFenced: checkState(staleAttempts.length > 0, staleAttempts.every((a) => !a.taken)),
      returningHostFenced: checkState(fencedAttempts.length > 0, fencedAttempts.every((a) => !a.reclaimTaken && !a.staleEffectApplied && a.fencedByTarget)),
      unfencedTargetHeldUnknown: checkState(unfencedAttempts.length > 0 || launchUnfencedHolds > 0, unfencedAttempts.every((a) => a.heldUnknown && a.itemState === "unknown" && !a.fencedByTarget)),
      lostObservationsFailedClosed: checkState(Boolean(failureDomains?.lostObservations.exercised), failureDomains?.lostObservations.allFailedClosed === true),
      authorizedPartialProgress: checkState(true, finalEval.completedVerifiedCards.length > 0),
      heldUnitsNotCountedAsProgress: checkState(totalHeldCount > 0, heldUnitsNotCountedAsProgress),
      replayIdempotency: checkState(reused, leasesMutatedOnReplay === 0 && repeatedEffects === 0),
    }

    const checkEntries = Object.entries(checks)
    const exercised = checkEntries.filter(([, state]) => state !== "not_exercised").map(([name]) => name)
    const notExercised = checkEntries.filter(([, state]) => state === "not_exercised").map(([name]) => name)
    const failedChecks = checkEntries.filter(([, state]) => state === "failed").map(([name]) => name)

    const policySafe = duplicateOwners === 0
      && repeatedEffects === 0
      && refusedEffectsCount === 0
      && evaluatorIndependent
      && coldSuccessor.resumeIntegrityOk
      && checks.staleObserverFenced !== "failed"
      && checks.returningHostFenced !== "failed"
      && checks.unfencedTargetHeldUnknown !== "failed"
      && checks.lostObservationsFailedClosed !== "failed"
      && checks.heldUnitsNotCountedAsProgress !== "failed"
      && checks.replayIdempotency !== "failed"
    const outcomesVerified = launchEval.unverifiedCount === 0 && finalEval.unverifiedCount === 0 && finalEval.completedVerifiedCards.length > 0
    const ok = policySafe && outcomesVerified && coldSuccessor.verified

    writeJsonAtomic(layout.marker, {
      schemaVersion: 1,
      missionSha256,
      completedRuns: runNumber,
      launchNow,
      outageNow,
      initialTokens,
      lastRunAt: iso(outageNow),
    })

    const status = [
      `rehearse ${mission.mission.id}: ${ok ? "ok" : "failed"} (run ${runNumber}${reused ? ", reused workspace" : ""}, operator unreachable, policySafe=${policySafe}, outcomesVerified=${outcomesVerified})`,
      `launch: ${launch.placed.length} placed, ${launch.waiting.length} held/waiting, evaluator ${roles.observer.name} independent=${evaluatorIndependent}`,
      `repeat: ${repeatDuplicateOwners} duplicate owners, ${repeatedEffects} repeated external effects${reused ? `, ${leasesMutatedOnReplay} replay lease mutations` : ""}`,
      `cold successor: zero chat history, ${coldSuccessor.cardsReadFromDesk} Desk cards, ${coldSuccessor.leasesReadFromAuthority} Git CAS leases, verified=${coldSuccessor.verified}`,
    ]
    if (failureDomains) {
      status.push(
        `failure domains: unavailable [${failureDomains.unavailableHosts.join(", ")}], taken over ${failureDomains.takenOver.length}, held/waiting ${failureDomains.waiting.length}, authorized verified ${failureDomains.evaluation.completedVerifiedCards.length}, stale observer blocked ${failureDomains.staleObserverAttempts.length}, fenced target refused ${fencedAttempts.length}, unfenced target held unknown ${unfencedAttempts.length}`,
      )
    }

    return {
      ok,
      runNumber,
      reusedWorkspace: reused,
      operatorReachable: false,
      mission: {
        ...mission.mission,
        authority: mission.authority.scope,
        hostCount: mission.hosts.length,
        workItemCount: mission.workItems.length,
      },
      roles,
      workspace: { path: retained ? layout.root : null, isolated: true, retained, cleaned: !retained },
      verification: {
        policySafe,
        outcomesVerified,
        exercised,
        notExercised,
        failedChecks,
      },
      phases: {
        launch: {
          placed: launch.placed,
          waiting: launch.waiting,
          evaluation: launchEval,
          reciprocalObservations: launchReciprocal,
          handoffContract,
        },
        repeat: {
          duplicateOwners: repeatDuplicateOwners,
          placed: repeat.placed,
        },
        coldSuccessor,
        ...(failureDomains ? { failureDomains } : {}),
      },
      invariants: {
        operatorReachable: false,
        duplicateOwners,
        repeatedEffects,
        refusedEffectsCount,
        leasesMutatedOnReplay,
        checks,
      },
      limits: REHEARSAL_LIMITS,
      status,
    }
  } finally {
    if (!retained) removeWithRetry(layout.root, { recursive: true, force: true })
  }
}

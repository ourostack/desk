// The one wording of the standing authority an agent reads when it takes an improvement card, plus the
// autonomous-drain authorization policy and desk-level drain config reader. Kept free of database/runtime imports
// so session start and status can read it cheaply.

import { readFileSync } from "node:fs"
import * as path from "node:path"

export const AUTHORITY = "A card is not permission to expand an ordinary task into tooling maintenance. Take it only within an authorized maintenance scope, without duplicating an existing repair owner. Then decide and fix under the desk's own rules: open the pull request, run the checks, and merge only where the task and repository permit. Ask the operator only for a true gate: spending money, user-only credentials or accounts, or an irreversible destructive action. Record rulings in the countermeasure pull request; the card links to it."

export const DEFAULT_DRAIN_THRESHOLDS = Object.freeze({
  min_cluster_size: 3,
  max_open_items: 8,
  max_age_hours: 72,
})

const PREFIX_SEGMENT = /^[A-Za-z0-9._-]+$/u

function metaDirFor(deskRoot, personPrefix = "") {
  if (typeof deskRoot !== "string" || !path.isAbsolute(deskRoot)) return null
  const segments = personPrefix === "" ? [] : String(personPrefix).split("/")
  if (!segments.every((segment) => PREFIX_SEGMENT.test(segment) && segment !== "." && segment !== "..")) return null
  return path.join(deskRoot, ...segments, "_meta")
}

function readJsonSafe(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"))
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

const positiveInt = (value, fallback, max = 10000) => (
  Number.isInteger(value) && value >= 1 && value <= max ? value : fallback
)

/**
 * Reads optional desk-level drain config from `_meta/friction-drain.json` (falling back to `autonomous_drain` in
 * `_meta/factory.json`). Missing or unreadable files yield safe defaults (`autonomous_drain: null`).
 */
export function readDrainConfig({ deskRoot, personPrefix = "" } = {}) {
  const meta = metaDirFor(deskRoot, personPrefix)
  const drain = meta === null ? null : readJsonSafe(path.join(meta, "friction-drain.json"))
  const factory = meta === null ? null : readJsonSafe(path.join(meta, "factory.json"))
  const autonomousDrain = typeof drain?.autonomous_drain === "boolean"
    ? drain.autonomous_drain
    : typeof factory?.autonomous_drain === "boolean"
      ? factory.autonomous_drain
      : null
  return {
    autonomous_drain: autonomousDrain,
    thresholds: {
      min_cluster_size: positiveInt(drain?.min_cluster_size, DEFAULT_DRAIN_THRESHOLDS.min_cluster_size, 100),
      max_open_items: positiveInt(drain?.max_open_items, DEFAULT_DRAIN_THRESHOLDS.max_open_items, 1000),
      max_age_hours: positiveInt(drain?.max_age_hours, DEFAULT_DRAIN_THRESHOLDS.max_age_hours, 24 * 365),
    },
  }
}

const isTruthyFlag = (value) => /^(1|true|yes)$/iu.test(String(value ?? "").trim())

/**
 * Whether an unattended/scheduled maintenance session is authorized to take improvement work without an interactive
 * operator present. Requires trusted maintenance opt-in rather than self-assertion:
 * - An explicit desk opt-out (`autonomous_drain: false` in `_meta/friction-drain.json` or `_meta/factory.json`) always wins.
 * - `DESK_AUTONOMOUS_DRAIN=1|true` in the maintenance environment authorizes autonomous claims unless opted out.
 * - Desk opt-in (`autonomous_drain: true`) authorizes autonomous claims when the caller also passes `autonomous: true`.
 * - Headless factory evaluator sessions (`DESK_FACTORY_HEADLESS`) are always refused by the caller/headless guard.
 */
export function isAutonomousDrainAuthorized({ deskRoot, personPrefix = "", env = process.env, autonomous = false } = {}) {
  const config = readDrainConfig({ deskRoot, personPrefix })
  if (config.autonomous_drain === false) return false
  if (isTruthyFlag(env?.DESK_AUTONOMOUS_DRAIN)) return true
  if (config.autonomous_drain === true && autonomous === true) return true
  return false
}


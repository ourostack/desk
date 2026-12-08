// Pure 3-way per-field frontmatter merge utility, adopting mdbase v0.3.0 concurrent-edit semantics.
//
// Each field merges independently under its declared strategy:
//   - "conflict": non-conflicting one-sided edits win; divergent two-sided edits report a conflict.
//   - "union": 3-way set merge over arrays — preserves concurrent additions without duplicates and
//     honours a deletion made on one side when the other side left that element alone.
//   - "max": takes the greater value (ISO timestamps, numbers, or strings).
//   - "min": takes the lesser value (ISO timestamps, numbers, or strings).

const VALID_STRATEGIES = new Set(["conflict", "union", "max", "min"])
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?)?$/u

/** Default per-field merge strategies for Desk task.md and track.md frontmatter. */
export const DESK_FRONTMATTER_MERGE_STRATEGIES = Object.freeze({
  schema_version: "max",
  created: "min",
  adopted_at: "min",
  updated: "max",
  status: "conflict",
  title: "conflict",
  track: "conflict",
  scope: "conflict",
  category: "conflict",
  cadence: "conflict",
  scheduledAt: "conflict",
  requester: "conflict",
  validator: "conflict",
  active_bridge: "conflict",
  planning_complete: "conflict",
  artifacts: "union",
  bridge_sessions: "union",
  operating_files: "union",
})

function canonicalKey(value) {
  if (value instanceof Date) return `date:${value.toISOString()}`
  if (value === null || typeof value !== "object") return `${typeof value}:${JSON.stringify(value)}`
  if (Array.isArray(value)) return `[${value.map(canonicalKey).join(",")}]`
  const keys = Object.keys(value).sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalKey(value[k])}`).join(",")}}`
}

function deepEqual(left, right) {
  return canonicalKey(left) === canonicalKey(right)
}

function numericSortKey(value) {
  if (value instanceof Date) return value.getTime()
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && ISO_TIMESTAMP.test(value)) {
    const parsed = Date.parse(value)
    if (!Number.isNaN(parsed)) return parsed
  }
  return null
}

function compareValues(left, right) {
  const ln = numericSortKey(left)
  const rn = numericSortKey(right)
  if (ln !== null && rn !== null) return ln < rn ? -1 : ln > rn ? 1 : 0
  const ls = String(left)
  const rs = String(right)
  return ls < rs ? -1 : ls > rs ? 1 : 0
}

function asArray(value) {
  if (value === undefined || value === null) return []
  return Array.isArray(value) ? value : [value]
}

// 3-way set merge over ordered lists: keeps items present in both sides (if in base), plus items newly added by either
// side, deduplicating by canonical value key while preserving deterministic order (theirs first, then ours' additions).
function mergeUnion(baseVal, oursVal, theirsVal) {
  const baseList = asArray(baseVal)
  const oursList = asArray(oursVal)
  const theirsList = asArray(theirsVal)

  const baseKeys = new Set(baseList.map(canonicalKey))
  const oursKeys = new Set(oursList.map(canonicalKey))
  const theirsKeys = new Set(theirsList.map(canonicalKey))

  const out = []
  const seen = new Set()
  const push = (item) => {
    const key = canonicalKey(item)
    if (seen.has(key)) return
    seen.add(key)
    out.push(item)
  }

  for (const item of theirsList) {
    const key = canonicalKey(item)
    // Keep if still in ours, or newly added by theirs (not in base).
    if (oursKeys.has(key) || !baseKeys.has(key)) push(item)
  }
  for (const item of oursList) {
    const key = canonicalKey(item)
    // Keep if still in theirs, or newly added by ours (not in base).
    if (theirsKeys.has(key) || !baseKeys.has(key)) push(item)
  }
  return out
}

function mergeExtreme(oursVal, theirsVal, pickMax) {
  if (oursVal === undefined) return theirsVal
  if (theirsVal === undefined) return oursVal
  const cmp = compareValues(oursVal, theirsVal)
  return pickMax ? (cmp >= 0 ? oursVal : theirsVal) : (cmp <= 0 ? oursVal : theirsVal)
}

/**
 * Performs a deterministic 3-way per-field merge of frontmatter objects.
 */
export function mergeFrontmatterThreeWay({
  base = {},
  ours = {},
  theirs = {},
  strategies = DESK_FRONTMATTER_MERGE_STRATEGIES,
} = {}) {
  const keys = new Set([...Object.keys(base), ...Object.keys(ours), ...Object.keys(theirs)])

  const merged = {}
  const conflicts = []
  const resolutions = {}

  for (const field of keys) {
    const b = Object.hasOwn(base, field) ? base[field] : undefined
    const o = Object.hasOwn(ours, field) ? ours[field] : undefined
    const t = Object.hasOwn(theirs, field) ? theirs[field] : undefined

    const strategy = strategies[field] ?? "conflict"
    if (!VALID_STRATEGIES.has(strategy)) {
      throw Object.assign(new Error(`frontmatter_merge: Pass a valid merge strategy: strategy ${JSON.stringify(strategy)} for field "${field}" must be one of conflict, union, max, min.`), { code: "frontmatter_merge_invalid_strategy" })
    }

    if (deepEqual(o, t)) {
      if (o !== undefined) merged[field] = o
      resolutions[field] = "same"
      continue
    }

    if (strategy === "union") {
      if (deepEqual(o, b)) {
        if (t !== undefined) merged[field] = t
        resolutions[field] = "theirs"
      } else if (deepEqual(t, b)) {
        if (o !== undefined) merged[field] = o
        resolutions[field] = "ours"
      } else {
        merged[field] = mergeUnion(b, o, t)
        resolutions[field] = "union"
      }
      continue
    }

    if (strategy === "max" || strategy === "min") {
      merged[field] = mergeExtreme(o, t, strategy === "max")
      resolutions[field] = strategy
      continue
    }

    if (deepEqual(o, b)) {
      if (t !== undefined) merged[field] = t
      resolutions[field] = "theirs"
    } else if (deepEqual(t, b)) {
      if (o !== undefined) merged[field] = o
      resolutions[field] = "ours"
    } else {
      if (t !== undefined) merged[field] = t
      conflicts.push({ field, strategy: "conflict", base: b, ours: o, theirs: t })
      resolutions[field] = "conflict"
    }
  }

  return { ok: conflicts.length === 0, merged, conflicts, resolutions }
}

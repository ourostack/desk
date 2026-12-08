// Optimistic concurrency checks (expected_hash / expected_mtime) for Desk file writes,
// adapted from SilverBullet `sb fs` and Mempipe revision-guarded updates.

import { createHash } from "node:crypto"
import { promises as fs } from "node:fs"

const HEX_HASH = /^[0-9a-f]{7,64}$/iu

/**
 * Returns the file's current revision `{ hash, mtime_ms }` (full lowercase SHA-256 hex digest
 * and integer epoch milliseconds), or `null` when the file does not exist.
 */
export async function fileRevision(filePath) {
  let bytes
  let stat
  try {
    ;[bytes, stat] = await Promise.all([fs.readFile(filePath), fs.stat(filePath)])
  } catch (error) {
    if (error?.code === "ENOENT") return null
    throw error
  }
  return {
    hash: createHash("sha256").update(bytes).digest("hex"),
    mtime_ms: Math.trunc(stat.mtimeMs),
  }
}

/**
 * Validates optional `expected_hash` and `expected_mtime` inputs before checking a file.
 * Returns normalized `{ hash, mtime_ms }` (each `undefined` when omitted).
 */
export function parseExpectedRevision({ tool, expectedHash, expectedMtime }) {
  let hash
  if (expectedHash !== undefined) {
    if (typeof expectedHash !== "string" || !HEX_HASH.test(expectedHash.trim())) {
      throw Object.assign(new Error(`${tool}: Pass \`expected_hash\` as a 7-64 character hex SHA-256 string: got ${JSON.stringify(expectedHash)}, so nothing was changed.`), { code: "invalid_expected_hash" })
    }
    hash = expectedHash.trim().toLowerCase()
  }

  let mtimeMs
  if (expectedMtime !== undefined) {
    if (typeof expectedMtime !== "number" || !Number.isFinite(expectedMtime) || expectedMtime < 0) {
      throw Object.assign(new Error(`${tool}: Pass \`expected_mtime\` as a non-negative epoch millisecond number: got ${JSON.stringify(expectedMtime)}, so nothing was changed.`), { code: "invalid_expected_mtime" })
    }
    mtimeMs = Math.trunc(expectedMtime)
  }

  return { hash, mtime_ms: mtimeMs }
}

/**
 * Compares normalized `{ hash, mtime_ms }` expectations against the actual file revision on disk.
 * Throws a structured revision conflict error (`revision_conflict`) when the file changed
 * or disappeared since the caller last read it.
 */
export function assertExpectedRevision({ tool, target, expected, actual }) {
  if (expected.hash === undefined && expected.mtime_ms === undefined) return
  if (actual === null) {
    throw Object.assign(new Error(`${tool}: Check whether ${target} exists before retrying: expected an existing revision (${formatExpected(expected)}), but the file does not exist on disk, so nothing was written.`), { code: "revision_conflict" })
  }

  const mismatches = []
  if (expected.hash !== undefined && !actual.hash.startsWith(expected.hash)) {
    mismatches.push(`expected_hash ${expected.hash} != actual ${actual.hash}`)
  }
  if (expected.mtime_ms !== undefined && Math.abs(actual.mtime_ms - expected.mtime_ms) > 1) {
    mismatches.push(`expected_mtime ${expected.mtime_ms} != actual ${actual.mtime_ms}`)
  }
  if (mismatches.length === 0) return

  throw Object.assign(new Error(`${tool}: Read ${target} again before retrying: concurrent edit detected (${mismatches.join("; ")}; current hash ${actual.hash}, mtime_ms ${actual.mtime_ms}), so nothing was written.`), { code: "revision_conflict", actual })
}

function formatExpected(expected) {
  const parts = []
  if (expected.hash !== undefined) parts.push(`hash ${expected.hash}`)
  if (expected.mtime_ms !== undefined) parts.push(`mtime_ms ${expected.mtime_ms}`)
  return parts.join(", ")
}

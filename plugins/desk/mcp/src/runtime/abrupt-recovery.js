// Verifiable Shepherd host-release receipt verifier (`shepherd-ed25519-v1`) for Desk abrupt-loss lease recovery.
// Zero external dependencies (Node built-in `node:crypto` only), never auto-generates keys, never trusts caller-typed
// flags or inline public keys, and requires both `hostRelease: "released"` and `loss: "verified"` for `kind: "abrupt"`.
import { createHash, createPublicKey, timingSafeEqual, verify as verifySignature } from "node:crypto"
import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs"
import * as path from "node:path"

export const SHEPHERD_RECEIPT_SCHEMA_VERSION = 1
export const SHEPHERD_PROVENANCE_SCHEME = "shepherd-ed25519-v1"

const RECEIPT_KINDS = new Set(["abrupt", "planned"])
const HOST_RELEASE_VALUES = new Set(["released", "incomplete", "unknown"])
const LOSS_STATES = new Set(["verified", "alive", "explicit-stop", "stopped", "missing-heartbeat", "unknown"])
const PROVENANCE_KEYS = new Set(["scheme", "keyId", "digest", "signature"])
const CARD_RE = /^[^/\s]+\/[^/\s]+$/u
const LEASE_TOKEN_RE = /^[0-9a-f]{40}$/u
const SHA256_HEX_RE = /^[0-9a-f]{64}$/u
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/u
const STRICT_ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/u
/* istanbul ignore next -- POSIX defines O_NOFOLLOW; Windows falls back to 0 + lstatSync */
const DEFAULT_NO_FOLLOW = fsConstants.O_NOFOLLOW ?? 0

const isPlainObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value)
const isExactTrimmed = (value) => typeof value === "string" && value.length > 0 && value.trim() === value
const isPositiveInt = (value) => Number.isInteger(value) && value > 0
const sha256Hex = (text) => createHash("sha256").update(text, "utf8").digest("hex")
const timingSafeHexEqual = (a, b) => timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"))

function parseStrictIsoUtc(value) {
  if (typeof value !== "string" || !STRICT_ISO_UTC_RE.test(value)) return null
  const ms = Date.parse(value)
  if (!Number.isFinite(ms)) return null
  const normalized = value.length === 20 ? `${value.slice(0, 19)}.000Z` : value
  return new Date(ms).toISOString() === normalized ? ms : null
}

/** Deterministic compact JSON with recursive lexicographically sorted keys, matching Shepherd's `canonicalJson`. */
export function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((item) => (item === undefined ? "null" : canonicalJson(item))).join(",")}]`
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`
}

function readRegularFileNoFollow(resolved, label, errorCode, noFollow) {
  if (noFollow === 0) {
    try {
      if (lstatSync(resolved).isSymbolicLink()) {
        return { ok: false, code: errorCode, detail: `${label} ${resolved} must be a regular file, not a symlink or directory` }
      }
    } catch (error) {
      return { ok: false, code: errorCode, detail: `${label} ${resolved} cannot be read (${error.code})` }
    }
  }
  let fd
  try {
    fd = openSync(resolved, fsConstants.O_RDONLY | noFollow)
  } catch (error) {
    if (error.code === "ELOOP") {
      return { ok: false, code: errorCode, detail: `${label} ${resolved} must be a regular file, not a symlink or directory` }
    }
    return { ok: false, code: errorCode, detail: `${label} ${resolved} cannot be read (${error.code})` }
  }
  try {
    if (!fstatSync(fd).isFile()) {
      return { ok: false, code: errorCode, detail: `${label} ${resolved} must be a regular file, not a symlink or directory` }
    }
    return { ok: true, text: readFileSync(fd, "utf8") }
  } finally {
    closeSync(fd)
  }
}

function validateEd25519PublicKeyPem(pem, sourceLabel) {
  if (typeof pem !== "string" || pem.trim() === "") {
    return { ok: false, code: "receipt_untrusted", detail: `${sourceLabel} is empty` }
  }
  try {
    const keyObj = createPublicKey(pem)
    if (keyObj.asymmetricKeyType !== "ed25519") {
      return { ok: false, code: "receipt_untrusted", detail: `${sourceLabel} is not an Ed25519 public key` }
    }
  } catch (error) {
    return { ok: false, code: "receipt_untrusted", detail: `${sourceLabel} is not a valid PEM public key (${error.message})` }
  }
  return { ok: true, publicKeyPem: pem, keyId: sha256Hex(pem) }
}

/** Read-only load of a trusted Shepherd Ed25519 public key file (rejects symlinks via O_NOFOLLOW; never creates keys). */
export function loadTrustedPublicKey(publicKeyPath, { noFollow = DEFAULT_NO_FOLLOW } = {}) {
  if (typeof publicKeyPath !== "string" || publicKeyPath.trim() === "") {
    return { ok: false, code: "receipt_untrusted", detail: "trusted Shepherd public key path is missing" }
  }
  const resolved = path.resolve(publicKeyPath.trim())
  const read = readRegularFileNoFollow(resolved, "trusted Shepherd public key", "receipt_untrusted", noFollow)
  if (!read.ok) return read
  const checked = validateEd25519PublicKeyPem(read.text, resolved)
  if (!checked.ok) return checked
  return { ...checked, publicKeyPath: resolved }
}

/** Loads one or more pinned Shepherd Ed25519 public keys (each an inline PEM string or regular file path) into a Map keyed by keyId. */
export function loadTrustedPublicKeySet(entries) {
  if (!Array.isArray(entries) || entries.length === 0) {
    return { ok: false, code: "recovery_public_key_required", detail: 'abrupt-loss recovery verification requires pinned Shepherd Ed25519 key(s) in "recoveryPublicKeys" of keepers.json' }
  }
  const keys = new Map()
  for (const entry of entries) {
    if (typeof entry !== "string" || entry.trim() === "") {
      return { ok: false, code: "receipt_untrusted", detail: "recoveryPublicKeys contains an empty or non-string entry" }
    }
    const loaded = entry.includes("-----BEGIN ")
      ? validateEd25519PublicKeyPem(entry, "recoveryPublicKeys entry")
      : loadTrustedPublicKey(entry)
    if (!loaded.ok) return loaded
    keys.set(loaded.keyId, loaded)
  }
  return { ok: true, keys }
}

/** Reads a Shepherd receipt from an object or a regular JSON file path (rejects symlinks via O_NOFOLLOW). */
export function readReceiptInput(receiptOrPath, { noFollow = DEFAULT_NO_FOLLOW } = {}) {
  if (isPlainObject(receiptOrPath)) return { ok: true, receipt: receiptOrPath, receiptPath: null }
  if (typeof receiptOrPath !== "string" || receiptOrPath.trim() === "") {
    return { ok: false, code: "receipt_invalid", detail: "host-release receipt is missing; pass --receipt <file> emitted by Shepherd" }
  }
  const resolved = path.resolve(receiptOrPath.trim())
  const read = readRegularFileNoFollow(resolved, "host-release receipt", "receipt_invalid", noFollow)
  if (!read.ok) return read
  let parsed
  try {
    parsed = JSON.parse(read.text)
  } catch (error) {
    return { ok: false, code: "receipt_invalid", detail: `host-release receipt ${resolved} is not valid JSON (${error.message})` }
  }
  if (!isPlainObject(parsed)) {
    return { ok: false, code: "receipt_invalid", detail: `host-release receipt ${resolved} must contain a JSON object` }
  }
  return { ok: true, receipt: parsed, receiptPath: resolved }
}

/**
 * Verifies a Shepherd abrupt host-release receipt's schema, Ed25519 signature under a pinned trusted key,
 * canonical payload digest, exact scope/generation/schedule bindings, and strict abrupt-loss admissibility
 * (`hostRelease === "released"` AND `loss === "verified"`, rejecting `"unknown"`, `"stopped"`,
 * `"explicit-stop"`, `"missing-heartbeat"`, and `"alive"` even on validly signed receipts).
 */
export function verifyReceiptIntegrity(raw, {
  trustedKeys,
  expectedCard,
  expectedLeaseToken,
  expectedSessionId,
  expectedHost,
  expectedSchedule,
  requireScheduleMatch = true,
  claimedAt,
  now,
}) {
  const fail = (code, detail) => ({ ok: false, code, detail })
  if (!isPlainObject(raw)) return fail("receipt_invalid", "host-release receipt must be a JSON object")
  if (raw.schemaVersion !== SHEPHERD_RECEIPT_SCHEMA_VERSION) {
    return fail("receipt_invalid", `unsupported receipt schemaVersion ${String(raw.schemaVersion)}`)
  }
  if (!RECEIPT_KINDS.has(raw.kind)) return fail("receipt_invalid", `unsupported receipt kind ${String(raw.kind)}`)
  if (!isExactTrimmed(raw.sessionId)) return fail("receipt_invalid", "receipt.sessionId must be a trimmed non-empty string")
  if (!isExactTrimmed(raw.host)) return fail("receipt_invalid", "receipt.host must be a trimmed non-empty string")
  if (!HOST_RELEASE_VALUES.has(raw.hostRelease)) return fail("receipt_invalid", `invalid receipt.hostRelease ${String(raw.hostRelease)}`)
  if (!LOSS_STATES.has(raw.loss)) return fail("receipt_invalid", `invalid receipt.loss ${String(raw.loss)}`)
  if (typeof raw.descendantsChecked !== "boolean" || typeof raw.descendantsGone !== "boolean") {
    return fail("receipt_invalid", "receipt.descendantsChecked and receipt.descendantsGone must be booleans")
  }
  if (!Array.isArray(raw.livePids) || !raw.livePids.every(isPositiveInt)) {
    return fail("receipt_invalid", "receipt.livePids must be an array of positive integers")
  }
  if (!isExactTrimmed(raw.reasonCode) || typeof raw.reason !== "string") {
    return fail("receipt_invalid", "receipt must include trimmed reasonCode and string reason")
  }
  if (raw.pid !== null && !isPositiveInt(raw.pid)) return fail("receipt_invalid", "receipt.pid must be a positive integer or null")
  if (raw.processGroup !== null && !isPositiveInt(raw.processGroup)) {
    return fail("receipt_invalid", "receipt.processGroup must be a positive integer or null")
  }
  if (raw.processStartedAt !== null && parseStrictIsoUtc(raw.processStartedAt) === null) {
    return fail("receipt_invalid", "receipt.processStartedAt must be a strict ISO-8601 UTC timestamp or null")
  }
  if (raw.processStartRaw !== undefined && (typeof raw.processStartRaw !== "string" || raw.processStartRaw.trim() === "")) {
    return fail("receipt_invalid", "receipt.processStartRaw must be a non-empty string when present")
  }
  const observedMs = parseStrictIsoUtc(raw.observedAt)
  if (observedMs === null) return fail("receipt_invalid", "receipt.observedAt must be a strict ISO-8601 UTC timestamp")
  if (!isExactTrimmed(raw.card) || !CARD_RE.test(raw.card)) {
    return fail("receipt_invalid", "receipt.card must be a trimmed <track>/<task> string")
  }
  if (!isExactTrimmed(raw.leaseToken) || !LEASE_TOKEN_RE.test(raw.leaseToken)) {
    return fail("receipt_invalid", "receipt.leaseToken must be a 40-hex lowercase commit SHA")
  }
  if (raw.schedule !== undefined && raw.schedule !== null && !isExactTrimmed(raw.schedule)) {
    return fail("receipt_invalid", "receipt.schedule must be a trimmed non-empty string when present")
  }

  // Provenance structure, canonical digest, pinned keyId match, and real Ed25519 signature verification.
  const prov = raw.provenance
  if (
    !isPlainObject(prov) ||
    Object.keys(prov).some((k) => !PROVENANCE_KEYS.has(k)) ||
    prov.scheme !== SHEPHERD_PROVENANCE_SCHEME ||
    typeof prov.keyId !== "string" ||
    !SHA256_HEX_RE.test(prov.keyId) ||
    typeof prov.digest !== "string" ||
    !SHA256_HEX_RE.test(prov.digest) ||
    typeof prov.signature !== "string" ||
    !BASE64URL_RE.test(prov.signature)
  ) {
    return fail("receipt_untrusted", `receipt lacks valid ${SHEPHERD_PROVENANCE_SCHEME} provenance; unsigned or caller-typed receipts are rejected`)
  }
  const sigBuf = Buffer.from(prov.signature, "base64url")
  if (sigBuf.length !== 64 || sigBuf.toString("base64url") !== prov.signature) {
    return fail("receipt_tampered", "receipt provenance signature is not a valid 64-byte base64url Ed25519 signature")
  }

  const { provenance: _ignored, ...payload } = raw
  const canonical = canonicalJson(payload)
  const actualDigest = sha256Hex(canonical)
  if (!timingSafeHexEqual(actualDigest, prov.digest)) {
    return fail("receipt_tampered", "receipt payload digest disagrees with signed provenance digest")
  }

  let matchedKey = null
  if (trustedKeys instanceof Map) {
    for (const candidate of trustedKeys.values()) {
      if (timingSafeHexEqual(prov.keyId, candidate.keyId)) {
        matchedKey = candidate
        break
      }
    }
  }
  if (!matchedKey) {
    return fail("receipt_untrusted", `receipt keyId (${prov.keyId.slice(0, 12)}) does not match any trusted Shepherd recovery public key`)
  }
  if (!verifySignature(null, Buffer.from(canonical, "utf8"), matchedKey.publicKeyPem, sigBuf)) {
    return fail("receipt_tampered", "receipt Ed25519 signature does not verify under the trusted Shepherd recovery public key")
  }

  // Exact kind, scope, generation, and schedule bindings.
  if (raw.kind !== "abrupt") {
    return fail("receipt_kind_mismatch", `abrupt-loss recovery requires receipt kind "abrupt", got "${raw.kind}"`)
  }
  if (raw.card !== expectedCard) {
    return fail("receipt_scope_mismatch", `receipt card "${raw.card}" does not match target card "${expectedCard}"`)
  }
  if (raw.leaseToken !== expectedLeaseToken) {
    return fail("receipt_scope_mismatch", `receipt leaseToken ${raw.leaseToken.slice(0, 12)} does not match live leaseToken ${expectedLeaseToken.slice(0, 12)}`)
  }
  if (raw.sessionId !== expectedSessionId) {
    return fail("receipt_scope_mismatch", `receipt sessionId "${raw.sessionId}" does not match active lease owner "${expectedSessionId}"`)
  }
  if (raw.host !== expectedHost) {
    return fail("receipt_scope_mismatch", `receipt host "${raw.host}" does not match active lease host "${expectedHost}"`)
  }
  const hasReceiptSchedule = raw.schedule !== undefined && raw.schedule !== null
  if (hasReceiptSchedule) {
    if (expectedSchedule !== raw.schedule) {
      return fail("receipt_scope_mismatch", `receipt is pinned to schedule "${raw.schedule}", not "${expectedSchedule ?? "unspecified"}"`)
    }
  } else if (requireScheduleMatch && expectedSchedule !== undefined) {
    return fail("receipt_scope_mismatch", `receipt has no schedule binding, expected "${expectedSchedule}"`)
  }

  // Strict factual & admissibility invariants (rejects loss !== "verified" even with valid signature + hostRelease === "released").
  if (raw.hostRelease !== "released") {
    return fail("host_release_unverified", `receipt hostRelease is "${raw.hostRelease}", not "released" (${raw.reasonCode})`)
  }
  if (raw.loss !== "verified") {
    return fail("abrupt_loss_unverified", `receipt loss is "${raw.loss}", not "verified" (${raw.reasonCode}); abrupt takeover stays held`)
  }
  if (!raw.descendantsChecked || !raw.descendantsGone || raw.livePids.length > 0) {
    return fail("descendants_not_released", "receipt does not confirm descendantsChecked=true, descendantsGone=true, and empty livePids")
  }
  // Matches Shepherd v0.21.21 verifyHostReleaseReceipt: positive pid and strict ISO-8601 UTC processStartedAt required;
  // processGroup is already validated above as either a positive integer (when PGID was captured) or null (when Shepherd ran with --pid only or on Windows).
  if (!isPositiveInt(raw.pid) || parseStrictIsoUtc(raw.processStartedAt) === null) {
    return fail("writer_identity_unverified", "receipt must record positive pid and strict ISO-8601 UTC processStartedAt")
  }

  // Monotonic non-future observation bound against predecessor claim start time.
  if (!Number.isFinite(now) || observedMs > now) {
    return fail("receipt_future_timestamp", `receipt observedAt (${raw.observedAt}) is in the future or comparison time is invalid`)
  }
  const claimedMs = typeof claimedAt === "string" ? Date.parse(claimedAt) : NaN
  if (!Number.isFinite(claimedMs) || observedMs < claimedMs) {
    return fail("receipt_pre_claim_timestamp", `receipt observedAt (${raw.observedAt}) predates or cannot be ordered against predecessor claim time (${claimedAt ?? "missing"})`)
  }

  return { ok: true, receipt: raw, keyId: prov.keyId, digest: actualDigest, observedMs }
}

/**
 * Full cryptographic and semantic verification of a Shepherd `v0.21.21` Ed25519 abrupt-loss host-release receipt
 * against an explicit trusted public key file (or validated PEM string) and exact active lease scope.
 */
export function verifyShepherdAbruptReceipt({
  receipt,
  publicKeyPath,
  publicKeyPem,
  expectedCard,
  expectedLeaseToken,
  expectedSessionId,
  expectedHost,
  expectedSchedule,
  claimedAt,
  now,
}) {
  const loadedReceipt = readReceiptInput(receipt)
  if (!loadedReceipt.ok) return loadedReceipt

  let trustedPublicKey
  if (publicKeyPath !== undefined && publicKeyPath !== null) {
    trustedPublicKey = loadTrustedPublicKey(publicKeyPath)
  } else if (publicKeyPem !== undefined && publicKeyPem !== null) {
    trustedPublicKey = validateEd25519PublicKeyPem(publicKeyPem, "publicKeyPem")
  } else {
    return {
      ok: false,
      code: "receipt_untrusted",
      detail: "a trusted Shepherd Ed25519 public key is required via --public-key <file>",
    }
  }
  if (!trustedPublicKey.ok) return trustedPublicKey

  const verified = verifyReceiptIntegrity(loadedReceipt.receipt, {
    trustedKeys: new Map([[trustedPublicKey.keyId, trustedPublicKey]]),
    expectedCard,
    expectedLeaseToken,
    expectedSessionId,
    expectedHost,
    expectedSchedule,
    requireScheduleMatch: true,
    claimedAt,
    now,
  })
  if (!verified.ok) return verified
  return { ...verified, receiptPath: loadedReceipt.receiptPath, trustedKey: trustedPublicKey }
}

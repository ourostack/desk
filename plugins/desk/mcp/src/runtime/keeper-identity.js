// A keeper's identity: an Ed25519 key pair whose private half stays in a 0600 file outside Git and outside every output. A peer pins the public
// half in keepers.json, so a heartbeat counts only if that key signed it; a host name, a commit author or a timestamp alone proves nothing.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto"
import { chmodSync, closeSync, lstatSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs"
import * as path from "node:path"

const HEARTBEAT_CONTEXT = "desk-keeper-heartbeat-v1"
/** The context a heartbeat is signed for: the protocol tag, plus the deployment's configured `context` when it has one. */
const contextOf = (configured) => (typeof configured === "string" && configured ? `${HEARTBEAT_CONTEXT}:${configured}` : HEARTBEAT_CONTEXT)
const KEY_FILE = "private.pem"
const posix = process.platform !== "win32"

const invalid = (message) => ({ keeperIdentityInvalid: message })
const describe = (privateKey) => {
  const der = createPublicKey(privateKey).export({ type: "spki", format: "der" })
  return { publicKey: der.toString("base64"), fingerprint: `SHA256:${createHash("sha256").update(der).digest("base64").replace(/=+$/u, "")}` }
}

/** Checks the identity folder before anything touches it: absent is fine, a link, a file or a folder others can reach is not. */
function checkDir(dir) {
  let st
  try { st = lstatSync(dir) } catch (error) {
    if (error?.code === "ENOENT") return false
    throw invalid(`${dir} cannot be inspected (${error.code})`)
  }
  if (!st.isDirectory()) throw invalid(`${dir} is not a real folder (a link or file is refused)`)
  if (posix && (st.mode & 0o077) !== 0) throw invalid(`${dir} is accessible to others; it must be 700`)
  return true
}

/** Reads the identity in `dir`; null when there is none, a thrown `{keeperIdentityInvalid}` when what is there is unsafe or unusable. */
export function loadIdentity(dir) {
  if (!checkDir(dir)) return null
  const file = path.join(dir, KEY_FILE)
  let st
  try { st = lstatSync(file) } catch (error) {
    /* istanbul ignore else -- defensive: the folder was just checked, so only a race can make its key file uninspectable. */
    if (error.code === "ENOENT") return null
    /* istanbul ignore next -- see above. */
    throw invalid(`${file} cannot be inspected (${error.code})`)
  }
  if (!st.isFile()) throw invalid(`${file} is not a regular file`)
  if (posix && (st.mode & 0o077) !== 0) throw invalid(`${file} is readable by others (mode ${(st.mode & 0o777).toString(8)}); it must be 600`)
  let privateKey
  try { privateKey = createPrivateKey(readFileSync(file, "utf8")) } catch (error) { throw invalid(`${file} is not a usable ed25519 private key (${error.message})`) }
  if (privateKey.asymmetricKeyType !== "ed25519") throw invalid(`${file} is not a usable ed25519 private key (it is ${privateKey.asymmetricKeyType})`)
  return { privateKey, ...describe(privateKey) }
}

/** Creates the identity when `dir` has none and leaves an existing one untouched, so it is safe to repeat. */
export function ensureIdentity(dir) {
  const existing = loadIdentity(dir)
  if (existing) return { created: false, ...describePublic(existing) }
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
  checkDir(dir) // a link made between the check above and now is still refused, before the key is written
  const { privateKey } = generateKeyPairSync("ed25519")
  const fd = openSync(path.join(dir, KEY_FILE), "wx", 0o600) // wx: never replaces a key another run just made
  try { writeSync(fd, privateKey.export({ type: "pkcs8", format: "pem" })) } finally { closeSync(fd) }
  return { created: true, ...describe(privateKey) }
}

const describePublic = ({ publicKey, fingerprint }) => ({ publicKey, fingerprint })

const signedBytes = ({ context, host, at }) => Buffer.from(JSON.stringify([context, host, at]))

/** The heartbeat a keeper publishes: host, time and context, signed by its own key. */
export function signHeartbeat({ identity, host, now, context }) {
  const body = { v: 1, host, at: new Date(now).toISOString(), context: contextOf(context) }
  return `${JSON.stringify({ ...body, sig: sign(null, signedBytes(body), identity.privateKey).toString("base64") })}\n`
}

/** The one form a public key has however it was written (whitespace, padding), so equal keys compare equal; null when it is not an ed25519 key. */
export const canonicalKey = (publicKey) => pinnedKey(publicKey)?.export({ type: "spki", format: "der" }).toString("base64") ?? null

/** The pinned public key as a key object, or null when the pin is missing or not an ed25519 SPKI key. */
function pinnedKey(publicKey) {
  if (typeof publicKey !== "string") return null
  try {
    const key = createPublicKey({ key: Buffer.from(publicKey, "base64"), format: "der", type: "spki" })
    return key.asymmetricKeyType === "ed25519" ? key : null
  } catch { return null }
}

/** Whether `raw` is a heartbeat for `host` signed by the pinned key: `{ ok: true, at }`, or `{ ok: false, reason }`. */
export function verifyHeartbeat({ raw, host, publicKey, context }) {
  const key = pinnedKey(publicKey)
  if (!key) return { ok: false, reason: publicKey === undefined ? "no public key is pinned for this peer" : "the pinned public key is not a valid ed25519 key" }
  let body
  try { body = JSON.parse(raw) } catch { return { ok: false, reason: "the heartbeat is not valid JSON" } }
  if (body?.v !== 1 || typeof body.context !== "string" || !body.context.startsWith(HEARTBEAT_CONTEXT)) return { ok: false, reason: "the heartbeat is not a signed Desk keeper heartbeat" }
  if (body.context !== contextOf(context)) return { ok: false, reason: "the heartbeat is signed for a different keeper context than this config names" }
  if (body.host !== host) return { ok: false, reason: `the heartbeat names ${String(body.host)}, not ${host}` }
  const at = Date.parse(body.at)
  if (typeof body.at !== "string" || !Number.isFinite(at)) return { ok: false, reason: "the heartbeat has no valid time" }
  let good = false
  /* istanbul ignore next -- defensive: verify refuses a malformed signature by returning false; a throw would still read as unverifiable. */
  try { good = typeof body.sig === "string" && verify(null, signedBytes(body), key, Buffer.from(body.sig, "base64")) } catch { /* unverifiable */ }
  return good ? { ok: true, at } : { ok: false, reason: `the heartbeat is not signed by the key pinned for ${host}` }
}

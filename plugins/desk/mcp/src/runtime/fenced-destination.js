// Opt-in disposable fenced Git destination with atomic destination-side (generation, operationId, target effect)
// binding and a real readback producer for Desk planned handoffs (`leases.js`).
// Scoped strictly to one disposable local bare Git repository: installs repo-local hooks and manifest inside that
// destination directory only, never touches global Git hooks or `~/.gitconfig`, and makes no claims for hosted GitHub.
// See docs/keep-the-work-moving.md.
import { spawnSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { accessSync, chmodSync, constants as fsConstants, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { renameWithRetry } from "../util/rename-retry.js"
import { readKeeperConfig } from "./keepers.js"
import { assertNotRealStateUnderTest } from "./test-state-guard.js"

export const FENCE_MANIFEST_FILE = "desk-fenced-destination.json"
export const FENCE_MANIFEST_KIND = "desk-fenced-git-destination"
export const EFFECT_RECEIPT_KIND = "desk-fenced-effect-receipt"
export const EFFECT_REF_PREFIX = "refs/desk-effects/"
export const FENCE_REF_PREFIX = "refs/desk-fences/"
export const ZERO_OID = "0000000000000000000000000000000000000000"

const LEASE_REF_PREFIX = "refs/leases/"
const OID_RE = /^[0-9a-f]{40,64}$/u
const TARGET_REF_SEGMENT = /^(?!\.\.?$)(?!\.)(?!.*\.\.)(?!.*\.lock$)[A-Za-z0-9._-]+$/u
const REMOTE_URL_SCHEME = /^(?:[a-z][a-z0-9+.-]*:\/\/|[^/\\:]+:)/iu
const TRANSIENT_LOCK_RE = /cannot lock ref|unable to create '.*\.lock'|is at [0-9a-f]+ but expected|failed to lock|reference already exists|ref_cas_mismatch/iu
const REJECT_CODE_RE = /desk-fenced-destination:\s*rejected\s*\[([a-z0-9_]+)\]\s*([^\r\n]*)/iu
const MAX_SYNC_ATTEMPTS = 24

const sha256 = (value) => createHash("sha256").update(String(value)).digest("hex")
const isPlainObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value)
const nonEmptyTrimmed = (value) => (typeof value === "string" && value.trim() !== "" ? value.trim() : null)
const isExactTrimmed = (value) => typeof value === "string" && value.length > 0 && value.trim() === value
const firstLine = (text) => String(text).trim().split(/\r?\n/u)[0]
const gitFailure = (run, fallback) => firstLine(run.stderr) || run.error?.message || fallback

/** Deterministic Git lease ref matching `leases.js`. */
function cardLeaseRef(card) {
  return `${LEASE_REF_PREFIX}${sha256(card)}`
}

/** Deterministic create-only receipt ref for `(card, operationId)` inside a fenced destination. */
export function effectRef(card, operationId) {
  return `${EFFECT_REF_PREFIX}${sha256(card)}/${sha256(operationId)}`
}

/** Deterministic per-card fence chain ref inside a fenced destination. */
export function fenceRef(card) {
  return `${FENCE_REF_PREFIX}${sha256(card)}`
}

function buildHookShim(hookName) {
  return [
    "#!/bin/sh",
    "set -eu",
    "unset NODE_OPTIONS",
    'HOOK_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)',
    "NODE_BIN=$(command -v node 2>/dev/null || true)",
    'if [ -z "$NODE_BIN" ] && [ -x /opt/homebrew/opt/node@22/bin/node ]; then NODE_BIN=/opt/homebrew/opt/node@22/bin/node; fi',
    'if [ -z "$NODE_BIN" ] && [ -x /opt/homebrew/bin/node ]; then NODE_BIN=/opt/homebrew/bin/node; fi',
    'if [ -z "$NODE_BIN" ] && [ -x /usr/local/bin/node ]; then NODE_BIN=/usr/local/bin/node; fi',
    'if [ -z "$NODE_BIN" ]; then echo "desk-fenced-destination: rejected [node_missing] node executable not found on PATH" >&2; exit 1; fi',
    `exec "$NODE_BIN" "$HOOK_DIR/desk-fence-gate.mjs" ${hookName} "$@"`,
    "",
  ].join("\n")
}

// Self-contained zero-dependency Node ESM gate script installed strictly inside `<dest.git>/hooks/desk-fence-gate.mjs`.
// Runs on both `pre-receive` (while incoming objects are still in Git quarantine) and `reference-transaction prepared`
// (while Git holds all ref `.lock` files, aborting partial or non-atomic updates with zero target or receipt mutation).
const FENCE_GATE_SCRIPT = `// Repo-local Desk fenced destination receive gate (disposable synthetic state only).
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { lstatSync, readFileSync } from "node:fs"
import * as path from "node:path"
import { fileURLToPath } from "node:url"

const ZERO = "0000000000000000000000000000000000000000"
const OID = /^[0-9a-f]{40,64}$/u
const sha = (v) => createHash("sha256").update(String(v)).digest("hex")
const isObj = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v)
const exact = (v) => typeof v === "string" && v.length > 0 && v.trim() === v
const reject = (code, detail) => {
  const line = "desk-fenced-destination: rejected [" + code + "] " + detail + "\\n"
  process.stderr.write(line)
  process.exit(1)
}

const hook = process.argv[2]
const phase = process.argv[3]
if (hook === "reference-transaction" && phase !== "prepared") process.exit(0)
if (hook !== "pre-receive" && hook !== "reference-transaction") reject("invalid_hook_mode", "unsupported hook invocation")

const destGitDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const readStdin = async () => {
  process.stdin.setEncoding("utf8")
  let text = ""
  for await (const chunk of process.stdin) text += chunk
  return text
}
const rawInput = await readStdin()
const lines = rawInput.split(/\\r?\\n/u).map((l) => l.trim()).filter(Boolean)
if (lines.length === 0) process.exit(0)

const updates = []
for (const line of lines) {
  const parts = line.split(/\\s+/u)
  if (parts.length !== 3 || !OID.test(parts[0]) || !OID.test(parts[1]) || !parts[2]) {
    reject("malformed_hook_input", "unrecognized ref update line")
  }
  updates.push({ oldOid: parts[0], newOid: parts[1], refName: parts[2] })
}

const manifestPath = path.join(destGitDir, "desk-fenced-destination.json")
let manifest
try {
  if (!lstatSync(manifestPath).isFile()) reject("manifest_invalid", "destination manifest is not a regular file")
  manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
} catch (err) {
  reject("manifest_invalid", "destination manifest cannot be read (" + (err?.message ?? String(err)) + ")")
}
if (
  !isObj(manifest) ||
  manifest.schemaVersion !== 1 ||
  manifest.kind !== "desk-fenced-git-destination" ||
  !exact(manifest.destinationId) ||
  !exact(manifest.card) ||
  !exact(manifest.authorityGitDir) ||
  !Array.isArray(manifest.targetRefs) ||
  manifest.targetRefs.length === 0
) {
  reject("manifest_invalid", "destination manifest is malformed")
}
if (path.resolve(manifest.authorityGitDir) === destGitDir) {
  reject("manifest_invalid", "fenced destination must be separate from its lease authority")
}

const buildEnv = (gitDir, preserveQuarantine) => {
  const out = {}
  for (const [k, v] of Object.entries(process.env)) {
    const upper = k.toUpperCase()
    if (upper.startsWith("GIT_")) {
      if (preserveQuarantine && (upper === "GIT_OBJECT_DIRECTORY" || upper === "GIT_ALTERNATE_OBJECT_DIRECTORIES")) out[upper] = v
      continue
    }
    out[k] = v
  }
  out.GIT_DIR = gitDir
  out.GIT_TERMINAL_PROMPT = "0"
  out.LC_ALL = "C"
  return out
}
const destEnv = buildEnv(destGitDir, true)
const authEnv = buildEnv(manifest.authorityGitDir, false)
const runGit = (gitDir, env, args) => spawnSync("git", ["--git-dir", gitDir, ...args], { encoding: "utf8", env, timeout: 20_000, windowsHide: true })
const liveRef = (gitDir, env, ref) => {
  const r = runGit(gitDir, env, ["rev-parse", "--verify", "--quiet", ref])
  return r.status === 0 ? r.stdout.trim() : null
}
const readJsonBlob = (gitDir, env, oid, file) => {
  const r = runGit(gitDir, env, ["cat-file", "-p", oid + ":" + file])
  if (r.status !== 0) return null
  try { return JSON.parse(r.stdout) } catch { return null }
}
const parentsOf = (gitDir, env, oid) => {
  const r = runGit(gitDir, env, ["rev-list", "--parents", "-n", "1", oid])
  if (r.status !== 0) return null
  const parts = r.stdout.trim().split(/\\s+/u)
  return parts[0] === oid ? parts.slice(1) : null
}
const isAncestor = (gitDir, env, anc, desc) => runGit(gitDir, env, ["merge-base", "--is-ancestor", anc, desc]).status === 0
const matchesTarget = (ref) => manifest.targetRefs.some((p) => (p === "refs/heads/*" ? ref.startsWith("refs/heads/") && ref.length > "refs/heads/".length : ref === p))

const expectedFenceRef = "refs/desk-fences/" + sha(manifest.card)
const leaseRefName = "refs/leases/" + sha(manifest.card)
const authBare = runGit(manifest.authorityGitDir, authEnv, ["rev-parse", "--is-bare-repository"])
if (authBare.status !== 0 || authBare.stdout.trim() !== "true") {
  reject("authority_unverified", "bound lease authority is unreachable or not a bare Git repository")
}

const targetLocks = []
const targetUpdates = []
const receiptUpdates = []
const fenceUpdates = []
for (const u of updates) {
  const live = liveRef(destGitDir, destEnv, u.refName)
  const expected = u.oldOid === ZERO ? null : u.oldOid
  if (live !== expected) {
    reject("ref_cas_mismatch", u.refName + " changed concurrently (expected " + (expected ?? "absent") + ", live " + (live ?? "absent") + ")")
  }
  if (matchesTarget(u.refName) && u.oldOid === u.newOid) {
    if (u.oldOid === ZERO && live !== null) reject("delete_forbidden", "cannot delete " + u.refName)
    targetLocks.push(u)
    continue
  }
  if (u.newOid === ZERO) reject("delete_forbidden", "deleting fenced ref " + u.refName + " is forbidden")
  if (matchesTarget(u.refName)) targetUpdates.push(u)
  else if (u.refName.startsWith("refs/desk-effects/")) receiptUpdates.push(u)
  else if (u.refName.startsWith("refs/desk-fences/")) fenceUpdates.push(u)
  else reject("unfenced_ref_forbidden", "ref " + u.refName + " is outside this fenced destination's allowed refs")
}

const readLiveLease = () => {
  const oid = liveRef(manifest.authorityGitDir, authEnv, leaseRefName + "^{commit}")
  if (!oid) return null
  const claim = readJsonBlob(manifest.authorityGitDir, authEnv, oid, "claim.json")
  if (!isObj(claim) || claim.card !== manifest.card || !exact(claim.owner)) return { corrupt: true }
  return { oid, claim }
}

const checkFenceChain = (fUpdate, fence) => {
  const parents = parentsOf(destGitDir, destEnv, fUpdate.newOid)
  if (!parents) reject("invalid_fence_commit", "fence commit could not be inspected")
  if (fUpdate.oldOid === ZERO) {
    if (parents.length !== 0 || fence.seq !== 1) reject("invalid_fence_commit", "initial fence commit must be a root commit with seq 1")
    return null
  }
  if (parents.length !== 1 || parents[0] !== fUpdate.oldOid) reject("invalid_fence_commit", "fence commit parent must equal previous fence ref OID")
  const prev = readJsonBlob(destGitDir, destEnv, fUpdate.oldOid, "fence.json")
  if (!isObj(prev) || typeof prev.seq !== "number" || fence.seq !== prev.seq + 1 || !exact(prev.generation)) {
    reject("invalid_fence_commit", "previous fence commit is malformed or seq did not advance by 1")
  }
  return prev
}

if (targetUpdates.length === 0 && receiptUpdates.length === 0 && fenceUpdates.length === 1) {
  const f = fenceUpdates[0]
  if (f.refName !== expectedFenceRef) reject("card_mismatch", "fence ref does not match destination card " + manifest.card)
  const fence = readJsonBlob(destGitDir, destEnv, f.newOid, "fence.json")
  if (
    !isObj(fence) ||
    fence.schemaVersion !== 1 ||
    fence.kind !== "sync" ||
    fence.destinationId !== manifest.destinationId ||
    fence.card !== manifest.card ||
    !OID.test(fence.generation ?? "") ||
    (fence.status !== "active" && fence.status !== "frozen") ||
    !exact(fence.owner)
  ) {
    reject("invalid_fence_commit", "fence sync commit has malformed fence.json")
  }
  const prev = checkFenceChain(f, fence)
  const live = readLiveLease()
  if (!live || live.corrupt) reject("authority_unverified", "live lease claim for " + manifest.card + " is missing or corrupt")
  const expectedStatus = (live.claim.transfer !== undefined || live.claim.recovery !== undefined) ? "frozen" : "active"
  if (
    fence.generation !== live.oid ||
    fence.status !== expectedStatus ||
    fence.owner !== live.claim.owner ||
    (fence.host ?? null) !== (live.claim.host ?? null)
  ) {
    reject("stale_generation", "fence sync commit does not match live lease generation on authority")
  }
  if (prev && prev.generation !== fence.generation && !isAncestor(manifest.authorityGitDir, authEnv, prev.generation, fence.generation)) {
    reject("stale_generation", "fence sync generation is not a descendant of previous fence generation")
  }
  process.exit(0)
}

if (targetUpdates.length === 1 && receiptUpdates.length === 1 && fenceUpdates.length === 1 && targetLocks.length === 0) {
  const t = targetUpdates[0]
  const r = receiptUpdates[0]
  const f = fenceUpdates[0]
  if (r.oldOid !== ZERO) reject("duplicate_operation_id", "receipt ref " + r.refName + " already exists")
  const receipt = readJsonBlob(destGitDir, destEnv, r.newOid, "receipt.json")
  if (
    !isObj(receipt) ||
    receipt.schemaVersion !== 1 ||
    receipt.kind !== "desk-fenced-effect-receipt" ||
    receipt.destinationId !== manifest.destinationId ||
    receipt.card !== manifest.card ||
    !exact(receipt.operationId) ||
    !OID.test(receipt.generation ?? "") ||
    !exact(receipt.owner) ||
    receipt.targetRef !== t.refName ||
    receipt.oldTargetOid !== t.oldOid ||
    receipt.newTargetOid !== t.newOid ||
    receipt.fencePrevOid !== f.oldOid
  ) {
    reject("invalid_receipt", "receipt.json is missing, malformed, or does not match the pushed target and fence refs")
  }
  const expectedReceiptRef = "refs/desk-effects/" + sha(manifest.card) + "/" + sha(receipt.operationId)
  if (r.refName !== expectedReceiptRef) reject("invalid_receipt", "receipt ref path does not match card and operationId")
  if (f.refName !== expectedFenceRef) reject("card_mismatch", "fence ref does not match destination card " + manifest.card)
  if (t.oldOid === t.newOid) reject("invalid_target_update", "target ref update must advance to a new commit")
  const fence = readJsonBlob(destGitDir, destEnv, f.newOid, "fence.json")
  if (
    !isObj(fence) ||
    fence.schemaVersion !== 1 ||
    fence.kind !== "effect" ||
    fence.status !== "active" ||
    fence.destinationId !== manifest.destinationId ||
    fence.card !== manifest.card ||
    fence.generation !== receipt.generation ||
    fence.owner !== receipt.owner ||
    (fence.host ?? null) !== (receipt.host ?? null) ||
    fence.operationId !== receipt.operationId ||
    fence.receiptRef !== r.refName ||
    fence.receiptCommit !== r.newOid ||
    fence.targetRef !== t.refName ||
    fence.oldTargetOid !== t.oldOid ||
    fence.newTargetOid !== t.newOid
  ) {
    reject("invalid_fence_commit", "fence.json does not match receipt and target update")
  }
  const prev = checkFenceChain(f, fence)
  if (prev && prev.status === "frozen" && prev.generation === receipt.generation) {
    reject("generation_frozen", "generation " + receipt.generation.slice(0, 12) + " is already frozen on this destination")
  }
  const live = readLiveLease()
  if (!live || live.corrupt) reject("no_active_lease", "no valid lease exists for card " + manifest.card + " on bound authority")
  if (live.claim.transfer !== undefined) {
    reject("transfer_in_progress", "card " + manifest.card + " is in planned handoff; writes are fenced until successor acceptance")
  }
  if (live.claim.recovery !== undefined) {
    reject("recovery_in_progress", "card " + manifest.card + " is in abrupt-loss recovery; writes are fenced until recovery completes")
  }
  if (live.oid !== receipt.generation) {
    reject("stale_generation", "generation " + receipt.generation.slice(0, 12) + " is stale; live lease token is " + live.oid.slice(0, 12))
  }
  if (live.claim.owner !== receipt.owner) {
    reject("owner_mismatch", "live lease owner is " + live.claim.owner + ", not " + receipt.owner)
  }
  if ((live.claim.host ?? null) !== (receipt.host ?? null)) {
    reject("host_mismatch", "live lease host is " + (live.claim.host ?? "none") + ", not " + (receipt.host ?? "none"))
  }
  if (prev && prev.generation !== live.oid && !isAncestor(manifest.authorityGitDir, authEnv, prev.generation, live.oid)) {
    reject("stale_generation", "live lease generation is not a descendant of previous destination fence generation")
  }
  if (t.oldOid !== ZERO && !isAncestor(destGitDir, destEnv, t.oldOid, t.newOid)) {
    reject("non_fast_forward", "target ref update is not a fast-forward from " + t.oldOid)
  }
  process.exit(0)
}

reject(
  "atomic_binding_required",
  "fenced destination requires one atomic transaction updating targetRef, create-only receiptRef, and fenceRef together (use git push --atomic or drains leases publish)",
)
`

export const PRE_RECEIVE_SHIM = buildHookShim("pre-receive")
export const REF_TX_SHIM = buildHookShim("reference-transaction")
export const CANONICAL_GATE_DIGEST = sha256(FENCE_GATE_SCRIPT)
export const CANONICAL_PRE_RECEIVE_DIGEST = sha256(PRE_RECEIVE_SHIM)
export const CANONICAL_REF_TX_DIGEST = sha256(REF_TX_SHIM)

export function cleanAllGitEnv(env) {
  const src = env ?? process.env
  const out = {}
  let pathKey = "PATH"
  for (const [k, v] of Object.entries(src)) {
    const upper = k.toUpperCase()
    if (upper.startsWith("GIT_")) continue
    if (upper === "PATH") pathKey = k
    out[k] = v
  }
  const nodeDir = path.dirname(process.execPath)
  const existingPath = out[pathKey] || ""
  const entries = existingPath.split(path.delimiter).filter(Boolean)
  if (entries[0] !== nodeDir) out[pathKey] = [nodeDir, ...entries].join(path.delimiter)
  out.GIT_TERMINAL_PROMPT = "0"
  out.LC_ALL = "C"
  return out
}

function runGit(args, { env, input, spawn }) {
  const run = spawn("git", args, {
    encoding: "utf8",
    input,
    env: cleanAllGitEnv(env),
    timeout: 30_000,
    windowsHide: true,
  })
  return {
    status: run.status,
    stdout: run.stdout || "",
    stderr: run.stderr || "",
    error: run.error ?? null,
  }
}

function runBareGit(gitDir, args, opts) {
  return runGit(["-C", gitDir, "--git-dir", gitDir, ...args], opts)
}

function canonicalRealPath(targetPath) {
  return realpathSync(path.resolve(targetPath))
}

function isSymlink(targetPath) {
  try {
    return lstatSync(targetPath).isSymbolicLink()
  } catch {
    return false
  }
}

function normalizeTargetRefs(raw) {
  const list = raw === undefined || raw === null ? ["refs/heads/*"] : (Array.isArray(raw) ? raw : [raw])
  if (list.length === 0) throw { leasesDestinationInvalid: "targetRefs must name at least one refs/heads/... ref or refs/heads/*" }
  const seen = new Set()
  const out = []
  for (const item of list) {
    const clean = nonEmptyTrimmed(item)
    if (!clean) throw { leasesDestinationInvalid: "targetRefs contains an empty or non-string ref" }
    if (clean !== "refs/heads/*") {
      if (!clean.startsWith("refs/heads/")) {
        throw { leasesDestinationInvalid: `target ref "${clean}" must start with "refs/heads/"` }
      }
      const rest = clean.slice("refs/heads/".length)
      const segments = rest.split("/")
      if (segments.some((s) => !TARGET_REF_SEGMENT.test(s))) {
        throw { leasesDestinationInvalid: `target ref "${clean}" is not a valid Git branch ref` }
      }
    }
    if (!seen.has(clean)) {
      seen.add(clean)
      out.push(clean)
    }
  }
  return out
}

function matchesTargetRef(refName, targetRefs) {
  return targetRefs.some((p) => (p === "refs/heads/*" ? refName.startsWith("refs/heads/") && refName.length > "refs/heads/".length : refName === p))
}

/**
 * Resolves a local bare Git lease authority path from either a bare repo directly or a local clone whose `remote`
 * points to a local bare Git repository. Refuses non-local URLs (such as hosted GitHub) and non-bare targets.
 */
export function resolveLocalBareAuthority(repoPath, remote, { env, spawn = spawnSync }) {
  const clean = nonEmptyTrimmed(repoPath)
  if (!clean) return { ok: false, detail: "lease authority path is empty" }
  const resolved = path.resolve(clean)
  if (!existsSync(resolved)) return { ok: false, detail: `lease authority path ${resolved} does not exist` }
  if (isSymlink(resolved)) return { ok: false, detail: `lease authority path ${resolved} must not be a symlink` }
  const bareCheck = runGit(["-C", resolved, "rev-parse", "--is-bare-repository"], { env, spawn })
  if (bareCheck.status !== 0) return { ok: false, detail: `lease authority ${resolved} is not a readable Git repository` }
  if (bareCheck.stdout.trim() === "true") {
    const gitDirRun = runGit(["-C", resolved, "rev-parse", "--absolute-git-dir"], { env, spawn })
    if (gitDirRun.status !== 0) return { ok: false, detail: gitFailure(gitDirRun, "cannot resolve bare authority git dir") }
    return { ok: true, gitDir: canonicalRealPath(gitDirRun.stdout.trim()) }
  }
  const urlRun = runGit(["-C", resolved, "remote", "get-url", remote], { env, spawn })
  if (urlRun.status !== 0) return { ok: false, detail: `clone ${resolved} has no readable remote "${remote}"` }
  const rawUrl = urlRun.stdout.trim()
  if (!rawUrl || (REMOTE_URL_SCHEME.test(rawUrl) && !/^[A-Za-z]:[\\/]/u.test(rawUrl))) {
    return { ok: false, detail: `lease authority remote "${rawUrl}" is not a local bare Git repository (hosted remotes are unsupported)` }
  }
  const target = path.isAbsolute(rawUrl) ? rawUrl : path.resolve(resolved, rawUrl)
  if (!existsSync(target) || isSymlink(target)) {
    return { ok: false, detail: `local lease authority target ${target} is missing or a symlink` }
  }
  const targetBare = runBareGit(target, ["rev-parse", "--is-bare-repository"], { env, spawn })
  if (targetBare.status !== 0 || targetBare.stdout.trim() !== "true") {
    return { ok: false, detail: `local lease authority target ${target} is not a bare Git repository` }
  }
  return { ok: true, gitDir: canonicalRealPath(target) }
}

function resolveAuthorityArg({ authority, configPath, env, spawn }) {
  if (authority !== undefined && authority !== null && String(authority).trim() !== "") {
    const resolved = resolveLocalBareAuthority(authority, "origin", { env, spawn })
    if (!resolved.ok) throw { leasesDestinationInvalid: resolved.detail }
    return resolved.gitDir
  }
  if (configPath) {
    const cfg = readKeeperConfig(configPath)
    if (cfg.repo) {
      const resolved = resolveLocalBareAuthority(cfg.repo, "origin", { env, spawn })
      if (!resolved.ok) throw { leasesDestinationInvalid: resolved.detail }
      return resolved.gitDir
    }
  }
  throw { leasesDestinationInvalid: "a local bare Git lease authority is required via --authority <dir> (or \"repo\" in keepers.json)" }
}

function writeAtomicText(filePath, content, mode) {
  mkdirSync(path.dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  writeFileSync(tmp, content, "utf8")
  chmodSync(tmp, mode)
  renameWithRetry(tmp, filePath)
}

function readTargetOids(destGitDir, targetRefs, { env, spawn }) {
  const run = runBareGit(destGitDir, ["for-each-ref", "--format=%(refname)\t%(objectname)", "refs/heads/"], { env, spawn })
  if (run.status !== 0) return null
  const out = {}
  for (const line of run.stdout.split(/\r?\n/u).filter(Boolean)) {
    const [ref, oid] = line.split("\t")
    if (matchesTargetRef(ref, targetRefs)) out[ref] = oid
  }
  return out
}

function createBareCommit(gitDir, { fileName, json, parentOid, subject, env, spawn }) {
  const blobRun = runBareGit(gitDir, ["hash-object", "-w", "--stdin"], { env, input: `${JSON.stringify(json, null, 1)}\n`, spawn })
  if (blobRun.status !== 0) throw { leasesDestinationUnavailable: gitFailure(blobRun, "git hash-object exited non-zero without stderr output") }
  const treeRun = runBareGit(gitDir, ["mktree"], { env, input: `100644 blob ${blobRun.stdout.trim()}\t${fileName}\n`, spawn })
  if (treeRun.status !== 0) throw { leasesDestinationUnavailable: gitFailure(treeRun, "git mktree exited non-zero without stderr output") }
  const commitArgs = ["-c", "user.name=desk-fence", "-c", "user.email=desk-fence@localhost", "commit-tree", treeRun.stdout.trim(), ...(parentOid ? ["-p", parentOid] : []), "-m", subject]
  const commitRun = runBareGit(gitDir, commitArgs, { env, spawn })
  if (commitRun.status !== 0) throw { leasesDestinationUnavailable: gitFailure(commitRun, "git commit-tree exited non-zero without stderr output") }
  return commitRun.stdout.trim()
}

function createCloneCommit(cloneDir, { fileName, json, parentOid, subject, env, spawn }) {
  const blobRun = runGit(["-C", cloneDir, "hash-object", "-w", "--stdin"], { env, input: `${JSON.stringify(json, null, 1)}\n`, spawn })
  if (blobRun.status !== 0) throw { leasesDestinationUnavailable: gitFailure(blobRun, "git hash-object exited non-zero without stderr output") }
  const treeRun = runGit(["-C", cloneDir, "mktree"], { env, input: `100644 blob ${blobRun.stdout.trim()}\t${fileName}\n`, spawn })
  if (treeRun.status !== 0) throw { leasesDestinationUnavailable: gitFailure(treeRun, "git mktree exited non-zero without stderr output") }
  const commitArgs = ["-C", cloneDir, "-c", "user.name=desk-fence", "-c", "user.email=desk-fence@localhost", "commit-tree", treeRun.stdout.trim(), ...(parentOid ? ["-p", parentOid] : []), "-m", subject]
  const commitRun = runGit(commitArgs, { env, spawn })
  if (commitRun.status !== 0) throw { leasesDestinationUnavailable: gitFailure(commitRun, "git commit-tree exited non-zero without stderr output") }
  return commitRun.stdout.trim()
}

function readBareJsonBlob(gitDir, oid, fileName, { env, spawn }) {
  const cat = runBareGit(gitDir, ["cat-file", "-p", `${oid}:${fileName}`], { env, spawn })
  if (cat.status !== 0) return null
  try {
    return JSON.parse(cat.stdout)
  } catch {
    return null
  }
}

function readBareRef(gitDir, refName, { env, spawn }) {
  const run = runBareGit(gitDir, ["rev-parse", "--verify", "--quiet", refName], { env, spawn })
  return run.status === 0 ? run.stdout.trim() : null
}

function isBareAncestor(gitDir, ancestorOid, descendantOid, { env, spawn }) {
  return runBareGit(gitDir, ["merge-base", "--is-ancestor", ancestorOid, descendantOid], { env, spawn }).status === 0
}

/**
 * Opt-in initialization of one disposable bare Git destination with a repo-local atomic generation/operation receive gate.
 * Strictly scoped to `<destination>`: writes manifest, local hooks, and local `core.hooksPath = hooks` inside `<destination>`
 * only. Never touches global Git hooks or `~/.gitconfig`, and refuses non-bare repos, symlinks, and co-location with authority.
 */
export function initFencedDestination({ destination, authority, card, targetRefs, configPath, now = Date.now(), env, spawn = spawnSync }) {
  const cleanDest = nonEmptyTrimmed(destination)
  const cleanCard = nonEmptyTrimmed(card)
  if (!cleanDest) throw { leasesDestinationInvalid: "initializing a fenced destination requires --destination <dir>" }
  if (!cleanCard) throw { leasesDestinationInvalid: "initializing a fenced destination requires --card <card>" }
  const normRefs = normalizeTargetRefs(targetRefs)
  const authorityGitDir = resolveAuthorityArg({ authority, configPath, env, spawn })

  const resolvedDest = path.resolve(cleanDest)
  assertNotRealStateUnderTest(resolvedDest, { env })
  if (isSymlink(resolvedDest)) throw { leasesDestinationInvalid: `destination ${resolvedDest} must not be a symlink` }

  if (existsSync(resolvedDest)) {
    const info = lstatSync(resolvedDest)
    if (!info.isDirectory()) throw { leasesDestinationInvalid: `destination ${resolvedDest} must be a directory` }
    const entries = readdirSync(resolvedDest)
    if (entries.length === 0) {
      const init = runGit(["init", "-q", "--bare", resolvedDest], { env, spawn })
      if (init.status !== 0) throw { leasesDestinationUnavailable: gitFailure(init, "git init --bare failed") }
    } else {
      const bare = runBareGit(resolvedDest, ["rev-parse", "--is-bare-repository"], { env, spawn })
      if (bare.status !== 0 || bare.stdout.trim() !== "true") {
        throw { leasesDestinationInvalid: `destination ${resolvedDest} must be an empty directory or an existing bare Git repository` }
      }
      if (existsSync(path.join(resolvedDest, FENCE_MANIFEST_FILE))) {
        throw { leasesDestinationInvalid: `destination ${resolvedDest} is already initialized as a fenced destination` }
      }
    }
  } else {
    mkdirSync(path.dirname(resolvedDest), { recursive: true })
    const init = runGit(["init", "-q", "--bare", resolvedDest], { env, spawn })
    if (init.status !== 0) throw { leasesDestinationUnavailable: gitFailure(init, "git init --bare failed") }
  }

  const destGitDir = canonicalRealPath(resolvedDest)
  if (destGitDir === authorityGitDir) {
    throw { leasesDestinationInvalid: "fenced destination must be a separate bare Git repository from the lease authority" }
  }

  const hooksDir = path.join(destGitDir, "hooks")
  if (isSymlink(hooksDir)) throw { leasesDestinationInvalid: `destination hooks folder ${hooksDir} must not be a symlink` }
  mkdirSync(hooksDir, { recursive: true })

  const gatePath = path.join(hooksDir, "desk-fence-gate.mjs")
  const preReceivePath = path.join(hooksDir, "pre-receive")
  const refTxPath = path.join(hooksDir, "reference-transaction")
  const manifestPath = path.join(destGitDir, FENCE_MANIFEST_FILE)
  for (const file of [gatePath, preReceivePath, refTxPath, manifestPath]) {
    if (isSymlink(file)) throw { leasesDestinationInvalid: `refusing to overwrite symlink ${file}` }
  }

  const initialTargetOids = readTargetOids(destGitDir, normRefs, { env, spawn })
  if (!initialTargetOids) throw { leasesDestinationUnavailable: `cannot inspect target refs in ${destGitDir}` }

  const hooksConfigValue = path.join(destGitDir, "hooks").replace(/\\/gu, "/")
  const cfgSet = runBareGit(destGitDir, ["config", "--local", "core.hooksPath", hooksConfigValue], { env, spawn })
  if (cfgSet.status !== 0) throw { leasesDestinationUnavailable: gitFailure(cfgSet, "git config --local core.hooksPath failed") }

  writeAtomicText(gatePath, FENCE_GATE_SCRIPT, 0o644)
  writeAtomicText(preReceivePath, PRE_RECEIVE_SHIM, 0o755)
  writeAtomicText(refTxPath, REF_TX_SHIM, 0o755)

  const manifest = {
    schemaVersion: 1,
    kind: FENCE_MANIFEST_KIND,
    destinationId: randomUUID(),
    card: cleanCard,
    authorityGitDir,
    targetRefs: normRefs,
    initialTargetOids,
    hookDigest: CANONICAL_GATE_DIGEST,
    preReceiveDigest: CANONICAL_PRE_RECEIVE_DIGEST,
    refTransactionDigest: CANONICAL_REF_TX_DIGEST,
    createdAt: new Date(now).toISOString(),
  }
  writeAtomicText(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 0o644)

  return {
    fenced: true,
    destination: destGitDir,
    destinationId: manifest.destinationId,
    card: cleanCard,
    authority: authorityGitDir,
    targetRefs: normRefs,
    hooks: {
      preReceive: preReceivePath,
      referenceTransaction: refTxPath,
      gate: gatePath,
    },
    hookDigest: CANONICAL_GATE_DIGEST,
    status: [`${cleanCard}: initialized opt-in disposable fenced Git destination at ${destGitDir} (bound to ${authorityGitDir}; repo-local hooks only)`],
  }
}

function checkRegularFileNoSymlink(filePath, { requireExecutable = false, platform = process.platform } = {}) {
  try {
    const info = lstatSync(filePath)
    if (!info.isFile()) return false
    if (requireExecutable && platform !== "win32") accessSync(filePath, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

function readEffectRefs(destGitDir, { env, spawn }) {
  const run = runBareGit(destGitDir, ["for-each-ref", "--format=%(refname)\t%(objectname)", EFFECT_REF_PREFIX], { env, spawn })
  if (run.status !== 0) return null
  const out = new Map()
  for (const line of run.stdout.split(/\r?\n/u).filter(Boolean)) {
    const [ref, oid] = line.split("\t")
    out.set(ref, oid)
  }
  return out
}

function verifyFenceChainAndTargets(destGitDir, authorityGitDir, manifest, { env, spawn }) {
  const fRef = fenceRef(manifest.card)
  const fenceHead = readBareRef(destGitDir, fRef, { env, spawn })
  const expectedTargets = { ...manifest.initialTargetOids }
  const expectedReceipts = new Map()
  const commits = []
  if (fenceHead) {
    const listRun = runBareGit(destGitDir, ["rev-list", "--reverse", "--parents", fenceHead], { env, spawn })
    if (listRun.status !== 0) return { ok: false, fencing: "unknown", code: "fence_chain_unreadable", detail: `cannot walk fence chain ${fRef}` }
    const rows = listRun.stdout.split(/\r?\n/u).filter(Boolean)
    if (rows.length === 0) return { ok: false, fencing: "unfenced", code: "fence_chain_invalid", detail: `fence ref ${fRef} does not point to a commit` }
    let prevOid = null
    let prevSeq = 0
    let prevFence = null
    const frozenGenerations = new Set()
    for (const row of rows) {
      const [oid, ...parents] = row.split(/\s+/u)
      if (prevOid === null ? parents.length !== 0 : (parents.length !== 1 || parents[0] !== prevOid)) {
        return { ok: false, fencing: "unfenced", code: "fence_chain_invalid", detail: `fence chain ${fRef} has non-linear parent history` }
      }
      const fence = readBareJsonBlob(destGitDir, oid, "fence.json", { env, spawn })
      if (
        !isPlainObject(fence) ||
        fence.schemaVersion !== 1 ||
        fence.destinationId !== manifest.destinationId ||
        fence.card !== manifest.card ||
        fence.seq !== prevSeq + 1 ||
        typeof fence.generation !== "string" ||
        !OID_RE.test(fence.generation)
      ) {
        return { ok: false, fencing: "unfenced", code: "fence_chain_invalid", detail: `fence commit ${oid.slice(0, 12)} has corrupt fence.json` }
      }
      if (prevFence && prevFence.generation !== fence.generation && !isBareAncestor(authorityGitDir, prevFence.generation, fence.generation, { env, spawn })) {
        return { ok: false, fencing: "unfenced", code: "fence_chain_invalid", detail: `fence commit ${oid.slice(0, 12)} generation does not descend from previous generation` }
      }
      if (fence.kind === "effect") {
        if (fence.status !== "active" || frozenGenerations.has(fence.generation)) {
          return { ok: false, fencing: "unfenced", code: "fence_chain_invalid", detail: `fence effect ${fence.operationId} is not active or followed a frozen generation` }
        }
        const expectedPrev = expectedTargets[fence.targetRef] ?? ZERO_OID
        if (
          fence.oldTargetOid !== expectedPrev ||
          typeof fence.newTargetOid !== "string" ||
          !OID_RE.test(fence.newTargetOid) ||
          typeof fence.receiptCommit !== "string" ||
          !OID_RE.test(fence.receiptCommit) ||
          !isExactTrimmed(fence.operationId) ||
          fence.receiptRef !== effectRef(manifest.card, fence.operationId) ||
          expectedReceipts.has(fence.receiptRef)
        ) {
          return { ok: false, fencing: "unfenced", code: "target_chain_mismatch", detail: `fence effect ${fence.operationId} disagrees with target ref or receipt history` }
        }
        expectedReceipts.set(fence.receiptRef, { receiptCommit: fence.receiptCommit, fenceOid: oid, fenceIndex: commits.length })
        expectedTargets[fence.targetRef] = fence.newTargetOid
      } else if (fence.kind === "sync") {
        if (fence.status !== "active" && fence.status !== "frozen") {
          return { ok: false, fencing: "unfenced", code: "fence_chain_invalid", detail: `fence sync commit ${oid.slice(0, 12)} has invalid status ${String(fence.status)}` }
        }
        if (fence.status === "frozen") frozenGenerations.add(fence.generation)
        else if (frozenGenerations.has(fence.generation)) {
          return { ok: false, fencing: "unfenced", code: "fence_chain_invalid", detail: `fence sync commit ${oid.slice(0, 12)} reactivated an already-frozen generation` }
        }
      } else {
        return { ok: false, fencing: "unfenced", code: "fence_chain_invalid", detail: `fence commit ${oid.slice(0, 12)} has unknown kind ${String(fence.kind)}` }
      }
      commits.push({ oid, fence })
      prevOid = oid
      prevSeq = fence.seq
      prevFence = fence
    }
  }
  const liveReceipts = readEffectRefs(destGitDir, { env, spawn })
  if (!liveReceipts) return { ok: false, fencing: "unknown", code: "receipt_refs_unreadable", detail: `cannot read receipt refs in ${destGitDir}` }
  if (liveReceipts.size !== expectedReceipts.size) {
    return { ok: false, fencing: "unfenced", code: "receipt_chain_mismatch", detail: `destination receipt refs (${liveReceipts.size}) disagree with fenced chain (${expectedReceipts.size})` }
  }
  for (const [rRef, info] of expectedReceipts) {
    if (liveReceipts.get(rRef) !== info.receiptCommit) {
      return { ok: false, fencing: "unfenced", code: "receipt_chain_mismatch", detail: `receipt ref ${rRef} does not match fence commit` }
    }
  }
  const liveTargets = readTargetOids(destGitDir, manifest.targetRefs, { env, spawn })
  if (!liveTargets) return { ok: false, fencing: "unknown", code: "target_refs_unreadable", detail: `cannot read target refs in ${destGitDir}` }
  const allRefs = new Set([...Object.keys(expectedTargets), ...Object.keys(liveTargets)])
  for (const ref of allRefs) {
    if (liveTargets[ref] !== expectedTargets[ref]) {
      return { ok: false, fencing: "unfenced", code: "target_chain_mismatch", detail: `target ref ${ref} does not match the destination's fenced commit chain (out-of-band modification detected)` }
    }
  }
  return { ok: true, fenceHead, commits, receiptMap: expectedReceipts, liveTargets }
}

/**
 * Inspects one local Git destination and verifies whether its opt-in atomic fence manifest, local `core.hooksPath`,
 * executable hook shims, canonical gate digests, bound lease authority, and fence/target ref chain are completely intact.
 */
export function verifyFencedDestination({ destination, expectedAuthorityGitDir, expectedCard, env, spawn = spawnSync, platform = process.platform }) {
  const cleanDest = nonEmptyTrimmed(destination)
  if (!cleanDest) return { ok: false, fencing: "unknown", code: "destination_missing", detail: "destination path is empty" }
  const resolved = path.resolve(cleanDest)
  if (!existsSync(resolved)) return { ok: false, fencing: "unknown", code: "destination_unreachable", detail: `destination ${resolved} does not exist` }
  if (isSymlink(resolved) || !lstatSync(resolved).isDirectory()) {
    return { ok: false, fencing: "unfenced", code: "destination_untrusted", detail: `destination ${resolved} is a symlink or not a directory` }
  }
  const bareRun = runBareGit(resolved, ["rev-parse", "--is-bare-repository"], { env, spawn })
  if (bareRun.status !== 0 || bareRun.stdout.trim() !== "true") {
    return { ok: false, fencing: "unknown", code: "destination_not_bare", detail: `destination ${resolved} is not a readable bare Git repository` }
  }
  const destGitDir = canonicalRealPath(resolved)
  const manifestPath = path.join(destGitDir, FENCE_MANIFEST_FILE)
  if (!checkRegularFileNoSymlink(manifestPath)) {
    return { ok: false, fencing: "unfenced", code: "fence_manifest_missing", detail: `destination ${destGitDir} has no opt-in Desk fence manifest (${FENCE_MANIFEST_FILE})` }
  }
  let manifest
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
  } catch (error) {
    return { ok: false, fencing: "unfenced", code: "fence_manifest_invalid", detail: `destination fence manifest is not valid JSON (${error.message})` }
  }
  if (
    !isPlainObject(manifest) ||
    manifest.schemaVersion !== 1 ||
    manifest.kind !== FENCE_MANIFEST_KIND ||
    !isExactTrimmed(manifest.destinationId) ||
    !isExactTrimmed(manifest.card) ||
    !isExactTrimmed(manifest.authorityGitDir) ||
    !Array.isArray(manifest.targetRefs) ||
    manifest.targetRefs.length === 0 ||
    !isPlainObject(manifest.initialTargetOids)
  ) {
    return { ok: false, fencing: "unfenced", code: "fence_manifest_invalid", detail: "destination fence manifest is malformed" }
  }
  if (expectedCard && manifest.card !== expectedCard) {
    return { ok: false, fencing: "unfenced", code: "fence_card_mismatch", detail: `destination is fenced for card ${manifest.card}, not ${expectedCard}` }
  }
  const authResolved = resolveLocalBareAuthority(manifest.authorityGitDir, "origin", { env, spawn })
  if (!authResolved.ok) {
    return { ok: false, fencing: "unknown", code: "authority_unreachable", detail: `bound lease authority is unreachable (${authResolved.detail})` }
  }
  if (authResolved.gitDir === destGitDir) {
    return { ok: false, fencing: "unfenced", code: "authority_colocated", detail: "fenced destination must be separate from its lease authority" }
  }
  if (expectedAuthorityGitDir && authResolved.gitDir !== canonicalRealPath(expectedAuthorityGitDir)) {
    return { ok: false, fencing: "unfenced", code: "authority_mismatch", detail: `destination is bound to ${authResolved.gitDir}, not lease authority ${expectedAuthorityGitDir}` }
  }

  const hooksDir = path.join(destGitDir, "hooks")
  if (isSymlink(hooksDir) || !existsSync(hooksDir) || !lstatSync(hooksDir).isDirectory()) {
    return { ok: false, fencing: "unfenced", code: "hooks_missing", detail: "destination hooks directory is missing or untrusted" }
  }
  const expectedHooksConfig = `${path.join(destGitDir, "hooks").replace(/\\/gu, "/")}\0`
  const localHooksPath = runBareGit(destGitDir, ["config", "-z", "--local", "--get-all", "core.hooksPath"], { env, spawn })
  const effectiveHooksPath = runBareGit(destGitDir, ["config", "-z", "--get", "core.hooksPath"], { env, spawn })
  const procReceive = runBareGit(destGitDir, ["config", "--get-all", "receive.procReceiveRefs"], { env, spawn })
  if (localHooksPath.status !== 0 || localHooksPath.stdout !== expectedHooksConfig || effectiveHooksPath.status !== 0 || effectiveHooksPath.stdout !== expectedHooksConfig) {
    return { ok: false, fencing: "unfenced", code: "hooks_config_tampered", detail: `destination core.hooksPath is not set strictly to repo-local ${hooksDir}` }
  }
  if (procReceive.status === 0 && procReceive.stdout.trim() !== "") {
    return { ok: false, fencing: "unfenced", code: "hooks_config_tampered", detail: "destination sets receive.procReceiveRefs, which bypasses the local receive gate" }
  }

  const checks = [
    [path.join(hooksDir, "desk-fence-gate.mjs"), false, manifest.hookDigest, CANONICAL_GATE_DIGEST, "desk-fence-gate.mjs"],
    [path.join(hooksDir, "pre-receive"), true, manifest.preReceiveDigest, CANONICAL_PRE_RECEIVE_DIGEST, "pre-receive"],
    [path.join(hooksDir, "reference-transaction"), true, manifest.refTransactionDigest, CANONICAL_REF_TX_DIGEST, "reference-transaction"],
  ]
  for (const [filePath, requireExecutable, manifestDigest, canonicalDigest, label] of checks) {
    if (!checkRegularFileNoSymlink(filePath, { requireExecutable, platform })) {
      return { ok: false, fencing: "unfenced", code: "hook_tampered", detail: `destination hook ${label} is missing, not executable, or a symlink` }
    }
    const digest = sha256(readFileSync(filePath, "utf8"))
    if (digest !== manifestDigest || digest !== canonicalDigest) {
      return { ok: false, fencing: "unfenced", code: "hook_tampered", detail: `destination hook ${label} digest does not match canonical Desk receive gate` }
    }
  }

  const chain = verifyFenceChainAndTargets(destGitDir, authResolved.gitDir, manifest, { env, spawn })
  if (!chain.ok) return chain

  return {
    ok: true,
    fencing: "fenced",
    destinationGitDir: destGitDir,
    authorityGitDir: authResolved.gitDir,
    manifest,
    fenceHead: chain.fenceHead,
    fenceCommits: chain.commits,
    receiptMap: chain.receiptMap,
    liveTargets: chain.liveTargets,
  }
}

/**
 * Atomically syncs/freezes `refs/desk-fences/<sha256(card)>` in `destination.git` to match `authority.git`'s live
 * `refs/leases/<sha256(card)>`, locking all existing and requested target refs in the exact same Git ref transaction
 * so concurrent writes and transfer readbacks linearize with zero TOCTOU window.
 */
async function syncDestinationFence({ destGitDir, authorityGitDir, manifest, requestedTargetRef, now, env, spawn }) {
  const card = manifest.card
  const fRef = fenceRef(card)
  const lRef = cardLeaseRef(card)
  for (let attempt = 0; attempt < MAX_SYNC_ATTEMPTS; attempt++) {
    const liveLeaseOid = readBareRef(authorityGitDir, `${lRef}^{commit}`, { env, spawn })
    if (!liveLeaseOid) return { ok: false, code: "no_active_lease", detail: `no lease exists for ${card} on bound authority` }
    const claim = readBareJsonBlob(authorityGitDir, liveLeaseOid, "claim.json", { env, spawn })
    if (!isPlainObject(claim) || claim.card !== card || !isExactTrimmed(claim.owner)) {
      return { ok: false, code: "authority_corrupt", detail: `lease commit ${liveLeaseOid.slice(0, 12)} on bound authority is malformed` }
    }
    const desiredStatus = (claim.transfer !== undefined || claim.recovery !== undefined) ? "frozen" : "active"
    const desiredHost = claim.host ?? null

    const curFenceOid = readBareRef(destGitDir, fRef, { env, spawn })
    let prevFence = null
    if (curFenceOid) {
      prevFence = readBareJsonBlob(destGitDir, curFenceOid, "fence.json", { env, spawn })
      if (!isPlainObject(prevFence) || typeof prevFence.seq !== "number") {
        return { ok: false, code: "fence_corrupt", detail: `existing fence commit ${curFenceOid.slice(0, 12)} is malformed` }
      }
      if (
        prevFence.generation === liveLeaseOid &&
        prevFence.status === desiredStatus &&
        prevFence.owner === claim.owner &&
        (prevFence.host ?? null) === desiredHost
      ) {
        return { ok: true, fenceHead: curFenceOid, fenceStatus: desiredStatus, fenceGeneration: liveLeaseOid }
      }
    }

    const liveTargets = readTargetOids(destGitDir, manifest.targetRefs, { env, spawn })
    if (!liveTargets) return { ok: false, code: "target_refs_unreadable", detail: `cannot read target refs in ${destGitDir}` }

    const syncJson = {
      schemaVersion: 1,
      kind: "sync",
      destinationId: manifest.destinationId,
      card,
      status: desiredStatus,
      generation: liveLeaseOid,
      owner: claim.owner,
      ...(desiredHost !== null ? { host: desiredHost } : {}),
      seq: prevFence ? prevFence.seq + 1 : 1,
      recordedAt: new Date(now).toISOString(),
    }
    const syncCommit = createBareCommit(destGitDir, {
      fileName: "fence.json",
      json: syncJson,
      parentOid: curFenceOid,
      subject: `fence sync ${card} ${desiredStatus}`,
      env,
      spawn,
    })

    const txLines = []
    const lockRefs = new Set(Object.keys(liveTargets))
    if (requestedTargetRef && matchesTargetRef(requestedTargetRef, manifest.targetRefs)) lockRefs.add(requestedTargetRef)
    for (const ref of [...lockRefs].sort()) {
      const curOid = liveTargets[ref] ?? null
      if (curOid) txLines.push(`update ${ref} ${curOid} ${curOid}`)
      else txLines.push(`verify ${ref} ${ZERO_OID}`)
    }
    txLines.push(`update ${fRef} ${syncCommit} ${curFenceOid ?? ZERO_OID}`)

    const update = runBareGit(destGitDir, ["update-ref", "--stdin"], { env, input: `${txLines.join("\n")}\n`, spawn })
    if (update.status === 0) {
      return { ok: true, fenceHead: syncCommit, fenceStatus: desiredStatus, fenceGeneration: liveLeaseOid }
    }
    if (TRANSIENT_LOCK_RE.test(update.stderr)) {
      await delay(10 + attempt * 10)
      continue
    }
    return { ok: false, code: "fence_sync_failed", detail: gitFailure(update, "git update-ref failed while syncing destination fence") }
  }
  return { ok: false, code: "fence_sync_contended", detail: "destination fence remained under contention after repeated atomic sync attempts" }
}

function normalizeOperationIds(raw) {
  const list = Array.isArray(raw) ? raw : [raw]
  if (list.length === 0) throw { leasesDestinationInvalid: "readback requires at least one operation id via --op <id>" }
  const seen = new Set()
  const out = []
  for (const item of list) {
    const clean = nonEmptyTrimmed(item)
    if (!clean) throw { leasesDestinationInvalid: "operation id list contains an empty or non-string value" }
    if (!seen.has(clean)) {
      seen.add(clean)
      out.push(clean)
    }
  }
  return out
}

/**
 * Real destination readback producer for Desk planned handoffs (`#2790` / `#2802`).
 * Verifies the destination's opt-in atomic fence, atomically syncs/freezes `refs/desk-fences/<sha256(card)>`
 * while locking target refs, and emits verifiable effect readback entries (`fencing: "fenced"` with `proof` only
 * when real destination fencing is intact; `"unfenced"` or `"unknown"` fail-closed otherwise).
 */
export async function readDestinationEffects({ destination, card, operations, targetRef, authority, configPath, now = Date.now(), env, spawn = spawnSync, platform = process.platform }) {
  const cleanDest = nonEmptyTrimmed(destination)
  const cleanCard = nonEmptyTrimmed(card)
  if (!cleanDest) throw { leasesDestinationInvalid: "readback requires --destination <dir>" }
  if (!cleanCard) throw { leasesDestinationInvalid: "readback requires --card <card>" }
  const opIds = normalizeOperationIds(operations)
  const cleanTargetRef = targetRef !== undefined && targetRef !== null ? nonEmptyTrimmed(targetRef) : null
  if (targetRef !== undefined && targetRef !== null && !cleanTargetRef) {
    throw { leasesDestinationInvalid: "--ref must be a non-empty Git ref when provided" }
  }

  let expectedAuthorityGitDir = null
  if (authority !== undefined && authority !== null && String(authority).trim() !== "") {
    const resolvedAuth = resolveLocalBareAuthority(authority, "origin", { env, spawn })
    if (!resolvedAuth.ok) throw { leasesDestinationInvalid: resolvedAuth.detail }
    expectedAuthorityGitDir = resolvedAuth.gitDir
  } else if (configPath) {
    const cfg = readKeeperConfig(configPath)
    if (cfg.repo) {
      const resolvedAuth = resolveLocalBareAuthority(cfg.repo, "origin", { env, spawn })
      if (!resolvedAuth.ok) throw { leasesDestinationInvalid: resolvedAuth.detail }
      expectedAuthorityGitDir = resolvedAuth.gitDir
    }
  }

  const destLabel = path.resolve(cleanDest)
  const verified = verifyFencedDestination({ destination: cleanDest, expectedAuthorityGitDir, expectedCard: cleanCard, env, spawn, platform })
  if (!verified.ok) {
    const effects = opIds.map((opId) => ({
      key: opId,
      destination: destLabel,
      fencing: verified.fencing,
      state: "unknown",
    }))
    return {
      destination: destLabel,
      card: cleanCard,
      fenced: false,
      fencing: verified.fencing,
      reason: verified.code,
      detail: verified.detail,
      effects,
      status: [`${cleanCard}: destination ${destLabel} is ${verified.fencing} (${verified.detail}); transfer will hold fail-closed`],
    }
  }

  if (cleanTargetRef && !matchesTargetRef(cleanTargetRef, verified.manifest.targetRefs)) {
    const detail = `target ref ${cleanTargetRef} is outside this destination's fenced targetRefs (${verified.manifest.targetRefs.join(", ")})`
    return {
      destination: verified.destinationGitDir,
      card: cleanCard,
      fenced: false,
      fencing: "unfenced",
      reason: "target_ref_unfenced",
      detail,
      effects: opIds.map((opId) => ({ key: opId, destination: verified.destinationGitDir, fencing: "unfenced", state: "unknown" })),
      status: [`${cleanCard}: ${detail}; transfer will hold fail-closed`],
    }
  }

  const synced = await syncDestinationFence({
    destGitDir: verified.destinationGitDir,
    authorityGitDir: verified.authorityGitDir,
    manifest: verified.manifest,
    requestedTargetRef: cleanTargetRef,
    now,
    env,
    spawn,
  })
  if (!synced.ok) {
    const effects = opIds.map((opId) => ({
      key: opId,
      destination: verified.destinationGitDir,
      fencing: "unknown",
      state: "unknown",
    }))
    return {
      destination: verified.destinationGitDir,
      card: cleanCard,
      fenced: false,
      fencing: "unknown",
      reason: synced.code,
      detail: synced.detail,
      effects,
      status: [`${cleanCard}: destination fence sync failed (${synced.detail}); transfer will hold fail-closed`],
    }
  }

  const postSyncChain = verifyFenceChainAndTargets(verified.destinationGitDir, verified.authorityGitDir, verified.manifest, { env, spawn })
  if (!postSyncChain.ok) {
    return {
      destination: verified.destinationGitDir,
      card: cleanCard,
      fenced: false,
      fencing: postSyncChain.fencing,
      reason: postSyncChain.code,
      detail: postSyncChain.detail,
      effects: opIds.map((opId) => ({ key: opId, destination: verified.destinationGitDir, fencing: postSyncChain.fencing, state: "unknown" })),
      status: [`${cleanCard}: post-sync destination verification failed (${postSyncChain.detail}); transfer will hold fail-closed`],
    }
  }

  const fRef = fenceRef(cleanCard)
  const effects = []
  for (const opId of opIds) {
    const rRef = effectRef(cleanCard, opId)
    const chained = postSyncChain.receiptMap.get(rRef)
    const rCommit = chained ? chained.receiptCommit : null
    if (!rCommit) {
      effects.push({
        key: opId,
        destination: verified.destinationGitDir,
        fencing: "fenced",
        state: "absent",
        proof: {
          kind: FENCE_MANIFEST_KIND,
          schemaVersion: 1,
          destinationGitDir: verified.destinationGitDir,
          destinationId: verified.manifest.destinationId,
          authorityGitDir: verified.authorityGitDir,
          card: cleanCard,
          operationId: opId,
          receiptRef: rRef,
          receiptCommit: null,
          fenceRef: fRef,
          fenceHead: synced.fenceHead,
          fenceStatus: synced.fenceStatus,
          fenceGeneration: synced.fenceGeneration,
          hookDigest: CANONICAL_GATE_DIGEST,
        },
      })
      continue
    }

    const receipt = readBareJsonBlob(verified.destinationGitDir, rCommit, "receipt.json", { env, spawn })
    const receiptValid =
      isPlainObject(receipt) &&
      receipt.schemaVersion === 1 &&
      receipt.kind === EFFECT_RECEIPT_KIND &&
      receipt.destinationId === verified.manifest.destinationId &&
      receipt.card === cleanCard &&
      receipt.operationId === opId &&
      typeof receipt.generation === "string" &&
      OID_RE.test(receipt.generation) &&
      typeof receipt.newTargetOid === "string" &&
      OID_RE.test(receipt.newTargetOid) &&
      isExactTrimmed(receipt.targetRef) &&
      (!cleanTargetRef || receipt.targetRef === cleanTargetRef) &&
      isBareAncestor(verified.destinationGitDir, receipt.newTargetOid, receipt.targetRef, { env, spawn })

    if (!receiptValid) {
      effects.push({
        key: opId,
        destination: verified.destinationGitDir,
        fencing: "unknown",
        state: "unknown",
      })
      continue
    }

    effects.push({
      key: opId,
      destination: verified.destinationGitDir,
      fencing: "fenced",
      state: "applied",
      ref: receipt.newTargetOid,
      proof: {
        kind: FENCE_MANIFEST_KIND,
        schemaVersion: 1,
        destinationGitDir: verified.destinationGitDir,
        destinationId: verified.manifest.destinationId,
        authorityGitDir: verified.authorityGitDir,
        card: cleanCard,
        operationId: opId,
        targetRef: receipt.targetRef,
        receiptRef: rRef,
        receiptCommit: rCommit,
        generation: receipt.generation,
        fenceRef: fRef,
        fenceHead: synced.fenceHead,
        fenceStatus: synced.fenceStatus,
        fenceGeneration: synced.fenceGeneration,
        hookDigest: CANONICAL_GATE_DIGEST,
      },
    })
  }

  return {
    destination: verified.destinationGitDir,
    destinationId: verified.manifest.destinationId,
    authority: verified.authorityGitDir,
    card: cleanCard,
    fenced: true,
    fencing: "fenced",
    fenceRef: fRef,
    fenceHead: synced.fenceHead,
    fenceStatus: synced.fenceStatus,
    fenceGeneration: synced.fenceGeneration,
    effects,
    status: [`${cleanCard}: read back ${effects.length} effect(s) from fenced destination ${verified.destinationGitDir} (fence ${synced.fenceStatus} at ${synced.fenceGeneration.slice(0, 12)})`],
  }
}

/**
 * Atomically publishes one target commit, its create-only receipt ref, and its fence chain update to an opt-in
 * fenced Git destination using `git push --atomic`. Enforcement lives strictly inside the destination's local hooks.
 */
export function publishFencedEffect({ destination, clone, card, owner, host, leaseToken, operationId, targetRef, commit = "HEAD", now = Date.now(), env, spawn = spawnSync }) {
  const cleanDest = nonEmptyTrimmed(destination)
  const cleanClone = nonEmptyTrimmed(clone)
  const cleanCard = nonEmptyTrimmed(card)
  const cleanOwner = nonEmptyTrimmed(owner)
  const cleanToken = nonEmptyTrimmed(leaseToken)
  const cleanOp = nonEmptyTrimmed(operationId)
  const cleanTargetRef = nonEmptyTrimmed(targetRef)
  const cleanCommit = nonEmptyTrimmed(commit)
  const cleanHost = host !== undefined && host !== null ? nonEmptyTrimmed(host) : null
  if (!cleanDest || !cleanClone || !cleanCard || !cleanOwner || !cleanToken || !cleanOp || !cleanTargetRef || !cleanCommit) {
    throw { leasesDestinationInvalid: "publishing a fenced effect requires non-empty destination, clone, card, owner, leaseToken, operationId, targetRef, and commit" }
  }
  if (!OID_RE.test(cleanToken)) {
    throw { leasesDestinationInvalid: "leaseToken must be a 40-to-64 hex Git commit OID" }
  }
  normalizeTargetRefs([cleanTargetRef])

  const destPath = path.resolve(cleanDest)
  const manifestPath = path.join(destPath, FENCE_MANIFEST_FILE)
  if (!checkRegularFileNoSymlink(manifestPath)) {
    throw { leasesDestinationInvalid: `destination ${destPath} is not an initialized fenced destination (${FENCE_MANIFEST_FILE} missing)` }
  }
  let manifest
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
  } catch (error) {
    throw { leasesDestinationInvalid: `destination manifest is invalid JSON (${error.message})` }
  }
  if (!isPlainObject(manifest) || !isExactTrimmed(manifest.destinationId)) {
    throw { leasesDestinationInvalid: "destination manifest is missing destinationId" }
  }
  const destGitDir = canonicalRealPath(destPath)
  const cloneDir = path.resolve(cleanClone)

  const targetOidRun = runGit(["-C", cloneDir, "rev-parse", "--verify", "--quiet", `${cleanCommit}^{commit}`], { env, spawn })
  if (targetOidRun.status !== 0) {
    throw { leasesDestinationInvalid: `commit "${cleanCommit}" could not be resolved in clone ${cloneDir}` }
  }
  const newTargetOid = targetOidRun.stdout.trim()

  const rRef = effectRef(cleanCard, cleanOp)
  const fRef = fenceRef(cleanCard)
  const oldTargetOid = readBareRef(destGitDir, cleanTargetRef, { env, spawn }) ?? ZERO_OID
  const curFenceOid = readBareRef(destGitDir, fRef, { env, spawn })
  let prevSeq = 0
  if (curFenceOid) {
    const tempRef = `refs/desk-fence-fetch/${process.pid}-${randomUUID()}`
    const fetchFence = runGit(["-C", cloneDir, "fetch", "--quiet", "--no-tags", destGitDir, `+${fRef}:${tempRef}`], { env, spawn })
    if (fetchFence.status !== 0) throw { leasesDestinationUnavailable: gitFailure(fetchFence, "cannot fetch current fence commit from destination") }
    runGit(["-C", cloneDir, "update-ref", "-d", tempRef], { env, spawn })
    const prevFence = readBareJsonBlob(destGitDir, curFenceOid, "fence.json", { env, spawn })
    if (isPlainObject(prevFence) && typeof prevFence.seq === "number") prevSeq = prevFence.seq
  }

  const nowIso = new Date(now).toISOString()
  const receiptJson = {
    schemaVersion: 1,
    kind: EFFECT_RECEIPT_KIND,
    destinationId: manifest.destinationId,
    card: cleanCard,
    operationId: cleanOp,
    generation: cleanToken,
    owner: cleanOwner,
    ...(cleanHost ? { host: cleanHost } : {}),
    targetRef: cleanTargetRef,
    oldTargetOid,
    newTargetOid,
    fencePrevOid: curFenceOid ?? ZERO_OID,
    committedAt: nowIso,
  }
  const receiptCommit = createCloneCommit(cloneDir, {
    fileName: "receipt.json",
    json: receiptJson,
    parentOid: null,
    subject: `receipt ${cleanCard} ${cleanOp}`,
    env,
    spawn,
  })

  const fenceJson = {
    schemaVersion: 1,
    kind: "effect",
    status: "active",
    destinationId: manifest.destinationId,
    card: cleanCard,
    generation: cleanToken,
    owner: cleanOwner,
    ...(cleanHost ? { host: cleanHost } : {}),
    operationId: cleanOp,
    receiptRef: rRef,
    receiptCommit,
    targetRef: cleanTargetRef,
    oldTargetOid,
    newTargetOid,
    seq: prevSeq + 1,
    recordedAt: nowIso,
  }
  const fenceCommit = createCloneCommit(cloneDir, {
    fileName: "fence.json",
    json: fenceJson,
    parentOid: curFenceOid,
    subject: `fence effect ${cleanCard} ${cleanOp}`,
    env,
    spawn,
  })

  const pushArgs = [
    "-C", cloneDir,
    "push", "--quiet", "--atomic",
    `--force-with-lease=${cleanTargetRef}:${oldTargetOid === ZERO_OID ? "" : oldTargetOid}`,
    `--force-with-lease=${rRef}:`,
    `--force-with-lease=${fRef}:${curFenceOid ?? ""}`,
    destGitDir,
    `${newTargetOid}:${cleanTargetRef}`,
    `${receiptCommit}:${rRef}`,
    `${fenceCommit}:${fRef}`,
  ]
  const pushed = runGit(pushArgs, { env, spawn })
  if (pushed.status === 0) {
    return {
      published: true,
      card: cleanCard,
      operationId: cleanOp,
      destination: destGitDir,
      targetRef: cleanTargetRef,
      oldTargetOid,
      newTargetOid,
      receiptRef: rRef,
      receiptCommit,
      fenceRef: fRef,
      fenceHead: fenceCommit,
      generation: cleanToken,
      status: [`${cleanCard}: atomically published ${cleanOp} to ${cleanTargetRef} (${newTargetOid.slice(0, 12)}) under generation ${cleanToken.slice(0, 12)}`],
    }
  }

  const matched = REJECT_CODE_RE.exec(pushed.stderr)
  let reason = matched ? matched[1] : "push_rejected"
  const detail = matched ? matched[2].trim() : gitFailure(pushed, "atomic push was rejected by destination")
  if (!matched && readBareRef(destGitDir, rRef, { env, spawn }) !== null) reason = "duplicate_operation_id"
  else if (!matched && TRANSIENT_LOCK_RE.test(pushed.stderr)) reason = "ref_cas_conflict"
  return {
    published: false,
    reason,
    detail,
    card: cleanCard,
    operationId: cleanOp,
    destination: destGitDir,
    targetRef: cleanTargetRef,
    generation: cleanToken,
    status: [`${cleanCard}: destination rejected ${cleanOp} (${reason}: ${detail}); run drains leases status and readback before retrying`],
  }
}

/** Validates and normalizes an optional `effect.proof` object cleanly (throws coded error on malformed fields). */
export function normalizeEffectProof(raw, fieldPath, errorKey) {
  if (!isPlainObject(raw)) throw { [errorKey]: `${fieldPath} must be a JSON object` }
  const allowed = new Set([
    "kind", "schemaVersion", "destinationGitDir", "destinationId", "authorityGitDir", "card",
    "operationId", "targetRef", "receiptRef", "receiptCommit", "generation",
    "fenceRef", "fenceHead", "fenceStatus", "fenceGeneration", "hookDigest",
  ])
  for (const k of Object.keys(raw)) {
    if (!allowed.has(k)) throw { [errorKey]: `${fieldPath} contains unsupported field "${k}"` }
  }
  if (raw.kind !== FENCE_MANIFEST_KIND) throw { [errorKey]: `${fieldPath}.kind must be "${FENCE_MANIFEST_KIND}"` }
  if (raw.schemaVersion !== 1) throw { [errorKey]: `${fieldPath}.schemaVersion must be 1` }
  const out = { kind: raw.kind, schemaVersion: 1 }
  for (const k of ["destinationGitDir", "destinationId", "authorityGitDir", "card", "operationId"]) {
    const clean = nonEmptyTrimmed(raw[k])
    if (!clean) throw { [errorKey]: `${fieldPath}.${k} must be a non-empty string` }
    out[k] = clean
  }
  if (raw.targetRef !== undefined) {
    const clean = nonEmptyTrimmed(raw.targetRef)
    if (!clean) throw { [errorKey]: `${fieldPath}.targetRef must be a non-empty string when provided` }
    out.targetRef = clean
  }
  const cleanReceiptRef = nonEmptyTrimmed(raw.receiptRef)
  if (!cleanReceiptRef) throw { [errorKey]: `${fieldPath}.receiptRef must be a non-empty string` }
  out.receiptRef = cleanReceiptRef
  if (raw.receiptCommit === null) {
    out.receiptCommit = null
  } else if (typeof raw.receiptCommit === "string" && OID_RE.test(raw.receiptCommit)) {
    out.receiptCommit = raw.receiptCommit
  } else {
    throw { [errorKey]: `${fieldPath}.receiptCommit must be a commit OID or null` }
  }
  if (raw.generation !== undefined) {
    if (typeof raw.generation !== "string" || !OID_RE.test(raw.generation)) {
      throw { [errorKey]: `${fieldPath}.generation must be a commit OID when provided` }
    }
    out.generation = raw.generation
  }
  const cleanFenceRef = nonEmptyTrimmed(raw.fenceRef)
  if (!cleanFenceRef) throw { [errorKey]: `${fieldPath}.fenceRef must be a non-empty string` }
  out.fenceRef = cleanFenceRef
  if (typeof raw.fenceHead !== "string" || !OID_RE.test(raw.fenceHead)) {
    throw { [errorKey]: `${fieldPath}.fenceHead must be a commit OID` }
  }
  out.fenceHead = raw.fenceHead
  if (raw.fenceStatus !== "active" && raw.fenceStatus !== "frozen") {
    throw { [errorKey]: `${fieldPath}.fenceStatus must be "active" or "frozen"` }
  }
  out.fenceStatus = raw.fenceStatus
  if (typeof raw.fenceGeneration !== "string" || !OID_RE.test(raw.fenceGeneration)) {
    throw { [errorKey]: `${fieldPath}.fenceGeneration must be a commit OID` }
  }
  out.fenceGeneration = raw.fenceGeneration
  if (typeof raw.hookDigest !== "string" || !/^[0-9a-f]{64}$/u.test(raw.hookDigest)) {
    throw { [errorKey]: `${fieldPath}.hookDigest must be a 64-hex SHA-256 digest` }
  }
  out.hookDigest = raw.hookDigest
  return out
}

/** Synchronous structural verification of an effect's fenced-destination proof (blocks bare caller-supplied `"fenced"` flags). */
export function checkStructuralEffectProof(fx, expectedCard) {
  if (fx.fencing !== "fenced") return { ok: true }
  const p = fx.proof
  if (!p) {
    return {
      ok: false,
      code: "unverified_destination_fencing",
      detail: `destination ${fx.destination} for effect ${fx.key} claimed fencing "fenced" without verifiable destination proof; run drains leases readback against an opt-in fenced destination`,
    }
  }
  if (fx.destination !== p.destinationGitDir) {
    return { ok: false, code: "unverified_destination_fencing", fencing: "unfenced", detail: `effect ${fx.key} destination ${fx.destination} does not match proof destinationGitDir ${p.destinationGitDir}` }
  }
  if (p.card !== expectedCard || p.operationId !== fx.key) {
    return { ok: false, code: "unverified_destination_fencing", detail: `effect ${fx.key} proof card/operationId does not match ${expectedCard}/${fx.key}` }
  }
  if (p.receiptRef !== effectRef(expectedCard, fx.key) || p.fenceRef !== fenceRef(expectedCard)) {
    return { ok: false, code: "unverified_destination_fencing", detail: `effect ${fx.key} proof ref paths do not match ${expectedCard}/${fx.key}` }
  }
  if (p.hookDigest !== CANONICAL_GATE_DIGEST) {
    return { ok: false, code: "unverified_destination_fencing", detail: `effect ${fx.key} proof hookDigest does not match Desk's canonical receive gate` }
  }
  if (p.fenceStatus !== "frozen") {
    return { ok: false, code: "unverified_destination_fencing", detail: `effect ${fx.key} proof was taken while destination fence was "${p.fenceStatus}", not "frozen" after handoff` }
  }
  if (fx.state === "applied" && (!p.receiptCommit || !p.targetRef || !p.generation)) {
    return { ok: false, code: "unverified_destination_fencing", detail: `applied effect ${fx.key} proof is missing receiptCommit, targetRef, or generation` }
  }
  if (fx.state === "absent" && (p.receiptCommit !== null || p.targetRef !== undefined || p.generation !== undefined)) {
    return { ok: false, code: "unverified_destination_fencing", detail: `absent effect ${fx.key} proof must not carry receiptCommit, targetRef, or generation` }
  }
  return { ok: true }
}

/**
 * Live verification of one effect's fenced-destination proof against the actual destination repository and
 * bound lease authority (`authorityGitDir`). Proves hooks are intact, destination is bound to THIS authority
 * and card, fence freeze falls strictly inside `(fromToken, transferToken]`, and durable refs match the claimed state.
 */
export function verifyEffectReadbackProof(fx, { card, authorityGitDir, fromToken, transferToken, acceptedOid = null, env, spawn = spawnSync, platform = process.platform, destCache = null }) {
  if (fx.fencing !== "fenced") return { ok: true }
  const structural = checkStructuralEffectProof(fx, card)
  if (!structural.ok) return structural
  if (!authorityGitDir) {
    return { ok: false, code: "unverified_destination_fencing", detail: `destination ${fx.destination} for effect ${fx.key} cannot be verified without a local bare Git lease authority` }
  }
  const p = fx.proof
  const destKey = `${p.destinationGitDir}\0${authorityGitDir}\0${card}`
  let verified = destCache?.get(destKey)
  if (!verified) {
    verified = verifyFencedDestination({
      destination: p.destinationGitDir,
      expectedAuthorityGitDir: authorityGitDir,
      expectedCard: card,
      env,
      spawn,
      platform,
    })
    destCache?.set(destKey, verified)
  }
  if (!verified.ok) {
    return { ok: false, code: "unverified_destination_fencing", fencing: verified.fencing, detail: `live destination verification failed for ${fx.key} (${verified.detail})` }
  }
  if (fx.destination !== verified.destinationGitDir || p.destinationId !== verified.manifest.destinationId || p.destinationGitDir !== verified.destinationGitDir || p.authorityGitDir !== verified.authorityGitDir) {
    return { ok: false, code: "unverified_destination_fencing", detail: `effect ${fx.key} proof identity disagrees with destination ${verified.destinationGitDir}` }
  }
  if (
    typeof fromToken !== "string" ||
    !OID_RE.test(fromToken) ||
    p.fenceGeneration === fromToken ||
    !isBareAncestor(authorityGitDir, fromToken, p.fenceGeneration, { env, spawn })
  ) {
    return { ok: false, code: "unverified_destination_fencing", detail: `effect ${fx.key} proof freeze generation does not follow handoff fromToken` }
  }
  if (transferToken && OID_RE.test(transferToken) && !isBareAncestor(authorityGitDir, p.fenceGeneration, transferToken, { env, spawn })) {
    return { ok: false, code: "unverified_destination_fencing", detail: `effect ${fx.key} proof freeze generation is outside the active transfer lineage` }
  }
  const fenceIdx = verified.fenceCommits.findIndex((entry) => entry.oid === p.fenceHead)
  if (fenceIdx === -1) {
    return { ok: false, code: "unverified_destination_fencing", detail: `effect ${fx.key} proof fenceHead is not on destination fence chain` }
  }
  const fenceObj = verified.fenceCommits[fenceIdx].fence
  if (fenceObj.status !== "frozen" || fenceObj.generation !== p.fenceGeneration) {
    return { ok: false, code: "unverified_destination_fencing", detail: `effect ${fx.key} proof fenceHead commit does not record a frozen fence at ${p.fenceGeneration.slice(0, 12)}` }
  }

  const chainedReceipt = verified.receiptMap.get(p.receiptRef) ?? null
  if (fx.state === "applied") {
    if (!matchesTargetRef(p.targetRef, verified.manifest.targetRefs)) {
      return { ok: false, code: "unverified_destination_fencing", fencing: "unfenced", detail: `effect ${fx.key} targetRef ${p.targetRef} is outside destination targetRefs` }
    }
    if (!chainedReceipt || chainedReceipt.receiptCommit !== p.receiptCommit || chainedReceipt.fenceIndex > fenceIdx) {
      return { ok: false, code: "uncertain_effect_outcome", detail: `effect ${fx.key} receipt ref ${p.receiptRef} disagrees with proof receiptCommit or fence position` }
    }
    const receipt = readBareJsonBlob(verified.destinationGitDir, p.receiptCommit, "receipt.json", { env, spawn })
    if (
      !isPlainObject(receipt) ||
      receipt.kind !== EFFECT_RECEIPT_KIND ||
      receipt.destinationId !== p.destinationId ||
      receipt.card !== card ||
      receipt.operationId !== fx.key ||
      receipt.generation !== p.generation ||
      receipt.targetRef !== p.targetRef ||
      receipt.newTargetOid !== fx.ref ||
      !isBareAncestor(verified.destinationGitDir, fx.ref, p.targetRef, { env, spawn }) ||
      !isBareAncestor(authorityGitDir, p.generation, fromToken, { env, spawn })
    ) {
      return { ok: false, code: "uncertain_effect_outcome", detail: `effect ${fx.key} durable receipt or target reachability disagrees with readback proof` }
    }
  } else if (fx.state === "absent") {
    if (chainedReceipt !== null) {
      if (!acceptedOid || chainedReceipt.fenceIndex <= fenceIdx) {
        return { ok: false, code: "uncertain_effect_outcome", detail: `effect ${fx.key} was reported absent but receipt ref ${p.receiptRef} exists at or before transfer freeze` }
      }
      const receipt = readBareJsonBlob(verified.destinationGitDir, chainedReceipt.receiptCommit, "receipt.json", { env, spawn })
      if (
        !isPlainObject(receipt) ||
        receipt.kind !== EFFECT_RECEIPT_KIND ||
        receipt.destinationId !== p.destinationId ||
        receipt.card !== card ||
        receipt.operationId !== fx.key ||
        typeof receipt.generation !== "string" ||
        !OID_RE.test(receipt.generation) ||
        !isBareAncestor(authorityGitDir, acceptedOid, receipt.generation, { env, spawn })
      ) {
        return { ok: false, code: "uncertain_effect_outcome", detail: `effect ${fx.key} receipt predates transfer acceptance or has invalid metadata, contradicting absent readback` }
      }
    }
  }
  return { ok: true }
}

/** Verifies monotonic proof alignment between pre-transfer `oldFx` and post-transfer `newFx` on the same transfer lineage. */
export function checkReconciledProofs(oldFx, newFx, { live = false, authorityGitDir = null, env, spawn = spawnSync } = {}) {
  const op = oldFx.proof
  const np = newFx.proof
  if (!op || !np) return { ok: true }
  if (oldFx.destination !== op.destinationGitDir || newFx.destination !== np.destinationGitDir) {
    return { ok: false, detail: `effect ${oldFx.key} destination disagrees with proof.destinationGitDir` }
  }
  for (const field of ["destinationGitDir", "destinationId", "authorityGitDir", "card", "operationId", "receiptRef", "receiptCommit", "targetRef", "generation", "fenceRef", "hookDigest"]) {
    if ((op[field] ?? null) !== (np[field] ?? null)) {
      return { ok: false, detail: `effect ${oldFx.key} proof.${field} changed between pre-transfer and post-transfer readback` }
    }
  }
  if (!live) return { ok: true }
  if (op.fenceHead !== np.fenceHead) {
    if (!isBareAncestor(op.destinationGitDir, op.fenceHead, np.fenceHead, { env, spawn })) {
      return { ok: false, detail: `effect ${oldFx.key} post-transfer fenceHead does not descend from pre-transfer fenceHead` }
    }
  }
  if (op.fenceGeneration !== np.fenceGeneration) {
    const authDir = authorityGitDir ?? op.authorityGitDir
    if (!isBareAncestor(authDir, op.fenceGeneration, np.fenceGeneration, { env, spawn })) {
      return { ok: false, detail: `effect ${oldFx.key} post-transfer fenceGeneration does not descend from pre-transfer fenceGeneration` }
    }
  }
  return { ok: true }
}

// Reads a checkout's branch, upstream and the commits both point at straight from `.git` without starting Git, and moves the checked-out branch there. Each Git
// process costs tens of milliseconds on a quiet machine and seconds when the machine is loaded, so the pull path asks Git
// only what it cannot read from a file. Anything unusual (a detached HEAD, a branch with no upstream, an unreadable file)
// answers null and the caller asks Git instead.

import { spawnSync } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { appendFileSync, closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { deflateSync, inflateSync } from "node:zlib"
import { CHAINED_NAME, TOOL_COMMIT_ENV, cardCounterpartPath, cardDoneEvidenceState, hookScript, isCardPath } from "../desk/card-commit-guard.js"
import { branchLockHolder, clearDeadBranchLock, withBranchLock } from "../util/branch-lock.js"
import { REBASE_HELD, rebaseDir } from "../util/rebase.js"
import { canonicalPath } from "../util/paths.js"

const SHA = /^[0-9a-f]{40,64}$/u
const IDENT_TIMEOUT_MS = 10_000
// Settings, as `git var -l` lists them, that change how Git moves or logs a branch.
const OWN_REF_RULES = /^(?:core\.(?:hookspath|sharedrepository)\b|extensions\.(?:objectformat|refstorage)\b|hook\.|core\.logallrefupdates(?!=true$)|core\.bare(?!=false$))/iu

function readText(file) {
  try {
    return readFileSync(file, "utf8")
  } catch {
    return ""
  }
}

// The directory holding this checkout's HEAD, and the one holding refs and config (the same unless this is a linked worktree).
// Walks up from subfolders (such as `<deskRoot>/<track>/<slug>`) so card commits from nested directories avoid spawning Git too.
export function gitDirs(root) {
  let dir = path.resolve(root)
  for (;;) {
    const entry = lstatSync(dir, { throwIfNoEntry: false })
    if (!entry?.isDirectory() || path.basename(dir) === ".git") return null
    const dot = path.join(dir, ".git")
    const stats = statSync(dot, { throwIfNoEntry: false })
    if (stats !== undefined) {
      if (stats.isDirectory()) return { top: dir, gitDir: dot, commonDir: dot }
      const pointer = /^gitdir:\s*(.+?)\s*$/mu.exec(readText(dot))
      if (pointer === null) return null
      const gitDir = path.resolve(dir, pointer[1])
      const common = readText(path.join(gitDir, "commondir")).trim()
      return { top: dir, gitDir, commonDir: common ? path.resolve(gitDir, common) : gitDir }
    }
    const parent = path.dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

// Unlike the fast path for Git commands, the write guard must also find a
// checkout opened through a symlink, including from a folder below the link.
export const writeGitDir = root => gitDirs(canonicalPath(root))?.gitDir

// Git can read orig-head before creating rebase-merge. In that gap a pull
// that fetched a new tip has already named itself in the upstream reflog.
// This is only a hint: never let an old or cancelled pull block later saves.
export function pullStarting(root, gitDir) {
  if (!gitDir) return false
  const modified = file => statSync(file, { throwIfNoEntry: false })?.mtimeMs
  const fetchFile = path.join(gitDir, "FETCH_HEAD")
  const fetched = modified(fetchFile)
  const moved = modified(path.join(gitDir, "logs/HEAD"))
  if (!fetched || Date.now() - fetched > 3000 || moved >= fetched) return false
  const top = canonicalPath(root)
  const refs = readUpstreamRefs(top)
  if (!refs || refs.head === refs.target || !readText(fetchFile).startsWith(`${refs.target}\t\t`)) return false
  const log = path.join(gitDirs(top).commonDir, "logs", refs.tracking)
  if (modified(log) <= moved) return false
  const latest = readText(log).trimEnd().split("\n").at(-1)
  return latest.includes(` ${refs.target} `) && /\tpull .*--rebase\b/u.test(latest)
}

function branchSettings(config, branch) {
  const header = `[branch "${branch}"]`
  const settings = {}
  let inside = false
  for (const raw of config.split(/\r?\n/u)) {
    const line = raw.trim()
    if (line.startsWith("[")) inside = line.toLowerCase() === header.toLowerCase()
    else if (inside) {
      const match = /^(remote|merge)\s*=\s*(.+)$/iu.exec(line)
      if (match !== null) settings[match[1].toLowerCase()] = match[2].trim()
    }
  }
  return settings
}

// Nothing is there, and nothing stands where one of its folders would be: a branch `topic` can have replaced `topic/one`,
// and then Git finds no ref, whatever is packed.
// With the repository itself out of reach, that isn't known.
function absent(commonDir, ref) {
  const parts = ref.split("/")
  for (let n = parts.length; n >= 0; n -= 1) {
    try {
      return lstatSync(path.join(commonDir, ...parts.slice(0, n))).isDirectory() && n < parts.length
    } catch (error) {
      if (error.code !== "ENOENT") return false
    }
  }
  return false
}

function refValue(commonDir, ref) {
  const loose = readText(path.join(commonDir, ref)).trim()
  if (SHA.test(loose)) return loose
  // A file that names another ref, or can't be read, still counts for Git before anything packed.
  if (!absent(commonDir, ref)) return null
  for (const line of (readText(path.join(commonDir, "packed-refs"))).split(/\r?\n/u)) {
    const [sha, name] = line.split(" ")
    if (name === ref && SHA.test(sha)) return sha
  }
  return null
}

/**
 * `{ branch, remote, merge, tracking, head, target }` for the checked-out branch and the remote-tracking ref it follows, or
 * null when this is not a plain branch with a plain upstream Git can be left out of.
 */
export function readUpstreamRefs(root, { forDelivery = false } = {}) {
  const dirs = gitDirs(root)
  if (dirs === null) return null
  const branch = /^ref: refs\/heads\/(.+?)\s*$/u.exec(readText(path.join(dirs.gitDir, "HEAD")))?.[1]
  const config = readText(path.join(dirs.commonDir, "config"))
  if (branch === undefined || config === "") return null
  const { remote, merge } = branchSettings(config, branch)
  if (remote === undefined || remote === "." || merge === undefined || !merge.startsWith("refs/heads/")) return null
  // A conventional tracking ref can outlive a change to the fetch rule. Let Git resolve custom mappings before delivery.
  if (forDelivery && sectionValue(config, `[remote "${remote}"]`, "fetch") !== `+refs/heads/*:refs/remotes/${remote}/*`) return null
  const tracking = `refs/remotes/${remote}/${merge.slice("refs/heads/".length)}`
  const head = refValue(dirs.commonDir, `refs/heads/${branch}`)
  const target = refValue(dirs.commonDir, tracking)
  return head === null || target === null ? null : { branch, remote, merge, tracking, head, target }
}

const ENV_KEY = /^(?:git_|home$|xdg_config_home$)/iu
function effectiveEnv(env) {
  if (!env) return process.env
  const merged = {}
  for (const source of [process.env, env]) {
    for (const [k, v] of Object.entries(source)) merged[ENV_KEY.test(k) ? k.toUpperCase() : k] = v
  }
  return merged
}

const hasEnvVar = (active, ...names) => names.some((name) => active[name] !== undefined)

// A checkout Git can be left out of: a plain `.git` folder in `root` (so `root` is the top of the work tree), the files
// backend for refs, and no environment variable that points Git somewhere else.
function plainCheckout(root, active) {
  if (hasEnvVar(active, "GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_REFERENCE_BACKEND")) return null
  const dirs = gitDirs(root)
  if (dirs === null) return null
  if (statSync(path.join(dirs.commonDir, "reftable"), { throwIfNoEntry: false }) !== undefined) return null
  // Refs can also be kept in another folder altogether.
  if (/\brefstorage\b/iu.test(readText(path.join(dirs.commonDir, "config")))) return null
  return dirs
}

const answer = (stdout) => ({ status: 0, signal: null, error: undefined, stdout: `${stdout}\n`, stderr: "" })
const OWN_REF = /^refs\/worktree\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/u
const quiet = (arg) => arg === "-q" || arg === "--quiet"
const same = (args, ...wanted) => args.length === wanted.length && args.every((arg, i) => arg === wanted[i])

// A git-path that always lives in the shared git folder or in the checkout's own one, as Git itself decides.
const SHARED_PATHS = /^(?:config|packed-refs|objects|refs|hooks|info|lfs|modules)(?:\/|$)/u

function gitPath(dirs, name) {
  // Sparse patterns are the worktree-specific exception under info/.
  return path.join(name !== "info/sparse-checkout" && SHARED_PATHS.test(name) ? dirs.commonDir : dirs.gitDir, name)
}

function sectionValue(config, header, name) {
  let inside = false
  let value
  for (const raw of config.split(/\r?\n/u)) {
    const line = raw.trim()
    if (line.startsWith("[")) inside = line === header
    else if (inside) {
      const match = /^([A-Za-z]+)\s*=\s*(.*)$/u.exec(line)
      if (match !== null && match[1].toLowerCase() === name) {
        // Fetch rules accumulate. Only Git can choose the tracking ref when more than one applies.
        if (name === "fetch" && value !== undefined) return undefined
        value = match[2].trim()
      }
    }
  }
  return value === "" ? undefined : value
}

/**
 * What `git -C root <args>` would print, for the few read-only questions the save and pull paths ask over and over, read
 * from `.git` files instead of a process. A `spawnSync`-shaped answer, or null when Git must be asked (any other command, a
 * detached HEAD, a ref or setting the files do not plainly hold, a folder below the top of its work tree).
 */
// An include whose path isn't alone on its line as Git would read it: quoted, commented, continued, or on the section's own line.
const ODD_INCLUDE = /^\s*\[\s*include[^\]\n]*\][^\S\n]*[^\s#;]|^\s*path\s*=.*["#;\\]|^\s*path\s*=\s*(?:%\(|~[^/])/imu

// A config file's text with every file it includes (whatever the include's condition) appended; null past a few levels, or
// when an include is written in a way only Git reads.
function withIncludes(file, active, depth = 0) {
  const text = readText(file)
  if (!/^\s*\[\s*include/imu.test(text)) return text
  if (depth > 3 || ODD_INCLUDE.test(text)) return null
  const home = active.HOME || os.homedir()
  const parts = [text]
  for (const [, target] of text.matchAll(/^\s*path\s*=\s*(.+?)\s*$/gimu)) {
    const inner = withIncludes(path.resolve(path.dirname(file), target.replace(/^~(?=\/)/u, home)), active, depth + 1)
    if (inner === null) return null
    parts.push(inner)
  }
  return parts.join("\n")
}

// Command-line Git config passed via environment: GIT_CONFIG_PARAMETERS and GIT_CONFIG_KEY_0..N-1 / GIT_CONFIG_VALUE_0..N-1
// bounded strictly by GIT_CONFIG_COUNT (ignoring leftover indices >= count, and deferring to Git on malformed or incomplete
// entries, include directives, or a GIT_CONFIG file override).
function envConfig(active) {
  if (active.GIT_CONFIG) return null
  const entries = []
  const params = active.GIT_CONFIG_PARAMETERS
  if (params) {
    if (/\binclude(?:if)?\./iu.test(params)) return null
    entries.push(params)
  }
  const rawCount = active.GIT_CONFIG_COUNT
  if (rawCount !== undefined && rawCount !== "") {
    if (!/^\d+$/u.test(rawCount)) return null
    const count = Number(rawCount)
    for (let i = 0; i < count; i += 1) {
      const key = active[`GIT_CONFIG_KEY_${i}`]
      const value = active[`GIT_CONFIG_VALUE_${i}`]
      if (key === undefined || value === undefined || !key.includes(".") || /^include(?:if)?\./iu.test(key)) return null
      entries.push(`${key}=${value}`)
    }
  }
  return entries
}

// Every config file and environment setting Git reads outside the repository, as one text; null when it cannot all be read.
function outerConfig(active) {
  const env = envConfig(active)
  if (env === null) return null
  const home = active.HOME || os.homedir()
  const systemConfig = active.GIT_CONFIG_NOSYSTEM === "1" ? null : (active.GIT_CONFIG_SYSTEM ?? "/etc/gitconfig")
  const files = [active.GIT_CONFIG_GLOBAL, home && path.join(home, ".gitconfig"), active.XDG_CONFIG_HOME ? path.join(active.XDG_CONFIG_HOME, "git", "config") : home && path.join(home, ".config", "git", "config"), systemConfig]
  const texts = files.filter(Boolean).map((file) => withIncludes(file, active))
  return texts.includes(null) ? null : [...texts, ...env].join("\n")
}

/** True when no configuration anywhere (this repository's, the user's, the machine's, the environment's) mentions `key`. */
function configSilentOn(dirs, key, active) {
  const outer = outerConfig(active)
  const local = withIncludes(path.join(dirs.commonDir, "config"), active)
  if (outer === null || local === null) return false
  return !new RegExp(key, "iu").test(`${outer}\n${local}\n${readText(path.join(dirs.gitDir, "config.worktree"))}`)
}

/** What `git stripspace` writes for `text`: trailing blanks cut, runs of empty lines made one, the edges trimmed. */
export function stripspace(text) {
  const out = []
  for (const raw of text.split("\n")) {
    const line = raw.replace(/[ \t\r\f\v]+$/u, "")
    if (line === "" && (out.length === 0 || out[out.length - 1] === "")) continue
    out.push(line)
  }
  while (out.length > 0 && out[out.length - 1] === "") out.pop()
  return out.length === 0 ? "" : `${out.join("\n")}\n`
}

/** True when `root` sits inside a directory tree that holds a `.git` entry. */
export function hasGitDir(root) {
  try {
    return gitDirs(root) !== null
  } catch {
    return false
  }
}

const BOOL_VALUES = new Map([
  ["true", "true"], ["yes", "true"], ["on", "true"], ["1", "true"],
  ["false", "false"], ["no", "false"], ["off", "false"], ["0", "false"],
])

// Reads a plain boolean `[core]` setting (`filemode`/`symlinks`) from `.git/config` when no outer config,
// worktree config or include directive mentions it; anything unusual hands back to Git.
function localCoreBool(dirs, key, active) {
  const outer = outerConfig(active)
  if (outer === null) return null
  const worktree = readText(path.join(dirs.gitDir, "config.worktree"))
  const pattern = new RegExp(key, "iu")
  if (pattern.test(outer) || pattern.test(worktree)) return null
  const local = readText(path.join(dirs.commonDir, "config"))
  if (/^\s*\[\s*include/imu.test(local)) return null
  let inside = false
  let value
  for (const raw of local.split(/\r?\n/u)) {
    const line = raw.trim()
    if (line === "" || line.startsWith("#") || line.startsWith(";")) continue
    if (line.startsWith("[")) {
      inside = line.toLowerCase() === "[core]"
      continue
    }
    if (!inside) continue
    const match = /^([A-Za-z]+)(?:\s*=\s*(.*))?$/u.exec(line)
    if (match === null || match[1].toLowerCase() !== key) continue
    if (match[2] === undefined || /["\\#;]/u.test(match[2])) return null
    const normalized = BOOL_VALUES.get(match[2].trim().toLowerCase())
    if (normalized === undefined) return null
    value = normalized
  }
  return value === undefined ? { ...answer(""), status: 1, stdout: "" } : answer(value)
}

const SHA1 = /^[0-9a-f]{40}$/u
const SAFE_INDEX_EXTS = new Set(["TREE", "REUC", "UNTR", "FSMN", "EOIE", "IEOT"])
const INDEX_CONFIG_GUARDS = "(?:objectformat|splitindex|sparsecheckout|index\\.sparse)"
const CLEAN_CONFIG_GUARDS = "(?:objectformat|autocrlf|safecrlf|\\beol\\b|attributesfile|\\[\\s*attr\\s*\\]|\\battr\\.tree\\b|\\bworktree\\b)"
const UNQUOTED_ASCII = /^[\x20-\x7e]+$/u

const isPlainPath = (p) => typeof p === "string" && p.length > 0 && !p.startsWith(":") && !/^[A-Za-z]:/u.test(p) &&
  !/[\\\0*?[\]]/u.test(p) && !p.split("/").some((seg) => seg === "" || seg === "." || seg === ".." || seg.toLowerCase() === ".git")
// Whether a path or one of its folders is in a set: a lookup per folder, so matching a big index against many paths stays linear.
const under = (name, set) => {
  for (let i = name.indexOf("/"); ; i = name.indexOf("/", i + 1)) {
    if (set.has(i < 0 ? name : name.slice(0, i))) return true
    if (i < 0) return false
  }
}
const pathSets = new WeakMap()
const setsOf = (paths) => pathSets.get(paths) ??
  pathSets.set(paths, { exact: new Set(paths), folded: new Set(paths.map((p) => p.toLowerCase())) }).get(paths)
const matchesPath = (entryPath, paths) => under(entryPath, setsOf(paths).exact)
const hasCaseCollision = (entries, paths) => entries.some((entry) =>
  !matchesPath(entry.path, paths) && under(entry.path.toLowerCase(), setsOf(paths).folded))
const atRepoTop = (root, dirs) => path.relative(dirs.top, path.resolve(root)) === ""
const asBuffer = (input) => (Buffer.isBuffer(input) ? input : Buffer.from(input, "utf8"))
const blobSha = (buf) => createHash("sha1").update(`blob ${buf.length}\0`).update(buf).digest("hex")
const sortUtf8 = (list) => list.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
const isNfc = (value) => value === value.normalize("NFC")

function plainWorktree(dirs, active) {
  if (!configSilentOn(dirs, "\\bworktree\\b", active)) return false
  const bare = localCoreBool(dirs, "bare", active)
  return bare !== null && bare.stdout.trim() !== "true"
}

function hasSymlinkAncestor(top, relPath) {
  let cur = top
  for (const seg of relPath.split("/").slice(0, -1)) {
    cur = path.join(cur, seg)
    if (lstatSync(cur, { throwIfNoEntry: false })?.isSymbolicLink()) return true
  }
  return false
}

function parsePathspecCommand(args, prefix, active) {
  if (hasEnvVar(active, "GIT_ICASE_PATHSPECS") || args.length < prefix.length + 2) return null
  for (let i = 0; i < prefix.length; i += 1) if (args[i] !== prefix[i]) return null
  let at = prefix.length
  const nul = args[at] === "-z"
  if (nul) at += 1
  if (args[at] !== "--") return null
  const paths = args.slice(at + 1)
  return paths.length > 0 && paths.every(isPlainPath) ? { nul, paths } : null
}

function formatPaths(list, nul) {
  if (list.length === 0) return { ...answer(""), stdout: "" }
  if (nul) return { ...answer(""), stdout: `${list.join("\0")}\0` }
  if (list.some((p) => !UNQUOTED_ASCII.test(p) || /["\\]/u.test(p))) return null
  return { ...answer(""), stdout: `${list.join("\n")}\n` }
}

// Reads a plain v2 Git index whose SHA-1 checksum validates and carries no entry-altering extensions (split/sparse index).
function readIndexFile(indexPath, dirs, active) {
  if (!configSilentOn(dirs, INDEX_CONFIG_GUARDS, active)) return null
  let buf
  try {
    buf = readFileSync(indexPath)
  } catch {
    return null
  }
  if (buf.length < 32 || buf.subarray(0, 4).toString("ascii") !== "DIRC") return null
  if (buf.readUInt32BE(4) !== 2) return null
  const count = buf.readUInt32BE(8)
  const bodyEnd = buf.length - 20
  if (!createHash("sha1").update(buf.subarray(0, bodyEnd)).digest().equals(buf.subarray(bodyEnd))) return null
  const body = buf.subarray(0, bodyEnd)
  const entries = []
  let offset = 12
  for (let i = 0; i < count; i += 1) {
    if (offset + 62 > bodyEnd) return null
    const mode = buf.readUInt32BE(offset + 24).toString(8)
    const sha = buf.subarray(offset + 40, offset + 60).toString("hex")
    const flags = buf.readUInt16BE(offset + 60)
    if ((flags & 0x4000) !== 0) return null
    const nul = body.indexOf(0, offset + 62)
    if (nul < 0) return null
    entries.push({ mode, sha, stage: (flags >> 12) & 0x3, path: buf.subarray(offset + 62, nul).toString("utf8") })
    offset += (nul - offset + 8) & ~7
  }
  while (offset < bodyEnd) {
    if (offset + 8 > bodyEnd) return null
    const sig = buf.subarray(offset, offset + 4).toString("ascii")
    const size = buf.readUInt32BE(offset + 4)
    if (!SAFE_INDEX_EXTS.has(sig) || offset + 8 + size > bodyEnd) return null
    offset += 8 + size
  }
  return entries
}

function readIndexEntries(dirs, active) {
  if (hasEnvVar(active, "GIT_INDEX_FILE")) return null
  return readIndexFile(path.join(dirs.gitDir, "index"), dirs, active)
}

// True only when pure JS can prove Desk's unmodified pre-commit done-evidence guard would pass for `env`'s index:
// non-desk repos and conflict-resolution states pass directly; otherwise every changed/added task card is verified
// against HEAD so a tool commit that moves a card into `status: done` without `evidence:` always runs the real hook.
// `change` is what the commit alters, `{ entries, gone }`, from a caller that knows it; without it the index says.
function fastPreCommitDoneGuardPasses(dirs, branch, active, env, change) {
  if (!statSync(path.join(dirs.top, "_meta"), { throwIfNoEntry: false })?.isDirectory()) return true
  if (!statSync(path.join(dirs.top, "_archive"), { throwIfNoEntry: false })?.isDirectory() &&
      !statSync(path.join(dirs.top, "desks"), { throwIfNoEntry: false })?.isDirectory()) return true
  if (["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD"].some((state) => statSync(path.join(dirs.gitDir, state), { throwIfNoEntry: false }) !== undefined)) return true
  const index = change?.entries ?? readIndexFile(env.GIT_INDEX_FILE ?? path.join(dirs.gitDir, "index"), dirs, active)
  if (index === null) return false
  const stagedCards = index.filter((entry) => entry.stage === 0 && isCardPath(entry.path))
  if (stagedCards.length === 0) return true
  if (branch === undefined) return false
  const headSha = refValue(dirs.commonDir, `refs/heads/${branch}`)
  if (headSha !== null && !SHA1.test(headSha)) return false
  const candidatePaths = [...new Set(stagedCards.flatMap((entry) => {
    const counterpart = cardCounterpartPath(entry.path)
    return [entry.path, counterpart]
  }))]
  const headEntries = headSha === null ? [] : readTreeEntries(dirs, headSha, candidatePaths, active)
  if (headEntries === null) return false
  const headMap = new Map(headEntries.map((entry) => [entry.path, entry.sha]))
  const indexPaths = new Set(index.map((entry) => entry.path.toLowerCase()))
  const holds = (cardPath) => change ? !change.gone.includes(cardPath) : indexPaths.has(cardPath.toLowerCase())
  const headWasDone = (cardPath) => {
    const oldSha = headMap.get(cardPath)
    if (oldSha === undefined) return false
    const oldBlob = readLooseObject(dirs.commonDir, oldSha)
    if (oldBlob?.type !== "blob") return null
    return cardDoneEvidenceState(oldBlob.data.toString("utf8")) !== "not_done"
  }
  for (const entry of stagedCards) {
    if (headMap.get(entry.path) === entry.sha) continue
    const blob = readLooseObject(dirs.commonDir, entry.sha)
    if (blob?.type !== "blob") return false
    if (cardDoneEvidenceState(blob.data.toString("utf8")) !== "done_without_evidence") continue
    const same = headWasDone(entry.path)
    if (same === true) continue
    if (same === null) return false
    const counterpart = cardCounterpartPath(entry.path)
    if (!holds(counterpart) && headWasDone(counterpart) === true) continue
    return false
  }
  return true
}

function readLooseObject(commonDir, sha) {
  let raw
  try {
    raw = inflateSync(readFileSync(path.join(commonDir, "objects", sha.slice(0, 2), sha.slice(2))))
  } catch {
    return null
  }
  if (createHash("sha1").update(raw).digest("hex") !== sha) return null
  const nul = raw.indexOf(0)
  if (nul < 0) return null
  const [type, sizeText] = raw.subarray(0, nul).toString("ascii").split(" ")
  const data = raw.subarray(nul + 1)
  return String(data.length) === sizeText ? { type, data } : null
}

// Keeps one object the way Git does: written whole and on disk under a temporary name `git gc` knows to clear, then renamed.
function writeLooseObject(commonDir, type, data) {
  const whole = Buffer.concat([Buffer.from(`${type} ${data.length}\0`), data])
  const sha = createHash("sha1").update(whole).digest("hex")
  const folder = path.join(commonDir, "objects", sha.slice(0, 2))
  const kept = path.join(folder, sha.slice(2))
  // Already kept: it needs only a new date, so that no clean-up takes it. Windows refuses a rename over a read-only file.
  if (readLooseObject(commonDir, sha) !== null) {
    const now = new Date()
    utimesSync(kept, now, now)
    return sha
  }
  mkdirSync(folder, { recursive: true })
  const draft = path.join(folder, `tmp_obj_${randomBytes(6).toString("hex")}`)
  try {
    const file = openSync(draft, "wx", 0o444)
    try {
      writeFileSync(file, deflateSync(whole))
      fsyncSync(file)
    } finally {
      closeSync(file)
    }
    renameSync(draft, kept)
  } catch (error) {
    rmSync(draft, { force: true })
    throw error
  }
  return sha
}

// A name or address Git would write as it stands. It trims some punctuation at the ends and drops a few characters anywhere.
const PLAIN_IDENT = /^[A-Za-z0-9](?:[A-Za-z0-9 _.@+-]*[A-Za-z0-9])?$/u
// A time zone by name. Git and Node read the other forms `TZ` can take differently.
const PLAIN_ZONE = /^(?:UTC|[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)+)$/u
// Settings that change how Git keeps an object or who it says made a commit.
const OWN_COMMIT_RULES = "objectformat|sharedrepository|commitencoding|\\bauthor\\b|\\bcommitter\\b"

/**
 * Makes the parentless commit `git hash-object -w`, `mktree` and `commit-tree` would make of one file, without starting Git.
 * The `GIT_AUTHOR_*` and `GIT_COMMITTER_*` variables win over `name` and `email`, as they do in Git. Returns the commit's id,
 * or null when Git must do it: another kind of repository, a setting or identity Git would treat in its own way, or a write
 * that failed, which Git can then explain.
 */
export function commitOneFile(root, { file, text, message, name, email }, env = process.env) {
  try {
    if (!lstatSync(path.join(root, ".git"), { throwIfNoEntry: false })) return null
    if (env.TZ !== undefined && !PLAIN_ZONE.test(env.TZ)) return null
    const dirs = plainCheckout(root, env)
    // Git looks further up when a `.git` folder holds no repository.
    if (dirs !== null && ![path.join(dirs.gitDir, "HEAD"), path.join(dirs.commonDir, "objects")].every((part) => statSync(part, { throwIfNoEntry: false }))) return null
    if (dirs === null || hasEnvVar(env, "GIT_OBJECT_DIRECTORY", "GIT_AUTHOR_DATE", "GIT_COMMITTER_DATE") || !configSilentOn(dirs, OWN_COMMIT_RULES, env)) return null
    const who = (role) => [env[`GIT_${role}_NAME`] ?? name, env[`GIT_${role}_EMAIL`] ?? email]
    const author = who("AUTHOR")
    const committer = who("COMMITTER")
    if (![...author, ...committer].every((part) => PLAIN_IDENT.test(part))) return null
    const now = new Date()
    const east = -now.getTimezoneOffset()
    const zone = `${east < 0 ? "-" : "+"}${String(Math.floor(Math.abs(east) / 60)).padStart(2, "0")}${String(Math.abs(east) % 60).padStart(2, "0")}`
    const signed = ([person, address]) => `${person} <${address}> ${Math.floor(now.getTime() / 1000)} ${zone}`
    const blob = writeLooseObject(dirs.commonDir, "blob", Buffer.from(text))
    const tree = writeLooseObject(dirs.commonDir, "tree", Buffer.concat([Buffer.from(`100644 ${file}\0`), Buffer.from(blob, "hex")]))
    return writeLooseObject(dirs.commonDir, "commit", Buffer.from(`tree ${tree}\nauthor ${signed(author)}\ncommitter ${signed(committer)}\n\n${message}\n`))
  } catch {
    return null
  }
}

// `paths` null lists this one folder, its folders included.
function walkTree(commonDir, data, prefix, paths, out) {
  let offset = 0
  while (offset < data.length) {
    const sp = data.indexOf(0x20, offset)
    const nul = sp < 0 ? -1 : data.indexOf(0, sp + 1)
    if (nul < 0 || nul + 21 > data.length) return false
    const mode = data.subarray(offset, sp).toString("ascii").padStart(6, "0")
    const name = data.subarray(sp + 1, nul).toString("utf8")
    const sha = data.subarray(nul + 1, nul + 21).toString("hex")
    offset = nul + 21
    const entryPath = prefix ? `${prefix}/${name}` : name
    const type = mode === "040000" ? "tree" : mode === "160000" ? "commit" : "blob"
    if (paths === null) out.push({ mode, type, sha, path: entryPath })
    else if (type === "tree") {
      if (paths.some((p) => entryPath === p || entryPath.startsWith(`${p}/`) || p.startsWith(`${entryPath}/`))) {
        const sub = readLooseObject(commonDir, sha)
        if (sub === null || sub.type !== "tree" || !walkTree(commonDir, sub.data, entryPath, paths, out)) return false
      }
    } else if (matchesPath(entryPath, paths)) {
      out.push({ mode, type, sha, path: entryPath })
    }
  }
  return true
}

function readTreeEntries(dirs, oid, paths, active) {
  if (hasEnvVar(active, "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES")) return null
  if (!configSilentOn(dirs, "objectformat", active)) return null
  let obj = readLooseObject(dirs.commonDir, oid)
  if (obj === null) return null
  if (obj.type === "commit") {
    const treeMatch = /^tree ([0-9a-f]{40})\n/u.exec(obj.data.toString("ascii"))
    obj = treeMatch ? readLooseObject(dirs.commonDir, treeMatch[1]) : null
  }
  if (obj === null || obj.type !== "tree") return null
  const out = []
  return walkTree(dirs.commonDir, obj.data, "", paths, out) ? out : null
}

function attributesFileHasRules(file) {
  return readText(file).split(/\r?\n/u).some((raw) => {
    const line = raw.trim()
    return line !== "" && !line.startsWith("#")
  })
}

// Whether Git's clean filters leave each file's bytes alone, for many files at once: what holds for the whole checkout is read once,
// and each attributes file once, so asking about every file in a big folder stays linear.
function cleanFiltersSilent(dirs, active, index = null) {
  const entries = index ?? readIndexEntries(dirs, active)
  const shared = !hasEnvVar(active, "GIT_ATTR_SOURCE") && configSilentOn(dirs, CLEAN_CONFIG_GUARDS, active) && entries !== null &&
    !entries.some((e) => e.path === ".gitattributes" || e.path.endsWith("/.gitattributes"))
  const home = active.HOME || os.homedir()
  const ruled = new Map()
  const hasRules = (file) => ruled.get(file) ?? ruled.set(file, attributesFileHasRules(file)).get(file)
  const top = [active.XDG_CONFIG_HOME ? path.join(active.XDG_CONFIG_HOME, "git", "attributes") : path.join(home, ".config", "git", "attributes"),
    path.join(dirs.commonDir, "info", "attributes"), "/etc/gitattributes", path.join(dirs.top, ".gitattributes")]
  return (relPath, buf) => {
    // When system config is active (notably Git for Windows's install-dir etc/gitconfig setting core.autocrlf), let Git handle CR bytes.
    if (!shared || (buf.includes(0x0d) && active.GIT_CONFIG_NOSYSTEM !== "1" && !active.GIT_CONFIG_SYSTEM)) return false
    let cur = dirs.top
    const dirsAttrs = relPath.split("/").slice(0, -1).map((seg) => path.join(cur = path.join(cur, seg), ".gitattributes"))
    return ![...top, ...dirsAttrs].some(hasRules)
  }
}

function fastUntracked(dirs, paths, nul, active) {
  if (!plainWorktree(dirs, active)) return null
  const entries = readIndexEntries(dirs, active)
  if (entries === null) return null
  const tracked = new Set(entries.map((e) => e.path))
  const trackedLower = new Set(entries.map((e) => e.path.toLowerCase()))
  const submodules = new Set(entries.filter((e) => e.mode === "160000").map((e) => e.path.toLowerCase()))
  const found = new Set()
  const visit = (file, rel) => {
    if (submodules.has(rel.toLowerCase())) return false
    const info = lstatSync(file)
    if (info.isDirectory()) {
      const names = readdirSync(file)
      if (names.some((name) => !isNfc(name) || name.toLowerCase() === ".git")) return false
      for (const name of names) if (!visit(path.join(file, name), `${rel}/${name}`)) return false
      return true
    }
    if (!info.isFile() && !info.isSymbolicLink()) return false
    if (!tracked.has(rel)) {
      if (trackedLower.has(rel.toLowerCase())) return false
      found.add(rel)
    }
    return true
  }
  for (const p of paths) {
    if (!isNfc(p) || hasSymlinkAncestor(dirs.top, p)) return null
    let cur = dirs.top
    let curRel = ""
    let present = true
    for (const seg of p.split("/")) {
      const names = readdirSync(cur)
      if (names.some((name) => !isNfc(name))) return null
      if (!names.includes(seg)) {
        if (names.some((name) => name.toLowerCase() === seg.toLowerCase())) return null
        present = false
        break
      }
      cur = path.join(cur, seg)
      curRel = curRel ? `${curRel}/${seg}` : seg
      if (curRel !== p && (submodules.has(curRel.toLowerCase()) || lstatSync(path.join(cur, ".git"), { throwIfNoEntry: false }) !== undefined)) return null
    }
    if (present && !visit(path.join(dirs.top, p), p)) return null
  }
  return formatPaths(sortUtf8([...found]), nul)
}

function fastCachedDiff(dirs, branch, paths, nul, active) {
  const headSha = branch === undefined ? null : refValue(dirs.commonDir, `refs/heads/${branch}`)
  if (headSha === null || !SHA1.test(headSha)) return null
  const index = readIndexEntries(dirs, active)
  const headTree = index === null ? null : readTreeEntries(dirs, headSha, paths, active)
  if (headTree === null || hasCaseCollision(index, paths)) return null
  const idxMap = new Map()
  for (const entry of index) {
    if (!matchesPath(entry.path, paths)) continue
    if (entry.stage !== 0 || entry.mode === "160000") return null
    idxMap.set(entry.path, `${entry.mode} ${entry.sha}`)
  }
  const headMap = new Map()
  for (const entry of headTree) {
    if (entry.mode === "160000") return null
    headMap.set(entry.path, `${entry.mode} ${entry.sha}`)
  }
  let added = false
  let deleted = false
  const changed = []
  for (const key of new Set([...headMap.keys(), ...idxMap.keys()])) {
    const before = headMap.get(key)
    const after = idxMap.get(key)
    if (before === after) continue
    if (before === undefined) added = true
    if (after === undefined) deleted = true
    changed.push(key)
  }
  // When both additions and deletions exist under the pathspec, Git's default rename detection could collapse them.
  if (added && deleted) return null
  if (changed.length > 1 && !configSilentOn(dirs, "orderfile", active)) return null
  return formatPaths(sortUtf8(changed), nul)
}

function fastWorktreeCleanDiff(dirs, paths, active) {
  if (!plainWorktree(dirs, active)) return null
  const filemode = localCoreBool(dirs, "filemode", active)
  if (filemode === null) return null
  const honorFileMode = filemode.status === 1 || filemode.stdout.trim() === "true"
  const index = readIndexEntries(dirs, active)
  if (index === null || hasCaseCollision(index, paths)) return null
  const silent = cleanFiltersSilent(dirs, active, index)
  for (const entry of index) {
    if (!matchesPath(entry.path, paths)) continue
    if (entry.stage !== 0 || entry.mode !== "100644") return null
    if (hasSymlinkAncestor(dirs.top, entry.path)) return null
    const abs = path.join(dirs.top, entry.path)
    const st = lstatSync(abs, { throwIfNoEntry: false })
    if (!st?.isFile()) return null
    if (honorFileMode && (st.mode & 0o100) !== 0) return null
    const buf = readFileSync(abs)
    if (!silent(entry.path, buf) || blobSha(buf) !== entry.sha) return null
  }
  return { ...answer(""), stdout: "" }
}

/** The lock file of the branch `root` is on, and the running Desk process known to hold it. Null when there is no lock or it can't be read here. One that a dead Desk left is cleared first. */
export function branchLock(root) {
  try {
    const dirs = plainCheckout(root, process.env)
    const branch = dirs === null ? undefined : /^ref: refs\/heads\/(.+?)\s*$/u.exec(readText(path.join(dirs.gitDir, "HEAD")))?.[1]
    if (branch === undefined) return null
    const lock = path.join(dirs.commonDir, "refs", "heads", `${branch}.lock`)
    clearDeadBranchLock(dirs.commonDir, lock)
    return { lock, at: lstatSync(lock).mtime, holder: branchLockHolder(dirs.commonDir, lock) }
  } catch {
    return null
  }
}

// `git update-ref -m <message> <ref> <commit> <from>` for the checked-out branch, under a lock that can be traced to this process (`util/branch-lock.js`).
// Null leaves it to Git: a branch being created, a commit not in a file of its own, a lock somebody else holds, or a repository with its own rules for refs.
function moveBranch(root, dirs, branch, args, env, active) {
  const [message, ref, commit, from] = args.slice(args[1] === "--no-deref" ? 3 : 2)
  if (branch === undefined || ref !== `refs/heads/${branch}` || !SHA1.test(commit) || !SHA1.test(from) || /^0+$/u.test(from)) return null
  const file = path.join(dirs.commonDir, ref)
  clearDeadBranchLock(dirs.commonDir, `${file}.lock`)
  const loose = lstatSync(file, { throwIfNoEntry: false })
  const headLocked = lstatSync(path.join(dirs.gitDir, "HEAD.lock"), { throwIfNoEntry: false }) !== undefined
  const hooked = lstatSync(path.join(dirs.commonDir, "hooks", "reference-transaction"), { throwIfNoEntry: false }) !== undefined
  if ((loose !== undefined && (!loose.isFile() || !SHA.test(readText(file).trim()))) || headLocked || hooked) return null
  // Git refuses to point a branch at anything but a commit it has. One in a pack is left to Git to look up.
  if (readLooseObject(dirs.commonDir, commit)?.type !== "commit") return null
  // Git lists its settings, from every file it reads on this machine, and then who is committing.
  const told = spawnSync("git", ["-C", root, "var", "-l"], { windowsHide: true, encoding: "utf8", env, timeout: IDENT_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 })
  const lines = told.status === 0 ? told.stdout.split(/\r?\n/u) : []
  const who = lines.findLast((line) => line.startsWith("GIT_COMMITTER_IDENT="))?.slice("GIT_COMMITTER_IDENT=".length)
  // Git leaves out the settings of a repository it doesn't trust, such as another user's.
  const all = lines.some((line) => line.startsWith("core.repositoryformatversion="))
  if (who === undefined || !all || lines.some((line) => OWN_REF_RULES.test(line))) return null
  return withBranchLock({ commonDir: dirs.commonDir, file, commit }, (install) => {
    if (rebaseDir(dirs.gitDir) || pullStarting(root, dirs.gitDir)) return { status: 128, stdout: "", stderr: REBASE_HELD }
    const now = refValue(dirs.commonDir, ref)
    if (now !== from) return { ...answer(""), status: 128, stdout: "", stderr: `fatal: cannot lock ref '${ref}': is at ${now} but expected ${from}\n` }
    if (!readText(path.join(dirs.gitDir, "HEAD")).startsWith(`ref: ${ref}\n`)) return null
    const line = `${from} ${commit} ${who}\t${message.replace(/[ \t\r\n]+/gu, " ").replace(/^ | $/gu, "")}\n`
    try {
      for (const log of [path.join(dirs.commonDir, "logs", ref), path.join(dirs.gitDir, "logs", "HEAD")]) {
        mkdirSync(path.dirname(log), { recursive: true })
        appendFileSync(log, line)
      }
      install()
    } catch (error) {
      // Git logs a move before making it, too. Handing over to Git here would log the same move twice.
      return { ...answer(""), status: 128, stdout: "", stderr: `fatal: cannot lock ref '${ref}': ${error.message}\n` }
    }
    return { ...answer(""), stdout: "" }
  })
}

export function fastGitAnswer(root, args, input, env) {
  try {
    const active = effectiveEnv(env)
    const dirs = plainCheckout(root, active)
    if (dirs === null) return null
    const head = readText(path.join(dirs.gitDir, "HEAD"))
    const branch = /^ref: refs\/heads\/(.+?)\s*$/u.exec(head)?.[1]
    if (args[0] === "update-ref" && (args[1] === "-m" ? args.length === 6 : args[1] === "--no-deref" && args[2] === "-m" && args.length === 7)) return moveBranch(root, dirs, branch, args, env, active)
    if (same(args, "symbolic-ref", "--short", "-q", "HEAD") || same(args, "symbolic-ref", "--quiet", "--short", "HEAD")) return branch === undefined ? null : answer(branch)
    // A checkout with no branch merge setting has no upstream. Leave quoted or inherited settings to Git.
    if (same(args, "rev-parse", "--symbolic-full-name", "--verify", "--quiet", "@{u}") && configSilentOn(dirs, "\\bmerge\\s*=", active))
      return { ...answer(""), status: 1, stdout: "" }
    if (same(args, "rev-parse", "--verify", "-q", "HEAD") || same(args, "rev-parse", "HEAD")) {
      const sha = branch === undefined ? null : refValue(dirs.commonDir, `refs/heads/${branch}`)
      return sha === null ? null : answer(sha)
    }
    if (same(args, "rev-parse", "--verify", "HEAD^{commit}")) {
      const sha = branch === undefined ? null : refValue(dirs.commonDir, `refs/heads/${branch}`)
      return sha === null ? null : answer(sha)
    }
    if (args.length === 4 && args[0] === "rev-parse" && args[1] === "--verify" && quiet(args[2]) && /^refs\/(?:heads|remotes)\/[A-Za-z0-9._\/-]+$/u.test(args[3]) && !args[3].includes("..") && !args[3].endsWith("/HEAD")) {
      const sha = refValue(dirs.commonDir, args[3])
      return sha === null ? null : answer(sha)
    }
    // Only the usual answer: a checkout with any replacement ref is left to Git. Git leaves the folder behind, empty, after the last one goes.
    if (same(args, "replace", "--list")) {
      const kept = path.join(dirs.commonDir, "refs", "replace")
      const loose = !absent(dirs.commonDir, "refs/replace") && readdirSync(kept).length > 0
      const packed = path.join(dirs.commonDir, "packed-refs")
      if (loose || hasEnvVar(active, "GIT_REPLACE_REF_BASE") || (!absent(dirs.commonDir, "packed-refs") && readFileSync(packed, "utf8").includes(" refs/replace/"))) return null
      return { ...answer(""), stdout: "" }
    }
    // Git never packs these: each is a file in this checkout's own folder, or doesn't exist.
    if (args.length === 4 && args[0] === "rev-parse" && args[1] === "--verify" && quiet(args[2]) && OWN_REF.test(args[3])) {
      const file = path.join(dirs.gitDir, args[3])
      if (lstatSync(file, { throwIfNoEntry: false }) === undefined) return { ...answer(""), status: 1, stdout: "" }
      const sha = readText(file).trim()
      return SHA.test(sha) ? answer(sha) : null
    }
    // Git has nothing to do for one of these that isn't there.
    if (args.length === 3 && args[0] === "update-ref" && args[1] === "-d" && OWN_REF.test(args[2]))
      return lstatSync(path.join(dirs.gitDir, args[2]), { throwIfNoEntry: false }) === undefined ? { ...answer(""), stdout: "" } : null
    if (same(args, "stripspace") && typeof input === "string") return { ...answer(""), stdout: stripspace(input) }
    if (same(args, "hash-object", "--stdin") && (Buffer.isBuffer(input) || typeof input === "string")) {
      return configSilentOn(dirs, "objectformat", active) ? answer(blobSha(asBuffer(input))) : null
    }
    if (args.length === 4 && args[0] === "hash-object" && args[1] === "--path" && args[3] === "--stdin" &&
        isPlainPath(args[2]) && (Buffer.isBuffer(input) || typeof input === "string") && atRepoTop(root, dirs)) {
      const buf = asBuffer(input)
      return cleanFiltersSilent(dirs, active)(args[2], buf) ? answer(blobSha(buf)) : null
    }
    // Bytes Git already keeps need no second write, only the new date Git gives them so that no clean-up takes them.
    const named = args.length === 5 && args[2] === "--path" && isPlainPath(args[3])
    if (args[0] === "hash-object" && args[1] === "-w" && args.at(-1) === "--stdin" && (args.length === 3 || named) &&
        (Buffer.isBuffer(input) || typeof input === "string") && !hasEnvVar(active, "GIT_OBJECT_DIRECTORY") && configSilentOn(dirs, "objectformat", active)) {
      const buf = asBuffer(input), sha = blobSha(buf)
      if (readLooseObject(dirs.commonDir, sha) === null || (named && !(atRepoTop(root, dirs) && cleanFiltersSilent(dirs, active)(args[3], buf)))) return null
      const now = new Date()
      utimesSync(path.join(dirs.commonDir, "objects", sha.slice(0, 2), sha.slice(2)), now, now)
      return answer(sha)
    }
    const lsStage = parsePathspecCommand(args, ["ls-files", "-s"], active)
    if (lsStage !== null && lsStage.nul && atRepoTop(root, dirs)) {
      const entries = readIndexEntries(dirs, active)
      if (entries === null || hasCaseCollision(entries, lsStage.paths)) return null
      const stdout = entries.filter((e) => matchesPath(e.path, lsStage.paths))
        .map((e) => `${e.mode} ${e.sha} ${e.stage}\t${e.path}\0`).join("")
      return { ...answer(""), stdout }
    }
    if (args.length === 3 && args[0] === "cat-file" && args[1] === "blob" && SHA1.test(args[2]) &&
        !hasEnvVar(active, "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES") && configSilentOn(dirs, "objectformat", active)) {
      const obj = readLooseObject(dirs.commonDir, args[2])
      return obj?.type === "blob" ? { ...answer(""), stdout: obj.data.toString("utf8") } : null
    }
    const oneFolder = args.length === 4 && args[0] === "ls-tree" && args[1] === "-z" && args[2] === "--full-tree" && SHA1.test(args[3])
    if (oneFolder || (args.length >= 6 && args[0] === "ls-tree" && args[1] === "-r" && args[2] === "-z" &&
        SHA1.test(args[3]) && args[4] === "--" && !hasEnvVar(active, "GIT_ICASE_PATHSPECS") && atRepoTop(root, dirs))) {
      const paths = oneFolder ? null : args.slice(5)
      if (!oneFolder && !paths.every(isPlainPath)) return null
      const entries = readTreeEntries(dirs, args[3], paths, active)
      if (entries === null) return null
      return { ...answer(""), stdout: entries.map((e) => `${e.mode} ${e.type} ${e.sha}\t${e.path}\0`).join("") }
    }
    const others = parsePathspecCommand(args, ["ls-files", "--others"], active)
    if (others !== null && atRepoTop(root, dirs)) return fastUntracked(dirs, others.paths, others.nul, active)
    const cachedDiff = parsePathspecCommand(args, ["diff", "--cached", "--name-only"], active)
    if (cachedDiff !== null && atRepoTop(root, dirs)) return fastCachedDiff(dirs, branch, cachedDiff.paths, cachedDiff.nul, active)
    const worktreeDiff = parsePathspecCommand(args, ["diff", "--name-only"], active)
    if (worktreeDiff !== null && atRepoTop(root, dirs)) return fastWorktreeCleanDiff(dirs, worktreeDiff.paths, active)
    if (same(args, "symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD")) {
      const target = /^ref: refs\/remotes\/(origin\/.+?)\s*$/u.exec(readText(path.join(dirs.commonDir, "refs/remotes/origin/HEAD")))?.[1]
      return target === undefined ? null : answer(target)
    }
    if (same(args, "config", "--type=bool", "--get", "commit.gpgSign")) return configSilentOn(dirs, "gpgsign", active) ? { ...answer(""), status: 1, stdout: "" } : null
    if (same(args, "config", "--get", "extensions.partialclone")) return configSilentOn(dirs, "partialclone", active) ? { ...answer(""), status: 1, stdout: "" } : null
    if (same(args, "config", "--get", "remote.origin.promisor")) return configSilentOn(dirs, "promisor", active) ? { ...answer(""), status: 1, stdout: "" } : null
    if (same(args, "config", "--get", "core.sparseCheckout")) return configSilentOn(dirs, "sparsecheckout", active) ? { ...answer(""), status: 1, stdout: "" } : null
    if (same(args, "config", "--get", "core.sparseCheckoutCone")) return configSilentOn(dirs, "sparsecheckoutcone", active) ? { ...answer(""), status: 1, stdout: "" } : null
    if (args.length === 4 && args[0] === "config" && args[1] === "--bool" && args[2] === "--get" &&
        (args[3] === "core.filemode" || args[3] === "core.symlinks")) {
      return localCoreBool(dirs, args[3].slice("core.".length), active)
    }
    if (args[0] === "hook" && args[1] === "run" && args[2] === "--ignore-missing" && /^[a-z-]+$/u.test(args[3] ?? "")) {
      if (!configSilentOn(dirs, "(?:hookspath|hook\\.|\\[\\s*hook(?:\\s|\\]))", active)) return null
      const hookFile = path.join(dirs.commonDir, "hooks", args[3])
      const hookStat = lstatSync(hookFile, { throwIfNoEntry: false })
      if (hookStat === undefined) return { ...answer(""), stdout: "", skipped: true }
      if (args[3] === "pre-commit" && env?.[TOOL_COMMIT_ENV] && hookStat.isFile() &&
          statSync(path.join(dirs.commonDir, "hooks", CHAINED_NAME), { throwIfNoEntry: false }) === undefined &&
          readText(hookFile) === hookScript() && fastPreCommitDoneGuardPasses(dirs, branch, active, env, input)) {
        return { ...answer(""), stdout: "", skipped: true }
      }
      return null
    }
    if (same(args, "rev-parse", "--is-inside-work-tree")) return answer("true")
    if (same(args, "rev-parse", "--show-toplevel")) return answer(realpathSync.native(dirs.top).replaceAll(path.sep, "/"))
    if (same(args, "rev-parse", "--show-prefix")) {
      const rel = path.relative(dirs.top, path.resolve(root)).replaceAll(path.sep, "/")
      return { ...answer(""), stdout: rel === "" ? "\n" : `${rel}/\n` }
    }
    // GIT_INDEX_FILE moves this one path, and only Git knows how it resolves the name.
    if (args[0] === "rev-parse" && args.includes("--git-path") && args.includes("index") && hasEnvVar(active, "GIT_INDEX_FILE")) return null
    // core.hooksPath moves the hooks out of the git folder.
    if (args[0] === "rev-parse" && args.includes("--git-path") && args.some((arg) => /^hooks(?:\/|$)/u.test(arg)) && !configSilentOn(dirs, "hookspath", active)) return null
    if (args[0] === "rev-parse" && args[1] === "--git-path" && args.length === 3) return answer(gitPath(dirs, args[2]))
    if (args[0] === "rev-parse" && args[1] === "--path-format=absolute" && args.length > 2 && args.slice(2).every((arg, i) => i % 2 === 0 ? arg === "--git-path" : !arg.startsWith("-")))
      return answer(args.slice(2).filter((_, i) => i % 2 === 1).map((name) => gitPath(dirs, name)).join("\n"))
    if (same(args, "symbolic-ref", "refs/remotes/origin/HEAD")) {
      const target = /^ref: (refs\/remotes\/origin\/.+?)\s*$/u.exec(readText(path.join(dirs.commonDir, "refs/remotes/origin/HEAD")))?.[1]
      return target === undefined ? null : answer(target)
    }
    const key = args.length === 3 && args[0] === "config" && args[1] === "--get" ? /^(remote|branch)\.([A-Za-z0-9_-]+)\.(url|pushurl|remote|merge)$/u.exec(args[2]) : null
    if (key !== null) {
      const config = readText(path.join(dirs.commonDir, "config"))
      if (/^\s*\[\s*(?:include|url)/imu.test(config)) return null
      const value = sectionValue(config, `[${key[1]} "${key[2]}"]`, key[3])
      return value === undefined || value.includes('"') || value.includes("\\") ? null : answer(value)
    }
  } catch {
    // Anything unexpected is Git's to answer.
  }
  return null
}

// The shared path-protection primitives behind this machine's private state
// root, `factory/outbox.js` (the flat JSON-file factory outbox). There is
// exactly one implementation of "owner-only, never inside a Git checkout,
// never through a symlink or a hard link, no surviving macOS extended ACL"
// on this machine.
//
// Every function takes a `naming` object (`{ label, subject }`): `label`
// prefixes an error message and `subject` names the thing inside it, both
// module-internal constants of the caller, never tool input.
//
// Filesystem calls go through `fs.promises` and `node:child_process`'s
// default import, called as `fsp.mkdir(...)` / `childProcess.execFileSync(
// ...)` (property access), not a named import bound to a local identifier:
// the tests mock exactly these properties (`t.mock.method(fs, "mkdir", ...)`,
// `t.mock.method(childProcess, "execFileSync", ...)`) to simulate a racing
// creator, a creation failure and a failed or ACL-retaining native provider,
// and a named-import binding does not reliably observe that kind of mutation.
//
// `src/factory/**` imports only `node:` built-ins and other `src/factory/`
// files; this module needs `node:child_process`, `node:fs`, `node:os` and `node:path`
// only.

import childProcess from "node:child_process"
import { promises as fsp } from "node:fs"
import { tmpdir } from "node:os"
import * as path from "node:path"
import { deskFailure } from "../runtime/desk-failure.js"

const OWNER_DIR_MODE = 0o700
const OWNER_FILE_MODE = 0o600

// One refusal for every private path that cannot be used; `naming.label` stays out of the line, the code names the case.
function refusal(naming, code, probably, fix) {
  return Object.assign(new Error(deskFailure({
    code, thing: `private ${naming.subject} path`, probably, look: "call desk_doctor and read its factory section",
    keepWorking: `nothing was written to the ${naming.subject} and the other desk tools carry on`, fix,
  })), { code })
}

/** `~` and `~/...` expansion, the same convention `src/util/paths.js` uses. */
export function expandHome(value, homeDir) {
  if (value.startsWith("~/")) return path.join(homeDir, value.slice(2))
  if (value === "~") return homeDir
  return value
}

/** `lstat`, or `null` when the path is absent; any other failure (including `EACCES`) is a thrown, labeled error — a permission problem must never read as "not there". */
export async function lstatIfPresent(target, naming) {
  try {
    return await fsp.lstat(target)
  } catch (error) {
    if (error.code === "ENOENT") return null
    throw refusal(naming, "os_protect_check_that_can_be_read", `inspecting ${target} returned ${error.code}`, `check that ${target} can be read, then run again`)
  }
}

/** Refuses when `dir` itself contains a `.git` entry. */
export async function assertNotGitCheckout(dir, naming) {
  if ((await lstatIfPresent(path.join(dir, ".git"), naming)) !== null) {
    throw refusal(naming, "os_protect_point_xdg_state_home_at", `${dir} is inside a Git checkout`, "point XDG_STATE_HOME at a directory that is not under version control")
  }
}

/** Walks from `startDir` up to the filesystem root, refusing a `.git` at any ancestor. */
export async function assertOutsideGitWorkspace(startDir, naming) {
  let cursor = startDir
  while (true) {
    await assertNotGitCheckout(cursor, naming)
    const parent = path.dirname(cursor)
    if (parent === cursor) return
    cursor = parent
  }
}

/**
 * The deepest already-existing ancestor of `target`, resolved with
 * `realpath` (so a symlinked ancestor is caught before anything is
 * created), plus the remaining path segments that don't exist yet. Running
 * the Git-checkout walk on this before any directory is created means a
 * refused call never leaves new folders behind (unlike creating the whole
 * chain first and refusing afterward).
 */
export async function realpathExistingPrefix(target) {
  let cursor = target
  const remainder = []
  while (true) {
    try {
      return { real: await fsp.realpath(cursor), remainder }
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error
      const parent = path.dirname(cursor)
      if (parent === cursor) throw error
      remainder.unshift(path.basename(cursor))
      cursor = parent
    }
  }
}

const aclFreePaths = new Map()
const identityKey = (stat) => `${stat.dev}:${stat.ino}:${stat.ctimeMs}:${stat.mode}`
const leafObservationKey = (stat) => `${identityKey(stat)}:${stat.size}:${stat.mtimeMs}`

// An ACL edit need not change mode and can share the proof's ctime. Allow a full
// second for whole-second filesystems, measured before ls, never after it returns.
function rememberAclFree(target, stat, startedAt, clock) {
  if (stat.ctimeMs < startedAt - 1000 || (clock && clock.dev === stat.dev && stat.ctimeMs < clock.ctimeMs)) {
    aclFreePaths.set(target, identityKey(stat))
  }
}

// A later ctime on the same filesystem proves the tick ended without waiting
// a full second. Sample before witnessing ancestors, outside the marker tree.
async function sampleFilesystemClock() {
  const dir = await fsp.mkdtemp(path.join(tmpdir(), "desk-acl-"))
  try {
    return await fsp.lstat(dir)
  } finally {
    await fsp.rmdir(dir)
  }
}

/**
 * macOS ACL grants can survive `chmod 0700`/`0600`; a no-op on every other platform. Listing the ACL first and clearing it
 * only when one is there leaves the same end state as clearing every time, for one process instead of two. Returns
 * whether the path was already free of extended ACLs, so nothing about it was changed here.
 */
export function clearExtendedAcl(target, platform, naming) {
  if (platform !== "darwin") return true
  const options = { encoding: "utf8", timeout: 5000, maxBuffer: 65536 }
  const hasAcl = () => /^\s*\d+:/mu.test(childProcess.execFileSync("/bin/ls", ["-ldeq", target], options))
  if (!hasAcl()) return true
  childProcess.execFileSync("/bin/chmod", ["-N", target], options)
  if (hasAcl()) {
    throw refusal(naming, "os_protect_remove_the_extended_acl_from", `${target} keeps an extended ACL after chmod -N`, `remove the extended ACL from ${target}`)
  }
  return false
}

/** `clearExtendedAcl`, skipped when `stat` is the identity this process last proved ACL-free for `target`. */
function clearExtendedAclOnce(target, stat, platform, naming) {
  if (platform !== "darwin" || aclFreePaths.get(target) === identityKey(stat)) return
  const startedAt = Date.now()
  if (clearExtendedAcl(target, platform, naming)) rememberAclFree(target, stat, startedAt)
}

/** Observe ACL-free files in bounded native batches; ordinary leaf and parent guards still run at use. */
export async function primeAclFreeFiles(files, platform, naming) {
  if (platform !== "darwin") return
  let clock
  let batch = []
  let bytes = 0
  const inspect = async () => {
    if (batch.length === 0) return
    const startedAt = Date.now()
    if (!clock && batch.some(({ stat }) => stat.ctimeMs >= startedAt - 1000)) clock = await sampleFilesystemClock()
    // A transient ancestor substitution can leave the leaf inode and its change time untouched.
    const ancestors = new Map()
    for (const { file } of batch) {
      let dir = path.dirname(file)
      while (!ancestors.has(dir)) {
        const stat = await lstatIfPresent(dir, naming)
        if (stat === null || !stat.isDirectory()) throw refusal(naming, "acl_parent_changed", "a parent folder changed while its ACL was being checked", "run again once nothing else changes that folder")
        ancestors.set(dir, identityKey(stat))
        const parent = path.dirname(dir)
        if (parent === dir) break
        dir = parent
      }
    }
    const witnessed = []
    for (const entry of batch) {
      const current = await lstatIfPresent(entry.file, naming)
      if (current !== null && leafObservationKey(current) === leafObservationKey(entry.stat)) witnessed.push(entry)
    }
    if (witnessed.length > 0) {
      const output = childProcess.execFileSync("/bin/ls", ["-ldeq", ...witnessed.map(({ file }) => file)], {
        encoding: "utf8", timeout: 5000, maxBuffer: 65536,
      })
      if (!/^\s*\d+:/mu.test(output)) {
        const clean = []
        for (const { file, stat } of witnessed) {
          const current = await lstatIfPresent(file, naming)
          if (current !== null && leafObservationKey(current) === leafObservationKey(stat)) clean.push({ file, stat })
        }
        let stable = true
        for (const [dir, identity] of ancestors) {
          const current = await lstatIfPresent(dir, naming)
          if (current === null || identityKey(current) !== identity) stable = false
        }
        if (stable) for (const { file, stat } of clean) rememberAclFree(file, stat, startedAt, clock)
      }
    }
    batch = []
    bytes = 0
  }
  for (const file of new Set(files)) {
    const stat = await lstatIfPresent(file, naming)
    if (stat === null || !stat.isFile() || stat.nlink !== 1 || aclFreePaths.get(file) === identityKey(stat)) continue
    const length = Buffer.byteLength(file)
    if (batch.length > 0 && (batch.length === 32 || bytes + length > 8192)) await inspect()
    batch.push({ file, stat })
    bytes += length
  }
  await inspect()
}

/**
 * Creates (if needed) and verifies one owner-only directory: refuses a
 * symlink or a non-directory, repairs a drifted mode, and clears a macOS
 * extended ACL (skipped on Windows, whose protection is a separate ACL
 * step). Returns whether this call created it.
 */
export async function ensureOwnerOnlyDirectory(dir, platform, naming) {
  let existing = await lstatIfPresent(dir, naming)
  let created = false
  if (existing === null) {
    try {
      await fsp.mkdir(dir, { mode: OWNER_DIR_MODE })
      created = true
    } catch (error) {
      if (error.code !== "EEXIST") throw error
    }
    existing = await fsp.lstat(dir)
  }
  if (existing.isSymbolicLink()) {
    throw refusal(naming, "os_protect_use_a_real_directory_instead", `${dir} is a symlink`, `use a real directory instead of ${dir}`)
  }
  if (!existing.isDirectory()) {
    throw refusal(naming, "os_protect_use_a_directory_instead_of", `${dir} is not a directory`, `use a directory instead of ${dir}`)
  }
  if (platform !== "win32") {
    clearExtendedAclOnce(dir, existing, platform, naming)
    if ((existing.mode & 0o777) !== OWNER_DIR_MODE) {
      await fsp.chmod(dir, OWNER_DIR_MODE)
    }
  }
  return created
}

/**
 * Verifies an already-written leaf file: refuses a symlink, refuses a hard
 * link (a file replaced at this moment has no link at all, which is fine), refuses a non-regular file, repairs a drifted mode
 * and clears a macOS extended ACL (skipped on Windows).
 */
export async function protectLeafFile(file, platform, naming) {
  const stat = await fsp.lstat(file)
  if (stat.isSymbolicLink()) {
    throw refusal(naming, "os_protect_use_a_regular_file_instead_2", `${file} is a symlink`, `use a regular file instead of ${file}`)
  }
  if (!stat.isFile()) {
    throw refusal(naming, "os_protect_use_a_regular_file_instead", `${file} is not a regular file`, `use a regular file instead of ${file}`)
  }
  if (stat.nlink > 1) {
    throw refusal(naming, "os_protect_use_a_file_with_a", `${file} is hard-linked`, `use a file with a single link instead of ${file}`)
  }
  if (platform !== "win32") {
    clearExtendedAclOnce(file, stat, platform, naming)
    if ((stat.mode & 0o777) !== OWNER_FILE_MODE) {
      await fsp.chmod(file, OWNER_FILE_MODE)
    }
  }
}

import { createHash, randomUUID } from "node:crypto"
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { pathToFileURL } from "node:url"
import { isDeepStrictEqual } from "node:util"
import { gunzipSync } from "node:zlib"
import {
  deriveRuntimeDependencyPackPaths,
  deriveRuntimeSupportMatrixPath,
  isUniversalRuntimeTarget,
  resolveRuntimeTarget,
} from "./runtime-deps.js"
import { deskVersion } from "../package-metadata.js"

const cacheMarkerFile = ".desk-runtime-cache.json"
const sourceMirrorDir = "source-mirror"
const sourceMirrorAdmissionFile = ".desk-source-mirror.json"
const embeddedArchiveShaMarker = "<archive-sha256-recorded-in-sidecar>"
const publicationLockPollMs = 25
const publicationLockTimeoutMs = 30_000

function runtimeEvidence({
  target,
  platform,
  arch,
  nodeAbi,
  packPaths,
  supportMatrix,
  supportMatrixPath,
}) {
  const shippedTargets = Array.isArray(supportMatrix?.targets)
    ? supportMatrix.targets.filter(isRuntimeTarget)
    : []
  const currentTarget = {
    id: target,
    platform,
    arch,
    node_abi: String(nodeAbi),
  }
  return {
    state: "unavailable",
    target: currentTarget,
    current_target: currentTarget,
    shipped_targets: shippedTargets,
    paths_checked: [
      supportMatrixPath,
      packPaths.packDir,
      packPaths.manifestPath,
      packPaths.checksumPath,
      packPaths.archivePath,
    ].filter(Boolean),
    support_matrix_path: supportMatrixPath,
  }
}

function corruptPackInspection({
  failureKind,
  summary,
  runtime,
  errors,
}) {
  return {
    ok: false,
    mode: "diagnostic",
    reason: "corrupt_pack",
    failure_kind: failureKind,
    summary,
    ...runtime,
    runtime,
    errors,
  }
}

export async function importRuntimeServer({
  mcpRoot,
  env = process.env,
  runtimeCacheDir,
  platform = process.platform,
  arch = process.arch,
  nodeAbi = process.versions.modules,
  sourceIdentity = null,
} = {}) {
  const prepared = prepareRuntime({
    mcpRoot,
    env,
    runtimeCacheDir,
    platform,
    arch,
    nodeAbi,
    sourceIdentity,
  })
  const pluginRoot = path.resolve(mcpRoot, "..")
  const pluginVersion = deskVersion({ DESK_PLUGIN_ROOT: pluginRoot })
  const runtimeServer = await import(pathToFileURL(path.join(prepared.sourceMirrorPath, "src", "server.js")).href)
  runtimeServer.configureRuntimeArtifacts?.({
    pluginRoot,
  })
  return {
    ...runtimeServer,
    _deskRuntime: {
      plugin_root: pluginRoot,
      ...(pluginVersion === null ? {} : { plugin_version: pluginVersion }),
      runtime_cache_dir: prepared.runtimeCacheDir,
      source_mirror_path: prepared.sourceMirrorPath,
      target: prepared.target,
      pack_dir: prepared.packDir,
      loaded_from_source_mirror: true,
    },
  }
}

function readSupportMatrixIfPresent({ mcpRoot, packageJson }) {
  try {
    return readJson(deriveRuntimeSupportMatrixPath({ mcpRoot, packageJson }))
  } catch {
    return null
  }
}

function resolvePackTarget({ supportMatrix, target, platform, arch, nodeAbi }) {
  const matched = resolveRuntimeTarget(supportMatrix?.targets, { target, platform, arch, nodeAbi })
  if (matched !== null && isUniversalRuntimeTarget(matched)) {
    return {
      matched,
      target: matched.id,
      platform: matched.platform,
      arch: matched.arch,
      nodeAbi: String(matched.node_abi),
    }
  }
  return {
    matched,
    target,
    platform,
    arch,
    nodeAbi,
  }
}

export function prepareRuntime({
  mcpRoot,
  env = process.env,
  runtimeCacheDir,
  platform = process.platform,
  arch = process.arch,
  nodeAbi = process.versions.modules,
  sourceIdentity = null,
  onPhase = () => {},
} = {}) {
  if (!hasText(mcpRoot)) {
    throw Object.assign(new Error("desk-mcp: Pass mcpRoot to the bootstrap: mcpRoot is required for runtime dependency bootstrap"), { code: "bootstrap_desk_mcp_pass_mcproot_to" })
  }
  const resolvedMcpRoot = path.resolve(mcpRoot)
  const packageJson = readJson(path.join(resolvedMcpRoot, "package.json"))
  const packageLockPath = path.join(resolvedMcpRoot, "package-lock.json")
  const packageLock = readJson(packageLockPath)
  const supportMatrix = readSupportMatrixIfPresent({ mcpRoot: resolvedMcpRoot, packageJson })
  const pack = resolvePackTarget({
    supportMatrix,
    target: `${platform}-${arch}-node-${nodeAbi}`,
    platform,
    arch,
    nodeAbi,
  })
  const packPaths = deriveRuntimeDependencyPackPaths({
    mcpRoot: resolvedMcpRoot,
    packageJson,
    packageLock,
    platform: pack.platform,
    arch: pack.arch,
    nodeAbi: pack.nodeAbi,
  })
  const resolvedRuntimeCacheDir = resolveRuntimeCacheDir({
    configuredRuntimeCacheDir: runtimeCacheDir,
    env,
    packageJson,
    target: pack.target,
    prodDependencyLockHash: path.basename(packPaths.packDir),
  })
  onPhase("restoring_runtime_dependencies")
  restoreRuntimeDependencies({
    onPhase,
    mcpRoot: resolvedMcpRoot,
    packageJson,
    packageLockPath,
    packPaths,
    runtimeCacheDir: resolvedRuntimeCacheDir,
    target: pack.target,
    platform: pack.platform,
    arch: pack.arch,
    nodeAbi: pack.nodeAbi,
    supportMatrix: supportMatrix ?? undefined,
  })
  onPhase("mirroring_source")
  const sourceMirrorPath = resolveAdmittedSourceMirror({
    runtimeCacheDir: resolvedRuntimeCacheDir,
    sourceIdentity,
  }) ?? syncSourceMirror({
    mcpRoot: resolvedMcpRoot,
    runtimeCacheDir: resolvedRuntimeCacheDir,
    sourceIdentity,
    onPhase,
  })
  return {
    runtimeCacheDir: resolvedRuntimeCacheDir,
    sourceMirrorPath,
    target: pack.target,
    packDir: packPaths.packDir,
  }
}

export function resolveRuntimeCacheDir({
  configuredRuntimeCacheDir,
  env = process.env,
  packageJson,
  target,
  prodDependencyLockHash,
} = {}) {
  if (hasText(configuredRuntimeCacheDir)) {
    return path.resolve(expandHome(configuredRuntimeCacheDir, env))
  }
  if (hasText(env.DESK_RUNTIME_CACHE_DIR)) {
    return path.resolve(expandHome(env.DESK_RUNTIME_CACHE_DIR, env))
  }
  const cacheHome = hasText(env.XDG_CACHE_HOME)
    ? expandHome(env.XDG_CACHE_HOME, env)
    : path.join(env.HOME ?? os.homedir(), ".cache")
  return path.resolve(
    cacheHome,
    "ouroboros-skills",
    "desk",
    packageJson.version,
    target,
    prodDependencyLockHash,
  )
}

export function inspectRuntimeDependencyPack({
  mcpRoot,
  packageJson = readJson(path.join(mcpRoot, "package.json")),
  packageLockPath = path.join(mcpRoot, "package-lock.json"),
  packageLock = readJson(packageLockPath),
  packPaths,
  target,
  platform = process.platform,
  arch = process.arch,
  nodeAbi = process.versions.modules,
  supportMatrix,
  verifyPack = verifyBootstrapRuntimeDependencyPack,
}) {
  const currentTarget = target ?? `${platform}-${arch}-node-${nodeAbi}`
  const supportMatrixPath = deriveRuntimeSupportMatrixPath({ mcpRoot, packageJson })
  let resolvedSupportMatrix = supportMatrix
  if (resolvedSupportMatrix === undefined) {
    try {
      resolvedSupportMatrix = readJson(supportMatrixPath)
    } catch (error) {
      const fallbackPackPaths = packPaths ?? deriveRuntimeDependencyPackPaths({
        mcpRoot,
        packageJson,
        packageLock,
        platform,
        arch,
        nodeAbi,
      })
      const runtime = runtimeEvidence({
        target: currentTarget,
        platform,
        arch,
        nodeAbi,
        packPaths: fallbackPackPaths,
        supportMatrix: { targets: [] },
        supportMatrixPath,
      })
      return corruptPackInspection({
        failureKind: "manifest_mismatch",
        summary: `The runtime support matrix cannot be read for ${currentTarget}.`,
        runtime,
        errors: [error instanceof Error ? error.message : String(error)],
      })
    }
  }
  const invalidTargets = Array.isArray(resolvedSupportMatrix?.targets)
    && resolvedSupportMatrix.targets.some((candidate) => !isRuntimeTarget(candidate))
  const pack = invalidTargets
    ? { matched: null, target: currentTarget, platform, arch, nodeAbi }
    : resolvePackTarget({
        supportMatrix: resolvedSupportMatrix,
        target: currentTarget,
        platform,
        arch,
        nodeAbi,
      })
  const resolvedPackPaths = packPaths ?? deriveRuntimeDependencyPackPaths({
    mcpRoot,
    packageJson,
    packageLock,
    platform: pack.platform,
    arch: pack.arch,
    nodeAbi: pack.nodeAbi,
  })
  const runtime = runtimeEvidence({
    target: currentTarget,
    platform,
    arch,
    nodeAbi,
    packPaths: resolvedPackPaths,
    supportMatrix: resolvedSupportMatrix,
    supportMatrixPath,
  })
  if (invalidTargets) {
    return corruptPackInspection({
      failureKind: "manifest_mismatch",
      summary: `The runtime support matrix contains invalid targets for ${currentTarget}.`,
      runtime,
      errors: ["runtime support matrix targets must be objects with non-empty id fields"],
    })
  }
  if (pack.matched === null) {
    return {
      ok: false,
      mode: "diagnostic",
      reason: "unsupported_target",
      summary: `No shipped runtime dependency pack supports ${currentTarget}.`,
      ...runtime,
      runtime,
      errors: [`unsupported runtime dependency pack target ${currentTarget}`],
    }
  }

  const missingPaths = [
    resolvedPackPaths.manifestPath,
    resolvedPackPaths.checksumPath,
    resolvedPackPaths.archivePath,
  ].filter((candidate) => !existsSync(candidate))
  if (missingPaths.length > 0) {
    return {
      ok: false,
      mode: "diagnostic",
      reason: "missing_pack",
      failure_kind: "missing_artifact",
      summary: `The runtime dependency pack for ${currentTarget} is incomplete or missing.`,
      ...runtime,
      runtime,
      errors: missingPaths.map((candidate) => {
        if (candidate === resolvedPackPaths.manifestPath) {
          return "runtime dependency pack manifest runtime-deps.manifest.json is missing"
        }
        if (candidate === resolvedPackPaths.checksumPath) {
          return "runtime dependency pack checksum runtime-deps.sha256 is missing"
        }
        return "runtime dependency pack archive runtime-deps.tgz is missing"
      }),
    }
  }

  let verification
  try {
    verification = verifyPack({
      packageJson,
      packageLockPath,
      packPaths: resolvedPackPaths,
      target: pack.target,
      platform: pack.platform,
      arch: pack.arch,
      nodeAbi: pack.nodeAbi,
    })
  } catch (error) {
    return corruptPackInspection({
      failureKind: "archive_corrupt",
      summary: `The runtime dependency pack cannot be read for ${currentTarget}.`,
      runtime,
      errors: [error instanceof Error ? error.message : String(error)],
    })
  }
  if (verification.ok) {
    return {
      ok: true,
      mode: "ready",
      reason: "ready",
      ...runtime,
      manifest: verification.manifest,
      archiveEntries: verification.archiveEntries,
      runtime: {
        ...runtime,
        state: "ready",
      },
    }
  }

  const checksumMismatch = verification.errors.some((error) => (
    error.includes("checksum mismatch")
    || error.includes("archive.sha256 must match")
  ))
  const archiveCorrupt = verification.errors.some((error) => (
    error.includes("readable gzip tar archive")
  ))
  const failureKind = checksumMismatch
    ? "checksum_mismatch"
    : archiveCorrupt
      ? "archive_corrupt"
      : "manifest_mismatch"
  return corruptPackInspection({
    failureKind,
    summary: failureKind === "checksum_mismatch"
      ? `The runtime dependency pack checksum does not match for ${currentTarget}.`
      : failureKind === "archive_corrupt"
        ? `The runtime dependency archive cannot be read for ${currentTarget}.`
        : `The runtime dependency pack manifest does not match ${currentTarget}.`,
    runtime,
    errors: verification.errors,
  })
}

function siblingWorkPath(destinationDir, kind) {
  return `${destinationDir}.${kind}-${process.pid}-${randomUUID()}`
}

function directoryIsValid(validateDestination, candidate) {
  try {
    return validateDestination(candidate) === true
  } catch {
    return false
  }
}

// `build`, when given, fills `stagingDir` and runs only after this process owns the publication lock and the destination is still not valid. Without it, `stagingDir` must already be complete, and every concurrent publisher has paid for building its own copy before it learns that one of them wins.
export function publishDirectoryAtomically({
  stagingDir,
  destinationDir,
  validateDestination,
  build = null,
  onPhase = () => {},
  lockTimeoutMs = publicationLockTimeoutMs,
  createLockDirectory = mkdirSync,
  now = Date.now,
  processAlive = processIsAlive,
  rename = renameSync,
  sleep = sleepSynchronously,
  writeLockOwner = writeFileSync,
  platform = process.platform,
  removeDirectory = rmSync,
}) {
  const lockIo = { platform, remove: removeDirectory, sleep, writeLockOwner }
  if (build === null) assertStagingComplete({ stagingDir, validateDestination })

  const name = path.basename(destinationDir)
  onPhase(`waiting_for_publication_lock:${name}`)
  mkdirSync(path.dirname(destinationDir), { recursive: true })
  let publicationLock
  try {
    publicationLock = acquirePublicationLock({
      destinationDir,
      lockTimeoutMs,
      createLockDirectory,
      now,
      processAlive,
      sleep,
      validateDestination,
      writeLockOwner,
      lockIo,
    })
  } catch (error) {
    rmSync(stagingDir, { recursive: true, force: true })
    throw error
  }
  if (!publicationLock.owned) {
    rmSync(stagingDir, { recursive: true, force: true })
    return {
      destinationDir,
      published: false,
      reused: true,
    }
  }
  const backupDir = siblingWorkPath(destinationDir, "backup")
  let hadDestination = false
  let publicationError
  try {
    if (directoryIsValid(validateDestination, destinationDir)) {
      rmSync(stagingDir, { recursive: true, force: true })
      return {
        destinationDir,
        published: false,
        reused: true,
      }
    }
    if (build !== null) {
      onPhase(`building:${name}`)
      build()
      assertStagingComplete({ stagingDir, validateDestination })
    }
    if (existsSync(destinationDir)) {
      rename(destinationDir, backupDir)
      hadDestination = true
    }
    try {
      rename(stagingDir, destinationDir)
    } catch (error) {
      if (
        (error?.code === "EEXIST" || error?.code === "ENOTEMPTY")
        && directoryIsValid(validateDestination, destinationDir)
      ) {
        rmSync(stagingDir, { recursive: true, force: true })
        rmSync(backupDir, { recursive: true, force: true })
        return {
          destinationDir,
          published: false,
          reused: true,
        }
      }
      if (hadDestination) {
        rmSync(destinationDir, { recursive: true, force: true })
        rename(backupDir, destinationDir)
        hadDestination = false
      }
      throw error
    }

    if (!directoryIsValid(validateDestination, destinationDir)) {
      rmSync(destinationDir, { recursive: true, force: true })
      if (hadDestination) {
        rename(backupDir, destinationDir)
        hadDestination = false
      }
      throw Object.assign(new Error(`Run the bootstrap again: atomic publication produced an incomplete directory: ${destinationDir}`), { code: "bootstrap_run_the_bootstrap_again_atomic_3" })
    }
    rmSync(backupDir, { recursive: true, force: true })
    return {
      destinationDir,
      published: true,
      reused: false,
    }
  } catch (error) {
    rmSync(stagingDir, { recursive: true, force: true })
    if (hadDestination && existsSync(backupDir) && !existsSync(destinationDir)) {
      renameSync(backupDir, destinationDir)
    }
    rmSync(backupDir, { recursive: true, force: true })
    publicationError = error
  } finally {
    releasePublicationLock(publicationLock, lockIo)
  }
  throw publicationError
}

function assertStagingComplete({ stagingDir, validateDestination }) {
  if (!existsSync(stagingDir)) {
    throw Object.assign(new Error(`Run the bootstrap again: atomic publication staging directory is missing: ${stagingDir}`), { code: "bootstrap_run_the_bootstrap_again_atomic_2" })
  }
  if (!directoryIsValid(validateDestination, stagingDir)) {
    rmSync(stagingDir, { recursive: true, force: true })
    throw Object.assign(new Error(`Run the bootstrap again: atomic publication staging directory is incomplete: ${stagingDir}`), { code: "bootstrap_run_the_bootstrap_again_atomic" })
  }
}

function acquirePublicationLock({
  destinationDir,
  lockTimeoutMs,
  createLockDirectory,
  now,
  processAlive,
  sleep,
  validateDestination,
  writeLockOwner,
  lockIo,
}) {
  const lockDir = `${destinationDir}.publish-lock`
  const startedAt = now()
  let retriedPastDeadline = false
  while (true) {
    if (directoryIsValid(validateDestination, destinationDir)) {
      return { lockDir, owned: false }
    }
    let acquired = false
    try {
      createLockDirectory(lockDir)
      acquired = true
    } catch (error) {
      if (!isContendedLockError(error, lockIo.platform)) {
        throw error
      }
    }
    if (acquired) {
      const token = randomUUID()
      try {
        writeLockOwner(
          path.join(lockDir, "owner.json"),
          JSON.stringify({
            schema_version: 1,
            pid: process.pid,
            token,
          }),
          "utf8",
        )
      } catch (error) {
        rmSync(lockDir, { recursive: true, force: true })
        throw error
      }
      return { lockDir, owned: true, token }
    }
    const reclaimed = reclaimAbandonedPublicationLock({
      lockDir,
      lockTimeoutMs,
      createLockDirectory,
      now,
      processAlive,
      lockIo,
    })
    // The deadline applies to every pass, a reclaim included: a lock folder that cannot be created (a persistent EPERM or EACCES on Windows) must end in the timeout, not in a loop that reclaims nothing and tries again at once.
    const elapsedMs = now() - startedAt
    const pastDeadline = elapsedMs >= lockTimeoutMs
    // A reclaim that finishes at the deadline still gets one more attempt at the lock; a second pass past the deadline times out.
    if (pastDeadline && !(reclaimed && !retriedPastDeadline)) {
      throw new Error(publicationLockTimeoutMessage({ lockDir, elapsedMs, processAlive }))
    }
    if (reclaimed) retriedPastDeadline = pastDeadline
    // Every pass that did not take the lock waits a poll, a reclaim that removed nothing included, so a lock folder that cannot be created never spins the CPU until the deadline.
    sleep(Math.max(0, Math.min(publicationLockPollMs, lockTimeoutMs - elapsedMs)))
  }
}

// The first part is the stable text the admission worker parses to name the lock; what follows says who holds it and for how long this caller waited. A holder that is still running means the build under the lock is slower than the wait, not that the lock was abandoned.
function publicationLockTimeoutMessage({ lockDir, elapsedMs, processAlive }) {
  let pid = null
  try {
    pid = readJson(path.join(lockDir, "owner.json")).pid
  } catch {
    // No readable owner record: the lock is named without a holder.
  }
  const waited = `waited ${elapsedMs} ms`
  if (!Number.isInteger(pid) || pid <= 0) {
    return `Run the bootstrap again: atomic publication lock timed out: ${lockDir} (no readable owner record; ${waited})`
  }
  return processAlive(pid)
    ? `Run the bootstrap again: atomic publication lock timed out: ${lockDir} (held by pid ${pid}, which is still running, so its build is taking longer than the wait; ${waited})`
    : `Run the bootstrap again: atomic publication lock timed out: ${lockDir} (held by pid ${pid}, which has exited; ${waited})`
}

// A lock folder another process holds, is creating, or is deleting. EEXIST and ENOTEMPTY say so everywhere. On Windows, mkdir and rmdir answer EPERM, EACCES or EBUSY while the folder is delete-pending or another process has a handle open in it; none of them means this caller is denied the lock, so it waits and tries again within its bounded wait.
function isContendedLockError(error, platform) {
  const code = error?.code
  if (code === "EEXIST" || code === "ENOTEMPTY") return true
  return platform === "win32" && (code === "EPERM" || code === "EACCES" || code === "EBUSY")
}

// Remove a lock folder once. Returns false when it is contended (see above); any other failure is thrown. Callers that can wait retry on their own bounded schedule.
function removeLockDirectory(dir, { platform, remove }) {
  try {
    remove(dir, { recursive: true, force: true })
    return true
  } catch (error) {
    if (isContendedLockError(error, platform)) return false
    throw error
  }
}

// A reclaim folder older than the lock timeout belongs to a reclaimer that died; left alone it would block every later dead-owner recovery.
function removeStaleReclaimLock({ reclaimLockDir, lockTimeoutMs, now, lockIo }) {
  let ageMs
  try {
    ageMs = now() - statSync(reclaimLockDir).mtimeMs
  } catch {
    // It vanished between the failed mkdir and this look: the next poll finds it gone.
    return
  }
  if (ageMs >= lockTimeoutMs) removeLockDirectory(reclaimLockDir, lockIo)
}

function reclaimAbandonedPublicationLock({
  lockDir,
  lockTimeoutMs,
  createLockDirectory,
  now,
  processAlive,
  lockIo,
}) {
  // The owner comes first: while it is alive nothing here creates or deletes a folder, so waiters polling together cause no churn on the reclaim folder.
  if (!publicationLockIsAbandoned({ lockDir, lockTimeoutMs, now, processAlive })) {
    return false
  }
  const reclaimLockDir = `${lockDir}.reclaim-lock`
  try {
    createLockDirectory(reclaimLockDir)
  } catch (error) {
    if (isContendedLockError(error, lockIo.platform)) {
      removeStaleReclaimLock({ reclaimLockDir, lockTimeoutMs, now, lockIo })
      return false
    }
    throw error
  }
  try {
    // Look again inside the reclaim folder: the owner may have changed since the first look.
    if (!publicationLockIsAbandoned({
      lockDir,
      lockTimeoutMs,
      now,
      processAlive,
    })) {
      return false
    }
    return removeLockDirectory(lockDir, lockIo)
  } finally {
    removeLockDirectory(reclaimLockDir, lockIo)
  }
}

function publicationLockIsAbandoned({
  lockDir,
  lockTimeoutMs,
  now,
  processAlive,
}) {
  let owner
  try {
    owner = readJson(path.join(lockDir, "owner.json"))
  } catch {
    try {
      return now() - statSync(lockDir).mtimeMs >= lockTimeoutMs
    /* The lock can disappear after the colliding mkdir and before its metadata is read. */
    /* node:coverage ignore next 3 */
    } catch {
      return true
    }
  }
  return !Number.isInteger(owner?.pid)
    || owner.pid <= 0
    || !processAlive(owner.pid)
}

const releaseAttempts = 10

// Bounded and best-effort: the publication already happened (or failed for its own reason), and a lock that cannot be released must neither replace that outcome nor stay held by this long-lived process. After the attempts, the owner record is rewritten to name no process, which every waiter treats as abandoned and reclaims.
function releasePublicationLock({ lockDir, token }, lockIo) {
  let owner
  try {
    owner = readJson(path.join(lockDir, "owner.json"))
  /* A lock removed by a dead-owner recovery no longer belongs to this publisher. */
  /* node:coverage ignore next 3 */
  } catch {
    return
  }
  if (owner.token !== token) return
  for (let attempt = 1; attempt <= releaseAttempts; attempt += 1) {
    try {
      if (removeLockDirectory(lockDir, lockIo)) return
    } catch {
      break
    }
    if (attempt < releaseAttempts) lockIo.sleep(publicationLockPollMs)
  }
  try {
    lockIo.writeLockOwner(
      path.join(lockDir, "owner.json"),
      JSON.stringify({ schema_version: 1, pid: 0, token: "released-but-not-removed" }),
      "utf8",
    )
  } catch {
    // Nothing more can be done from here; waiters reclaim the lock once its owner process is gone.
  }
}

export function processIsAlive(pid, kill = process.kill) {
  try {
    kill(pid, 0)
    return true
  } catch (error) {
    return error?.code !== "ESRCH"
  }
}

function sleepSynchronously(durationMs) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, durationMs)
}

function isRuntimeTarget(candidate) {
  return candidate !== null
    && typeof candidate === "object"
    && hasText(candidate.id)
}

export function restoreRuntimeDependencies({
  mcpRoot,
  packageJson,
  packageLockPath,
  packPaths,
  runtimeCacheDir,
  target,
  platform = process.platform,
  arch = process.arch,
  nodeAbi = process.versions.modules,
  supportMatrix,
  publishDirectory = publishDirectoryAtomically,
  onPhase = () => {},
}) {
  const inspection = inspectRuntimeDependencyPack({
    mcpRoot,
    packageJson,
    packageLockPath,
    packPaths,
    target,
    platform,
    arch,
    nodeAbi,
    supportMatrix: supportMatrix ?? { targets: [{ id: target }] },
  })
  if (!inspection.ok) {
    throw runtimeDependencyPackError({
      mcpRoot,
      packageJson,
      packPaths,
      target,
      errors: inspection.errors,
    })
  }
  const archiveSha = inspection.manifest.archive.sha256
  if (runtimeCacheIsCurrent({
    runtimeCacheDir,
    archiveSha,
    target,
    expectedPlugin: inspection.manifest.plugin,
    requiredCacheEntries: inspection.archiveEntries,
  })) {
    return { restored: false, runtimeCacheDir }
  }
  if (existsSync(runtimeCacheDir) && !statSync(runtimeCacheDir).isDirectory()) {
    mkdirSync(runtimeCacheDir, { recursive: true })
  }
  mkdirSync(path.dirname(runtimeCacheDir), { recursive: true })
  const stagingDir = siblingWorkPath(runtimeCacheDir, "stage")
  try {
    const build = () => {
      mkdirSync(stagingDir, { recursive: true })
      extractRuntimeArchive({
        archivePath: packPaths.archivePath,
        destinationDir: stagingDir,
      })
      writeFileSync(
        path.join(stagingDir, cacheMarkerFile),
        JSON.stringify({
          schema_version: 1,
          archive_sha256: archiveSha,
          target,
          plugin: {
            name: inspection.manifest.plugin.name,
            version: inspection.manifest.plugin.version,
          },
        }, null, 2),
        "utf8",
      )
      writeFileSync(
        path.join(stagingDir, ".complete.json"),
        `${JSON.stringify({
          schema_version: 1,
          kind: "runtime-cache",
          target,
          prod_dependency_lock_hash: inspection.manifest.package_lock.prod_dependency_lock_hash,
          archive_sha256: archiveSha,
        }, null, 2)}\n`,
        "utf8",
      )
    }
    const publication = publishDirectory({
      onPhase,
      stagingDir,
      build,
      destinationDir: runtimeCacheDir,
      validateDestination: (candidate) => runtimeCacheIsCurrent({
        runtimeCacheDir: candidate,
        archiveSha,
        target,
        expectedPlugin: inspection.manifest.plugin,
        requiredCacheEntries: inspection.archiveEntries,
      }),
    })
    return {
      restored: publication?.reused !== true,
      runtimeCacheDir,
    }
  } finally {
    rmSync(stagingDir, { recursive: true, force: true })
  }
}

export function verifyBootstrapRuntimeDependencyPack({
  packageJson,
  packageLockPath,
  packPaths,
  target,
  platform,
  arch,
  nodeAbi,
}) {
  const errors = []
  const manifest = readOptionalJson(packPaths.manifestPath, errors, "runtime-deps.manifest.json")
  const checksum = readOptionalChecksum(packPaths.checksumPath, errors)
  const archiveBytes = readOptionalBytes(packPaths.archivePath, errors)
  const archiveSha = archiveBytes === undefined ? undefined : sha256(archiveBytes)

  if (checksum !== undefined && archiveSha !== undefined && checksum !== archiveSha) {
    errors.push("runtime dependency pack checksum mismatch for runtime-deps.tgz")
  }
  if (manifest !== undefined) {
    if (manifest.schema_version !== 1) {
      errors.push("runtime dependency pack manifest schema_version must be 1")
    }
    if (manifest.plugin?.name !== packageJson.name) {
      errors.push("runtime dependency pack manifest plugin.name must match package.json")
    }
    if (manifest.plugin?.version !== packageJson.version) {
      errors.push("runtime dependency pack manifest plugin.version must match package.json")
    }
    if (manifest.platform?.os !== platform || manifest.platform?.arch !== arch || manifest.platform?.node_abi !== nodeAbi) {
      errors.push(`runtime dependency pack manifest platform must match ${target}`)
    }
    if (manifest.package_lock?.sha256 !== sha256(readFileSync(packageLockPath))) {
      errors.push("runtime dependency pack manifest package_lock.sha256 must match package-lock.json")
    }
    if (manifest.package_lock?.prod_dependency_lock_hash !== path.basename(packPaths.packDir)) {
      errors.push("runtime dependency pack manifest production dependency lock hash must match artifact path")
    }
    if (manifest.archive?.file !== "runtime-deps.tgz") {
      errors.push("runtime dependency pack manifest archive.file must be runtime-deps.tgz")
    }
    if (manifest.archive?.sha256 !== archiveSha) {
      errors.push("runtime dependency pack manifest archive.sha256 must match runtime-deps.tgz")
    }
    for (const rootEntry of manifest.archive?.root_entries ?? []) {
      if (rootEntry === "index.js" || rootEntry.startsWith("src/")) {
        errors.push(`runtime dependency pack must not include mutable MCP source ${rootEntry}`)
      }
    }
  }
  const archiveEntries = archiveBytes === undefined ? undefined : readRuntimeArchiveEntries(archiveBytes, errors)
  if (manifest !== undefined && archiveEntries !== undefined) {
    const archivePackageJson = parseArchiveJson(archiveEntries.get("package.json"), "package.json", errors)
    const archivePackageLock = archiveEntries.get("package-lock.json")
    parseArchiveJson(archivePackageLock, "package-lock.json", errors)
    const archiveManifest = parseArchiveJson(
      archiveEntries.get("runtime-deps.manifest.json"),
      "runtime-deps.manifest.json",
      errors,
    )
    if (archivePackageJson !== undefined) {
      if (archivePackageJson.name !== manifest.plugin?.name || archivePackageJson.version !== manifest.plugin?.version) {
        errors.push("runtime dependency archive package.json must match sidecar manifest plugin metadata")
      }
    }
    if (archiveManifest !== undefined && !isDeepStrictEqual(archiveManifest, embeddedManifestForArchive(manifest))) {
      errors.push("runtime dependency archive embedded manifest must match sidecar manifest metadata")
    }
    if (archivePackageLock !== undefined && sha256(archivePackageLock) !== manifest.package_lock?.sha256) {
      errors.push("runtime dependency archive package-lock.json sha256 must match sidecar manifest")
    }
    for (const entry of archiveEntries.keys()) {
      if (entry === "index.js" || entry.startsWith("src/")) {
        errors.push(`runtime dependency archive must not include mutable MCP source ${entry}`)
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    manifest,
    archiveEntries: archiveEntries === undefined ? [] : [...archiveEntries.keys()].sort(),
  }
}

function readRuntimeArchiveEntries(archiveBytes, errors) {
  let data
  try {
    data = gunzipSync(archiveBytes)
  } catch {
    errors.push("runtime dependency archive runtime-deps.tgz must be a readable gzip tar archive")
    return undefined
  }
  const entries = new Map()
  let pendingLongName
  let pendingPaxPath
  for (let offset = 0; offset < data.length;) {
    const header = data.subarray(offset, offset + 512)
    if (header.length < 512 || header.every((byte) => byte === 0)) {
      break
    }
    const type = header.toString("ascii", 156, 157)
    const size = parseTarSize(header)
    const bodyStart = offset + 512
    const bodyEnd = bodyStart + size
    const body = data.subarray(bodyStart, bodyEnd)
    const name = pendingPaxPath
      ?? pendingLongName
      ?? tarEntryName(header)
    if (type === "L") {
      pendingLongName = body.toString("utf8").replace(/\0.*$/u, "")
    } else if (type === "x") {
      pendingPaxPath = paxPath(body)
    } else {
      if (type === "0" || type === "\0") {
        try {
          entries.set(safeArchivePath(name), Buffer.from(body))
        } catch (err) {
          errors.push(err.message)
        }
      }
      pendingLongName = undefined
      pendingPaxPath = undefined
    }
    offset += 512 + Math.ceil(size / 512) * 512
  }
  return entries
}

function sourceMirrorIsCurrent({ mirrorPath, sourceHash }) {
  try {
    const marker = readJson(path.join(mirrorPath, ".complete.json"))
    return marker.schema_version === 1
      && marker.kind === "source-mirror"
      && marker.source_hash === sourceHash
      && sourceMirrorFilesAreCurrent({
        mirrorPath,
        sourceFiles: marker.source_files,
        sourceHash,
      })
      && existsSync(path.join(mirrorPath, "index.js"))
      && existsSync(path.join(mirrorPath, "package.json"))
      && existsSync(path.join(mirrorPath, "src"))
  } catch {
    return false
  }

  function sourceMirrorFilesAreCurrent({ mirrorPath, sourceFiles, sourceHash }) {
    if (!Array.isArray(sourceFiles) || sourceFiles.length === 0) return false
    const normalized = sourceFiles.map((file) => {
      if (typeof file !== "string" || file.length === 0) return null
      const repoPath = normalizePath(file)
      if (
        repoPath !== file ||
        file.includes("\\") ||
        path.posix.isAbsolute(file) ||
        path.win32.isAbsolute(file) ||
        repoPath.split("/").some((segment) => segment === "" || segment === "." || segment === "..")
      ) {
        return null
      }
      return repoPath
    })
    if (normalized.includes(null)) return false
    const canonical = [...new Set(normalized)].sort()
    if (!isDeepStrictEqual(normalized, canonical)) return false

    const inventory = sourceMirrorInventory(mirrorPath)
    if (!isDeepStrictEqual(inventory.files, canonical)) return false
    const expectedDirectories = [...new Set(canonical.flatMap((file) => {
      const directories = []
      let current = path.posix.dirname(file)
      while (current !== ".") {
        directories.push(current)
        current = path.posix.dirname(current)
      }
      return directories
    }))].sort()
    if (!isDeepStrictEqual(inventory.directories, expectedDirectories)) return false

    const hash = createHash("sha256")
    for (const file of canonical) {
      const absolute = path.join(mirrorPath, file)
      hash.update(file)
      hash.update("\0")
      hash.update(readFileSync(absolute))
      hash.update("\0")
    }
    return hash.digest("hex") === sourceHash
  }

  function sourceMirrorInventory(mirrorPath) {
    const files = []
    const directories = []
    const visit = (current) => {
      for (const entry of readdirSync(current, { withFileTypes: true })) {
        if (current === mirrorPath && entry.name === ".complete.json") continue
        const absolute = path.join(current, entry.name)
        const stat = lstatSync(absolute)
        const relative = normalizePath(path.relative(mirrorPath, absolute))
        if (stat.isSymbolicLink()) {
          throw Object.assign(new Error("Remove the symbolic links from the source mirror: source mirror must not contain symbolic links"), { code: "bootstrap_remove_the_symbolic_links_from" })
        }
        if (stat.isDirectory()) {
          directories.push(relative)
          visit(absolute)
        } else if (stat.isFile()) {
          files.push(relative)
        } else {
          throw Object.assign(new Error("Keep only regular files and directories in the source mirror: source mirror must contain only regular files and directories"), { code: "bootstrap_keep_only_regular_files_and" })
        }
      }
    }
    visit(mirrorPath)
    return {
      files: files.sort(),
      directories: directories.sort(),
    }
  }
}

export function syncSourceMirror({
  mcpRoot,
  runtimeCacheDir,
  publishDirectory = publishDirectoryAtomically,
  sourceIdentity = null,
  onPhase = () => {},
}) {
  const sourceHash = hashCurrentSource(mcpRoot)
  if (sourceIdentity?.startsWith("sha256:") && sourceIdentity.slice("sha256:".length) !== sourceHash) {
    throw Object.assign(new Error(
      `Update Desk so its source matches its recorded identity: Desk source identity ${sourceIdentity} does not match the current source sha256:${sourceHash}.`), { code: "bootstrap_update_desk_so_its_source" })
  }
  const mirrorPath = path.join(runtimeCacheDir, sourceMirrorDir, sourceHash)
  if (sourceMirrorIsCurrent({ mirrorPath, sourceHash })) {
    writeSourceMirrorAdmission({
      mirrorPath,
      runtimeCacheDir,
      sourceHash,
      sourceIdentity,
    })
    return mirrorPath
  }
  const stagingPath = siblingWorkPath(mirrorPath, "stage")
  try {
    const build = () => {
      mkdirSync(stagingPath, { recursive: true })
      for (const entry of ["index.js", "package.json", "package-lock.json", "config", "scripts", "src"]) {
        if (!existsSync(path.join(mcpRoot, entry))) continue
        cpSync(path.join(mcpRoot, entry), path.join(stagingPath, entry), {
          recursive: true,
          filter: (source) => !source.split(path.sep).includes("node_modules"),
        })
      }
      writeFileSync(
        path.join(stagingPath, ".complete.json"),
        `${JSON.stringify({
          schema_version: 1,
          kind: "source-mirror",
          source_hash: sourceHash,
          source_files: sourceFilesForHash(mcpRoot),
        }, null, 2)}\n`,
        "utf8",
      )
    }
    publishDirectory({
      onPhase,
      stagingDir: stagingPath,
      build,
      destinationDir: mirrorPath,
      validateDestination: (candidate) => sourceMirrorIsCurrent({
        mirrorPath: candidate,
        sourceHash,
      }),
    })
    writeSourceMirrorAdmission({
      mirrorPath,
      runtimeCacheDir,
      sourceHash,
      sourceIdentity,
    })
    return mirrorPath
  } finally {
    rmSync(stagingPath, { recursive: true, force: true })
  }
}

function writeSourceMirrorAdmission({
  mirrorPath,
  runtimeCacheDir,
  sourceHash,
  sourceIdentity,
}) {
  if (!hasText(sourceIdentity)) {
    return
  }
  writeFileSync(
    path.join(runtimeCacheDir, sourceMirrorAdmissionFile),
    `${JSON.stringify({
      schema_version: 1,
      source_identity: sourceIdentity,
      source_hash: sourceHash,
      mirror_path: mirrorPath,
    }, null, 2)}\n`,
    "utf8",
  )
}

export function resolveAdmittedSourceMirror({
  runtimeCacheDir,
  sourceIdentity,
} = {}) {
  if (!hasText(runtimeCacheDir) || !hasText(sourceIdentity)) {
    return null
  }
  try {
    const admission = readJson(path.join(runtimeCacheDir, sourceMirrorAdmissionFile))
    if (
      admission.schema_version !== 1
      || admission.source_identity !== sourceIdentity
      || !hasText(admission.source_hash)
      || !hasText(admission.mirror_path)
      || (
        sourceIdentity.startsWith("sha256:")
        && admission.source_hash !== sourceIdentity.slice("sha256:".length)
      )
    ) {
      return null
    }
    return sourceMirrorIsCurrent({
      mirrorPath: admission.mirror_path,
      sourceHash: admission.source_hash,
    })
      ? admission.mirror_path
      : null
  } catch {
    return null
  }
}

export function hashCurrentSource(mcpRoot) {
  const hash = createHash("sha256")
  for (const file of sourceFilesForHash(mcpRoot)) {
    hash.update(file)
    hash.update("\0")
    hash.update(readFileSync(path.join(mcpRoot, file)))
    hash.update("\0")
  }
  return hash.digest("hex")
}

export function sourceFilesForHash(mcpRoot) {
  const roots = ["index.js", "package.json", "package-lock.json", "config", "scripts", "src"]
  const files = []
  for (const entry of roots) {
    const absolute = path.join(mcpRoot, entry)
    if (!existsSync(absolute)) {
      continue
    }
    if (statSync(absolute).isDirectory()) {
      files.push(...walkFiles(mcpRoot, absolute))
    } else {
      files.push(entry)
    }
  }
  return files.sort()
}

export function extractRuntimeArchive({ archivePath, destinationDir }) {
  const data = gunzipSync(readFileSync(archivePath))
  let pendingLongName
  let pendingPaxPath
  for (let offset = 0; offset < data.length;) {
    const header = data.subarray(offset, offset + 512)
    if (header.length < 512 || header.every((byte) => byte === 0)) {
      break
    }
    const type = header.toString("ascii", 156, 157)
    const size = parseTarSize(header)
    const bodyStart = offset + 512
    const bodyEnd = bodyStart + size
    const body = data.subarray(bodyStart, bodyEnd)
    const name = pendingPaxPath
      ?? pendingLongName
      ?? tarEntryName(header)

    if (type === "L") {
      pendingLongName = body.toString("utf8").replace(/\0.*$/u, "")
    } else if (type === "x") {
      pendingPaxPath = paxPath(body)
    } else {
      if (type === "0" || type === "\0") {
        writeArchiveFile({ destinationDir, name, body })
      }
      pendingLongName = undefined
      pendingPaxPath = undefined
    }
    offset += 512 + Math.ceil(size / 512) * 512
  }
}

export function runtimeDependencyPackError({
  mcpRoot,
  packageJson,
  packPaths,
  target,
  errors = [],
}) {
  const targetRoot = path.join(mcpRoot, "artifacts", "runtime-deps", packageJson.version, target)
  const availableTargets = listAvailableTargets(path.dirname(targetRoot))
  return new Error([
    `desk-mcp: runtime dependency pack is unavailable for ${target}.`,
    `Expected target directory: ${targetRoot}`,
    `Expected artifact directory: ${packPaths.packDir}`,
    `Available targets: ${availableTargets.length ? availableTargets.join(", ") : "(none)"}`,
    "Remediation: run `npm --prefix plugins/desk/mcp run runtime:deps-pack:build` for this platform/arch/Node ABI and commit the generated artifacts.",
    ...(errors.length ? [`Validation errors: ${errors.join("; ")}`] : []),
  ].join("\n"))
}

function runtimeCacheIsCurrent({ runtimeCacheDir, archiveSha, target, expectedPlugin, requiredCacheEntries }) {
  const markerPath = path.join(runtimeCacheDir, cacheMarkerFile)
  const completeMarkerPath = path.join(runtimeCacheDir, ".complete.json")
  if (!existsSync(markerPath) || !existsSync(completeMarkerPath)) {
    return false
  }
  try {
    const marker = readJson(markerPath)
    const completeMarker = readJson(completeMarkerPath)
    const cachedPackageJson = readJson(path.join(runtimeCacheDir, "package.json"))
    const cachedRuntimeManifest = readJson(path.join(runtimeCacheDir, "runtime-deps.manifest.json"))
    return marker.schema_version === 1
      && marker.archive_sha256 === archiveSha
      && marker.target === target
      && marker.plugin?.name === expectedPlugin?.name
      && marker.plugin?.version === expectedPlugin?.version
      && completeMarker.schema_version === 1
      && completeMarker.kind === "runtime-cache"
      && completeMarker.target === target
      && completeMarker.archive_sha256 === archiveSha
      && cachedPackageJson.name === expectedPlugin?.name
      && cachedPackageJson.version === expectedPlugin?.version
      && cachedRuntimeManifest.plugin?.name === expectedPlugin?.name
      && cachedRuntimeManifest.plugin?.version === expectedPlugin?.version
      && runtimeManifestArchiveShaIsCurrent(cachedRuntimeManifest, archiveSha)
      && existsSync(path.join(runtimeCacheDir, "node_modules"))
      && existsSync(path.join(runtimeCacheDir, "package-lock.json"))
      && requiredCacheEntries.every((entry) => existsSync(path.join(runtimeCacheDir, entry)))
  } catch {
    return false
  }
}

function runtimeManifestArchiveShaIsCurrent(manifest, archiveSha) {
  return manifest.archive?.sha256 === archiveSha ||
    manifest.archive?.sha256 === embeddedArchiveShaMarker
}

function walkFiles(root, startDir) {
  const files = []
  for (const entry of readdirSync(startDir, { withFileTypes: true })) {
    if (entry.name === "node_modules") {
      continue
    }
    const absolute = path.join(startDir, entry.name)
    if (entry.isDirectory()) {
      files.push(...walkFiles(root, absolute))
    } else if (entry.isFile()) {
      files.push(normalizePath(path.relative(root, absolute)))
    }
  }
  return files
}

function writeArchiveFile({ destinationDir, name, body }) {
  const safeName = safeArchivePath(name)
  const destinationPath = path.join(destinationDir, safeName)
  mkdirSync(path.dirname(destinationPath), { recursive: true })
  writeFileSync(destinationPath, body)
}

function safeArchivePath(name) {
  const normalized = normalizePath(name)
  if (
    normalized.length === 0 ||
    normalized.startsWith("/") ||
    normalized.split("/").includes("..")
  ) {
    throw Object.assign(new Error(`desk-mcp: Remove that path from the runtime dependency pack: runtime dependency pack contains unsafe path ${name}`), { code: "bootstrap_desk_mcp_remove_that_path" })
  }
  return normalized
}

function parseTarSize(header) {
  const rawSize = readTarString(header, 124, 12).trim()
  return Number.parseInt(rawSize || "0", 8)
}

function tarEntryName(header) {
  const rawName = readTarString(header, 0, 100)
  const rawPrefix = readTarString(header, 345, 155)
  return rawPrefix.length > 0 ? `${rawPrefix}/${rawName}` : rawName
}

function paxPath(body) {
  for (const line of body.toString("utf8").split("\n")) {
    const match = line.match(/^\d+ path=(.+)$/u)
    if (match !== null) {
      return match[1]
    }
  }
  return undefined
}

function readTarString(header, offset, length) {
  return header.toString("utf8", offset, offset + length).replace(/\0.*$/u, "")
}

function listAvailableTargets(versionArtifactRoot) {
  if (!existsSync(versionArtifactRoot)) {
    return []
  }
  return readdirSync(versionArtifactRoot)
    .filter((entry) => statSync(path.join(versionArtifactRoot, entry)).isDirectory())
    .sort()
}

function readOptionalJson(file, errors, label) {
  if (!existsSync(file)) {
    errors.push(`runtime dependency pack manifest ${label} is missing`)
    return undefined
  }
  try {
    return readJson(file)
  } catch {
    errors.push(`runtime dependency pack manifest ${label} must be valid JSON`)
    return undefined
  }
}

function readOptionalChecksum(file, errors) {
  if (!existsSync(file)) {
    errors.push("runtime dependency pack checksum runtime-deps.sha256 is missing")
    return undefined
  }
  const checksum = readFileSync(file, "utf8").trim().split(/\s+/u)[0]
  if (!/^[a-f0-9]{64}$/u.test(checksum)) {
    errors.push("runtime dependency pack checksum runtime-deps.sha256 must contain a sha256 digest")
    return undefined
  }
  return checksum
}

function readOptionalBytes(file, errors) {
  if (!existsSync(file)) {
    errors.push("runtime dependency pack archive runtime-deps.tgz is missing")
    return undefined
  }
  return readFileSync(file)
}

function expandHome(value, env) {
  if (value === "~") {
    return env.HOME ?? os.homedir()
  }
  if (value.startsWith("~/")) {
    return path.join(env.HOME ?? os.homedir(), value.slice(2))
  }
  return value
}

function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"))
}

function parseArchiveJson(bytes, entry, errors) {
  if (bytes === undefined) {
    errors.push(`runtime dependency archive must include root ${entry}`)
    return undefined
  }
  try {
    return JSON.parse(bytes.toString("utf8"))
  } catch {
    errors.push(`runtime dependency archive ${entry} must be valid JSON`)
    return undefined
  }
}

function embeddedManifestForArchive(manifest) {
  const embeddedManifest = structuredClone(manifest)
  if (embeddedManifest.archive !== undefined && typeof embeddedManifest.archive === "object") {
    embeddedManifest.archive.sha256 = embeddedArchiveShaMarker
  }
  return embeddedManifest
}

function hasText(value) {
  return typeof value === "string" && value.trim().length > 0
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex")
}

function normalizePath(file) {
  return file.replaceAll(path.sep, "/")
}

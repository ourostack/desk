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
import { markInUse } from "./old-runtimes.js"

const cacheMarkerFile = ".desk-runtime-cache.json"
// Named apart from older Desks' `.desk-verified-pack.json`, which lists names without sizes: they share this cache and could not read the sizes.
const verifiedPackFile = ".desk-verified-files.json"
const sourceMirrorDir = "source-mirror"
const sourceMirrorAdmissionFile = ".desk-source-mirror.json"
const embeddedArchiveShaMarker = "<archive-sha256-recorded-in-sidecar>"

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
  // Marked before each check, so no other session's cleanup takes it in between (old-runtimes.js).
  markInUse(resolvedRuntimeCacheDir)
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
  verifiedCache = null,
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
      knownEntries: (manifest) => (verifiedCache === null ? undefined : readVerifiedEntries(resolveRuntimeCacheDir({
        configuredRuntimeCacheDir: verifiedCache.runtimeCacheDir,
        env: verifiedCache.env,
        packageJson,
        target: pack.target,
        prodDependencyLockHash: path.basename(resolvedPackPaths.packDir),
      }), manifest)),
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

// `build`, when given, fills `stagingDir`, and runs only while the destination is not valid. Servers that start together may each build a copy: the
// destination is named by its content, so whichever rename lands first is everyone's copy and the others drop theirs. What the replaced destination
// holds in its `keepFolder` moves into the new one.
export function publishDirectoryAtomically({
  stagingDir,
  destinationDir,
  validateDestination,
  build = null,
  keepFolder = null,
  onPhase = () => {},
  rename = renameSync,
}) {
  const valid = () => directoryIsValid(validateDestination, destinationDir)
  const backupDir = siblingWorkPath(destinationDir, "backup")
  let hadDestination = false
  if (build === null) assertStagingComplete({ stagingDir, validateDestination })
  try {
    if (valid()) return { destinationDir, published: false, reused: true }
    mkdirSync(path.dirname(destinationDir), { recursive: true })
    if (build !== null) {
      onPhase(`building:${path.basename(destinationDir)}`)
      build()
      assertStagingComplete({ stagingDir, validateDestination })
      if (valid()) return { destinationDir, published: false, reused: true }
    }
    try {
      if (existsSync(destinationDir)) {
        rename(destinationDir, backupDir)
        hadDestination = true
      }
      rename(stagingDir, destinationDir)
    } catch (error) {
      // Another server published first; which code says so differs by platform, so the destination itself decides.
      if (valid()) return { destinationDir, published: false, reused: true }
      throw error
    }
    if (!valid()) {
      rmSync(destinationDir, { recursive: true, force: true })
      throw Object.assign(new Error(`Run the bootstrap again: atomic publication produced an incomplete directory: ${destinationDir}`), { code: "bootstrap_run_the_bootstrap_again_atomic_3" })
    }
    return { destinationDir, published: true, reused: false }
  } catch (error) {
    if (hadDestination && !existsSync(destinationDir)) renameSync(backupDir, destinationDir)
    throw error
  } finally {
    rmSync(stagingDir, { recursive: true, force: true })
    // Here, so that it also happens when another server's copy won.
    if (hadDestination && keepFolder !== null) moveEntries(path.join(backupDir, keepFolder), path.join(destinationDir, keepFolder))
    rmSync(backupDir, { recursive: true, force: true })
  }
}

// Never throws: the new destination is already in use, so an entry that can't move must not fail its publication.
function moveEntries(from, to) {
  let names
  try {
    names = readdirSync(from)
    mkdirSync(to, { recursive: true })
  } catch {
    return
  }
  for (const name of names) {
    try {
      renameSync(path.join(from, name), path.join(to, name))
    } catch {
      // The new destination already has this one, or it can't move; the others may.
    }
  }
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
    verifiedCache: { runtimeCacheDir },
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
    rememberVerifiedEntries(runtimeCacheDir, inspection)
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
      // Other releases may be running from their copies here, and load some files only when they need them.
      keepFolder: sourceMirrorDir,
      destinationDir: runtimeCacheDir,
      validateDestination: (candidate) => runtimeCacheIsCurrent({
        runtimeCacheDir: candidate,
        archiveSha,
        target,
        expectedPlugin: inspection.manifest.plugin,
        requiredCacheEntries: inspection.archiveEntries,
      }),
    })
    rememberVerifiedEntries(runtimeCacheDir, inspection)
    return {
      restored: publication?.reused !== true,
      runtimeCacheDir,
    }
  } catch (error) {
    const wrong = findWrongCacheFile({ packDir: packPaths.packDir, runtimeCacheDir })
    // Deleting a file helps only when the next start can put it back, and this one just failed to.
    throw Object.assign(error, { wrong_cache_file: wrong && { ...wrong, delete_to_repair: false } })
  } finally {
    rmSync(stagingDir, { recursive: true, force: true })
  }
}

// Unpacking the archive to check it costs a start tens of MB, so a cache remembers the entries, as [name, size], of the pack it was checked against. The manifest names the archive's checksum, its lock file and this Desk's version, so any change to one of them means a full check again.
function readVerifiedEntries(runtimeCacheDir, manifest) {
  try {
    const verified = readJson(path.join(runtimeCacheDir, verifiedPackFile))
    return verified.sha256 === verifiedPackHash(manifest, verified.entries) ? verified.entries : undefined
  } catch {
    return undefined
  }
}

function verifiedPackHash(manifest, entries) {
  return sha256(JSON.stringify([manifest, entries]))
}

function rememberVerifiedEntries(runtimeCacheDir, { manifest, archiveEntries }) {
  if (readVerifiedEntries(runtimeCacheDir, manifest) !== undefined) return
  const file = path.join(runtimeCacheDir, verifiedPackFile)
  const staged = siblingWorkPath(file, "stage")
  try {
    writeFileSync(staged, JSON.stringify({ sha256: verifiedPackHash(manifest, archiveEntries), entries: archiveEntries }), "utf8")
    renameSync(staged, file)
  } catch {
    // A cache that cannot be written still works; the next start checks the archive in full.
    rmSync(staged, { force: true })
  }
}

/** Checks the shipped pack. `knownEntries(manifest)` may return the archive's entries, as [name, size], from an earlier full check of the same pack; the archive is then checked by its checksum and not unpacked. */
export function verifyBootstrapRuntimeDependencyPack({
  packageJson,
  packageLockPath,
  packPaths,
  target,
  platform,
  arch,
  nodeAbi,
  knownEntries = () => undefined,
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
  const known = errors.length === 0 ? knownEntries(manifest) : undefined
  if (known !== undefined) return { ok: true, errors, manifest, archiveEntries: known }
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
    archiveEntries: archiveEntries === undefined ? [] : [...archiveEntries.keys()].sort().map((name) => [name, archiveEntries.get(name).length]),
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
  markInUse(runtimeCacheDir, sourceHash)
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
    markInUse(runtimeCacheDir, admission.source_hash)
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
      && requiredCacheEntries.every(([name, size]) => cacheFileProblem(path.join(runtimeCacheDir, name), size) === null)
  } catch {
    return false
  }
}

// Every start checks sizes: that finds an emptied or cut-short file for the price of asking whether it exists. Some shipped files are empty, so only the archive says what size is right.
function cacheFileProblem(file, size) {
  let found
  try {
    found = statSync(file, { throwIfNoEntry: false })
  } catch (error) {
    return `can't be read (${error.code})`
  }
  if (found === undefined) return "is missing"
  if (!found.isFile()) return "is not a file"
  if (found.size === size) return null
  return found.size === 0 ? "is empty" : `is ${found.size} bytes and should be ${size}`
}

/** Compares a runtime cache with the archive it was made from, contents included. Returns a wrong file as `{ path, problem, delete_to_repair }`, one a start would notice before one it would not, or null when none is found or there is no cache yet. `delete_to_repair` marks a file of the right size, which a start puts back only once it is gone. It unpacks the archive, so call it only after a failure. */
export function findWrongCacheFile({ packDir, runtimeCacheDir }) {
  if (!existsSync(path.join(runtimeCacheDir, "node_modules"))) return null
  for (const marker of [cacheMarkerFile, ".complete.json"]) {
    const file = path.join(runtimeCacheDir, marker)
    try {
      readJson(file)
    } catch {
      return { path: file, problem: "is missing or unreadable", delete_to_repair: false }
    }
  }
  let entries
  try {
    entries = readRuntimeArchiveEntries(readFileSync(path.join(packDir, "runtime-deps.tgz")), []) ?? []
  } catch {
    return null
  }
  let changed = null
  for (const [name, body] of entries) {
    const file = path.join(runtimeCacheDir, name)
    const problem = cacheFileProblem(file, body.length)
    if (problem !== null) return { path: file, problem, delete_to_repair: false }
    if (changed === null && !hasContents(file, body)) changed = { path: file, problem: "has the wrong contents or can't be read", delete_to_repair: true }
  }
  return changed
}

function hasContents(file, body) {
  try {
    return readFileSync(file).equals(body)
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

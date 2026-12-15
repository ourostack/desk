// The newest release at session start. An Agency install of `plugins/desk@release` is served from Agency's cache, which refreshes
// in the background, so the first session after a release runs the release before it. Desk's own tools do not have to: when the
// `release` branch holds a newer Desk than the copy that launched this server, the server loads the newer `plugins/desk/mcp` from
// a copy it keeps under its cache folder, and the runtime pack, source mirror and everything else restore from there as usual.
// A session's hooks run the newer release's scripts and a skill the agent loads is followed by its current text (`hooks/lib/current-release.cjs`);
// the host fixes the list of skills, their descriptions, agents and the tool descriptions at its start, so those stay as they were.
//
// The whole step has a time budget (`BUDGET_MS`). A check or download that cannot finish in it, an offline machine, a copy that
// fails to load: the server keeps running the cached copy and says which version that is and why (`newest_release` in
// desk_status, and the stale-Desk line boot prints). Nothing here sends credentials or runs fetched code outside the pack
// verification the runtime already applies; the copy is `ourostack/desk`'s own release branch over HTTPS, as Agency fetches it.

import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { promisify } from "node:util"
import { gunzip } from "node:zlib"
import { resolveDeskChannel } from "./desk-channel.js"
import { deskVersion } from "../package-metadata.js"
import { compareVersions, latestPluginUrl, parseVersion } from "./stale-desk.js"
import { renameWithRetry } from "../util/rename-retry.js"
import { isUnderOsTmpdir, looksLikeNodeTestRunner } from "./test-state-guard.js"

const gunzipAsync = promisify(gunzip)

const RELEASE_TARBALL_URL = "https://codeload.github.com/ourostack/desk/tar.gz/refs/heads/release"
/** Everything this step may spend before it falls back to the cached copy. */
const BUDGET_MS = 8000
const VERSION_BUDGET_MS = 1500
const MAX_TARBALL_BYTES = 40 * 1024 * 1024
const MAX_EXTRACTED_BYTES = 60 * 1024 * 1024
const KEEP_COPIES = 3
const COMPLETE_FILE = ".complete.json"
const SWITCH = "DESK_NEWEST_RELEASE"
// What a copy keeps from the release: the plugin manifest, the MCP server with its runtime packs, and the skills, docs, hooks,
// activation files and migrations that hooks and skills read on demand (`hooks/lib/current-release.cjs`). The migrations stay
// beside `mcp/scripts/migrations.js`, which finds them under its own plugin root.
const WANTED = /^(?:plugin\.json|(?:mcp|skills|docs|hooks|activation|agents|migrations)\/.+)$/u

/** Where the copies live: next to the runtime caches, `<cache>/ouroboros-skills/desk/release-copies`. */
function releaseCopiesDir({ env, homeDir }) {
  const cacheHome = typeof env.XDG_CACHE_HOME === "string" && env.XDG_CACHE_HOME.trim() !== "" ? env.XDG_CACHE_HOME : path.join(env.HOME || homeDir, ".cache")
  return path.join(cacheHome, "ouroboros-skills", "desk", "release-copies")
}

/** The `mcp` folder of a complete, readable copy of `version`, or null. */
function copyMcpRoot({ copiesDir, version }) {
  const dir = path.join(copiesDir, version)
  return existsSync(path.join(dir, COMPLETE_FILE)) && existsSync(path.join(dir, "mcp", "index.js")) && deskVersion({ DESK_PLUGIN_ROOT: dir }) === version
    ? path.join(dir, "mcp")
    : null
}

/** The newest verified release copy already on disk under `copiesDir`, or null. */
function newestVerifiedCopy({ copiesDir }) {
  let names
  try {
    names = readdirSync(copiesDir)
  } catch {
    return null
  }
  const versions = names
    .filter((name) => parseVersion(name) !== null)
    .sort((a, b) => compareVersions(b, a))
  for (const version of versions) {
    const mcpRoot = copyMcpRoot({ copiesDir, version })
    if (mcpRoot !== null) return { version, mcpRoot }
  }
  return null
}

/**
 * A copy made before copies kept `migrations/` is marked complete without them, and an older loader reuses it as it is, so
 * `migrations.js` in it cannot run any migration. Adds the folder from the release tarball when it is the same version as the
 * copy. Returns `{ ok, reason }`; the copy is otherwise untouched, and a failure leaves it as it was.
 */
async function addMigrations({ doFetch, copiesDir, version, budgetMs }) {
  const dir = path.join(copiesDir, version)
  const stage = path.join(copiesDir, `.stage-migrations-${process.pid}-${Date.now()}`)
  try {
    const tar = await fetchBody(doFetch, RELEASE_TARBALL_URL, budgetMs, readTarball)
    let total = 0
    let tarVersion = null
    for (const { name, data } of tarFiles(tar)) {
      const rest = copyPath(name)
      if (rest === "plugin.json") tarVersion = JSON.parse(data.toString("utf8")).version
      if (rest === null || !rest.startsWith("migrations/")) continue
      total += data.length
      if (total > MAX_EXTRACTED_BYTES) return { ok: false, reason: "the release's migrations were too large" }
      const target = path.join(stage, ...rest.split("/"))
      mkdirSync(path.dirname(target), { recursive: true })
      writeFileSync(target, data)
    }
    if (tarVersion !== version) return { ok: false, superseded: tarVersion !== null && compareVersions(tarVersion, version) > 0, latest: tarVersion, reason: `the newest release is ${tarVersion ?? "unreadable"}, not ${version}` }
    if (!existsSync(path.join(stage, "migrations"))) return { ok: false, reason: "the release has no migrations folder" }
    // Another start may have added them first.
    if (!existsSync(path.join(dir, "migrations"))) renameWithRetry(path.join(stage, "migrations"), path.join(dir, "migrations"))
    return { ok: true }
  } catch (error) {
    // A concurrent start that added them first makes this one's rename fail on a folder that is now there.
    if (existsSync(path.join(dir, "migrations"))) return { ok: true }
    return { ok: false, reason: error.name === "AbortError" ? "the download did not finish in time" : `the download failed (${short(error)})` }
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}

/**
 * Heals the newest complete release copy that lacks `migrations/`, whatever version the caller itself runs: a boot script served from
 * that very copy sees `running === latest`, so the release step never reaches it. It follows the release step's own admission (an
 * Agency install on the release channel, the off switch, no test run or headless evaluator), judged from the Agency plugin root
 * (`DESK_PLUGIN_ROOT`, else `pluginRoot`), never from the copy. Results: `{ state: "none", reason? }` when nothing is to be done or this
 * install is not admitted, `{ state: "healed", version }`, `{ state: "superseded", version, latest }` when the release is newer than the
 * copy (the release step makes the newer copy, which has its migrations; until then none are checked), or `{ state: "failed", version, reason }`.
 * Never rejects.
 */
export async function healReleaseCopies({ env, pluginRoot, agentHost, homeDir = os.homedir(), readFile, fetchFn, budgetMs = BUDGET_MS, copiesDir = releaseCopiesDir({ env, homeDir }) }) {
  const root = typeof env.DESK_PLUGIN_ROOT === "string" && env.DESK_PLUGIN_ROOT.trim() !== "" ? env.DESK_PLUGIN_ROOT : pluginRoot
  const running = typeof root === "string" ? deskVersion({ DESK_PLUGIN_ROOT: root }) : null
  if (running === null) return { state: "none", reason: "the running Desk version is not readable" }
  const skip = notApplicable({ env, pluginRoot: root, agentHost, running, homeDir, readFile, fetchFn })
  if (skip !== null) return { state: "none", reason: skip }
  let names = []
  try { names = readdirSync(copiesDir) } catch { return { state: "none" } }
  const newest = names.filter((name) => parseVersion(name) !== null && existsSync(path.join(copiesDir, name, COMPLETE_FILE))).sort((a, b) => compareVersions(b, a))[0]
  if (newest === undefined || existsSync(path.join(copiesDir, newest, "migrations"))) return { state: "none" }
  // istanbul ignore next -- outside a node:test run the real fetch is used; every test hands its own.
  const result = await addMigrations({ doFetch: fetchFn ?? globalThis.fetch, copiesDir, version: newest, budgetMs })
  if (result.superseded === true) return { state: "superseded", version: newest, latest: result.latest }
  return result.ok ? { state: "healed", version: newest } : { state: "failed", version: newest, reason: result.reason }
}

/** Entries of a gzip-decompressed tar as `{ name, data }` for regular files, reading the pax long names git archive writes. Throws on a malformed archive. */
export function* tarFiles(buffer) {
  let offset = 0
  let paxName = null
  const field = (start, length) => {
    const raw = buffer.subarray(offset + start, offset + start + length)
    const end = raw.indexOf(0)
    return raw.subarray(0, end === -1 ? raw.length : end).toString("utf8")
  }
  while (offset + 512 <= buffer.length) {
    if (buffer.subarray(offset, offset + 512).every((byte) => byte === 0)) return
    const size = Number.parseInt(field(124, 12).trim(), 8)
    const type = String.fromCharCode(buffer[offset + 156])
    const bodyStart = offset + 512
    if (!(size >= 0) || bodyStart + size > buffer.length) throw new Error("the archive is damaged")
    const body = buffer.subarray(bodyStart, bodyStart + size)
    if (type === "x") paxName = /(?:^|\n)\d+ path=([^\n]*)\n/u.exec(body.toString("utf8"))?.[1] ?? null
    else if (type === "0") {
      yield { name: paxName ?? `${field(345, 155)}${field(345, 155) === "" ? "" : "/"}${field(0, 100)}`, data: body }
      paxName = null
    }
    offset = bodyStart + Math.ceil(size / 512) * 512
  }
}

// `<repo>-release/plugins/desk/<rest>` to `<rest>`, for the files a copy keeps; null for anything else or an unsafe path.
function copyPath(name) {
  const parts = name.split("/")
  const rest = parts.slice(3)
  const unsafe = rest.some((part) => part === "" || part === "." || part === ".." || part.includes("\\") || part.includes(":"))
  return parts[1] === "plugins" && parts[2] === "desk" && !unsafe && WANTED.test(rest.join("/")) ? rest.join("/") : null
}

/** Writes the wanted files of the release tarball into `dir`. Returns the version in its `plugin.json`. */
export function extractRelease({ tar, dir }) {
  let total = 0
  for (const { name, data } of tarFiles(tar)) {
    const rest = copyPath(name)
    if (rest === null) continue
    total += data.length
    if (total > MAX_EXTRACTED_BYTES) throw new Error("the release is larger than a copy may be")
    const target = path.join(dir, ...rest.split("/"))
    mkdirSync(path.dirname(target), { recursive: true })
    writeFileSync(target, data)
  }
  const version = deskVersion({ DESK_PLUGIN_ROOT: dir })
  if (parseVersion(version) === null || !existsSync(path.join(dir, "mcp", "index.js"))) throw new Error("the download is not a Desk release")
  return version
}

// One request with a hard abort at the budget, no headers beyond the default and no credentials.
async function fetchBody(fetchFn, url, budgetMs, read) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), budgetMs)
  try {
    const response = await fetchFn(url, { signal: controller.signal, redirect: "follow", credentials: "omit" })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    return await read(response)
  } finally {
    clearTimeout(timer)
  }
}

const readTarball = async (response) => {
  const packed = Buffer.from(await response.arrayBuffer())
  if (packed.length > MAX_TARBALL_BYTES) throw new Error("the release download is too large")
  return gunzipAsync(packed)
}

// Keeps the newest few copies; a copy that will not go stays for the next start.
function prune(copiesDir, keep) {
  try {
    const old = readdirSync(copiesDir)
      .filter((name) => name !== keep)
      .map((name) => ({ name, at: statSync(path.join(copiesDir, name)).mtimeMs }))
      .sort((a, b) => b.at - a.at)
      .slice(KEEP_COPIES - 1)
    for (const { name } of old) rmSync(path.join(copiesDir, name), { recursive: true, force: true })
  } catch {
    // Nothing to prune.
  }
}

/** Why this step does not apply, or null when it does. */
function notApplicable({ env, pluginRoot, agentHost, running, homeDir, readFile, fetchFn }) {
  if (String(env[SWITCH] ?? "").trim() === "0") return `${SWITCH}=0`
  if (fetchFn === undefined && looksLikeNodeTestRunner(env)) return "a test run"
  const headless = String(env.DESK_FACTORY_HEADLESS ?? "")
  if (headless !== "" && headless !== "0") return "a headless evaluator"
  const { channel, agency } = resolveDeskChannel({ env, agentHost, pluginRoot, running, homeDir, readFile })
  return agency && channel === "release" ? null : "not an Agency install on the release channel"
}

const short = (error) => String(error.message).split("\n")[0].slice(0, 80)

/**
 * The newest release, as one of:
 * - `{ state: "not_applicable", reason }`: this install does not follow the release channel through Agency (or the step is off)
 * - `{ state: "current", running, latest }`: the running copy is the newest release
 * - `{ state: "loaded", running, latest, mcpRoot }`: `mcpRoot` is a complete copy of the newest release
 * - `{ state: "fell_back", running, latest, reason }`: the cached copy stays, and `reason` says why
 * Never rejects and never takes longer than `budgetMs`.
 */
export async function ensureNewestRelease({ env, pluginRoot, running, agentHost, homeDir = os.homedir(), readFile, fetchFn, budgetMs = BUDGET_MS, now = Date.now, copiesDir = releaseCopiesDir({ env, homeDir }) }) {
  const skip = notApplicable({ env, pluginRoot, agentHost, running, homeDir, readFile, fetchFn })
  if (skip !== null) return { state: "not_applicable", reason: skip }
  const started = now()
  // istanbul ignore next -- outside a node:test run the real fetch is used; every test hands its own.
  const doFetch = fetchFn ?? globalThis.fetch
  const fellBack = (latest, reason) => ({ state: "fell_back", running, latest, reason })
  let latest
  try {
    latest = JSON.parse(await fetchBody(doFetch, latestPluginUrl("release"), VERSION_BUDGET_MS, (response) => response.text())).version
  } catch (error) {
    if (parseVersion(running) === null) {
      const surviving = newestVerifiedCopy({ copiesDir })
      if (surviving !== null) return { state: "loaded", running, latest: surviving.version, mcpRoot: surviving.mcpRoot }
    }
    return fellBack(undefined, `it could not read the release channel's version (${short(error)})`)
  }
  if (parseVersion(latest) === null) return fellBack(undefined, "the release channel's version was not readable")
  // A serving copy whose own version cannot be read (its plugin.json is absent or invalid) cannot be shown current, so the newest release replaces it.
  const order = parseVersion(running) === null ? -1 : compareVersions(running, latest)
  if (order >= 0) return { state: "current", running, latest }
  const ready = copyMcpRoot({ copiesDir, version: latest })
  if (ready !== null) {
    const healed = existsSync(path.join(copiesDir, latest, "migrations")) ? null : await addMigrations({ doFetch, copiesDir, version: latest, budgetMs: Math.max(0, budgetMs - (now() - started)) })
    return { state: "loaded", running, latest, mcpRoot: ready, ...(healed?.ok === false ? { migrations_missing: healed.reason } : {}) }
  }
  const stage = path.join(copiesDir, `.stage-${process.pid}-${started}`)
  try {
    const tar = await fetchBody(doFetch, RELEASE_TARBALL_URL, Math.max(0, budgetMs - (now() - started)), readTarball)
    mkdirSync(stage, { recursive: true })
    const got = extractRelease({ tar, dir: stage })
    if (parseVersion(running) !== null && compareVersions(got, running) <= 0) return { state: "current", running, latest: got }
    writeFileSync(path.join(stage, COMPLETE_FILE), `${JSON.stringify({ version: got, fetched_at: new Date(now()).toISOString() })}\n`)
    // Another start may have finished the same copy first; its copy is as good.
    if (copyMcpRoot({ copiesDir, version: got }) === null) {
      rmSync(path.join(copiesDir, got), { recursive: true, force: true })
      renameWithRetry(stage, path.join(copiesDir, got))
    }
    prune(copiesDir, got)
    return { state: "loaded", running, latest: got, mcpRoot: copyMcpRoot({ copiesDir, version: got }) }
  } catch (error) {
    return fellBack(latest, error.name === "AbortError" ? `the download did not finish within ${Math.round(budgetMs / 1000)} s` : `the download failed (${short(error)})`)
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}

/** One plain sentence about the outcome, for the agent: which version Desk's tools run and why. Empty when there is nothing to say. */
export function newestReleaseLine(result) {
  // A serving copy whose version is unreadable is named as such, never by a made-up version.
  const readable = parseVersion(result.running) !== null
  const cachedCopy = readable ? `the ${result.running} copy Agency cached` : "the copy Agency cached, whose version could not be read"
  if (result.state === "loaded") return `${result.migrations_missing === undefined ? "" : `The ${result.latest} copy has no migration runner and Desk could not add it (${result.migrations_missing}); the next session start tries again. `}Desk's tools run ${result.latest}, the newest release; this session's skill list, skill descriptions, agents and tool descriptions come from ${cachedCopy}, and refresh when the Copilot app restarts.`
  if (result.state === "fell_back") return `Desk's tools run ${readable ? `${result.running} from the cached copy` : "the cached copy (its version could not be read)"}${result.latest === undefined ? "" : `, though the newest release is ${result.latest}`}: ${result.reason}. The next session start tries again.`
  return ""
}

const AGENCY_SESSION_PATH = /[\\/]plugins[\\/]sessions[\\/]agency-plugin-[^\\/]+[\\/]/u
const SOURCE_MIRROR_PATH = /[\\/]source-mirror[\\/][^\\/]+[\\/]/u

function nonEmptyText(value) {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null
}

function isInsideDir(target, parent) {
  return target.startsWith(path.join(parent, "x").slice(0, -1))
}

function isPackagedPluginRoot(dir, copiesDir) {
  return isInsideDir(dir, copiesDir) || AGENCY_SESSION_PATH.test(`${dir}${path.sep}`)
}

function packagedPluginRoot({ env, resolvedScript, resolvedCopiesDir }) {
  const scriptPluginRoot = path.resolve(resolvedScript, "..", "..", "..")
  if (isPackagedPluginRoot(scriptPluginRoot, resolvedCopiesDir)) return scriptPluginRoot
  if (!SOURCE_MIRROR_PATH.test(resolvedScript)) return null
  const envRoot = nonEmptyText(env.DESK_PLUGIN_ROOT) ?? nonEmptyText(env.CLAUDE_PLUGIN_ROOT)
  if (envRoot === null) return null
  const resolvedEnvRoot = path.resolve(envRoot)
  return isPackagedPluginRoot(resolvedEnvRoot, resolvedCopiesDir) ? resolvedEnvRoot : null
}

/**
 * Purely local disk check for a strictly newer, verified cached release copy containing `relativeEntry`
 * (for example `mcp/scripts/sync-push.js`). Only activates when the running script belongs to a packaged
 * Desk copy (a cached release copy, an Agency session copy, or a runtime source mirror launched from one),
 * never from a developer checkout, and never reads outside the OS temp folder under `node:test`.
 * Returns `{ version, pluginRoot, script }` for the highest verified semver strictly newer than the
 * running copy, or `null`. Never throws and never makes network calls.
 */
export function findNewerReleaseScript({ env, scriptPath, relativeEntry, homeDir = os.homedir(), copiesDir }) {
  if (String(env[SWITCH] ?? "").trim() === "0") return null
  const headless = String(env.DESK_FACTORY_HEADLESS ?? "")
  if (headless !== "" && headless !== "0") return null
  const resolvedCopiesDir = path.resolve(copiesDir ?? releaseCopiesDir({ env, homeDir }))
  if (!isUnderOsTmpdir(resolvedCopiesDir) && looksLikeNodeTestRunner(env)) return null
  const resolvedScript = path.resolve(scriptPath)
  const ownRoot = packagedPluginRoot({ env, resolvedScript, resolvedCopiesDir })
  const running = ownRoot === null ? null : deskVersion({ DESK_PLUGIN_ROOT: ownRoot })
  if (parseVersion(running) === null) return null
  let names
  try {
    names = readdirSync(resolvedCopiesDir)
  } catch {
    return null
  }
  const entryParts = relativeEntry.split("/")
  const candidates = names
    .filter((name) => parseVersion(name) !== null && compareVersions(name, running) > 0)
    .sort((a, b) => compareVersions(b, a))
  for (const name of candidates) {
    if (copyMcpRoot({ copiesDir: resolvedCopiesDir, version: name }) === null) continue
    const pluginRoot = path.join(resolvedCopiesDir, name)
    const script = path.join(pluginRoot, ...entryParts)
    if (existsSync(script)) return { version: name, pluginRoot, script }
  }
  return null
}

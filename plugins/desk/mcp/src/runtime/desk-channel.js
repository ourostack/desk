// Which channel this Desk follows, so boot compares it with the newest version on that channel and names that channel's own
// refresh. Agency and Claude Code can both track release. Main can carry a release candidate they will never receive,
// or still name an older version after it records a release.

import { readFileSync } from "node:fs"
import * as path from "node:path"

const DESK_CHANNELS = ["release", "main"]

function text(value) {
  return typeof value === "string" && value.trim() !== ""
}

function agencyPluginsDir({ pluginRoot, homeDir }) {
  // A session copy lives at <agency data>/plugins/sessions/agency-plugin-*/desk, so the cache is its sibling.
  const parts = path.resolve(pluginRoot).split(path.sep)
  const at = parts.lastIndexOf("sessions")
  if (at > 0 && parts[at - 1] === "plugins" && /^agency-/u.test(parts[at + 1] ?? "")) return parts.slice(0, at).join(path.sep)
  return path.join(homeDir, ".local", "agency", "plugins")
}

/** True when this session was launched through Agency: it sets `AGENCY_ENGINE` and `AGENCY_SESSION_ID`, and runs plugins from a session copy under `plugins/sessions/agency-plugin-*`. */
export function isAgencySession({ env, pluginRoot }) {
  if (text(env.AGENCY_ENGINE) || text(env.AGENCY_SESSION_ID)) return true
  return /[\\/]plugins[\\/]sessions[\\/]agency-plugin-[^\\/]+[\\/]/u.test(`${path.resolve(pluginRoot)}${path.sep}`)
}

// This session's engine (`AGENCY_ENGINE`, else the agent host) and Agency's cache folder for it; null for an engine Agency does not run Desk on.
export function agencyCache({ env, agentHost, pluginRoot, homeDir }) {
  const engine = text(env.AGENCY_ENGINE) ? env.AGENCY_ENGINE.trim() : agentHost
  if (engine !== "copilot" && engine !== "claude") return null
  return { engine, cacheDir: path.join(agencyPluginsDir({ pluginRoot, homeDir }), "cache") }
}

/**
 * The version of Desk's release-channel copy in Agency's cache, or null. Agency refreshes that copy for each session, so
 * Desk learns the current release from disk and needs no network call for it.
 */
export function cachedReleaseVersion({ env, agentHost, pluginRoot, homeDir, readFile = (file) => readFileSync(file, "utf8") }) {
  try {
    const cache = agencyCache({ env, agentHost, pluginRoot, homeDir })
    if (cache === null) return null
    const entries = JSON.parse(readFile(path.join(cache.cacheDir, "cache_index.json"))).entries ?? {}
    const entry = entries[`${cache.engine}:github:ourostack/desk:plugins/desk@release`]
    if (!text(entry?.dir_name)) return null
    const version = JSON.parse(readFile(path.join(cache.cacheDir, "entries", entry.dir_name, "plugin.json"))).version
    return typeof version === "string" && version.trim() !== "" ? version.trim() : null
  } catch {
    return null
  }
}

/**
 * The Agency cache spec this Desk was loaded from, from Agency's own cache index: the `ourostack/desk` plugin on `@release`
 * (or `@main`, for an install from before the release channel) for this session's engine (`AGENCY_ENGINE`, else the agent
 * host: Claude under Agency has its own `claude:` entries), whose cached copy has the running version. Anything else is null.
 */
export function deriveAgencySpec({ env, agentHost, pluginRoot, running, homeDir, readFile = (file) => readFileSync(file, "utf8") }) {
  try {
    if (!text(running)) return null
    const cache = agencyCache({ env, agentHost, pluginRoot, homeDir })
    if (cache === null) return null
    const { engine, cacheDir } = cache
    const entries = JSON.parse(readFile(path.join(cacheDir, "cache_index.json"))).entries ?? {}
    for (const channel of DESK_CHANNELS) {
      const spec = `${engine}:github:ourostack/desk:plugins/desk@${channel}`
      const entry = entries[spec]
      if (!text(entry?.dir_name)) continue
      if (JSON.parse(readFile(path.join(cacheDir, "entries", entry.dir_name, "plugin.json"))).version === running) return spec
    }
    return null
  } catch {
    return null
  }
}

/** The marketplace a Claude Code install came from: `<config>/plugins/cache/<marketplace>/<plugin>/<version>`. */
export function claudeMarketplace({ pluginRoot, name = "desk" }) {
  const parts = path.resolve(pluginRoot).split(path.sep)
  const at = parts.lastIndexOf("cache")
  if (at < 1 || parts[at - 1] !== "plugins" || parts[at + 2] !== name || parts.length !== at + 4) return null
  return /^[A-Za-z0-9._@:/+-]+$/u.test(parts[at + 1]) ? parts[at + 1] : null
}

// The listing's address for this repository: the shorthand, which Claude Code
// clones over SSH, or the HTTPS address, which needs no key.
const DESK_URLS = ["ourostack/desk", "https://github.com/ourostack/desk.git"]

// An old relative listing and the release listing share a cache path. The
// refreshed catalog determines what `claude plugin update` would fetch.
function followsClaudeRelease(pluginRoot, readFile = (file) => readFileSync(file, "utf8")) {
  if (claudeMarketplace({ pluginRoot }) !== "ourostack") return false
  try {
    const catalog = path.resolve(pluginRoot, "../../../../marketplaces/ourostack/.claude-plugin/marketplace.json")
    const { source } = JSON.parse(readFile(catalog)).plugins.find((entry) => entry.name === "desk")
    return source.source === "git-subdir" && DESK_URLS.includes(source.url) && source.path === "plugins/desk" && source.ref === "release" && !source.sha
  } catch {
    return false
  }
}

/** Agency owns its own refresh. When its cache spec is unavailable, retain the release default. */
export function resolveDeskChannel({ env, agentHost, pluginRoot, running, homeDir, readFile }) {
  if (!isAgencySession({ env, pluginRoot })) {
    const release = agentHost === "claude" && followsClaudeRelease(pluginRoot, readFile)
    return { channel: release ? "release" : "main", spec: null, agency: false }
  }
  const spec = deriveAgencySpec({ env, agentHost, pluginRoot, running, homeDir, readFile })
  return { channel: spec === null ? "release" : spec.slice(spec.lastIndexOf("@") + 1), spec, agency: true }
}

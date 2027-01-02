// Resolve the desk root path from --root flag, host/session defaults, an
// activation config, DESK env var, or the personal home-folder fallbacks.
//
// Resolution order:
//   1. Explicit --root argument
//   2. Host/session root
//   3. The project folder the host opened (Claude Code's CLAUDE_PROJECT_DIR,
//      Copilot's session record), only when it is itself a desk workspace: the
//      person opened that desk, so it wins over the saved binding on every
//      host. A folder inside a Crew workspace clone, including a member's own
//      `desks/<alias>/`, binds the clone (see 3a).
//      Any other folder falls through silently.
//   3a. The launch folder, when no host project folder is known, when it is a
//      Crew workspace clone (`isCrewWorkspaceFolder`) or a folder inside one,
//      up to its Git top level: a person who starts a session inside a team
//      workspace means that workspace, and a `DESK` or a saved binding set once
//      for the personal desk must not send its writes elsewhere. Reported as
//      `host-project`, like step 3.
//   4. Activation config desk.root (the saved binding)
//   5. $DESK env var
//   5a. The launch folder, when no host project folder is known, only when it
//       is itself a personal desk (weaker than an established association)
//   5b. The desk whose kind (personal or work) matches the owner of the Git repository the session
//       was opened in (util/desk-owner.js), when exactly one desk matches
//   6. A loaded work overlay's home-folder desk: $HOME/ms-desk/, only while the
//      ms-desk overlay is loaded in the same Agency session as this Desk
//   7. $HOME/desk/
//   8. $HOME/worker-workspace/ (legacy operators may still have this)
//   Steps 6-8 are guesses: each binds only a folder with the desk layout
//   (isDeskWorkspace).
//   9. Fail — listing every path tried, so the operator can diagnose
//
// We don't auto-create the dir here; consumers expect to point at an
// existing desk workspace. An explicit binding (--root, the host/session root,
// the activation config's desk.root or $DESK) never falls back: when its folder is
// missing, not a folder or unreadable, resolution fails with
// DESK_ROOT_UNAVAILABLE naming the configured path, and Desk degrades to
// root_unavailable until the folder exists. Malformed activation config also
// fails closed. Plain Desk never binds a work overlay's desk on its own: the
// home-folder fallbacks are personal locations, and $HOME/ms-desk belongs to
// the ms-desk overlay.

import * as path from "node:path"
import * as os from "node:os"
import { accessSync, closeSync, constants as fsConstants, existsSync, lstatSync, openSync, readFileSync, realpathSync, statSync, promises as fs } from "node:fs"
import { fileURLToPath } from "node:url"
import { agencySessionPluginParents } from "./agency-session.cjs"
import { isCrewWorkspace, readCrewRoster } from "../desk/crew-roster.js"
import { CANNOT_BE_OPENED, folderProblem } from "./folder-problem.js"
import { deskForRepoOwner, repoOwnerOf } from "./desk-owner.js"

// Raised only when no source names a desk at all, as opposed to an explicit
// root that is wrong. Hosts may treat it as "no desk yet" and start setup.
export const DESK_ROOT_NOT_FOUND = "DESK_ROOT_NOT_FOUND"
// An explicit binding (--root, the host/session root, the activation config's
// desk.root or $DESK) whose folder is missing, not a folder or unreadable.
export const DESK_ROOT_UNAVAILABLE = "DESK_ROOT_UNAVAILABLE"
// An activation config that cannot be read, is not JSON, or has the wrong schema.
const ACTIVATION_CONFIG_INVALID = "ACTIVATION_CONFIG_INVALID"
// The source of a personal home-folder fallback ($HOME/desk, $HOME/worker-workspace).
export const HOME_FALLBACK = "home_fallback"
// The source of a loaded work overlay's home-folder desk ($HOME/ms-desk).
export const OVERLAY_HOME_FALLBACK = "overlay_home_fallback"
// The source of the desk matching the owner of the repository the session was opened in.
export const REPO_OWNER_DESK = "repo_owner_desk"

/**
 * A path under the desk, spelled with `/` on every platform. A desk is a Git repository, its docs are named with `/` in
 * the index, in the vector packs and snapshots the plugin ships, in tool results and in the card text agents read, so a
 * Windows `path.relative` result is converted before it is stored, compared or shown. `separator` is a test seam.
 */
export function toDeskPath(value, separator = path.sep) {
  return separator === "/" ? value : value.split(separator).join("/")
}

/** `absPath` relative to `root`, spelled with `/` (see `toDeskPath`). */
export function deskRelativePath(root, absPath) {
  return toDeskPath(path.relative(root, absPath))
}

export function resolveDeskRoot(explicit, options = {}) {
  return resolveDeskRootWithSource({
    ...options,
    explicitRoot: explicit,
  }).root
}

// Agency copies every plugin a session selects into one per-session container
// named agency-plugin-<id>.p<pid>, either directly or under numbered root-N
// source folders. Plugins within that container are loaded in the same session.
// This relies on those folders being real copies: the module path below is the
// real path Node loaded, so a desk folder symlinked to a cache copy would
// not be recognized, and the overlay's home desk would not be consulted.
// "Loaded" means present in this Agency session's composition, not that the
// session's selected agent belongs to the overlay.
// Work overlays whose home-folder desk Desk may bind when nothing else binds a
// desk, and only while that overlay is loaded in Desk's session container.
const OVERLAY_HOME_DESKS = Object.freeze([
  Object.freeze({ overlay: "ms-desk", folder: "ms-desk" }),
])

// The Desk plugin root this module ships in (plugins/desk/mcp/src/util → plugins/desk).
const MODULE_PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..")

export function resolveDeskRootWithSource(options = {}) {
  const selected = selectDesk(options)
  const root = canonicalPath(selected.root)
  // A client can name the linked root explicitly while running from outside the checkout.
  const project = isLinkedCheckout(root) ? root : options.hostProjectRoot ?? options.projectRootHint
  if (!hasText(project)) return selected
  const folder = resolveRootPath(project, { cwd: options.cwd ?? process.cwd(), homeDir: options.homeDir })
  const checkout = gitCheckoutOf(canonicalPath(folder))
  if (!checkout?.gitDir) return selected
  const primary = path.dirname(checkout.commonDir)
  if (root !== checkout.top && (root !== primary || ["explicit-root", "host-session-root"].includes(selected.source))) return selected
  // A copied .git file also names the real common directory. Only Git's registration in that directory can vouch for this checkout.
  const crew = isCrewWorkspace(primary) || isCrewWorkspace(checkout.top)
  const roster = crew ? readCrewRoster(primary) : null
  if (!registeredWorktree(checkout) || (crew && (!isCrewWorkspaceFolder(checkout.top) || !isCrewWorkspaceFolder(primary) ||
      !roster?.some(row => row.alias && row.identity) || JSON.stringify(roster) !== JSON.stringify(readCrewRoster(checkout.top))))) {
    throw Object.assign(new Error("Reopen the registered desk with its roster available: Desk cannot verify this linked checkout."), { code: "desk_worktree_unavailable", path: checkout.top, source: selected.source })
  }
  return { ...selected, root: checkout.top, worktree: { primary, gitDir: checkout.gitDir } }
}

function selectDesk({
  activationConfigPath,
  cwd = process.cwd(),
  deskPluginRoot = MODULE_PLUGIN_ROOT,
  env = process.env,
  explicitRoot,
  homeDir = os.homedir(),
  hostProjectRoot,
  hostSessionRoot,
  projectRootHint,
  readActivationConfig = readFileSync,
}) {
  const tried = []

  // 1. Explicit --root argument — if passed, this is authoritative.
  if (hasText(explicitRoot)) {
    const resolved = resolveRootPath(explicitRoot, { cwd, homeDir })
    tried.push({ source: "explicit-root", path: resolved })
    const problem = explicitRootProblem(resolved)
    if (problem === null) return { root: resolved, source: "explicit-root", tried }
    throw codedError(
      `desk-mcp: Pass --root <path> pointing at an existing desk workspace: --root path ${problem}: ${resolved}. ` +
        `Desk does not fall back to another desk.`,
      DESK_ROOT_UNAVAILABLE,
      { path: resolved, source: "explicit-root", problem, tried },
    )
  }

  if (hasText(hostSessionRoot)) {
    const resolved = resolveRootPath(hostSessionRoot, { cwd, homeDir })
    tried.push({ source: "host-session-root", path: resolved })
    const problem = explicitRootProblem(resolved)
    if (problem === null) return { root: resolved, source: "host-session-root", tried }
    throw codedError(
      `desk-mcp: Start the session from an existing desk workspace: host/session root path ${problem}: ${resolved}. Desk does not fall back to another desk.`,
      DESK_ROOT_UNAVAILABLE,
      { path: resolved, source: "host-session-root", problem, tried },
    )
  }

  // The project folder the host opened, when it is itself a desk, wins over the
  // saved binding and $DESK on every host: the person opened that desk. Host
  // adapters supply it (Claude Code's CLAUDE_PROJECT_DIR, Copilot's session
  // record); the shared resolver owns this precedence. Any other folder falls
  // through silently.
  if (hasText(hostProjectRoot)) {
    const resolved = resolveRootPath(hostProjectRoot, { cwd, homeDir })
    tried.push({ source: "host-project", path: resolved })
    // The enclosing Crew clone first: a member's own `desks/<alias>/` has `_meta/` and, once a track is archived,
    // `_archive/`, so it looks like a desk of its own, but a session there belongs to the clone and its member check.
    const clone = crewWorkspaceAbove(resolved)
    if (clone !== null) {
      if (clone !== resolved) tried.push({ source: "host-project", path: clone })
      return { root: clone, source: "host-project", tried }
    }
    if (isDeskWorkspace(resolved)) return { root: resolved, source: "host-project", tried }
  }

  // A launch folder in a Crew workspace clone ranks with the host's project
  // folder (step 3a): the boot script and shell-run scripts on Copilot know only
  // their working folder, and they must bind the same team workspace the
  // server binds from Copilot's session record, whatever $DESK says.
  if (!hasText(hostProjectRoot) && hasText(projectRootHint)) {
    const clone = crewWorkspaceAbove(resolveRootPath(projectRootHint, { cwd, homeDir }))
    if (clone !== null) {
      tried.push({ source: "host-project", path: clone })
      return { root: clone, source: "host-project", tried }
    }
  }

  // The saved binding is explicit too: a folder that is gone never falls
  // through to $DESK or a home folder, which may be a different desk.
  const activationConfig = loadActivationConfig({ configPath: activationConfigPath, cwd, homeDir, read: readActivationConfig })
  if (activationConfig !== null) {
    const resolved = resolveRootPath(activationConfig.desk.root, { cwd, homeDir })
    const configPath = resolveRootPath(activationConfigPath, { cwd, homeDir })
    tried.push({ source: "activation-config", path: resolved })
    const problem = explicitRootProblem(resolved)
    if (problem === null) return { root: resolved, source: "activation-config", tried }
    throw codedError(
      `desk-mcp: Fix the saved desk binding to name an existing desk: the saved desk binding ${configPath} names ${resolved}, which ${problem}. ` +
        `Desk does not fall back to another desk.`,
      DESK_ROOT_UNAVAILABLE,
      { path: resolved, source: "activation-config", problem, activation_config: configPath, tried },
    )
  }

  // $DESK is explicit too: the operator set it on purpose, so a folder that is
  // gone never falls through to a home-folder desk.
  if (hasText(env.DESK)) {
    const resolved = resolveRootPath(env.DESK, { cwd, homeDir })
    tried.push({ source: "env:DESK", path: resolved })
    const problem = explicitRootProblem(resolved)
    if (problem === null) return { root: resolved, source: "env:DESK", tried }
    throw codedError(
      `desk-mcp: Set $DESK to an existing desk workspace: $DESK names ${resolved}, which ${problem}. Desk does not fall back to another desk.`,
      DESK_ROOT_UNAVAILABLE,
      { path: resolved, source: "env:DESK", problem, tried },
    )
  }

  // A bare launch folder, with no project folder from the host, is weaker
  // evidence: it can replace only the home-folder guesses. It reports the same
  // source as the host's project folder; `hint` lets the server's
  // root-replacement guard rank it below the saved binding and $DESK.
  if (hasText(projectRootHint)) {
    const resolved = resolveRootPath(projectRootHint, { cwd, homeDir })
    tried.push({ source: "host-project", path: resolved })
    if (isDeskWorkspace(resolved)) return { root: resolved, source: "host-project", hint: true, tried }
  }

  // The desk that matches the owner of the repository the session was opened in, before any home-folder guess: a session in a
  // personal repository means the personal desk even when a work overlay is loaded, and the reverse.
  const sessionFolder = hasText(hostProjectRoot) ? hostProjectRoot : hasText(projectRootHint) ? projectRootHint : null
  let unopenable = null
  if (sessionFolder !== null) {
    const folder = resolveRootPath(sessionFolder, { cwd, homeDir })
    unopenable = unopenableProject(folder)
    // Archiving the task that held the launch folder removes that folder. Its worktree still owns the session.
    // Git walks past a `.git` it can't open and answers for an outer repository, so it isn't asked then.
    const desk = unopenable === null ? deskForRepoOwner(repoOwnerOf(gitCheckoutOf(canonicalPath(folder))?.top ?? folder), { homeDir }) : null
    if (desk !== null) {
      tried.push({ source: REPO_OWNER_DESK, path: desk.root })
      return { root: desk.root, source: REPO_OWNER_DESK, tried }
    }
  }

  // Home-folder fallbacks. A session that loads a work overlay tries only that
  // overlay's own desk; plain Desk tries only the personal locations. Neither
  // crosses into the other's desk. These are guesses, so a candidate binds only
  // when it has the desk layout: otherwise Desk stays in setup mode.
  const overlayDesks = loadedOverlayHomeDesks({ deskPluginRoot, homeDir })
  const fallbacks = overlayDesks.length > 0 ? overlayDesks : [
    { source: HOME_FALLBACK, path: path.join(homeDir, "desk") },
    { source: HOME_FALLBACK, path: path.join(homeDir, "worker-workspace") },
  ]
  for (const candidate of fallbacks) {
    tried.push(candidate)
    if (isDeskWorkspace(candidate.path)) {
      return { root: candidate.path, source: candidate.source, tried }
    }
  }

  // The project might have named a desk, so this is not a first run.
  if (unopenable !== null) {
    const blocked = `${unopenable.what} ${unopenable.path}`
    throw Object.assign(new Error(`Allow access to the ${blocked}, or pass --root <path> to name a desk: Desk cannot open it, so it cannot tell which desk the project belongs to.`), {
      code: "project_unopenable",
      blocked,
      tried,
    })
  }

  // Fail with diagnostic listing every path tried. $DESK never reaches here: a
  // set $DESK either binds or fails as DESK_ROOT_UNAVAILABLE.
  const error = Object.assign(new Error(
    `desk-mcp: Pass --root <path> pointing at an existing desk workspace, or set $DESK: no desk workspace found. Tried (in order):\n` +
      tried.map((entry) => `  - ${entry.path}`).join("\n") +
      `\nPass --root <path> pointing at an existing desk workspace, or set $DESK.`), { code: "paths_desk_mcp_pass_root_path" })
  error.code = DESK_ROOT_NOT_FOUND
  error.tried = tried
  throw error
}

// The home-folder desks of work overlays loaded in the same Agency session as
// this Desk: the overlay declares its name and sits beside Desk, or inside a
// numbered source root in the same session container. Anywhere else (a plain
// install, Claude Code, a checkout) there are none.
export function loadedOverlayHomeDesks({ deskPluginRoot = MODULE_PLUGIN_ROOT, homeDir = os.homedir() } = {}) {
  if (!hasText(deskPluginRoot)) return []
  const pluginParents = agencySessionPluginParents(deskPluginRoot)
  if (pluginParents === null) return []
  return OVERLAY_HOME_DESKS
    .filter(({ overlay }) => pluginParents.some((parent) => pluginDeclares(path.join(parent, overlay), overlay)))
    .map(({ overlay, folder }) => ({ source: OVERLAY_HOME_FALLBACK, overlay, path: path.join(homeDir, folder) }))
}

function pluginDeclares(pluginRoot, name) {
  try {
    return JSON.parse(readFileSync(path.join(pluginRoot, "plugin.json"), "utf8"))?.name === name
  } catch {
    return false
  }
}

// Why an explicit binding's folder cannot be used, or null when it can.
function explicitRootProblem(resolved) {
  let stat
  try {
    stat = statSync(resolved, { throwIfNoEntry: false })
    if (!stat) {
      // A file or dangling link in the way can look like a missing destination.
      let parent = path.parse(resolved).root
      for (const part of resolved.slice(parent.length).split(path.sep)) {
        parent = path.join(parent, part)
        if (!lstatSync(parent, { throwIfNoEntry: false })) break
        if (!statSync(parent).isDirectory()) return "runs through a file"
      }
      return "does not exist"
    }
  } catch {
    return "cannot be read"
  }
  if (!stat.isDirectory()) return "is not a folder"
  try {
    accessSync(resolved, fsConstants.R_OK | fsConstants.X_OK)
  } catch {
    return "cannot be read"
  }
  return null
}

function isChildDir(dir, child) {
  try {
    return statSync(path.join(dir, child)).isDirectory()
  } catch {
    return false
  }
}

// A desk workspace has `_meta/` plus either `_archive/` (a solo desk) or
// `desks/` (a crew workspace). `_meta/` alone is too common to trust.
export function isDeskWorkspace(dir) {
  if (!hasText(dir)) return false
  return isChildDir(dir, "_meta") && (isChildDir(dir, "_archive") || isChildDir(dir, "desks"))
}

// A Crew workspace clone: `_meta/` plus `desks/`, one folder per person, and marked as a real Crew workspace
// (`_meta/crew.json` or a roster with a named row), so a personal desk with a track named `desks` is not one.
export function isCrewWorkspaceFolder(dir) {
  if (!hasText(dir)) return false
  return isChildDir(dir, "_meta") && isChildDir(dir, "desks") && isCrewWorkspace(dir)
}

// The Crew workspace clone `dir` is in: `dir` itself or its nearest parent that is one, or null. The walk stops at
// the first folder holding `.git`, the Git top level, so a repository nested inside a clone is its own project.
export function crewWorkspaceAbove(dir) {
  if (!hasText(dir)) return null
  for (let current = path.resolve(dir); ; current = path.dirname(current)) {
    if (isCrewWorkspaceFolder(current)) return current
    if (existsSync(path.join(current, ".git")) || path.dirname(current) === current) return null
  }
}

export function canonicalPath(dir) {
  try {
    return realpathSync.native(dir)
  } catch {
    return path.resolve(dir)
  }
}

function readTextIfFile(file) {
  try {
    return readFileSync(file, "utf8")
  } catch {
    return ""
  }
}

// The nearest `.git` at or above `dir`, or null. `stats` is null when it can't be looked at: it may belong to a checkout of its own, so an outer repository's owner would be a guess.
function nearestGit(dir) {
  for (let top = dir; ; top = path.dirname(top)) {
    const dot = path.join(top, ".git")
    let stats
    try { stats = statSync(dot, { throwIfNoEntry: false }) } catch { return { top, dot, stats: null } }
    if (stats !== undefined) return { top, dot, stats }
    if (path.dirname(top) === top) return null
  }
}

// The Git folder a `.git` file names, or null.
function gitDirNamedIn(text, top) {
  const pointer = /^gitdir:\s*(.+?)\s*$/mu.exec(text)
  return pointer === null ? null : canonicalPath(path.resolve(top, pointer[1]))
}

function sharedGitDir(gitDir) {
  const common = readTextIfFile(path.join(gitDir, "commondir")).trim()
  return common ? canonicalPath(path.resolve(gitDir, common)) : null
}

function gitCheckoutOf(dir) {
  const found = nearestGit(dir)
  if (!found?.stats) return null
  const { top, dot, stats } = found
  if (stats.isDirectory()) return { top, commonDir: canonicalPath(dot) }
  const gitDir = gitDirNamedIn(readTextIfFile(dot), top)
  if (gitDir === null) return null
  const common = sharedGitDir(gitDir)
  // A gitfile pointing straight at the primary .git shares its index. Make it fail the registration check.
  const linked = common || path.basename(gitDir) === ".git"
  return { top, commonDir: common ?? gitDir, ...(linked ? { gitDir } : {}) }
}

/**
 * What keeps Desk from checking the repository owner: `{ what, path }` for a project folder, `.git` or Git file that
 * is there but can't be opened, or null. Linked worktrees have their own HEAD but share the repository's config.
 */
export function unopenableProject(folder) {
  if (folderProblem(folder) === CANNOT_BE_OPENED) return { what: "project folder", path: folder }
  const found = nearestGit(canonicalPath(folder))
  if (found === null) return null
  const blocked = (file) => ({ what: "project's .git", path: file })
  let gitDir = found.dot
  if (found.stats?.isFile()) {
    let text
    try { text = readFileSync(found.dot, "utf8") } catch { return blocked(found.dot) }
    gitDir = gitDirNamedIn(text, found.top)
  }
  if (gitDir === null) return null
  const problem = folderProblem(gitDir)
  if (problem !== null) return problem === CANNOT_BE_OPENED ? blocked(gitDir) : null
  const common = found.stats?.isFile() ? sharedGitDir(gitDir) : null
  for (const file of [path.join(gitDir, "HEAD"), path.join(common ?? gitDir, "config")]) {
    // accessSync misses Windows deny rules. Open for reading without loading the project's config.
    try {
      closeSync(openSync(file, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK))
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") return blocked(file)
    }
  }
  return null
}

function registeredWorktree({ top, gitDir, commonDir }) {
  const back = readTextIfFile(path.join(gitDir, "gitdir")).trim()
  return path.basename(commonDir) === ".git" && path.dirname(gitDir) === path.join(commonDir, "worktrees") &&
    path.resolve(gitDir, back) === path.join(top, ".git")
}

export function isLinkedCheckout(root) {
  return Boolean(root && gitCheckoutOf(canonicalPath(root))?.gitDir)
}

function deskWorkspaceAbove(dir) {
  for (let current = dir; ; current = path.dirname(current)) {
    if (isDeskWorkspace(current)) return current
    if (existsSync(path.join(current, ".git")) || path.dirname(current) === current) return null
  }
}

/**
 * Reports when the launch folder (`cwd`) sits inside a different desk checkout or Git worktree than the bound desk
 * root (`boundRoot`), so a server or boot started with `cwd=<worktree>` and no host project folder never writes through
 * another checkout silently (#2682). Returns `null` when `cwd` is inside `boundRoot` or in an ordinary non-desk folder.
 */
export function detectCwdBindingMismatch({ cwd, boundRoot, boundSource = "unknown" } = {}) {
  if (!hasText(cwd) || !hasText(boundRoot)) return null
  const realRoot = canonicalPath(boundRoot)
  const realCwd = canonicalPath(cwd)
  if (isPathContained(realRoot, realCwd)) return null
  const cwdGit = gitCheckoutOf(realCwd)
  const rootGit = gitCheckoutOf(realRoot)
  if (cwdGit !== null && rootGit !== null && cwdGit.top === rootGit.top) return null
  const sameRepoWorktree = cwdGit !== null && rootGit !== null && cwdGit.commonDir === rootGit.commonDir
  const cwdDesk = deskWorkspaceAbove(realCwd)
  if (!sameRepoWorktree && cwdDesk === null) return null
  const cwdCheckout = cwdDesk ?? cwdGit.top
  const kind = sameRepoWorktree ? "worktree" : "other_desk"
  const what = sameRepoWorktree ? "a different Git worktree of this desk" : "a different desk checkout"
  return {
    kind,
    cwd: realCwd,
    cwd_desk: cwdCheckout,
    bound_root: realRoot,
    bound_source: boundSource,
    warning: `Launch cwd (${cwdCheckout}) is ${what} while Desk is bound to ${realRoot} (via ${boundSource}); reads and writes target ${realRoot}. Pass --root ${cwdCheckout} or set CLAUDE_PROJECT_DIR=${cwdCheckout} to target ${cwdCheckout}.`,
  }
}

// Where Claude Code keeps this plugin's desk binding. CLAUDE_PLUGIN_DATA
// survives plugin updates, so a binding written once stays bound.
export function claudeBindingPath(env = process.env) {
  return hasText(env?.CLAUDE_PLUGIN_DATA)
    ? path.join(env.CLAUDE_PLUGIN_DATA, "desk.activation.json")
    : null
}

// The activation config a host session uses: an explicit path, then
// $DESK_ACTIVATION_CONFIG, then Claude's host-owned binding.
export function resolveActivationConfigPath({ explicit, env = process.env } = {}) {
  if (hasText(explicit)) return explicit
  if (hasText(env.DESK_ACTIVATION_CONFIG)) return env.DESK_ACTIVATION_CONFIG
  const claudeBinding = claudeBindingPath(env)
  if (claudeBinding !== null && existsSync(claudeBinding)) return claudeBinding
  return null
}

export function loadActivationConfig({ configPath, cwd = process.cwd(), homeDir = os.homedir(), read = readFileSync } = {}) {
  if (!hasText(configPath)) return null
  const resolvedPath = resolveRootPath(configPath, { cwd, homeDir })
  let raw
  try {
    raw = read(resolvedPath, "utf8")
  } catch {
    throw codedError(`desk-mcp: Check that the activation config can be read: activation config ${resolvedPath} could not be read`, ACTIVATION_CONFIG_INVALID, { path: resolvedPath })
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw codedError(`desk-mcp: Fix the activation config's JSON: activation config ${resolvedPath} must be valid JSON`, ACTIVATION_CONFIG_INVALID, { path: resolvedPath })
  }
  if (parsed?.schema_version !== 1) {
    throw codedError("desk-mcp: Set the activation config's schema_version to 1: activation config schema_version must be 1", ACTIVATION_CONFIG_INVALID, { path: resolvedPath })
  }
  if (!hasText(parsed?.desk?.root)) {
    throw codedError("desk-mcp: Set the activation config's desk.root to a non-empty string: activation config desk.root must be a non-empty string", ACTIVATION_CONFIG_INVALID, { path: resolvedPath })
  }
  return parsed
}

export function expandHome(p, homeDir = os.homedir()) {
  if (p.startsWith("~/")) return path.join(homeDir, p.slice(2))
  if (p === "~") return homeDir
  return p
}

/**
 * A card's `local_path` as an absolute directory: `~` expanded against `homeDir`, and a relative path resolved against
 * the desk root (a card is part of the desk, and the process's working directory differs from call to call). With no
 * desk root known, the working directory is the base.
 */
export function resolveLocalPath(localPath, { homeDir = os.homedir(), deskRoot = process.cwd() } = {}) {
  return path.resolve(deskRoot, expandHome(localPath, homeDir))
}

/**
 * `<state home>` for the protected stores: `XDG_STATE_HOME` (with `~`
 * expanded against `HOME`) when set and not blank, else `HOME/.local/state`.
 * The private stores and the doctor's count of the retired ledger's folders
 * share this one lookup, so they always agree on where the state lives.
 */
export function resolveStateHome(env) {
  const home = env.HOME ?? os.homedir()
  const configured = env.XDG_STATE_HOME
  if (typeof configured === "string" && configured.trim() !== "") {
    return path.resolve(expandHome(configured, home))
  }
  return path.join(home, ".local", "state")
}

function hasText(value) {
  return typeof value === "string" && value.trim().length > 0
}

function codedError(message, code, detail) {
  return Object.assign(new Error(message), { code, ...detail })
}

function resolveRootPath(value, { cwd, homeDir }) {
  const expanded = expandHome(value, homeDir)
  return path.resolve(path.isAbsolute(expanded) ? expanded : path.join(cwd, expanded))
}

// ── Shared-workspace write-prefix ─────────────────────────────────────────────
//
// `--person <alias>` scopes a session's WRITES to `<deskRoot>/desks/<alias>/`
// while reads/search still span the whole repo. This single helper is the seam
// every write-path builder routes through, so the default-OFF path stays
// byte-identical to today.
//
//   personPrefix(deskRoot, person)
//     person null / undefined / "" / whitespace-only → deskRoot  (OFF)
//     valid alias                                     → join(deskRoot, "desks", alias)
//     alias with "..", "/" , "\", or absolute         → throws    (path-traversal reject)
//
// Validation rule: a valid alias is a single path segment with no traversal.
// We reject anything that, when treated as a path, would escape the `desks/`
// dir or split into multiple segments — i.e. it must contain no separators,
// no "..", and must not be "." or absolute.

export function personPrefix(deskRoot, person) {
  // OFF: null / undefined / empty / whitespace-only → no remap.
  if (person == null) return deskRoot
  if (typeof person !== "string") return deskRoot
  const alias = person.trim()
  if (alias === "") return deskRoot

  // Reject path-traversal and multi-segment aliases.
  if (
    alias === "." ||
    alias === ".." ||
    alias.includes("..") ||
    alias.includes("/") ||
    alias.includes("\\") ||
    path.isAbsolute(alias)
  ) {
    throw Object.assign(new Error(
      `desk-mcp: Pass --person as a single path segment: invalid --person alias ${JSON.stringify(person)} — ` +
        `an alias must be a single path segment with no ".." or path separators.`), { code: "paths_desk_mcp_pass_person_as" })
  }

  return path.join(deskRoot, "desks", alias)
}

// ── Confined write targets ───────────────────────────────────────────────────

// The message a caller can match on to tell a person folder that is not there yet from any other refusal (task_focus reads a missing one as a
// missing card). Callers compare against this constant, never a copy of its text.
export const EFFECTIVE_ROOT_MISSING = "desk-mcp: effective write root does not exist"

// A path as the caller names it: relative to the desk root, with forward slashes on every platform. Refusals print this and never an absolute
// path, because a caller on the hosted desk has no filesystem to act on one, and a relative path can go straight back to desk_save or a task
// tool. Returns null for a path that is not inside the desk, so no refusal ever prints where that path is.
function deskRelative(deskRoot, candidate) {
  const relative = path.relative(path.resolve(deskRoot), candidate)
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return null
  // The desk root itself has no relative spelling; a path inside the desk always has a name to print.
  return relative === "" ? "the desk root" : relative.split(path.sep).join("/")
}

// A filesystem error another refusal does not already cover (a link loop, a folder the process may not read), as a Desk refusal that names the
// path relative to the desk and keeps the error code readable. Node's own message carries the absolute path, so only its leading description is
// kept. An error with no code is not a filesystem error and is returned as it came.
function readRefusal(deskRoot, candidate, error) {
  if (typeof error?.code !== "string") return error
  const message = String(error.message)
  const reason = message.startsWith(`${error.code}: `) ? message.split(", ")[0] : error.code
  return Object.assign(new Error(`desk-mcp: Check that the file can be read: cannot read ${deskRelative(deskRoot, candidate)} (${reason})`), { code: "paths_desk_mcp_check_that_the" })
}

export async function resolveWriteTarget({
  deskRoot,
  person = null,
  segments,
  createPersonRoot = true,
}) {
  if (!Array.isArray(segments) || segments.length === 0) {
    throw Object.assign(new Error("desk-mcp: Pass at least one path segment for the write target: write target requires at least one path segment"), { code: "paths_desk_mcp_pass_at_least" })
  }
  for (const segment of segments) {
    validateWriteSegment(segment)
  }

  const effectiveRoot = path.resolve(personPrefix(deskRoot, person))
  const target = path.resolve(effectiveRoot, ...segments)
  // Segment validation makes this invariant redundant by construction; retain the lexical boundary as defense in depth if validation evolves.
  /* node:coverage ignore next 3 */
  if (!isPathContained(effectiveRoot, target)) {
    throw Object.assign(new Error(`desk-mcp: Keep the write target inside the effective write root: write target is outside effective write root: ${deskRelative(deskRoot, target) ?? segments.join("/")}`), { code: "paths_desk_mcp_keep_the_write" })
  }

  const realEffectiveRoot = await prepareEffectiveRoot({
    deskRoot,
    effectiveRoot,
    createPersonRoot,
  })
  await validateExistingTarget({
    deskRoot,
    effectiveRoot,
    realEffectiveRoot,
    segments,
  })
  return target
}

export function validateWriteSegment(segment) {
  if (
    typeof segment !== "string" ||
    segment.trim() === "" ||
    segment === "." ||
    segment === ".." ||
    segment.includes("..") ||
    segment.includes("/") ||
    segment.includes("\\")
  ) {
    throw Object.assign(new Error(
      `desk-mcp: Give non-empty single path segments with no .. or separators: invalid write path segment ${JSON.stringify(segment)} — ` +
        `segments must be non-empty single path components with no ".." or separators.`), { code: "paths_desk_mcp_give_non_empty" })
  }
}

async function prepareEffectiveRoot({ deskRoot, effectiveRoot, createPersonRoot }) {
  const lexicalDeskRoot = path.resolve(deskRoot)
  const realDeskRoot = await realDirectory(lexicalDeskRoot)
  if (effectiveRoot === lexicalDeskRoot) return realDeskRoot

  const relativeRoot = path.relative(lexicalDeskRoot, effectiveRoot)
  const rootSegments = relativeRoot.split(path.sep)
  let lexicalCursor = lexicalDeskRoot
  let realCursor = realDeskRoot

  for (const [index, segment] of rootSegments.entries()) {
    lexicalCursor = path.join(lexicalCursor, segment)
    realCursor = path.join(realCursor, segment)
    const stat = await lstatIfExists(deskRoot, lexicalCursor)
    if (stat === null) {
      if (createPersonRoot === false) {
        throw Object.assign(new Error(`${EFFECTIVE_ROOT_MISSING}: Create the missing effective write root first: ${deskRelative(deskRoot, lexicalCursor)}`), { code: "paths_create_the_missing_effective_write" })
      }
      // A missing person root is not created here: a call that fails afterwards (a task that does not exist, a name
      // the rules refuse) would leave an empty `desks/<alias>/` behind. The write itself creates it with its
      // parent folders; nothing below a missing folder exists, so there is nothing more to check.
      return path.join(realCursor, ...rootSegments.slice(index + 1))
    }
    const resolved = await realpathOrSymlinkError(deskRoot, lexicalCursor)
    if (resolved !== realCursor) {
      throw Object.assign(new Error(
        `desk-mcp: Keep the effective write root inside its canonical person path: effective write root resolves outside its canonical person path: ${deskRelative(deskRoot, lexicalCursor)}`), { code: "paths_desk_mcp_keep_the_effective" })
    }
    if (!stat.isDirectory()) {
      throw Object.assign(new Error(
        `desk-mcp: Remove that file, or choose another person path: effective write root component is not a directory: ${deskRelative(deskRoot, lexicalCursor)}`), { code: "paths_desk_mcp_remove_that_file" })
    }
  }

  return realpathOrSymlinkError(deskRoot, effectiveRoot)
}

async function validateExistingTarget({
  deskRoot,
  effectiveRoot,
  realEffectiveRoot,
  segments,
}) {
  let cursor = effectiveRoot
  for (const [index, segment] of segments.entries()) {
    cursor = path.join(cursor, segment)
    const stat = await lstatIfExists(deskRoot, cursor)
    if (stat === null) return

    const resolved = await realpathOrSymlinkError(deskRoot, cursor)
    if (!isPathContained(realEffectiveRoot, resolved)) {
      // Nothing in the segments can climb (validateWriteSegment refuses `..`), so a path that leaves is always leaving through a link. Say whether
      // it leaves the desk or only the person folder, and never where it leads.
      const where = isPathContained(await realpathOrSymlinkError(deskRoot, deskRoot), resolved) ? "effective write root" : "the desk"
      throw Object.assign(new Error(
        `desk-mcp: Remove the symbolic link that leaves the write root: ${deskRelative(deskRoot, cursor)} resolves outside ${where} (via a symbolic link)`), { code: "paths_desk_mcp_remove_the_symbolic" })
    }
    // Something on the way to the last segment must be a folder. Windows reports a path under a file as missing and
    // POSIX reports ENOTDIR, so the next lstat would differ by platform (and mkdir would fail with a raw error):
    // stop at the file here, with the same refusal everywhere. A link is judged by what it leads to.
    if (index < segments.length - 1 && !(stat.isSymbolicLink() ? await statOrRefusal(deskRoot, cursor, resolved) : stat).isDirectory()) {
      throw Object.assign(new Error(
        `desk-mcp: Move the file out of the way, or choose another path: write target runs under a file, not a folder: ${deskRelative(deskRoot, cursor)}`), { code: "paths_desk_mcp_move_the_file" })
    }
  }
}

// The desk root is named "the desk root" and never by its path: it is where the desk is, not a path the caller asked for.
async function realDirectory(candidate) {
  let stat
  try {
    stat = await fs.stat(candidate)
  } catch (error) {
    if (error?.code === "ENOENT") throw Object.assign(new Error("desk-mcp: Create the desk root, or choose an existing desk root: the desk root does not exist"), { code: "paths_desk_mcp_create_the_desk" })
    throw readRefusal(candidate, candidate, error)
  }
  if (!stat.isDirectory()) {
    throw Object.assign(new Error("desk-mcp: Point the desk root at a directory: the desk root is not a directory"), { code: "paths_desk_mcp_point_the_desk" })
  }
  return realpathOrSymlinkError(candidate, candidate)
}

async function statOrRefusal(deskRoot, candidate, target) {
  try {
    return await fs.stat(target)
  } catch (error) {
    throw readRefusal(deskRoot, candidate, error)
  }
}

async function realpathOrSymlinkError(deskRoot, candidate) {
  try {
    return await fs.realpath(candidate)
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw Object.assign(new Error(`desk-mcp: Remove the broken symbolic link, or point it at an existing path: broken symlink in write target: ${deskRelative(deskRoot, candidate)}`), { code: "paths_desk_mcp_remove_the_broken" })
    }
    throw readRefusal(deskRoot, candidate, error)
  }
}

export async function lstatIfExists(deskRoot, candidate) {
  try {
    return await fs.lstat(candidate)
  } catch (error) {
    if (error?.code === "ENOENT") return null
    throw readRefusal(deskRoot, candidate, error)
  }
}

export function isPathContained(root, candidate) {
  const relative = path.relative(root, candidate)
  // path.relative can only return an absolute path for cross-drive Windows inputs, which cannot be constructed by these macOS/Linux test fixtures.
  /* node:coverage ignore next */
  if (path.isAbsolute(relative)) return false
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${path.sep}`))
  )
}

// Resolve what admission needs from the launch arguments, the environment and the activation config: the desk root, the activation context, the runtime cache, the readiness policy and the state branch.
//
// Kept apart from index.js so the admission worker can run it off the thread that answers the host: importing index.js would start Desk.

import { statSync } from "node:fs"
import * as path from "node:path"
import { EXACT } from "../util/file-identity.js"
import { CANNOT_BE_OPENED, folderProblem } from "../util/folder-problem.js"
import { normalizeReadinessPolicy } from "../activation/readiness-policy.js"
import { readCopilotSession } from "./copilot-session.js"
import {
  DESK_ROOT_NOT_FOUND,
  HOME_FALLBACK,
  OVERLAY_HOME_FALLBACK,
  REPO_OWNER_DESK,
  detectCwdBindingMismatch,
  expandHome,
  isDeskWorkspace,
  loadActivationConfig,
  resolveActivationConfigPath,
  resolveDeskRootWithSource,
  unopenableProject,
} from "../util/paths.js"

// The project folder the host opened. Copilot's `sessionStart` hook records it for the session (see copilot-session.js), and that record is this session's own, so it comes first: a CLAUDE_PROJECT_DIR that Copilot inherited from the shell that launched it (for example from inside a Claude Code session) must not override it. Without a record, Claude Code passes the folder in the environment.
function hostProjectFolder(env) {
  return readCopilotSession({ env })?.folder ?? (hasText(env.CLAUDE_PROJECT_DIR) ? env.CLAUDE_PROJECT_DIR : undefined)
}

// The tool server's admission and the boot script both call this, so they cannot bind different desks. `readActivationConfig` lets the boot read the saved binding with its bounded reader.
export function resolveStartupDeskRoot({ args, env = process.env, homeDir, cwd, readActivationConfig } = {}) {
  return resolveProjectRoot({
    args, env, homeDir, cwd, readActivationConfig,
    hostProjectRoot: hostProjectFolder(env),
    activationConfigPath: resolveStartupActivationConfigPath({ args, env }),
  })
}

function resolveProjectRoot({ args, env, homeDir, cwd, readActivationConfig, hostProjectRoot, activationConfigPath }) {
  const resolved = resolveDeskRootWithSource({
    activationConfigPath,
    cwd,
    env,
    explicitRoot: args?.root,
    homeDir,
    hostProjectRoot,
    hostSessionRoot: args?.hostSessionRoot,
    projectRootHint: hostProjectRoot === undefined ? cwd : undefined,
    ...(readActivationConfig === undefined ? {} : { readActivationConfig }),
  })
  const cwdMismatch = detectCwdBindingMismatch({
    cwd: cwd ?? process.cwd(),
    boundRoot: resolved.root,
    boundSource: resolved.source,
  })
  const opened = hostProjectRoot === undefined ? cwd : hostProjectRoot
  const project = hasText(opened) ? path.resolve(cwd ?? process.cwd(), expandHome(opened, homeDir)) : null
  const mismatch = uncheckedProject(project, resolved) ?? cwdMismatch
  return mismatch === null ? resolved : { ...resolved, cwd_mismatch: mismatch }
}

// The host opened this desk, or the launch named it, so an unopenable project leaves nothing in doubt.
const CERTAIN_SOURCES = new Set(["explicit-root", "host-session-root", "host-project"])

// A project that can't be opened may be a desk of its own, or belong to another one. Desk goes on, and says what it could not check.
function uncheckedProject(project, { root, source }) {
  const unopenable = project === null || CERTAIN_SOURCES.has(source) ? null : unopenableProject(project)
  if (unopenable === null) return null
  return {
    kind: "project_unopenable",
    cwd: project,
    bound_root: root,
    bound_source: source,
    warning: `The ${unopenable.what} ${CANNOT_BE_OPENED} (${unopenable.path}), so Desk could not check which desk the project belongs to; reads and writes target ${root} (via ${source}). Allow access to it and call desk_status, or pass --root <path> to name another desk.`,
  }
}

// null for a folder that can't be opened, like one that is gone: neither can show it is still the folder the host opened.
function directoryId(folder) {
  if (folderProblem(folder) !== null) return null
  const stat = statSync(folder, EXACT)
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`
}

// The project's identity for a session bound through `source`, or null when Desk can't check which desk the project belongs to. A project that is itself the desk needs no `.git` to say so.
function projectIdentity(project, source) {
  return source !== "host-project" && unopenableProject(project) !== null ? null : directoryId(project)
}

// The proxy remembers only destination evidence. A new child must still read the current policy, verify the checkout and admit its own write authority.
export function resolveSessionDeskRoot({ args, env, homeDir, cwd = process.cwd(), launchBinding, readActivationConfig, retain }) {
  const host = hostProjectFolder(env)
  const project = path.resolve(cwd, expandHome(host ?? cwd, homeDir))
  const previous = launchBinding && JSON.parse(launchBinding)
  const config = resolveStartupActivationConfigPath({ args, env })
  const options = { args, env, homeDir, cwd, activationConfigPath: config, readActivationConfig }
  const priorId = previous?.project === project ? previous.projectId : null
  let replaced = priorId && priorId !== projectIdentity(project, previous.root.source)
  let resolved
  if (priorId && !replaced && previous.root.source === REPO_OWNER_DESK) {
    // Access can change while Git looks up the owner. Keep the original desk if the project is now
    // inaccessible; if access is back, confirm a missing owner once before trusting a weaker answer.
    try {
      resolved = resolveProjectRoot({ ...options, hostProjectRoot: host })
    } catch (error) {
      if (error.code !== "project_unopenable" && error.code !== DESK_ROOT_NOT_FOUND) throw error
    }
    replaced = priorId !== projectIdentity(project, previous.root.source)
    if (replaced || resolved?.source === HOME_FALLBACK || resolved?.source === OVERLAY_HOME_FALLBACK) resolved = undefined
  }
  if (previous && (replaced || retain)) {
    // A folder recreated under the old name is not the project the host opened. Leave it out of selection, even if it looks like a desk.
    const prior = previous.root
    const pinned = replaced && (prior.source === REPO_OWNER_DESK || prior.source === "host-project")
    const unavailable = () => Object.assign(new Error("Reopen the original desk and call desk_status. Desk cannot verify this session's original destination."), {
      code: "root_unavailable", path: prior.root, source: prior.source, activation_config: previous.config,
    })
    if (config !== previous.config || directoryId(prior.root) !== previous.rootId || (pinned && !isDeskWorkspace(prior.root))) throw unavailable()
    const root = resolved ?? resolveProjectRoot({ ...options, args: pinned ? { ...args, root: prior.root } : args, hostProjectRoot: replaced ? null : host })
    if (root.root !== prior.root || root.worktree?.gitDir !== prior.worktree?.gitDir) throw unavailable()
    return { root: { ...root, source: prior.source, hint: prior.hint }, launchBinding }
  }
  const root = resolved ?? resolveProjectRoot({ ...options, hostProjectRoot: host })
  const projectId = resolved ? priorId : projectIdentity(project, root.source)
  // Copilot starts the server in the plugin directory. Without the session's project record it has no code checkout.
  const admittedProject = projectId && (host || !env.COPILOT_AGENT_SESSION_ID) ? project : null
  return { root, project: admittedProject, launchBinding: JSON.stringify({
    project, projectId, config, rootId: directoryId(root.root),
    root: { root: root.root, source: root.source, hint: root.hint, worktree: root.worktree },
  }) }
}

// The server's own configuration first; then the saved binding Copilot's hook saw, because Copilot keeps its plugin data folder out of the server's environment.
export function resolveStartupActivationConfigPath({ args, env = process.env } = {}) {
  return resolveActivationConfigPath({ explicit: args?.activationConfig, env }) ?? readCopilotSession({ env })?.activationConfig ?? null
}

export function resolveStartupRuntimeCacheDir({
  args,
  cwd = process.cwd(),
  env = process.env,
  homeDir,
} = {}) {
  const activationConfig = resolveStartupActivationConfigPath({ args, env })
  if (!hasText(activationConfig)) {
    return null
  }
  const loadedActivationConfig = loadActivationConfig({
    configPath: activationConfig,
    cwd,
    homeDir,
  })
  if (!hasText(loadedActivationConfig.runtimeCacheDir)) {
    return null
  }
  const expanded = expandHome(loadedActivationConfig.runtimeCacheDir, homeDir)
  return path.resolve(path.isAbsolute(expanded) ? expanded : path.join(cwd, expanded))
}

export function resolveStartupActivationContext({
  args,
  cwd = process.cwd(),
  env = process.env,
  homeDir,
} = {}) {
  const activationConfig = resolveStartupActivationConfigPath({ args, env })
  if (!hasText(activationConfig)) {
    return null
  }
  const loadedActivationConfig = loadActivationConfig({
    configPath: activationConfig,
    cwd,
    homeDir,
  })
  if (loadedActivationConfig?.activation === null || typeof loadedActivationConfig?.activation !== "object") {
    return null
  }
  return {
    ...loadedActivationConfig.activation,
    source: "activation-config",
  }
}

export function resolveStartupSourceIdentity(activationStatus) {
  for (const value of [
    activationStatus?.source_identity,
    activationStatus?.resolved_commit,
    activationStatus?.commit,
    activationStatus?.source?.commit,
  ]) {
    if (hasText(value)) {
      return value
    }
  }
  return null
}

export function resolveStartupReadinessPolicy({
  args,
  cwd = process.cwd(),
  env = process.env,
  homeDir,
} = {}) {
  const activationConfig = resolveStartupActivationConfigPath({ args, env })
  if (!hasText(activationConfig)) {
    return normalizeReadinessPolicy()
  }
  const loadedActivationConfig = loadActivationConfig({
    configPath: activationConfig,
    cwd,
    homeDir,
  })
  return normalizeReadinessPolicy(
    loadedActivationConfig.desk_runtime
      ?? loadedActivationConfig.desk?.runtime
      ?? {},
  )
}

// The state branch a host asks Desk to hold the desk checkout on: `--state-branch <name>`, else `desk.state_branch` in the activation config, else none.
export function resolveStartupStateBranch({
  args,
  cwd = process.cwd(),
  env = process.env,
  homeDir,
} = {}) {
  if (hasText(args?.stateBranch)) return args.stateBranch
  const activationConfig = resolveStartupActivationConfigPath({ args, env })
  if (!hasText(activationConfig)) return null
  const stateBranch = loadActivationConfig({ configPath: activationConfig, cwd, homeDir }).desk.state_branch
  return hasText(stateBranch) ? stateBranch : null
}


function hasText(value) {
  return typeof value === "string" && value.trim().length > 0
}

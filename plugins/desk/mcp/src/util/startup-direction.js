// The `Desk startup:` line both startup hooks append after the using-desk
// foundation. It never states a single root the Desk server will not use.
//
// On Claude the server receives the project folder (CLAUDE_PROJECT_DIR), so
// the hook and the server resolve the same root and the line names it. On
// Copilot the server receives no session folder, so the `sessionStart` hook
// records it for the session (runtime/copilot-session.js) and the server reads
// that record: the hook resolves with the session folder as the project folder,
// exactly as the server will. Only an overlay launcher that starts Desk with
// `--root` can bind a different root, which the closing sentence of the line
// covers.

import { existsSync, readFileSync, realpathSync } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { fileURLToPath } from "node:url"

import {
  DESK_ROOT_NOT_FOUND,
  DESK_ROOT_UNAVAILABLE,
  HOME_FALLBACK,
  OVERLAY_HOME_FALLBACK,
  REPO_OWNER_DESK,
  crewWorkspaceAbove,
  isDeskWorkspace,
  resolveActivationConfigPath,
  resolveDeskRootWithSource,
} from "./paths.js"
import { readMachineDesks } from "../desk/machine-desks.js"
import { redactCredentialLikeText } from "./redact.js"

// The plugin's own folder, for the skills that name a script inside it (crew's join and start commands): this module lives at `<plugin>/mcp/src/util`, so the hooks (which load it from the plugin they run from) give the agent a path that works from any folder.
const PLUGIN_FOLDER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..")

// Desk runs the session boot itself (runtime/startup-boot.js), so the agent is told what it will receive, never a command to run.
// A child agent with a bounded brief (dispatched with a scoped outcome, authority and return contract) is not the root operator's
// session, even when it receives this same startup text: the boot's instructions are not its brief, and Desk's tools work without
// them (desk_status needs no boot, and desk-web's browser_command and browser_context never read the desk). One sentence, because
// a child that had to guess between "follow the boot" and "follow my brief" stopped and blocked its parent.
export const BOOT_STAND_DOWN = "The boot's instructions are for the operator's session: a child agent with a bounded brief, or a session the operator told not to boot, follows its brief and ignores them."

// The agent's whole instruction about the boot. Acceptance rounds showed an agent answering "say hi" from a status-like line
// without the desk's state, so the line says the boot's result is not here yet and that nothing about the desk is known until it is.
export const START = `Desk runs the session boot itself, so there is nothing for you to run: its result (headed \`Desk boot\`) is in your context or comes with your next message or your first Desk tool reply. Until it arrives, say nothing about the desk's state. Desk's plugin folder is ${PLUGIN_FOLDER}. ${BOOT_STAND_DOWN}`

/**
 * The root the first-prompt hook may boot, or null: the root resolved the way `copilotStartupDirection` resolves it (the session folder as the project folder, the saved binding) must be a usable desk.
 * A folder that is no desk, with no binding and no home fallback, is setup mode or a repository the operator happens to be in, so it gets no boot; an unusable or unreadable binding gets none either, because the boot could not bind a desk there.
 */
export function copilotBootRoot({ env, sessionFolder, homeDir }) {
  const bound = resolveStartupRoot({ activationConfigPath: resolveActivationConfigPath({ env }), env, homeDir, hostProjectRoot: sessionFolder })
  return bound.root && !bound.unavailable && !bound.error ? bound.root : null
}

/** The same for Claude, where the server takes CLAUDE_PROJECT_DIR as the project folder. */
export function claudeBootRoot({ env, homeDir }) {
  return copilotBootRoot({ env, sessionFolder: env.CLAUDE_PROJECT_DIR, homeDir })
}

export const DESK_SETUP_DIRECTION =
  "Desk startup: no desk is bound yet, so Desk is in setup mode and no boot ran. Run the onboarding path desk_status names now — desk:first-run-bootstrap by default, which looks for an existing local desk, then the operator's desk repository on GitHub, and otherwise offers to create one; an overlay that owns its workspace names its own, such as crew:join-crew. Do not offer to continue without Desk. The next session start boots the desk you set up. " + BOOT_STAND_DOWN

function sourceLabel(source) {
  if (source === "host-project") return "the project folder"
  if (source === "activation-config") return "the saved desk binding"
  if (source === "env:DESK") return "the DESK environment variable"
  if (source === HOME_FALLBACK) return "a home-folder fallback"
  if (source === REPO_OWNER_DESK) return "the desk matching the session's repository owner"
  if (source === OVERLAY_HOME_FALLBACK) return "the home-folder desk of a work overlay loaded in this session"
  return "the root passed to Desk"
}

// Resolve the root the Desk server would bind, keeping "no desk anywhere"
// (setup mode) apart from a configuration the hook could not read.
export function resolveStartupRoot(options) {
  try {
    const { root, source } = resolveDeskRootWithSource(options)
    return { root, source }
  } catch (error) {
    if (error.code === DESK_ROOT_NOT_FOUND) return { root: null }
    if (error.code === DESK_ROOT_UNAVAILABLE) return { root: null, unavailable: { path: error.path, source: error.source, message: error.message } }
    return { root: null, error: error.message }
  }
}

// `bound` is what the Desk server binds without an overlay.
// The line reaches every session's context and transcript, so a path segment
// that carries a secret's value is redacted; desk_status still reports the
// real root to the agent that needs it.
export function deskStartupDirection(bound) {
  return redactCredentialLikeText(composeStartupDirection(bound))
}

function composeStartupDirection(bound) {
  const root = bound?.root ?? null
  if (bound?.error) {
    return `Desk startup: Desk's root configuration could not be read (${bound.error}), so this hook cannot say which desk is bound. desk_status reports the actual state. ${START}`
  }
  if (bound?.unavailable) {
    const remedy = bound.unavailable.source === "env:DESK"
      ? "restore the desk there, or correct or unset DESK and reconnect the Desk MCP server"
      : "restore the desk there, or rebind with desk:first-run-bootstrap"
    return `Desk startup: Desk cannot use the desk it is bound to (${bound.unavailable.message}) desk_status reports root_unavailable with the fix (${remedy}), and Desk recovers in place once the folder exists. ${START}`
  }
  if (!root) return DESK_SETUP_DIRECTION
  return `Desk startup: $DESK is ${root} (${sourceLabel(bound.source)}). ${START} An overlay that launches Desk with its own root binds that root instead; desk_status reports the root Desk actually bound; use it if they differ.`
}

function realOrSelf(p) {
  try {
    return realpathSync(p)
  } catch {
    return path.resolve(p)
  }
}

function gitTopLevel(dir) {
  if (typeof dir !== "string" || dir.trim() === "") return null
  for (let current = path.resolve(dir); ; current = path.dirname(current)) {
    if (existsSync(path.join(current, ".git"))) return current
    const parent = path.dirname(current)
    if (parent === current) return null
  }
}

function isInsideDeskOrCrew(dir) {
  if (typeof dir !== "string" || dir.trim() === "") return false
  for (let current = path.resolve(dir); ; current = path.dirname(current)) {
    if (isDeskWorkspace(current) || crewWorkspaceAbove(current) !== null) return true
    if (existsSync(path.join(current, ".git"))) return false
    const parent = path.dirname(current)
    if (parent === current) return false
  }
}

function isHomeRepoNudgeMuted({ env, desks }) {
  if (String(env?.DESK_HOME_REPO_NUDGE ?? "").trim() === "0") return true
  if ([env?.DESK_FACTORY_HEADLESS, env?.DESK_READ_ONLY_CHILD].some((v) => String(v ?? "").trim() !== "" && String(v).trim() !== "0")) return true
  for (const desk of desks) {
    try {
      const config = JSON.parse(readFileSync(path.join(desk.path, "_meta", "desk.json"), "utf8"))
      if (config?.home_repo_nudge === false) return true
    } catch {
      // Missing or unreadable _meta/desk.json does not silence the nudge.
    }
  }
  return false
}

function collectPresentDesks({ boundRoot, env, homeDir }) {
  let registered = []
  try {
    registered = readMachineDesks({ homeDir, root: boundRoot ?? null, env }).filter((desk) => desk.present)
  } catch {
    registered = []
  }
  const seen = new Set()
  const desks = []
  const add = (entry) => {
    const key = realOrSelf(entry.path).toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    desks.push(entry)
  }
  if (typeof boundRoot === "string" && boundRoot.trim() !== "") {
    const boundKey = realOrSelf(boundRoot).toLowerCase()
    const match = registered.find((desk) => realOrSelf(desk.path).toLowerCase() === boundKey)
    add(match ?? { name: path.basename(boundRoot), path: boundRoot, kind: "solo" })
  }
  for (const desk of registered) add(desk)
  return desks
}

function shortHomePath(targetPath, homeDir) {
  if (typeof homeDir !== "string" || homeDir.trim() === "") return targetPath
  const resolvedHome = realOrSelf(homeDir)
  const resolvedTarget = realOrSelf(targetPath)
  if (resolvedTarget === resolvedHome) return "~"
  const prefix = resolvedHome.endsWith(path.sep) ? resolvedHome : resolvedHome + path.sep
  if (resolvedTarget.startsWith(prefix)) {
    return `~/${resolvedTarget.slice(prefix.length).split(path.sep).join("/")}`
  }
  return targetPath
}

function formatDeskList(desks, homeDir) {
  const shown = desks.slice(0, 4).map((desk) => `${desk.name} (${shortHomePath(desk.path, homeDir)})`)
  if (desks.length > 4) shown.push(`+${desks.length - 4} more`)
  return shown.join(", ")
}

function homeRepoNudge({ bound, sessionFolder, env, homeDir }) {
  if (typeof sessionFolder !== "string" || sessionFolder.trim() === "") return ""
  if (bound?.error || bound?.unavailable || bound?.source === "host-project") return ""
  const gitRoot = gitTopLevel(sessionFolder)
  if (gitRoot === null) return ""
  if (isInsideDeskOrCrew(sessionFolder)) return ""
  const desks = collectPresentDesks({ boundRoot: bound?.root ?? null, env, homeDir })
  if (desks.length === 0) return ""
  if (isHomeRepoNudgeMuted({ env, desks })) return ""
  const repoName = path.basename(gitRoot)
  const deskList = formatDeskList(desks, homeDir)
  if (bound?.root) {
    return redactCredentialLikeText(
      `Desk home repo: this session opened in code repository ${repoName}, not your home desk (${deskList}). Your desk is still bound here, but starting everyday sessions from your home desk keeps its AGENTS.md, skills, and cross-repo context loaded automatically (your agent visits code repos from there). Mention this once gently if the operator appears to have opened the code repo by mistake; skip it for child agents, bounded briefs, or intentional single-repo sessions (set DESK_HOME_REPO_NUDGE=0 or {"home_repo_nudge": false} in _meta/desk.json to silence).`,
    )
  }
  return redactCredentialLikeText(
    `Desk startup: this session opened in code repository ${repoName}, so no desk bound automatically, but you already have a registered home desk on this machine (${deskList}). Start everyday sessions from your home desk so its AGENTS.md, skills, and Desk tools load automatically — do not run desk:first-run-bootstrap to create another desk. Mention this once gently if the operator appears to have opened the code repo by mistake; for an intentional single-repo session here, continue without Desk or pass --root <desk path>. ${BOOT_STAND_DOWN}`,
  )
}

function composeForSession({ env = process.env, sessionFolder, homeDir }) {
  const effectiveHome = homeDir ?? (env?.HOME || os.homedir())
  const bound = resolveStartupRoot({
    activationConfigPath: resolveActivationConfigPath({ env }),
    env,
    homeDir: effectiveHome,
    hostProjectRoot: sessionFolder,
  })
  const nudge = homeRepoNudge({ bound, sessionFolder, env, homeDir: effectiveHome })
  if (!bound.root && !bound.error && !bound.unavailable && nudge !== "") {
    return nudge
  }
  const base = deskStartupDirection(bound)
  return nudge ? `${base}\n\n${nudge}` : base
}

// Claude: the server takes CLAUDE_PROJECT_DIR as the project folder, so one
// resolution with it is the root the server binds.
export function claudeStartupDirection({ env, homeDir }) {
  return composeForSession({ env, sessionFolder: env?.CLAUDE_PROJECT_DIR, homeDir })
}

// Copilot: the server takes the session folder the `sessionStart` hook recorded
// as its project folder, so one resolution with it is the root the server binds.
export function copilotStartupDirection({ env, sessionFolder, homeDir }) {
  return composeForSession({ env, sessionFolder, homeDir })
}
